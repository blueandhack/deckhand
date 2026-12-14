// Codex accounts on one Mac: which rollout readings are the signed-in account's, and
// which are another account's.
//
// Every Codex rollout's first record (`session_meta`) names `creator_account_id`, and
// `~/.codex/auth.json` names the account signed in NOW (`tokens.account_id`). Measured
// 2026-12-14 on this Mac: 15 rollouts, one creator id, equal to auth.json's (compared as
// sha256 prefixes, 6a466b84 - the ids themselves are never logged).
//
// Before this, the host's Codex figure was "the newest rate_limits in any rollout". That
// is right with one account and WRONG with two - signing in to another account in the
// same `~/.codex`, or a second `CODEX_HOME` - because then the figure flips to whichever
// account wrote last: the Claude statusLine bug of 2026-12-11 over again. Now:
//   main    the signed-in account's newest reading (a rollout with no creator id, from a
//           Codex too old to write one, counts as the signed-in account's, as it always did)
//   extras  every OTHER account with a window that has not reset yet, for the menu bar
//           app only (`accts=` on the tick line; never the device).
// If auth.json cannot be read, nobody is "signed in" by this test and the newest
// reading is main, exactly the old rule.
import crypto from "node:crypto";
import { windowExpired } from "./codex-refresh.mjs";

/// The stable, non-reversible key an account is stored under on the Mac side
/// (UserDefaults) and printed as on the tick line. 8 hex, like a config dir's tag.
export function codexAccountKey(accountId) {
  return crypto.createHash("sha256").update(String(accountId)).digest("hex").slice(0, 8);
}

/// The windows of one rate_limits object that still describe a live period, as the
/// accounts field carries them: { min, pct, resetMin }.
export function liveWindows(rl, nowMs) {
  const out = [];
  for (const w of [rl?.primary, rl?.secondary]) {
    if (!w || typeof w.used_percent !== "number" || windowExpired(w, nowMs)) continue;
    out.push({
      min: w.window_minutes ?? null,
      pct: Math.round(w.used_percent),
      resetMin: w.resets_at ? Math.max(0, Math.round((w.resets_at * 1000 - nowMs) / 60000)) : null,
    });
  }
  return out;
}

/// readings: Map<accountId or "", { rl, at }> - each account's newest reading.
/// mainAccount: auth.json's account id, or null when unknown.
/// labels: Map<accountId, label> - a CODEX_HOME's label for the account signed in there.
/// Returns { main: { rl, at } | null, extras: [{ agent, key, label, windows, ageSec }] }.
export function splitCodexAccounts({ readings, mainAccount, labels = new Map(), nowMs = Date.now() }) {
  let main = null;
  if (mainAccount) {
    // The signed-in account's own reading, or failing that one with no creator id.
    for (const id of [mainAccount, ""]) {
      const r = readings.get(id);
      if (r && (!main || r.at > main.at)) main = r;
    }
  } else {
    for (const r of readings.values()) if (!main || r.at > main.at) main = r;
  }
  const extras = [];
  for (const [id, r] of readings) {
    if (!id || id === mainAccount || (!mainAccount && r === main)) continue;
    const windows = liveWindows(r.rl, nowMs);
    if (!windows.length) continue;
    const key = codexAccountKey(id);
    extras.push({
      agent: "codex",
      key,
      label: labels.get(id) ?? `acct-${key.slice(0, 4)}`,
      windows,
      ageSec: r.at ? Math.round((nowMs - r.at) / 1000) : null,
      at: r.at,
    });
  }
  // Newest first, so the account used most recently is the one a cap would keep.
  extras.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return { main, extras: extras.map(({ at, ...e }) => e) };
}
