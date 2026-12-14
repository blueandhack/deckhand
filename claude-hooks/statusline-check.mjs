#!/usr/bin/env node
// Does the statusLine keep a stale session's quota out of the cache?
//
// WHY THIS EXISTS. Every open Claude Code session runs deckhand-statusline.mjs,
// and an idle one keeps reporting the rate_limits of its LAST API response. On
// 2026-12-11, with ten sessions on one account, the device's 5h figure flipped
// between 6% and 74% inside a minute - one window, sampled at different moments,
// each session overwriting the others. See the header of deckhand-statusline.mjs.
//
// It runs the REAL script as a subprocess (HOME pointed at a scratch dir), so
// every assertion is about the shipped file rather than a mirror of it.
//
//   node claude-hooks/statusline-check.mjs
//   node claude-hooks/statusline-check.mjs --selftest          (disables the guard; must FAIL)
//   node claude-hooks/statusline-check.mjs --selftest-repeat   (repeats count as news; must FAIL)
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// --selftest: the guard waves everything through. --selftest-repeat: a session's
// repeat of its own last figure counts as news again. Each must FAIL.
const SELFTEST_REPEAT = process.argv.includes("--selftest-repeat");
const SELFTEST = SELFTEST_REPEAT || process.argv.includes("--selftest");
const REAL = path.join(import.meta.dirname, "deckhand-statusline.mjs");

let pass = 0;
const fails = [];
function ok(cond, what) {
  if (cond) pass++;
  else fails.push(what);
}

let script = REAL;
if (SELFTEST) {
  // The fault: the guard waves everything through, i.e. the old blind overwrite.
  const src = fs.readFileSync(REAL, "utf8");
  const broken = SELFTEST_REPEAT
    ? src.replace(/\n  if \(samePrevWindow && prev\.used_percentage === incoming\.used_percentage\) return "repeat";/, "")
    : src.replace(/function mergeWindow\(held, incoming, nowSec, prev\) \{/,
    'function mergeWindow(held, incoming, nowSec, prev) {\n  if (incoming && typeof incoming.used_percentage === "number") return "accept";');
  if (broken === src) {
    console.error("selftest: could not find mergeWindow() to break - the checker no longer binds the script");
    process.exit(1);
  }
  script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sl-self-")), "deckhand-statusline.mjs");
  fs.writeFileSync(script, broken);
}

const now = Math.floor(Date.now() / 1000);
const R5 = now + 82 * 60;          // the live 5h window's reset
const R7 = now + 8692 * 60;        // the live week's reset

function freshHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sl-home-"));
  fs.mkdirSync(path.join(home, ".claude"));
  return home;
}
function run(home, rate, env = {}, sessionId = "abcdef1234") {
  const r = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ model: { display_name: "Opus" }, session_id: sessionId, rate_limits: rate }),
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "", ...env },
    encoding: "utf8",
  });
  if (r.status !== 0) fails.push(`script exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}
const fh = (pct, resets = R5) => ({ used_percentage: pct, resets_at: resets });
const sd = (pct, resets = R7) => ({ used_percentage: pct, resets_at: resets });
function cacheOf(home, name = "deckhand-rate-limits.json") {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, ".claude", name), "utf8"));
  } catch {
    return null;
  }
}

// 1. First reading lands.
let home = freshHome();
run(home, { five_hour: fh(73), seven_day: sd(37) });
let c = cacheOf(home);
ok(c?.five_hour?.used_percentage === 73 && c?.seven_day?.used_percentage === 37, "1 first reading is written");

// 2. A stale session, same windows, lower figures: ignored, written_at untouched.
const at = c?.written_at;
await new Promise((r) => setTimeout(r, 5));
const line = run(home, { five_hour: fh(6), seven_day: sd(10) }, {}, "stale0001");   // ANOTHER session
c = cacheOf(home);
ok(c?.five_hour?.used_percentage === 73, "2a stale lower 5h in the same window is rejected");
ok(c?.seven_day?.used_percentage === 37, "2b stale lower week in the same window is rejected");
ok(c?.written_at === at, "2c a rejected reading does not refresh written_at");
ok(/5h: 6%/.test(line), "2d the terminal line still shows the session's own reading");

// 3. Equal figures are not news.
run(home, { five_hour: fh(73), seven_day: sd(37) });
ok(cacheOf(home)?.written_at === at, "3 an equal reading does not refresh written_at");

// 4. A rise in the same window is accepted (resets_at jitter inside the slack).
run(home, { five_hour: fh(75, R5 + 2), seven_day: sd(37) });
c = cacheOf(home);
ok(c?.five_hour?.used_percentage === 75 && c?.written_at !== at, "4 a higher reading in the same window is accepted");

// 5. A later window is accepted even though its figure is lower.
run(home, { five_hour: fh(2, R5 + 5 * 3600) });
ok(cacheOf(home)?.five_hour?.used_percentage === 2, "5 a later window replaces the held one at a lower %");

// 6. An older window is rejected even though its figure is higher.
run(home, { five_hour: fh(90, R5) });
ok(cacheOf(home)?.five_hour?.used_percentage === 2, "6 an older window is rejected at a higher %");

// 7. A held window that has already reset gives way to a live one.
home = freshHome();
fs.writeFileSync(path.join(home, ".claude", "deckhand-rate-limits.json"),
  JSON.stringify({ five_hour: fh(88, now - 60), written_at: 1 }));
run(home, { five_hour: fh(4, now + 4 * 3600) });
ok(cacheOf(home)?.five_hour?.used_percentage === 4, "7 an expired held window gives way to a live one");

// 8. The 2026-12-11 sequence from host.log, replayed: the cache ends at the max.
home = freshHome();
// Six different sessions, each reporting once - which is what the log showed.
for (const [n, [a, b]] of [[6, 28], [71, 37], [73, 37], [6, 16], [74, 10], [6, 28]].entries())
  run(home, { five_hour: fh(a), seven_day: sd(b) }, {}, `flip000${n}`);
c = cacheOf(home);
ok(c?.five_hour?.used_percentage === 74 && c?.seven_day?.used_percentage === 37,
  `8 the measured flip-flop settles at 74%/37% (got ${c?.five_hour?.used_percentage}%/${c?.seven_day?.used_percentage}%)`);

// 9. A second account (its own CLAUDE_CONFIG_DIR) writes its own file, named with the
//    same 8 hex chars Claude Code puts on that dir's Keychain item.
home = freshHome();
run(home, { five_hour: fh(73) });
const personal = path.join(home, ".claude-personal");
run(home, { five_hour: fh(5, now + 3 * 3600) }, { CLAUDE_CONFIG_DIR: personal });
const tag = crypto.createHash("sha256").update(personal).digest("hex").slice(0, 8);
ok(cacheOf(home)?.five_hour?.used_percentage === 73, "9a the default account's cache is untouched by the second account");
ok(cacheOf(home, `deckhand-rate-limits-${tag}.json`)?.five_hour?.used_percentage === 5,
  "9b the second account lands in deckhand-rate-limits-<keychain suffix>.json");
// "~" spelled literally (an alias quoting it) resolves to the same file.
run(home, { five_hour: fh(6, now + 3 * 3600) }, { CLAUDE_CONFIG_DIR: "~/.claude-personal" });
ok(cacheOf(home, `deckhand-rate-limits-${tag}.json`)?.five_hour?.used_percentage === 6, "9c a literal ~ resolves to the same file");

// 10. CLAUDE_CONFIG_DIR naming the default dir is the default account.
run(home, { five_hour: fh(80) }, { CLAUDE_CONFIG_DIR: path.join(home, ".claude") });
ok(cacheOf(home)?.five_hour?.used_percentage === 80, "10 CLAUDE_CONFIG_DIR=~/.claude writes the default file");

// 11. A window that goes DOWN (measured 2026-12-13: the week 98% -> 0%, same resets_at).
//     One live session moving is the present; idle sessions repeating a frozen figure
//     are not, however many of them there are.
home = freshHome();
run(home, { seven_day: sd(98) }, {}, "live0001");          // the live session, before the reset
run(home, { seven_day: sd(74) }, {}, "idle0001");          // idle sessions' frozen figures
run(home, { seven_day: sd(83) }, {}, "idle0002");
ok(cacheOf(home)?.seven_day?.used_percentage === 98, "11a idle sessions' lower figures are still stale");
run(home, { seven_day: sd(0) }, {}, "live0001");           // the reset, seen by the live one
ok(cacheOf(home)?.seven_day?.used_percentage === 0, `11b a session whose own reading MOVED down is the present (got ${cacheOf(home)?.seven_day?.used_percentage}%)`);
run(home, { seven_day: sd(74) }, {}, "idle0001");
run(home, { seven_day: sd(83) }, {}, "idle0002");
ok(cacheOf(home)?.seven_day?.used_percentage === 0, "11c ...and the idle sessions' figures do not put it back (they did not move)");
run(home, { seven_day: sd(34) }, {}, "idle0002");          // an idle one wakes: its reading moves 83 -> 34
ok(cacheOf(home)?.seven_day?.used_percentage === 34, "11d a woken session's first new reading counts");
run(home, { seven_day: sd(20) }, {}, "newsess1");          // a session never seen before, lower
ok(cacheOf(home)?.seven_day?.used_percentage === 34, "11e a session's FIRST report cannot lower the window (it may be stale)");
ok(typeof cacheOf(home)?.seven_day?.at === "number", "11f an accepted window carries its own `at` for the host");
const dbg = fs.readFileSync(path.join(home, ".claude", "deckhand-statusline-debug.log"), "utf8");
run(home, { seven_day: sd(74) }, {}, "idle0001");
run(home, { seven_day: sd(74) }, {}, "idle0001");
const dbg2 = fs.readFileSync(path.join(home, ".claude", "deckhand-statusline-debug.log"), "utf8");
ok((dbg2.slice(dbg.length).match(/stale seven_day/g) ?? []).length === 0, "11g an idle session repeating the same rejected figure is not logged again");

// The keychain suffix claim, checked against this Mac's own Keychain where it can be:
// names only (no -w / -d), so no secret is read.
const dump = spawnSync("security", ["dump-keychain"], { encoding: "utf8" }).stdout || "";
const real = path.join(os.homedir(), ".claude-personal");
if (fs.existsSync(real) && dump.includes('"Claude Code-credentials-')) {
  const t = crypto.createHash("sha256").update(real).digest("hex").slice(0, 8);
  ok(dump.includes(`"Claude Code-credentials-${t}"`), `K this Mac's Keychain holds Claude Code-credentials-${t} for ${real}`);
}

if (SELFTEST) {
  if (fails.length) {
    console.log(`selftest OK: the disabled guard was caught (${fails.length} failure(s), first: ${fails[0]})`);
    process.exit(0);
  }
  console.error("selftest FAILED: the guard was disabled and every assertion still passed");
  process.exit(1);
}
for (const f of fails) console.error(`FAIL ${f}`);
console.log(`${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
