#!/usr/bin/env node
// Claude Code statusLine hook for the "deckhand" ESP32 usage display project.
//
// This is the ONLY place the real "% of plan quota used" numbers exist -
// they come from Anthropic's server-side rate limiting and are handed to
// Claude Code per-response, not stored anywhere in the local transcripts.
// This script mirrors them into a small cache file that the host script
// (../Projects/deckhand/host/index.mjs) polls and forwards to the display.
//
// It also still prints a normal status line so your terminal keeps showing
// something useful instead of going blank.
//
// EVERY OPEN SESSION RUNS THIS, AND MOST OF THEM ARE REPORTING THE PAST.
// A session's `rate_limits` is whatever its LAST API response carried, and an
// idle session keeps re-rendering its status line with that reading for hours.
// Measured 2026-12-11, ten sessions on one account: host.log's 5h figure flipped
// 6% -> 71% -> 73% -> 6% -> 74% and the week 28/37/16/10% inside one minute,
// every reading carrying the SAME resets_at - one window, sampled at different
// moments by different sessions, each overwriting the last. Writing blindly also
// bumped written_at, so the host kept preferring this file over its fresh OAuth
// poll (72%/38% at the time). Within one window usage only ever RISES, so a
// reading is accepted only when it is a later window, or the same window at a
// percentage HIGHER than the one already held. See mergeWindow().
//
// ONE CACHE PER CLAUDE CONFIG DIR. `CLAUDE_CONFIG_DIR=~/.claude-x claude` is a
// second account with its own Keychain item; its readings are a different quota
// and must never land in the default account's file (the monotonic rule above
// would then show the max of two accounts). The default dir keeps the historical
// name; any other dir gets a suffix that is the SAME 8 hex chars Claude Code
// appends to that dir's Keychain service name (sha256 of the absolute path).

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_CONFIG_DIR = path.join(os.homedir(), ".claude");
const DEBUG_LOG = path.join(DEFAULT_CONFIG_DIR, "deckhand-statusline-debug.log");

// Two resets_at closer than this are the same window: the server's timestamp for
// one window is stable, but nothing promises it to the second.
const SAME_WINDOW_SLACK_SEC = 300;

function cachePath() {
  const raw = process.env.CLAUDE_CONFIG_DIR;
  if (!raw) return path.join(DEFAULT_CONFIG_DIR, "deckhand-rate-limits.json");
  const dir = path.resolve(raw.replace(/^~(?=$|\/)/, os.homedir()));
  if (dir === DEFAULT_CONFIG_DIR) return path.join(DEFAULT_CONFIG_DIR, "deckhand-rate-limits.json");
  const tag = crypto.createHash("sha256").update(dir).digest("hex").slice(0, 8);
  return path.join(DEFAULT_CONFIG_DIR, `deckhand-rate-limits-${tag}.json`);
}

// Returns "accept", "unchanged", "absent", or why the incoming reading is older.
function mergeWindow(held, incoming, nowSec) {
  if (!incoming || typeof incoming.used_percentage !== "number") return "absent";
  if (!held || typeof held.used_percentage !== "number") return "accept";
  const h = held.resets_at ?? 0;
  const i = incoming.resets_at ?? 0;
  // The held window is over: anything describing a live window replaces it.
  if (h && h <= nowSec) return i > nowSec ? "accept" : "expired";
  if (i > h + SAME_WINDOW_SLACK_SEC) return "accept";     // a later window
  if (i < h - SAME_WINDOW_SLACK_SEC) return "older-window";
  if (incoming.used_percentage > held.used_percentage) return "accept";
  // Equal is NOT news: ten idle sessions repeat the held figure every second, and
  // letting them refresh written_at would keep this file "newer" than an OAuth
  // poll that has since seen the quota rise.
  return incoming.used_percentage === held.used_percentage ? "unchanged" : "lower-in-window";
}

function debug(line) {
  try {
    fs.appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // best-effort debug trail only
  }
}

debug("invoked");

let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  let data;
  try {
    data = JSON.parse(input);
  } catch {
    process.exit(0);
  }

  const model = data.model?.display_name ?? "Claude";
  const rate = data.rate_limits ?? {};
  const fiveHour = rate.five_hour;
  const sevenDay = rate.seven_day;
  const CACHE_PATH = cachePath();

  // Merge with whatever we already have so an absent field (e.g. before the
  // first API response) doesn't blank out the last known good reading.
  let cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  } catch {
    // no cache yet, that's fine
  }

  const nowSec = Date.now() / 1000;
  let accepted = false;
  for (const [key, incoming] of [["five_hour", fiveHour], ["seven_day", sevenDay]]) {
    const verdict = mergeWindow(cache[key], incoming, nowSec);
    if (verdict === "accept") {
      cache[key] = incoming;
      accepted = true;
    } else if (verdict !== "absent" && verdict !== "unchanged") {
      debug(
        `stale ${key} ignored (${verdict}): ${incoming.used_percentage}% resets ${incoming.resets_at}` +
          ` vs held ${cache[key].used_percentage}% resets ${cache[key].resets_at}` +
          ` session=${String(data.session_id ?? "?").slice(0, 8)}`
      );
    }
  }
  // written_at means "a reading was last CONFIRMED current", which is what the host
  // weighs against its OAuth poll - so a rejected stale reading must not touch it.
  if (accepted) {
    cache.written_at = Date.now();
    const tmpPath = `${CACHE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(cache));
    fs.renameSync(tmpPath, CACHE_PATH);
  }

  // The terminal line shows THIS session's own reading, stale or not - it is
  // this session's status line, and the cache's job is not its job.
  const parts = [];
  if (fiveHour?.used_percentage != null) {
    parts.push(`5h: ${Math.round(fiveHour.used_percentage)}%`);
  }
  if (sevenDay?.used_percentage != null) {
    parts.push(`7d: ${Math.round(sevenDay.used_percentage)}%`);
  }

  console.log(parts.length ? `[${model}] | ${parts.join(" ")}` : `[${model}]`);
});
