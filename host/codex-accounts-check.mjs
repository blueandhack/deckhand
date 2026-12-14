#!/usr/bin/env node
// Is the Codex figure the SIGNED-IN account's, and does every other account reach the
// menu bar app as its own entry? See host/codex-accounts.mjs.
//
// Two halves, reported separately: behaviour (the real module, imported) and STRUCTURE
// (host/index.mjs's own text: the rollout reader captures the account, and the tick's
// Codex figure comes from splitCodexAccounts()). A correct function nobody calls would
// otherwise pass every behavioural assertion.
//
//   node host/codex-accounts-check.mjs
//   node host/codex-accounts-check.mjs --selftest   (structural: un-wires the split; must FAIL)
import fs from "node:fs";
import path from "node:path";
import { splitCodexAccounts, codexAccountKey, liveWindows } from "./codex-accounts.mjs";

const SELFTEST = process.argv.includes("--selftest");
let pass = 0;
const fails = [];
const ok = (c, w) => (c ? pass++ : fails.push(w));

const now = Date.UTC(2026, 11, 14, 8, 0);
const s = (ms) => Math.floor(ms / 1000);
const rl = (p5, p7, plan = "plus", r5 = now + 3600_000, r7 = now + 5 * 86400_000) => ({
  primary: { used_percent: p5, window_minutes: 300, resets_at: s(r5) },
  secondary: { used_percent: p7, window_minutes: 10080, resets_at: s(r7) },
  plan_type: plan,
});
const MAIN = "acct-main-id", WORK = "acct-work-id", OLD = "acct-old-id";

// B1: the measured case - one account, its id equal to auth.json's.
let r = splitCodexAccounts({ readings: new Map([[MAIN, { rl: rl(49, 29), at: now - 60_000 }]]), mainAccount: MAIN, nowMs: now });
ok(r.main?.rl.primary.used_percent === 49 && r.extras.length === 0, "B1 one account: it is main, nothing extra");

// B2: the bug this exists for - another account wrote LATER; main must not follow it.
r = splitCodexAccounts({
  readings: new Map([[MAIN, { rl: rl(49, 29), at: now - 600_000 }], [WORK, { rl: rl(90, 70), at: now - 10_000 }]]),
  mainAccount: MAIN, labels: new Map([[WORK, "work"]]), nowMs: now,
});
ok(r.main?.rl.primary.used_percent === 49, `B2 a newer reading from ANOTHER account does not become the figure (got ${r.main?.rl.primary.used_percent})`);
ok(r.extras.length === 1 && r.extras[0].label === "work" && r.extras[0].agent === "codex", "B3 the other account is an extra, named by its CODEX_HOME");
ok(r.extras[0]?.key === codexAccountKey(WORK) && /^[0-9a-f]{8}$/.test(r.extras[0].key), "B4 its key is the hashed id, 8 hex - never the id itself");
ok(JSON.stringify(r.extras).indexOf(WORK) === -1, "B5 the raw account id appears nowhere in what is published");
ok(r.extras[0]?.windows.map((w) => `${w.min}:${w.pct}`).join(",") === "300:90,10080:70", "B6 both windows travel, named by length");

// B7: an account with no home label gets a hash label.
r = splitCodexAccounts({ readings: new Map([[MAIN, { rl: rl(1, 1), at: now }], [OLD, { rl: rl(5, 5), at: now - 3600_000 }]]), mainAccount: MAIN, nowMs: now });
ok(r.extras[0]?.label === `acct-${codexAccountKey(OLD).slice(0, 4)}`, `B7 an account signed in nowhere now is named acct-<4 hex> (got ${r.extras[0]?.label})`);

// B8: an old account whose windows have all reset is not shown.
r = splitCodexAccounts({
  readings: new Map([[MAIN, { rl: rl(1, 1), at: now }], [OLD, { rl: rl(5, 5, "plus", now - 60_000, now - 60_000), at: now - 8 * 86400_000 }]]),
  mainAccount: MAIN, nowMs: now,
});
ok(r.extras.length === 0, "B8 an account whose every window has reset is dropped (its numbers describe nothing current)");

// B9: a rollout from a Codex too old to name its account counts as the signed-in one's.
r = splitCodexAccounts({ readings: new Map([["", { rl: rl(33, 3), at: now }]]), mainAccount: MAIN, nowMs: now });
ok(r.main?.rl.primary.used_percent === 33 && r.extras.length === 0, "B9 a reading with no creator id is main's, not an extra");

// B10: auth.json unreadable - the old rule (newest wins), and the rest are extras.
r = splitCodexAccounts({
  readings: new Map([[MAIN, { rl: rl(49, 29), at: now - 600_000 }], [WORK, { rl: rl(90, 70), at: now - 10_000 }]]),
  mainAccount: null, nowMs: now,
});
ok(r.main?.rl.primary.used_percent === 90 && r.extras.length === 1 && r.extras[0].key === codexAccountKey(MAIN),
  "B10 no signed-in account known: newest is main (the old rule), the other is an extra");

// B11: the signed-in account has no reading yet - main is empty, NOT another account's.
r = splitCodexAccounts({ readings: new Map([[WORK, { rl: rl(90, 70), at: now }]]), mainAccount: MAIN, nowMs: now });
ok(r.main === null && r.extras.length === 1, "B11 signed in with no reading yet: no figure rather than another account's");

ok(liveWindows({ primary: { used_percent: 4 } }, now).length === 1, "B12 a window with no resets_at is kept (unknown is not expired)");

// Structural half.
let idx = fs.readFileSync(path.join(import.meta.dirname, "index.mjs"), "utf8");
if (SELFTEST) {
  // The fault: the old rule, newest reading of any account wins.
  idx = idx.replace("codexRateLimits = split.main ? { ...split.main.rl, at: split.main.at } : null;",
    "codexRateLimits = [...codexReadings.values()].sort((a, b) => b.at - a.at).map((x) => ({ ...x.rl, at: x.at }))[0] ?? null;");
}
const sfails = [];
const sok = (c, w) => (c ? null : sfails.push(w));
const fnBody = (name) => {
  const i = idx.indexOf(`async function ${name}(`);
  if (i < 0) return "";
  const j = idx.indexOf("\n}\n", i);
  return idx.slice(i, j);
};
const roll = fnBody("readCodexRollout");
sok(/d\.type === "session_meta"[\s\S]{0,400}out\.account = p\.creator_account_id/.test(roll), "S1 readCodexRollout() keeps session_meta's creator_account_id");
const sessions = fnBody("readCodexSessions");
sok(/const split = splitCodexAccounts\(\{ readings: codexReadings, mainAccount: codexSignedInAccount\(CODEX_DIR\)/.test(sessions),
  "S2 readCodexSessions() splits the readings by the signed-in account");
sok(/codexRateLimits = split\.main \?/.test(sessions), "S3 the Codex figure (codexRateLimits) is split.main");
const assigns = [...idx.matchAll(/codexRateLimits = (?!null)/g)].length;
sok(assigns === 1, `S4 nothing else sets codexRateLimits to a reading (found ${assigns} assignment(s))`);
sok(/^import \{ splitCodexAccounts \} from "\.\/codex-accounts\.mjs";$/m.test(idx), "S5 index.mjs imports splitCodexAccounts");

if (SELFTEST) {
  if (sfails.length) {
    console.log(`selftest OK: the old newest-wins rule was caught (${sfails[0]})`);
    process.exit(0);
  }
  console.error("selftest FAILED: the Codex figure follows the newest account again and nothing noticed");
  process.exit(1);
}
for (const x of [...fails, ...sfails]) console.error(`FAIL ${x}`);
console.log(`behaviour: ${pass} passed, ${fails.length} failed; structural: ${5 - sfails.length} passed, ${sfails.length} failed`);
process.exit(fails.length || sfails.length ? 1 : 0);
