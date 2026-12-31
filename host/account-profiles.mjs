// Explicit, local account folders chosen in Settings. No credentials here.
// Invalid or removed configuration stops polling those folders.
import path from "node:path";
import { statSync, readFileSync } from "node:fs";
import { configDirTag } from "./claude-accounts.mjs";
import { codexPollDue } from "./codex-rate-limits.mjs";

export function profileReader(home) {
  const file = path.join(home, ".claude", "deckhand-accounts.json");
  let version;
  let profiles = [];
  return () => {
    try {
      const st = statSync(file, { throwIfNoEntry: false });
      const key = st && [st.ino, st.mtimeMs, st.size].join(":");
      if (version === key) return profiles;
      const rows = st && st.size < 65536 ? JSON.parse(readFileSync(file, "utf8")) : [];
      const next = [];
      for (const row of rows) {
        if (!row || !["claude", "codex"].includes(row.agent) ||
            typeof row.dir !== "string" || !path.isAbsolute(row.dir) || row.dir.includes("\0") ||
            typeof row.id !== "string" || !/^[a-f0-9-]{36}$/i.test(row.id) ||
            typeof row.label !== "string" || !/^[a-z0-9_-]{1,16}$/i.test(row.label)) continue;
        const dir = path.resolve(row.dir);
        if (dir === path.join(home, "." + row.agent) ||
            next.some(p => p.id === row.id || (p.agent === row.agent && p.dir === dir))) continue;
        next.push({ agent: row.agent, id: row.id, dir, label: row.label, tag: configDirTag(dir) });
      }
      version = key;
      profiles = next;
    } catch {
      version = undefined;
      if (profiles.length) profiles = [];
    }
    return profiles;
  };
}

// Only explicitly chosen Codex homes run the CLI. One child at a time, with
// independent retries. A late reply cannot cross a login, removal or switch-off.
export function profilePoller(read, signedIn, enabled) {
  const slots = new Map();
  let busy = false;
  async function poll(profiles, primary, now = Date.now()) {
    const seen = new Set([primary]);
    let due;
    for (const [dir, slot] of slots) {
      if (!profiles.some(p => p.dir === dir && p.id === slot.id)) slots.delete(dir);
    }
    for (const { dir, id } of profiles) {
      const account = signedIn(dir);
      let slot = slots.get(dir);
      if (!slot || slot.account !== account) {
        slot = { id, account, at: 0, state: "waiting" };
        slots.set(dir, slot);
      }
      if (!account) { slot.state = "signed-out"; continue; }
      if (seen.has(account)) { slot.state = "duplicate"; continue; }
      seen.add(account);
      if (slot.state === "duplicate") slot.state = slot.reading ? "ok" : "waiting";
      if (!due && codexPollDue({ lastAttemptMs: slot.at, failed: slot.state === "error",
                                firstOfRun: false, now })) due = [dir, slot];
    }
    if (!due || busy || !enabled()) return;
    const [dir, slot] = due;
    slot.at = now;
    busy = true;
    try {
      const result = await read(dir);
      if (!enabled() || slots.get(dir) !== slot || signedIn(dir) !== slot.account) return;
      if (result.account && result.account !== slot.account) throw new Error("login changed");
      slot.reading = { rl: result.rl, at: Date.now() };
      slot.state = "ok";
    } catch {
      slot.state = "error"; // keep the previous reading and its actual age
    } finally {
      busy = false;
    }
  }
  return { poll, slots, get busy() { return busy; } };
}
