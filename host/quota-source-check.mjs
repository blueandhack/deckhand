#!/usr/bin/env node
// Does the host refuse a statusLine cache written on ANOTHER account's token?
// See host/quota-source.mjs for the 2026-12-11 measurement behind it.
//
// Two halves, reported separately: the function's behaviour (it is the real module,
// imported, not a mirror) and the STRUCTURAL half, which reads host/index.mjs's own
// text to prove the tick's useOauth actually comes from pickQuotaSource() - a correct
// function nobody calls would otherwise pass every behavioural assertion.
//
//   node host/quota-source-check.mjs
//   node host/quota-source-check.mjs --selftest   (structural: un-wires the call; must FAIL)
import fs from "node:fs";
import path from "node:path";
import { pickQuotaSource, SAME_WINDOW_SLACK_MS, REWIND_MIN_POINTS } from "./quota-source.mjs";

const SELFTEST = process.argv.includes("--selftest");
let pass = 0;
const fails = [];
const ok = (c, w) => (c ? pass++ : fails.push(w));

const now = Date.UTC(2026, 11, 11, 21, 12);
const sec = (ms) => Math.floor(ms / 1000);
// The measured windows: the signed-in account's week resets 2026-12-17 22:00, the
// stray session's 2026-12-15 05:00; the 5h window resets at 22:30.
const R5 = Date.UTC(2026, 11, 11, 22, 30);
const R7 = Date.UTC(2026, 11, 17, 22, 0);
const R7_OTHER = Date.UTC(2026, 11, 15, 5, 0);
const oauth = (at, r5 = R5 + 178, r7 = R7 + 178) => ({ fiveHourResetsAtMs: r5, sevenDayResetsAtMs: r7, fetchedAt: at });
const cache = (at, r5 = R5, r7 = R7) => ({
  five_hour: { used_percentage: 78, resets_at: sec(r5) },
  seven_day: { used_percentage: 38, resets_at: sec(r7) },
  written_at: at,
});

// Behavioural half.
let p = pickQuotaSource(oauth(now - 90_000), cache(now - 5_000), now);
ok(!p.useOauth && p.reason === "newer", "B1 same account, newer cache wins (ms jitter inside the slack)");
p = pickQuotaSource(oauth(now - 5_000), cache(now - 90_000), now);
ok(p.useOauth && p.reason === "newer", "B2 same account, newer OAuth wins");
p = pickQuotaSource(oauth(now - 240_000), cache(now - 1_000, R5, R7_OTHER), now);
ok(p.useOauth && p.reason === "other-account", "B3 the measured stray week (resets 12-15 vs 12-17) is another account even when newer");
p = pickQuotaSource(oauth(now - 240_000), cache(now - 1_000, R5 + 3 * 3600_000, R7), now);
ok(p.useOauth && p.reason === "other-account", "B4 a LATER-resetting live 5h window is another account (the statusLine guard cannot see this one)");
p = pickQuotaSource(oauth(now - 240_000, now - 60_000), cache(now - 1_000, now + 5 * 3600_000), now);
ok(!p.useOauth && p.reason === "newer", "B5 OAuth's 5h window already reset: a later cache window is the rollover, not another account");
p = pickQuotaSource(oauth(now - 1_000), cache(now - 1_000, R5 + SAME_WINDOW_SLACK_MS + 1000), now);
ok(p.useOauth && p.reason === "other-account", "B6 just outside the slack is a different window");
ok(pickQuotaSource(null, cache(now), now).reason === "no-oauth", "B7 no OAuth reading: the cache");
ok(pickQuotaSource(oauth(now), {}, now).useOauth, "B8 no cache: OAuth");
p = pickQuotaSource(oauth(now - 240_000), { five_hour: { used_percentage: 3 }, written_at: now }, now);
ok(!p.useOauth, "B9 a cache window with no resets_at is not evidence of another account");

// The 2026-12-13 rewind: the week went 98% -> 0% with resets_at unchanged, the cache kept
// 98% (accepted ~09:15Z), its written_at kept moving with the 5h window, OAuth read 34%.
const RW7 = Date.UTC(2026, 11, 17, 22, 0);
const rw = (cacheAt, sevenAt, oauthAt, oauthPct = 34) => pickQuotaSource(
  { fiveHourPct: 8, fiveHourResetsAtMs: R5, sevenDayPct: oauthPct, sevenDayResetsAtMs: RW7 + 412, fetchedAt: oauthAt },
  { five_hour: { used_percentage: 8, resets_at: sec(R5), at: cacheAt },
    seven_day: { used_percentage: 98, resets_at: sec(RW7), ...(sevenAt != null ? { at: sevenAt } : {}) },
    written_at: cacheAt }, now);
p = rw(now - 1_000, now - 14 * 3600_000, now - 60_000);
ok(p.useOauth && p.reason === "rewind", `B10 the measured rewind: a newer OAuth 34% beats a cache 98% accepted earlier, though written_at is newer (got ${p.reason})`);
p = rw(now - 1_000, undefined, now - 60_000);
ok(p.useOauth && p.reason === "rewind", "B11 a window with no `at` (written before it existed) counts as old");
p = rw(now - 1_000, now - 30_000, now - 60_000);
ok(!p.useOauth && p.reason === "newer", "B12 a cache figure accepted AFTER the OAuth poll is the quota rising since, not a rewind");
p = rw(now - 1_000, now - 14 * 3600_000, now - 60_000, 98 - REWIND_MIN_POINTS);
ok(!p.useOauth && p.reason === "newer", "B13 a gap inside REWIND_MIN_POINTS is rounding, not a rewind");

// Structural half: the tick's useOauth must be derived from pickQuotaSource().
let idx = fs.readFileSync(path.join(import.meta.dirname, "index.mjs"), "utf8");
if (SELFTEST) idx = idx.replace(/const useOauth = agents\.claude && pick\.useOauth;/, "const useOauth = agents.claude && !!oauthUsage && oauthAt >= cacheAt;");
const sfails = [];
const m = idx.match(/const pick = pickQuotaSource\(oauthUsage, rateLimits\);[\s\S]*?const useOauth = ([^;]*);/);
if (!m) sfails.push("S1 readUsage() calls pickQuotaSource(oauthUsage, rateLimits) before deciding useOauth");
else if (!/\bpick\.useOauth\b/.test(m[1])) sfails.push(`S2 useOauth is taken from pick.useOauth (found: ${m[1]})`);
if (!/^import \{ pickQuotaSource \} from "\.\/quota-source\.mjs";$/m.test(idx)) sfails.push("S3 index.mjs imports pickQuotaSource");

if (SELFTEST) {
  if (sfails.length) {
    console.log(`selftest OK: un-wiring the call was caught (${sfails[0]})`);
    process.exit(0);
  }
  console.error("selftest FAILED: useOauth no longer comes from pickQuotaSource() and nothing noticed");
  process.exit(1);
}
const spass = 3 - sfails.length;
for (const f of [...fails, ...sfails]) console.error(`FAIL ${f}`);
console.log(`behaviour: ${pass} passed, ${fails.length} failed; structural: ${spass} passed, ${sfails.length} failed`);
process.exit(fails.length || sfails.length ? 1 : 0);
