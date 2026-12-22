#!/usr/bin/env node
// The free Codex usage read (host/codex-rate-limits.mjs): behaviour against a stand-in
// app-server, and STRUCTURE - that the host polls it, and gates the paid turn behind it.
//
//   node host/codex-rate-limits-check.mjs
//   node host/codex-rate-limits-check.mjs --selftest   (un-gates the paid turn; must FAIL)
//   node host/codex-rate-limits-check.mjs --live       (one real read; prints figures only)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toRateLimits, codexPollDue, readCodexRateLimits, CODEX_POLL_MS, CODEX_POLL_BACKOFF_MS, CODEX_POLL_RESTART_MS } from "./codex-rate-limits.mjs";

if (process.argv.includes("--live")) {
  const { rl, account } = await readCodexRateLimits({ bin: process.env.CODEX_BIN || path.join(os.homedir(), ".local/bin/codex") });
  console.log(JSON.stringify(rl), account ? "account named" : "no account");
  process.exit(0);
}
const SELFTEST = process.argv.includes("--selftest");
let pass = 0;
const fails = [], sfails = [];
const ok = (c, w) => (c ? pass++ : fails.push(w));
let spass = 0;
const sok = (c, w) => (c ? spass++ : sfails.push(w));

// The measured reply's shape.
const snap = { limitId: "codex", primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1797946207 },
  secondary: { usedPercent: 21, windowDurationMins: 10080, resetsAt: 1798355657 }, planType: "plus" };
const reply = { rateLimits: snap, rateLimitsByLimitId: { codex: snap }, accountId: "acct-x" };
const rl = toRateLimits(reply);
ok(rl?.primary.used_percent === 0 && rl.primary.window_minutes === 300 && rl.primary.resets_at === 1797946207, "B1 the 5h window, 0% kept as a measurement");
ok(rl?.secondary.used_percent === 21 && rl.plan_type === "plus", "B2 the 7d window and the plan");
const premium = { limitId: "premium", primary: null, secondary: null };
ok(toRateLimits({ rateLimits: premium, rateLimitsByLimitId: { premium, codex: snap } })?.limit_id === "codex", "B3 the codex limit is taken by name");
ok(toRateLimits({ rateLimits: premium }) === null && toRateLimits(null) === null, "B4 a reply with no window is not a reading");

const now = 1.8e12, due = (o) => codexPollDue({ lastAttemptMs: now - 1000, failed: false, firstOfRun: false, now, ...o });
ok(!due({ lastAttemptMs: now - CODEX_POLL_MS + 1 }) && due({ lastAttemptMs: now - CODEX_POLL_MS }), "B5 one read per poll interval");
ok(!due({ failed: true, lastAttemptMs: now - CODEX_POLL_MS }) && due({ failed: true, lastAttemptMs: now - CODEX_POLL_BACKOFF_MS }), "B6 a failure backs off longer");
ok(!due({ firstOfRun: true }) && due({ firstOfRun: true, lastAttemptMs: now - CODEX_POLL_RESTART_MS }), "B7 a restart asks soon, but restarts cannot hammer it");
ok(due({ lastAttemptMs: 0 }) && due({ lastAttemptMs: now + 9e9 }) && due({ lastAttemptMs: NaN }), "B8 never asked, a future stamp or a corrupt one asks");

// A stand-in app-server: this node, running a script.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-rl-"));
const fake = (name, onRead) => {
  const f = path.join(dir, name + ".mjs");
  fs.writeFileSync(f, `import rl from "node:readline"; let ready = false;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l);
  if (m.id === 1) { out({ method: "note" }); out({ id: 1, result: {} }); }
  if (m.method === "initialized") ready = true;
  if (m.method === "account/rateLimits/read" && ready) { ${onRead} } });`);
  return { bin: process.execPath, args: [f] };
};
const failure = (o) => readCodexRateLimits(o).then(() => "resolved", (e) => e.message);
try {
  const [good, err, dies, hangs, absent] = await Promise.all([
    readCodexRateLimits(fake("good", `out({ id: 2, result: ${JSON.stringify(reply)} })`)),
    failure(fake("err", `out({ id: 2, error: { code: -32601, message: "method not found" } })`)),
    failure(fake("dies", "process.exit(3)")),
    failure({ ...fake("hangs", ""), timeoutMs: 1500 }),
    failure({ bin: path.join(dir, "nope") }),
  ]);
  ok(good.rl.secondary.used_percent === 21 && good.account === "acct-x", "B9 a full exchange: initialize, initialized, read");
  ok(err === "method not found", `B10 an old CLI's refusal is named (got ${err})`);
  ok(/exited \(3\)/.test(dies), `B11 a server that dies is named (got ${dies})`);
  ok(/no answer/.test(hangs), `B12 a server that hangs is bounded (got ${hangs})`);
  ok(/ENOENT/.test(absent), `B13 no codex on this Mac is an error, not a crash (got ${absent})`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

let idx = fs.readFileSync(path.join(import.meta.dirname, "index.mjs"), "utf8");
if (SELFTEST) idx = idx.replace("if (!codexPollFailed) return;", "");
const body = (name) => {
  const i = idx.indexOf(`async function ${name}(`);
  return i < 0 ? "" : idx.slice(i, idx.indexOf("\n}\n", i));
};
const refresh = body("maybeRefreshCodexUsage"), poll = body("pollCodexRateLimits");
sok(/\{\s*await pollCodexRateLimits\(\);\s*if \(!codexPollFailed\) return;/.test(refresh) && refresh.indexOf("codexPollFailed") < refresh.indexOf('"exec"'),
  "S1 the paid turn runs only after the free read has FAILED");
const iDue = poll.indexOf("codexPollDue("), iStamp = poll.indexOf("writeFile(CODEX_POLL_STATE"), iRead = poll.indexOf("await readCodexRateLimits(");
sok(iDue > 0 && iDue < iStamp && iStamp < iRead, "S2 due, then stamped, then read");
sok(/if \(agentSwitches\(\)\.codex\) \{\s*codexReadings\.set\(/.test(poll), "S3 the reading is kept only while Codex is still on");
sok(/const at = roll\.rateLimitsAt \?\? mtimeMs;/.test(body("readCodexSessions")) && /out\.rateLimitsAt = Date\.parse\(d\.timestamp\)/.test(body("readCodexRollout")),
  "S4 a rollout's reading is dated by its own event, so it cannot outrank a newer read");

if (SELFTEST) {
  const hit = sfails.some((f) => f.startsWith("S1"));
  console.log(hit ? "selftest OK: an un-gated paid turn was caught (S1)" : "selftest FAILED: the paid turn runs un-gated and nothing noticed");
  process.exit(hit ? 0 : 1);
}
for (const f of [...fails, ...sfails]) console.error(`FAIL ${f}`);
console.log(`behaviour: ${pass} passed, ${fails.length} failed; structural: ${spass} passed, ${sfails.length} failed`);
process.exit(fails.length || sfails.length ? 1 : 0);
