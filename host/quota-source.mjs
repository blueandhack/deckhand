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

//
// AND A WINDOW CAN GO DOWN. Measured 2026-12-13: the week went 98% -> 0% at ~09:30Z with
// its resets_at unchanged, and the statusLine cache - whose rule was "within a window
// usage only rises" - held 98% while OAuth read 26-34%. Its written_at kept moving with
// the 5h window, so "newer" kept choosing it, and the tick flipped 34% <-> 98% for
// fourteen hours. The statusLine now accepts a lower reading from a session whose own
// reading moved, but the host checks too: if OAuth was fetched AFTER the cache last
// accepted a window (that window's own `at`; absent in a file written before 0.1.11,
// which counts as old) and reads it LOWER, the cache missed a reset and OAuth wins.

// Two resets_at this close are one window (the server's timestamp carries ms jitter;
// the statusLine's is whole seconds). Same figure as SAME_WINDOW_SLACK_SEC there.
export const SAME_WINDOW_SLACK_MS = 300_000;

// A cache figure this far above a NEWER OAuth reading of the same window is a reset the
// cache missed. One point is the rounding between the two (OAuth's utilization is a
// float; the statusLine's used_percentage is not promised to be).
export const REWIND_MIN_POINTS = 1;

function sameWindow(oauthResetMs, cacheResetMs) {
  return !!oauthResetMs && !!cacheResetMs && Math.abs(oauthResetMs - cacheResetMs) <= SAME_WINDOW_SLACK_MS;
}

// Did the cache miss this window going DOWN? Only a same-window comparison counts, and
// only against an OAuth reading taken after the cache last accepted the window.
function missedRewind(oauthPct, oauthResetMs, fetchedAt, held) {
  if (typeof oauthPct !== "number" || typeof held?.used_percentage !== "number") return false;
  if (!sameWindow(oauthResetMs, held.resets_at ? held.resets_at * 1000 : null)) return false;
  if ((fetchedAt ?? 0) <= (held.at ?? 0)) return false;
  return held.used_percentage - oauthPct > REWIND_MIN_POINTS;
}

function windowAgrees(oauthResetMs, cacheResetMs, nowMs) {
  if (!oauthResetMs || !cacheResetMs) return true;   // nothing to compare
  if (Math.abs(oauthResetMs - cacheResetMs) <= SAME_WINDOW_SLACK_MS) return true;
  if (cacheResetMs > oauthResetMs && oauthResetMs <= nowMs) return true;   // rolled over
  return false;
}

// oauth: { fiveHourResetsAtMs, sevenDayResetsAtMs, fetchedAt } or null
// cache: the statusLine file: { five_hour: { resets_at (s) }, seven_day: {...}, written_at }
// cache windows may carry `at` (ms): when the statusLine last accepted that window.
// oauth may carry fiveHourPct / sevenDayPct, for the missed-rewind check.
// Returns { useOauth, reason }; reason is "newer", "no-oauth", "no-cache",
// "other-account" or "rewind" (the cache holds a figure a newer OAuth poll contradicts).
export function pickQuotaSource(oauth, cache, nowMs = Date.now()) {
  if (!oauth) return { useOauth: false, reason: "no-oauth" };
  const cacheAt = cache?.written_at ?? 0;
  if (!cacheAt) return { useOauth: true, reason: "no-cache" };
  const c5 = cache.five_hour?.resets_at ? cache.five_hour.resets_at * 1000 : null;
  const c7 = cache.seven_day?.resets_at ? cache.seven_day.resets_at * 1000 : null;
  if (!windowAgrees(oauth.fiveHourResetsAtMs, c5, nowMs) || !windowAgrees(oauth.sevenDayResetsAtMs, c7, nowMs))
    return { useOauth: true, reason: "other-account" };
  if (missedRewind(oauth.fiveHourPct, oauth.fiveHourResetsAtMs, oauth.fetchedAt, cache.five_hour) ||
      missedRewind(oauth.sevenDayPct, oauth.sevenDayResetsAtMs, oauth.fetchedAt, cache.seven_day))
    return { useOauth: true, reason: "rewind" };
  return { useOauth: (oauth.fetchedAt ?? 0) >= cacheAt, reason: "newer" };
}
