// No real logins, no connections. Exercise the production discovery and poller.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { profileReader, profilePoller } from "./account-profiles.mjs";
import { readCodexRateLimits, CODEX_POLL_MS, CODEX_POLL_BACKOFF_MS } from "./codex-rate-limits.mjs";
import { splitCodexAccounts } from "./codex-accounts.mjs";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "deckhand-accounts-"));
try {
  const store = path.join(home, ".claude", "deckhand-accounts.json");
  fs.mkdirSync(path.dirname(store));
  const profiles = profileReader(home);
  const folder = (label, agent = "codex") => ({ id: randomUUID(), agent, dir: path.join(home, label), label });
  const a = folder("Alpha"), b = folder("Beta"), c = folder("Personal", "claude");
  assert.deepEqual(profiles(), []);
  fs.writeFileSync(store, JSON.stringify([a, b, c, a, null, folder("invalid|name"), { ...folder("Main"), dir: path.join(home, ".codex") }]));
  const links = profiles();
  assert.deepEqual(links.map(p => p.label), ["Alpha", "Beta", "Personal"]);
  assert.equal(profiles(), links, "unchanged configuration must not trigger another poll");
  fs.unlinkSync(store);
  assert.deepEqual(profiles(), [], "unlinking the last folder clears it");

  const now = Date.now();
  const rl = { primary: { used_percent: 44, window_minutes: 300 } };
  const ids = new Map([[a.dir, "A"], [b.dir, "B"]]);
  const calls = [];
  let fail = true;
  const { slots, poll } = profilePoller(async dir => {
    calls.push(dir);
    if (dir === a.dir && fail) throw Error("offline");
    return { account: ids.get(dir), rl };
  }, dir => ids.get(dir), () => true);
  await poll([a,b], "main", now);
  await poll([a,b], "main", now + 1);
  assert.deepEqual(calls, [a.dir,b.dir], "a failed login cannot block the next");
  assert.equal(slots.get(b.dir).reading.rl, rl);
  await poll([a,b], "main", now + CODEX_POLL_MS + 1);
  assert.deepEqual(calls, [a.dir,b.dir,b.dir], "each profile has its own backoff");
  fail = false;
  await poll([a,b], "main", now + CODEX_POLL_BACKOFF_MS);
  const held = slots.get(a.dir).reading;
  assert.equal(held.rl, rl);
  fail = true;
  await poll([a], "main", now + CODEX_POLL_BACKOFF_MS + CODEX_POLL_MS);
  assert.equal(slots.has(b.dir), false);
  assert.equal(slots.get(a.dir).reading, held, "failure preserves the age and last good reading");
  ids.set(a.dir, "main");
  await poll([a], "main", now);
  assert.equal(slots.get(a.dir).state, "duplicate");
  assert.equal(slots.get(a.dir).reading, undefined, "a new login must never inherit readings");
  let done;
  const deferred = profilePoller(() => new Promise(resolve => { done = resolve; }), () => "new", () => true);
  const pending = deferred.poll([a], "main");
  await deferred.poll([], "main");
  done({ rl, account: "new" });
  await pending;
  assert.equal(deferred.slots.size, 0, "in-flight response must not restore a removed profile");
  const mismatched = profilePoller(async () => ({ rl, account: "wrong" }), () => "expected", () => true);
  await mismatched.poll([a], "main");
  assert.equal(mismatched.slots.get(a.dir).state, "error");
  assert.equal(mismatched.slots.get(a.dir).reading, undefined);

  const split = (at) => splitCodexAccounts({
    readings: new Map(), mainAccount: null, labels: new Map([["A","Alpha"],["B","Beta"]]),
    otherHomes: new Map([["B",{ rl, at: now }],["A",{ rl, at }]]),
  });
  assert.equal(split(now).main, null, "an extra home cannot become the default when auth is unavailable");
  for (const at of [now - 1000, now + 1000])
    assert.deepEqual(split(at).extras.map(r => r.label), ["Alpha","Beta"], "stable order regardless of refresh");

  const fake = path.join(home, "fake.mjs");
  fs.writeFileSync(fake, `import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id } = JSON.parse(line);
      if (id) console.log(JSON.stringify({ id, result: { accountId: process.env.CODEX_HOME,
        rateLimits: { primary: { usedPercent: 32, windowDurationMins: 300 } } } }));
    }`);
  const original = process.env.CODEX_HOME;
  const reply = await readCodexRateLimits({ bin: process.execPath, args: [fake], home: a.dir });
  assert.equal(reply.account, a.dir, "the child sees only its own CODEX_HOME");
  assert.equal(process.env.CODEX_HOME, original);
  console.log("Account profile checks passed");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
