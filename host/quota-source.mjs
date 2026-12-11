// Which Claude quota reading the device gets: the OAuth poll's or the statusLine cache's.
//
// The default rule is "whichever is newer". It assumes both describe ONE account, and
// on 2026-12-11 that assumption was measured false: a session started before a /login
// switch keeps its old token and its old account's rate_limits, and wrote a week window
// resetting 2026-12-15 into a cache whose OAuth poll (the Keychain's account, the one
// this Mac is signed in as NOW) said 2026-12-17. The statusLine's own guard
// (mergeWindow() in claude-hooks/deckhand-statusline.mjs) rejects a reading whose window
// resets EARLIER than the held one, but cannot tell another account whose window resets
// LATER from a genuinely newer window. The host can: OAuth names the current account's
// windows, so a cache whose live window disagrees with them is another account's.
//
// A disagreement is NOT another account when OAuth's own window has already reset and the
// cache's is later: that is the window rolling over between polls, and the cache is right.

// Two resets_at this close are one window (the server's timestamp carries ms jitter;
// the statusLine's is whole seconds). Same figure as SAME_WINDOW_SLACK_SEC there.
export const SAME_WINDOW_SLACK_MS = 300_000;

function windowAgrees(oauthResetMs, cacheResetMs, nowMs) {
  if (!oauthResetMs || !cacheResetMs) return true;   // nothing to compare
  if (Math.abs(oauthResetMs - cacheResetMs) <= SAME_WINDOW_SLACK_MS) return true;
  if (cacheResetMs > oauthResetMs && oauthResetMs <= nowMs) return true;   // rolled over
  return false;
}

// oauth: { fiveHourResetsAtMs, sevenDayResetsAtMs, fetchedAt } or null
// cache: the statusLine file: { five_hour: { resets_at (s) }, seven_day: {...}, written_at }
// Returns { useOauth, reason }; reason is "newer", "no-oauth", "no-cache" or "other-account".
export function pickQuotaSource(oauth, cache, nowMs = Date.now()) {
  if (!oauth) return { useOauth: false, reason: "no-oauth" };
  const cacheAt = cache?.written_at ?? 0;
  if (!cacheAt) return { useOauth: true, reason: "no-cache" };
  const c5 = cache.five_hour?.resets_at ? cache.five_hour.resets_at * 1000 : null;
  const c7 = cache.seven_day?.resets_at ? cache.seven_day.resets_at * 1000 : null;
  if (!windowAgrees(oauth.fiveHourResetsAtMs, c5, nowMs) || !windowAgrees(oauth.sevenDayResetsAtMs, c7, nowMs))
    return { useOauth: true, reason: "other-account" };
  return { useOauth: (oauth.fetchedAt ?? 0) >= cacheAt, reason: "newer" };
}
