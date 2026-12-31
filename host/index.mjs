// Deckhand host script: polls local Claude Code usage (host/claude-tokens.mjs) and streams
// it as JSON lines to the ELEGOO ESP32 display, over USB serial and/or BLE -
// whichever the device currently has connected. The two transports are
// independent: this script always tries both, and sends to whichever are
// live each tick.
//
// BLE needs to run inside DeckhandBLE.app (see that bundle's Info.plist) rather
// than as a bare `node` process - macOS's TCC framework kills a plain node
// process outright (not even a permission prompt) if it touches CoreBluetooth
// without an Info.plist declaring NSBluetoothAlwaysUsageDescription.
// In the RELEASED app the same job is done by `Deckhand Host.app` inside
// Deckhand.app (its own Node, started by a launch agent) - docs/reference/release.md.
// Everything below that says DeckhandBLE.app applies to that bundle too: same
// `open` for the Bluetooth prompt, same stdout with no reader, same execPath.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { createWriteStream, createReadStream, renameSync, statSync, appendFileSync, readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, unlinkSync, readdirSync } from "node:fs";
import readline from "node:readline";
import crypto from "node:crypto";
import { profileReader, profilePoller } from "./account-profiles.mjs";
import { KEYCHAIN_PREFIX } from "./claude-accounts.mjs";
import { codexAccountKey } from "./codex-accounts.mjs";
import { mergeById, mergeAntigravity } from "./sessions-merge.mjs";
import { readAntigravitySessions } from "./gemini-sessions.mjs";
import { readGeminiQuota, readGeminiQuotaFromCli, quotaField, ageQuota, antigravityDeviceUsage } from "./gemini-quota.mjs";
import {
  capUtf8,
  ANSWER_TEXT_MAX_BYTES as VOICE_ANSWER_TEXT_MAX_BYTES,
} from "./voice-answer.mjs";
import { resolveSessionId } from "./session-lookup.mjs";
import { pickTranscript, cwdFromLines, SCAN_LINES } from "./project-index.mjs";
import { makeProjectReplies, countUserTurns } from "./project-replies.mjs";
import { postToSessionInbox } from "./session-inbox.mjs";
import { verifyPrompt, verifyTypedAnswer, verifyResume } from "./typed-answer.mjs";
import { macTag, resolveMacTag } from "./host-tag.mjs";
import { accountKey } from "./account-id.mjs";
import { pickQuotaSource } from "./quota-source.mjs";
import { discoverConfigDirs, formatAccountsField } from "./claude-accounts.mjs";
import { splitCodexAccounts } from "./codex-accounts.mjs";
import { toAscii, deviceText } from "./to-ascii.mjs";
import { askChips } from "./ask-chips.mjs";
import { fitPayload } from "./wire-fit.mjs";
import { asciiFit, describeOffenders } from "./wire-ascii.mjs";
import { resolveMacEmoji } from "./mac-emoji.mjs";
import { lineTargetsUs, stripAddress } from "./line-address.mjs";
import { formatRunStartLine } from "./run-ledger.mjs";
import { classifyStall, stallMessage, makeAwaitTracker, describePending } from "./watchdog.mjs";
import { pickTokens } from "./ccusage.mjs";
import { makeClaudeTokens } from "./claude-tokens.mjs";
import { makeAgentSwitches, agentOf, describeOff } from "./agents.mjs";
import { readDisplayMode, DISPLAY_FILE, SOFTWARE_ONLY_PAIR_REFUSAL } from "./display-mode.mjs";
import { sessionFate, pidAlive, socketPid } from "./session-liveness.mjs";
// The wireless-pairing derivations. Pure functions with no I/O and no clock,
// pinned byte for byte against pairing.ino by pair-crypto-check.mjs - do not
// reimplement any of them here.
import {
  generateKeypair,
  deriveShared,
  deriveCode,
  deriveKey,
  pairProof,
} from "./pair-crypto.mjs";

const execFileAsync = promisify(execFile);
import {
  shouldRefreshCodex,
  windowExpired,
  rateLimitsHaveWindow,
  CODEX_BACKOFF_MS,
} from "./codex-refresh.mjs";
import { readCodexRateLimits, codexPollDue } from "./codex-rate-limits.mjs";

// Every await on the tick's path goes through track(), so a hang names its step
// (stallMessage). The tracker is module-level, not per tick: an orphaned chain's
// stuck step must still be visible after the watchdog has started a new one.
const tickAwaits = makeAwaitTracker();
const track = (name, promise) => tickAwaits.track(name, promise);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Spawned as `<this node> <script>`, NOT by executing the .bin shebang. That
// shebang is `#!/usr/bin/env node`, which needs `node` on PATH - and under
// launchd PATH is minimal, while this machine's node is nvm-managed at
// ~/.nvm/versions/node/<version>/bin and is on no standard path at all. The
// symptom was ugly and indirect: `env: node: No such file or directory` every
// tick, readUsage() throwing, no payload sent, and a device stuck on "waiting
// for the first update" while the host looked perfectly healthy.
//
// process.execPath is the node inside DeckhandBLE.app, so it always exists and
// never depends on PATH or on which node version happens to be selected - the
// same reason the mic decoder is spawned this way.

// When launched via `open DeckhandBLE.app` (needed for the Bluetooth permission
// prompt - see DeckhandBLE.app/Contents/Info.plist), stdout/stderr aren't
// inherited by whatever shell launched it, so console.log alone goes
// nowhere useful. Write directly to a log file too, always.
// PER-USER runtime directory, and the "per-user" part is load-bearing on a Mac
// with more than one account. All of this state used to sit at fixed
// /tmp/deckhand-* paths, which collide two ways: the second user's host cannot
// write files the first user created (they land mode 644, owned by whoever got
// there first), and - worse - the second user's session HOOK would read the
// first user's heartbeat, conclude a display was connected, and block up to 90s
// on every permission prompt with no device anywhere to answer it. Mode 0700 also
// means another account cannot read your heartbeat even by accident.
//
// The hook derives this identically (see claude-hooks/deckhand-session-hook.mjs);
// the two MUST agree or remote answering silently stops working. DECKHAND_TMP
// stays the override/test seam it already was, used verbatim when set.
const RUNTIME_DIR = process.env.DECKHAND_TMP || `/tmp/deckhand-${process.getuid()}`;
try {
  mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
} catch {
  // Nothing to fall back to; the writes below will surface it.
}
const LOG_FILE = path.join(RUNTIME_DIR, "host.log");
// ROTATED, because this appends a ~700-byte tick line every 5s: measured at 4.4 MB/day,
// ~131 MB/month. One previous generation is kept (.1) so a crash's context survives the
// rotation that follows it. Size is tracked from what we write rather than by stat()ing on
// every line - the counter is seeded from the existing file at startup.
const LOG_MAX_BYTES = 5 * 1024 * 1024;
let logStream = createWriteStream(LOG_FILE, { flags: "a" });
let logBytes = 0;
try {
  logBytes = statSync(LOG_FILE).size;
} catch {
  logBytes = 0;
}
function rotateLogIfNeeded() {
  if (logBytes < LOG_MAX_BYTES) return;
  const old = logStream;
  logBytes = 0;
  try {
    renameSync(LOG_FILE, `${LOG_FILE}.1`); // replaces any previous generation
  } catch {
    return; // couldn't rotate (permissions, races) - keep writing to the same file
  }
  logStream = createWriteStream(LOG_FILE, { flags: "a" });
  old.end();
}
// ---------------------------------------------------------------------------
// RESTART LEDGER — how we find out whether the supervisor is earning its place.
//
// A supervisor cannot be proven correct by argument; only time tells you whether
// it is catching anything. But a restart used to leave almost no trace - launchd
// keeps no history and the host's log simply resumed mid-stream - so a month
// later you would be no wiser. One line per start fixes that, and turns "is this
// working?" into something you can read off `deckhand-service.sh status`.
//
// The interesting column is "last tick", not "duration". A run that lasted 5h
// but whose last tick was 4h before it ended did not die - it HUNG, which is the
// exact failure that started all this, and the pair of numbers tells them apart.
// It costs no per-tick I/O: the tick heartbeat is already written every 5s, so
// the previous run's final tick is simply read back from it at startup.
//
// BUT THE TWO COLUMNS HAVE DIFFERENT LIFETIMES, and conflating them is what made
// this ledger lie for its first 182 entries. The duration comes from this file,
// under ~/.claude, which survives everything; the last tick comes from the
// heartbeat in the runtime dir under /tmp, WHICH MACOS CLEARS AT BOOT. So a
// missing heartbeat is the ordinary state after a reboot and means "unknown",
// never "hung". run-ledger.mjs keeps the two apart and is the tested half.
const RUN_STATE = path.join(os.homedir(), ".claude", "deckhand-run-state.json");
// DURABLE LAST-CONTACT, PER DEVICE, and it exists because every power-off
// measurement this project has attempted died on the same missing number. The
// device CANNOT supply elapsed: RTC_DATA_ATTR survives a deep sleep but board 2
// leaves power-off through a reset, which clears it, and hostNowSec() is
// seconds-since-midnight with no date - so a multi-day off period is ambiguous
// to the device by construction. Its own receipt says as much ("Elapsed is the
// Mac's to supply"). The Mac then supplied it by hand three times and lost it
// three times: a /tmp wipe took the collector, a recreated host.log took a day,
// and a week-long run had to be reconstructed from two log lines and a date
// subtraction. This file is the half the device cannot hold.
const POWER_STATE = path.join(os.homedir(), ".claude", "deckhand-power-state.json");
const POWER_STATE_MIN_WRITE_MS = 20000;   // BATT lands ~1/min per link, x2 transports
let powerStateWroteAt = 0;
const RESTART_LOG = path.join(os.homedir(), ".claude", "deckhand-restarts.log");
let runStartedAt = Date.now();
let watchdogFires = 0;
let suspendResumes = 0;   // machine sleeps, kept apart from real hangs

function readJsonSync(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function recordRunStart() {
  const prev = readJsonSync(RUN_STATE);
  const beat = readJsonSync(HOST_ALIVE);
  let n = 1;
  if (prev) {
    n = (prev.startNumber || 0) + 1;
    // The arithmetic lives in run-ledger.mjs so run-ledger-check.mjs can test
    // it. A missing endReason means the previous run never got to record one
    // (SIGKILL, or the machine went down under it), and a missing heartbeat
    // means /tmp was cleared - which is NOT a hang, and used to be reported as
    // the longest possible one. See that file's header.
    try {
      appendFileSync(RESTART_LOG, formatRunStartLine({ n, prev, beat, at: Date.now() }));
    } catch {}
  }
  try {
    writeFileSync(
      RUN_STATE,
      JSON.stringify({ startNumber: n, startedAt: runStartedAt, pid: process.pid, watchdogFires: 0, suspendResumes: 0 })
    );
  } catch {}
}

// Best-effort and synchronous: this runs on the way out, so a stream would not
// flush in time (measured - the buffered line is simply lost).
function recordRunEnd(reason) {
  const cur = readJsonSync(RUN_STATE);
  if (!cur || cur.pid !== process.pid) return; // a newer run owns the file now
  // The heartbeat's own last tick, copied here because a clean exit now deletes
  // the heartbeat (removeOwnHeartbeat) - and the ledger's "last tick" came from it.
  // Without this every clean restart was logged "last tick unknown (no heartbeat
  // left behind - /tmp cleared?)" (seen on the first 0.1.5 start). It is the
  // heartbeat's time, NOT now: a hung host stopped by SIGTERM must still read as
  // hung, and its heartbeat is exactly as stale as the hang.
  const beat = readJsonSync(HOST_ALIVE);
  const lastTickAt = beat?.pid === process.pid ? beat.at : undefined;
  try {
    writeFileSync(
      RUN_STATE,
      JSON.stringify({ ...cur, watchdogFires, suspendResumes, endReason: reason, endedAt: Date.now(), lastTickAt })
    );
  } catch {}
}

// A CLEAN EXIT TAKES ITS HEARTBEAT WITH IT. The menu bar reads "running" as "the
// heartbeat was written in the last 12s", so a host stopped by Stop or Restart
// used to look alive for up to 12s after it was gone - the window kept saying
// Running beside a Stop button, and a click read as having done nothing. Only OUR
// heartbeat is removed (its `pid`): a restart's new host may already have written
// its own. The session hook reads the same file, and a missing heartbeat already
// means "no display connected" to it, which is now simply true sooner.
function removeOwnHeartbeat() {
  try {
    if (readJsonSync(HOST_ALIVE)?.pid === process.pid) unlinkSync(HOST_ALIVE);
  } catch {}
}

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => {
    recordRunEnd(sig);
    removeOwnHeartbeat();
    process.exit(0);
  });
}

// A death must leave evidence. Everything above writes through a STREAM, whose
// buffered contents are lost if the process exits before it drains - so the two
// handlers below append synchronously instead. Without this, the host simply
// vanished and the log's last line was an ordinary tick, which tells you nothing
// about why. (Zero crash reports have ever been filed for this bundle, so the
// deaths we have seen were exits and hangs, not signals.)
function logFatalSync(label, err) {
  const line = `${new Date().toISOString()} ${label}: ${err?.stack || err}\n`;
  try {
    appendFileSync(LOG_FILE, line);
  } catch {
    // last resort only - if even this fails there is nowhere left to record it
  }
  try {
    process.stderr.write(line);
  } catch {}
}

// An unhandled rejection TERMINATES the process on modern Node. For a status
// display that is the wrong trade: one stray rejection in a peripheral path
// (a transcript read, a voice child) should not take the screen down with it.
// Log it loudly and keep serving; the watchdog covers the loop itself.
process.on("unhandledRejection", (reason) => {
  logFatalSync("UNHANDLED REJECTION (continuing)", reason);
});

// An uncaught exception leaves the process in an unknown state, so this one does
// exit - but only after recording why, so the supervisor's restart has a cause
// attached to it rather than an unexplained gap in the log.
process.on("uncaughtException", (err) => {
  logFatalSync("UNCAUGHT EXCEPTION (exiting)", err);
  recordRunEnd(`uncaught exception: ${err?.message || err}`);
  process.exit(1);
});

const rawLog = console.log.bind(console);
const rawError = console.error.bind(console);
function writeLog(line) {
  logStream.write(line);
  logBytes += Buffer.byteLength(line);
  rotateLogIfNeeded();
}
console.log = (...args) => {
  writeLog(args.map(String).join(" ") + "\n");
  rawLog(...args);
};
console.error = (...args) => {
  writeLog(args.map(String).join(" ") + "\n");
  rawError(...args);
};

// FALLBACK quota source: written by ~/.claude/deckhand-statusline.mjs, which
// Claude Code invokes after every assistant message in a *terminal* session
// (the desktop app and VS Code extension never fire it, so this can go
// hours-stale). Kept as the fallback for when the OAuth endpoint below
// fails or changes shape. See https://code.claude.com/docs/en/statusline
const RATE_LIMIT_CACHE = path.join(os.homedir(), ".claude", "deckhand-rate-limits.json");

// PRIMARY quota source: the same endpoint Claude Code's own /usage screen
// uses. Works with zero sessions open, and the numbers are account-wide
// (terminal, VS Code, desktop app, and claude.ai all draw from the same
// 5h/7d windows). Undocumented, so any failure just falls back to the
// statusLine cache above. Authenticated with the OAuth token Claude Code
// stores in the macOS Keychain; we only ever READ that token - if it's
// expired we retry the Keychain once (Claude Code rotates it) and
// otherwise give up until the next poll, rather than refreshing it
// ourselves and risking invalidating Claude Code's session.
const OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const OAUTH_KEYCHAIN_SERVICE = "Claude Code-credentials";
// Token refresh (so an always-on host isn't stuck when the ~8h access token
// expires and no Claude Code surface is running to renew it - the app-only
// case). Same public OAuth client Claude Code uses; we only ever exchange a
// still-valid refresh token, then write the rotated tokens straight back to the
// same keychain item so Claude Code stays in sync. Verified interoperable.
const OAUTH_TOKEN_URL = "https://console.anthropic.com/v1/oauth/token";
const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const OAUTH_REFRESH_MARGIN_MS = 5 * 60_000; // refresh this long before expiry
// Gentle cadence: the endpoint rate-limits bursty callers (observed HTTP
// 429 after several rapid host restarts), and quota % barely moves in five
// minutes anyway.
const OAUTH_POLL_INTERVAL_MS = 5 * 60_000;
const OAUTH_429_BACKOFF_MS = 15 * 60_000;
// Last successful fetch, persisted so host restarts (one per firmware flash
// during development) neither lose good data nor fire a burst of startup
// polls into the endpoint's rate limiter.
const OAUTH_CACHE_FILE = path.join(RUNTIME_DIR, "oauth-usage.json");

// Written by ~/.claude/deckhand-session-hook.mjs (registered for SessionStart,
// UserPromptSubmit, Stop, SessionEnd). One file per session_id; MARKED ENDED
// (status: "ended"), not deleted, on SessionEnd - see the hook for why. This is
// what powers the SESSIONS tab.
const SESSIONS_DIR = path.join(os.homedir(), ".claude", "deckhand-sessions");
// 20 min with no update = treat as dead - but ONLY for a record with no better
// evidence. A Claude session whose process is still running is kept however quiet it
// is, and one whose process has gone is ended at once (host/session-liveness.mjs):
// this guess used to delete live sessions waiting on long background tasks.
const SESSION_STALE_MS = 20 * 60 * 1000;
// How long an ENDED record survives before this host deletes its file, which is
// what makes the device's ghost row eventually retire. A deliberate "it ended"
// signal is unambiguous - unlike SESSION_STALE_MS above, which is a GUESS at a
// terminal that closed without ever telling us - so this grace period answers a
// different question and can be far shorter: not "how long before we give up
// waiting for a heartbeat" but "how long should a session that we KNOW is gone
// stay visible so a person glancing at the device sees where it went".
//
// TWO MINUTES. Short enough that the SESSIONS tab (five rows, or one expanded
// card - the measured normal case) does not fill up with corpses: at the 5s tick
// this host runs, a handful of sessions ending in the same couple of minutes is
// already an unusual burst, and anything older than that is exactly what the
// new PROJECTS tab (Tasks 5-7) and the floating count line below the list
// (sessions.ino's countLineY()) exist to answer instead - "ended Nm ago" on the
// glass is a notice, not an archive. Long enough that it survives at least one
// missed tick without disappearing before anyone saw it, and that a duration
// past the first minute ("1m ago") is legible before it's retired - a session
// that goes stale in under a minute would spend its entire visible life saying
// "0s ago" through "59s ago" and retire as those digits are still changing.
const SESSION_ENDED_GRACE_MS = 2 * 60 * 1000;
// Every transcript ever written, live or long ended - the fallback transcriptPathFor
// scans when a session isn't in the live map.
const PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");

// Must match Serial.begin() in the firmware exactly - a mismatch yields pure
// garbage, not a degraded link. Stays at 115200: every higher rate silently drops
// bytes on this CH340 (measured 87% at 230400, 81-94% at 460800, unusable at
// 921600). See the note at Serial.begin() in the firmware.
const BAUD_RATE = 115200;
const POLL_INTERVAL_MS = 5000;
// Every child process this host spawns is bounded. An un-timed execFile is the
// same hazard as an un-timed await: it does not throw, it just never returns.
const KEYCHAIN_TIMEOUT_MS = 10_000;   // `security` blocks on a locked keychain
const VOICE_CHILD_TIMEOUT_MS = 180_000; // whisper/mic-wav are slow but not endless
// THE FLOOR BELOW WHICH WHISPER IS GUESSING, NOT HEARING. mic-wav.mjs already
// measures the loudest 100ms RMS against the quietest and prints the ratio, with its
// own note that "speech needs ~15-20dB to transcribe well" - and the host threw that
// number away. It should not have: on near-silence Whisper does not return an empty
// string, it INVENTS a plausible one. Three consecutive 1.3-1.9s captures of a user
// who had stopped talking all came back "Thank you." - a phrase the model is known to
// emit over silence, indistinguishable from a real answer once it is in the draft.
// This repo already refuses a capture under 98% complete for exactly this reason; a
// capture with no signal in it is the same hazard arriving by a different road.
//
// 8dB, not the 15-20 mic-wav names: that figure is "transcribes WELL", and rejecting
// everything below it would throw away marginal speech that is still the user's. This
// is the "nothing was said" floor - silence measures 0-3dB, real speech measured 13.3
// raw on this hardware.
const MIN_CAPTURE_SNR_DB = 8;
// MEASURE THE FILE WHISPER IS ACTUALLY GIVEN. mic-wav prints TWO figures and the
// first one - `=> signal-to-noise:` - is the RAW capture, taken before the de-rumble
// pass. Whisper is then run on latest-clean.wav, the FILTERED one, whose own figure
// mic-wav prints on the `filtered :` line. mic-wav's notes put the gap at +10 to
// +12dB, and this floor is 8: so the raw reading refused takes whose filtered signal
// was comfortably fine, and the margin it left against real speech (13.3 raw on this
// hardware) was ~5dB - a fan, a fridge, or holding the board further away.
//
// `n/a` on either line means the ratio was UNDEFINED, not zero (see mic-wav): null is
// returned and nothing is refused, which is the only safe reading of "no measurement".
function captureSnrDb(stdout) {
  const t = String(stdout || "");
  // The filtered line first; the raw one only if the filter never ran.
  const m = /filtered\s*:.*?=>\s*(-?[\d.]+)\s*dB/.exec(t) ||
            /signal-to-noise:\s*(-?[\d.]+)\s*dB/.exec(t);
  return m ? Number(m[1]) : null;   // null = mic-wav said nothing; never refuse on that
}
const RECONNECT_INTERVAL_MS = 3000;
// Mirrors REMOTE_WAIT_MS in claude-hooks/deckhand-session-hook.mjs, per agent.
// ADVISORY ONLY - it drives the keyboard's countdown and nothing else. If the
// hook's value ever changes and this is missed, the countdown is wrong and no
// decision is affected. It must never gate whether an answer is sent.
// Mirrors the hook's REMOTE_WAIT_MS per agent, for the keyboard's countdown ONLY -
// it never gates whether an answer is accepted. Claude Code's wait now defaults to
// "forever", read from the same config file the hook reads, so the two cannot drift
// apart by editing one of them. When the wait is effectively unlimited there is
// nothing meaningful to count down to, so `ask.sec` is omitted entirely and the
// device draws no countdown rather than a 24-hour one.
const REMOTE_WAIT_CONFIG = path.join(os.homedir(), ".claude", "deckhand-remote-wait");
function configuredWaitMs() {
  let raw = "";
  try {
    raw = readFileSync(REMOTE_WAIT_CONFIG, "utf8").trim().toLowerCase();
  } catch {
    return null; // no config = the hook's default, which is unlimited
  }
  if (!raw || raw === "forever" || raw === "0") return null;
  const secs = Number.parseFloat(raw);
  if (!Number.isFinite(secs) || secs <= 0) return null;
  return secs * 1000;
}
const HOOK_WAIT_MS = { cc: configuredWaitMs(), cx: 15_000 };

// Drop a file at this path to send a one-off command to the device over
// whichever transport(s) are already open. Opening a FRESH USB connection
// pulses the CH340's reset line and reboots the ESP32, which is not what you
// want when e.g. triggering recalibration - the command has to ride an
// already-open connection instead.
// WHICH SESSION STATES ACCEPT A MESSAGE FROM THE DEVICE, defined ONCE because two
// places read it and they must not drift: the tick publishes `pnonce` for exactly
// these, and handleTypedPrompt refuses anything else on arrival. `asking` is absent
// on purpose - a session with a pending prompt is answered through the ask screen,
// which has its own frame, its own nonce and its own kind check.
const MSG_OK_STATUS = new Set(["waiting", "working"]);
const COMMAND_TRIGGER_PATH = path.join(os.homedir(), ".claude", "deckhand-device-command");

// Nordic UART Service - must match the UUIDs in deckhand_display.ino exactly.
// noble wants lowercase, no dashes.
const BLE_SERVICE_UUID = "6e400001b5a3f393e0a9e50e24dcca9e";
const BLE_RX_CHAR_UUID = "6e400002b5a3f393e0a9e50e24dcca9e";
const BLE_TX_CHAR_UUID = "6e400003b5a3f393e0a9e50e24dcca9e"; // device -> host notifications

// Remote answers: the device sends "ANSWER <id12> <pid> <optionIdx>" when
// the user taps an option on an asking session's detail screen; we write it
// where the (blocked, waiting) session hook picks it up and turns it into a
// real hook decision.
//
// The device and the Mac RACE for this: the hook only ever waits on a
// PermissionRequest, whose dialog Claude Code shows concurrently, so both
// surfaces are live and the first answer wins. See the measured note at the top
// of claude-hooks/deckhand-session-hook.mjs for why that event and not the
// PreToolUse one.
const ANSWERS_DIR = path.join(os.homedir(), ".claude", "deckhand-answers");
// Heartbeat the session hook checks before blocking on a remote answer.
const HOST_ALIVE = path.join(RUNTIME_DIR, "host-alive");
// The device's own battery reading, from its BATT line (once a minute). Kept with
// the time it arrived, because that line stops the instant the link drops and a
// reading from an hour ago is not a battery level - the same reason quotaAgeSec
// exists for the OAuth cache.
// ONE READING PER DEVICE, keyed by senderKey() - see the BATT handler for why a
// single global conflated two boards. The heartbeat still publishes ONE `batt`,
// because that is what the menu bar draws; batteryForHeartbeat() says which one
// and labels it.
const battByDevice = new Map(); // senderKey -> { device, mv, pct, state, leftMin, at }
// A CEILING, because the keys are not stable. An UNNAMED link keys on its port
// path and CLAUDE.md's own note is that ports renumber, so every path a board has
// ever enumerated under used to leave a permanent entry that nothing deleted - and
// the heartbeat's `batts` array republished every dead one of them every 5 seconds,
// so the menu bar's list could only grow and would list phantom boards.
const MAX_BATT_DEVICES = 8; // the same ceiling as MAX_PAIRED_DEVICES: this Mac's boards, not a history

// Dropped when the link that fed it closes - UNLESS the same device is still
// reachable on another link, which is the ordinary cabled-and-BLE case and where
// deleting would blank a battery that is still being reported.
function forgetBatteryFor(key) {
  if (!key || !battByDevice.has(key)) return;
  for (const l of liveLinks()) if (senderKey(l.id) === key) return;
  battByDevice.delete(key);
  console.log(
    `Battery: dropped the reading filed under ${key} - its last link closed, so nothing behind it can refresh it.`
  );
}
// The prune above needs a close handler to name the key. A board that RENUMBERS
// while the host runs leaves a key no close handler will ever name again, so the
// store is bounded as well as pruned. Oldest reading goes first.
function boundBatteryStore() {
  while (battByDevice.size > MAX_BATT_DEVICES) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [k, b] of battByDevice) if (b.at < oldestAt) [oldestAt, oldestKey] = [b.at, k];
    if (oldestKey === null) return;
    battByDevice.delete(oldestKey);
    console.log(
      `Battery: evicted the oldest reading (${oldestKey}) - more than ${MAX_BATT_DEVICES} devices have reported, ` +
        `and ports renumber, so this store is bounded rather than a history.`
    );
  }
}

// THE DEVICE'S OWN "how should my messages land" CHOICE, keyed and pruned
// EXACTLY like battByDevice above, and for the same reason: two boards can
// disagree, and the priority applies to messages from THAT board. A single
// global would mean whichever board spoke last decided for both - the same
// defect a single `lastBatt` had, arrived at from the other end.
//
// This is the first device SETTING the host stores at all. Theme, brightness and
// sound never leave the panel; MSGPRI does, so there is now a second thing in the
// per-device family and it follows the first's shape rather than inventing one.
const msgPriByDevice = new Map(); // senderKey -> { device, priority, at }

// Dropped when the link that fed it closes - UNLESS the same device is still
// reachable on another link (the ordinary cabled-and-BLE case). A COPY of
// forgetBatteryFor's rule rather than a call into it, because the two stores hold
// different things and folding them into one function would mean a future third
// store either joins a growing switch or quietly does not get pruned at all.
function forgetMsgPriorityFor(key) {
  if (!key || !msgPriByDevice.has(key)) return;
  for (const l of liveLinks()) if (senderKey(l.id) === key) return;
  msgPriByDevice.delete(key);
  console.log(
    `Inbox: dropped the send priority filed under ${key} - its last link closed, ` +
      `so messages attributed to it fall back to the default until it says MSGPRI again.`
  );
}
// The same ceiling and the same reason: an UNNAMED link keys on its port path,
// ports renumber, and a key no close handler will ever name again would otherwise
// live forever.
function boundMsgPriorityStore() {
  while (msgPriByDevice.size > MAX_BATT_DEVICES) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [k, v] of msgPriByDevice) if (v.at < oldestAt) [oldestAt, oldestKey] = [v.at, k];
    if (oldestKey === null) return;
    msgPriByDevice.delete(oldestKey);
    console.log(`Inbox: evicted the oldest send priority (${oldestKey}) - this store is bounded, not a history.`);
  }
}

// The device the Mac's surfaces mean: the selection when it is actually
// reporting, else the freshest reading there is. Falling back to the freshest is
// what keeps a single unnamed board (a host that attached mid-run and never saw
// a HELLO) showing a battery at all, which is how this behaved before.
function batteryForHeartbeat() {
  const want = selectedDevice || bleDeviceName || primaryUsbName();
  let best = null;
  for (const b of battByDevice.values()) {
    if (want && b.device === want) return b;
    if (!best || b.at > best.at) best = b;
  }
  return best;
}
// STARTS at 20 - the pre-negotiation ATT payload, which works in the worst case -
// and is RAISED when the device reports the MTU it actually negotiated. The host
// cannot learn this itself: noble reports no MTU on macOS, re-measured today
// (`peripheral.mtu` is undefined and there is no maxValueSize either), which is
// why this was a hard 20 for so long.
// MEASURED on a real link by forcing the size by hand, same 7.8KB payload:
//     20 -> 2944ms (2.7 KB/s)    60 -> 1356ms (5.4)    180 -> 938ms (8.4)
// So a 3.1x speedup was being left on the table. It is NOT safe to hard-code
// 180: a Mac that does not negotiate up leaves the MTU at 23, and CoreBluetooth
// DROPS an oversized write-without-response silently, so the link would simply
// appear dead. Hence device-reported rather than assumed.
const BLE_CHUNK_MIN = 20;
const BLE_CHUNK_MAX = 180;    // the largest value measured working here
let bleChunkSize = BLE_CHUNK_MIN;
// The per-link reports behind that one number. The firmware reports each BLE
// link's negotiated MTU separately and broadcasts every one of them, so with two
// Macs on one board this Mac sees the other's too; nothing on the wire says which
// index is ours, so the SMALLEST of them is what bleChunkSize follows. Cleared on
// disconnect: link indices are reused, and a stale 23 from a link that is gone
// would hold every later connection at the 20-byte floor for ever.
const bleMtuByLink = new Map();  // "link=<i>" -> negotiated ATT MTU

// ---------- Remote-answer authentication (A + B), MULTI-PAIRING ----------
// This Mac remembers MANY devices, each with its OWN secret, so a pairing is the
// couple (this Mac, that device). That isolation is the point: forgetting one
// device revokes only that pair, and a leaked key can't authenticate answers
// coming from any other device.
//
//   { version: 2, hostId, devices: [ { name, secret, label, lastSeen } ], selected }
//
// `hostId` is this Mac's stable identity. It goes to the device on PROVISION and
// rides in every payload, so a device paired with several Macs knows which of
// its stored keys to sign an answer with. v1 files ({ secret, device }) are
// migrated in place on first load, keeping the existing pair working.
const PAIR_FILE = path.join(os.homedir(), ".claude", "deckhand-secret");
const MAX_PAIRED_DEVICES = 8;
let hostId = "";                 // this Mac, e.g. "9f3c1a20"
let hostLabel = os.hostname().replace(/\.local$/, "");
// Its short display form for the device's rows is currentMacTag(), below - re-read per
// tick so a rename from the menu bar shows without a restart.
// Which Claude account this Mac polls - see host/account-id.mjs. Refreshed at the
// OAuth cadence, not per tick: ~/.claude.json can run to megabytes.
let acctKey = "";
// A person's own name for the account ("work"), sanitised and capped exactly like
// a DECKHAND_MAC_TAG override. Unset = the device names the account by its Mac.
const acctTag = process.env.DECKHAND_ACCOUNT_TAG ? macTag("", process.env.DECKHAND_ACCOUNT_TAG) : "";
async function refreshAccountKey() {
  try {
    acctKey = accountKey(JSON.parse(await fs.readFile(path.join(os.homedir(), ".claude.json"), "utf8")));
  } catch (e) {
    // Absent file = signed out, clear. Any other failure (a half-written file, a parse
    // error) keeps the last good key: dropping it would split this Mac off as its own
    // account on the device for up to a whole refresh interval.
    if (e && e.code === "ENOENT") acctKey = "";
  }
}
const MAC_EMOJI_FILE = path.join(os.homedir(), ".claude", "deckhand-mac-emoji");
// Re-read per tick rather than cached at startup: the menu-bar picker writes this file
// and the change should show on the device within a tick, not at the next restart.
function currentMacEmoji() {
  let file = "";
  try {
    file = readFileSync(MAC_EMOJI_FILE, "utf8");
  } catch {
    // not set
  }
  return resolveMacEmoji({ env: process.env.DECKHAND_MAC_EMOJI || "", file });
}
// The person's own name for this Mac (MACTAG, from the menu-bar's "Mac Name..."), the
// icon's sibling and re-read per tick for the same reason. It exists because the
// automatic tag is the hostname's last word, and two Macs of one model collide: both
// of the owner's MacBook Pros published "pro", so two PROJECTS rows - which carry the
// text tag and not the icon - read identically. See resolveMacTag() for the order.
const MAC_TAG_FILE = path.join(os.homedir(), ".claude", "deckhand-mac-tag");
function currentMacTag() {
  let file = "";
  try {
    file = readFileSync(MAC_TAG_FILE, "utf8");
  } catch {
    // not set - the hostname's tag
  }
  return resolveMacTag({ hostname: hostLabel, env: process.env.DECKHAND_MAC_TAG || "", file });
}
let pairedDevices = [];          // [{ name, secret, label, lastSeen }]
let selectedDevice = "";         // "" = auto (talk to any remembered device)
// There is no single "the device on USB" any more - see the USB transport
// section. Each link carries its own `name`, and this is the one the Mac's own
// surfaces (the heartbeat's `device`, a bare FORGET) mean by "the USB device":
// the selection if it is actually plugged in, else the first named link. It is
// deliberately NOT used to authenticate anything - deviceNameFor() is.
function primaryUsbName() {
  if (selectedDevice && usbLinks.some((l) => l.name === selectedDevice)) return selectedDevice;
  return usbLinks.find((l) => l.name)?.name ?? "";
}
let bleDeviceName = "";          // device currently on BLE
// May the device DECIDE prompts, not just display them? On by default, because
// it costs the Mac nothing: the hook only ever waits on a PermissionRequest, and
// Claude Code shows that dialog concurrently - so the two surfaces race and the
// first answer wins. Turn it off to make the device a read-only mirror.
// Persisted alongside the pairings; toggled from the menu-bar app.
let remoteAnswer = true;

const deviceEntry = (name) => pairedDevices.find((d) => d.name === name) ?? null;
// A device name is always "Deckhand-XXXX" with XXXX from the eFuse MAC. Validate
// it before it can ever become a pairing: during the baud experiments, corrupted
// HELLO lines (garbled by a mismatched rate) minted junk entries like
// "Deckhand-\ufffd\ufffd\u0002v2", which burn slots in a list capped at
// MAX_PAIRED_DEVICES and would eventually push a real device out.
const VALID_DEVICE_NAME = /^Deckhand-[0-9A-Fa-f]{4}$/;
const isValidDeviceName = (n) => typeof n === "string" && VALID_DEVICE_NAME.test(n);


// The device we're actually talking to on a given transport. Answers are
// verified with THAT device's key, never a blanket one.
// BLE always knows who it connected to. USB learns the name from HELLO, which
// the device only bursts for ~15s after boot - so if we attached mid-run we may
// not have it, and fall back to the device we believe is selected. That's safe:
// if the guess is wrong the HMAC simply fails and the answer is rejected.
function deviceNameFor(via) {
  // A PAIRING LINK HAS NO PAIRED DEVICE, BY CONSTRUCTION. It is opened to
  // create a key, so until PAIRDONE there is none - and falling through to the
  // usb/selected branch would attribute an ANSWER or PROMPT arriving there to
  // whichever Mac-side pairing happened to be current. It fails CLOSED either
  // way (the HMAC is checked against that other device's key, which this peer
  // does not have), but the refusal would then name the wrong subject, and a
  // log line that misnames its subject is the class this repo keeps paying
  // for. "" means "no paired device", which is exactly true here.
  if (via === "pair") return "";
  if (via === "ble") return bleDeviceName;
  const link = usbLinkFor(via);
  if (link?.name) return link.name;
  // THE FALLBACK IS ONLY SAFE WHILE THERE IS ONE USB LINK. With two boards
  // cabled, guessing "it must be the selected device" would attribute one
  // board's ANSWER to the other - and since the HMAC is then checked against
  // that other board's key it fails closed, but under a log line naming the
  // wrong device, which is the class of defect this repo keeps paying for. With
  // several links an unnamed one is honestly unknown: "" makes the answer
  // unverifiable and the refusal names the LINK it came in on.
  if (usbLinks.length <= 1) return selectedDevice;
  return "";
}

// The identity a duplicate is judged against. THE DEVICE NAME WHEN WE HAVE IT,
// the link id when we do not - never the line alone. The device transmits every
// answer on both of its transports, so one device's two copies must collapse;
// two DIFFERENT devices sending the same line (the same option index on the same
// prompt, which is entirely ordinary) must not. Keying on the line alone did the
// first and, with two boards, would silently do the second - dropping a real
// answer, or worse, letting the surviving one be attributed to whichever device
// happened to speak first. An unnamed link falls back to its own id rather than
// to a shared bucket, so two unknown devices are still two senders.
const senderKey = (via) => deviceNameFor(via) || via;

// How a refusal names where the line came from. The pairing link is named as
// such rather than left to read as an unknown ble/usb device, because those are
// different facts: one is a device we could not identify, the other is a link
// that cannot have an identity yet.
function senderDescription(via, from) {
  if (via === "pair")
    return "over the PAIRING link, which is unauthenticated by construction (no key exists until PAIRDONE)";
  return `via ${linkLabel(via)}${from ? ` from ${from}` : " (unknown device)"}`;
}

async function loadPairing() {
  let p = null;
  try {
    p = JSON.parse(await fs.readFile(PAIR_FILE, "utf8"));
  } catch {
    // no file yet
  }
  if (p && Array.isArray(p.devices)) {
    hostId = p.hostId ?? "";
    const before = p.devices.length;
    pairedDevices = p.devices.filter((d) => d && d.secret && isValidDeviceName(d.name));
    if (pairedDevices.length !== before)
      console.log(`Auth: dropped ${before - pairedDevices.length} malformed device name(s) from the pairing file.`);
    selectedDevice = p.selected ?? "";
    // Absent (a file written before this flag existed) means ON - the default.
    remoteAnswer = p.remoteAnswer !== false;
  } else if (p && p.secret) {
    // ---- migrate v1: a single { secret, device } becomes one entry ----
    hostId = "";
    pairedDevices = p.device
      ? [{ name: p.device, secret: p.secret, label: "", lastSeen: Date.now() }]
      : [];
    selectedDevice = p.device ?? "";
    console.log(
      `Auth: migrated pairing file to multi-device format${p.device ? ` (kept ${p.device})` : ""}.`
    );
  }
  if (!hostId) {
    hostId = crypto.randomBytes(4).toString("hex");
    console.log(`Auth: this Mac's pairing id is ${hostId} (${hostLabel}).`);
  }
  // A selection pointing at a device we no longer remember is meaningless.
  if (selectedDevice && !deviceEntry(selectedDevice)) selectedDevice = "";
  await savePairing();
}

async function savePairing() {
  const body = {
    version: 2,
    hostId,
    hostLabel,
    devices: pairedDevices,
    selected: selectedDevice,
    remoteAnswer,
  };
  await fs
    .writeFile(PAIR_FILE, JSON.stringify(body, null, 2), { mode: 0o600 })
    .catch((e) => console.error("Auth: could not save pairing file:", e.message));
  // writeFile's `mode` only applies when it CREATES the file, so a pre-existing
  // file (restored from a backup, copied between machines, made by an older
  // build) would keep whatever loose permissions it had. This holds every
  // device's key now, so tighten it every time.
  await fs.chmod(PAIR_FILE, 0o600).catch(() => {});
}

// Find this device's pairing, minting a fresh per-pair key the first time we
// meet it. Only ever called for a device seen over USB, which is the trusted
// link - a BLE peer can't talk us into creating a pairing for itself.
// A `secret` is supplied ONLY by the wireless-pairing path, where both ends
// derived the same key from the exchange rather than the Mac minting one. It
// routes through here rather than pushing its own entry so the MAX_PAIRED_DEVICES
// eviction stays in one place.
async function rememberDevice(name, secret = "") {
  let entry = deviceEntry(name);
  if (!entry) {
    entry = { name, secret: secret || crypto.randomBytes(16).toString("hex"), label: "", lastSeen: 0 };
    pairedDevices.push(entry);
    // Oldest-seen entries fall off the end rather than growing without bound.
    if (pairedDevices.length > MAX_PAIRED_DEVICES) {
      pairedDevices.sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0));
      const dropped = pairedDevices.splice(MAX_PAIRED_DEVICES);
      for (const d of dropped) console.log(`Auth: forgot ${d.name} (pairing list full).`);
    }
    console.log(
      secret
        ? `Auth: new pairing with ${name} (key derived on both sides, never transmitted).`
        : `Auth: new pairing with ${name} (its own key).`
    );
  } else if (secret && entry.secret !== secret) {
    entry.secret = secret;
    console.log(`Auth: replaced ${name}'s key with the one just derived wirelessly.`);
  }
  entry.lastSeen = Date.now();
  await savePairing();
  return entry;
}

// Per-prompt nonce so an ANSWER can't be replayed and is bound to one
// prompt. Same nonce is sent for a given pid across ticks (the device HMACs
// whatever it last received); pruned once the prompt is long gone.
const askNonces = new Map(); // pid -> { nonce, seen, first }
// There is deliberately NO parked-transcript store any more. A spoken answer used to
// be held here for five minutes, republished as ask.voiceText on every tick, and
// confirmed by the device signing a hash of it. The transcript now goes to the
// device ONCE, as voice.text on the exchange that produced it, and becomes an
// ordinary editable draft - so a copy kept here could only ever disagree with what
// the human actually sends back.
// Nonce for a typed MESSAGE to a READY session. askNonces cannot serve this: it is
// keyed by an ask's pid, and a READY session has no pending prompt and therefore no
// pid at all. Keyed by the FULL session id, since the payload's id is truncated to
// 12 characters and the device signs against that shorter form.
const promptNonces = new Map(); // full session id -> { nonce, seen }
function nonceForSession(id) {
  let e = promptNonces.get(id);
  if (!e) {
    e = { nonce: crypto.randomBytes(8).toString("hex"), seen: Date.now() };
    promptNonces.set(id, e);
  } else {
    e.seen = Date.now();
  }
  return e.nonce;
}
// SINGLE USE. A captured frame must not be able to re-run the same instruction, and
// unlike an answer - which the Mac's own dialog would have closed - nothing else
// here would stop a replay.
function consumeSessionNonce(id) {
  promptNonces.delete(id);
}
function nonceForPid(pid) {
  let e = askNonces.get(pid);
  if (!e) {
    // `first` is set ONCE and never rewritten. `seen` cannot serve this purpose:
    // it is refreshed on every tick below so the entry survives pruning, so a
    // countdown derived from it would sit at the full budget forever.
    e = { nonce: crypto.randomBytes(8).toString("hex"), seen: Date.now(), first: Date.now() };
    askNonces.set(pid, e);
  } else {
    e.seen = Date.now();
  }
  return e.nonce;
}
// THE RESUME NONCE. One per HOST PROCESS, not one per session, and that is
// forced rather than chosen: a resumable session is by definition not in the
// live list (it ended, or it belongs to a project on this disk that this Mac
// has never had live), so there is no record to hang a per-session nonce off
// and nothing publishing one for it. It rides in every tick payload as
// `rnonce` - the device stores it per link and signs with the key of the Mac
// that published it - and it is ROTATED on every accepted RESUME, which gives
// the same single-use property consumeSessionNonce() gives a typed message:
// the identical captured frame can never run a second time.
//
// Not pruned on a timer, unlike its two neighbours above. Those expire because
// they are credentials for a specific session that may stop being messageable
// while the device still holds one; this one names no session at all (the id
// is signed alongside it, never implied by it), the device is re-issued it
// every ~5s, and expiring it would only make a resume typed a minute after the
// last tick fail for a reason nobody could see.
let resumeNonceValue = crypto.randomBytes(8).toString("hex");
function resumeNonce() { return resumeNonceValue; }
function rotateResumeNonce() { resumeNonceValue = crypto.randomBytes(8).toString("hex"); }

function pruneNonces() {
  const now = Date.now();
  for (const [pid, e] of askNonces) if (now - e.seen > 60_000) askNonces.delete(pid);
  // Same window: a session that stops being READY stops having its nonce refreshed
  // below, so it must not leave a usable credential behind.
  for (const [id, e] of promptNonces) if (now - e.seen > 60_000) promptNonces.delete(id);
}

// Keyed with the secret of the DEVICE that sent the answer, so a device we're
// paired with can only ever authenticate as itself.
function expectedHmac(deviceName, nonce, pid, idx) {
  const entry = deviceEntry(deviceName);
  if (!entry) return "";
  return crypto
    .createHmac("sha256", entry.secret)
    .update(`${nonce}:${pid}:${idx}`)
    .digest("hex")
    .slice(0, 16);
}

async function readRateLimits() {
  try {
    return JSON.parse(await fs.readFile(RATE_LIMIT_CACHE, "utf8"));
  } catch {
    return {}; // no statusline invocation yet this session
  }
}

function minutesUntilMs(epochMs) {
  if (!epochMs) return null;
  return Math.max(0, Math.round((epochMs - Date.now()) / 60000));
}

// One quota window as the tick line and the device receive it. Two things the
// raw sources do not guarantee:
// - A WHOLE percent. Claude Code's statusLine cache has written
//   `28.000000000000004`, which reached the tick line verbatim as
//   `5h=28.000000000000004%`; the menu bar's integer parse rejected it and the 5h
//   figure vanished from the bar and the menu while 7d (a clean `3`) survived.
// - A window that has not ALREADY RESET. That same cache carried a five_hour whose
//   resets_at was 20 hours in the past, so the host reported `28% (resets 0m)` - a
//   percentage from a window that no longer exists. quotaAgeSec could not flag it:
//   the file had been written a minute earlier. Past its reset the used figure is
//   unknown, not the old one, so both fields go null and every surface shows `?`.
function quotaWindow(pct, resetsAtMs) {
  if (resetsAtMs && resetsAtMs <= Date.now()) return { pct: null, resetInMin: null };
  return {
    pct: typeof pct === "number" && Number.isFinite(pct) ? Math.round(pct) : null,
    resetInMin: minutesUntilMs(resetsAtMs),
  };
}

// ---------- OAuth usage polling ----------
let oauthUsage = null; // last successful fetch, plus fetchedAt
let quotaCacheForeignLogged = false; // edge-logged, see pickQuotaSource()
let quotaCacheRewindLogged = false;  // the same, for reason "rewind"
try {
  oauthUsage = JSON.parse(await fs.readFile(OAUTH_CACHE_FILE, "utf8"));
} catch {
  // no persisted snapshot yet
}

// The 429 back-off deadline survives host restarts here. The host restarts
// on every firmware flash during development, and an immediate poll per
// restart once compounded into an hours-long rate-limit penalty.
// Codex usage refresh. The free read (codex-rate-limits.mjs) runs every 5 minutes; the
// two stamps below guard its fallback, a real Codex turn - see codex-refresh.mjs for why
// that is a quota-spending decision. Both stamps are PERSISTED for the same reason the
// OAuth poller's are: this host restarts often, and an in-memory guard would let every
// restart spend another turn.
const CODEX_ATTEMPT_STATE = path.join(RUNTIME_DIR, "codex-refresh-attempt.json");
const CODEX_BACKOFF_STATE = path.join(RUNTIME_DIR, "codex-refresh-backoff.json");
const CODEX_POLL_STATE = path.join(RUNTIME_DIR, "codex-poll-attempt.json");
// Absolute, and overridable. NOT a bare "codex": launchd gives this process a minimal
// PATH, which is exactly how ccusage's `#!/usr/bin/env node` shebang failed invisibly -
// env: node: No such file or directory every tick, with the device stuck on "waiting
// for the first update" while everything else looked healthy.
const CODEX_BIN = process.env.CODEX_BIN || path.join(os.homedir(), ".local", "bin", "codex");
// The refresh turn runs here so its rollout can be recognised and skipped: it is a real
// Codex thread, and without this it would appear on the device as a session nobody
// started, for up to SESSION_STALE_MS.
const CODEX_REFRESH_CWD = path.join(RUNTIME_DIR, "codex-refresh");
// Codex records the RESOLVED cwd, and on macOS /tmp is a symlink to /private/tmp - so
// the rollout says /private/tmp/deckhand-501/codex-refresh while RUNTIME_DIR says
// /tmp/... and a string compare misses. Found exactly that way: the phantom session row
// this skip exists to prevent appeared anyway, complete with a typed-message nonce.
// Resolved lazily and cached, because the directory does not exist until the first
// refresh creates it (realpath throws on a missing path).
let codexRefreshCwdReal = null;
function isCodexRefreshCwd(cwd) {
  if (!cwd) return false;
  if (cwd === CODEX_REFRESH_CWD) return true;
  if (codexRefreshCwdReal === null) {
    try {
      codexRefreshCwdReal = realpathSync(CODEX_REFRESH_CWD);
    } catch {
      return false; // not created yet: nothing of ours can have produced this rollout
    }
  }
  return cwd === codexRefreshCwdReal;
}
const CODEX_REFRESH_ENABLED = (process.env.DECKHAND_CODEX_REFRESH || "on").toLowerCase() !== "off";
const CODEX_LOGIN_TIMEOUT_MS = 15_000; // `codex login status` makes no model call
const CODEX_REFRESH_TIMEOUT_MS = 120_000; // one tiny turn; bounded like every child here

const OAUTH_BACKOFF_STATE = path.join(RUNTIME_DIR, "oauth-backoff.json");
// Last poll ATTEMPT (success OR failure), persisted across restarts. The
// back-off file only exists after a 429; this bounds every network hit to at
// most one per poll interval regardless of how many times the host restarts,
// so a burst of dev reflashes can't escalate the endpoint's rate limiter.
const OAUTH_ATTEMPT_STATE = path.join(RUNTIME_DIR, "oauth-attempt.json");

async function readOauthCredential(service = OAUTH_KEYCHAIN_SERVICE) {
  // `security` blocks indefinitely on a locked keychain or an auth prompt, so
  // every call to it is bounded - an unbounded one stalls the OAuth chain.
  const { stdout } = await execFileAsync("security", [
    "find-generic-password",
    "-s",
    service,
    "-w",
  ], { timeout: KEYCHAIN_TIMEOUT_MS });
  return JSON.parse(stdout);
}

// Exchange the (still-valid) refresh token for a fresh access token and write
// the rotated tokens back into the SAME keychain item in place, preserving
// every other field Claude Code stored. Only ever called when the access token
// is expired/near-expiry; refuses if the refresh token itself is expired (that
// needs a real re-login, and we must not hammer the token endpoint).
async function refreshOauthToken(cred, retried = false, service = OAUTH_KEYCHAIN_SERVICE) {
  const o = cred.claudeAiOauth;
  if (!o?.refreshToken) throw new Error("no refresh token in Keychain");
  const triedToken = o.refreshToken;
  // Deliberately NOT pre-rejecting on refreshTokenExpiresAt. That timestamp
  // goes stale: the endpoint rotates the refresh token without always restating
  // its lifetime, so the value we hold can describe a token we no longer have.
  // Refusing on it stranded a perfectly good credential ("refresh token expired"
  // while Claude Code itself was working fine). The server is authoritative -
  // ask it, and treat only its rejection as a real logout.

  const resp = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: o.refreshToken,
      client_id: OAUTH_CLIENT_ID,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    // 400/401 from the token endpoint is the server saying this grant is dead
    // (invalid_grant) - that IS a real re-login, unlike a 5xx or a timeout.
    let detail = "";
    try {
      const e = await resp.json();
      detail = e.error || e.error_description || "";
    } catch {}
    if (resp.status === 400 || resp.status === 401) {
      // Refresh tokens ROTATE, and Claude Code itself refreshes the same one we
      // do - so "invalid_grant" often just means it beat us to it and our copy
      // is one generation stale. Re-read the keychain: if the stored token has
      // moved on, retry once with the current one instead of declaring a
      // logout. Only a genuinely dead grant should ask the user to sign in.
      if (!retried) {
        const fresh = await readOauthCredential(service).catch(() => null);
        const newTok = fresh?.claudeAiOauth?.refreshToken;
        if (newTok && newTok !== triedToken) {
          console.log("OAuth: refresh token had been rotated elsewhere - retrying with the current one.");
          return refreshOauthToken(fresh, true, service);
        }
      }
      throw new Error(
        `refresh rejected${detail ? ` (${detail})` : ""} - sign in to Claude Code again`
      );
    }
    throw new Error(`token refresh HTTP ${resp.status}`);
  }
  const d = await resp.json();
  if (!d.access_token) throw new Error("refresh response missing access_token");

  const now = Date.now();
  o.accessToken = d.access_token;
  if (d.expires_in) o.expiresAt = now + d.expires_in * 1000;
  if (d.refresh_token) {
    o.refreshToken = d.refresh_token; // rotates - MUST persist
    // New token, and the response didn't say how long it lives: drop the old
    // expiry instead of carrying it forward, or it ends up describing the
    // token we just replaced (which is what stranded us in the first place).
    if (d.refresh_token_expires_in) o.refreshTokenExpiresAt = now + d.refresh_token_expires_in * 1000;
    else delete o.refreshTokenExpiresAt;
  } else if (d.refresh_token_expires_in) {
    o.refreshTokenExpiresAt = now + d.refresh_token_expires_in * 1000;
  }

  // Update the keychain item in place (-U), matched by its own account + service.
  // Value passed as a direct argv (no shell) so the token bytes aren't mangled.
  const meta = (await execFileAsync("security", ["find-generic-password", "-s", service],
    { timeout: KEYCHAIN_TIMEOUT_MS })).stdout;
  const acct = (meta.match(/"acct"<blob>="([^"]*)"/) || [])[1];
  if (!acct) throw new Error("could not read keychain account");
  await execFileAsync("security", [
    "add-generic-password", "-U", "-a", acct, "-s", service, "-w", JSON.stringify(cred),
  ], { timeout: KEYCHAIN_TIMEOUT_MS });
  console.log(`OAuth: refreshed access token${service === OAUTH_KEYCHAIN_SERVICE ? "" : ` for ${service}`} (valid ${(d.expires_in / 3600).toFixed(1)}h), rotated tokens persisted.`);
  return o.accessToken;
}

// A currently-valid access token, refreshing proactively if it's expired or
// within the margin. Returns { token, cred } so a 401 can trigger one reactive
// retry without re-reading.
async function getFreshAccessToken(service = OAUTH_KEYCHAIN_SERVICE) {
  const cred = await readOauthCredential(service);
  const o = cred.claudeAiOauth;
  if (!o?.accessToken) throw new Error("no OAuth token in Keychain");
  if (!o.expiresAt || o.expiresAt < Date.now() + OAUTH_REFRESH_MARGIN_MS) {
    return { token: await refreshOauthToken(cred, false, service), cred, refreshed: true };
  }
  return { token: o.accessToken, cred, refreshed: false };
}

async function fetchOauthUsage(token) {
  return fetch(OAUTH_USAGE_URL, {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
}

function parseOauthUsage(data) {
  // Per-model weekly caps live in the limits array as "weekly_scoped"
  // entries; we only surface Fable's since that's the scarce one.
  const fableLimit = (data.limits ?? []).find(
    (l) => l.kind === "weekly_scoped" && /fable/i.test(l.scope?.model?.display_name ?? "")
  );
  return {
    fiveHourPct: data.five_hour?.utilization ?? null,
    fiveHourResetsAtMs: data.five_hour?.resets_at ? Date.parse(data.five_hour.resets_at) : null,
    sevenDayPct: data.seven_day?.utilization ?? null,
    sevenDayResetsAtMs: data.seven_day?.resets_at ? Date.parse(data.seven_day.resets_at) : null,
    weekFablePct: fableLimit?.percent ?? null,
    fetchedAt: Date.now(),
  };
}

async function pollOauthUsage() {
  // Claude switched OFF in Settings > Agents: no network call, just look again at the
  // usual interval. The back-off and spacing stamps are left alone, so switching it
  // back on resumes exactly where the limiter allows.
  if (!agentSwitches().claude) {
    setTimeout(pollOauthUsage, OAUTH_POLL_INTERVAL_MS);
    return;
  }
  try {
    // Still inside a persisted back-off window (possibly from a previous
    // run of this script)? Wait it out instead of re-tripping the limit.
    try {
      const state = JSON.parse(await fs.readFile(OAUTH_BACKOFF_STATE, "utf8"));
      const waitMs = state.notBefore - Date.now();
      if (waitMs > 0) {
        console.error(`OAuth usage: honoring back-off, retrying in ${Math.ceil(waitMs / 60000)}m`);
        setTimeout(pollOauthUsage, waitMs);
        return;
      }
    } catch {
      // no back-off state, proceed
    }

    // Minimum spacing between network hits, enforced across restarts. Each
    // restart is a fresh process that would otherwise poll immediately with a
    // stale cache; persisting the last ATTEMPT time (not just successes) keeps
    // a burst of reflashes to one hit per interval, so we never escalate the
    // limiter. Cheap files, so this is belt-and-suspenders with the back-off.
    try {
      const { at } = JSON.parse(await fs.readFile(OAUTH_ATTEMPT_STATE, "utf8"));
      const sinceAttempt = Date.now() - at;
      if (sinceAttempt >= 0 && sinceAttempt < OAUTH_POLL_INTERVAL_MS) {
        setTimeout(pollOauthUsage, OAUTH_POLL_INTERVAL_MS - sinceAttempt);
        return;
      }
    } catch {
      // no attempt record, proceed
    }

    // Read the token fresh on every poll (cheap at this cadence). Claude Code
    // rotates it; holding a cached copy once pinned the poller in a rate-limit
    // loop while the Keychain already had a good token. Refresh proactively if
    // it's expired/near-expiry so an always-on host survives the app being shut.
    // The account key is re-read HERE, beside the token and after both early returns,
    // so a /login (account switch) is labelled together with the quota it fetches: a
    // poll that skips the network (back-off, spacing) keeps publishing the OLD
    // account's cached quota, and this call relabelling that with the new key would
    // file one account's numbers under the other on the device. (The independent
    // OAUTH_POLL_INTERVAL_MS refresh at startup still can, inside a back-off - see
    // docs/reference/usage-tab.md's known limits.)
    await refreshAccountKey();
    const { token, cred, refreshed } = await getFreshAccessToken();

    // Record the attempt BEFORE the network call so a failure (429, timeout)
    // still counts against the spacing above - otherwise a failing endpoint
    // would let every restart retry immediately.
    await fs.writeFile(OAUTH_ATTEMPT_STATE, JSON.stringify({ at: Date.now() })).catch(() => {});

    let resp = await fetchOauthUsage(token);
    // A 401 with a token we didn't just refresh means it was rejected anyway
    // (revoked/rotated elsewhere) - refresh once and retry, never in a loop.
    if (resp.status === 401 && !refreshed) {
      console.error("OAuth usage: 401 on a non-expired token, refreshing once and retrying");
      resp = await fetchOauthUsage(await refreshOauthToken(cred));
    }
    if (resp.status === 429) {
      const retryAfterSec = parseInt(resp.headers.get("retry-after") ?? "", 10);
      const backoffMs = Number.isFinite(retryAfterSec)
        ? Math.min(retryAfterSec * 1000, 60 * 60_000)
        : OAUTH_429_BACKOFF_MS;
      await fs
        .writeFile(OAUTH_BACKOFF_STATE, JSON.stringify({ notBefore: Date.now() + backoffMs }))
        .catch(() => {});
      console.error(`OAuth usage: rate limited, backing off ${Math.ceil(backoffMs / 60000)}m`);
      setTimeout(pollOauthUsage, backoffMs);
      return;
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    await fs.rm(OAUTH_BACKOFF_STATE, { force: true });

    oauthUsage = parseOauthUsage(await resp.json());
    await fs.writeFile(OAUTH_CACHE_FILE, JSON.stringify(oauthUsage)).catch(() => {});
  } catch (err) {
    // Keep any previous oauthUsage; readUsage falls back to the statusLine
    // cache once it's older than OAUTH_FRESH_MS.
    console.error(`OAuth usage: ${err.message} (statusLine cache will be used)`);
  }
  setTimeout(pollOauthUsage, OAUTH_POLL_INTERVAL_MS);
}

// ---------- Extra Claude accounts on this Mac (menu-bar only) ----------
// A second account is a second CLAUDE_CONFIG_DIR with its own Keychain item - see
// host/claude-accounts.mjs. Each is polled like the default one (same endpoint, same
// token refresh, same 5-minute spacing) but with its OWN back-off and attempt files,
// so one account being rate-limited never holds the other back. Its readings go on the
// tick line as `accts=` for the menu-bar app and NOWHERE ELSE: the device's payload is
// unchanged (usage.ino keys accounts by link, one per Mac).
const currentProfiles = profileReader(os.homedir());
let profiles = currentProfiles();
const extraAccounts = new Map();   // tag -> { label, dir, service, usage, state }
let extraAccountsSig = "";
const extraStateFile = (kind, tag) => path.join(RUNTIME_DIR, `oauth-${kind}-${tag}.json`);
// Started this long after the default poll, so a restart never fires two at once.
const EXTRA_ACCOUNTS_FIRST_DELAY_MS = 20_000;

async function discoverExtraAccounts() {
  let entries = [];
  try {
    entries = await fs.readdir(os.homedir());
  } catch {}
  const automatic = discoverConfigDirs({
    home: os.homedir(),
    envList: process.env.DECKHAND_CLAUDE_CONFIG_DIRS,
    homeEntries: entries,
    hasClaudeJson: (d) => existsSync(path.join(d, ".claude.json")),
  });
  const linked = profiles.filter(p => p.agent === "claude")
    .map(p => ({ ...p, service: KEYCHAIN_PREFIX + "-" + p.tag }));
  return [...linked, ...automatic.filter(a => !linked.some(p => p.tag === a.tag))];
}

// Names only (no -w): whether the account is signed in at all, without reading a secret.
async function keychainHasItem(service) {
  try {
    await execFileAsync("security", ["find-generic-password", "-s", service], { timeout: KEYCHAIN_TIMEOUT_MS });
    return true;
  } catch (err) {
    if (err.code === 44) return false; // item not found
    throw err; // a locked Keychain or timeout must not erase the last reading
  }
}

async function pollOneExtraAccount(e, seen) {
  // The same account signed into two dirs is ONE quota: show it once, as the main one.
  let key = "";
  try {
    key = accountKey(JSON.parse(await fs.readFile(path.join(e.dir, ".claude.json"), "utf8")));
  } catch {}
  if (key && key === acctKey) return (e.state = "same-as-main");
  if (!key && e.id) return (e.state = "signed-out");
  if (key && seen.has(key)) return (e.state = "duplicate");
  if (e.usage && e.usage.owner !== key) e.usage = null;
  if (!(await keychainHasItem(e.service))) return (e.state = "signed-out");
  if (key) seen.add(key);

  try {
    const { notBefore } = JSON.parse(await fs.readFile(extraStateFile("backoff", e.tag), "utf8"));
    if (notBefore > Date.now()) return (e.state = "backoff");
  } catch {}
  try {
    const { at } = JSON.parse(await fs.readFile(extraStateFile("attempt", e.tag), "utf8"));
    const since = Date.now() - at;
    // A few seconds short of the interval, so the 5-minute loop never skips every other poll.
    if (since >= 0 && since < OAUTH_POLL_INTERVAL_MS - 10_000) return (e.state = e.usage ? "ok" : "spacing");
  } catch {}

  const { token, cred, refreshed } = await getFreshAccessToken(e.service);
  await fs.writeFile(extraStateFile("attempt", e.tag), JSON.stringify({ at: Date.now() })).catch(() => {});
  let resp = await fetchOauthUsage(token);
  if (resp.status === 401 && !refreshed) resp = await fetchOauthUsage(await refreshOauthToken(cred, false, e.service));
  if (resp.status === 429) {
    const retryAfterSec = parseInt(resp.headers.get("retry-after") ?? "", 10);
    const backoffMs = Number.isFinite(retryAfterSec) ? Math.min(retryAfterSec * 1000, 60 * 60_000) : OAUTH_429_BACKOFF_MS;
    await fs.writeFile(extraStateFile("backoff", e.tag), JSON.stringify({ notBefore: Date.now() + backoffMs })).catch(() => {});
    console.error(`OAuth usage (${e.label}): rate limited, backing off ${Math.ceil(backoffMs / 60000)}m`);
    return (e.state = "backoff");
  }
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  await fs.rm(extraStateFile("backoff", e.tag), { force: true });
  e.usage = { ...parseOauthUsage(await resp.json()), owner: key };
  await fs.writeFile(extraStateFile("usage", e.tag), JSON.stringify(e.usage)).catch(() => {});
  return (e.state = "ok");
}

let extraTimer, extraBusy = false, extraPending = false;
async function pollExtraAccounts() {
  if (extraBusy) { extraPending = true; return; }
  clearTimeout(extraTimer);
  extraBusy = true;
  try {
    await updateClaudeAccounts();
  } catch {
    console.error("Claude account discovery failed. Will retry.");
  } finally {
    extraBusy = false;
    extraTimer = setTimeout(pollExtraAccounts, extraPending ? 0 : OAUTH_POLL_INTERVAL_MS);
    extraPending = false;
  }
}
async function updateClaudeAccounts() {
  if (agentSwitches().claude) {
    const found = await discoverExtraAccounts();
    for (const tag of [...extraAccounts.keys()]) if (!found.some((a) => a.tag === tag)) extraAccounts.delete(tag);
    const seen = new Set();
    for (const a of found) {
      if (!agentSwitches().claude) break;
      let e = extraAccounts.get(a.tag);
      if (!e) {
        e = { ...a, usage: null, state: "new" };
        // The last reading survives a restart, aged honestly by its own fetchedAt.
        try {
          e.usage = JSON.parse(await fs.readFile(extraStateFile("usage", a.tag), "utf8"));
        } catch {}
        extraAccounts.set(a.tag, e);
      }
      Object.assign(e, { label: a.label, dir: a.dir, service: a.service, id: a.id });
      try {
        await pollOneExtraAccount(e, seen);
      } catch (err) {
        e.state = "error";
        console.error(`OAuth usage (${e.label}): ${err.message}`);
      }
    }
    // Logged when the SET changes, not per poll.
    const sig = [...extraAccounts.values()].map((e) => `${e.label}:${e.state === "backoff" || e.state === "spacing" ? "ok" : e.state}`).join(",");
    if (sig !== extraAccountsSig) {
      extraAccountsSig = sig;
      console.log(sig
        ? `Claude accounts: also polling ${[...extraAccounts.values()].map((e) => `${e.label} (${e.state})`).join(", ")}`
        : "Claude accounts: only the default one on this Mac.");
    }
  }
}

// One reading per extra account for the tick line. The account's own statusLine cache
// (deckhand-rate-limits-<tag>.json, written only if that dir has deckhand's statusLine)
// competes with its OAuth reading under the SAME rule as the default account's.
async function readExtraAccounts() {
  const out = [];
  for (const e of extraAccounts.values()) {
    if (["new", "duplicate", "same-as-main", "signed-out"].includes(e.state) ||
        (e.id && !profiles.some(p => p.id === e.id))) continue;
    let cache = {};
    try {
      cache = JSON.parse(await fs.readFile(path.join(os.homedir(), ".claude", `deckhand-rate-limits-${e.tag}.json`), "utf8"));
    } catch {}
    if (!e.usage && !cache.written_at) continue;
    const useOauth = pickQuotaSource(e.usage, cache).useOauth;
    const at = useOauth ? e.usage.fetchedAt : cache.written_at;
    const five = useOauth
      ? quotaWindow(e.usage.fiveHourPct, e.usage.fiveHourResetsAtMs)
      : quotaWindow(cache.five_hour?.used_percentage, cache.five_hour?.resets_at ? cache.five_hour.resets_at * 1000 : null);
    const seven = useOauth
      ? quotaWindow(e.usage.sevenDayPct, e.usage.sevenDayResetsAtMs)
      : quotaWindow(cache.seven_day?.used_percentage, cache.seven_day?.resets_at ? cache.seven_day.resets_at * 1000 : null);
    if (five.pct == null && seven.pct == null) continue;
    out.push({
      agent: "claude",
      key: e.tag,
      label: e.label,
      windows: [
        { min: 300, pct: five.pct, resetMin: five.resetInMin },
        { min: 10080, pct: seven.pct, resetMin: seven.resetInMin },
      ],
      ageSec: at ? Math.round((Date.now() - at) / 1000) : null,
    });
  }
  return out;
}

// Truncates a long path to fit the device's screen, keeping the most
// specific (rightmost) part, which is the part worth reading at a glance.
function truncatePath(p, maxLen) {
  if (!p || p.length <= maxLen) return p;
  return "..." + p.slice(-(maxLen - 3));
}

// Two facts, ONE tail read. Claude Code doesn't hand the model to most hook events
// (desktop-app sessions never see it at all), and it doesn't hand over the session title
// at all - but the transcript records both: every assistant message carries its model,
// and Claude Code writes `ai-title` records (plus `custom-title` if you named the session
// yourself). Reading the file twice would double the I/O for every session on every 5s
// tick, so both come out of the same 64KB window.
//
// Taking the LAST occurrence of each matters: it tracks a mid-session /model switch and a
// retitled session, which a SessionStart-time snapshot would not.
const RE_MODEL = /"model":"(claude-[a-z0-9.-]+)"/g;
const RE_AI_TITLE = /"aiTitle":"((?:[^"\\]|\\.)*)"/g;
const RE_CUSTOM_TITLE = /"customTitle":"((?:[^"\\]|\\.)*)"/g;
// What you last asked this session, verbatim. Claude Code writes a `last-prompt` record
// for it, which is the most informative single line about what a session is actually
// doing - far better than model+branch for "which one was this again?".
const RE_LAST_PROMPT = /"lastPrompt":"((?:[^"\\]|\\.)*)"/g;

// Seconds since LOCAL midnight, which is the device's own clock format (it ticks
// hostSecondsSinceMidnight forward with millis() between polls). Deliberately not an
// epoch: `long` on ESP32 is 32-bit and a millisecond epoch overflows it - the bug that
// silently broke the voice card. Returns -1 when the moment isn't today, so the device
// can say "earlier" instead of printing a time from a different day as if it were now.
function secondsSinceMidnight(ms) {
  if (!ms) return -1;
  const d = new Date(ms), now = new Date();
  if (d.toDateString() !== now.toDateString()) return -1;
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

function lastMatch(re, text) {
  re.lastIndex = 0; // shared global regex - a stale lastIndex would skip the start
  let m, last = "";
  while ((m = re.exec(text)) !== null) last = m[1];
  return last;
}

// The captured group is still JSON-escaped, and the device's font renders control bytes
// as garbage, so unescape then flatten to a single line.
function cleanTitle(raw) {
  if (!raw) return "";
  let s = raw;
  try {
    s = JSON.parse(`"${raw}"`);
  } catch {
    // keep the raw text rather than losing the title over one odd escape
  }
  return s.replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
}

// A string the caller may KEEP: a fresh flat copy. A regex capture is a sliced string
// that pins the whole text it was matched in (and String.replace() that matches
// nothing hands the same slice back), so anything cached from transcriptInfo's 64KB
// window would hold the window. See cwdFromLines() in project-index.mjs for the 104MB
// that cost when a cache held captures.
const ownString = (s) => (s ? Buffer.from(s, "utf8").toString("utf8") : s);

// path -> { mtimeMs, size, info }. transcriptInfo() runs for every live session on
// every 5s tick (twice for a FOCUSed one) and for each row of a PROJSESS reply; the
// transcript changes only when its session writes, so most of those reads returned
// what the last one did. Keyed on mtime AND size, so any append re-reads. Bounded by
// count because PROJSESS walks up to a project's whole transcript list.
const TX_INFO_CACHE_MAX = 64;
const txInfoCache = new Map();

async function transcriptInfo(transcriptPath) {
  const out = { model: "", title: "", prompt: "", startedMs: 0 };
  if (!transcriptPath) return out;
  try {
    const fh = await fs.open(transcriptPath, "r");
    try {
      const st = await fh.stat();
      const { size } = st;
      const hit = txInfoCache.get(transcriptPath);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === size) {
        txInfoCache.delete(transcriptPath);
        txInfoCache.set(transcriptPath, hit); // touch: most recently used goes last
        return { ...hit.info };
      }
      // When the session began. Taken from the transcript's birthtime rather than adding
      // a field to the hook: a hook change would need reinstalling into ~/.claude before
      // it did anything, and this stat is already paid for.
      out.startedMs = st.birthtimeMs || st.ctimeMs || 0;
      const len = Math.min(size, 64 * 1024);
      if (len === 0) return out;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      // The window can slice a line in half; that's harmless here because every regex
      // needs its closing quote, so a truncated record simply doesn't match.
      const text = buf.toString("utf8");
      const model = lastMatch(RE_MODEL, text);
      if (model) out.model = model.replace(/-\d{8}$/, ""); // drop dated suffixes
      // A title you set yourself outranks a generated one.
      out.title = cleanTitle(lastMatch(RE_CUSTOM_TITLE, text) || lastMatch(RE_AI_TITLE, text));
      out.prompt = cleanTitle(lastMatch(RE_LAST_PROMPT, text));
      out.model = ownString(out.model);
      out.title = ownString(out.title);
      out.prompt = ownString(out.prompt);
      txInfoCache.delete(transcriptPath);
      txInfoCache.set(transcriptPath, { mtimeMs: st.mtimeMs, size, info: { ...out } });
      while (txInfoCache.size > TX_INFO_CACHE_MAX) txInfoCache.delete(txInfoCache.keys().next().value);
      return out;
    } finally {
      await fh.close();
    }
  } catch {
    return out; // transcript missing/unreadable - fall back to the hook's values
  }
}

// The PROJECT name, not the current directory's name. The hook rewrites `cwd` on
// every event with Claude Code's live working directory, so a `cd` into a
// subdirectory renamed the session on the device mid-task ("core" became "host").
// The git repo ROOT is stable across any `cd` within the repo and is what a person
// means by "the project", so use that and fall back to the raw cwd outside a repo.
//
// Cached by cwd: this runs per session per 5s tick, and spawning git that often for
// an answer that never changes is waste.
const repoRootCache = new Map();
async function projectName(cwd) {
  if (!cwd) return "unknown";
  if (repoRootCache.has(cwd)) return repoRootCache.get(cwd);
  let name = path.basename(cwd) || "unknown";
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      timeout: 1000,
    });
    const root = stdout.trim();
    if (root) name = path.basename(root);
  } catch {
    // not a git repo (or no git) - the directory name is the best we have
  }
  repoRootCache.set(cwd, name);
  return name;
}

async function gitBranch(cwd) {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "branch", "--show-current"], {
      timeout: 1000,
    });
    return stdout.trim();
  } catch {
    return ""; // not a git repo, or git not available
  }
}

// ---------- Codex sessions + usage ----------
// Codex has no hook mechanism, so nothing can push state at us the way
// deckhand-session-hook.mjs does for Claude Code. What it does have is a rollout
// JSONL per thread, appended live, plus a cheap index of threads. So this half is
// PULL, not push, and everything below is derived by reading those files.
//
// Where the facts come from (verified against real rollouts on this machine):
//   sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl - the file's MTIME is the activity
//   time; see codexRolloutFiles for why session_index.jsonl is NOT used:
//     session_meta   (first record)  -> cwd, originator, thread_source
//     turn_context   (once per turn) -> cwd, model
//     event_msg task_started/task_complete -> working vs idle
//     event_msg token_count -> .rate_limits, which is the usage number
const CODEX_DIR = path.join(os.homedir(), ".codex");
const CODEX_SESSIONS_DIR = path.join(CODEX_DIR, "sessions");

// Discovery walks the rollout files and uses each file's MTIME as the activity time.
// It deliberately does NOT use session_index.jsonl, even though that file exists and
// looks like exactly the right index: Codex appends to a rollout LIVE but only
// rewrites the index later, so a thread being actively used reads as 26 minutes idle
// in the index while its rollout was touched 1 minute ago. Keying freshness off the
// index made an in-progress Codex session invisible on the device - the first thing
// that went wrong in real use.
// Walking is cheap (one directory per day, a couple of dozen files after months of
// use) so it happens every tick rather than being cached into staleness. An earlier
// version cached id->path lookups INCLUDING misses, which permanently hid any thread
// whose rollout did not exist yet at first look.
async function codexRolloutFiles(sessionsDir = CODEX_SESSIONS_DIR) {
  const out = [];
  const stack = [sessionsDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) {
        // rollout-<ISO timestamp>-<uuid>.jsonl - the id is the trailing uuid
        const stem = e.name.slice("rollout-".length, -".jsonl".length);
        const id = stem.slice(-36);
        try {
          const st = await fs.stat(full);
          out.push({ id, file: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          /* vanished between readdir and stat */
        }
      }
    }
  }
  return out;
}

// HEAD **and** TAIL, not the whole file: session_meta is the FIRST record (cwd,
// thread_source) while status and rate_limits are in the LAST ones, and a long thread's
// rollout runs to megabytes. Two windows keep this O(1) per thread. A window can slice
// a line in half, so every line is parsed defensively.
const CODEX_READ_BYTES = 65536;
async function readCodexRollout(file) {
  let fh;
  try {
    fh = await fs.open(file, "r");
    const { size } = await fh.stat();
    const bufs = [];
    const head = Buffer.alloc(Math.min(CODEX_READ_BYTES, size));
    await fh.read(head, 0, head.length, 0);
    bufs.push(head);
    if (size > CODEX_READ_BYTES) {
      const tailLen = Math.min(CODEX_READ_BYTES, size - CODEX_READ_BYTES);
      const tail = Buffer.alloc(tailLen);
      await fh.read(tail, 0, tailLen, size - tailLen);
      bufs.push(tail);
    }
    const out = {};
    for (const buf of bufs) {
      for (const line of buf.toString("utf8").split("\n")) {
        if (!line.startsWith("{")) continue;
        if (USAGE_ONLY && !line.includes('"session_meta"') && !line.includes('"rate_limits"')) continue;
        let d;
        try {
          d = JSON.parse(line);
        } catch {
          continue; // a partial line at a window edge, or a write in flight
        }
        const p = d.payload && typeof d.payload === "object" ? d.payload : {};
        if (d.type === "session_meta") {
          out.cwd = p.cwd || out.cwd;
          // Which account wrote this thread (codex-accounts.mjs). Never logged.
          if (typeof p.creator_account_id === "string") out.account = p.creator_account_id;
          out.threadSource = p.thread_source || out.threadSource;
        } else if (d.type === "turn_context") {
          if (p.cwd) out.cwd = p.cwd; // later turns win: this is the LIVE cwd
          if (p.model) out.model = p.model;
        } else if (d.type === "event_msg") {
          if (p.type === "task_started" || p.type === "task_complete" || p.type === "turn_aborted") {
            out.lastTask = p.type;
          }
          // Only an event that carries a window: see rateLimitsHaveWindow() for the
          // `premium` events that used to blank the figure at 100%.
          if (p.type === "token_count" && rateLimitsHaveWindow(p.rate_limits)) {
            out.rateLimits = p.rate_limits;
            // When it was MEASURED. The file's mtime moves on any record, so an old
            // reading in a thread that just resumed would outrank a newer polled one.
            out.rateLimitsAt = Date.parse(d.timestamp) || null;
          }
        }
      }
    }
    if (USAGE_ONLY) return { account: out.account, rateLimits: out.rateLimits, rateLimitsAt: out.rateLimitsAt };
    return out;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

// Latest rate_limits seen from any Codex thread. Kept across ticks because a thread
// that has gone quiet still holds the newest number we ever saw. The 5-minute read
// (pollCodexRateLimits) lands in the same map; whichever was measured later wins.
// It is the SIGNED-IN account's reading: see codex-accounts.mjs for why "the newest
// reading of any rollout" stopped being the rule (2026-12-14).
let codexRateLimits = null;
// Per account (creator_account_id, "" when a rollout names none): its newest reading,
// { rl, at }. Kept across ticks for the same reason as codexRateLimits.
let codexReadings = new Map();
// Every account other than the signed-in one, for the menu bar app's accts= field.
let codexExtraAccounts = [];
const codexProfiles = profilePoller(
  home => readCodexRateLimits({ bin: CODEX_BIN, cwd: RUNTIME_DIR, home }),
  codexSignedInAccount, () => !codexPollInFlight && agentSwitches().codex);
const USAGE_SCAN_INTERVAL_MS = 60_000;
let lastUsageScan = 0;
let otherRollouts = new Map();
let otherLabels = new Map();

function profileStates() {
  const enabled = agentSwitches();
  return profiles.map(p => {
    const slot = p.agent === "codex" ? codexProfiles.slots.get(p.dir) : extraAccounts.get(p.tag);
    const key = p.agent === "codex" ? (slot?.account ? codexAccountKey(slot.account) : "-") : p.tag;
    return [p.id, enabled[p.agent] ? slot?.state ?? "waiting" : "off", key].join(":");
  }).join(";");
}

// Other Codex homes (`CODEX_HOME=~/.codex-work codex`): every `~/.codex-*` directory
// holding an auth.json, or DECKHAND_CODEX_HOMES (colon-separated, `~` allowed) when set.
// Read for their accounts' usage only - their threads are not session rows.
function codexHomes() {
  const env = process.env.DECKHAND_CODEX_HOMES;
  const expand = (d) => path.resolve(d.replace(/^~(?=$|\/)/, os.homedir()));
  let dirs;
  if (env != null) dirs = env.split(":").filter(Boolean).map(expand);
  else {
    try {
      dirs = readdirSyncSafe(os.homedir())
        .filter((n) => n.startsWith(".codex-"))
        .map((n) => path.join(os.homedir(), n))
        .filter((d) => existsSync(path.join(d, "auth.json")));
    } catch { dirs = []; }
  }
  return dirs.filter((d) => d !== CODEX_DIR);
}
function readdirSyncSafe(dir) {
  try { return readdirSync(dir); } catch { return []; }
}
// auth.json's tokens.account_id - the account signed in to that Codex home now. Only
// that one field is kept; the file's tokens are never held or logged. Re-read when the
// file's mtime moves (a /login), otherwise cached.
const codexAuthCache = new Map();
function codexSignedInAccount(home) {
  const file = path.join(home, "auth.json");
  let mtimeMs;
  try { mtimeMs = statSync(file).mtimeMs; } catch { codexAuthCache.delete(file); return null; }
  const hit = codexAuthCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.account;
  let account = null;
  try {
    const id = JSON.parse(readFileSync(file, "utf8"))?.tokens?.account_id;
    if (typeof id === "string" && id) account = id;
  } catch { return hit?.account ?? null; } // retry a partial write on the next tick
  codexAuthCache.set(file, { mtimeMs, account });
  return account;
}
// A rollout from another home is read only while one of its windows could still be
// live: no Codex window is longer than a week.
const CODEX_OTHER_HOME_MAX_AGE_MS = 8 * 24 * 3600 * 1000;

// file -> { mtimeMs, size, roll }: the parsed head+tail of each rollout, from the last
// walk. Every 5s tick used to re-read all of them - 35 rollouts on this Mac, 32 of them
// past 64KB, so ~4.5MB of buffers decoded and JSON-parsed line by line per tick,
// almost all of it from files nobody had touched. That churn was most of the host's
// ~3MB/s of allocation (327GB over a 29-hour run, measured 2026-11-13), and the heap
// grows to hold it between collections. Not the miss cache codexRolloutFiles() warns
// about: the walk still runs every tick, a new file is a new key, and an unreadable
// one (roll === null) is never stored, so it is retried next tick as before.
let codexRollCache = new Map();

async function readCodexSessions() {
  // The 5s heartbeat and reset clocks stay live. Only the fallback history
  // walk slows down in Usage Only. A login or a free read still lands next tick.
  const now = Date.now();
  const primary = codexSignedInAccount(CODEX_DIR);
  const scan = !USAGE_ONLY || !lastUsageScan || now < lastUsageScan || now - lastUsageScan >= USAGE_SCAN_INTERVAL_MS;
  const files = scan ? await codexRolloutFiles() : [];

  const out = [];
  const seen = new Map();
  // Reused while the file is byte-for-byte the size and mtime it was: a rollout is
  // append-only, so either moves on any write. See codexRollCache.
  const rollOf = async (f) => {
    const hit = codexRollCache.get(f.file);
    const roll =
      hit && hit.mtimeMs === f.mtimeMs && hit.size === f.size ? hit.roll : await readCodexRollout(f.file);
    if (roll) seen.set(f.file, { mtimeMs: f.mtimeMs, size: f.size, roll });
    return roll;
  };
  const note = (roll, mtimeMs, target = codexReadings) => {
    if (!roll.rateLimits) return;
    const at = roll.rateLimitsAt ?? mtimeMs;
    const id = roll.account || "";
    if (!id && target !== codexReadings) return;
    const held = target.get(id);
    if (!held || at >= held.at) target.set(id, { rl: roll.rateLimits, at });
  };
  // The other homes first: their readings only, never a session row.
  const linked = profiles.filter(p => p.agent === "codex");
  const labels = new Map();
  const otherHomes = scan ? new Map() : new Map(otherRollouts);
  if (scan) otherLabels.clear();
  for (const home of scan ? codexHomes().sort() : []) {
    const acct = codexSignedInAccount(home);
    if (acct) otherLabels.set(acct, path.basename(home).replace(/^\.codex-/, "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || "codex");
    let homeFiles = [];
    try { homeFiles = await codexRolloutFiles(path.join(home, "sessions")); } catch {}
    for (const f of homeFiles) {
      if (Date.now() - f.mtimeMs > CODEX_OTHER_HOME_MAX_AGE_MS) continue;
      const roll = await rollOf(f);
      if (roll) note(roll, f.mtimeMs, otherHomes);
    }
  }
  for (const f of files) {
    if (USAGE_ONLY && Date.now() - f.mtimeMs > CODEX_OTHER_HOME_MAX_AGE_MS) continue;
    const roll = await rollOf(f);
    if (!roll) continue;
    note(roll, f.mtimeMs);
    if (USAGE_ONLY) continue; // keep account quotas, never build a session row
    if (Date.now() - f.mtimeMs > SESSION_STALE_MS) continue;
    // Subagent threads are Codex talking to itself (auto-review, guardian). They are
    // not something a person is waiting on, and they would crowd the 6-row list.
    if (roll.threadSource && roll.threadSource !== "user") continue;
    // Our own usage-refresh turn is a real Codex thread with thread_source "user", so
    // nothing above excludes it. Left in, it would show on the device as a session
    // nobody started, for up to SESSION_STALE_MS, and could push a real one off the
    // 6-row list. Its rate_limits are still harvested above - that is the entire point
    // of running it; only the session ROW is suppressed.
    if (isCodexRefreshCwd(roll.cwd)) continue;
    out.push({
      id: f.id.slice(0, 12),
      cwd: roll.cwd || "",
      // No "asking": Codex writes no approval event to the rollout, so the device can
      // only ever show a Codex thread as working or waiting. Saying so matters - this
      // display exists to show who needs input.
      status: roll.lastTask === "task_started" ? "working" : "waiting",
      model: roll.model || "",
      updated_at: f.mtimeMs,
      agent: "codex",
    });
  }
  if (scan) {
    lastUsageScan = now;
    otherRollouts = new Map(otherHomes);
    codexRollCache = seen;
  }
  // Start one free read in the background. Never put a CLI timeout on the tick.
  codexProfiles.poll(linked, primary).catch(() => {});
  for (const p of linked) {
    const slot = codexProfiles.slots.get(p.dir);
    if (!slot?.account || slot.state === "duplicate") continue;
    labels.set(slot.account, p.label);
    if (slot.reading && (!otherHomes.has(slot.account) || otherHomes.get(slot.account).at < slot.reading.at))
      otherHomes.set(slot.account, slot.reading);
  }
  for (const [id, label] of otherLabels) if (!labels.has(id)) labels.set(id, label);
  const split = splitCodexAccounts({ readings: codexReadings, mainAccount: codexSignedInAccount(CODEX_DIR), labels, otherHomes });
  codexRateLimits = split.main ? { ...split.main.rl, at: split.main.at } : null;
  codexExtraAccounts = split.extras;
  return out;
}

// ---------- Antigravity sessions ----------
// Pulled from Antigravity's own conversation index - see host/gemini-sessions.mjs for
// what was measured about it - and merged in readSessions() with the records its hook
// pushes. readOnly: never a writer on another app's database. SQLite still creates the
// -shm/-wal beside it if Antigravity is not running, exactly as agy itself does.
function readGeminiSessions() {
  return readAntigravitySessions({
    staleMs: SESSION_STALE_MS,
    openDb: (file) => new DatabaseSync(file, { readOnly: true }),
  });
}

// The device's short agent code. Three agents, three codes; anything else is Claude,
// which is what a record written before the field existed always was.
export function wireAgent(agent) {
  return agent === "codex" ? "cx" : agent === "antigravity" ? "ag" : "cc";
}

// The model as the device's sub-line shows it. "gemini-4-argon-medium" is 21 characters
// against the 20-character cap and lost its last letter on the glass (seen 2026-11-11);
// the firmware strips "claude-" for the same reason, so "gemini-" goes here, before the
// cap rather than after it.
export function agentModel(record) {
  const m = record?.model || "";
  return record?.agent === "antigravity" ? m.replace(/^gemini-/, "") : m;
}

// Whether a typed or spoken message can reach this session. Claude Code and Codex
// take one; Antigravity has no inbox, so its sessions are never offered the control
// (no pnonce) and a message aimed at one is refused BY NAME on arrival.
export function msgDeliverable(record) {
  return record?.agent !== "antigravity";
}

// ---------- Refreshing the Codex figure ----------
// Two sources: `token_count.rate_limits` in whatever rollout Codex CLI last wrote (every
// tick, so a turn shows at once), and a free read every 5 minutes, as for Claude.
let codexPollInFlight = false;
let codexPollFailed = false;   // the last read failed: only then may the paid turn run
let codexPollFirst = true;     // this process has not asked yet
let codexPollSaid = "";        // log the edge, not every poll

async function pollCodexRateLimits() {
  if (codexPollInFlight || codexProfiles.busy) return;
  codexPollInFlight = true;
  try {
    const lastAttemptMs = await readStamp(CODEX_POLL_STATE);
    if (!codexPollDue({ lastAttemptMs, failed: codexPollFailed, firstOfRun: codexPollFirst, now: Date.now() })) return;
    codexPollFirst = false;
    await fs.writeFile(CODEX_POLL_STATE, JSON.stringify({ at: Date.now() })).catch(() => {});
    let said;
    try {
      const before = codexSignedInAccount(CODEX_DIR);
      const { rl, account } = await readCodexRateLimits({ bin: CODEX_BIN, cwd: RUNTIME_DIR, home: CODEX_DIR });
      if (before !== codexSignedInAccount(CODEX_DIR) || (before && account && before !== account)) {
        codexPollFirst = true;
        return; // a login changed during the read; never assign it by guesswork
      }
      codexPollFailed = false;
      said = "Codex: usage read from the CLI every 5m (no model turn).";
      // Switched off while the read was out: noteAgents() has dropped the readings.
      if (agentSwitches().codex) {
        codexReadings.set(account ?? codexSignedInAccount(CODEX_DIR) ?? "", { rl, at: Date.now() });
      }
    } catch (err) {
      codexPollFailed = true;
      said = `Codex: usage read failed - ${err.message}. Using its session files; retrying every 15m.`;
    }
    if (said !== codexPollSaid) console.log(said);
    codexPollSaid = said;
  } finally {
    codexPollInFlight = false;
  }
}

// THE FALLBACK, for a CLI that cannot answer the read. If you only use the ChatGPT app,
// Codex CLI never runs, nothing is ever written, and the figure freezes - observed here
// at ~24h stale, showing a percentage for a 7-day window that had already reset.
//
// The only way left to refresh it is to make Codex CLI take a real turn, which spends a
// little of the very quota being measured. Every guard below exists to bound that:
// preconditions are checked cheapest-first and short-circuit, the attempt stamp is
// written BEFORE the spawn (so a crash mid-turn still counts as an attempt), and a
// failure backs off for hours rather than retrying on the next 5s tick.
async function readStamp(file) {
  try {
    const { at } = JSON.parse(await fs.readFile(file, "utf8"));
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0; // absent or corrupt: shouldRefreshCodex() decides what that means
  }
}

async function maybeRefreshCodexUsage() {
  await pollCodexRateLimits();
  if (!codexPollFailed) return; // the free read works, or has not answered yet
  if (USAGE_ONLY) return; // checking usage must never spend a Codex turn in this mode
  const ageSec = codexRateLimits?.at
    ? Math.round((Date.now() - codexRateLimits.at) / 1000)
    : null;
  const [lastAttemptMs, backoffUntilMs] = await Promise.all([
    readStamp(CODEX_ATTEMPT_STATE),
    readStamp(CODEX_BACKOFF_STATE),
  ]);
  if (
    !shouldRefreshCodex({
      ageSec,
      lastAttemptMs,
      backoffUntilMs,
      now: Date.now(),
      enabled: CODEX_REFRESH_ENABLED,
    })
  ) {
    return;
  }

  // Cheapest precondition first: is Codex even here? An absent binary is the common
  // case (this feature must cost nothing on a machine without Codex), so it is checked
  // before anything that spawns.
  try {
    await fs.access(CODEX_BIN);
  } catch {
    await noteCodexAttempt("codex CLI not found");
    return;
  }

  // Then: logged in? This makes NO model call, so it costs no quota - which is what
  // makes it worth doing before the turn rather than discovering it from a failure.
  try {
    const { stdout } = await execFileAsync(CODEX_BIN, ["login", "status"], {
      timeout: CODEX_LOGIN_TIMEOUT_MS,
    });
    if (!/logged in/i.test(stdout)) {
      await noteCodexAttempt(`not logged in (${stdout.trim().slice(0, 60)})`);
      return;
    }
  } catch (err) {
    await noteCodexAttempt(`login status failed: ${err.message}`);
    return;
  }

  // Stamp the attempt BEFORE spending anything. If this process dies mid-turn, the
  // attempt still counts - otherwise a crash loop would spend a turn per restart.
  await fs.writeFile(CODEX_ATTEMPT_STATE, JSON.stringify({ at: Date.now() })).catch(() => {});
  try {
    await fs.mkdir(CODEX_REFRESH_CWD, { recursive: true });
    // --sandbox read-only: `codex exec` forces bypassPermissions on APPROVALS (measured,
    // and documented in CLAUDE.md), so the sandbox policy is the only thing left
    // constraining a model-generated command. This turn runs unattended, so it gets the
    // most restrictive policy that still completes.
    // --skip-git-repo-check: the scratch cwd is deliberately not a repo.
    // The prompt is chosen to give the model nothing to do but answer.
    await execFileAsync(
      CODEX_BIN,
      ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "reply with the single word: ok"],
      { cwd: CODEX_REFRESH_CWD, timeout: CODEX_REFRESH_TIMEOUT_MS, maxBuffer: 1024 * 1024 }
    );
    console.log(`Codex: refreshed usage (previous reading ${ageSec == null ? "none" : `${ageSec}s old`}).`);
  } catch (err) {
    await noteCodexAttempt(`refresh turn failed: ${err.message}`);
  }
}

// A failure backs off for hours. Without this a machine that is logged out, rate
// limited, or offline would spawn a child every 5s forever.
async function noteCodexAttempt(why) {
  console.log(`Codex: usage refresh skipped - ${why} (backing off ${Math.round(CODEX_BACKOFF_MS / 3600_000)}h).`);
  await fs
    .writeFile(CODEX_ATTEMPT_STATE, JSON.stringify({ at: Date.now() }))
    .catch(() => {});
  await fs
    .writeFile(CODEX_BACKOFF_STATE, JSON.stringify({ at: Date.now() + CODEX_BACKOFF_MS }))
    .catch(() => {});
}

// Codex reports ONE window in `primary` (10080 minutes = 7 days on this plan);
// `secondary` is null here but is passed through if a plan ever populates it.
function codexUsage() {
  const rl = codexRateLimits;
  if (!rl) return {};
  const win = (w) =>
    w && typeof w.used_percent === "number"
      ? {
          pct: Math.round(w.used_percent),
          resetInMin: w.resets_at ? Math.max(0, Math.round((w.resets_at * 1000 - Date.now()) / 60000)) : null,
          windowMin: w.window_minutes ?? null,
        }
      : null;
  // A window that has already reset describes a period that no longer exists, so its
  // percentage is not a reading of anything current. The device shows "--" for a figure
  // it has never measured; this belongs on the same side of that line. Observed live: a
  // 5% figure whose resets_at had passed ~21h earlier, still drawn as 5%.
  const primary = windowExpired(rl.primary, Date.now()) ? null : win(rl.primary);
  const secondary = windowExpired(rl.secondary, Date.now()) ? null : win(rl.secondary);
  return {
    cxPct: primary?.pct ?? null,
    cxResetMin: primary?.resetInMin ?? null,
    cxWin: primary?.windowMin ?? null,
    cxPct2: secondary?.pct ?? null,
    cxResetMin2: secondary?.resetInMin ?? null,
    cxWin2: secondary?.windowMin ?? null,
    cxPlan: rl.plan_type || null,
    // Same reason the Claude quota carries quotaAgeSec: a number read out of a file
    // that stopped being written is not a live reading, and the device dims it.
    cxAgeSec: rl.at ? Math.round((Date.now() - rl.at) / 1000) : null,
  };
}

// ---------- Session history (on demand) ----------
// The device asks for this when you open a session's detail screen; it is NOT part of
// the 5s payload. A transcript runs to thousands of lines and megabytes, so pushing any
// of it every tick would be waste - and the device's line buffer is already sized for
// asks carrying 1400-char details.
//
// Everything comes from Claude Code's own transcript JSONL, whose path the hook gives us
// per session. What each entry becomes on screen:
//   user    (string or [text])   -> "you"    what you typed
//   assistant [text]             -> "claude" what it said
//   assistant [tool_use]         -> "ran"    tool name + a one-line summary of the input
//   user    [tool_result]        -> "out"    the result, or "no" when is_error
//   [thinking] and the meta types (last-prompt, mode, ai-title, ...) are dropped: they
//   are not what a person is trying to catch up on.
// A DENIED permission and a CHOSEN option both arrive as tool_results, which is how
// "what I chose" shows up without needing a separate channel.
// Paged from HERE, not shipped as a window. Measured on a real transcript: 2515 entries,
// 584KB at full text length, of which the conversation alone is 122KB - and the device has
// ~94KB of free heap after the BLE stack. So no buffer on the device can ever hold a
// session's history. Instead the Mac holds all of it and serves ONE SCREEN at a time; the
// device stores only what it is displaying. History length is then unbounded, and every
// transfer stays small enough to be instant over USB and tolerable over BLE.
//
// Everything comes from Claude Code's own transcript JSONL, whose path the hook records per
// session: `user`->`you`, `assistant [text]`->`claude`, `[tool_use]`->`ran` (tool name plus
// the one interesting field, never a JSON dump), `[tool_result]`->`out`, or `no` when
// is_error. `[thinking]` and the meta record types are dropped - they are not what a person
// is catching up on. A DENIED permission and a CHOSEN option both arrive as tool_results,
// which is how "what I chose" appears without needing a separate channel.
// Two lengths, because the reader has two levels. The LIST shows a preview so a screen
// holds several entries; opening one fetches it WHOLE. A single cap can't serve both - at
// 600 the list was sparse and long messages were still cut mid-sentence.
const HIST_PREVIEW_CAP = 300;
const HIST_FULL_CAP = 4000;   // matches the device's full-entry buffer
// DEFAULTS ONLY. These two used to be the whole answer, and they are board 1's:
// Cozette 6px across a 216px text column is 36 characters, and its list holds 16
// rows. A device with a bigger reader (board 2: 296px = 49 columns, 23 rows) would
// have been paginated to board 1's numbers and arrived about half full, with
// nothing on either side reporting an error - the bigger reader would just have
// looked like it held less. So the DEVICE now reports its own budget as a trailing
// `<cols>x<lines>` token on the HISTORY request and these are the fallback for a
// request that carries none. Board 1 deliberately sends no token (it would change
// a binary this port holds byte-identical) and pins these numbers with a
// static_assert instead - see requestHistory() in firmware/.../reader.ino.
const HIST_LINE_CHARS = 36;   // Cozette 6px across board 1's 216px text column
const HIST_PAGE_LINES = 16;   // rows in board 1's list; the device reports its own
// The device reports the rows it can DRAW; the slack is the host's own, because it
// is the host's estimate that is loose - `ceil(len / cols)` is a character count,
// where the device word-wraps, so a page laid out to the exact row count
// overflows. Applied here rather than shaved off device-side for that reason: it
// belongs to whoever owns the approximation.
const HIST_PAGE_SLACK = 2;

// Parses the trailing budget token from a HISTORY request. Defensive on purpose:
// this is device-authored text, and a malformed value must fall back to board 1's
// numbers rather than throw inside handleDeviceLine or - worse - produce a 0-line
// page budget, which would make histPaginate emit one page per entry. Bounds are
// sanity rails, not policy: 8 columns is narrower than any panel that could draw a
// word, and 400x200 is far past any panel this firmware runs on.
function histBudget(token) {
  const m = /^(\d{1,4})x(\d{1,4})$/.exec(String(token ?? ""));
  if (!m) return { cols: HIST_LINE_CHARS, lines: HIST_PAGE_LINES };
  const cols = Number.parseInt(m[1], 10);
  const lines = Number.parseInt(m[2], 10);
  if (cols < 8 || cols > 400 || lines < 4 || lines > 200) {
    return { cols: HIST_LINE_CHARS, lines: HIST_PAGE_LINES };
  }
  return { cols, lines };
}

function histFlatten(v, max = HIST_PREVIEW_CAP) {
  // toAscii first: this is transcript text, the most non-ASCII source in the
  // system, and the reader's page budget is char-counted while the device's line
  // guard counts bytes. It also fixes the marker below - it used to be U+2026,
  // which is outside both fonts' 0x20..0x7E range and so drew as NOTHING, giving
  // a truncated preview no visible sign that anything was missing.
  const t = toAscii(v)
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? t.slice(0, max - 3) + "..." : t;
}

// THE TRANSCRIPT PATH KEEPS ITS LINE STRUCTURE, which histFlatten destroys. That
// function replaces every control character with a space and collapses runs, so a
// code block or a table arrives as one flowed paragraph - the structure is lost on
// the MAC, before anything is sent, and no amount of device-side cleverness can
// recover it. Board 1's paged reader keeps histFlatten unchanged, so its display
// and its binary are untouched.
//
// What crosses the wire stays SELF-DESCRIBING rather than pre-styled: the ```
// fences and the leading # of a heading are KEPT, so the device decides how to
// present them. What is removed is markdown that carries no meaning without a
// bold face - `**`, `__` and inline backticks - and only OUTSIDE fenced code,
// where those characters are part of the program.

// A LINK THAT CANNOT BE FOLLOWED STILL HAS TO SAY IT EXISTED. Collapsing
// `[text](url)` to `text` destroys that fact silently, and from the Mac silence
// and "there was never a link here" are indistinguishable. One ASCII character,
// inside Spleen's range, is the whole cost. Tapping it is Option D.
const SCROLL_LINK_MARK = "~";
// A bare URL has no space in it, so the device's word-wrap gives up and hard-cuts
// it mid-token at column 34. Shortened here instead: the host and the tail are
// what identify it, and the middle never survived the lane anyway.
function histShortUrl(u) {
  const b = u.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (b.length <= 28) return b;
  const p = b.split("/");
  if (p.length < 3) return b.slice(0, 25) + "...";
  return p[0] + "/.../" + p[p.length - 1];
}

function histBlockText(v, max = HIST_FULL_CAP) {
  const lines = toAscii(v).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let inFence = false;
  for (let raw of lines) {
    // Tabs become TWO spaces, not eight: a 34-column lane cannot spend eight on
    // one indent level, and code is usually nested more than once.
    let t = raw.replace(/\t/g, "  ").replace(/[\u0000-\u001f]/g, "").replace(/\s+$/, "");
    // ENTITIES FIRST AND UNCONDITIONALLY. They are an encoding artifact rather
    // than markdown, so they are wrong inside code too - `if (a &lt; b)` is not
    // what anyone wrote. &amp; goes LAST, or `&amp;lt;` decodes twice into `<`.
    t = t.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
         .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
         .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
    // THE INFO STRING SURVIVES THE OPENING FENCE. It was normalised away here, so
    // the device could not label a block with a language it never received. No
    // version bump: scrollWalk's fence test reads the first three backticks and
    // ignores the rest, so a board on older firmware drops the language rather
    // than printing it. The CLOSING fence stays bare - a language on it means
    // nothing and would only be a second thing to keep in step.
    const fence = /^\s*```(\S*)/.exec(t);
    if (fence) {
      const lang = inFence
        ? ""
        : toAscii(fence[1]).replace(/[^A-Za-z0-9+#_.-]/g, "").slice(0, 12);
      inFence = !inFence;
      out.push("```" + lang);
      continue;
    }
    if (!inFence) {
      // Emphasis markers carry nothing without a bold face. Doubles first, then
      // SINGLES - `*fall*` was reaching the screen with its asterisks because
      // only `**` was handled. A single `*` is required to hug its text on both
      // sides, so a `* ` bullet at the start of a line survives as a bullet.
      // INLINE CODE SPANS ARE PROTECTED FIRST, then the markers go, then the
      // spans come back without their backticks. Order matters and doing it in
      // one pass was wrong twice over: stripping `**` everywhere turned a span
      // that was ABOUT the markers into an empty pair of backticks (a line
      // reading "literal `**` asterisks" came out as "literal `` asterisks"),
      // and code spans legitimately contain asterisks - a pointer deref or a
      // glob is not emphasis.
      const spans = [];
      t = t.replace(/`([^`\n]+)`/g, (_, inner) => `\u0001${spans.push(inner) - 1}\u0002`);
      // AFTER the spans are protected, so a URL inside a code span is left exactly
      // as written, and BEFORE the emphasis strip, so an asterisk inside a URL is
      // not read as a marker.
      // ONE PASS, ONE ALTERNATION. Two sequential replaces cannot work here:
      // the second re-scans what the first just wrote, and every guard against
      // that has an input which defeats it - a tilde is legal in a URL path.
      // An alternation matches each construct once and replace() never
      // re-scans its own output. The URL arm may not END on sentence
      // punctuation, so a comma after a URL stays in the prose where it
      // belongs rather than being eaten or deleted.
      t = t.replace(
        /\[([^\]\n]+)\]\(([^)\n]+)\)|https?:\/\/[^\s)\]]*[^\s)\].,;:?!]/g,
        (m, txt) => (txt !== undefined ? txt : histShortUrl(m)) + SCROLL_LINK_MARK
      );
      // DOUBLE MARKERS ARE STRIPPED OUTRIGHT, not matched as pairs. A pair regex
      // needs both markers on ONE line, and markdown bold routinely spans a line
      // break in the source - which is why `**The counter reports...` was still
      // on the glass with its asterisks after the pair version shipped. Stripping
      // the marker loses nothing: there is no bold face here, so the pairing was
      // never used for anything. A `*` bullet is untouched, since only a DOUBLED
      // asterisk matches here and the single rule below requires its text hugged.
      t = t.replace(/\*\*/g, "").replace(/__/g, "");
      t = t.replace(/(^|[^\w*])\*([^\s*][^*\n]*?)\*(?![\w*])/g, "$1$2");
      // THE BACKTICKS COME BACK. They were dropped here, which left an inline span
      // indistinguishable from prose on a board that has no bold face to put in
      // their place. They are ASCII, inside Spleen's range, one column each side.
      t = t.replace(/\u0001(\d+)\u0002/g, (_, i) => "`" + spans[+i] + "`");
    }
    out.push(t);
  }
  // Three or more blank lines become one. A transcript is full of them and each
  // one costs a row of a 26-row screen.
  let t = out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n+$/, "");
  if (t.length > max) t = t.slice(0, max - 3) + "...";
  return t;
}

// One line that says what a tool call actually did. The interesting field differs per tool,
// and a raw JSON dump of the input is unreadable at 240px.
function histToolSummary(name, input, max = HIST_PREVIEW_CAP) {
  const i = input && typeof input === "object" ? input : {};
  const first =
    i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.query ?? i.url ?? i.prompt ?? "";
  return histFlatten(first ? `${name}: ${first}` : name, max);
}

// session id -> transcript path, learned while building each payload (the hook puts the path
// in the session record; the device only ever sends us the id).
const transcriptById = new Map();

// ANY session id, live or dead. transcriptById only ever held the live ranked
// list, so an ended session - which is 131 of 132 of them, because the hook
// deletes the record on SessionEnd - was unreachable. The live map stays as the
// fast path; the project scan is the fallback, and it is only ever walked for a
// row the user actually tapped.
async function transcriptPathFor(id12) {
  const live = transcriptById.get(id12);
  if (live) return live;
  let dirs = [];
  try { dirs = await fs.readdir(PROJECTS_DIR); } catch { return null; }
  for (const d of dirs) {
    let files = [];
    try { files = await fs.readdir(path.join(PROJECTS_DIR, d)); } catch { continue; }
    const hit = pickTranscript(files, id12);
    if (hit.ok) return path.join(PROJECTS_DIR, d, hit.file);
  }
  return null;
}

// The real, fs-backed reader for host/project-replies.mjs's PROJECTS and
// PROJSESS builders - host/project-replies-check.mjs wires fakes instead, so
// this is the only place any of these five functions touch a real file.
// headLines() streams rather than reading the whole file, because the SAME
// reader is also used (with a very large `n`) by sessionInfo() below to count
// a transcript's lines - some of these are multi-megabyte, and loading one
// whole into a string just to keep the first 40 lines of it would be exactly
// the "read the whole file to find one field" cost project-index.mjs's own
// header rejects.
async function headLines(dir, file, n) {
  const out = [];
  try {
    const rl = readline.createInterface({
      input: createReadStream(path.join(PROJECTS_DIR, dir, file)),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      out.push(line);
      if (out.length >= n) { rl.close(); break; }
    }
  } catch { /* missing/unreadable file - whatever was collected stands */ }
  return out;
}
// Title comes straight from transcriptInfo() - the existing 64KB-tail read -
// rather than a second parser here; turn count is the one piece nothing
// upstream computes, so it is counted from the same streamed lines, via
// countUserTurns() (host/project-replies.mjs) rather than a raw line count -
// see that function's own comment for why (a raw count over-reports by ~64x).
//
// THE FULL-FILE READ STAYS UNBOUNDED, ON PURPOSE, and was priced rather than
// assumed: `cat *.jsonl | wc -l`, warm, over this Mac's own largest project
// directory (~/.claude/projects/-Users-yujia-projects-deckhand, 321,900 KB
// across 22 files) took 0.103s; the second largest (-Users-yujia-work-
// synthropic-agent-ui, 311,528 KB across 54 files) is the same order of
// magnitude. Measured 2026-09-21. Against a PROJSESS request that already
// costs ~200ms on the wire, that is affordable - and a bounded (tail-only)
// read would make the turn count approximate for precisely the long sessions
// where it is most worth having right.
async function sessionInfo(dir, file) {
  const tx = await transcriptInfo(path.join(PROJECTS_DIR, dir, file));
  const lines = await headLines(dir, file, Number.MAX_SAFE_INTEGER);
  return { title: tx.title, turns: countUserTurns(lines) };
}
const { buildProjectsReply, buildProjSessReply, countInventory } = makeProjectReplies({
  listDirs: () => fs.readdir(PROJECTS_DIR),
  listFiles: (dir) => fs.readdir(path.join(PROJECTS_DIR, dir)),
  statMs: async (dir, file) => (await fs.stat(path.join(PROJECTS_DIR, dir, file))).mtimeMs,
  headLines,
  sessionInfo,
});

// id -> { mtimeMs, items } so a transcript is parsed once per version, not once per page
// turn. Paging through 300 screens must not re-read a megabyte each time.
// BOUNDED, because a parsed transcript is big: a real one is 2500 entries / ~600KB of
// strings, and this process runs for days. Only one session's history is ever on screen,
// so keeping the 2 most recently used is plenty and caps the cost at ~1.2MB instead of
// growing by another transcript for every session ever opened.
const HIST_CACHE_MAX = 2;
const histCache = new Map();

async function histItems(id) {
  const transcript = await transcriptPathFor(id);
  if (!transcript) return [];
  let st;
  try {
    st = await fs.stat(transcript);
  } catch {
    return [];
  }
  const hit = histCache.get(id);
  if (hit && hit.mtimeMs === st.mtimeMs) {
    histCache.delete(id);
    histCache.set(id, hit);   // touch: most recently used goes last
    return hit.items;
  }

  let text;
  try {
    text = await fs.readFile(transcript, "utf8"); // whole file: paging needs all of it
  } catch {
    return [];
  }
  const items = [];
  // Each entry keeps its preview AND its full text. The full text is never sent with a
  // page - only when that entry is opened - so the list stays small.
  const push = (r, t) => {
    // `block` keeps the line structure for the scrollback; `t` and `full` stay
    // flattened for board 1's paged reader, which is unchanged. It does cost a
    // second copy of each entry's text in the per-transcript cache (bounded to 2
    // transcripts), which is memory on a Mac rather than on the device.
    if (t) items.push({ r, t: histFlatten(t, HIST_PREVIEW_CAP), full: histFlatten(t, HIST_FULL_CAP),
                        block: histBlockText(t, HIST_FULL_CAP) });
  };
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.type !== "user" && d.type !== "assistant") continue;
    const c = d.message?.content;
    if (typeof c === "string") {
      push("you", c);
      continue;
    }
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text") push(d.type === "user" ? "you" : "claude", b.text);
      else if (b.type === "image") push("you", "(image)");
      else if (b.type === "tool_use") push("ran", histToolSummary(b.name, b.input, HIST_FULL_CAP));
      else if (b.type === "tool_result") {
        const body = Array.isArray(b.content)
          ? b.content.map((x) => (typeof x === "string" ? x : x?.text ?? "")).join(" ")
          : b.content;
        push(b.is_error ? "no" : "out", body);
      }
      // thinking: deliberately dropped
    }
  }
  histCache.delete(id); // re-insert so Map iteration order is least-recently-used first
  histCache.set(id, { mtimeMs: st.mtimeMs, items });
  while (histCache.size > HIST_CACHE_MAX) histCache.delete(histCache.keys().next().value);
  return items;
}

// Page boundaries for one filter, computed the way the device lays the screen out: each
// entry costs a label line plus its wrapped text, and an entry is never split across a page
// because that makes it unreadable.
function histPaginate(items, budget = { cols: HIST_LINE_CHARS, lines: HIST_PAGE_LINES }) {
  const pages = [];
  const cols = budget.cols;
  // Never below 2: one entry always costs a label row plus at least one text row,
  // and a budget under that would put every entry on its own page.
  const perPage = Math.max(2, budget.lines - HIST_PAGE_SLACK);
  let used = 0;
  items.forEach((it, i) => {
    const lines = 1 + Math.max(1, Math.ceil(it.t.length / cols));
    if (used === 0 || used + lines > perPage) {
      pages.push(i);
      used = lines;
    } else {
      used += lines;
    }
  });
  if (!pages.length) pages.push(0);
  return pages;
}

// `HISTORY <id> <chat|all> item:<n>` - one entry, WHOLE. This is the second level of the
// reader: the list shows previews, and opening a row fetches all of it. Without this a
// message longer than the screen was simply unreachable.
async function sendHistoryItem(id, filter, index, link) {
  const all = await histItems(id);
  const chatOnly = filter !== "all";
  const items = chatOnly ? all.filter((x) => x.r === "you" || x.r === "claude") : all;
  const it = items[index];
  const line =
    JSON.stringify({ hist: { id, full: { i: index, r: it ? it.r : "out", t: it ? it.full : "" } } }) + "\n";
  await sendToLink(link, line);
  console.log(`History: ${id} entry ${index} in full (${line.length} bytes) to ${linkLabel(link?.id ?? "none")}`);
}

// `HISTORY <id> <chat|all> <page|last>`. Replies with just that page plus the page count,
// so the device can show "12/340" and scrub without ever holding the whole thing.
async function sendHistory(id, filter, want, budget, link) {
  const all = await histItems(id);
  const chatOnly = filter !== "all";
  const items = chatOnly ? all.filter((x) => x.r === "you" || x.r === "claude") : all;
  const bounds = histPaginate(items, budget);
  const pages = bounds.length;
  let page = want === "last" ? pages - 1 : Number.parseInt(want, 10);
  if (!Number.isFinite(page)) page = pages - 1;
  page = Math.max(0, Math.min(pages - 1, page));
  const from = bounds[page];
  const to = page + 1 < pages ? bounds[page + 1] : items.length;
  const line =
    JSON.stringify({
      hist: {
        id,
        f: chatOnly ? "chat" : "all",
        page,
        pages,
        from,                       // global index of the first row, for "open this entry"
        total: items.length,
        items: items.slice(from, to).map((x) => ({ r: x.r, t: x.t })),   // previews only
      },
    }) + "\n";
  // ONE LINK, never both, and it is the link the request came in on - see
  // replyLinkFor(), which still prefers a device's own USB cable over its BLE
  // link for the reason this comment always gave: BLE writes go out in 20-byte
  // chunks with a response awaited on each, so at the 30ms connection interval
  // macOS negotiates even a few KB is seconds, with the tick loop blocked behind
  // it. What changed is that "USB" is no longer a single global port, so "USB
  // simply wins" had to become "THIS DEVICE'S USB wins" - the old spelling
  // answered board 1's request down board 2's cable.
  await sendToLink(link, line);
  console.log(
    `History: ${id} ${chatOnly ? "chat" : "all"} page ${page + 1}/${pages} ` +
      `(${to - from} of ${items.length} entries, ${line.length} bytes) via ${linkLabel(link?.id ?? "none")}`
  );
}

// `HISTORY <id> <chat|all> since:<n>` - the LIVE TAIL. Replies with the entries
// after global index n and nothing else, so the usual answer while nothing is
// happening is an empty array. Deliberately UNCHUNKED: it carries no seq/of and
// the device appends it straight in, because routing an append through the
// chunked fetch arm would reset the store the reader is looking at. If more is
// waiting than fits one reply, what fits goes now and the device's next poll
// collects the rest - self-correcting, and it keeps a burst of activity from
// turning into a multi-chunk handshake on a 5-second cadence.
async function sendScrollbackSince(id, filter, since, link) {
  const all = await histItems(id);
  const chatOnly = filter !== "all";
  const items = chatOnly ? all.filter((x) => x.r === "you" || x.r === "claude") : all;
  if (since >= items.length) return;                 // nothing new: say nothing
  // The budget is THIS LINK'S transport, not "is any USB port open anywhere":
  // with a second board cabled, `usbPort` was true whenever board 2 was plugged
  // in, so a BLE-only device would have been sent USB-sized chunks.
  const onUsb = link?.kind === "usb";
  const perEntryCap = onUsb ? HIST_FULL_CAP : 1200;
  const src = (x) => x.block || x.full;
  const textOf = (x) =>
    src(x).length > perEntryCap ? src(x).slice(0, perEntryCap - 3) + "..." : src(x);
  const cap = onUsb ? SCROLL_WIRE_CHUNK_BYTES : SCROLL_WIRE_CHUNK_BLE_BYTES;
  const out = [];
  for (const it of items.slice(since)) {
    const next = out.concat([{ r: it.r, t: textOf(it) }]);
    const line = JSON.stringify({ hist: { id, app: 1, total: items.length, items: next } });
    if (out.length && Buffer.byteLength(line, "utf8") > cap) break;
    out.push({ r: it.r, t: textOf(it) });
  }
  const line = JSON.stringify({ hist: { id, app: 1, total: items.length, items: out } }) + "\n";
  await sendToLink(link, line, onUsb ? 0 : BLE_SCROLL_PACE_MS);
  console.log(
    `Scrollback: tail +${out.length} of ${items.length - since} new for ${id} via ${linkLabel(link?.id ?? "none")}`
  );
}

// `HISTORY <id> <chat|all> tail:<maxBytes>` - the WHOLE filtered history, in a run of
// size-bounded lines. A third request form beside `<page|last>` and `item:<n>`, so board 1
// keeps its exact behaviour and no version bump is needed: the same backward-compatible
// shape as the optional `<cols>x<lines>` token and the trailing `to=<hostId>` address.
// Mirrors board_es3c35p.h and is asserted against it by scrollback-check.mjs.
// Bounded by feedChar's 16000-byte line guard. The device's RX ring is the other
// ceiling and is raised to 16384 on board 2 for exactly this - see the header.
const SCROLL_WIRE_CHUNK_BYTES = 12000;
// 1500 on BLE against 12000 on USB, and the reason is BURST SIZE, not bandwidth.
// Bisected: an ~850-byte chunk (43 packets) unpaced NEVER ARRIVED - "chunks=0/1",
// the device timing out at 40s - while ~316 bytes (16 packets) did. Paced, 1500
// arrives reliably. So the rule is that a chunk is a burst CoreBluetooth's
// un-flow-controlled queue has to absorb, and pacing is what makes a large one
// absorbable.
// A corollary worth knowing: the ordinary tick payload is ~779 bytes and has
// always been sent unpaced, i.e. in the size range that measurably loses packets.
// It gets away with it because a LOST TICK IS INVISIBLE - the device just keeps
// the previous values for 5 seconds. A lost scrollback chunk fails the whole
// fetch, which is why this path is the first to notice.
const SCROLL_WIRE_CHUNK_BLE_BYTES = 1500;
// ZERO, now that writes are serialised. The chunk budget is already the size of
// the tick payload, which crosses this link unpaced every 5 seconds - so the
// evidence says an 800-byte burst is fine and the pacing was solving a problem
// (queue overflow at 183 packets) that a smaller chunk solves better. Kept as a
// named knob rather than deleted, because if a larger chunk is ever wanted this
// is the dial that makes it survivable.
// 4ms, AND EVERY NUMBER HERE WAS BISECTED ON HARDWARE RATHER THAN DERIVED.
// Measured, same link, same 8KB tail, one chunk size (1500):
//     8ms -> 4901ms     4ms -> 2944ms     1ms -> 2161ms
// The returns stop: 4 -> 1 buys 0.7s while quadrupling the burst rate toward the
// unpaced case that failed outright, so 4 is the pick - nearly as fast with four
// times the margin. The radio, not the pacing, is the bound at this point
// (~2.7 KB/s measured, against the ~666 B/s the theoretical 20-bytes-per-30ms
// bound predicts - so that bound is pessimistic and should not be used to size
// anything).
const BLE_SCROLL_PACE_MS = 4;
// THE HOST CLAMPS WHAT BLE IS ASKED FOR, rather than trusting the device's
// budget. The device requests SCROLL_TAIL_BYTES_BLE (8192), which at this link's
// ~666 B/s is over twelve seconds of radio before anything appears - long enough
// that a person reasonably concludes it has failed. 3000 is about four or five
// recent messages and lands in ~5s, and the top of the scroll already states how
// many older ones were not kept. The device's number stays the upper bound; this
// is the transport's own limit, which only the host knows.
// 8192 - which is what the DEVICE asks for on BLE anyway, so this clamp now only
// bites in the one case it was added for: usbLinkActive() keys off recent RX and
// is stale for ~10s after the cable comes out, so the device asks for the USB
// budget (262144) over the radio. Observed exactly that. At the measured
// ~2.7 KB/s an 8KB tail is ~3s and carries ~28 recent messages.
const SCROLL_TAIL_BLE_SERVED = 8192;
// Per transport, because a BLE chunk's airtime dwarfs a USB one: 800 bytes at
// ~666 B/s is ~1.2s of radio before the device can even parse it, and the ack
// then has to travel back. 4s would time out on a link that is working fine.
const SCROLL_ACK_TIMEOUT_USB_MS = 4000;
// A paced chunk's airtime is its own budget, and the FIRST entry is admitted
// whatever its size - so one oversized entry can be several KB and take many
// seconds. 30s covers that; the device's own 40s fetch timeout is the outer bound.
const SCROLL_ACK_TIMEOUT_BLE_MS = 30000;

// seq -> resolve, for the per-chunk handshake. The host MUST NOT put a second
// chunk in flight before the device has drained the first: measured on hardware,
// back-to-back writes overflow that 4096-byte ring and it DISCARDS the excess
// silently, which presents as a fetch that simply never arrives.
// KEYED BY GENERATION AS WELL AS SEQ. Keyed by seq alone, two concurrent fetches
// collide: the second Map.set overwrites the first's resolver, so one ACK resolves
// the wrong waiter and the other times out - observed as "ACK 0 (waiter found)"
// immediately followed by "ACK 0 (waiter MISSING)". The device-side dedup above
// should stop a second fetch ever starting; this is the belt to that braces,
// because a superseded fetch must LOSE rather than corrupt the winner.
// PER LINK, not per host. A global generation counter meant board 1 starting any
// fetch superseded board 2's mid-flight one ("superseded at chunk N - abandoning")
// even though the two have nothing to do with each other; the ack key carries the
// link id for the same reason, so two boards' chunk 0 acks cannot resolve each
// other's waiter. The rule the comment above states - a superseded fetch must
// LOSE rather than corrupt the winner - is unchanged, it is just scoped to the
// device the fetch belongs to.
const nextScrollGen = (link) => (link ? ++link.scrollGen : 0);
// A duplicate request arrives on every send, because the device transmits on USB
// and BLE at once. 1500ms comfortably covers the gap between the two copies
// (measured in the same millisecond) without swallowing a real re-request: a
// filter toggle changes the key, and a retry of the SAME filter is what the
// device's own in-flight dedup already refuses.
const SCROLL_REQ_DEDUP_MS = 1500;
const scrollReqSeen = new Map();
// THE SENDER, BUT ONLY WHILE EVERY SENDER IS ACTUALLY IDENTIFIABLE - which is NOT
// senderKey(). senderKey() falls back to the LINK ID for an unnamed link, and that
// is right where it is used: an ANSWER from an unknown board must not collapse into
// another unknown board's slot. Here the same fallback is wrong in the opposite
// direction. deviceNameFor() deliberately returns "" for an unnamed USB link
// whenever a second USB link exists, so ONE device that is cabled and on BLE
// presents as TWO senders - its USB copy keyed on the port path, its BLE copy on the
// device name. The dedupe then does not fire, the request is served twice, and the
// `since:` arm's own comment says what that costs: every new message in the reader
// appears doubled. Reachable with both boards cabled, board 2 also on BLE and its
// USB link unnamed (a host that attached mid-run), and FULLY exposed under
// DECKHAND_NO_USB_RESET=1 - and now also on board 2 generally, since the HELLO pulse
// no longer papers over it there.
//
// So: while ANY usb link is anonymous, this host cannot attribute a history request
// to a device at all, and says so by collapsing every sender into one bucket - which
// is exactly the pre-change behaviour, for exactly the window in which the pre-change
// behaviour was the correct one. Once every link has a name (the ordinary case, and
// what HELLO produces) per-sender keying returns and two boards are each served.
// The cost is the mirror image and deliberately the cheaper one: two boards asking
// for the same session, filter and range inside 1500ms while one of them is
// anonymous, and the second is answered with silence for that request rather than
// with a corrupted transcript. Silence is the failure this repo refuses to leave
// unexplained, so the drop is LOGGED with its cause and its key.
const scrollSenderKey = (via) =>
  usbLinks.some((l) => !l.name) ? "(unattributable)" : senderKey(via);
function scrollReqDropped(via, reqKey) {
  console.log(
    `[device/${linkLabel(via)}] duplicate history request within ${SCROLL_REQ_DEDUP_MS}ms (${reqKey}) - ` +
      `dropped, the first copy is being served. A device transmits on every live transport at once. ` +
      `An "(unattributable)" key means some usb link has no name yet, so requests cannot be told apart ` +
      `by sender and are collapsed rather than served twice into one reader.`
  );
}
const scrollAckWaiters = new Map();
const ackKey = (linkId, gen, seq) => `${linkId}:${gen}:${seq}`;
function waitForScrollAck(link, gen, seq) {
  const k = ackKey(link?.id ?? "none", gen, seq);
  return new Promise((resolve) => {
    const t = setTimeout(
      () => { scrollAckWaiters.delete(k); resolve(false); },
      link?.kind === "usb" ? SCROLL_ACK_TIMEOUT_USB_MS : SCROLL_ACK_TIMEOUT_BLE_MS
    );
    scrollAckWaiters.set(k, () => { clearTimeout(t); scrollAckWaiters.delete(k); resolve(true); });
  });
}

async function sendScrollback(id, filter, maxBytes, link) {
  const onUsb = link?.kind === "usb";
  const gen = nextScrollGen(link);   // a later fetch TO THE SAME DEVICE supersedes this one
  const t0 = Date.now();
  const all = await histItems(id);
  const chatOnly = filter !== "all";
  const items = chatOnly ? all.filter((x) => x.r === "you" || x.r === "claude") : all;

  // Keep the NEWEST tail that fits. Walk backwards, because the entries a person is
  // most likely to want are the recent ones; `dropped` says how many did not make it,
  // and the device states that on the glass rather than letting the scroll end quietly.
  if (!onUsb && maxBytes > SCROLL_TAIL_BLE_SERVED) {
    console.log(`Scrollback: BLE - serving ${SCROLL_TAIL_BLE_SERVED} of the ${maxBytes} asked for`);
    maxBytes = SCROLL_TAIL_BLE_SERVED;
  }
  // ON BLE, EACH ENTRY IS CAPPED TOO, not just the tail. The radio carries ~666
  // B/s, so one 4000-character message is six seconds of airtime on its own and
  // would be the entire budget. Truncating is lossy and it is VISIBLE - three
  // ASCII dots, never U+2026, which is outside both fonts and would give a cut
  // message no sign that anything was missing. The head note already says the
  // history is partial here; a message that says so too is better than a screen
  // that spends its whole budget on one of them.
  // 1200 must stay UNDER the BLE chunk budget less the envelope, or a single
  // entry forms a chunk too big to be absorbed - which is the failure above.
  const perEntryCap = onUsb ? HIST_FULL_CAP : 1200;
  // `block` for conversation, which is where structure lives. Tool calls and
  // results are already one-liners by construction (histToolSummary flattens
  // them), so they have no `block` and fall back.
  const src = (x) => x.block || x.full;
  const textOf = (x) =>
    src(x).length > perEntryCap ? src(x).slice(0, perEntryCap - 3) + "..." : src(x);

  let used = 0, from = items.length;
  while (from > 0) {
    const n = Buffer.byteLength(textOf(items[from - 1]), "utf8") + 1;
    if (used + n > maxBytes) break;
    used += n; from--;
  }
  // ALWAYS KEEP ONE. The walk above keeps nothing at all when the NEWEST entry
  // alone exceeds the budget, and "0 of 1641 entries, 1641 dropped" is what that
  // looked like on the glass - an empty transcript rather than a truncated one.
  // A single over-budget entry is admitted and paced out; that is slow, which is
  // honest, where empty is simply wrong.
  if (from >= items.length && items.length) from = items.length - 1;
  const kept = items.slice(from);
  const dropped = from;

  // The chunk budget is the TRANSPORT's, not one number: see the header's note on
  // why BLE needs ~800 rather than 12000, and it is not about buffer sizes.
  const chunkCap = onUsb ? SCROLL_WIRE_CHUNK_BYTES : SCROLL_WIRE_CHUNK_BLE_BYTES;
  const envelope = (arr, seq, of) =>
    JSON.stringify({
      hist: { id, f: chatOnly ? "chat" : "all", seq, of,
              total: items.length, dropped,
              items: arr.map((x) => ({ r: x.r, t: textOf(x) })) },
    });

  // CHUNKED ON THE SERIALISED LENGTH, never on the sum of text lengths. JSON escaping
  // is not a rounding term: a newline becomes \n and DOUBLES, so a raw-length check
  // would let a newline-heavy transcript blow feedChar's 16000-BYTE guard - which does
  // not drop the line, it CLEARS THE BUFFER mid-line, losing every tick that carries it
  // while both links look perfectly healthy.
  const groups = [];
  let cur = [];
  for (const it of kept) {
    if (cur.length &&
        Buffer.byteLength(envelope(cur.concat([it]), 0, 9999), "utf8") > chunkCap) {
      groups.push(cur); cur = [it];
    } else {
      cur.push(it);
    }
  }
  if (cur.length || !groups.length) groups.push(cur);

  for (let i = 0; i < groups.length; i++) {
    const line = envelope(groups[i], i, groups.length) + "\n";
    // Belt and braces: a single entry can be big enough that even alone it approaches
    // the budget, so the built line is checked rather than assumed.
    if (Buffer.byteLength(line, "utf8") > chunkCap + 200)
      console.log(`Scrollback: WARNING chunk ${i} is ${Buffer.byteLength(line, "utf8")} bytes`);
    if (!onUsb) console.log(`Scrollback: chunk ${i}/${groups.length} is ${Buffer.byteLength(line, "utf8")} bytes (${groups[i].length} entries)`);
    await sendToLink(link, line, onUsb ? 0 : BLE_SCROLL_PACE_MS);
    // Wait for this chunk to be drained before sending the next. A timeout
    // ABANDONS the fetch rather than pressing on into a ring we know is full -
    // the device's own SCROLL_FETCH_TIMEOUT then reports it on the glass, so the
    // failure is named at both ends instead of arriving as a silent short read.
    if (!link || gen !== link.scrollGen) {
      console.log(`Scrollback: superseded at chunk ${i} - abandoning this fetch`);
      return;
    }
    if (i + 1 < groups.length) {
      const ok = await waitForScrollAck(link, gen, i);
      if (!ok) {
        console.log(`Scrollback: no ACK for chunk ${i} - abandoning (via ${linkLabel(link.id)})`);
        return;
      }
    }
  }
  console.log(
    `Scrollback: ${id} ${chatOnly ? "chat" : "all"} ${kept.length} of ${items.length} entries ` +
      `(${dropped} dropped, ${groups.length} chunks, ${used} bytes, ${Date.now() - t0}ms) via ${linkLabel(link?.id ?? "none")}`
  );
}

// NAMED, AND REUSED BY THE `FOCUS` REPLY. This used to be an inline arrow inside
// the map, which was fine while the only caller was the tick - but a lean row the
// device taps has to be answered with a FULL record built exactly the same way,
// and a second copy of this is how the two would come to disagree about a field.
async function buildSessionItem(record) {
  // One tail read per session per tick, giving both the live model and the session
  // title. Codex has neither in this shape, so it doesn't pay for the read.
  // Antigravity has none of Claude's transcript format, but its hook (and its own
  // conversation index) already carry the model, the latest prompt and the title.
  const tx =
    record.agent === "codex"
      ? { model: "", title: "", prompt: "", startedMs: 0 }
      : record.agent === "antigravity"
        ? { model: "", title: record.title || "", prompt: record.prompt || "", startedMs: 0 }
        : await transcriptInfo(record.transcript);
  const item = {
    id: (record.id || "").slice(0, 12), // 12 uuid chars is plenty to disambiguate
    // 22, matching what the device can actually draw: a tall row's name lane fits 22
    // characters once it drops to the small font, and SessionInfo.name is char[24].
    // Sending more would only be trimmed to "..." on arrival.
    name: deviceText(await projectName(record.cwd || ""), 22),
    status: record.status,
    // 64, not 48: the detail screen gives the path two lines of ~31 characters, and
    // the old cap threw away the middle of any deep worktree path.
    path: truncatePath(toAscii(record.cwd || ""), 64),
    model: deviceText(
      record.agent === "codex" || record.agent === "antigravity" ? agentModel(record) : tx.model || record.model || "",
      20,
    ),
    branch: deviceText(await gitBranch(record.cwd || ""), 20),
    // Only sent when there IS one, so a titleless session costs no payload bytes.
    // 40 chars: the device's title lane fits ~28 and trims the rest with "...", and
    // this rides in every tick alongside asks that can claim 1400 chars.
    ...(tx.title ? { title: deviceText(tx.title, 40) } : {}),
    // WHICH APP owns this session, stamped by the hook from the environment it
    // inherits (see owningApp() there). Passed through for the MENU-BAR app,
    // which uses the bundle id to jump to that app rather than only revealing
    // the folder; the device ignores it. Only-when-present for the same reason
    // as `title`, and absent for a Codex thread read off a rollout, where no
    // hook ran to observe an environment.
    // Transliterated but NOT capped: the menu bar resolves this bundle id to
    // jump to the owning app, so a truncated one would break that, while a
    // multi-byte one would still be spending the device's line budget.
    ...(record.app?.id ? { app: toAscii(record.app.id) } : {}),
    ...(record.app?.entry ? { appEntry: toAscii(record.app.entry) } : {}),
    // Detail-screen extras. Short keys and only-when-present, because these ride in
    // EVERY tick: the prompt is the expensive one at ~100 chars x 6 sessions.
    ...(tx.prompt ? { prompt: deviceText(tx.prompt, 100) } : {}),
    // Wall-clock times as seconds-since-local-midnight (see secondsSinceMidnight):
    // when the session began, and when it last did anything.
    startSec: secondsSinceMidnight(tx.startedMs),
    actSec: secondsSinceMidnight(record.updated_at),
    // Short on purpose: this rides in every payload, and the device's line
    // buffer is sized for asks carrying 1400-char details.
    agent: wireAgent(record.agent),
  };
  // Remember where this session's transcript lives, keyed by the SAME truncated id
  // the device sees - that id is all it can send back when asking for history.
  // NOT Antigravity's: the history reader parses Claude's transcript format, and an
  // Antigravity transcript_full.jsonl is a different shape entirely.
  if (record.transcript && record.agent !== "antigravity") transcriptById.set(item.id, record.transcript);
  // Pending question (already truncated by the hook) rides along so the
  // device can display it and offer the options as buttons. We attach a
  // per-prompt nonce; the device HMACs it back so we can trust the answer.
  // A nonce for a typed or spoken MESSAGE. ~~Present ONLY while this session is
  // READY.~~ WIDENED 2026-09-13 to cover `working` as well, deliberately and at
  // the user's direction: the useful case is watching a session work and adding
  // "also check X" for it to pick up AFTER this turn, and the inbox is built for
  // exactly that - postToSessionInbox defaults to priority `next`, which QUEUES
  // rather than interrupting (`now` is the one that interrupts). Voice could
  // already reach a working session, because it posts from the host and needs no
  // device credential at all; typing could not, purely because this line withheld
  // the nonce. That asymmetry was the accident, not the capability.
  //
  // STILL OMITTED for every other status, so the device is never holding a
  // credential for a state in which it must not offer the control - the same
  // reason ask.answerable is stamped per prompt rather than read from a live
  // global. handleTypedPrompt re-checks the status on arrival regardless.
  // Never for Antigravity: nothing can deliver typed text into a running agy session
  // (it has no inbox), and a headless `agy --conversation` turn would be a second,
  // concurrent author of it. No credential, so the device never offers the control.
  if (MSG_OK_STATUS.has(record.status) && record.id && msgDeliverable(record)) item.pnonce = nonceForSession(record.id);
  if (record.ask) {
    // A SPREAD, not a field list, and that is what carries the hook's newer
    // fields through untouched - `optDescs` (the per-option descriptions,
    // parallel to `options`) rides here with no code of its own. Do not
    // turn this into an allow-list of named fields: every future field the
    // hook learns to publish would then have to be added in two places, and
    // forgetting the second one is silent - the device simply never sees it.
    item.ask = { ...record.ask, nonce: nonceForPid(record.ask.pid) };
    // Only questions can be answered by voice: emitDecision carries free
    // text for a question and discards it for a plan, and a spoken answer to
    // a permission prompt could only ever be a DENY.
    item.ask.voice = record.ask.kind === "question";
    // THE TAPPABLE TOKENS. Extracted HERE and not on the device, because the
    // ESP32 only ever draws buttons and never re-derives what they say - the
    // hardest thing to type there is exactly the token the question already
    // printed, and this process has already parsed the ask.
    //
    // toAscii FIRST, askChips SECOND, and that order is load-bearing: CHIP_BYTES
    // is a BYTE cap, so capping before the transliteration would cap a string
    // whose byte count then changes under the cap (a multi-byte character
    // transliterating to a shorter or longer ASCII run), and the cap would not be
    // a byte cap at all. Same reasoning, same shape, as session.path's
    // truncatePath(toAscii(...)) above. `options` rides along so a chip that
    // merely restates a button already on the screen does not spend one of four
    // scarce slots on a duplicate.
    //
    // ONLY-WHEN-PRESENT, for the same reason `title` and `prompt` are: this rides
    // in EVERY tick, and a prompt with no tappable token in it must cost no
    // payload bytes at all.
    //
    // THE LINE'S HEADROOM WAS MEASURED BEFORE THIS FIELD WAS ADDED, not assumed
    // (task 9's report has the numbers): 214 bytes is the most one session's
    // chips can be, 1,284 for all six, against the 1,763 bytes the saturated
    // 6-session line leaves under feedChar's 16,000-byte guard - and the worst
    // real cost over the 133 ask-carrying ticks in the host log was 40 bytes.
    // host/wire-bytes-check.mjs now asserts that arithmetic rather than trusting
    // this comment.
    const chips = askChips(toAscii(record.ask.detail ?? ""), record.ask.options ?? []);
    if (chips.length) item.ask.chips = chips;
    // Seconds left before the hook stops waiting, for the keyboard countdown.
    const ne = askNonces.get(record.ask.pid);
    // No budget configured (the "forever" default) means no countdown to draw.
    if (ne && HOOK_WAIT_MS[item.agent] != null) {
      const budget = HOOK_WAIT_MS[item.agent];
      item.ask.sec = Math.max(0, Math.round((budget - (Date.now() - ne.first)) / 1000));
    }
    // NO voiceText/voiceSha here any more. A transcript used to ride the ask
    // object on every tick so the device could raise a confirm screen from it;
    // it now travels once, on the `voice` object, and lands in an editable
    // draft. Republishing it here would paste the same sentence into that draft
    // every 5 seconds.
  }
  return item;
}

// ---------- How many sessions travel, and how much of each ----------
// TWO NUMBERS, NOT ONE, and the distinction is the whole shape of the sessions
// payload since board 2 learned to scroll.
//
// SESSION_FULL_SLOTS is how many sessions carry a FULL record - prompt, ask, chips,
// options, nonce. It is the firmware's own MAX_SESSIONS and must stay equal to it:
// that is the number the device sizes its ask buffers by, and a host sending seven
// full records would simply have the seventh's ask dropped on arrival.
//
// SESSION_ROW_CAP is how many travel at all. Board 2 holds SESSION_SLOTS (20) of
// them in PSRAM and scrolls; board 1 keeps six and ignores the tail, which costs it
// only the bytes - its parse loop fills its six slots and stops.
//
// TRANSCRIBED HERE, BOUND BY A CHECKER. This process cannot parse the firmware at
// runtime, so host/session-lean-check.mjs parses both out of the real headers and
// fails by name if either drifts - the same discipline wire-fit.mjs's
// DEVICE_LINE_GUARD_BYTES is held to, and for the same reason: a silent divergence
// here is a truncation nobody sees.
const SESSION_FULL_SLOTS = 6;
const SESSION_ROW_CAP = 20;
// The tick's records, keyed by the truncated id the device sees - see readSessions().
const focusRecords = new Map();
// THE SESSION THE DEVICE HAS A DETAIL CARD OPEN ON, or "". While it is set, that
// session is built as a FULL record even if the urgency sort puts it in the lean
// tail - which is what keeps the card filled rather than blanking it five seconds
// later when the next tick re-sends the row lean.
//
// THE ONE-SHOT `sdetail` REPLY IS STILL WHAT FILLS THE CARD, and this is what KEEPS
// it filled. The two are not redundant: the reply lands in ~100ms where the next
// tick could be five seconds away, and the pin outlives the reply. Neither alone is
// enough - a reply with no pin blanks on the next tick, a pin with no reply leaves
// the card empty for up to five seconds after the tap.
//
// ONE id, not a set: the device has one detail card. Cleared by `FOCUS -` when that
// card closes, and harmless if it is ever missed - a stale id simply names a session
// that is built full for nothing, and one that has ended is not in `top` at all.
let focusPinnedId = "";
// The MENU BAR's session list - the device's plus Gemini - set by readUsage() each
// tick and printed on the tick's log line, which is the menu's only feed.
let menuSessions = { list: [], total: 0 };

async function readSessions(agents = agentSwitches()) {
  let files;
  try {
    files = await track("readSessions:dir", fs.readdir(SESSIONS_DIR));
  } catch {
    files = []; // no Claude session has run yet - Codex and Antigravity are still read below
  }

  const records = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const filePath = path.join(SESSIONS_DIR, file);
    try {
      const record = JSON.parse(await track("readSessions:record", fs.readFile(filePath, "utf8")));
      // ENDED IS A DELIBERATE SIGNAL, checked before the general staleness guard
      // and on its own, shorter clock (SESSION_ENDED_GRACE_MS) - see its
      // definition for why the two questions differ. `ended_at` falls back to
      // `updated_at` for a record written before this field existed (an older
      // hook, or one that raced a host restart); both are set together by the
      // hook today, so that fallback is only ever exercised by old data.
      //
      // A LIVE PROCESS OUTRANKS THE CLOCK: see host/session-liveness.mjs. "remove" is
      // a ghost row whose grace is over, or a record with no liveness evidence that
      // has been quiet past SESSION_STALE_MS; "end" is a Claude session whose process
      // has gone without a SessionEnd, rewritten here exactly as the hook would have
      // written it so it gets the same brief ghost row.
      const fate = sessionFate(record, {
        now: Date.now(),
        staleMs: SESSION_STALE_MS,
        endedGraceMs: SESSION_ENDED_GRACE_MS,
        isAlive: pidAlive,
        exists: existsSync,
      });
      if (fate === "remove") {
        await track("readSessions:rm", fs.rm(filePath, { force: true }));
        continue;
      }
      if (fate === "end") {
        delete record.ask;
        record.status = "ended";
        record.ended_at = record.updated_at = Date.now();
        // Atomic, like the hook's own writes. The process that owned this record is
        // gone, so no hook can be writing it at the same moment.
        await track("readSessions:end", fs.writeFile(filePath + ".tmp", JSON.stringify(record))
          .then(() => fs.rename(filePath + ".tmp", filePath)))
          .catch(() => {});
        console.log(`Sessions: ${path.basename(file, ".json").slice(0, 8)} ended - its Claude process ` +
                    `${socketPid(record)} is gone and no SessionEnd arrived.`);
      }
      // The filename IS the session id - carry it so the device can match
      // sessions across polls even when two sessions share a project name.
      // The record says which tool wrote it (the hook stamps it). Only fall back to
      // "claude" for records written before that field existed.
      records.push({
        ...record,
        id: path.basename(file, ".json"),
        agent: record.agent === "codex" || record.agent === "antigravity" ? record.agent : "claude",
      });
    } catch {
      // ignore unreadable/partially-written file this tick
    }
  }

  // Codex threads join the SAME list and the same ranking, so a mixed set sorts by
  // how much it needs you rather than by which tool it came from. They arrive
  // pre-shaped by readCodexSessions().
  // Codex arrives from both directions now; the hook record wins where both exist.
  // AN AGENT THAT IS SWITCHED OFF IS NOT READ AT ALL (host/agents.mjs): no rollout
  // walk for Codex, no index query for Antigravity - and its hook records, which its
  // hooks keep writing, are filtered out below.
  const merged = mergeById(agents.codex ? await track("readSessions:codex", readCodexSessions()) : [], records);
  // ANTIGRAVITY: pulled from its own conversation index every tick, and pushed by
  // deckhand-antigravity-hook.mjs when its hook is installed - merged FIELD BY FIELD,
  // the index's live status winning (mergeAntigravity, sessions-merge.mjs). A hook
  // record for a SUBAGENT conversation is dropped: the index knows which conversations
  // have a parent and the hook payload does not, and a subagent is not a session
  // anyone waits on (the pull path has always skipped them).
  const others = merged.filter((r) => r.agent !== "antigravity");
  let withAg = others;
  if (agents.antigravity) {
    const ag = readGeminiSessions();
    const agChildren = ag.children ?? new Set();
    // Field by field, not record by record - see mergeAntigravity() for the measurement.
    const agHook = merged.filter((r) => r.agent === "antigravity" && !agChildren.has(r.id));
    withAg = [...others, ...mergeAntigravity(ag, agHook)];
  }
  records.length = 0;
  records.push(...withAg.filter((r) => agents[agentOf(r)] !== false));

  // Urgency first, recency second: the display fits 6 sessions, and when
  // there are more, a session that NEEDS INPUT must never be the hidden one.
  // ENDED RANKS BELOW EVERY LIVE SESSION, and that is not cosmetic. The hook
  // stamps `updated_at` when it writes the "ended" record, so for the whole of
  // SESSION_ENDED_GRACE_MS a ghost row is the MOST RECENTLY UPDATED thing in
  // this list - in bucket 2 beside "working" it therefore sorted ABOVE every
  // session actually doing something, took the device's expanded hero card, and
  // could push a live session out of SESSION_ROW_CAP into the lean tail. The
  // ghost row's job is "that session did not just vanish", not "look at me".
  // The device's own urgencyRank() (deckhand_display.ino) carries the same rank
  // for the same reason - it re-sorts what it receives, so fixing only this end
  // would have left the hero card wrong on the glass.
  const rank = (r) =>
    r.status === "asking" ? 0 : r.status === "waiting" ? 1 : r.status === "ended" ? 3 : 2;
  records.sort((a, b) => rank(a) - rank(b) || b.updated_at - a.updated_at);
  const top = records.slice(0, SESSION_ROW_CAP);


  // THE LEAN TAIL. Sessions past the full-payload set carry ONLY what the device's
  // ROW draws - verified against every field drawSessionRow() and
  // buildSessionSubline() actually read - and nothing the DETAIL card needs. No
  // prompt, no ask, no chips, no nonce.
  //
  // ~120 bytes each against ~900 for a full one, so the fourteen of them cost about
  // 1.7KB per 5s tick. That is the number that decides this design: the BLE link is
  // the measured bottleneck (~666 B/s at the 20-byte chunks and 30ms interval macOS
  // negotiates), and fourteen FULL records would have been ~12KB a tick - most of
  // feedChar's 16,000-byte line guard, every five seconds, to show rows nobody is
  // looking at most of the time.
  //
  // NO pnonce, DELIBERATELY, and it is a credential rather than an oversight: the
  // device must never hold one for a session it cannot correctly offer the control
  // for. A lean row gets its nonce when it is FOCUSed, from the same builder above,
  // which re-reads the status at that moment.
  const buildLeanItem = async (record) => {
    // THE TRANSCRIPT IS STILL READ, and that is a deliberate split between the two
    // costs this design trades. The expensive thing is the WIRE - the BLE link is
    // the measured bottleneck - and that is what stays lean. transcriptInfo() is a
    // 64KB tail read and four regexes against a page-cached file; doing fourteen
    // more of them every 5s is a local cost the Mac does not notice.
    //
    // It is read for ONE field: `model`. The row's sub-line is model + branch, and
    // for a Claude session `model` is empty in the hook's own record - it only
    // exists in the transcript. Skipping the read would have shipped lean rows with
    // a half-empty sub-line, and the sub-line is precisely why the scrolling row is
    // 79px rather than the 65px rung that fits six on screen. Sending a row whose
    // distinguishing line is blank would have given that height back for nothing.
    const tx =
      record.agent === "codex" || record.agent === "antigravity"
        ? { model: agentModel(record) }
        : await transcriptInfo(record.transcript);
    return {
      id: (record.id || "").slice(0, 12),
      name: deviceText(await projectName(record.cwd || ""), 22),
      status: record.status,
      model: deviceText(tx.model || record.model || "", 20),
      branch: deviceText(await gitBranch(record.cwd || ""), 20),
      // NO `title`, and it is absent by DERIVATION rather than by economy: a 79px
      // scrolling row draws the sub-line layout, not the title one (79 is below
      // SESSION_TITLE_MIN_H), so a title sent here could not be drawn by anything.
      // A FOCUSed row gets one from the full builder, which is also the only screen
      // that would show it.
      actSec: secondsSinceMidnight(record.updated_at),
      agent: wireAgent(record.agent),
      // THE FLAG THE DEVICE READS TO KNOW ITS CARD WOULD BE EMPTY. Without it a
      // lean row and a genuinely promptless session are indistinguishable there,
      // and the detail card would say "no prompt" for a session that has one.
      lean: true,
    };
  };

  // EVERY RECORD THAT TRAVELLED, FINDABLE BY THE ID THE DEVICE SEES - which is the
  // truncated 12-character one, because that is all it can send back. This is what
  // lets `FOCUS <id>` rebuild a FULL record for a row that shipped lean, using the
  // same builder the tick uses rather than a second copy of it.
  //
  // REBUILT EACH TICK rather than accumulated: a session that has ended must stop
  // being focusable, and a map that only ever grew would answer FOCUS for a session
  // the list no longer has.
  focusRecords.clear();
  for (const r of top) if (r.id) focusRecords.set(r.id.slice(0, 12), r);

  // WHICH ROWS ARE FULL. The first SESSION_FULL_SLOTS by urgency, PLUS whichever
  // session the device has a card open on.
  //
  // ADDED, NOT SWAPPED IN, and the first version of this got it wrong. Displacing
  // the last of the prefix keeps the full-record count at exactly six - which looks
  // tidy and is a real defect: the displaced row is the SIXTH MOST URGENT session,
  // and its own detail card would blank while somebody reads a card on row twelve.
  // With two boards on one host it is worse, because board 1 takes the first six
  // rows and would silently lose row 5's prompt and ask to a pin set by board 2 -
  // a regression on a board that does not even have this feature.
  //
  // THE EXTRA RECORD IS AFFORDABLE BY CONSTRUCTION. Nothing on the device is sized
  // by MAX_SESSIONS any more - every one of the SESSION_SLOTS SessionInfos carries
  // full ask buffers - so a seventh full row lands correctly in whatever slot it
  // arrives in. And if it ever pushes the line over feedChar's guard, fitPayload's
  // tier 0 sheds LEAN ROWS first, which is exactly the right thing to give up.
  //
  // THE WIRE ORDER IS UNTOUCHED. This decides how much of each row travels, never
  // where it sits, so the full set is no longer a prefix and the list does not
  // reorder under the user's finger. The device reads `lean` per row and never
  // assumes a prefix, which is what makes that safe.
  const fullIdx = new Set(top.slice(0, SESSION_FULL_SLOTS).map((_, i) => i));
  if (focusPinnedId) {
    const pin = top.findIndex((r) => (r.id || "").slice(0, 12) === focusPinnedId);
    if (pin >= 0) fullIdx.add(pin);
  }
  const list = await track("readSessions:rows", Promise.all(
    top.map((record, i) => (fullIdx.has(i) ? buildSessionItem(record) : buildLeanItem(record))),
  ));
  // A lean row's transcript is registered too, so a FOCUSed row can open its history
  // the same way a full one can. Keyed by the SAME truncated id the device sees.
  for (const r of top) if (r.transcript && r.id && r.agent !== "antigravity") transcriptById.set(r.id.slice(0, 12), r.transcript);
  // THE MENU'S LIST is the device's list now. It used to be the device's PLUS
  // Antigravity, which was menu-only because the firmware drew every agent that was
  // not "cx" as CLAUDE; the firmware now knows "ag" (sessions.ino), so both see the
  // same rows in the same order.
  return {
    list,
    menu: { list, total: records.length },
    total: records.length,
    // Sessions that did not fit AT ALL - now beyond twenty rather than beyond six.
    // Only nonzero with 21+ simultaneously-asking sessions, but if that ever
    // happens the device must say so rather than hide it.
    hiddenAsking: records.slice(SESSION_ROW_CAP).filter((r) => r.status === "asking").length,
  };
}

// Last good token counts, so a failed read costs the COUNT and not the tick -
// see host/ccusage.mjs (named for the tool that used to supply them) for why.
let lastTokens = null;
let tokensStaleLogged = false;

// THE TOKEN COUNTS ARE READ HERE, NOT BY CCUSAGE (host/claude-tokens.mjs). ccusage
// re-read every transcript on every run - 1.3 GB here - and peaked at ~1.25 GB per
// run; this host ran its two reports in parallel, back to back, so ~2.5 GB was
// resident almost all the time (measured 2026-11-13) for three numbers. The reader
// reads each transcript once and then only what is appended: ~2 s and a 43 MB peak
// for the first pass, ~50 ms a tick after, ~3 MB kept.
//
// Still BESIDE the tick and single-flight, for the reason ccusage was: the tick
// writes the heartbeat, and a slow read must cost token freshness, never the tick
// (a 25s tick gap once flipped the menu bar to Stopped). The FIRST tick waits, so a
// fresh host publishes measured counts rather than "nothing measured yet".
const claudeTokens = makeClaudeTokens({ root: PROJECTS_DIR });
let tokensLatest = null; // the last read's three figures; null when it failed
let tokensInFlight = null;
let tokensEverFinished = false;
function kickTokens() {
  if (tokensInFlight) return tokensInFlight;
  tokensInFlight = claudeTokens
    .read()
    .then(
      (v) => { tokensLatest = v; },
      (err) => { tokensLatest = null; console.error(`Token counts: read failed: ${err?.stack || err}`); }
    )
    .finally(() => {
      tokensEverFinished = true;
      tokensInFlight = null;
    });
  return tokensInFlight;
}

// Antigravity usage (host/gemini-quota.mjs), from one of TWO sources, best first:
//   1. an Antigravity app's local server, if one is running - ~35ms, so asked at most
//      once a MINUTE;
//   2. the CLI's own `agy -p /usage`, when no server answered - a process spawn of
//      ~3.6s and no model turn, so asked at most every GEMINI_QUOTA_CLI_EVERY_MS. This
//      is what makes usage work with only a terminal agy (measured 2026-11-11).
// Both are background and single-flight like ccusage: the tick never waits, it prints
// whatever the last answer was. A reading older than 6h is dropped rather than shown
// as stale forever. The device gets it too now (antigravityUsageForDevice()).
const GEMINI_QUOTA_EVERY_MS = 60_000;
const GEMINI_QUOTA_CLI_EVERY_MS = 5 * 60_000;
const GEMINI_QUOTA_DROP_MS = 6 * 3600_000;
let geminiQuota = null;            // { list, at, src: "app"|"cli" }
let geminiQuotaInFlight = null;
let geminiQuotaAskedAt = 0;
let geminiQuotaCliAskedAt = 0;
function kickGeminiQuota() {
  if (geminiQuotaInFlight || Date.now() - geminiQuotaAskedAt < GEMINI_QUOTA_EVERY_MS) return;
  geminiQuotaAskedAt = Date.now();
  geminiQuotaInFlight = (async () => {
    const fromApp = await readGeminiQuota();
    if (!agentSwitches().antigravity) return;
    if (fromApp) { geminiQuota = { list: fromApp, at: Date.now(), src: "app" }; return; }
    if (Date.now() - geminiQuotaCliAskedAt < GEMINI_QUOTA_CLI_EVERY_MS) return;
    // Stamped BEFORE the spawn, so a hang or a crash still counts as an attempt.
    geminiQuotaCliAskedAt = Date.now();
    const fromCli = await readGeminiQuotaFromCli();
    if (fromCli && agentSwitches().antigravity) geminiQuota = { list: fromCli, at: Date.now(), src: "cli" };
  })()
    .catch(() => {})
    .finally(() => { geminiQuotaInFlight = null; });
}
function antigravityUsageForDevice() {
  if (!geminiQuota || Date.now() - geminiQuota.at > GEMINI_QUOTA_DROP_MS) return {};
  const ageMs = Date.now() - geminiQuota.at;
  return antigravityDeviceUsage(ageQuota(geminiQuota.list, Math.floor(ageMs / 60000)), Math.round(ageMs / 1000));
}

function geminiQuotaLine() {
  if (!geminiQuota || Date.now() - geminiQuota.at > GEMINI_QUOTA_DROP_MS) return "";
  // Aged to NOW: resets count down between reads, and a window that has reset since
  // is dropped rather than shown with its old percentage (ageQuota).
  const ageMs = Date.now() - geminiQuota.at;
  const groups = ageQuota(geminiQuota.list, Math.floor(ageMs / 60000));
  if (!groups.length) return "";
  return `gmq=${quotaField(groups)} gmage=${Math.round(ageMs / 1000)} `;
}

// THE AGENTS SWITCHES (host/agents.mjs), re-read every tick. Turning one off drops
// what was cached for it, so nothing it measured lingers - and turning it back on
// re-reads from scratch rather than resurfacing an hours-old figure as current.
const agentSwitches = makeAgentSwitches();
// SOFTWARE ONLY (host/display-mode.mjs): no display, so no USB port is opened and
// Bluetooth is never started. Read ONCE here - the app restarts the host to change it.
const { softwareOnly: SOFTWARE_ONLY, usageOnly: USAGE_ONLY } = readDisplayMode();
// Don't load the hardware drivers on a Mac that never uses them.
const SerialPort = SOFTWARE_ONLY ? null : (await import("serialport")).SerialPort;
const noble = SOFTWARE_ONLY ? null : (await import("@abandonware/noble")).default;
const DatabaseSync = USAGE_ONLY ? null : (await import("node:sqlite")).DatabaseSync;
let agentsSeen = null;
function noteAgents(agents) {
  const sig = describeOff(agents);
  if (sig === agentsSeen) return;
  if (agentsSeen !== null || sig) console.log(sig ? `Agents: OFF - ${sig} (not read, not shown).` : "Agents: all on.");
  if (agentsSeen?.includes("claude") && agents.claude) pollExtraAccounts();
  agentsSeen = sig;
  if (!agents.claude) extraAccounts.clear();
  if (!agents.codex) { codexRateLimits = null;
    codexAuthCache.clear(); codexRollCache.clear(); codexReadings.clear(); codexExtraAccounts = [];
    codexPollFirst = true; codexProfiles.slots.clear(); lastUsageScan = 0;
    otherRollouts.clear(); otherLabels.clear();
  }
  // The ask stamps too, so switching it back on asks at once instead of waiting out
  // the minute (or the CLI's five) since the last ask before it was switched off.
  // Measured: without this, usage stayed absent for every tick of a 25s window after.
  if (!agents.antigravity) { geminiQuota = null; geminiQuotaAskedAt = 0; geminiQuotaCliAskedAt = 0; }
}

// Codex's rollout reader also merges the free CLI poll with per-account readings.
// Keep that step without opening the hooks directory, querying the conversation
// index, reading Claude transcripts, or starting git for each live session.
async function readQuotaAccounts(agents) {
  if (agents.codex) await track("usage:codex", readCodexSessions());
  return { list: [], total: 0, hiddenAsking: 0 };
}

async function readUsage() {
  const agents = agentSwitches();
  noteAgents(agents);
  const chosen = currentProfiles();
  if (chosen !== profiles) {
    profiles = chosen;
    lastUsageScan = 0;
    if (agents.claude) pollExtraAccounts();
  }
  if (agents.antigravity) kickGeminiQuota();
  // The token counts are NOT on this list - see kickTokens above. The rest are
  // still gathered together and none of them can reject the tick. countInventory()
  // is readdir-only (no stat, no content read - see
  // host/project-replies.mjs) so it is cheap enough to sit on this list too.
  // The full project listing and a project's own session list are NOT built
  // here, deliberately - see the note beside hostSecondsSinceMidnight below.
  // Claude OFF: no token read and no rate-limit cache read, and the OAuth poll skips
  // its network call (pollOauthUsage) - its figures go out as "none", as on a Mac that
  // has never measured them.
  const countTokens = agents.claude && !USAGE_ONLY;
  if (countTokens) {
    const tokensRun = kickTokens();
    if (!tokensEverFinished) await track("tokens:first", tokensRun);
  }
  const [rateLimits, sessions, projectInventory] = await Promise.all([
    track("readRateLimits", agents.claude ? readRateLimits() : Promise.resolve({})),
    track("readSessions", USAGE_ONLY ? readQuotaAccounts(agents) : readSessions(agents)),
    track("countInventory", USAGE_ONLY ? Promise.resolve({}) : countInventory()),
  ]);
  const fiveHour = rateLimits.five_hour;
  const sevenDay = rateLimits.seven_day;

  // A finished read is reused tick after tick until the next one lands. A failed
  // read is null, and pickTokens carries the last good figures over as stale rather
  // than publishing a measured-looking zero.
  const tokens = countTokens
    ? pickTokens(tokensLatest ?? {}, lastTokens)
    : { sessionTokens: 0, weekAllTokens: 0, weekFableTokens: 0, stale: tokensStaleLogged };
  if (countTokens && !tokens.stale) lastTokens = { ...tokens };
  // Logged on the EDGE, not per tick: these run every 5s and a stale-token
  // line each time would bury the tick lines it sits between.
  if (tokens.stale !== tokensStaleLogged) {
    console.error(
      tokens.stale
        ? `Token counts are STALE - carrying the last reading forward${tokens.everMeasured ? "" : " (nothing measured yet)"}.`
        : "Token counts are live again."
    );
    tokensStaleLogged = tokens.stale;
  }

  // Use whichever quota source is genuinely NEWER. An OAuth snapshot from 30
  // minutes ago (endpoint in a rate-limit back-off) still beats a statusLine
  // cache that only updates in terminal sessions - for a desktop-app-only
  // user that cache can be days old. Reset countdowns stay live either way,
  // since they're computed from absolute timestamps; only the % ages, and
  // quotaAgeSec tells the device exactly how much.
  // ...unless the cache's windows are not the OAuth account's: then it was written by a
  // session still holding another account's token, and OAuth wins whatever its age. See
  // host/quota-source.mjs.
  const oauthAt = oauthUsage?.fetchedAt ?? 0;
  const cacheAt = rateLimits.written_at ?? 0;
  const pick = pickQuotaSource(oauthUsage, rateLimits);
  if ((pick.reason === "other-account") !== quotaCacheForeignLogged) {
    quotaCacheForeignLogged = pick.reason === "other-account";
    console.error(quotaCacheForeignLogged
      ? "Quota: the statusLine cache's windows are not the signed-in account's (a session on another account's token) - using OAuth."
      : "Quota: the statusLine cache agrees with the signed-in account again.");
  }
  if ((pick.reason === "rewind") !== quotaCacheRewindLogged) {
    quotaCacheRewindLogged = pick.reason === "rewind";
    console.error(quotaCacheRewindLogged
      ? `Quota: the statusLine cache holds a higher figure than a newer OAuth poll in the same window (5h ${fiveHour?.used_percentage}% vs ${oauthUsage?.fiveHourPct}%, 7d ${sevenDay?.used_percentage}% vs ${oauthUsage?.sevenDayPct}%) - usage went down and the cache missed it; using OAuth.`
      : "Quota: the statusLine cache no longer contradicts OAuth.");
  }
  const useOauth = agents.claude && pick.useOauth;
  const quotaAt = useOauth ? oauthAt : cacheAt;
  const five = quotaWindow(
    useOauth ? oauthUsage.fiveHourPct : fiveHour?.used_percentage,
    useOauth ? oauthUsage.fiveHourResetsAtMs : fiveHour?.resets_at ? fiveHour.resets_at * 1000 : null
  );
  const seven = quotaWindow(
    useOauth ? oauthUsage.sevenDayPct : sevenDay?.used_percentage,
    useOauth ? oauthUsage.sevenDayResetsAtMs : sevenDay?.resets_at ? sevenDay.resets_at * 1000 : null
  );

  // The menu's session list is kept OFF the returned `usage`, because `usage` is
  // spread into the device's payload - see readGeminiSessions() for why Gemini
  // rows must not travel there. The tick's log line reads it from here instead.
  menuSessions = sessions.menu ?? { list: sessions.list ?? [], total: sessions.total ?? 0 };

  return {
    fiveHourPct: five.pct,
    fiveHourResetInMin: five.resetInMin,
    sessionTokens: tokens.sessionTokens,
    sevenDayPct: seven.pct,
    sevenDayResetInMin: seven.resetInMin,
    weekAllTokens: tokens.weekAllTokens,
    weekFableTokens: tokens.weekFableTokens,
    weekFablePct: useOauth ? oauthUsage.weekFablePct : null,
    quotaSource: useOauth ? "oauth" : "cache",
    // How old the quota numbers actually are, so the device can flag stale
    // data on screen - the footer's freshness only covers the transport.
    quotaAgeSec: agents.claude && quotaAt > 0 ? Math.round((Date.now() - quotaAt) / 1000) : null,
    ...(agents.codex ? codexUsage() : {}),
    ...(agents.antigravity ? antigravityUsageForDevice() : {}),
    sessions: sessions.list,
    sessionsTotal: sessions.total,
    hiddenAsking: sessions.hiddenAsking,
    // How many projects exist and how many transcripts they hold in total -
    // readdir-cheap counters, not the listing itself. The full project
    // listing, and any one project's own session list, are BOTH deliberately
    // absent from this payload: 132 sessions at ~150 bytes is ~20KB every 5s
    // against a link measured at 6.6 KB/s - three seconds of radio every
    // five, for a screen that is usually closed. Those two ship ON DEMAND
    // only, once something on the device asks for them (see the reply
    // builders host/project-replies.mjs exports, wired in further up this
    // file).
    projectCount: projectInventory.projectCount,
    sessionTotal: projectInventory.sessionTotal,
    // Seconds since local midnight, so the device can render a live clock
    // without needing to know the timezone - it just ticks this forward
    // with millis() between updates and re-syncs on every poll.
    hostSecondsSinceMidnight:
      new Date().getHours() * 3600 + new Date().getMinutes() * 60 + new Date().getSeconds(),
  };
}

// ---------- Device -> host lines (both transports) ----------
// KEYED BY SENDER, not by line. The device sends every answer on both of its
// transports at once, so one device's two copies must collapse into one - that is
// what these have always done. With two boards attached the same guard, keyed on
// the LINE alone, would also collapse two DIFFERENT devices answering the same
// prompt with the same option index: the second board's answer would vanish, and
// nothing would say so. A map keyed on senderKey() keeps the first behaviour and
// removes the second. Kept separate from the prompt map so a message and an
// answer cannot suppress each other, which sharing one would allow.
const DEVICE_DEDUP_MS = 3000;
const lastAnswerBySender = new Map(); // senderKey -> { line, at }
const lastPromptBySender = new Map();
function isDuplicateFrom(map, via, line) {
  const key = senderKey(via);
  const now = Date.now();
  for (const [k, v] of map) if (now - v.at > DEVICE_DEDUP_MS) map.delete(k);
  const prev = map.get(key);
  if (prev && prev.line === line && now - prev.at < DEVICE_DEDUP_MS) return true;
  map.set(key, { line, at: now });
  return false;
}

// ---------- audio capture sink ----------
// MICREC dumps ~445 base64 lines back to back. Those must NOT go through
// console.log: it writes to the log file AND to stdout, and under `open
// DeckhandBLE.app` stdout has no reader - so once that pipe fills, the write
// blocks, this reader stops draining the serial port, and the OS buffer
// overflows. MEASURED: at 460800 that lost ~19% of the lines (362 of 445
// arriving), and the surviving mu-law decoded as loud garbage that Whisper
// confidently transcribed as words nobody said. Writing straight to a file keeps
// the reader hot and keeps a megabyte of base64 out of the log.
const AUDIO_DIR = path.join(os.homedir(), "Deckhand-audio");
const SHOT_DIR = path.join(os.homedir(), "Deckhand-shots");
// Rebuilds the panel image and writes a PNG directly - no intermediate text file
// and no external encoder. zlib is in node, and a PNG is four chunks, so the
// whole thing is cheaper than shipping a decoder script the user has to run.
// THE CAPTURE BUFFER BELONGS TO THE LINK: one SCREENSHOT fans out to every
// connected board and their rows come back concurrently on separate ports.
async function finishShot(link) {
  const cap = link.shot;
  link.shot = null;
  if (!cap) return;
  const m = cap.header.match(/w=(\d+) h=(\d+)/);
  const w = m ? Number(m[1]) : 240, h = m ? Number(m[2]) : 320;
  if (cap.rows.length !== h) {
    console.log(`SHOT: ${linkLabel(link.id)} incomplete - ${cap.rows.length}/${h} rows, not written`);
    return;
  }
  // RGB565 big-endian (the device serialises it that way so there is nothing to
  // guess) -> 8-bit RGB, expanding each channel by replicating its high bits so
  // full-scale stays full-scale rather than 31/32 of it.
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let o = 0;
  for (let y = 0; y < h; y++) {
    raw[o++] = 0;                                  // PNG filter: none
    const px = Buffer.from(cap.rows[y], "base64");
    for (let x = 0; x < w; x++) {
      const v = (px[x * 2] << 8) | px[x * 2 + 1];
      const r = (v >> 11) & 31, g = (v >> 5) & 63, b = v & 31;
      raw[o++] = (r << 3) | (r >> 2);
      raw[o++] = (g << 2) | (g >> 4);
      raw[o++] = (b << 3) | (b >> 2);
    }
  }
  const zlib = await import("node:zlib");
  const idat = zlib.deflateSync(raw, { level: 9 });
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;  // 8-bit RGB
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0)),
  ]);
  await fs.mkdir(SHOT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  // THE DEVICE IS IN THE FILENAME. One SCREENSHOT now produces one PNG per board
  // and the two are otherwise told apart only by their dimensions - which works
  // until both boards are the same model. The stamp alone was never a
  // distinguisher either: board 2 finishes a capture in 0.4s and board 1 in ~18s,
  // so they rarely share a second, but "rarely" is not a filename rule.
  const who = (link.name || link.id).replace(/[^A-Za-z0-9_.-]/g, "_");
  const out = path.join(SHOT_DIR, `shot-${stamp}-${who}.png`);
  await fs.writeFile(out, png);
  console.log(`SHOT: ${linkLabel(link.id)} ${w}x${h} -> ${out} (${(png.length / 1024).toFixed(1)}KB, ` +
              `${((Date.now() - cap.started) / 1000).toFixed(1)}s)`);
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c ^ -1;
}
// Captures are never overwritten (each is timestamped), so without this the directory only
// grows - ~100KB to 1MB per take. Age-based, with a floor on the count so a long quiet
// spell can't wipe the lot: the newest AUDIO_KEEP_MIN survive regardless of age, which
// matters because comparing an old capture against a new one is a real workflow here.
// Only capture-*/stream-*.txt are considered; latest.wav and latest-clean.wav are
// regenerated by mic-wav.mjs and left alone.
const AUDIO_KEEP_DAYS = 7;
const AUDIO_KEEP_MIN = 10;
async function pruneAudioCaptures() {
  let names;
  try {
    names = await fs.readdir(AUDIO_DIR);
  } catch {
    return;
  }
  const takes = [];
  for (const n of names) {
    if (!/^(capture|stream)-\d+\.txt$/.test(n)) continue;
    const full = path.join(AUDIO_DIR, n);
    try {
      takes.push({ full, n, mtimeMs: (await fs.stat(full)).mtimeMs });
    } catch {
      /* vanished */
    }
  }
  takes.sort((a, b) => b.mtimeMs - a.mtimeMs); // newest first
  const cutoff = Date.now() - AUDIO_KEEP_DAYS * 86400_000;
  let removed = 0;
  for (let i = AUDIO_KEEP_MIN; i < takes.length; i++) {
    if (takes[i].mtimeMs >= cutoff) continue;
    try {
      await fs.rm(takes[i].full, { force: true });
      removed++;
    } catch {
      /* leave it */
    }
  }
  if (removed) console.log(`Audio: pruned ${removed} capture(s) older than ${AUDIO_KEEP_DAYS}d`);
}
// ---------- voice -> prompt ----------
// HOW a dictation aimed at a session gets delivered.
//   "inbox" (default)     - post it into the LIVE conversation over that session's
//       own messaging socket (host/session-inbox.mjs), which is what the device was
//       always trying to do. Falls back to the clipboard, loudly and by name,
//       whenever the post cannot be CONFIRMED in the session's transcript.
//   "clipboard"           - never touch the socket: put the transcript on the Mac's
//       clipboard and post a notification; YOU paste it into the session yourself.
//   "dispatch"            - the original behaviour: spawn `claude -p --resume <id>`.
//
// The default was "clipboard" from the day dispatch was demoted until the messaging
// socket was found; "clipboard" is kept verbatim as the escape hatch, because it is
// the only mode that involves no channel that can fail invisibly.
// Clipboard displaced dispatch because dispatch has three problems that showed up the first
// time it was used in anger: the headless run becomes a SECOND author appending to the
// same conversation concurrently (both were writing to one transcript, neither able to
// see the other), a headless `claude -p` does not fire PermissionRequest so nothing that
// needs approval can finish, and a mis-heard word goes straight to work - a real
// dictation came through as "make sure there is no sensitive data and SOME sensitive
// information", inverting half the instruction. Handing it to you costs hands-free
// operation and fixes all three: it arrives as an ordinary message, in one voice, with
// permissions behaving normally, and you get to read it before anything acts on it.
const VOICE_DELIVERY = process.env.DECKHAND_VOICE_DELIVERY || "draft";

// ---------- how a device message LANDS in the queue ----------
// The inbox frame carries a `priority`, and the receiver's own line is
//
//   let a = e.priority==="now"||e.priority==="next"||e.priority==="later"
//             ? e.priority : "next";
//
// (session-inbox.mjs carries the full disassembly and where to re-read it). So
// "next" is what an absent field already means, and THAT IS THE DEFAULT HERE
// TOO: "now" interrupts the turn Claude is in the middle of, which is a thing to
// ask for rather than a thing to inherit.
const INBOX_PRIORITIES = ["now", "next", "later"];
const INBOX_PRIORITY_DEFAULT = "next";
// The raw environment, KEPT SEPARATELY from the validated value, because a
// refusal has to be able to name what it refused - CLAUDE.md's "every refusal
// must NAME ITS CAUSE". `DECKHAND_INBOX_PRIORITY=noew` resolving silently to
// "next" is exactly the shape where a user changes a setting, nothing happens,
// and there is no way to find out why.
const INBOX_PRIORITY_ENV_RAW = (process.env.DECKHAND_INBOX_PRIORITY || "").trim();
// "" means "the env var is not in play" - unset OR set to something unusable.
// Both are the same fact for precedence (the device's own choice is free to
// win), and they are told apart in the BOOT LINE, not here.
const INBOX_PRIORITY_ENV = INBOX_PRIORITIES.includes(INBOX_PRIORITY_ENV_RAW)
  ? INBOX_PRIORITY_ENV_RAW
  : "";

/// What priority this message goes out at, AND WHY - the second half is the
/// point. `why` is logged on every delivery, so a priority that is not what
/// someone expected can be traced to the thing that set it without reading this
/// file. Same shape as currentMacEmoji()'s "(but DECKHAND_MAC_EMOJI overrides
/// it)": a knob whose effect is invisible is a knob that gets flipped twice.
///
/// THE ENV VAR WINS, AND THE LOG SAYS SO WHEN IT DOES. Two contributors and one
/// of them silently beating the other is the shape where a user flips the toggle
/// on the device, nothing changes, and there is no way anywhere to find out why.
/// Same pattern as currentMacEmoji()'s "(but DECKHAND_MAC_EMOJI overrides it)",
/// and it is named ONLY when there is actually something being overridden - an
/// "overrides nothing" on every line would be noise that teaches a reader to skip
/// the line that matters.
function resolveInboxPriority(via) {
  const dev = via ? msgPriByDevice.get(senderKey(via)) : null;
  const chosen = dev?.priority || "";
  if (INBOX_PRIORITY_ENV) {
    return {
      priority: INBOX_PRIORITY_ENV,
      why:
        chosen && chosen !== INBOX_PRIORITY_ENV
          ? `DECKHAND_INBOX_PRIORITY, which OVERRIDES ${dev.device || senderKey(via)}'s own "${chosen}"`
          : "DECKHAND_INBOX_PRIORITY",
    };
  }
  if (chosen) return { priority: chosen, why: `${dev.device || senderKey(via)}'s SETTINGS toggle` };
  return { priority: INBOX_PRIORITY_DEFAULT, why: "the default" };
}

const PBCOPY_BIN = "/usr/bin/pbcopy";
const OSASCRIPT_BIN = "/usr/bin/osascript";

function copyToClipboard(text) {
  return new Promise((resolve) => {
    try {
      const p = spawn(PBCOPY_BIN, { stdio: ["pipe", "ignore", "ignore"] });
      p.on("error", () => resolve(false));
      p.on("close", (code) => resolve(code === 0));
      p.stdin.end(text);
    } catch {
      resolve(false);
    }
  });
}

// AppleScript string literals are double-quoted with backslash escapes, and a stray quote
// or newline in a transcript would otherwise break the script (or worse, change it).
function asLiteral(s) {
  return `"${String(s).replace(/[\\"]/g, " ").replace(/[\r\n]+/g, " ").slice(0, 200)}"`;
}

function notify(title, subtitle, body) {
  return new Promise((resolve) => {
    execFile(
      OSASCRIPT_BIN,
      ["-e", `display notification ${asLiteral(body)} with title ${asLiteral(title)} subtitle ${asLiteral(subtitle)}`],
      () => resolve()
    );
  });
}

// Absolute paths on purpose: this process is launched via `open DeckhandBLE.app`,
// which does NOT inherit the shell's PATH, so bare "claude"/"whisper-cli" are not
// findable. Overridable for a different install.
const CLAUDE_BIN = process.env.CLAUDE_BIN || path.join(os.homedir(), ".local/bin/claude");
const WHISPER_BIN = process.env.WHISPER_BIN || "/opt/homebrew/bin/whisper-cli";
// Vocabulary priming. Whisper has no idea what this project's nouns are: a real
// dictation of "update CLAUDE.md" came back as "update core code MD5". An initial
// prompt biases the decoder toward expected terms and costs nothing - no bigger
// model, no extra time. --carry-initial-prompt re-applies it to every window, which
// matters for a 30s+ dictation (otherwise it only conditions the first 30s).
// The list lives in host/whisper-prompt.txt, NOT in a literal here: mic-stt.sh needs
// the same string and the two copies could drift. The literal below is a fallback for
// a partial checkout only - dictation must not stop working because a file is absent,
// and a silently EMPTY prompt would look like "priming stopped helping" rather than
// like a missing file, so the fallback is the old list rather than "".
const WHISPER_PROMPT_FILE = path.join(__dirname, "whisper-prompt.txt");
function loadWhisperPrompt() {
  if (process.env.WHISPER_PROMPT) return process.env.WHISPER_PROMPT;
  try {
    const text = readFileSync(WHISPER_PROMPT_FILE, "utf8")
      .split("\n").filter((l) => !l.startsWith("#")).join(" ").trim();
    if (text) return text;
    console.error(`Voice: ${WHISPER_PROMPT_FILE} has no prompt line - using the built-in list.`);
  } catch {
    console.error(`Voice: ${WHISPER_PROMPT_FILE} missing - using the built-in list.`);
  }
  return "Deckhand, CLAUDE.md, README.md, ESP32, firmware, flash, BLE, ADPCM, Whisper, " +
    "git commit, refactor, repository, session, transcript, host script, microphone.";
}
const WHISPER_PROMPT = loadWhisperPrompt();
// What dictation needs, checked as TWO separate things because they fail in
// identically-looking ways. `brew install whisper-cpp` deliberately ships no model, so a
// binary-only install turns "whisper-cli: ENOENT" into "failed to load model". On this
// machine BOTH were missing, which produced 26 logged failures and zero transcripts
// while the device only ever said FAILED.
function voiceMissing() {
  if (!existsSync(WHISPER_BIN)) return `whisper not installed (${WHISPER_BIN})`;
  if (!existsSync(WHISPER_MODEL)) return `whisper model missing (${WHISPER_MODEL})`;
  return null;
}

const WHISPER_MODEL =
  process.env.WHISPER_MODEL || path.join(os.homedir(), ".cache/whisper.cpp/ggml-large-v3-turbo-q5_0.bin");

// Transcribe a saved capture, and - if the dictation was aimed at a session -
// hand the text to that session as a new prompt.
//
// The channel is `claude -p --resume <session_id>`, which is the only supported
// way to add a turn to an existing conversation: hooks can observe and decide, but
// they cannot inject a prompt into a RUNNING interactive session. So this appends
// to the conversation headlessly, which is the right shape for this device anyway
// - the whole point is that you are not sitting at the Mac.
//
// Deliberately left at the DEFAULT permission mode. A dictated instruction still
// has to clear the normal permission prompts, which the device itself can answer
// (see the remote-answering note) - so a misheard command cannot quietly run a
// tool. Raising it to acceptEdits/bypassPermissions would remove that safeguard,
// and that is the user's call to make, not a default to inherit.
async function transcribeAndDispatch(captureFile, target, via = null) {
  const wav = path.join(AUDIO_DIR, "latest.wav");
  const clean = path.join(AUDIO_DIR, "latest-clean.wav");
  // Tell the device work has actually STARTED, so its recording bar can go from
  // PROCESSING (its own guess, based on having finished sending) to TRANSCRIBING
  // (confirmed). If this never arrives the device keeps saying PROCESSING, which is
  // exactly the right report for a capture that never reached the Mac. Deliberately
  // NOT one of the states that raises the result card - it is progress, not a result.
  setVoice("working", {});
  try {
    // process.execPath, not "node": this process is the node copy inside
    // DeckhandBLE.app and has no PATH to find a bare "node" with.
    const dec = await execFileAsync(process.execPath,
      [path.join(__dirname, "mic-wav.mjs"), captureFile, wav], { timeout: VOICE_CHILD_TIMEOUT_MS });
    const snr = captureSnrDb(dec.stdout);
    if (snr !== null && snr < MIN_CAPTURE_SNR_DB) {
      console.error(
        `Voice: REFUSED - the capture carries ${snr.toFixed(1)}dB of signal, under the ` +
          `${MIN_CAPTURE_SNR_DB}dB floor. Nothing was said loudly enough to transcribe, and ` +
          `Whisper invents words over silence rather than returning none.`
      );
      setVoice("msgerror", { reply: "too quiet - speak closer", session: target });
      return;
    }
  } catch (err) {
    // SAY SO ON THE GLASS, not only here. This return used to publish nothing at
    // all, and "nothing" is the one thing the device cannot distinguish from a
    // capture still in flight: its bar sat on PROCESSING until MIC_PROC_GIVEUP_MS
    // and then reported NO REPLY FROM MAC, which is a lie about WHERE it failed.
    // The answer path has always set askerror in this exact place.
    console.error(`Voice: decode failed (truncated capture?): ${err.message.split("\n")[0]}`);
    setVoice("msgerror", { reply: "capture incomplete", session: target });
    return;
  }
  let text = "";
  try {
    const args = ["-m", WHISPER_MODEL, "-f", clean, "-nt"];
    if (WHISPER_PROMPT) args.push("--prompt", WHISPER_PROMPT, "--carry-initial-prompt");
    const { stdout } = await execFileAsync(WHISPER_BIN, args, {
      maxBuffer: 4 * 1024 * 1024,
      timeout: VOICE_CHILD_TIMEOUT_MS,
    });
    text = stdout.replace(/\s+/g, " ").trim();
  } catch (err) {
    const miss = voiceMissing();
    console.error(`Voice: whisper failed: ${miss || err.message.split("\n")[0]}`);
    setVoice("msgerror", {
      reply: miss ? "whisper not installed" : "transcription failed",
      session: target,
    });
    return;
  }
  if (!text) {
    // Same reason as the decode failure above: silence here read on the device as a
    // capture that never arrived.
    console.log("Voice: nothing recognised - not dispatching.");
    setVoice("msgerror", { reply: "nothing recognised", session: target });
    return;
  }
  console.log(`Voice: transcript = "${text}"`);
  setVoice("heard", { text });
  if (!target || target === "-") {
    console.log("Voice: no target session (recorded from a tab, not a session) - kept as a memo.");
    setVoice("memo", { text });
    return;
  }
  // THE DEFAULT IS NOW A DRAFT, NOT A DELIVERY. A dictation used to reach the
  // session in ~120ms with nothing between the microphone and Claude - and the one
  // thing this device could not do was let you read it first. That cost something
  // real once: a mis-heard "make sure there is no sensitive data and SOME sensitive
  // information" went to work with half the instruction inverted. The transcript now
  // goes to the device as an editable draft in the compose surface's message mode,
  // where SPK re-records it, the keyboard fixes a word and SEND is a deliberate act.
  // `inbox` restores the old immediate post; `clipboard` and `dispatch` are unchanged.
  if (VOICE_DELIVERY === "draft") {
    // CAPPED IN BYTES, exactly as the answer path is, and for a reason the answer
    // path did not have to spell out: deviceText() above caps `voice.text` at 200
    // CHARACTERS, while the draft it is about to become holds KB_MAX_BYTES 150. Sent
    // uncapped, kbInsert would take what fits and drop the tail - a sentence
    // truncated on the glass with nothing saying so. Truncating HERE is visible in
    // the log and leaves the device holding exactly what it can show.
    const capped = capUtf8(toAscii(text), VOICE_ANSWER_TEXT_MAX_BYTES);
    if (capped !== text) {
      console.log(
        `Voice: transcript capped ${Buffer.byteLength(text, "utf8")} -> ${capped.length} bytes ` +
          `for the device's draft (KB_MAX_BYTES). The tail is in this log and not on the glass.`
      );
    }
    setVoice("msgheard", { text: capped, session: target });
    console.log(
      `Voice: transcript published to ${target} as a DRAFT - nothing sent. ` +
        `Read it on the device and tap SEND. (DECKHAND_VOICE_DELIVERY=inbox posts immediately instead.)`
    );
    return;
  }
  await deliverTextToSession(target, text, "Voice", via);
}

// Hand text to a session. This is the shared tail of a dictation aimed at a session
// and a typed message from the keyboard: the same act, so the delivery choice
// (DECKHAND_VOICE_DELIVERY) has to mean the same thing for both, and keeping one
// copy is what stops them drifting.
//
// `tag` changes only the LOG prefix. The setVoice states are deliberately identical
// - the device's result card and the menu bar's row key off those strings, and a
// typed message should surface exactly the way a dictation does.
//
// `via` IS THE LINK THE TEXT CAME UP, and it is threaded here for one reason:
// the inbox frame can name its sender, and the name it should carry is the
// BOARD'S ("Deckhand-0528"), not this Mac's and not the session's. Without it
// `origin.from` is the literal "unknown" and the wrapper Claude is handed reads
// "Another Claude session sent a message" - false, and misleading in the
// direction that matters, because it was the user, on their own hardware, six
// inches away.
//
// THE DICTATION PATH CARRIES A NAME TOO, and that is a decision rather than an
// oversight. A dictation is not "from" the board in the sense that its WORDS are
// the board's - they are the user's - but `from` names the SENDING DEVICE, and
// the device that sent it is exactly as much the board as it is for a tap. The
// alternative is that the one case where a human demonstrably spoke is the one
// case that arrives attributed to nothing.
async function deliverTextToSession(target, text, tag = "Voice", via = null) {
  // The device only knows the first 12 chars of the id; resolve the real one.
  // Through resolveSessionId, which REFUSES an ambiguous prefix - the find() this
  // replaced silently took the first match.
  let sessionId = null, cwd = null, record = null;
  try {
    const found = resolveSessionId(await fs.readdir(SESSIONS_DIR), target);
    if (!found.ok) {
      console.error(`${tag}: ${found.reason} session for ${target} - transcript not dispatched.`);
      setVoice("error", { text, reply: `no matching session (${found.reason})` });
      return;
    }
    sessionId = found.id;
    // The WHOLE record now, not just `cwd`: the inbox path below needs the
    // hook's `inbox` ({socket, token}) and the `transcript` it confirms against.
    record = JSON.parse(await fs.readFile(path.join(SESSIONS_DIR, `${sessionId}.json`), "utf8"));
    cwd = record.cwd || undefined;
  } catch {}
  if (sessionId && !msgDeliverable(record)) {
    console.error(`${tag}: session ${target} is an Antigravity conversation, which has no inbox to post into - not dispatched.`);
    setVoice("error", { text, reply: "Antigravity sessions cannot take a message" });
    return;
  }
  if (!sessionId) {
    console.error(`${tag}: could not read the session record for ${target} - not dispatched.`);
    setVoice("error", { text, reply: "no matching session" });
    return;
}
const where = cwd ? await projectName(cwd) : target;

// THE PREFERRED PATH: post straight into the LIVE conversation over the session's
// own messaging socket (host/session-inbox.mjs). This is what the clipboard hand-off
// was standing in for - the belief that a running interactive session could not be
// written to was true when it was written down and is not any more.
//
// Ahead of BOTH existing branches, and gated only on DECKHAND_VOICE_DELIVERY not
// being an explicit "clipboard": that remains a working escape hatch, and forcing
// it must still get you the old behaviour exactly.
//
// EVERY FAILURE FALLS THROUGH to whichever branch would have run before, and every
// one NAMES ITS CAUSE. There are four ways to end up here without a delivery - no
// inbox on the record (an older Claude Code, or a session that started before the
// hook change), a socket whose session has exited, a write that failed, and - the
// one that motivated all of this - a write that SUCCEEDED and delivered nothing,
// because a malformed frame is accepted and silently discarded. Falling back
// unannounced would make all four look like the clipboard being the design.
if (VOICE_DELIVERY !== "clipboard") {
  // WRAPPED, because the four failure modes above are all RETURN VALUES and a
  // throw is a fifth path with no fallback at all. The record is a JSON file
  // another process writes and can truncate mid-write, and an unhandled
  // rejection here would take the clipboard down with it - leaving the message
  // delivered NOWHERE, which is strictly worse than the behaviour this
  // replaced. A throw is treated as one more named `why` and falls through
  // exactly like the rest.
  // NEVER INVENT A NAME. deviceNameFor() already returns "" for the three cases
  // where the sender is honestly unknown - a pairing link, an unnamed USB link
  // with two boards cabled, a board that has neither burst HELLO nor answered
  // WHOAMI - and "" is passed straight through to inboxFrames(), which OMITS the
  // field. The receiver then defaults it to "unknown", which is the true
  // statement and also the byte-identical frame this sent before.
  const from = via ? deviceNameFor(via) : "";
  const pri = resolveInboxPriority(via);
  let r;
  try {
    r = await postToSessionInbox(record, text, { from, priority: pri.priority });
  } catch (err) {
    r = { ok: false, why: `the inbox threw (${(err?.message || String(err)).split("\n")[0]})` };
  }
  if (r.ok) {
    console.log(
      `${tag}: posted into the live session ${sessionId} (${where}) as ` +
        `${from || 'an unnamed device (from omitted, so it reads as "unknown")'} ` +
        `at priority ${pri.priority} [${pri.why}] - confirmed in the transcript in ${r.ms}ms.`
    );
    setVoice("sent", { text, session: target, reply: `Sent to ${where}.` });
    return;
  }
  console.error(
    `${tag}: session inbox unavailable (${r.why}) - ` +
      `falling back to ${VOICE_DELIVERY === "dispatch" ? "a headless claude -p" : "the clipboard"}.`
  );
}

if (VOICE_DELIVERY !== "dispatch") {
  const ok = await copyToClipboard(text);
  if (!ok) {
    console.error(`${tag}: could not reach pbcopy - text NOT delivered.`);
    setVoice("error", { text, reply: "clipboard unavailable" });
    return;
  }
  console.log(`${tag}: copied to the clipboard for ${where} (${sessionId}) - paste it there.`);
  await notify("Deckhand heard you", `Paste into ${where}`, text);
  setVoice("clip", { text, session: target, reply: `Copied. Paste it into ${where} on your Mac.` });
  return;
}

console.log(`${tag}: -> session ${sessionId}${cwd ? ` (cwd ${cwd})` : ""}`);
setVoice("sent", { text, session: target });
// Detached: a dictated task can run for minutes and must not block this poller.
const child = execFile(
  CLAUDE_BIN,
  ["-p", "--resume", sessionId, text],
  // stdin ignored on purpose: `claude -p` otherwise waits on it and warns
  // "no stdin data received in 3s" before proceeding.
  { cwd, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  (err, stdout, stderr) => {
    if (err) {
      console.error(`${tag}: claude failed: ${(stderr || err.message).split("\n")[0]}`);
      setVoice("error", { reply: (stderr || err.message).split("\n")[0] });
      return;
    }
    // Log the reply itself, not just its length: without it a dictation is a
    // black hole - you can see that something happened but never what.
    const reply = stdout.trim().replace(/\s+/g, " ");
    console.log(
      `${tag}: claude replied (${reply.length} chars): ` +
        (reply.length > 400 ? reply.slice(0, 400) + " ..." : reply)
    );
    setVoice("done", { reply });
  }
);
child.unref?.();
}

// Same decode-and-transcribe as a dictation, but the result is PUBLISHED TO THE
// DEVICE rather than delivered to a session. Nothing here writes an answer file: the
// transcript becomes an editable draft on the device, and whatever the human sends
// back arrives as ordinary device-authored text through handleTypedAnswer. (It used
// to be PARKED here for a confirm screen to sign a hash of, which is why the name
// still says "ForAnswer" rather than "ForDraft" - the pid it is keyed on is still an
// ask's.)
async function transcribeForAnswer(captureFile, pid) {
  const wav = path.join(AUDIO_DIR, "latest.wav");
  const clean = path.join(AUDIO_DIR, "latest-clean.wav");
  // Tell the device work has actually STARTED, so its recording bar can go from
  // PROCESSING (its own guess, based on having finished sending) to TRANSCRIBING
  // (confirmed). If this never arrives the device keeps saying PROCESSING, which is
  // exactly the right report for a capture that never reached the Mac. Deliberately
  // NOT one of the states that raises the result card - it is progress, not a result.
  setVoice("working", {});
  try {
    const dec = await execFileAsync(process.execPath,
      [path.join(__dirname, "mic-wav.mjs"), captureFile, wav], { timeout: VOICE_CHILD_TIMEOUT_MS });
    // THE SAME FLOOR THE DICTATION PATH USES, and it matters more here: this text is
    // on its way to becoming a DECISION. See MIN_CAPTURE_SNR_DB.
    const snr = captureSnrDb(dec.stdout);
    if (snr !== null && snr < MIN_CAPTURE_SNR_DB) {
      console.error(
        `Voice answer: REFUSED - ${snr.toFixed(1)}dB of signal, under the ${MIN_CAPTURE_SNR_DB}dB floor.`
      );
      setVoice("askerror", { reply: "too quiet - record again", pid });
      return;
    }
  } catch (err) {
    // mic-wav.mjs refuses a capture under 98% complete, because a truncated one
    // transcribes as confident nonsense - exactly what must not become an answer.
    console.error(`Voice answer: decode failed (truncated capture?): ${err.message.split("\n")[0]}`);
    setVoice("askerror", { reply: "capture incomplete", pid });
    return;
  }
  let text = "";
  try {
    const args = ["-m", WHISPER_MODEL, "-f", clean, "-nt"];
    if (WHISPER_PROMPT) args.push("--prompt", WHISPER_PROMPT, "--carry-initial-prompt");
    const { stdout } = await execFileAsync(WHISPER_BIN, args, {
      maxBuffer: 4 * 1024 * 1024, timeout: VOICE_CHILD_TIMEOUT_MS });
    text = stdout.replace(/\s+/g, " ").trim();
  } catch (err) {
    const missA = voiceMissing();
    console.error(`Voice answer: whisper failed: ${missA || err.message.split("\n")[0]}`);
    setVoice("askerror", { reply: "transcription failed", pid });
    return;
  }
  if (!text) {
    setVoice("askerror", { reply: "nothing recognised", pid });
    return;
  }
  // TRANSLITERATE HERE, AT THE PARK SITE, AND NOWHERE ELSE. Whisper is the
  // highest non-ASCII-density source in the system - em-dashes, curly quotes and
  // ellipses in almost every sentence - and this string ends up on the CONFIRM
  // SCREEN, whose entire purpose is proving a human read THESE EXACT WORDS before
  // signing them. Untransliterated it reached the wire intact and the device drew
  // holes exactly where the punctuation was: "Yes - let's go ahead..." rendered as
  // "Yes  lets go ahead". Both fonts are 0x20..0x7E, so an out-of-range byte draws
  // nothing and advances nothing.
  //
  // ~~It has to happen before voiceSha() below, or the text the device DISPLAYS
  // desyncs from the text that gets signed and the host accepts words nobody read.~~
  // THAT REASON IS GONE with the signed-hash confirm screen, and is struck rather
  // than deleted because it was true for a year and a reader re-deriving it would
  // reach the same place. THE LINE STAYS, for a reason that is if anything harder:
  // the transcript now becomes an editable DRAFT and comes back as device-authored
  // text through typedTextOk(), which admits printable ASCII ONLY
  // (/^[\x20-\x7E]+$/). So a curly quote that survives to the glass is no longer an
  // ugly answer - it is a REJECTED one, refused at the far end with the user
  // watching a SEND that silently did nothing. Transliteration moved from cosmetic
  // to load-bearing for acceptance.
  //
  // Cap AFTER, and cap in BYTES, because the device stores this in a fixed buffer
  // and KB_MAX_BYTES is the same 150 on both sides (settings-geom-check.mjs binds
  // the two). capUtf8 costs nothing on ASCII and is the last line of defence.
  text = capUtf8(toAscii(text), VOICE_ANSWER_TEXT_MAX_BYTES);
  // PUBLISHED, NOT PARKED. The host used to hold this text for five minutes and
  // republish it on every tick as ask.voiceText, because the device could only
  // display it and sign a hash of it. Now the device OWNS it: the transcript is an
  // insert into the compose surface's draft, which the user may then edit, so there
  // is nothing here worth keeping a copy of - whatever comes back arrives as
  // ordinary device-authored text over the TYPED frame and is verified on its own
  // merits. The cap and toAscii above stay: the device stores this in a fixed
  // buffer, and typedTextOk() will refuse anything that is not printable ASCII, so
  // a transcript that reached the glass with a curly quote in it would be a
  // REJECTED answer rather than an ugly one.
  console.log(`Voice answer: pid=${pid} transcript = "${text}"`);
  setVoice("askheard", { text, pid });
}

// { header, lines: [], started }, per link - see finishShot's note.
async function finishAudioCapture(link, complete) {
  if (!link.audioCap) return;
  const cap = link.audioCap;
  link.audioCap = null;
  const claimed = Number((cap.header.match(/samples=(\d+)/) ?? [, 0])[1]);
  const bytes = cap.lines.reduce((n, l) => n + l.length, 0);
  // BYTES PER SAMPLE, from the header, because this estimate feeds a completeness
  // guard and being wrong here is dangerous in the LENIENT direction. Every codec
  // before board 2 was one byte per sample (mu-law) or packed tighter (ADPCM), so
  // dividing base64 bytes by 1 was right by accident. pcm16 is TWO, and without
  // this a 10s capture reported "200%" - which means a capture truncated by half
  // would have read as a clean 100% and sailed through the 98% refusal that exists
  // precisely to stop Whisper inventing words over misaligned audio.
  const bits = Number((cap.header.match(/bits=(\d+)/) ?? [, 8])[1]);
  const bytesPerSample = bits >= 16 ? 2 : 1;
  const got = Math.floor((bytes * 3) / 4 / bytesPerSample);
  const file = path.join(AUDIO_DIR, `capture-${cap.started}.txt`);
  try {
    await fs.mkdir(AUDIO_DIR, { recursive: true });
    await fs.writeFile(
      file,
      [cap.header, ...cap.lines.map((l) => `AUDIO d ${l}`), "AUDIO end"].join("\n") + "\n"
    );
  } catch (err) {
    console.error(`Audio: could not save capture: ${err.message}`);
    return;
  }
  const pct = claimed ? Math.round((got / claimed) * 100) : 0;
  console.log(
    `Audio: saved ${file} (${cap.lines.length} lines, ~${got}/${claimed} samples = ${pct}%` +
      `${complete ? "" : ", NO 'AUDIO end' - truncated"}${pct < 98 ? ", INCOMPLETE" : ""})`
  );
  // One-shot captures get transcribed too. They carry no target, so they land as a
  // memo rather than being dispatched anywhere.
  if (pct >= 98) transcribeAndDispatch(file, "-", link.id).catch((e) => console.error("Voice:", e.message));
  pruneAudioCaptures().catch(() => {});
}

// ---------- streaming audio sink ----------
// Frames are ACKed so the device can throttle itself. Without that a host stall
// (a ccusage spawn, a slow log write) silently overflows the OS serial buffer -
// the failure that once produced a truncated capture Whisper "transcribed" as
// words nobody said. The device allows MIC_STREAM_WINDOW frames in flight.
// The last voice exchange, published to BOTH surfaces so a dictation is never
// invisible: into the device payload (it draws a result card) and into the
// heartbeat (the menu bar shows it). Before this, the only way to know what you
// had said - or whether Claude acted on it - was to tail the host log.
// Text is capped: the device's line buffer has to hold a whole payload, and asks
// already claim up to 1400 chars of it.
let lastVoice = null; // { seq, at, state, text, reply, session, pid }
let voiceSeq = 0;
const VOICE_TEXT_MAX = 200;
const VOICE_REPLY_MAX = 420;
// An answer transcript is capped by BYTES, not characters, and lower than a
// dictation's. ~~The device stores it in a fixed char[204] and the whole design
// rests on the signed hash covering exactly the text a human read.~~ Both of those
// went with the confirm screen: it lands in the compose surface's draft (kbText,
// KB_MAX_BYTES) and the device hashes what it holds. The cap survives for a harder
// reason - the draft comes BACK through typedTextOk(), which admits printable ASCII
// only and <= ANSWER_TEXT_MAX_BYTES, so a transcript that overflows or carries
// Whisper's multi-byte punctuation is a REJECTED answer, not a truncated one.
function setVoice(state, fields = {}) {
  lastVoice = {
    // Small monotonic counter for the DEVICE. Date.now() is ~1.79e12 and `long` on
    // ESP32 is 32-bit, so a ms timestamp overflows and every comparison against it
    // is meaningless. `at` stays for the Mac side, which has no such limit.
    seq: ++voiceSeq,
    at: Date.now(),
    state,
    text: deviceText(fields.text ?? lastVoice?.text ?? "", VOICE_TEXT_MAX),
    reply: deviceText(fields.reply ?? "", VOICE_REPLY_MAX),
    session: fields.session ?? lastVoice?.session ?? "",
    // WHICH ASK this exchange belongs to, and deliberately NOT sticky the way
    // `text` and `session` are. `voice` is one object per host while asks are per
    // session, so a transcript carries no session of its own: the device inserts it
    // into the draft only when this pid matches the ask its compose surface was
    // opened for. Inheriting a previous exchange's pid would do exactly the damage
    // the field exists to prevent - paste an answer meant for one pending prompt
    // into a draft being composed for another - so it resets to "" on every state
    // that does not name one.
    pid: fields.pid ?? "",
  };
}

// { header, rate, chunks: [], expectSeq, gaps, started }, per link - see finishShot.
// The ack goes back down THE LINK THE FRAME CAME UP, which is also what stops a
// second board being told to advance a stream it is not sending.
function onAudioFrame(seq, payload, link) {
  const st = link.audioStream;
  if (!st) return; // frame outside a stream: nothing to attach it to
  if (seq !== st.expectSeq) {
    st.gaps++;
    console.error(`Audio: frame gap on ${linkLabel(link.id)} - expected ${st.expectSeq}, got ${seq}`);
  }
  st.expectSeq = seq + 1;
  st.chunks.push(Buffer.from(payload));
  sendToLink(link, `AUDIO ack ${seq}\n`);
}

async function finishAudioStream(link, tail) {
  if (!link.audioStream) return;
  const st = link.audioStream;
  link.audioStream = null;
  const data = Buffer.concat(st.chunks);
  const file = path.join(AUDIO_DIR, `stream-${st.started}.txt`);
  try {
    await fs.mkdir(AUDIO_DIR, { recursive: true });
    // Written as the same base64 text envelope mic-wav.mjs already understands,
    // so the decoder needs no new file format - only the ima4 codec.
    const lines = [];
    for (let i = 0; i < data.length; i += 144)
      lines.push("AUDIO d " + data.subarray(i, i + 144).toString("base64"));
    // Normalise to the SAME "AUDIO begin ..." envelope one-shot captures use, so
    // mic-wav.mjs needs no new file format.
    const f = (k, d) => (st.header.match(new RegExp(k + "=(-?\\d+)")) ?? [, d])[1];
    // THE CODEC MUST COME FROM THE DEVICE, not be assumed. This used to hardcode
    // `bits=4 codec=ima4` because ADPCM was the only thing that had ever streamed,
    // and a board 2 pcm16 stream would therefore have been written to disk CLAIMING
    // TO BE ADPCM - so mic-wav.mjs would have run the IMA decoder over linear PCM
    // and produced exactly the loud garbage that makes Whisper invent sentences.
    // The device already announces `codec=` in its stream header; this reads it.
    const codec = (st.header.match(/codec=(\w+)/) ?? [, "ima4"])[1];
    // bits, and how many samples a byte carries, per codec. ima4 is 2 samples a
    // byte (4-bit), ulaw 1, pcm16 half. An unknown codec falls back to the ima4
    // numbers, which is what every pre-board-2 stream was and keeps those files
    // byte-identical to what this wrote before.
    const SHAPE = { ima4: [4, 2], ulaw: [8, 1], pcm16: [16, 0.5], pcm: [16, 0.5] };
    const [bits, samplesPerByte] = SHAPE[codec] ?? SHAPE.ima4;
    const header =
      `AUDIO begin rate=${f("rate", 16000)} bits=${bits} codec=${codec} ` +
      `scale=${f("scale", 8)} ` +
      `samples=${st.samples ?? Math.floor(data.length * samplesPerByte)} ` +
      `dc=${f("dc", 0)} bytes=${data.length}`;
    await fs.writeFile(file, [header, ...lines, "AUDIO end"].join("\n") + "\n");
  } catch (err) {
    console.error(`Audio: could not save stream: ${err.message}`);
    return;
  }
  console.log(
    `Audio: saved ${file} (${data.length} bytes, ${st.chunks.length} frames, ` +
      `${(st.samples
            ? st.samples / 16000
            : (data.length * (({ ima4: 2, ulaw: 1, pcm16: 0.5, pcm: 0.5 })[
                 (st.header.match(/codec=(\w+)/) ?? [, "ima4"])[1]] ?? 2)) / 16000
          ).toFixed(1)}s at 16kHz ` +
      `${(st.header.match(/codec=(\w+)/) ?? [, "ima4"])[1]}, gaps=${st.gaps})  ${tail}`
  );
  // Fire and forget: transcription plus a dictated task can take a while, and the
  // serial reader must keep draining throughout.
  // An answer capture never dispatches: its text goes to the device, becomes a
  // draft, and only becomes a decision if a human sends it back.
  if (st.answerPid) {
    transcribeForAnswer(file, st.answerPid).catch((e) => console.error("Voice answer:", e.message));
  } else {
    transcribeAndDispatch(file, st.target, link.id).catch((e) => console.error("Voice:", e.message));
  }
  pruneAudioCaptures().catch(() => {});
}

// handleVoiceAnswer IS GONE, and the reason it is gone is the design rather than
// tidiness. It verified `nonce:pid:TEXT:<sha16>` against a transcript THIS host was
// holding, which proved the device displayed exactly the words the host had. A draft
// the user can edit cannot make that claim by construction, so keeping the frame
// would have left a second, weaker way to author an answer - and two wire forms for
// one act is how the askVoiceCancelSha dead end happened. A spoken answer now comes
// back as ordinary device-authored text through handleTypedAnswer below, which
// carries the identical ask.kind === "question" re-check for the identical reason.

// The typed sibling of handleVoiceAnswer. Same shape, one real difference: there is
// no parked transcript to look up, because the text arrives in the frame. Every
// other guard is deliberately identical - especially the ask.kind re-check, which
// is what stops a chosen pid reaching emitDecision's {behavior:"allow"} plan branch.
// PROMPT <id12> <base64text> <hmac> - a typed message aimed at a READY session.
//
// Distinct from ANSWER in every way that matters: nothing is waiting on it, there is
// no pid, and it is signed against a per-SESSION nonce with the PROMPT label.
async function handleTypedPrompt(line, via) {
  // The device transmits on USB and BLE simultaneously, so a single SEND arrives
  // twice. Without this the first copy is accepted and the second is REJECTED for
  // "missing pairing/nonce state" - correct behaviour (the nonce is single-use) that
  // reads in the log as an authentication failure on every message sent. Same guard
  // the answer path already uses, and the window matches it.
  if (isDuplicateFrom(lastPromptBySender, via, line)) return;
  const parts = line.trim().split(/\s+/);
  if (parts.length !== 4) {
    console.error("Prompt: malformed frame - ignoring.");
    return;
  }
  const [, id12, b64, mac] = parts;

  let record = null;
  try {
    const found = resolveSessionId(await fs.readdir(SESSIONS_DIR), id12);
    if (!found.ok) {
      console.error(`Prompt: ${found.reason} session for ${id12} - refusing.`);
      return;
    }
    record = JSON.parse(await fs.readFile(path.join(SESSIONS_DIR, `${found.id}.json`), "utf8"));
    record.id = found.id;
  } catch (err) {
    console.error(`Prompt: could not read the session record - refusing (${err.message}).`);
    return;
  }

  // RE-CHECK THE STATUS HERE. The device gates its own button on status too, but a
  // gate that exists only on the device is not a gate - the same reason the answer
  // handlers re-read the record before writing an answer file. A missing or
  // out-of-set status must REJECT, never fall through.
  //
  // MSG_OK_STATUS, not a literal "waiting", and it is the SAME set the nonce above
  // is published for. Two copies of that rule would let the device hold a credential
  // this refuses, which presents as a SEND that authenticates and then vanishes.
  if (!MSG_OK_STATUS.has(record.status)) {
    console.error(
      `Prompt: session ${id12} is "${record.status}", not one of ${[...MSG_OK_STATUS].join("/")} - refusing.`
    );
    return;
  }
  // The same rule the nonce is withheld by (msgDeliverable), re-checked here because a
  // gate that exists only where the credential is issued is not a gate.
  if (!msgDeliverable(record)) {
    console.error(`Prompt: session ${id12} is an Antigravity conversation, which has no inbox to post into - refusing.`);
    return;
  }

  const from = deviceNameFor(via);
  const dev = from ? deviceEntry(from) : null;
  const nonce = promptNonces.get(record.id)?.nonce;
  const v = verifyPrompt({ secret: dev?.secret, nonce, id12, b64, mac });
  if (!v.ok) {
    console.error(
      `Prompt REJECTED for session ${id12} ` +
        `${senderDescription(via, from)} - ${v.why}.`
    );
    return;
  }
  consumeSessionNonce(record.id); // single-use: no replay
  console.log(`Prompt: accepted ${v.text.length} chars for ${id12} from ${from}.`);
  await deliverTextToSession(id12, v.text, "Prompt", via);
}

async function handleTypedAnswer(parts, via) {
  const [, id12, pid, , b64, mac] = parts;
  const entry = askNonces.get(pid);
  const from = deviceNameFor(via);
  const dev = from ? deviceEntry(from) : null;

  const v = verifyTypedAnswer({ secret: dev?.secret, nonce: entry?.nonce, pid, b64, mac });
  if (!v.ok) {
    // Loud on purpose: "text is empty, over the cap, or not printable ASCII" and
    // "bad hmac" are a foreign peer, not an ordinary rejection.
    console.error(
      `Typed answer REJECTED (${v.why}) for prompt ${pid} ` +
        `${senderDescription(via, from)} - ignoring.`
    );
    return;
  }
  const text = v.text;
  askNonces.delete(pid); // single-use, as with an option or voice answer

  try {
    const files = await fs.readdir(SESSIONS_DIR);
    const file = files.find((f) => f.endsWith(".json") && f.startsWith(id12));
    if (!file) {
      console.error(`Typed answer: no session matching ${id12}`);
      return;
    }
    const sessionId = path.basename(file, ".json");
    let rec = null;
    try {
      rec = JSON.parse(await fs.readFile(path.join(SESSIONS_DIR, file), "utf8"));
    } catch (err) {
      console.error(`Typed answer: could not read session record for ${sessionId}: ${err.message}`);
      return;
    }
    // Defence in depth, identical to handleVoiceAnswer: ask.kind is re-checked here
    // so the device is not the only thing standing between a stray pid and an
    // auto-approval of a plan (emitDecision's answer.idx === 0 branch is `allow`).
    if (rec?.ask?.kind !== "question" || rec?.ask?.pid !== pid) {
      console.error(`Typed answer REJECTED (not a pending question) for prompt ${pid} - ignoring.`);
      return;
    }
    await fs.mkdir(ANSWERS_DIR, { recursive: true });
    await fs.writeFile(
      path.join(ANSWERS_DIR, `${sessionId}.json`),
      JSON.stringify({ pid, idx: 0, label: text, typed: true, written_at: Date.now() })
    );
    console.log(`Typed answer accepted for ${sessionId} (pid ${pid}): "${text}"`);
    setVoice("asksent", { text, reply: "sent to Claude" });
  } catch (err) {
    console.error(`Typed answer: could not write answer file: ${err.message}`);
  }
}

// `pairGen` is set ONLY by a pairing link's own reader, which stamps every
// line with the exchange whose connection it belongs to. Every other caller
// leaves it 0, and 0 matches no exchange - see pairReplyIsOurs().
async function handleDeviceLine(line, via, pairGen = 0) {
  // Before ANY logging: a line addressed to the other Mac is not ours to log,
  // authenticate, or act on.
  if (!lineTargetsUs(line, hostId)) return;
  // Strip the address ONCE, here, before any parser below ever sees the
  // line - see stripAddress's own comment. Every parser past this point
  // (ANSWER, HISTORY, PROMPT's strict `parts.length !== 4`) predates
  // addressing and is a positional destructure with no idea a trailing
  // token could exist; PROMPT is the one that actually broke on it.
  line = stripAddress(line);

  // BATT mv=3854 pct=42 state=3 left=312 pcth=81 span=27
  //
  // `left` is MINUTES, and -1 means "not measurable yet" - a different statement
  // from 0, which must not be shown as one: for the first ~20 minutes off USB the
  // device's trend is still inside its own ADC noise. pcth/span are the estimate's
  // provenance and stay in the log rather than the heartbeat.
  if (line.startsWith("PROMPT ")) {
    await handleTypedPrompt(line, via);
    return;
  }
  if (line.startsWith("BATT ")) {
    const f = {};
    for (const kv of line.slice(5).trim().split(/\s+/)) {
      const [k, v] = kv.split("=");
      if (k) f[k] = Number.parseInt(v, 10);
    }
    if (Number.isFinite(f.mv) && Number.isFinite(f.pct)) {
      // KEYED BY DEVICE. A single `lastBatt` meant two boards overwrote each
      // other every few seconds, so the menu bar showed whichever spoke last -
      // one board reading 96% and the other 41% would have alternated under one
      // label, which is worse than showing nothing. `device` travels WITH the
      // reading so nothing downstream can lose track of whose it is.
      battByDevice.set(senderKey(via), {
        device: deviceNameFor(via) || null,
        mv: f.mv,
        pct: f.pct,
        state: Number.isFinite(f.state) ? f.state : null,
        leftMin: Number.isFinite(f.left) && f.left >= 0 ? f.left : null,
        at: Date.now(),
      });
      boundBatteryStore(); // ports renumber; the prune on close cannot see a key it never names again
      // ...and the same reading, DURABLY, keyed the same way. battByDevice is a
      // Map that dies with the process and is pruned when a link closes - which
      // is exactly the moment a power-off begins, so it is the one store that
      // cannot answer "when did we last hear from it".
      if (Date.now() - powerStateWroteAt >= POWER_STATE_MIN_WRITE_MS) {
        powerStateWroteAt = Date.now();
        const st = readJsonSync(POWER_STATE) || {};
        st[senderKey(via)] = { device: deviceNameFor(via) || null, mv: f.mv, at: Date.now() };
        try { writeFileSync(POWER_STATE, JSON.stringify(st)); } catch {}
      }
    }
  }
  // THE POWER-OFF RECEIPT, FINISHED. The device reports the two voltages it
  // bracketed the power-off with; this supplies the elapsed time it cannot know
  // and prints one line that is a measurement rather than two thirds of one.
  //
  // The elapsed figure is an UPPER bound: it runs from the last reading we heard,
  // which may precede the actual power-off (the device could have been out of
  // range first). A too-long elapsed makes the rate look BETTER, so this errs
  // against the saving rather than for it - and the line says so by naming the
  // window it used.
  if (line.startsWith("PWROFF record:")) {
    const off   = /off at (\d+)mV/.exec(line);
    const awake = /awake at (-?\d+)mV/.exec(line);
    const mode  = /mode=0x([0-9A-Fa-f]+)/.exec(line);
    const seen  = (readJsonSync(POWER_STATE) || {})[senderKey(via)];
    if (off && awake && seen && Number.isFinite(seen.at)) {
      const h = (Date.now() - seen.at) / 3600000;
      const dropMv = Number(off[1]) - Number(awake[1]);
      if (h > 0.05) {
        console.log(
          `POWEROFF MEASURED: ${off[1]} -> ${awake[1]} mV, ${dropMv} mV over ` +
          `${h.toFixed(2)} h = ${(dropMv / h).toFixed(2)} mV/h` +
          (mode ? ` (mode 0x${mode[1].toUpperCase()})` : "") +
          ` - elapsed from last contact, so it is an UPPER bound on the off time`);
      }
    } else if (off && awake) {
      console.log(
        "POWEROFF MEASURED: cannot - no durable last-contact for this device, so " +
        "elapsed is unknown. The voltages above still stand.");
    }
  }
  // MSGPRI <now|next|later> - the device's own choice of how the messages IT sends
  // should land in the target session's queue. The FIRST device setting that
  // reaches this host: theme, brightness and sound all stay on the panel.
  //
  // THE REFUSAL IS AS IMPORTANT AS THE REPORT, and BLEMTU is why. That arm used to
  // `return` on any line starting "BLEMTU ", which silently ate board 1's own
  // refusal - correctly emitted by the firmware and invisible here, so from the Mac
  // it was indistinguishable from silence. So an unparseable MSGPRI is LOGGED
  // rather than dropped, and it names the value.
  // MSGPRI <now|next|later> - the device's own choice of how the messages IT sends
  // should land in the target session's queue. The FIRST device setting that
  // reaches this host: theme, brightness and sound all stay on the panel.
  //
  // THE GUARD IS THE ACCEPTANCE TEST, not a prefix match with the test nested
  // inside it, and that is the BLEMTU lesson caught before it could be re-learned.
  // BLEMTU's arm used to `return` on ANY line starting "BLEMTU ", which silently
  // ate board 1's own "BLEMTU refused on E32R28T: ..." - correctly emitted by the
  // firmware and invisible here, so from the Mac it was indistinguishable from
  // silence. Every verb can produce "<VERB> refused on <board>: <cause>", and
  // "MSGPRI refused on ..." starts with "MSGPRI " too. Written this way the arm
  // claims exactly the three lines it understands; the refusal, and anything else
  // the device says under this verb, falls through to the general [device/...] log
  // at the foot of this function and reaches the Mac in the device's own words.
  // commands-check.mjs asserts this for every verb the dispatch has, and it is
  // what failed on the first draft of this arm.
  const msgPri = line.startsWith("MSGPRI ") ? line.slice(7).trim() : "";
  if (INBOX_PRIORITIES.includes(msgPri)) {
    const key = senderKey(via);
    const dev = deviceNameFor(via) || null;
    // LOGGED ONLY ON A CHANGE, the same rule the HELLO arm follows and for the
    // same reason: the device re-announces its priority on every WHOAMI (which is
    // every host attach), and a cabled board receives every trigger-file command
    // TWICE - so the unchanged case is the common one, and a line for each would
    // bury the one that matters.
    const before = msgPriByDevice.get(key)?.priority;
    msgPriByDevice.set(key, { device: dev, priority: msgPri, at: Date.now() });
    boundMsgPriorityStore();
    if (before !== msgPri) {
      // THE PRECEDENCE, SAID AT THE MOMENT IT BITES. currentMacEmoji()'s
      // "(but DECKHAND_MAC_EMOJI overrides it)" is the pattern: the person has
      // just tapped something and is entitled to learn HERE that it will not take
      // effect, rather than on some later delivery they are not watching.
      const overridden = INBOX_PRIORITY_ENV && INBOX_PRIORITY_ENV !== msgPri;
      console.log(
        `Inbox: ${dev || key} asks for "${msgPri}"` +
          (overridden
            ? ` (but DECKHAND_INBOX_PRIORITY=${INBOX_PRIORITY_ENV} overrides it, so its messages still land at "${INBOX_PRIORITY_ENV}").`
            : `, so its messages land at "${msgPri}".`)
      );
    }
    return;
  }
  // History request from the detail screen. Handled here rather than in the tick so the
  // transcript is only read when someone is actually looking at it.
  if (line.startsWith("BLEMTU ")) {
    const m = line.match(/mtu=(\d+)/);
    // ONLY A REPORT IS SWALLOWED. This arm used to `return` on any line starting
    // "BLEMTU ", which silently ate board 1's "BLEMTU refused on E32R28T: ..." -
    // the refusal was correctly emitted by the device and never appeared in this
    // log, so from here it was indistinguishable from the silence the whole
    // refusal table exists to remove. Measured: board 1 answered BLEMTU and the
    // log showed only the "Sending command" line.
    //
    // AND THE REPORT ITSELF IS LOGGED NOW TOO, which is the same defect on board
    // 2: the command table sells BLEMTU as "the negotiated ATT MTU per link", but
    // its answer was consumed here and only mentioned when the CHUNK SIZE changed
    // - so asking twice printed nothing the second time and the instrument
    // silently answered into the tuner rather than to the person who asked.
    // Bounded rather than chatty: the device emits an unsolicited report only on a
    // CHANGE (tickBleMtu's scrollMtuSent guard), so this is at most one line per
    // link per connect.
    console.log(`[device/${linkLabel(via)}] ${line}`);
    if (!m) return;
    // A REPORT READ OFF THE CABLE SAYS NOTHING ABOUT THIS MAC'S RADIO. The device
    // answers every command on EVERY live transport, so a cabled board's BLEMTU
    // arrives here over USB as well - and the number in it describes some BLE
    // link's negotiated MTU, not the one this host writes through. Retuning from
    // it sized our writes off a link we are not on.
    if (viaKind(via) !== "ble") return;   // solicited on connect; see startBle()
    // ...AND EVEN OVER BLE, THE REPORT MAY BE ABOUT SOMEONE ELSE'S LINK. The
    // firmware reports per link (`BLEMTU link=<i> mtu=<m>`, scrollback.ino's
    // tickBleMtu) and broadcasts each one to every host, so with two Macs paired
    // to one board this Mac sees the OTHER Mac's MTU too - and nothing in the wire
    // format says which index is ours. Clamped to 20 against a 180-byte link costs
    // throughput (2.7 KB/s against 8.4, measured in scrollback.ino); raised to 180
    // against a 23-byte link is DROPPED SILENTLY by CoreBluetooth, which is a fetch
    // that stalls with nothing to read. So the reports are kept per link index and
    // the SMALLEST is used: the safe direction, chosen deliberately rather than by
    // whichever report happened to arrive last.
    const idx = (line.match(/link=(\d+)/) || [, "0"])[1];
    bleMtuByLink.set(idx, +m[1]);
    const smallest = Math.min(...bleMtuByLink.values());
    // MTU less the 3-byte ATT header, clamped to what has been measured
    // working. Never below the floor: a device reporting 23 means STAY at 20.
    const want = Math.max(BLE_CHUNK_MIN, Math.min(BLE_CHUNK_MAX, smallest - 3));
    if (want !== bleChunkSize) {
      console.log(
        `BLE: smallest reported MTU ${smallest} of ${bleMtuByLink.size} link(s) - ` +
          `writing ${want}-byte packets (was ${bleChunkSize})`
      );
      bleChunkSize = want;
    }
    return;
  }
  // `FOCUS <id>` - the device tapped a row that shipped LEAN and wants the rest of
  // it. Answered with ONE `sdetail` line carrying a full record for that session,
  // built by readSessions()'s own builder rather than a second copy.
  //
  // A ONE-SHOT REPLY, NOT A PIN. The obvious alternative - remember this id and put
  // it in the full set on the next tick - was rejected for two reasons. It would
  // have to age out (state with a lifetime nobody can see), and promoting a session
  // into the top six either reorders the list under the user's finger or requires
  // the full set to stop being a prefix. A one-shot line changes nothing about the
  // tick: the wire order stays the sort order, the row does not move, and the device
  // fills the slot it already has.
  if (line.startsWith("FOCUS ")) {
    const id = line.slice(6).trim();
    const replyLink = replyLinkFor(via);
    // `FOCUS -` IS THE CLOSE. The card is gone, so the pin must go with it - a
    // session left pinned is built full for nobody, and worse, it holds the last of
    // the full prefix hostage so a genuinely urgent row ships lean instead.
    // NOT deduped and it does not need to be: clearing twice clears once.
    if (id === "-") {
      if (focusPinnedId) console.log(`FOCUS: released ${focusPinnedId}`);
      focusPinnedId = "";
      return;
    }
    // DEDUPED BY SENDER, because the device sends on every live transport at once
    // and a cabled one therefore asks TWICE. Two `sdetail` lines for the same id are
    // harmless on arrival (the fill is idempotent), but they are ~1.5KB each on a
    // link measured at ~666 B/s - so the second one costs the next tick's payload
    // its timing for nothing. Same window and same map as the scrollback requests.
    const now = Date.now();
    for (const [k, t] of scrollReqSeen) if (now - t > SCROLL_REQ_DEDUP_MS) scrollReqSeen.delete(k);
    const reqKey = `${scrollSenderKey(via)}|focus|${id}`;
    if (scrollReqSeen.has(reqKey)) return scrollReqDropped(via, reqKey);
    scrollReqSeen.set(reqKey, now);
    const record = focusRecords.get(id);
    console.log(`[device/${linkLabel(via)}] ${line}`);
    // PINNED BEFORE THE REPLY IS BUILT, so the very next tick already carries this
    // session full - even if the reply below is what actually fills the card first.
    // Set even when the record is unknown: it costs nothing (an id that is not in
    // `top` never matches) and it means a session that reappears next tick is
    // already pinned rather than needing a second tap.
    focusPinnedId = id;
    if (!record) {
      // NAMED, not silent. From the device a host that does not know this id and a
      // host that never answers look identical, and the card would sit on "..."
      // for ever with nothing saying why.
      await sendToLink(replyLink, JSON.stringify({ sdetail: { id, gone: true } }) + "\n");
      console.log(`FOCUS: ${id} is not in this tick's list - told the device so`);
      return;
    }
    const item = await buildSessionItem(record);
    // Through fitPayload for the same reason the tick is: feedChar CLEARS ITS WHOLE
    // BUFFER past 16,000 bytes, mid-line, and a single ask detail can be 1,400
    // characters. A reply that overran the guard would not merely be dropped - it
    // would take the REMAINDER of itself into the next line and wedge the parser.
    const fitted = fitPayload({ sdetail: item });
    if (fitted.dropped.length)
      console.log(`FOCUS: ${id} shed ${fitted.dropped.join("; ")}`);
    await sendToLink(replyLink, fitted.line);
    console.log(`FOCUS: sent ${fitted.bytes} bytes for ${id} via ${linkLabel(replyLink?.id ?? "none")}`);
    return;
  }
  if (line.startsWith("SCROLLACK ")) {
    const seq = Number.parseInt(line.slice(10).trim(), 10);
    // Mapped back through replyLinkFor, the SAME function that chose where the
    // chunk went: a cabled device acks on BLE too, and that ack must resolve the
    // waiter for the USB fetch it belongs to rather than miss and time out.
    //
    // BOTH CANDIDATES, because that mapping is NOT STABLE FOR THE LIFE OF A FETCH.
    // replyLinkFor("ble") only finds the cabled link once bleDeviceName matches a
    // USB link's name, and WHOAMI is what made that newly reachable: before this
    // branch a USB link could acquire its name only during the 15s boot burst, so
    // the mapping was settled before any fetch began. Now a name can land
    // mid-fetch, and the key silently moves from "ble:gen:seq" to
    // "usb:<path>:gen:seq" - the waiter keyed at SEND time is then never found and
    // the fetch stalls at chunk 0 for the full timeout. Each candidate carries its
    // OWN scrollGen, so a superseded fetch still cannot be resolved by a stale ack.
    const arrived = linkFor(via);
    const mapped = replyLinkFor(via);
    for (const l of [mapped, arrived]) {
      if (!l) continue;
      const w = scrollAckWaiters.get(ackKey(l.id, l.scrollGen, seq));
      // Deliberately unlogged, and a missing waiter is EXPECTED rather than a
      // fault: the device acks on every live transport, so a cabled device sends
      // each ACK twice and the second finds the waiter already resolved.
      if (w) { w(); break; }
    }
    return;
  }
  if (line.startsWith("HISTORY ")) {
    // WHERE THE REPLY GOES, decided once for every arm below. Before this the
    // reply went to "the USB port" - with two boards cabled that answered board
    // 1's request down board 2's cable, and board 1 would have sat on an empty
    // reader while board 2 redrew from a transcript nobody asked it for.
    const replyLink = replyLinkFor(via);
    // The 4th token is the device's reader budget, `<cols>x<lines>` - absent from
    // board 1 and from any pre-budget firmware, which is exactly why histBudget()
    // falls back rather than validating. It matters only to the page layout, so
    // the item: path (one whole entry, no pagination) ignores it.
    const [id, filter = "chat", want = "last", budgetTok] = line.slice(8).trim().split(/\s+/);
    console.log(`[device/${linkLabel(via)}] ${line}`);
    if (want.startsWith("since:")) {
      // DEDUPED like the tail fetch, and here it matters MORE: the device sends
      // on every live transport, so a cabled device asks twice, and two replies
      // to the same `since:` would append the SAME entries twice - the reader
      // would see every new message doubled. The tail path already had this; adding
      // a second request form without it was the gap.
      const now = Date.now();
      for (const [k, t] of scrollReqSeen) if (now - t > SCROLL_REQ_DEDUP_MS) scrollReqSeen.delete(k);
      // THE SENDER IS PART OF THE KEY, but only when the sender is KNOWN - see
      // scrollSenderKey().
      const reqKey = `${scrollSenderKey(via)}|${id}|${filter}|${want}`;
      if (scrollReqSeen.has(reqKey)) return scrollReqDropped(via, reqKey);
      scrollReqSeen.set(reqKey, now);
      await sendScrollbackSince(id, filter, Number.parseInt(want.slice(6), 10) || 0, replyLink);
    } else if (want.startsWith("tail:")) {
      // THE DEVICE SENDS ON EVERY LIVE TRANSPORT AT ONCE, so a cabled device
      // delivers this request TWICE and we would run two fetches whose chunks
      // interleave through the device's single scrollNextSeq - measured, and it
      // abandoned every fetch. The first one wins; a second is not an error.
      // Same rule the pairing path states for PAIRPUB, and the same reason the
      // ANSWER path dedups. Keyed on the whole request so a genuinely different
      // one (a filter toggle) is never swallowed.
      const now = Date.now();
      for (const [k, t] of scrollReqSeen) if (now - t > SCROLL_REQ_DEDUP_MS) scrollReqSeen.delete(k);
      const reqKey = `${scrollSenderKey(via)}|${id}|${filter}|${want}`;   // per sender - see the since: arm
      if (scrollReqSeen.has(reqKey)) return scrollReqDropped(via, reqKey);
      scrollReqSeen.set(reqKey, now);
      await sendScrollback(id, filter, Number.parseInt(want.slice(5), 10) || 65536, replyLink);
    } else if (want.startsWith("item:"))
      await sendHistoryItem(id, filter, Number.parseInt(want.slice(5), 10) || 0, replyLink);
    else await sendHistory(id, filter, want, histBudget(budgetTok), replyLink);
    return;
  }
  // `PROJECTS` - level 1 of the device's PROJECTS tab, requested when it
  // opens (firmware/deckhand_display/projects.ino's requestProjects(), also
  // reachable standalone via the PROJFETCH trigger-file command for
  // capturing the tab with no finger on the glass). Answered with ONE
  // `projs` line built by host/project-replies.mjs's own buildProjectsReply
  // - never re-derived here, the same rule FOCUS's `sdetail` reply and
  // HISTORY's replies both follow.
  if (line === "PROJECTS") {
    const replyLink = replyLinkFor(via);
    // DEDUPED LIKE HISTORY/FOCUS: the device sends on every live transport,
    // so a cabled board asks twice within milliseconds. This request takes
    // no argument, so the whole verb is the dedupe key - two PROJECTS
    // within the window are the same request, never two different ones.
    const now = Date.now();
    for (const [k, t] of scrollReqSeen) if (now - t > SCROLL_REQ_DEDUP_MS) scrollReqSeen.delete(k);
    const reqKey = `${scrollSenderKey(via)}|projects`;
    if (scrollReqSeen.has(reqKey)) return scrollReqDropped(via, reqKey);
    scrollReqSeen.set(reqKey, now);
    console.log(`[device/${linkLabel(via)}] ${line}`);
    const reply = await buildProjectsReply();
    // Through fitPayload for the same reason every other on-demand reply is
    // - see FOCUS's own comment - though the design's own projection
    // (~1.1KB for 16 projects, one wire chunk) means this should never
    // actually have to shed anything.
    const fitted = fitPayload(reply);
    if (fitted.dropped.length) console.log(`PROJECTS: shed ${fitted.dropped.join("; ")}`);
    await sendToLink(replyLink, fitted.line);
    console.log(
      `PROJECTS: sent ${fitted.bytes} bytes (${reply.projs.items.length} project(s)) via ${linkLabel(replyLink?.id ?? "none")}`
    );
    return;
  }
  // `PROJSESS <key>` - level 2 of the device's PROJECTS tab: one project's
  // own sessions, requested when that level opens
  // (firmware/deckhand_display/projects.ino's requestProjSessions(), called
  // from a level-1 row tap or the PROJOPEN trigger-file command). Answered
  // with ONE `projsess` line built by host/project-replies.mjs's own
  // buildProjSessReply - never re-derived here, PROJECTS' own rule just
  // above.
  //
  // NOT IN THE ORIGINAL TASK BRIEF'S FILE LIST - task-5-report.md's own
  // "Deviation 3" precedent for this exact situation: buildProjSessReply()
  // is exported and imported into this file (the `makeProjectReplies(...)`
  // call above) but nothing ever CALLED it, so a device PROJOPEN would go
  // out over the wire and get no answer, stranding level 2 on "Loading
  // sessions..." forever - a real, observable, on-glass defect, not a
  // theoretical gap. Added rather than left for a later task, the same
  // judgment call Task 5 made for PROJECTS itself.
  //
  // `key` IS THE OPAQUE PROJECT DIRECTORY NAME, taken verbatim from
  // everything after the first space - never split, decoded or otherwise
  // interpreted (project-replies.mjs's own header: a hyphen in a project's
  // real name is indistinguishable from the path separator that produced
  // this same key, so it can only ever be handled as one opaque unit).
  if (line.startsWith("PROJSESS ")) {
    const key = line.slice("PROJSESS ".length).trim();
    const replyLink = replyLinkFor(via);
    // DEDUPED LIKE PROJECTS/HISTORY/FOCUS - the device sends on every live
    // transport, so a cabled board asks twice within milliseconds. Keyed on
    // the KEY too (not just the verb), since two DIFFERENT projects opened
    // in quick succession are two different requests, never the same one.
    const now = Date.now();
    for (const [k, t] of scrollReqSeen) if (now - t > SCROLL_REQ_DEDUP_MS) scrollReqSeen.delete(k);
    const reqKey = `${scrollSenderKey(via)}|projsess|${key}`;
    if (scrollReqSeen.has(reqKey)) return scrollReqDropped(via, reqKey);
    scrollReqSeen.set(reqKey, now);
    console.log(`[device/${linkLabel(via)}] ${line}`);
    // transcriptById's OWN KEY SET is exactly "every session id currently
    // in the live ranked list" - it is populated ONLY from that list (the
    // tick builder and the lean-row loop, both above) and never from
    // anywhere else, so it is already the `liveIds` buildProjSessReply()
    // wants, with no separate computation needed.
    const liveIds = [...transcriptById.keys()];
    const reply = await buildProjSessReply(key, liveIds);
    const fitted = fitPayload(reply);
    if (fitted.dropped.length) console.log(`PROJSESS: shed ${fitted.dropped.join("; ")}`);
    await sendToLink(replyLink, fitted.line);
    // A REFUSAL IS LOGGED AS A REFUSAL, not as a successful reply carrying zero
    // sessions - from this log the two were indistinguishable, which is the same
    // hole the reply itself had (see buildProjSessReply's own note on `e`). The
    // key is quoted with its LENGTH, because the way this happens in practice is
    // a device asking with a TRUNCATED key: the character count is what makes
    // that visible at a glance rather than something to notice by eye.
    if (reply.projsess.e) {
      console.log(
        `PROJSESS REFUSED for "${key}" (${key.length} chars): ${reply.projsess.e}. ` +
        `No such directory under ~/.claude/projects on this Mac - either another paired Mac ` +
        `holds this project, or the key arrived truncated. Told the device so by name; it ` +
        `shows its own refused state rather than "No sessions found".`
      );
      return;
    }
    console.log(
      `PROJSESS: sent ${fitted.bytes} bytes (${reply.projsess.items.length}/${reply.projsess.total} ` +
      `session(s) for "${key}") via ${linkLabel(replyLink?.id ?? "none")}`
    );
    return;
  }
  // `RESUME <id> <text>` - a HEADLESS continuation of ANY session, live or
  // ended, sent by deckhand_display.ino's own RESUME <text> device command
  // (the id is scrollLoadedId - whichever transcript the scrollback surface
  // currently has open). THIS IS NOT AN INTERACTIVE SESSION: `claude -p
  // --resume` runs ONE headless turn and exits - the session hook
  // republishes the record afterwards, which is how it reappears in the live
  // list. There is no terminal on the Mac for this to open, and the device's
  // own RESUME handler refuses before ever sending this line when the
  // transcript it has open is LIVE (the design's own warning: a headless run
  // appending to a session someone is actively driving becomes a second,
  // concurrent author of it) - this handler does not re-derive that guard,
  // the same division of labour PROJSESS's key-staleness check draws between
  // device and host.
  //
  // `id` IS THE OPAQUE 12-CHAR SESSION ID, taken verbatim - never split,
  // decoded or otherwise interpreted, PROJSESS's own `key` precedent for why
  // an id (or here, a directory name derived FROM one) is handled as one
  // opaque unit.
  //
  // SIGNED, AND IT SHIPPED UNSIGNED. The frame is now `RESUME <id12> <b64>
  // <hmac>` - handleTypedPrompt's own four-token shape, verified through
  // verifyResume() with the sending device's per-device secret and this
  // host's rolling `rnonce`. It was `RESUME <id> <plaintext>`, accepted from
  // anything that could put a line on the wire, while the two OTHER ways of
  // injecting text into a session (PROMPT and a typed ANSWER) have gone
  // through an HMAC and a single-use nonce since they existed. Resuming is
  // the same class of act - it makes Claude run a turn - so it is held to the
  // same discipline rather than a second, weaker one invented for it. The
  // RESUME label in the signed string is what keeps a signature minted for a
  // message from being replayed as a headless turn.
  if (line.startsWith("RESUME ")) {
    const parts = line.trim().split(/\s+/);
    // The ID is logged, the BODY is not: the base64 is the prompt itself and it
    // is echoed in full below once it has actually authenticated ("accepted N
    // signed chars"), rather than twice - once unverified and once not.
    console.log(`[device/${linkLabel(via)}] RESUME ${parts[1] || "?"} <b64> <hmac> (${line.length} bytes)`);
    if (parts.length !== 4) {
      // NAMED, and it names the SHAPE: a device still sending the old
      // plaintext form lands here, and "malformed" alone would read as a wire
      // fault rather than as firmware that predates the signature.
      console.log(
        `RESUME refused: malformed frame - expected "RESUME <id12> <base64> <hmac>" ` +
        `(4 tokens), got ${parts.length}. An unsigned "RESUME <id> <text>" from older ` +
        `firmware is refused here rather than run.`
      );
      return;
    }
    // NO "empty id" BRANCH: the line was trimmed and split on whitespace runs,
    // so a 4-token frame cannot have an empty second token. A guard that can
    // never fire is a defect in this repo, not belt and braces - the id's real
    // check is the signature, which is computed OVER it.
    const [, id, b64, mac] = parts;
    // DEDUPED LIKE PROJECTS/PROJSESS/HISTORY, and it matters MORE here: unlike
    // a read, this is NOT idempotent - it is a real headless turn - and the
    // trigger-file path delivers every command over BOTH transports, so a
    // cabled device sends this twice within milliseconds. A missed dedupe
    // here does not stall a fetch, it sends the SAME prompt into the SAME
    // conversation twice.
    const now = Date.now();
    for (const [k, t] of scrollReqSeen) if (now - t > SCROLL_REQ_DEDUP_MS) scrollReqSeen.delete(k);
    const reqKey = `${scrollSenderKey(via)}|resume|${id}|${mac}`;
    if (scrollReqSeen.has(reqKey)) return scrollReqDropped(via, reqKey);
    scrollReqSeen.set(reqKey, now);

    // VERIFIED AFTER THE DEDUPE, DELIBERATELY. The device sends one line per
    // paired Mac and each of those still goes out over every live transport,
    // so a cabled board delivers this Mac's own copy twice within
    // milliseconds. Verifying first would accept the first copy, ROTATE the
    // nonce, and then log the second as a hard authentication failure - the
    // "trains you to ignore the one log line that means something" problem the
    // duplicate-PROMPT dedup already exists for.
    const from = deviceNameFor(via);
    const dev = from ? deviceEntry(from) : null;
    const v = verifyResume({ secret: dev?.secret, nonce: resumeNonce(), id12: id, b64, mac });
    if (!v.ok) {
      console.error(
        `RESUME REJECTED for session ${id} ${senderDescription(via, from)} - ${v.why}. ` +
        `Nothing was run.`
      );
      return;
    }
    const text = v.text;
    // SINGLE USE, exactly as consumeSessionNonce() is for a typed message: this
    // frame authenticated once and the identical bytes can never run again. The
    // next tick (~5s) hands the device the new one.
    rotateResumeNonce();
    console.log(`RESUME: accepted ${text.length} signed chars for ${id} from ${from}.`);

    // BROADCAST FROM THE DEVICE, SO RESOLVED THE SAME WAY HERE - the device
    // does not know which paired Mac's filesystem holds this session
    // (scrollOpenById()'s own note: the project inventory is not owned by
    // whichever Mac is "active"), so every paired Mac's host process sees
    // this line and only the one that actually HAS the transcript acts on
    // it; the rest refuse below, by name, and do nothing.
    const transcript = await transcriptPathFor(id);
    if (!transcript) {
      console.log(`RESUME ${id}: not found on this Mac - refusing (another paired Mac may hold it)`);
      return;
    }
    // THE SESSION'S OWN cwd, so the resumed turn runs FROM the right project -
    // buildProjectsReply()'s own cwdForProject() reads this same way (SCAN_LINES
    // lines, cwdFromLines()), just against the ONE transcript file this request
    // already resolved rather than the newest in its directory. Left undefined
    // (execFile's own default: this process's cwd) rather than refused when it
    // cannot be found - a resume that runs from the wrong cwd is still better
    // than one refused outright over a field this device does not need to see
    // succeed.
    let cwd;
    try {
      const dir = path.basename(path.dirname(transcript));
      const file = path.basename(transcript);
      cwd = cwdFromLines(await headLines(dir, file, SCAN_LINES)) || undefined;
    } catch {
      cwd = undefined;
    }

    console.log(`RESUME ${id}: claude -p --resume ${id} (headless turn, cwd ${cwd || "unresolved"})`);
    // Detached, the transcribeAndDispatch() dispatch arm's own shape: a
    // resumed turn can run for minutes and must not block this poller.
    // stdin ignored: `claude -p` otherwise waits on it and warns "no stdin
    // data received in 3s" before proceeding.
    const child = execFile(
      CLAUDE_BIN,
      ["-p", "--resume", id, text],
      { cwd, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
      (err, stdout, stderr) => {
        if (err) {
          console.error(`RESUME ${id}: claude failed: ${(stderr || err.message).split("\n")[0]}`);
          return;
        }
        // Log the reply itself, not just its length - transcribeAndDispatch()'s
        // own note: without it a resume is a black hole, and the session hook's
        // own republish is the only OTHER place this reply becomes visible.
        const reply = stdout.trim().replace(/\s+/g, " ");
        console.log(
          `RESUME ${id}: claude replied (${reply.length} chars): ` +
            (reply.length > 400 ? reply.slice(0, 400) + " ..." : reply)
        );
      }
    );
    child.unref?.();
    return;
  }
  // Audio first, and deliberately unlogged - see the note above.
  //
  // EVERY BUFFER HERE HANGS OFF THE LINK, not off a module global. One
  // SCREENSHOT sent to two boards produces two captures whose rows arrive
  // interleaved on two ports; a single `shotCapture` would have appended both
  // into one buffer and written one PNG that is neither board - and the row-count
  // guard in finishShot() would not have caught it, because the row counts add up.
  const link = usbLinkFor(via);
  if (link) {
    // Screenshot: same shape as an audio capture - a header, base64 rows, an end
    // marker - and deliberately unlogged for the same reason (a quarter of a
    // megabyte of base64 must not go near the log, and console.log also writes to
    // a stdout nobody is draining under `open`).
    if (line.startsWith("SHOT begin ")) {
      link.shot = { header: line, rows: [], started: Date.now() };
      console.log(`[device/${linkLabel(via)}] ${line}`);
      return;
    }
    if (line.startsWith("SHOT d ")) {
      if (link.shot) link.shot.rows.push(line.slice(7));
      return; // never logged
    }
    if (line === "SHOT end") {
      await finishShot(link);
      return;
    }
    if (line.startsWith("AUDIO begin ")) {
      if (link.audioCap) await finishAudioCapture(link, false);
      link.audioCap = { header: line, lines: [], started: Date.now() };
      console.log(`[device/${linkLabel(via)}] ${line}`);
      return;
    }
    if (line.startsWith("AUDIO d ")) {
      if (link.audioCap) link.audioCap.lines.push(line.slice(8));
      return; // never logged
    }
    if (line === "AUDIO end") {
      await finishAudioCapture(link, true);
      return;
    }
    if (line.startsWith("AUDIO stream ")) {
      const tm = line.match(/target=(\S+)/);
      const am = line.match(/answer=(\S+)/);
      const answerPid = am && am[1] !== "-" ? am[1] : "";
      // Nothing to supersede any more: there is no parked transcript to invalidate,
      // because a second recording simply produces a second insert into a draft the
      // user can already edit or CLR. The delete that used to be here existed so a
      // failed RE-RECORD could not leave the PREVIOUS text still confirmable.
      link.audioStream = {
        header: line,
        target: tm ? tm[1] : "-",
        answerPid,
        chunks: [], expectSeq: 0, gaps: 0, started: Date.now(),
      };
      console.log(`[device/${linkLabel(via)}] ${line}`);
      return;
    }
    if (line.startsWith("AUDIO streamend")) {
      const m = line.match(/samples=(\d+)/);
      if (link.audioStream && m) link.audioStream.samples = parseInt(m[1], 10);
      console.log(`[device/${linkLabel(via)}] ${line}`);
      await finishAudioStream(link, line.replace("AUDIO streamend ", ""));
      return;
    }
  }
  console.log(`[device/${linkLabel(via)}] ${line}`);

  // ---- wireless pairing, on whichever transport it arrives ----
  // These are handled here rather than on the pairing link alone because the
  // device answers on EVERY live transport: a cabled device sends PAIRPUB over
  // USB as well, and the state machine takes the first and ignores the rest.
  // `via`/`pairGen` are passed on rather than dropped: they are the ONLY
  // evidence of which exchange a reply belongs to, because nothing in the wire
  // format says so.
  if (line.startsWith("PAIRPUB ")) {
    await handlePairPub(line.slice(8).trim(), via, pairGen);
    return;
  }
  if (line === "PAIRDONE" || line.startsWith("PAIRDONE ")) {
    await handlePairDone(line.slice(8).trim(), via, pairGen);
    return;
  }
  if (line === "PAIRFAIL" || line.startsWith("PAIRFAIL ")) {
    await handlePairFail(line.slice(8).trim(), via, pairGen);
    return;
  }

  // Device announces its unique BLE name over USB (trusted): pin BLE to it,
  // and push it the shared secret so it can authenticate answers. HELLO is
  // only honored over USB - a BLE peer must not be able to steer us.
  if (line.startsWith("HELLO ") && viaKind(via) === "usb") {
    // "HELLO <name> [v2]" - v2 firmware understands the per-Mac PROVISION form.
    // Older firmware sends just the name and stores ONE secret, so we send it
    // the bare key instead; that still works, because the key we send is this
    // pair's own key and the device signs with exactly what it was given.
    const [name, proto = ""] = line.slice(6).trim().split(/\s+/);
    if (name && !isValidDeviceName(name)) {
      console.error(`Auth: ignoring HELLO with malformed name ${JSON.stringify(name)} (line corruption?).`);
      return;
    }
    if (name) {
      // ON THIS LINK, not on a host-wide "the USB device": with two boards
      // cabled, the second HELLO used to overwrite the first and both links then
      // claimed the same identity - which is the same wrong-subject failure the
      // deviceNameFor() comment describes, arrived at from the other end.
      const helloLink = usbLinkFor(via);
      if (helloLink && helloLink.name !== name) {
        console.log(`USB: ${helloLink.id} is ${name}.`);
        helloLink.name = name;
      }
      const entry = await rememberDevice(name); // mints a key for a new device
      // Nothing chosen yet (first run, or the selection was forgotten): adopt
      // the device that's physically plugged in. An existing choice is left
      // alone, so plugging a second unit in to charge doesn't steal the link.
      if (!selectedDevice) {
        selectedDevice = name;
        await savePairing();
        console.log(`Auth: selected ${name}.`);
      }
      // hostId tells a device paired with several Macs which key to sign with.
      // Written back to THE LINK THE HELLO CAME IN ON - a key is per device, so
      // sending it to "the USB port" would hand board 2 board 1's secret.
      await sendToLink(
        helloLink,
        proto === "v2"
          ? `PROVISION ${hostId} ${entry.secret} ${hostLabel}\n` // USB only
          : `PROVISION ${entry.secret}\n` // pre-multi-pairing firmware
      );
      // AND ASK FOR ITS SEND PRIORITY IF WE HAVE NONE, which closes a hole
      // MEASURED rather than reasoned about. The device announces MSGPRI at boot
      // and on WHOAMI, and WHOAMI is the answer to "HELLO is a boot-only burst".
      // But the host only ASKS WHOAMI while a link is still ANONYMOUS - so a host
      // that attaches DURING the 15-second burst gets named by HELLO, never asks
      // WHOAMI, and misses the single setup()-time MSGPRI it arrived too late for.
      // That is exactly what happened on board 2's first flashed boot: board 1
      // reported on two restarts and board 2 reported on none, and the next bare
      // `MSGPRI` answered instantly.
      //
      // Guarded on NOT ALREADY HAVING ONE, because this arm runs for every HELLO
      // in the burst - eight of them - and an unguarded ask would be eight asks
      // and eight replies to learn one word. A reply still in flight can produce a
      // second ask; that is bounded at a couple and is the cheap side of the
      // trade. It also self-heals a report lost to a garbled line, which the boot
      // announce alone cannot.
      if (!msgPriByDevice.has(senderKey(via))) await sendToLink(helloLink, "MSGPRI\n");
    }
    return;
  }

  if (!line.startsWith("ANSWER ")) return;
  // In mirror mode nothing is waiting for an answer file and the Mac owns the
  // decision, so drop taps rather than leaving a file that could decide a LATER
  // prompt. (Current firmware won't send these - it renders the options
  // read-only - but an older build on the same key still would.)
  if (!remoteAnswer) {
    console.log("Remote answer ignored - mirror mode (answer on the Mac, or enable it in the menu bar).");
    return;
  }
  // The device sends on USB and BLE simultaneously - process one copy PER DEVICE.
  if (isDuplicateFrom(lastAnswerBySender, via, line)) return;
  const parts = line.trim().split(/\s+/);
  // AN OLD DEVICE'S VOICE FRAME, REFUSED BY NAME. The TEXT form went with
  // handleVoiceAnswer. Falling through to the option parser is SAFE - parts[3] is
  // "TEXT", parseInt gives NaN and the Number.isInteger guard below returns without
  // writing anything, so it can never be mis-read as option 0 and turned into an
  // {behavior:"allow"} - but falling through SILENTLY is not acceptable in this
  // file: from the Mac, "that board is running old firmware" and "the link is down"
  // would look identical. Two boards on one key with only one reflashed is the case.
  if (parts[3] === "TEXT") {
    console.error(
      `Answer REJECTED (legacy TEXT frame) for prompt ${parts[2]} ` +
        `${senderDescription(via, deviceNameFor(via))} - that device is running firmware ` +
        `from before the voice confirm screen was replaced by an editable draft. Reflash it.`
    );
    return;
  }
  // Typed form: ANSWER <id12> <pid> TYPED <base64text> <hmac>. Checked before the
  // option form so the two parsers never see each other's shape.
  if (parts[3] === "TYPED") {
    await handleTypedAnswer(parts, via);
    return;
  }
  if (parts.length < 4) return;
  const [, id12, pid, idxStr, mac] = parts;
  const idx = parseInt(idxStr, 10);
  if (!Number.isInteger(idx) || idx < 0) return;

  // Authenticate: the answer must carry a valid HMAC over the nonce we issued
  // for THIS prompt. Rejects forged answers from an impersonating peripheral
  // and replays (the nonce is consumed on success).
  const entry = askNonces.get(pid);
  const from = deviceNameFor(via); // which paired device this arrived from
  const want = entry && from ? expectedHmac(from, entry.nonce, pid, idx) : "";
  const good =
    !!want &&
    typeof mac === "string" &&
    mac.length === want.length &&
    crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want));
  if (!good) {
    console.error(
      `Remote answer REJECTED (bad/missing auth) for prompt ${pid} ` +
        `${senderDescription(via, from)} - ignoring.`
    );
    return;
  }
  askNonces.delete(pid); // single-use: no replay

  try {
    const files = await fs.readdir(SESSIONS_DIR);
    const file = files.find((f) => f.endsWith(".json") && f.startsWith(id12));
    if (!file) {
      console.error(`Remote answer: no session matching ${id12}`);
      return;
    }
    const sessionId = path.basename(file, ".json");
    let label = "";
    try {
      const rec = JSON.parse(await fs.readFile(path.join(SESSIONS_DIR, file), "utf8"));
      label = rec.ask?.options?.[idx] ?? "";
    } catch {
      // label is best-effort garnish for the question-answer path
    }
    await fs.mkdir(ANSWERS_DIR, { recursive: true });
    await fs.writeFile(
      path.join(ANSWERS_DIR, `${sessionId}.json`),
      JSON.stringify({ pid, idx, label, written_at: Date.now() })
    );
    console.log(`Remote answer: ${id12} prompt ${pid} -> [${idx}] ${label} (auth ok)`);
  } catch (err) {
    console.error("Remote answer failed:", err.message);
  }
}

// ---------- USB transport: ONE LINK PER BOARD ----------
// This used to be one `usbPort` opened from the FIRST matching port that
// SerialPort.list() returned. With one board on the desk that was invisible; with
// two it silently drove whichever the OS enumerated first (the ESP32-S3's
// usbmodem) and left the other board announcing HELLO every two seconds to a host
// that never answered - measured, and it is what this section was rewritten for.
// USB and BLE were already independent links rather than fallbacks; this makes
// "the USB link" plural in the same sense.
//
// A LINK IS THE UNIT OF IDENTITY, and its id comes from the PORT PATH
// ("usb:usbserial-10"), not from the device name. The name is learned later and
// only sometimes - HELLO bursts for ~15s after a boot, so a host that attaches
// mid-run may never see one - while a dedupe key, a reply route and a screenshot
// buffer all need an identity from the very first byte. The device NAME, once
// known, is what the log shows and what an answer's HMAC is checked against; see
// deviceNameFor().
const usbLinks = [];              // [{ id, kind:"usb", path, port, name, shot, audioCap, audioStream, scrollGen }]
const usbOpening = new Set();     // paths with an open() in flight, so a re-scan cannot double-open one

// BLE is still exactly one peer - making it multi-peer is deliberately NOT part
// of this change - but it is given the same shape so every send goes through one
// function rather than two spellings of "write a line to a device".
const BLE_LINK = { id: "ble", kind: "ble", scrollGen: 0, get name() { return bleDeviceName; } };

// "usb:usbserial-10" from "/dev/tty.usbserial-10". Stable for as long as the
// cable is in the same port, which is what a dedupe key needs.
const usbIdFor = (portPath) => `usb:${portPath.replace(/^\/dev\/(tty|cu)\./, "")}`;

// A `via` is either "ble", "pair", or one of the USB link ids above. Everything
// that used to test `via === "usb"` tests this instead, because "usb" is now a
// KIND rather than a name and a test against the literal would be false for every
// real link - silently, since it would just skip the arm.
const viaKind = (via) => (via === "ble" || via === "pair" ? via : "usb");
const usbLinkFor = (via) => usbLinks.find((l) => l.id === via) ?? null;
function linkFor(via) {
  if (via === "ble") return bleCharacteristic ? BLE_LINK : null;
  if (via === "pair") return null;   // a pairing link has no payload/reply traffic
  return usbLinkFor(via);
}

// The one place a line is written to a device. `false` means it did not go out,
// which callers log rather than swallow.
async function sendToLink(link, text, gapMs = 0) {
  if (!link) return false;
  if (link.kind === "usb") {
    if (!link.port || link.port.destroyed || !link.port.writable) return false;
    link.port.write(text);
    return true;
  }
  if (link.kind === "ble") {
    if (!bleCharacteristic) return false;
    await sendOverBle(text, gapMs);
    return true;
  }
  return false;
}

// Every live link, in send order. THE FAN-OUT RULE IS ONE COPY PER LINK, and it
// is the same rule as before rather than a new one: a cabled board 2 has always
// received the tick and every device command twice (USB and BLE), which is why
// KBTEST/KBPROBE/KBBUBBLE/POWERPROBE dedupe on the device. Adding board 1 adds
// ONE link, so board 1 gets one copy and board 2 still gets two - no device ever
// receives more than it did before. Suppressing the BLE copy for a board that is
// also cabled was considered and rejected: it would make delivery depend on the
// host having learned the USB link's name, which it sometimes never does.
const liveLinks = () => [...usbLinks, ...(bleCharacteristic ? [BLE_LINK] : [])];

async function broadcastToDevices(text, gapMs = 0) {
  let sent = 0;
  for (const link of liveLinks()) if (await sendToLink(link, text, gapMs)) sent++;
  return sent;
}

// Where a REPLY to a device request goes. Normally the link it arrived on, and
// that is the whole point: with two boards cabled, "reply on the USB port"
// answered board 1's history request down board 2's cable. The ONE exception
// preserves an existing optimisation rather than adding a new rule - a request
// that came over BLE from a device that is ALSO cabled is answered over that
// device's own USB link, because BLE writes go out in 20-byte packets with a
// response awaited on each and the tick loop blocks behind them. Same device,
// faster pipe; never a different device.
function replyLinkFor(via) {
  if (via === "ble" && bleDeviceName) {
    const cabled = usbLinks.find((l) => l.name === bleDeviceName);
    if (cabled) return cabled;
  }
  return linkFor(via);
}

// How a link is NAMED in the log. The id is stable and the name is not, so the id
// is what keys everything and this is display only: "[device/usb:Deckhand-0528]"
// is readable at a glance where "[device/usb]" twice over is not - and with two
// boards attached, an unattributable device line is the whole failure mode.
function linkLabel(via) {
  if (via === "ble" || via === "pair") return via;
  const l = usbLinkFor(via);
  return l?.name ? `usb:${l.name}` : via;
}

// Which ports are ours. SERIAL_PORT still pins the host to exactly one, and it is
// honoured as a RESTRICTION rather than an addition, so it remains the escape
// hatch when one board must be left alone.
// THE TWO BOARDS ARE DISTINGUISHABLE BEFORE ANY NAME IS KNOWN, and armHelloPulse()
// below depends on that, so the ids are named once here rather than spelled twice.
// The difference that matters to the pulse: board 1's CH340 is a SEPARATE USB device
// sitting in front of the ESP32, so it stays enumerated across a reset of the SoC;
// board 2's port IS the SoC, so resetting it drops the USB device.
const USB_VID_CH340 = "1a86";      // board 1, /dev/cu.usbserial-*
const USB_VID_ESPRESSIF = "303a";  // board 2, native USB CDC, /dev/cu.usbmodem*
async function listUsbCandidates() {
  const ports = await SerialPort.list();
  const vidOf = (p) => (p.vendorId ?? "").toLowerCase();
  const mine = ports.filter(
    (p) =>
      vidOf(p) === USB_VID_CH340 ||     // CH340 (board 1)
      vidOf(p) === USB_VID_ESPRESSIF || // Espressif native USB (board 2)
      /usbserial|wchusbserial|SLAB_USBtoUART|usbmodem/i.test(p.path)
  );
  if (process.env.SERIAL_PORT) {
    const want = process.env.SERIAL_PORT;
    const hit = mine.find((p) => p.path === want);
    return hit ? [hit] : [{ path: want }];
  }
  return mine;
}

let lastUsbScanSig = "";
async function scanUsbPorts() {
  if (SOFTWARE_ONLY) return;   // display-mode.mjs: no port is ever listed or opened
  let candidates = [];
  try {
    candidates = await listUsbCandidates();
  } catch (err) {
    console.error("USB: could not list ports:", err.message);
  }
  // Logged on the EDGE, not every 3 seconds: which ports exist and which of them
  // this host chose is the first question anyone asks when a board is dark, and
  // before this change nothing in the log answered it at all.
  const sig = candidates.map((p) => p.path).sort().join(",");
  if (sig !== lastUsbScanSig) {
    lastUsbScanSig = sig;
    console.log(
      `USB: ${candidates.length} candidate port(s): ${sig || "(none)"}` +
        `${process.env.SERIAL_PORT ? ` [SERIAL_PORT=${process.env.SERIAL_PORT} restricts this list]` : ""}` +
        ` - every one of them is opened as its own link.`
    );
  }
  for (const p of candidates) {
    if (usbLinks.some((l) => l.path === p.path) || usbOpening.has(p.path)) continue;
    // Deliberately not awaited: one slow port must not block the rest. The .catch()
    // is NOT decoration - openUsbLink can reject before its own try/finally is
    // entered (a synchronous throw out of `new SerialPort`), and an unhandled
    // rejection there used to leave the path in usbOpening for the life of the
    // process, which every later scan then skipped in silence. The refusal names
    // its cause and says the path was released, because from the Mac a board that
    // is dark and a board that is missing look identical.
    openUsbLink(p.path, (p.vendorId ?? "").toLowerCase()).catch((err) => {
      usbOpening.delete(p.path);
      console.error(
        `USB: opening ${p.path} threw (${err?.message || err}) - the path is released and the next scan will retry it.`
      );
    });
  }
}

// An open that emits NEITHER "open" NOR "error" is a real state (a port whose
// device has gone but whose node hangs around), and it used to pin the path in
// usbOpening forever: that board stayed dark until the host restarted, with
// nothing in the log but a stuck "connecting to". Bounded here, and env-overridable
// so the timeout path can actually be exercised.
const USB_OPEN_TIMEOUT_MS = Number(process.env.DECKHAND_USB_OPEN_TIMEOUT_MS || 10000);

async function openUsbLink(portPath, vid = "") {
  usbOpening.add(portPath);
  console.log(`USB: connecting to ${portPath} @ ${BAUD_RATE}...`);
  let port = null;
  try {
    port = new SerialPort({ path: portPath, baudRate: BAUD_RATE });
    let timer = null;
    try {
      await Promise.race([
        new Promise((resolve, reject) => {
          port.once("open", resolve);
          port.once("error", reject);
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no "open" and no "error" in ${USB_OPEN_TIMEOUT_MS / 1000}s`)),
            USB_OPEN_TIMEOUT_MS
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.error(
      `USB: connect to ${portPath} failed: ${err.message} - the path is released and the next scan will retry it.`
    );
    usbOpening.delete(portPath);
    try {
      port?.destroy?.();
    } catch {
      // already gone; the point was only to not leak a half-open handle
    }
    return;
  }
  const link = {
    id: usbIdFor(portPath),
    kind: "usb",
    path: portPath,
    vid,               // WHICH BOARD, known before any HELLO - see armHelloPulse()
    port,
    name: "",          // learned from HELLO, on THIS link
    shot: null,        // per-link, so two boards can be captured at once
    audioCap: null,
    audioStream: null,
    scrollGen: 0,
  };
  usbLinks.push(link);
  usbOpening.delete(portPath);
  console.log(`USB: connected on ${link.id} (${usbLinks.length} USB link(s) now live).`);
  armHelloPulse(link);

  // Accumulates BYTES, not a string. Streaming audio arrives as raw binary frames
  // ("AUDIO bin <seq> <n>" then exactly n bytes), and `chunk.toString("utf8")`
  // would mangle every byte outside ASCII - lossily and silently. So the reader is
  // a small state machine over a Buffer: line mode until a frame header says how
  // many raw bytes follow, then byte-count mode for exactly that many.
  // ALL OF IT IS PER LINK, closure-local as it always was - two boards streaming
  // at once must not share a frame counter.
  let rxBuf = Buffer.alloc(0);
  let wantBytes = 0; // >0 = mid-frame, collecting binary
  let wantSeq = 0;
  port.on("data", (chunk) => {
    rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
    for (;;) {
      if (wantBytes > 0) {
        if (rxBuf.length < wantBytes) return; // wait for the rest of the frame
        const payload = rxBuf.subarray(0, wantBytes);
        rxBuf = rxBuf.subarray(wantBytes);
        wantBytes = 0;
        onAudioFrame(wantSeq, payload, link);
        continue;
      }
      const idx = rxBuf.indexOf(0x0a); // '\n'
      if (idx === -1) return;
      const line = rxBuf.subarray(0, idx).toString("latin1").trim();
      rxBuf = rxBuf.subarray(idx + 1);
      const m = line.match(/^AUDIO bin (\d+) (\d+)$/);
      if (m) {
        wantSeq = parseInt(m[1], 10);
        wantBytes = parseInt(m[2], 10);
        continue;
      }
      if (line) handleDeviceLine(line, link.id);
    }
  });
  port.on("close", () => {
    // The key the BATT arm filed this link's reading under, taken BEFORE the splice
    // because deviceNameFor() answers out of usbLinks and would give a different
    // answer once this link is gone.
    const battKey = senderKey(link.id);
    const i = usbLinks.indexOf(link);
    if (i >= 0) usbLinks.splice(i, 1);
    forgetBatteryFor(battKey);
    forgetMsgPriorityFor(battKey);   // the same key, the same rule - see its own note
    console.log(
      `USB: ${link.name || link.id} disconnected (${usbLinks.length} USB link(s) left) - the scan will reopen it.`
    );
  });
  port.on("error", (err) => console.error(`USB: ${link.id} error:`, err.message));
}

// AN UNNAMED LINK CANNOT ANSWER, so the name is MADE to arrive rather than hoped
// for. HELLO is boot-only (a 15s burst) and the firmware's own comment explains
// why that was always enough: "Opening the USB port resets the ESP32, so this
// boot-time line reliably reaches a host that connects at any time." That is true
// of board 1's CH340 only when the modem lines are actually driven, and node
// opens the port without driving them - MEASURED here, with board 1 cabled and
// chatting (BATT every minute) while never once saying who it was. An unnamed
// link is not cosmetic: deviceNameFor() refuses to guess when two boards are
// attached, so every ANSWER from that board would be refused as coming from an
// unknown device.
//
// So after a grace period a link that still has no name gets ONE reset pulse -
// RTS asserted drives EN low, released it boots, and DTR is held false the whole
// time because asserting it drives GPIO0 low and that is the BOOTLOADER, not a
// reboot. DECKHAND_NO_USB_RESET=1 turns it off for anyone who would rather have an
// anonymous link than a reboot.
//
// IT IS FOR BOARD 1 ONLY, and that is correctness rather than tidiness.
// `{dtr:false, rts:true}` is ALSO esptool's USB-Serial-JTAG reset sequence, which
// board 2's controller implements in hardware under USBMode=hwcdc - so the pulse
// resets board 2 as well, and there its serial port IS the SoC: the reset DROPS the
// USB device, the port closes, the close handler splices the link out of usbLinks
// and any `link.pulsed` flag dies with the link object. "Once per link" therefore
// bounds nothing on board 2, and a reopen that lands after the fresh 15s HELLO burst
// has ended can pulse it again - the "power-cycled forever" outcome this comment
// used to say could not happen. The user's cost is concrete: a watchdog restart or a
// relaunch against a board that has been up for hours would reboot it six seconds
// later, discarding an open answer window, a fetched scrollback or an in-flight
// capture. Board 1's CH340 is a SEPARATE USB device that stays enumerated across an
// ESP32 reset, which is both why its port survives the pulse and why the pulse is
// needed there at all: node does not drive that chip's modem lines, so merely
// opening the port does not reset the board. So the gate is the VENDOR ID, which
// SerialPort.list() gives us before any HELLO.
//
// And ONCE PER PHYSICAL PATH rather than once per link object: usbPulsedPaths
// OUTLIVES the splice, so a close/reopen cycle cannot turn "once" into a loop even
// on a board whose port does go away.
const HELLO_GRACE_MS = Number(process.env.DECKHAND_HELLO_GRACE_MS || 6000); // env override exists to EXERCISE this path
// How long the board gets to answer WHOAMI before we fall back to the pulse. It
// is a wire round trip and a printf, so it is short - but not so short that a
// board busy repainting a tab misses its own window.
const WHOAMI_WAIT_MS = Number(process.env.DECKHAND_WHOAMI_WAIT_MS || 1500);
const RESET_PULSE_MS = 120;
const MAX_PULSED_PATHS = 16;      // bounded: ports renumber, and this is not a history
const usbPulsedPaths = new Map(); // portPath -> when, and it SURVIVES the link being spliced
// Which chip is in front of the SoC. The vendor id when the OS gave us one; the
// path shape when it did not, because SERIAL_PORT may name a port that is not
// currently enumerated and there is then no vendorId to read. A CH340 comes up as
// /dev/cu.usbserial-*, native USB CDC as /dev/cu.usbmodem*.
function usbIsCh340(link) {
  if (link.vid) return link.vid === USB_VID_CH340;
  return /usbserial|wchusbserial|SLAB_USBtoUART/i.test(link.path || "") && !/usbmodem/i.test(link.path || "");
}
function armHelloPulse(link) {
  setTimeout(async () => {
    if (link.name || !usbLinks.includes(link)) return;
    // ASK BEFORE REBOOTING. WHOAMI makes the board re-emit the exact line HELLO
    // does (firmware announceHello(), one emitter, four callers), so the name we
    // needed arrives without costing the user anything. That ordering is the
    // whole point of this arm: asking is free and works on BOTH boards, while
    // rebooting works on one board and throws away an open answer window, a
    // fetched scrollback or an in-flight capture on it.
    //
    // It runs ABOVE the DECKHAND_NO_USB_RESET gate on purpose. That variable buys
    // "do not reboot my board", not "leave it anonymous" - the anonymity was only
    // ever the price of the escape hatch, and this arm stops charging it.
    if (await sendToLink(link, "WHOAMI\n")) {
      console.log(
        `USB: ${link.id} has not said HELLO in ${HELLO_GRACE_MS / 1000}s (HELLO is a boot-only burst, ` +
          `so a host that attached to an already-running board never hears it). Asking it WHOAMI and ` +
          `waiting ${WHOAMI_WAIT_MS}ms before considering anything harsher.`
      );
      await new Promise((r) => setTimeout(r, WHOAMI_WAIT_MS));
      if (!usbLinks.includes(link)) return;
      if (link.name) {
        console.log(`USB: ${link.id} answered WHOAMI and is ${link.name} - no reset was needed.`);
        return;
      }
      // THE HOST CANNOT TELL THESE TWO APART, and saying so is the honest log.
      // A board running firmware older than WHOAMI ignores an unknown command
      // silently, and a board whose answer is merely still in flight is also
      // silent - there is no negative acknowledgement on this wire and adding one
      // would need the very firmware whose absence is in question. So the bounded
      // wait IS the discriminator, and the fallback below has to stay for the
      // older-firmware half of it.
      console.log(
        `USB: ${link.id} did not answer WHOAMI within ${WHOAMI_WAIT_MS}ms. That is either firmware older ` +
          `than WHOAMI (which ignores an unknown command in silence) or an answer still in flight - ` +
          `indistinguishable from here, so falling back to the older behaviour.`
      );
    } else {
      console.log(
        `USB: ${link.id} has no name and WHOAMI could not be written to it (the port is not writable), ` +
          `so this host cannot ask which board it is. Falling back to the older behaviour.`
      );
    }
    // EVERY REFUSAL NAMES ITS CAUSE. These are checked here rather than at arm time
    // so they only ever print about a link that is genuinely still anonymous.
    if (process.env.DECKHAND_NO_USB_RESET === "1") {
      console.log(
        `USB: ${link.id} is still anonymous and DECKHAND_NO_USB_RESET=1, so it will NOT be pulsed - ` +
          `the documented choice of an anonymous link over a reboot. It cannot authenticate an answer ` +
          `until it says HELLO.`
      );
      return;
    }
    if (link.pulsed || usbPulsedPaths.has(link.path)) {
      console.log(
        `USB: ${link.id} still has no name, but ${link.path} has already been pulsed once, so it will NOT be ` +
          `pulsed again - a board that never says HELLO must stay dark rather than be power-cycled forever.`
      );
      return;
    }
    if (!usbIsCh340(link)) {
      console.log(
        `USB: ${link.id} has not said HELLO in ${HELLO_GRACE_MS / 1000}s, so this host cannot authenticate an ` +
          `answer from it - but it is not a CH340 (vendor ${link.vid || "unknown"}, path ${link.path}), and on a ` +
          `native-USB board that RTS sequence is esptool's reset: it would reboot a healthy board and drop the ` +
          `port mid-answer. Leaving it anonymous until it says HELLO.`
      );
      return;
    }
    link.pulsed = true;
    usbPulsedPaths.set(link.path, Date.now());
    while (usbPulsedPaths.size > MAX_PULSED_PATHS) usbPulsedPaths.delete(usbPulsedPaths.keys().next().value);
    console.log(
      `USB: ${link.id} has not said HELLO in ${HELLO_GRACE_MS / 1000}s, so this host does not know ` +
        `which board it is and could not authenticate an answer from it. Pulsing RTS to reboot it ` +
        `once - it announces itself for 15s after a boot. (DECKHAND_NO_USB_RESET=1 disables this.)`
    );
    const set = (opts) =>
      new Promise((res) => link.port.set(opts, (err) => res(!err || console.error(`USB: ${link.id} modem lines: ${err.message}`))));
    await set({ dtr: false, rts: true });     // EN low: reset held, GPIO0 high so it is NOT the bootloader
    await new Promise((r) => setTimeout(r, RESET_PULSE_MS));
    await set({ dtr: false, rts: false });    // EN released: normal boot
  }, HELLO_GRACE_MS);
}

async function connectUsb() {
  await scanUsbPorts();
  // A SCAN, not a one-shot connect: it is also how a board plugged in later gets
  // picked up without restarting the host, which is exactly how the second board
  // arrived.
  setInterval(scanUsbPorts, RECONNECT_INTERVAL_MS);
}

// ---------- BLE transport ----------
let bleCharacteristic = null;
let blePeripheral = null; // kept so switching devices can drop the old link

// Drop the current BLE link and go back to scanning - used when the chosen
// device changes, so we don't stay stuck on the previous one.
async function rescanBle(why) {
  if (blePeripheral) {
    console.log(`BLE: ${why}, disconnecting from ${bleDeviceName || "device"}...`);
    await blePeripheral.disconnectAsync().catch(() => {});
    // the 'disconnect' handler clears state and restarts the scan
  } else {
    startBleScan();
  }
}

// Scans for every device rather than filtering by our 128-bit service UUID:
// that UUID is 16 bytes, which usually doesn't fit in the 31-byte primary
// BLE advertisement packet alongside anything else, so a UUID-filtered scan
// can miss the ESP32 entirely. Matching by local name is more reliable.
function startBleScan() {
  // A scan initialises noble, which is the Bluetooth this mode promises never to
  // touch. Every caller (a device switch, a forget, a teardown) funnels through here.
  if (SOFTWARE_ONLY) return;
  console.log("BLE: scanning for Deckhand...");
  noble.startScanningAsync([], false).catch((err) => {
    console.error("BLE: scan failed to start:", err.message);
  });
}

// The adapter's last reported state, into the heartbeat as `ble`. The released app's
// first-run window reads it to tell "Bluetooth was allowed" (poweredOn) from "it was
// refused" (unauthorized) without parsing the log; null until noble reports once.
let bleAdapterState = null;

// NOBLE NEVER FORGETS A PERIPHERAL. onDiscover() files every advertiser it hears
// under its UUID in five maps (_peripherals, _services, _characteristics,
// _descriptors, _discoveredPeripheralUUids) and nothing ever removes one. Phones,
// watches and earbuds rotate their BLE address every few minutes, so each rotation
// is a new UUID: a heap snapshot of the host after 29 hours held 7,722 Peripheral
// objects, nearly all of them strangers (2026-11-13). The native side keeps no copy
// of a discovered peripheral (ble_manager.mm stores one only on connect, and looks
// it up again by identifier if it is missing), so dropping the JS entries is the
// whole of forgetting it.
//
// A STRANGER is a peripheral this host could never connect to - its name passes
// none of the discover handler's own filters below - and that noble says is not
// connected. Anything named like ours is kept, so a pairing scan's list and the
// auto-connect path see exactly what they saw before. Forgetting also clears the
// "already discovered" mark, so a stranger that re-advertises is announced again,
// which the handler ignores at the cost of one name comparison.
function forgetStranger(peripheral, name) {
  if (name === "Deckhand" || name.startsWith("Deckhand-")) return;
  if (selectedDevice && name === selectedDevice) return;
  if (name && deviceEntry(name)) return;
  if (peripheral === blePeripheral || peripheral.state !== "disconnected") return;
  const uuid = peripheral.uuid;
  delete noble._peripherals[uuid];
  delete noble._services[uuid];
  delete noble._characteristics[uuid];
  delete noble._descriptors[uuid];
  delete noble._discoveredPeripheralUUids[uuid];
}

function startBle() {
  noble.on("stateChange", (state) => {
    bleAdapterState = state;
    console.log(`BLE: adapter state = ${state}`);
    if (state === "poweredOn") startBleScan();
    else noble.stopScanningAsync().catch(() => {});
  });

  noble.on("discover", async (peripheral) => {
    const name = peripheral.advertisement.localName || "";
    forgetStranger(peripheral, name);
    // A PAIRING SCAN LISTS, IT DOES NOT CONNECT. For its 5 seconds the normal
    // auto-connect is suppressed outright: the user is choosing from the list,
    // and grabbing one of them mid-scan would both shorten the list and connect
    // to a device they had not picked. pairScanFinish() puts the normal scan back.
    if (pairScanning) {
      if (name === "Deckhand" || name.startsWith("Deckhand-")) {
        // STAMPED, because this Map holds a live noble peripheral handle and it
        // is what PAIRSTART later hands to connectAsync. Entries used to live
        // until the next scan, so a handle an hour old - from a device since
        // moved, slept or re-advertised under a new address - was connected to
        // as if it were fresh. pairScanPrune() ages them out; the stamp is what
        // lets it, and what lets PAIRSTART say WHY it refused.
        pairScanSeen.set(name, { name, rssi: peripheral.rssi ?? -127, peripheral, at: Date.now() });
      }
      return;
    }
    // Never race an exchange for its own peripheral: the pairing link owns that
    // connection and its TX listener, and a second connect would re-subscribe
    // underneath it.
    if (pairExchange && pairExchange.ownLink && peripheral.id === pairExchange.peripheralId) return;
    // Connect only to OUR device, so we never grab a neighbour's unit in a
    // shared room: the one that's been chosen, else any device we're already
    // paired with, else any "Deckhand[-XXXX]" as a first-run bootstrap.
    if (selectedDevice) {
      if (name !== selectedDevice) return;
    } else if (pairedDevices.length) {
      if (!deviceEntry(name)) return;
    } else if (name !== "Deckhand" && !name.startsWith("Deckhand-")) {
      return;
    }
    // Cleared by the finally below, so a connect that fails cannot strand it.
    // bleCharacteristic is the "link is live" test rather than blePeripheral
    // because it is what liveLinks() keys off and what the write-failure breaker
    // clears - so a link that goes dead without a disconnect event still reopens
    // this path rather than locking it shut for the life of the process.
    if (bleConnectBusy || bleCharacteristic) return;
    bleConnectBusy = true;
    await noble.stopScanningAsync().catch(() => {});
    console.log(`BLE: found ${name}, connecting...`);
    // Declared out here so the catch can UNregister it. ES modules are strict:
    // assigning an undeclared name would throw rather than create a global.
    let onDisc = null;
    try {
      // noble keeps its own idea of the peripheral's state, and it can still say
      // "connected" from a link that no longer exists - after the host restarts while
      // BLE was up, or after the device sleeps and re-advertises. connectAsync() then
      // throws "Peripheral already connected", which used to be caught as an ordinary
      // failure and retried by rescanning - finding the SAME stale object and throwing
      // again, forever. Observed wedged in exactly that loop with USB unplugged, so the
      // device had no transport at all while the host looked perfectly healthy.
      // A STALE "connected" IS NOT A LINK, and trusting it is what wedged this.
      // noble keeps its own idea of the peripheral's state and can still say
      // "connected" from a link that no longer exists - after a host restart, or
      // after the Mac sleeps and the BT adapter power-cycles. The old code SKIPPED
      // connectAsync() in that case to dodge "Peripheral already connected", and so
      // went on to discover and subscribe on a corpse. Disconnect first instead:
      // it costs one round trip and gets a genuinely fresh link.
      if (peripheral.state === "connected") {
        await withTimeout(peripheral.disconnectAsync(), BLE_CONNECT_TIMEOUT_MS,
                          "BLE stale-state disconnect").catch(() => {});
      }
      await withTimeout(peripheral.connectAsync(), BLE_CONNECT_TIMEOUT_MS, "BLE connect");
      // ARMED HERE, NOT AT THE END. Registering the recovery after the subscribe
      // meant a subscribe that hung left NO disconnect handler at all, so the one
      // path back to a working link was never installed. Armed immediately after
      // the connect, every later failure can still recover.
      onDisc = () => bleTeardown("disconnected");
      peripheral.once("disconnect", onDisc);
      const { characteristics } = await withTimeout(
        peripheral.discoverSomeServicesAndCharacteristicsAsync(
          [BLE_SERVICE_UUID],
          [BLE_RX_CHAR_UUID, BLE_TX_CHAR_UUID]
        ), BLE_CONNECT_TIMEOUT_MS, "BLE discover");
      // LOCAL until the whole sequence succeeds - see the publish below.
      const rxChar = characteristics.find((c) => c.uuid === BLE_RX_CHAR_UUID) ?? null;
      if (!rxChar) throw new Error("RX characteristic not found on peripheral");
      // Subscribe to the device's TX notifications - the device->host lane
      // that carries remote answers (and anything else it wants logged).
      const txChar = characteristics.find((c) => c.uuid === BLE_TX_CHAR_UUID);
      if (txChar) {
        // noble caches the Characteristic object PER PERIPHERAL, so a
        // reconnect to the same device hands back the same object with
        // whatever "data" listener a previous connection already attached -
        // never removed on disconnect, because there was no disconnect
        // handler on the characteristic itself, only on the peripheral.
        // Without this, every reconnect adds ANOTHER handler with its own
        // closed-over bleLineBuf, so one real device line gets handled N
        // times: N answer-file writes, N authentication-failure logs, N x
        // the work on a 120s audio stream. Found via
        // MaxListenersExceededWarning plus visibly duplicated handling of
        // every line after a few reconnects - this branch makes reconnects
        // routine (two Macs, either one can drop and rejoin), so it is no
        // longer the rare case it used to be.
        txChar.removeAllListeners("data");
        let bleLineBuf = "";
        txChar.on("data", (buf) => {
          bleLineBuf += buf.toString("utf8");
          let i;
          while ((i = bleLineBuf.indexOf("\n")) !== -1) {
            const line = bleLineBuf.slice(0, i).trim();
            bleLineBuf = bleLineBuf.slice(i + 1);
            if (line) handleDeviceLine(line, "ble");
          }
        });
        // THROWS rather than logging and carrying on. A swallowed failure here
        // produced "connected and ready" over a link with no device->host lane,
        // which is half a link presented as a whole one - and it is the exact
        // step that hung for 15 minutes at a time with no timeout on it.
        await withTimeout(txChar.subscribeAsync(), BLE_CONNECT_TIMEOUT_MS, "BLE subscribe");
      }
      // PUBLISHED ONLY NOW, because liveLinks() keys off bleCharacteristic: set it
      // before the sequence completes and `via=` advertises a half-open link that
      // the 5s tick writes into. That is precisely what produced thousands of
      // timed-out writes while the host looked perfectly healthy.
      blePeripheral = peripheral;
      bleDeviceName = name; // answers over BLE are verified with THIS device's key
      bleWriteFailStreak = 0;
      bleCharacteristic = rxChar;
      console.log(`BLE: connected to ${name} and ready.`);
      // ASK FOR THE MTU RATHER THAN RACING THE UNSOLICITED REPORT. The device
      // reports a link's negotiated MTU from loop() the moment it settles, which
      // is while this Mac is still discovering characteristics and subscribing -
      // MEASURED: both `BLEMTU link=0 mtu=23` and `mtu=256` arrived on the CABLE
      // and neither on the radio. The cable's copy is not usable (see the BLEMTU
      // arm: it describes some BLE link, not necessarily the one this host writes
      // through), so without asking again the link stays at the 20-byte floor -
      // 2.7 KB/s where 8.4 was available. One line per connect, and a board that
      // cannot answer refuses it BY NAME, which is the behaviour the refusal table
      // exists for.
      await sendToLink(BLE_LINK, "BLEMTU\n").catch(() => {});
    } catch (err) {
      console.error("BLE: connect failed:", err.message);
      // UNARM before tearing down, or the disconnectAsync() below fires the
      // handler AND the rescan at the bottom runs - two scans racing each other.
      if (onDisc) peripheral.removeListener("disconnect", onDisc);
      bleCharacteristic = null;
      blePeripheral = null;
      bleDeviceName = "";
      // ALWAYS tear the peripheral down before retrying. Without this a stale
      // "connected" state survives the retry and the next attempt fails identically -
      // which is the loop this comment exists because of. Disconnecting resets noble's
      // state so the rescan gets a genuinely fresh link.
      // WITH A DEADLINE, like every other await on this path. This was the one
      // without one, and it only became load-bearing with bleConnectBusy above:
      // noble's promises do not reject when the adapter goes stale, they simply
      // never settle, so a hang here would hold the flag for ever and no connect
      // would be attempted again for the life of the host - a worse wedge than
      // the churn this commit removes.
      await withTimeout(peripheral.disconnectAsync(), BLE_CONNECT_TIMEOUT_MS,
                        "BLE retry disconnect").catch(() => {});
      // A small pause too: a tight scan/connect/fail cycle spins the radio and fills
      // the log with thousands of identical lines, which buries whatever else is wrong.
      setTimeout(startBleScan, 2000);
    } finally {
      bleConnectBusy = false;
    }
  });
}

// A promise that CANNOT hang. noble's writeAsync never settles if the adapter
// disappears mid-write - it does not reject, it simply never calls back - and an
// await that never settles is not something try/catch can save you from.
const BLE_WRITE_TIMEOUT_MS = 3000;
// EVERY step of the connect gets a deadline. The PAIRING path below has always
// wrapped its connect/discover/subscribe in withTimeout; this path never did,
// and that asymmetry cost a dead display twice. noble's promises do not reject
// when the adapter's state goes stale - they simply never settle - so an
// unbounded await here hangs the connect FOREVER with nothing logged.
const BLE_CONNECT_TIMEOUT_MS = 15000;
// A link that cannot carry three payloads in a row is not a link. Without this
// the tick wrote into a half-open characteristic every 5s and logged a failure
// each time - 2332 of them in one stretch, the device reading "stale 86m", and
// nothing anywhere attempting recovery.
const BLE_WRITE_FAIL_LIMIT = 3;
let bleWriteFailStreak = 0;
let bleTearingDown = false;
// ONE CONNECT AT A TIME, AND NONE WHILE A LINK IS ALREADY LIVE. noble emits
// `discover` once per scan session, and a scan is (re)started from three places -
// the adapter's stateChange, the teardown's rescan, and the catch below's 2s
// retry - so two sessions overlapping deliver the SAME peripheral twice. The
// handler is async and its first await came AFTER it had committed to connect, so
// both copies ran the sequence concurrently against one peripheral object, and the
// second saw `state === "connected"` from the first and DISCONNECTED IT on purpose,
// believing it was clearing a corpse. MEASURED in host.log: 1004 `found Deckhand`
// against 12 `connected`, every good link torn down within a second of becoming
// ready, and `via=none` for twenty minutes with the cable out. The two copies also
// raced on one noble Characteristic - a second discover/subscribe over the first,
// and `removeAllListeners("data")` deleting the listener the first had installed -
// which is where `subscribe timed out` came from 156 times. That was written off
// as a macOS or NimBLE fault; it was this. SET BEFORE THE FIRST AWAIT, or the
// duplicate slips through the same window all over again.
let bleConnectBusy = false;
// ONE teardown, reached from the disconnect event AND from the write-failure
// circuit breaker. It used to live inline in the disconnect handler, which meant
// the ONLY way back to a working link was an event that a wedged connect never
// produced - the handler was registered after the subscribe that hung.
// Re-entrant-safe: disconnectAsync() below fires the very event that calls this.
function bleTeardown(why) {
  if (bleTearingDown) return;
  bleTearingDown = true;
  console.log(`BLE: ${why}, re-scanning...`);
  // The key the BATT arm filed this link's reading under, taken BEFORE
  // bleDeviceName is cleared - senderKey() reads it, and afterwards this link's
  // key is the bare "ble" rather than the board's own name.
  const battKey = senderKey("ble");
  bleMtuByLink.clear();      // indices are reused; a stale one would pin the floor
  bleChunkSize = BLE_CHUNK_MIN;
  bleCharacteristic = null;
  blePeripheral = null;
  bleDeviceName = "";
  bleWriteFailStreak = 0;
  // AFTER the teardown, never before: forgetBatteryFor keeps the reading if any
  // LIVE link still answers to that key, and liveLinks() counts the BLE link
  // while bleCharacteristic is set. Called first it would find this very link.
  bleTearingDown = false;
  // These three stay ADJACENT on purpose: session-inbox-check asserts the order
  // (key, prune, rescan) as one block, because pruning before the teardown means
  // liveLinks() still counts the link being torn down and the prune declines.
  forgetBatteryFor(battKey);
  forgetMsgPriorityFor(battKey);
  startBleScan();
}
function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// MEASURED TWICE, hours apart: a stuck BLE write killed the poll loop outright.
// tick()'s `setTimeout(tick, ...)` sits after every await, so a write that never
// settles means tick() never returns, never reschedules, and the host stops
// sending forever - while its serial READER, being event-driven and independent,
// keeps logging device lines as if nothing were wrong. Both times the line after
// the last tick was "BLE: adapter state = poweredOff", and both times the device
// went blank while the Mac still looked healthy.
//
// The symptom is deceptive on the device too: SETTINGS shows Bluetooth
// "connected" (the link really does re-establish) but USB "disconnected",
// because the device infers USB from bytes RECEIVED - so a host that has stopped
// transmitting looks like a USB fault rather than a stalled host.
// `gapMs` PACES the packets, and it defaults to 0 so every existing caller is
// unchanged. It exists because NOTHING ELSE FLOW-CONTROLS THIS PATH: the writes
// are `withoutResponse`, and noble's mac binding fires the JS completion straight
// after -[CBPeripheral writeValue:], so a loop like this hands CoreBluetooth
// every packet of a large payload at once and its queue has no back-pressure.
// Measured with a finger on the glass: a 3664-byte scrollback chunk (183 packets)
// was dropped outright, and the device reported "could not reach the Mac" 40
// seconds later. A ~779-byte tick payload survives because 39 packets fit the
// queue; 183 do not.
// 30ms is the connection interval macOS negotiates on this link, i.e. about one
// packet per interval - which is also exactly the ~666 B/s ceiling this file
// already documents, so pacing does not make the transfer slower than the radio
// already is. It just stops it being FASTER than the radio can carry.
// EVERY BLE WRITE IS SERIALISED THROUGH ONE CHAIN, and that is a latent bug in
// the whole system rather than a scrollback detail. A payload goes out as many
// 20-byte packets on ONE characteristic, and the device accumulates them into one
// buffer per link - so two overlapping callers interleave their bytes and BOTH
// lines become garbage that fails to parse. Nothing serialised them.
// It never bit before because every caller's write completed in ~0ms: noble's mac
// binding reports done straight after -[CBPeripheral writeValue:], so the whole
// payload was queued before anything else ran. The scrollback broke that by
// PACING - a 40-packet chunk spends over a second inside this function, and the
// 5-second tick lands in the middle of it. Measured: the device received chunk 0
// of a paced fetch not at all ("chunks=0/1"), while an ~800-byte tick payload of
// the same size crosses this link every 5s reliably.
let bleWriteChain = Promise.resolve();
async function sendOverBle(text, gapMs = 0) {
  const run = bleWriteChain.then(() => bleWriteRaw(text, gapMs), () => bleWriteRaw(text, gapMs));
  bleWriteChain = run.catch(() => {});
  return run;
}
async function bleWriteRaw(text, gapMs) {
  const characteristic = bleCharacteristic;
  if (!characteristic) return;
  const buf = Buffer.from(text, "utf8");
  for (let i = 0; i < buf.length; i += bleChunkSize) {
    if (gapMs && i) await new Promise((r) => setTimeout(r, gapMs));
    try {
      await withTimeout(
        characteristic.writeAsync(buf.subarray(i, i + bleChunkSize), true),
        BLE_WRITE_TIMEOUT_MS,
        "BLE write"
      );
      bleWriteFailStreak = 0;   // a chunk got through; this link is alive
    } catch (err) {
      console.error("BLE: write failed:", err.message);
      // NOTHING USED TO ACT ON THIS. Each 5s tick logged one of these and tried
      // again for ever - 2332 times in one stretch - while `via=` still claimed a
      // BLE link and the device sat on stale data. Three in a row is not a link.
      if (++bleWriteFailStreak >= BLE_WRITE_FAIL_LIMIT) {
        console.error(`BLE: ${bleWriteFailStreak} consecutive write failures - dropping the link`);
        const p = blePeripheral;
        // Cleared FIRST so liveLinks() stops counting this link immediately and
        // the next tick writes nothing. Without it the breaker would re-fire on
        // every tick while the disconnect is still in flight.
        bleCharacteristic = null;
        if (p) p.disconnectAsync().catch(() => bleTeardown("write failures"));
        else bleTeardown("write failures");
      }
      return;
    }
  }
}

// ---------- Wireless pairing: the Mac's half ----------
//
// The cable's security value was never the wire - it was proof that a person
// was HOLDING the device. This replaces that proof with a code shown on BOTH
// screens and a CONFIRM tap on the glass, and it never puts the 128-bit pairing
// key on the air: both ends DERIVE it from an ephemeral X25519 exchange. See
// docs/superpowers/specs/2026-08-30-wireless-pairing.md, and pair-crypto.mjs
// for the derivations, which must agree byte for byte with pairing.ino.
//
// THE USER TYPES NOTHING. An earlier design had the code typed into the Mac,
// and it was broken: the proof derives from the shared secret alone, so ANY
// peer that completes the ECDH computes a valid one without ever seeing the
// code. What commits is the tap on the device, bound to the peer that did the
// exchange. The Mac's job here is to derive its own code, PUBLISH it in the
// heartbeat for the menu bar to draw, and send the proof when the user says the
// two agree.
//
// NOTHING SECRET IS WRITTEN OR LOGGED. The private key and the shared secret
// live in `pairExchange` and are zeroed by pairEnd() on every exit path -
// success, refusal, timeout and teardown alike. The derived key reaches disk
// only through savePairing(), which is where every pairing key has always
// lived. The six digits are deliberately kept out of host.log too: the log
// rotates and persists, and the heartbeat (mode-0700 runtime dir) is the one
// channel the menu bar reads.
const PAIR_SCAN_MS = 5000;
const PAIR_CONNECT_TIMEOUT_MS = 15_000;
const PAIR_PUB_TIMEOUT_MS = 15_000;    // the device answers a PAIRREQ immediately
const PAIR_EXCHANGE_MS = 120_000;      // matches the device's own PAIR_WINDOW_MS
// The device sanitises and truncates this itself (PAIR_LABEL_BYTES), so this cap
// only keeps the line short; it is not the display budget.
const PAIR_LABEL_MAX = 32;
// How long a SIGHTING is good for. The scan list holds live noble peripheral
// handles and PAIRSTART hands the chosen one straight to connectAsync, so an
// old handle is a connect to whatever that object still believes it points at.
// 120s is the human timescale this whole feature already runs on - the device's
// own pairing window - so anything older means the user has wandered off and
// should look again rather than have us guess.
const PAIR_SCAN_FRESH_MS = 120_000;

let pairState = "idle";      // idle | scanning | awaiting-code | verifying | done | failed
let pairError = "";
let pairScanning = false;
let pairScanTimer = null;
const pairScanSeen = new Map();  // name -> { name, rssi, peripheral, at }
let pairExchange = null;
let pairTimer = null;
let pairDeadline = 0;
// Monotonic, one per exchange, never reused. It is what a reply arriving on an
// exchange's OWN link is matched against - see pairReplyIsOurs().
let pairGeneration = 0;
// pairEnd() nulls pairExchange FIRST (so nothing can act on a half-wiped one)
// and only then closes the link, which is bounded at 15s. Without this flag
// pairBusy() was false for that whole window, so a PAIRCANCEL->PAIRSTART inside
// it sailed past the guard and the OLD teardown's startBleScan() then fired
// underneath the new connect. "Busy" has to mean "not ready for a new exchange",
// which includes still putting the last one away.
let pairTearingDown = false;

const pairBusy = () => pairExchange !== null || pairTearingDown;

function pairSecsLeft() {
  if (!pairDeadline) return 0;
  return Math.max(0, Math.round((pairDeadline - Date.now()) / 1000));
}

// Drops sightings whose handles have gone stale, which both keeps the menu's
// list to what PAIRSTART would actually accept and lets noble's peripheral
// objects go. Called from pairStatus(), i.e. every tick, and from PAIRSTART.
function pairScanPrune(now = Date.now()) {
  for (const [name, d] of pairScanSeen) {
    if (now - (d.at ?? 0) > PAIR_SCAN_FRESH_MS) pairScanSeen.delete(name);
  }
}

// WHICH EXCHANGE A REPLY BELONGS TO IS NOT ON THE WIRE, so it is derived from
// where the reply ARRIVED. Every pairing reply used to bind to whatever
// `pairExchange` happened to be current, and that is reachable with no attacker
// at all: an exchange that times out at 15s, a retry, and the FIRST device's
// slow PAIRPUB lands in the second exchange - setting `code` from a peer that
// never did this ECDH, after which `if (ex.code) return;` swallows the real
// reply. The codes then disagree and nothing is stored, so it fails safe, but
// the user gets a dead exchange under a log line saying it was answered.
//
//   "pair" - the exchange's own link, whose reader stamps the generation it
//            was opened for. A reader left over from an abandoned exchange
//            therefore stamps a generation that no longer matches, and 0 (every
//            other caller's default) matches nothing.
//   "ble"/"usb" - a shared transport, so the test is that the transport is
//            actually connected to the device THIS exchange is with.
function pairReplyIsOurs(ex, via, gen) {
  if (via === "pair") return gen !== 0 && gen === ex.gen;
  if (via === "ble") return !!bleDeviceName && bleDeviceName === ex.name;
  // THE LINK'S OWN name, never a host-wide "the USB device": a second board on a
  // second cable must not be able to satisfy this test for the first one's
  // exchange. Unnamed link (no HELLO seen) still fails, exactly as before.
  if (viaKind(via) === "usb") {
    const l = usbLinkFor(via);
    return !!l && !!l.name && l.name === ex.name;
  }
  return false;
}

// Logged rather than dropped in silence: a swallowed reply presents as pairing
// simply not working, which is the whole complaint above.
function pairReplyAccepted(ex, kind, via, gen) {
  if (pairReplyIsOurs(ex, via, gen)) return true;
  const where = via === "pair" ? `the pairing link of exchange #${gen}` : `the ${linkLabel(via)} link`;
  console.log(
    `Pair: ${kind} DROPPED - it arrived on ${where}, which is not the exchange with ` +
      `${ex.name} (#${ex.gen}). A late reply from an abandoned exchange must never be ` +
      `taken for this one's.`
  );
  return false;
}

// What the menu bar renders from. `code` is OUR derived code - it is not a
// secret from the local user (they are about to read the same six digits off
// the device), and publishing it here is the whole point: nothing is typed and
// nothing is compared host-side.
function pairStatus() {
  pairScanPrune();
  return {
    state: pairState,
    devices: [...pairScanSeen.values()]
      .map((d) => ({ name: d.name, rssi: d.rssi }))
      .sort((a, b) => b.rssi - a.rssi),
    name: pairExchange ? pairExchange.name : "",
    label: pairExchange ? pairExchange.label : "",
    code: pairExchange ? pairExchange.code : "",
    error: pairError,
    sec: pairSecsLeft(),
  };
}

// Every await inside a pairing path is bounded, because an await that never
// settles is this repo's documented worst failure: tick()'s setTimeout sits
// after every await, so one unsettled promise stops the host sending forever
// while it still looks perfectly healthy.
async function pairWrite(characteristic, text) {
  if (!characteristic) throw new Error("no write characteristic");
  const buf = Buffer.from(text, "utf8");
  // BLE_CHUNK_MIN, not the adaptive bleChunkSize: pairing runs BEFORE the device
  // has reported its MTU for this link, so the floor is the only safe width here.
  for (let i = 0; i < buf.length; i += BLE_CHUNK_MIN) {
    await withTimeout(
      characteristic.writeAsync(buf.subarray(i, i + BLE_CHUNK_MIN), true),
      BLE_WRITE_TIMEOUT_MS,
      "pairing write"
    );
  }
}

function pairArm(ms, why) {
  if (pairTimer) clearTimeout(pairTimer);
  pairTimer = setTimeout(() => {
    pairTimer = null;
    pairEnd("failed", why, `timed out - ${why}`).catch((err) =>
      console.error("Pair: teardown after timeout failed:", err.message)
    );
  }, Math.max(1000, ms));
}

// ONE exit for every ending, so the wipe cannot be forgotten on a path added
// later - the same reason pairDeriveAll() on the device is single-exit.
async function pairEnd(nextState, error, note) {
  const ex = pairExchange;
  pairExchange = null;
  // Held across the awaits below, so pairBusy() keeps meaning "not ready for a
  // new exchange" while the old link is still coming down. Only the call that
  // actually HAS the exchange owns the flag; a concurrent pairEnd() with
  // nothing to tear down must not clear it underneath this one.
  if (ex) pairTearingDown = true;
  pairState = nextState;
  pairError = error || "";
  pairDeadline = 0;
  if (pairTimer) {
    clearTimeout(pairTimer);
    pairTimer = null;
  }
  try {
    if (ex) {
      for (const b of [ex.priv, ex.shared, ex.key]) if (Buffer.isBuffer(b)) b.fill(0);
      ex.priv = null;
      ex.shared = null;
      ex.key = null;
      ex.proof = "";
      ex.code = "";
      // Only a link WE opened is ours to take down. Pairing with the device that
      // is already the live link must leave that link exactly as it found it -
      // losing a working connection because someone opened a pairing menu would
      // be worse than the feature is worth.
      if (ex.ownLink) {
        // Ours to remove BEFORE we disconnect, or our own disconnect calls it -
        // and, worse, noble caches peripherals, so a handler left behind would
        // ride that object into whatever the next connection uses it for.
        if (ex.onDisconnect) {
          try {
            ex.peripheral.removeListener("disconnect", ex.onDisconnect);
          } catch {
            // the peripheral may already be gone
          }
          ex.onDisconnect = null;
        }
        try {
          ex.txChar?.removeAllListeners("data");
        } catch {
          // the characteristic may already be gone with the link
        }
        // Skipped when the link is ALREADY gone - which is exactly the case the
        // disconnect handler above arrives in. noble's disconnectAsync() waits
        // for a 'disconnect' event that has already been emitted, so it would
        // sit out the full 15s timeout and hold pairTearingDown with it.
        if (ex.peripheral.state !== "disconnected") {
          try {
            await withTimeout(ex.peripheral.disconnectAsync(), PAIR_CONNECT_TIMEOUT_MS, "pairing disconnect");
          } catch (err) {
            console.error(`Pair: could not close the pairing link cleanly: ${err.message}`);
          }
        }
        // We stopped the scan to connect; put it back if nothing else is up.
        if (!bleCharacteristic) startBleScan();
      }
    }
  } finally {
    if (ex) pairTearingDown = false;
  }
  if (note) console.log(`Pair: ${note}`);
}

async function pairScanStart() {
  if (pairScanning) {
    console.log("Pair: a scan is already running.");
    return;
  }
  if (pairBusy()) {
    console.log(
      pairExchange
        ? "Pair: PAIRSCAN ignored - an exchange is in progress (PAIRCANCEL first)."
        : "Pair: PAIRSCAN ignored - the last exchange is still closing its link; try again in a moment."
    );
    return;
  }
  if (noble.state !== "poweredOn") {
    pairState = "failed";
    pairError = `bluetooth is ${noble.state}`;
    console.error(`Pair: cannot scan - bluetooth adapter is ${noble.state}.`);
    return;
  }
  pairScanning = true;          // set BEFORE any await: the discover handler reads it
  pairScanSeen.clear();
  pairError = "";
  pairState = "scanning";
  try {
    await withTimeout(noble.stopScanningAsync(), PAIR_CONNECT_TIMEOUT_MS, "stop scan");
    // allowDuplicates: a 5s list wants every advertiser's freshest RSSI, not one
    // sighting each.
    await withTimeout(noble.startScanningAsync([], true), PAIR_CONNECT_TIMEOUT_MS, "pairing scan");
  } catch (err) {
    pairScanning = false;
    pairState = "failed";
    pairError = `scan failed: ${err.message}`;
    console.error(`Pair: scan failed to start: ${err.message}`);
    if (!bleCharacteristic) startBleScan();
    return;
  }
  console.log(`Pair: scanning ${PAIR_SCAN_MS / 1000}s for nearby Deckhand devices...`);
  pairScanTimer = setTimeout(() => {
    pairScanFinish().catch((err) => console.error("Pair: scan teardown failed:", err.message));
  }, PAIR_SCAN_MS);
}

// RESTORES THE HOST'S NORMAL INVARIANT rather than a remembered flag: this code
// scans while disconnected and does not while connected, so that is what gets
// put back - on the happy path, on a failed start, and on the timeout alike.
async function pairScanFinish() {
  pairScanTimer = null;
  pairScanning = false;
  try {
    await withTimeout(noble.stopScanningAsync(), PAIR_CONNECT_TIMEOUT_MS, "stop scan");
  } catch (err) {
    console.error(`Pair: could not stop the pairing scan: ${err.message}`);
  }
  if (!bleCharacteristic) startBleScan();
  const list = [...pairScanSeen.values()].sort((a, b) => b.rssi - a.rssi);
  console.log(
    list.length
      ? `Pair: scan found ${list.length} device(s): ${list.map((d) => `${d.name} (${d.rssi} dBm)`).join(", ")}.`
      : "Pair: scan found no Deckhand devices - is one advertising?"
  );
  if (pairState === "scanning") pairState = "idle";
}

async function pairStart(name) {
  if (pairBusy()) {
    console.log(
      pairExchange
        ? "Pair: PAIRSTART ignored - an exchange is already running (PAIRCANCEL first)."
        : "Pair: PAIRSTART ignored - the last exchange is still closing its link; try again in a moment."
    );
    return;
  }
  if (pairScanning) {
    console.log("Pair: PAIRSTART ignored - a scan is still running.");
    return;
  }
  if (!isValidDeviceName(name)) {
    pairState = "failed";
    pairError = `${name || "(no name)"} is not a Deckhand-XXXX device name`;
    console.error(`Pair: PAIRSTART ignored - ${pairError}.`);
    return;
  }
  // The scan list is the normal route. The device already on the live link is
  // accepted too, so re-pairing the connected one does not need a scan first.
  //
  // A STALE SIGHTING IS REFUSED BY NAME rather than connected to. The Map holds
  // the noble peripheral object itself, and that handle is only as good as the
  // advertisement it came from; the live link is exempt because it is not a
  // remembered handle at all - it is the connection we are using right now.
  const hit = pairScanSeen.get(name);
  const hitAgeMs = hit ? Date.now() - (hit.at ?? 0) : 0;
  if (hit && hitAgeMs > PAIR_SCAN_FRESH_MS) {
    pairScanSeen.delete(name);
    pairState = "failed";
    pairError = `${name} was last seen ${Math.round(hitAgeMs / 1000)}s ago - that sighting is stale`;
    console.error(`Pair: ${pairError}; run PAIRSCAN again rather than connecting to a stale handle.`);
    return;
  }
  pairScanPrune();
  const peripheral =
    (hit && hit.peripheral) || (blePeripheral && bleDeviceName === name ? blePeripheral : null);
  if (!peripheral) {
    pairState = "failed";
    pairError = `${name} was not in the last scan`;
    console.error(`Pair: ${pairError} - run PAIRSCAN first.`);
    return;
  }

  const { priv, pub } = generateKeypair();
  // ASCII only and capped: this crosses a wire whose every other text field is
  // ASCII by construction, and the device blanks anything else anyway.
  const label = toAscii(hostLabel).replace(/[^\x20-\x7E]/g, "").slice(0, PAIR_LABEL_MAX).trim();
  pairExchange = {
    name,
    gen: ++pairGeneration,
    peripheral,
    peripheralId: peripheral.id,
    ownLink: peripheral !== blePeripheral,
    priv,
    pub,
    shared: null,
    key: null,
    code: "",
    proof: "",
    label,
    rxChar: null,
    txChar: null,
    onDisconnect: null,
  };
  const ex = pairExchange;
  pairError = "";
  // "awaiting-code" from here: the user's job is already to watch for the two
  // codes, and `code` stays "" until the device answers, which is what the menu
  // bar shows a spinner for.
  pairState = "awaiting-code";
  pairDeadline = Date.now() + PAIR_EXCHANGE_MS;
  pairArm(PAIR_PUB_TIMEOUT_MS, "the device never answered with its public key (is its pairing window open?)");

  try {
    if (pairExchange.ownLink) {
      // Connecting takes the radio; the background scan has to yield for it and
      // is restored by pairEnd().
      await withTimeout(noble.stopScanningAsync(), PAIR_CONNECT_TIMEOUT_MS, "stop scan");
    }
    if (peripheral.state !== "connected") {
      await withTimeout(peripheral.connectAsync(), PAIR_CONNECT_TIMEOUT_MS, "pairing connect");
    }
    if (pairExchange !== ex) return;   // cancelled while we were connecting
    // THE LINK DROPPING WAS THE ONE FAILURE THIS PATH COULD NOT SEE. The main
    // BLE path has watched for it since the start; this one had nothing, so a
    // peripheral that went away after PAIRPUB left `pairExchange` non-null with
    // priv/shared/key UN-ZEROED and the heartbeat publishing awaiting-code, the
    // six digits and a counting `sec` for the rest of the 120s - a dead
    // exchange the menu bar draws as a live pairing. It was bounded by the
    // timer, but "every failure closes the exchange" should be satisfied by
    // NOTICING the failure, not by outliving it.
    //
    // Registered only after the ownership check above, so a pairEnd() that has
    // already run cannot leave a handler behind on a noble-cached peripheral.
    if (ex.ownLink) {
      ex.onDisconnect = () => {
        if (pairExchange !== ex) return;   // pairEnd() already took it down
        pairEnd(
          "failed",
          "the pairing link dropped",
          `the link to ${name} dropped before the exchange finished`
        ).catch((err) => console.error("Pair: teardown after a dropped link failed:", err.message));
      };
      peripheral.once("disconnect", ex.onDisconnect);
    }
    const { characteristics } = await withTimeout(
      peripheral.discoverSomeServicesAndCharacteristicsAsync(
        [BLE_SERVICE_UUID],
        [BLE_RX_CHAR_UUID, BLE_TX_CHAR_UUID]
      ),
      PAIR_CONNECT_TIMEOUT_MS,
      "pairing discover"
    );
    const rx = characteristics.find((c) => c.uuid === BLE_RX_CHAR_UUID) ?? null;
    const tx = characteristics.find((c) => c.uuid === BLE_TX_CHAR_UUID) ?? null;
    if (!rx) throw new Error("the device exposes no RX characteristic");
    if (pairExchange !== ex) return;   // cancelled while we were connecting
    pairExchange.rxChar = rx;
    // On the LIVE link the existing subscription already funnels every device
    // line into handleDeviceLine, so a second listener would double-handle
    // everything - the exact defect the main path's removeAllListeners exists
    // for. Only a link we opened gets a reader of its own.
    if (pairExchange.ownLink) {
      if (!tx) throw new Error("the device exposes no TX characteristic");
      pairExchange.txChar = tx;
      tx.removeAllListeners("data");
      let buf = "";
      // Stamped with THIS exchange's generation. noble caches the characteristic
      // per peripheral, so a re-pair of the same device attaches a new listener
      // to the same object and a notify still in flight from the previous
      // attempt would otherwise arrive looking exactly like this one's reply.
      const gen = ex.gen;
      tx.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let i;
        while ((i = buf.indexOf("\n")) !== -1) {
          const l = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (l) handleDeviceLine(l, "pair", gen);
        }
      });
      await withTimeout(tx.subscribeAsync(), PAIR_CONNECT_TIMEOUT_MS, "pairing subscribe");
    }
    if (pairExchange !== ex) return;   // cancelled while we were subscribing
    await pairWrite(rx, `PAIRREQ ${hostId} ${pub.toString("hex")} ${label}\n`);
    console.log(`Pair: PAIRREQ sent to ${name} as "${label}"; waiting for its public key.`);
  } catch (err) {
    if (pairExchange === ex) {
      await pairEnd("failed", err.message, `could not start the exchange with ${name}: ${err.message}`);
      return;
    }
    // Cancelled or timed out underneath us: pairEnd() has already wiped the
    // keys, but a connect that completed AFTER it would leave a link nobody
    // owns, so close it here rather than hoping.
    console.error(`Pair: exchange with ${name} failed after it ended: ${err.message}`);
    if (ex.ownLink) {
      await withTimeout(peripheral.disconnectAsync(), PAIR_CONNECT_TIMEOUT_MS, "pairing disconnect").catch(() => {});
    }
  }
}

// PAIRPUB <pubB:64hex>
async function handlePairPub(hex, via, gen) {
  const ex = pairExchange;
  if (!ex) {
    console.log("Pair: PAIRPUB ignored - no exchange is running.");
    return;
  }
  // BOUND TO ITS EXCHANGE FIRST. A public key is the one reply that CHANGES
  // state irreversibly for this exchange (it sets `code`, after which the real
  // reply is swallowed by the dedup below), so the source test comes before
  // anything else touches `ex`.
  if (!pairReplyAccepted(ex, "PAIRPUB", via, gen)) return;
  // The device sends on every live transport at once, so a cabled device
  // delivers this twice. The first one wins; a second is not an error.
  if (ex.code) return;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    await pairEnd("failed", "the device's public key was malformed", "the device's public key was malformed");
    return;
  }
  const pubB = Buffer.from(hex, "hex");
  let shared;
  try {
    shared = deriveShared(ex.priv, pubB);
  } catch (err) {
    // MEASURED IN TASK 1: node THROWS on all four classic low-order X25519
    // points (all-zero, one, and both order-8 points) rather than returning an
    // attacker-known shared secret. That is the Mac failing CLOSED against a
    // contributory-behaviour attack - but an uncaught rejection here would kill
    // the poll loop, so the throw is caught, named, and ends the exchange.
    await pairEnd(
      "failed",
      "the device's public key was rejected",
      `the device's public key was rejected by X25519 (${err.message}) - a low-order point or a corrupt line`
    );
    return;
  }
  ex.shared = shared;
  ex.code = deriveCode(shared, ex.pub, pubB);
  ex.key = deriveKey(shared, ex.pub, pubB);
  ex.proof = pairProof(ex.key);
  pairState = "awaiting-code";
  pairArm(
    Math.max(1000, pairDeadline - Date.now()),
    "nobody said whether the codes matched"
  );
  // The CODE IS NOT LOGGED, deliberately: it belongs on the two screens and in
  // the heartbeat the menu bar reads, not in a rotating file on disk.
  console.log(`Pair: ${ex.name} answered - compare the six digits on its screen with the ones in the menu.`);
}

// The user clicked Match. Nothing is compared here: the proof says only that we
// did the same ECDH, and the device commits on ITS OWN tap.
async function pairConfirm() {
  const ex = pairExchange;
  if (!ex) {
    console.log("Pair: PAIRCONFIRM ignored - no exchange is running.");
    return;
  }
  if (!ex.proof) {
    console.log("Pair: PAIRCONFIRM ignored - the device has not answered yet.");
    return;
  }
  pairState = "verifying";
  try {
    await pairWrite(ex.rxChar, `PAIROK ${ex.proof}\n`);
  } catch (err) {
    await pairEnd("failed", err.message, `could not send the proof: ${err.message}`);
    return;
  }
  console.log("Pair: proof sent - now tap CONFIRM on the device to store the key.");
  pairArm(
    Math.max(1000, pairDeadline - Date.now()),
    "the device never confirmed - its CONFIRM button has to be tapped inside the 120s window"
  );
}

// PAIRDONE <hostId> - sent ONLY after the tap on the glass, and it is the only
// thing that makes the derived key a stored pairing on this side too.
async function handlePairDone(id, via, gen) {
  const ex = pairExchange;
  if (!ex) {
    console.log("Pair: PAIRDONE ignored - no exchange is running.");
    return;
  }
  if (!pairReplyAccepted(ex, "PAIRDONE", via, gen)) return;
  if (id && id.toLowerCase() !== hostId.toLowerCase()) {
    console.log(`Pair: PAIRDONE ignored - it names ${id}, not this Mac (${hostId}).`);
    return;
  }
  if (!ex.key) {
    await pairEnd("failed", "PAIRDONE arrived before a key was derived", "PAIRDONE arrived before a key was derived");
    return;
  }
  const name = ex.name;
  // hex, lowercase - the same form PROVISION has always stored, so a wirelessly
  // paired Mac answers prompts through exactly the existing code path.
  const secret = ex.key.toString("hex");
  await rememberDevice(name, secret);
  await pairEnd("done", "", `paired with ${name}. Its key was DERIVED on both sides and never transmitted.`);
}

// PAIRFAIL <reason>
//
// IT CARRIES NO hostId, so the address check handlePairDone makes on its own
// argument has no counterpart here; what CAN be checked is where the line
// arrived, which is the same binding every other reply now gets. That is
// weaker than an address and it is the strongest thing available on this side.
//
// NOTED, NOT FIXED (it is a firmware change): the "the device has no hostId to
// address it with" rationale below is true only of `closed`, which is refused
// before any PAIRREQ is read. Once a PAIRREQ has been ACCEPTED the device knows
// the requesting hostId, so every later failure - a malformed key, a bad proof,
// a CANCEL tap, the window expiring - could carry the trailing `to=<hostId>`
// address that every other device->host line already uses, and would then be
// filtered by lineTargetsUs() before it ever reached here.
async function handlePairFail(reason, via, gen) {
  const ex = pairExchange;
  if (!ex) {
    // `PAIRFAIL closed` is broadcast (the device has no hostId to address it
    // with yet), so one can arrive for somebody else's attempt. Logged, not acted on.
    console.log(`Pair: PAIRFAIL ${reason} ignored - no exchange is running.`);
    return;
  }
  if (!pairReplyAccepted(ex, `PAIRFAIL ${reason || "(no reason)"}`, via, gen)) return;
  await pairEnd("failed", reason || "refused", `the device refused: ${reason || "(no reason given)"}`);
}

// Nothing a pairing handler throws may escape into the command loop's
// "no trigger file" catch, and nothing it throws may leave an exchange open.
async function pairCommand(name, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`Pair: ${name} failed: ${err.message}`);
    if (pairExchange) {
      await pairEnd("failed", err.message, `exchange abandoned after ${name} threw`).catch(() => {});
    } else {
      pairState = "failed";
      pairError = err.message;
    }
  }
}

async function pairCancel() {
  if (pairScanTimer) {
    clearTimeout(pairScanTimer);
    await pairScanFinish();
  }
  const ex = pairExchange;
  if (!ex) {
    if (pairTearingDown) {
      console.log("Pair: nothing to cancel - the last exchange is already closing.");
      return;
    }
    pairState = "idle";
    pairError = "";
    console.log("Pair: nothing to cancel.");
    return;
  }
  // Told, not merely dropped: the device would otherwise hold its window open
  // showing a code for a Mac that has gone away.
  try {
    await pairWrite(ex.rxChar, "PAIRCANCEL\n");
  } catch (err) {
    console.error(`Pair: could not tell the device we cancelled: ${err.message}`);
  }
  await pairEnd("idle", "", "cancelled.");
}

// ---------- Shared tick: compute usage once, send to whichever transports are live ----------
// Belt and braces over the BLE write timeout above. That fix bounds the ONE await
// known to hang; this bounds the whole function, because any future await added
// inside tick() would kill the poller in exactly the same way - silently, with no
// error, no log line, and a device that simply goes stale. A `finally` would not
// help: it runs when a function completes, and the failure mode is one that never
// completes.
//
// The generation counter is what stops the cure being worse than the disease: if
// a stalled tick eventually DOES resume, it must not carry on scheduling
// alongside the replacement the watchdog started, or every stall would
// permanently double the tick rate.
const TICK_WATCHDOG_MS = 30_000;      // 6 missed ticks at POLL_INTERVAL_MS
let tickGeneration = 0;
let lastTickCompleted = Date.now();

// The char/byte invariant is asserted at the point of send (host/wire-ascii.mjs),
// and what it finds is logged on the EDGE rather than per tick: an upstream field
// that skips the transliteration is wrong on EVERY tick, and a line every 5s would
// bury the tick lines it sits between - the same rule ccusage's staleness follows.
// The signature is the offender LIST, so a NEW field appearing says so even while
// an old one is still broken, and the all-clear is worth a line of its own.
let lastWireAsciiSig = "";

async function tick(generation = tickGeneration) {
  try {
    pruneNonces();
    // Heartbeat for the session hook: it only blocks waiting for a remote
    // answer when a display is genuinely connected right now AND the user has
    // opted into device answering (otherwise blocking would hide the Mac's own
    // dialog, which is exactly what mirror mode avoids).
    await track(
      "heartbeat",
      fs
        .writeFile(
          HOST_ALIVE + "." + generation + ".tmp",
          JSON.stringify({
            connected: usbLinks.length > 0 || !!bleCharacteristic,
            remoteAnswer,
            // The Agents switches, so a hook for an agent that is OFF never publishes
            // an ask or waits on the display (remoteState() in the session hook).
            agents: agentSwitches(),
            at: Date.now(),
            // Which process wrote this: the menu bar's Restart is done when it changes,
            // and removeOwnHeartbeat() deletes the file only while it is still ours.
            pid: process.pid,
            ble: bleAdapterState,
            // Which mode THIS process started in (display-mode.mjs). The app compares
            // it with the file to tell a pending switch from an applied one.
            softwareOnly: SOFTWARE_ONLY,
            usageOnly: USAGE_ONLY,
            // `device` = who we're actually talking to (falls back to the choice);
            // `devices`/`selected` let the menu bar render the picker without ever
            // reading the secrets file.
            device: bleDeviceName || primaryUsbName() || selectedDevice || null,
            // Every device this host is actually driving, with the link each is on.
            // The heartbeat's singular `device` is what the menu bar has always
            // drawn and stays as it was; this is the honest plural beside it, so
            // "two boards are connected" is answerable without reading the log.
            links: liveLinks().map((l) => ({ link: l.id, device: l.name || null })),
            selected: selectedDevice || null,
            devices: pairedDevices.map((d) => d.name),
            // The menu-bar picker's icon submenu. `icon` is the fully-resolved
            // value (env beats the picker's file, same as what the device is
            // shown) so the checkmark is right regardless of source; `iconFromEnv`
            // is what makes the picker disable itself and say so, rather than
            // showing a checkmark a click could never move. The menu-bar app
            // can't read the host's launchd environment or the plist itself
            // (that would be a third source of truth), so this heartbeat is the
            // only way it learns either fact.
            icon: currentMacEmoji(),
            iconFromEnv: !!resolveMacEmoji({ env: process.env.DECKHAND_MAC_EMOJI || "", file: "" }),
            // The "Mac Name..." item: the name the device shows, where it came from
            // ("env" makes the item say the environment pins it, as iconFromEnv does),
            // and what "Automatic" would give, so the dialog can name it.
            ...(() => {
              const t = currentMacTag();
              return { macTag: t.tag, macTagSource: t.source, macTagAuto: macTag(hostLabel) };
            })(),
            voice: lastVoice,
            // The pairing dialog's whole state, INCLUDING the code this Mac
            // derived - the menu bar draws it for the user to compare against the
            // device's screen, and never reads the secrets file. It is not secret
            // from the local user, and this file lives in a mode-0700 runtime dir.
            pairing: pairStatus(),
            // ageSec is computed on the way out rather than stored, so a stale
            // reading cannot look fresh just because the heartbeat itself is.
            batt: (() => {
              const b = batteryForHeartbeat();
              return b ? { ...b, ageSec: Math.round((Date.now() - b.at) / 1000) } : null;
            })(),
            // Every device's own reading, so nothing has to infer whose `batt` is
            // whose. `batt` above is one of these, chosen by batteryForHeartbeat().
            batts: [...battByDevice.values()].map((b) => ({
              ...b,
              ageSec: Math.round((Date.now() - b.at) / 1000),
            })),
          })
        )
        .then(() => generation === tickGeneration
          ? fs.rename(HOST_ALIVE + "." + generation + ".tmp", HOST_ALIVE)
          : fs.rm(HOST_ALIVE + "." + generation + ".tmp", { force: true }))
        .catch(() => {}),
    );

    if (generation !== tickGeneration) return;
    const usage = await track("readUsage", readUsage());
    if (generation !== tickGeneration) return;
    // Fired from the tick because readUsage() is what refreshes codexRateLimits, so the
    // staleness it decides on is current. Deliberately NOT awaited: the guards inside
    // bound it to a read per 5m (a turn per 6h), and either takes seconds - awaiting it would
    // put a model call inside the 5s poll loop, which is the stall shape tick() has a
    // watchdog for. Errors are swallowed by the function itself.
    if (agentSwitches().codex) maybeRefreshCodexUsage().catch(() => {});
    // hostId rides along so a device paired with several Macs knows which of
    // its stored keys to sign this prompt's answer with. remoteAnswer tells the
    // device whether its option buttons are live or read-only, so it never
    // offers a control that can't do anything.
    if (!SOFTWARE_ONLY) {
      const hostEmoji = currentMacEmoji();
      const hostTag = currentMacTag().tag;
      // MEASURED, NOT ASSUMED. feedChar() clears its whole buffer past 16000 bytes
      // and the remainder of the line lands in the emptied one, so an over-guard
      // line does not merely fail to arrive - it freezes the screen for as long as
      // the prompt causing it is pending, silently. host/to-ascii.mjs removes the
      // char/byte multiplier that made this reachable with ordinary text; this is
      // the backstop that does not depend on being right about every future field,
      // and it is the only thing that covers a STALE HOOK in ~/.claude still
      // emitting untransliterated text. What it sheds is LOGGED - a silent
      // truncation would be the same class of defect as the freeze.
      //
      // ASCII FIRST, THEN FIT, and that order is load-bearing: transliteration
      // changes the SIZE of the line (a CJK run collapses to one '?', an ellipsis
      // grows to three dots), so fitting before it would measure a line that is not
      // the one being written. asciiFit walks the payload STRUCTURALLY rather than
      // checking a list of field names, because the field nobody remembered to add
      // to the list is precisely the field that skipped the transliteration - which
      // is how ask.voiceText got past every cap assertion in the repo. A violation
      // is REPAIRED so the device can draw and budget for it, except on a field the
      // device SIGNS (ask.voiceText), where repair would let the confirm screen
      // display text that is not what gets signed - that one is SUPPRESSED instead.
      const wire = asciiFit({
        ...usage, hostId, hostTag, ...(acctKey ? { acct: acctKey } : {}), ...(acctTag ? { acctTag } : {}), ...(hostEmoji ? { hostEmoji } : {}), remoteAnswer, voice: lastVoice,
        // rnonce: the credential a RESUME is signed against (see resumeNonce()
        // above). Published unconditionally rather than "only when the device
        // has a transcript open", because this end cannot know that and the
        // device must already hold it when the operator types RESUME - 21 bytes
        // a tick. A device that has never seen one refuses to send by name
        // rather than sending something this Mac would reject.
        rnonce: resumeNonce(),
      });
      if (wire.offenders.length) {
        const sig = wire.offenders.join("|");
        if (sig !== lastWireAsciiSig) {
          lastWireAsciiSig = sig;
          console.log(`Wire: NON-ASCII device-bound text at the boundary - ` +
                      `${describeOffenders(wire.offenders)}. Whatever produces that field is ` +
                      `skipping deviceText()/toAscii(), so its character cap is not a byte cap. ` +
                      `Repaired so the device can draw it, EXCEPT any field the device signs, ` +
                      `which is suppressed instead - see host/wire-ascii.mjs.`);
        }
      } else if (lastWireAsciiSig) {
        lastWireAsciiSig = "";
        console.log("Wire: device-bound text is ASCII again.");
      }
      const fitted = fitPayload(wire.payload);
      const line = fitted.line;
      if (fitted.dropped.length) {
        console.log(`Wire: payload was ${fitted.was} bytes against the device's 16000-byte line ` +
                    `buffer - sent ${fitted.bytes} after dropping ${fitted.dropped.join("; ")}`);
      }
      // ONE COPY PER LIVE LINK. A cabled board 2 has always received the tick
      // twice (its USB cable and its BLE link) and the firmware is built for that;
      // adding board 1 adds one more LINK, not a second copy to anybody.
      await track("broadcast", broadcastToDevices(line));
    }
    if (generation !== tickGeneration) return;
    // Read AFTER the broadcast and kept off `usage`: these never reach the device.
    // Every agent's accounts other than its main one (claude-accounts.mjs's format),
    // for the menu bar app's per-account choices. Codex's are read by readCodexSessions().
    const extraAccts = [
      ...(agentSwitches().claude ? await track("readExtraAccounts", readExtraAccounts()) : []),
      ...(agentSwitches().codex ? codexExtraAccounts : []),
    ];
    if (generation !== tickGeneration) return;
    console.log(
      `5h=${usage.fiveHourPct ?? "?"}% (resets ${usage.fiveHourResetInMin ?? "?"}m) ` +
        `7d=${usage.sevenDayPct ?? "?"}% (resets ${usage.sevenDayResetInMin ?? "?"}m) ` +
        (USAGE_ONLY ? "usageOnly=true " :
          `sessionTok=${usage.sessionTokens} weekTok=${usage.weekAllTokens} ` +
          `weekFableTok=${usage.weekFableTokens} weekFablePct=${usage.weekFablePct ?? "?"} `) +
        `src=${usage.quotaSource} measuredAt=${Date.now()} ` +
        `acct=${acctKey || "?"} ` +
        // qage/cxage are HOW OLD the two quota readings are, in seconds, and they
        // are here for the menu-bar app rather than for a human reading the log:
        // this tick line is the Mac's only view of the numbers, so without them
        // the menu can only show a percentage frozen by a long OAuth back-off as
        // though it were live. The device already gets the same two fields in its
        // payload; publishing them here keeps ONE source for the age instead of
        // letting the Mac re-derive it from a file mtime and drift.
        `qage=${usage.quotaAgeSec ?? "?"} cxage=${usage.cxAgeSec ?? "?"} ` +
        `codex=${usage.cxPct == null ? "?" : `${usage.cxPct}%`}` +
        // Days, or HOURS under a day - the device's own rule (usage.ino's CODEX
        // header). Days alone printed a 300-minute window as `/0d`, which the menu
        // reads as "no window" and so drew Codex with no pace at all.
        `${usage.cxWin ? (usage.cxWin >= 1440 ? `/${Math.round(usage.cxWin / 1440)}d` : `/${Math.round(usage.cxWin / 60)}h`) : ""}` +
        `${usage.cxResetMin == null ? "" : ` (resets ${usage.cxResetMin}m)`} ` +
        // Codex's SECOND window (7 days on a Plus plan), same shape, its own key.
        // Without it the menu had only the 5-hour figure, so the moment that window
        // reset Codex vanished from the bar while a perfectly valid 7-day reading sat
        // unused. Absent entirely when Codex publishes no second window.
        (usage.cxPct2 == null ? "" :
          `codex2=${usage.cxPct2}%${usage.cxWin2 ? (usage.cxWin2 >= 1440 ? `/${Math.round(usage.cxWin2 / 1440)}d` : `/${Math.round(usage.cxWin2 / 60)}h`) : ""}` +
          `${usage.cxResetMin2 == null ? "" : ` (resets ${usage.cxResetMin2}m)`} `) +
        // Gemini usage, one entry per quota GROUP:
        // `gmq=Group|5h:usedPct:resetMin|weekly:usedPct:resetMin;Group2|...`.
        geminiQuotaLine() +
        // Other Claude accounts on this Mac (CLAUDE_CONFIG_DIR), for the menu only:
        // `accts=personal|5h:12:200|7d:30:9000|age:40` - see host/claude-accounts.mjs.
        (profiles.length ? `profiles=${profileStates()} ` : "") +
        (extraAccts.length ? `accts=${formatAccountsField(extraAccts)} ` : "") +
        // The MENU's list (the device's plus Gemini), not usage.sessions: this
        // line is the menu bar's feed, and nothing reads it for the device.
        `sessions(${menuSessions.total})=${JSON.stringify(menuSessions.list)} ` +
        // Every live link by name, not just the transport kinds: "via=usb,ble"
        // read identically whether one board was connected on two transports or
        // two boards were connected on one each, which is exactly the confusion
        // that hid the second board for as long as it did.
        `via=${liveLinks().map((l) => linkLabel(l.id)).join(",") || "none"}`
    );
  } catch (err) {
    console.error("Failed to read usage:", err.message);
  }
  if (generation !== tickGeneration) return;
  lastTickCompleted = Date.now();
  // Only the current generation may reschedule - see the watchdog below.
  setTimeout(() => tick(generation), POLL_INTERVAL_MS);
}

// `lastWatchdogRun` is what tells a hung promise from a sleeping Mac: a stuck
// await leaves this interval running every 5s, while a suspend freezes it for
// as long as the stall. All 14 stalls in the run this was written from were
// sleeps - see watchdog.mjs for the measurement and the one known limitation.
let lastWatchdogRun = null;
setInterval(() => {
  const now = Date.now();
  const verdict = classifyStall({
    now,
    lastTickCompleted,
    lastWatchdogRun,
    thresholdMs: TICK_WATCHDOG_MS,
    intervalMs: POLL_INTERVAL_MS,
  });
  lastWatchdogRun = now;
  if (verdict.verdict === "ok") return;

  console.error(stallMessage(verdict, describePending(tickAwaits.pending(), now)));
  lastTickCompleted = Date.now();   // don't re-fire every interval while it recovers
  // Counted apart so the ledger's "watchdog fires" means HANGS. Folding sleeps
  // in is what made 236 fires look like 236 near-misses.
  if (verdict.hung) watchdogFires++;
  else suspendResumes++;
  // Restart the chain either way. After a suspend the pending setTimeout would
  // fire on its own, but kicking it here closes the window where the heartbeat
  // is stale and the menu bar shows nothing; the orphaned generation cannot
  // reschedule, so at worst this costs one duplicate tick.
  tick(++tickGeneration);           // orphans the stuck chain: its generation is now stale
}, POLL_INTERVAL_MS);

setInterval(async () => {
  try {
    const command = (await fs.readFile(COMMAND_TRIGGER_PATH, "utf8")).trim();
    await fs.rm(COMMAND_TRIGGER_PATH, { force: true });
    if (!command) return;
    // FORGET is a host-side command (from the menu-bar app), not forwarded to
    // the device: drop the BLE pin so we re-pair to whatever device is next
    // plugged in over USB (its HELLO re-pins us). The device keeps its own
    // secret until a new Mac re-provisions it; use the device's "Reset pairing"
    // button to wipe that side.
    // SELECT <name> — choose which remembered device to talk to. "SELECT" with
    // no name (or "SELECT auto") goes back to "any remembered device".
    // REMOTE on|off — may the device DECIDE prompts, or only display them?
    // Host-side only (the device learns it from the payload flag). "off" is
    // mirror mode: the hook never blocks, so the Mac keeps its own dialog.
    if (command === "REMOTE" || command.startsWith("REMOTE ")) {
      const arg = command.slice(6).trim().toLowerCase();
      const want = arg === "on" ? true : arg === "off" ? false : !remoteAnswer;
      if (want !== remoteAnswer) {
        remoteAnswer = want;
        await savePairing();
      }
      console.log(
        remoteAnswer
          ? "Remote answering ON - device and Mac both live; first answer wins."
          : "Remote answering OFF - the device mirrors prompts read-only; the Mac decides them."
      );
      return;
    }
    // ---- wireless pairing, host-side only and never forwarded ----
    // PAIRSCAN lists nearby devices; PAIRSTART <name> runs the exchange;
    // PAIRCONFIRM is the user clicking Match (the device still needs its own
    // CONFIRM tap); PAIRCANCEL abandons it. Each awaits nothing unbounded and
    // each failure path names its cause - a pairing that silently stops is the
    // worst outcome available here.
    // Each is run through pairCommand(), because THIS loop's outer catch is a
    // bare `catch {}` meaning "no trigger file waiting" - anything a pairing
    // handler threw would vanish into it, and a pairing that silently stops is
    // exactly the outcome this feature must not have.
    // Software-only mode never started noble, so a pairing command would ask an
    // adapter nobody initialised. Refused BY NAME, into the pairing block too, so
    // the Pair window says why rather than waiting on a scan that never runs.
    if (SOFTWARE_ONLY && (command === "PAIRSCAN" || command.startsWith("PAIRSTART"))) {
      pairState = "failed";
      pairError = SOFTWARE_ONLY_PAIR_REFUSAL;
      console.error(`Pair: ${command.split(" ")[0]} refused - ${SOFTWARE_ONLY_PAIR_REFUSAL}`);
      return;
    }
    if (command === "PAIRSCAN") return pairCommand("PAIRSCAN", () => pairScanStart());
    if (command === "PAIRSTART" || command.startsWith("PAIRSTART "))
      return pairCommand("PAIRSTART", () => pairStart(command.slice(9).trim()));
    if (command === "PAIRCONFIRM") return pairCommand("PAIRCONFIRM", () => pairConfirm());
    if (command === "PAIRCANCEL") return pairCommand("PAIRCANCEL", () => pairCancel());
    if (command === "SELECT" || command.startsWith("SELECT ")) {
      const want = command.slice(6).trim();
      if (!want || want.toLowerCase() === "auto") {
        selectedDevice = "";
        await savePairing();
        console.log("Auth: selection cleared - will talk to any remembered device.");
        await rescanBle("selection cleared");
      } else if (!deviceEntry(want)) {
        console.error(`Auth: SELECT ${want} ignored - not a remembered device.`);
      } else if (want !== selectedDevice) {
        selectedDevice = want;
        await savePairing();
        console.log(`Auth: selected ${want}.`);
        await rescanBle(`switching to ${want}`);
      }
      return;
    }
    // FORGET [name] — drop one pairing (its key with it). With no name, forget
    // whichever device is current. The device keeps its own copy until a new Mac
    // re-provisions it or you use its own "Reset pairing" button.
    if (command === "FORGET" || command.startsWith("FORGET ")) {
      const want = command.slice(6).trim() || bleDeviceName || primaryUsbName() || selectedDevice;
      if (!want) {
        console.log("Auth: FORGET ignored - no device to forget.");
        return;
      }
      const before = pairedDevices.length;
      pairedDevices = pairedDevices.filter((d) => d.name !== want);
      if (pairedDevices.length === before) {
        console.error(`Auth: FORGET ${want} ignored - not a remembered device.`);
        return;
      }
      if (selectedDevice === want) selectedDevice = "";
      await savePairing();
      console.log(`Auth: forgot ${want} (its key is gone); re-pairs on its next USB HELLO.`);
      if (bleDeviceName === want) await rescanBle(`forgot ${want}`);
      return;
    }
    // EMOJI <name> — set this Mac's icon (from the menu-bar app). Host-side only, like
    // FORGET: the device learns the icon from the payload's hostEmoji field, not from a
    // command.
    if (command.startsWith("EMOJI ")) {
      const want = resolveMacEmoji({ env: "", file: command.slice(6) });
      if (!want) {
        console.error(`Icon: EMOJI ignored - "${command.slice(6).trim()}" is not a known icon name.`);
        return;
      }
      let saved = true;
      await fs.writeFile(MAC_EMOJI_FILE, want).catch((err) => {
        saved = false;
        console.error(`Icon: could not save: ${err.message}`);
      });
      if (saved) {
        // Truthiness of DECKHAND_MAC_EMOJI is NOT the right test here: currentMacEmoji()
        // only lets the env var override when it resolves to a VALID name. A truthy-but-
        // invalid env (a typo'd name) does not override anything - the file wins on the
        // next tick - so claiming an override in that case tells the user their click had
        // no effect when it did. Route through the same resolver so the message can never
        // disagree with what actually displays.
        const envOverrides = !!resolveMacEmoji({ env: process.env.DECKHAND_MAC_EMOJI || "", file: "" });
        console.log(`Icon: this Mac is now ${want}${envOverrides ? " (but DECKHAND_MAC_EMOJI overrides it)" : ""}.`);
      }
      return;
    }
    // MACTAG <name> - this Mac's name on the device (from the menu-bar app). Host-side
    // only, like EMOJI: the device learns it from the payload's hostTag, so the next
    // tick carries it. A bare MACTAG clears it back to the hostname's automatic tag;
    // a name with nothing left after sanitising is REFUSED, not taken as a clear - a
    // typo must never silently undo a name the person chose.
    if (command === "MACTAG" || command.startsWith("MACTAG ")) {
      const raw = command.slice(6).trim();
      const want = macTag("", raw);
      if (raw && !want) {
        console.error(`Name: MACTAG ignored - "${raw}" has no letters or digits to keep.`);
        return;
      }
      let saved = true;
      const write = want ? fs.writeFile(MAC_TAG_FILE, want) : fs.rm(MAC_TAG_FILE, { force: true });
      await write.catch((err) => {
        saved = false;
        console.error(`Name: could not save: ${err.message}`);
      });
      if (saved) {
        const now = currentMacTag();
        const pinned = now.source === "env" ? " (but DECKHAND_MAC_TAG overrides it)" : "";
        console.log(want
          ? `Name: this Mac is now "${want}" on the device${pinned}.`
          : `Name: cleared - this Mac is "${macTag(hostLabel)}" again, from its hostname${pinned}.`);
      }
      return;
    }
    // FANNED OUT TO EVERY DEVICE, one copy per link. The duplication a cabled
    // device already sees (USB and BLE) is unchanged and is what KBTEST,
    // KBPROBE, KBBUBBLE and POWERPROBE dedupe against on the device; what is new
    // is that a SECOND BOARD gets the command at all instead of silently
    // missing it. Two boards on two cables is two copies total, one each - not
    // four - because the fan-out is per link, never per device times transports.
    const targets = liveLinks().map((l) => linkLabel(l.id));
    console.log(`Sending command to ${targets.length} link(s) [${targets.join(", ")}]: ${command}`);
    await broadcastToDevices(command + "\n");
  } catch {
    // no trigger file waiting, nothing to do
  }
}, SOFTWARE_ONLY ? POLL_INTERVAL_MS : 500);

await loadPairing();
console.log(
  `Auth: ${pairedDevices.length} paired device(s)${
    pairedDevices.length ? `: ${pairedDevices.map((d) => d.name).join(", ")}` : ""
  }.`
);
if (selectedDevice) console.log(`Auth: BLE pinned to ${selectedDevice}.`);
else if (pairedDevices.length) console.log("Auth: no device selected - will take any remembered one.");
console.log(
  remoteAnswer
    ? "Prompts: answerable on the device AND on the Mac (first answer wins)."
    : "Prompts: mirror only (shown on the device, decided on the Mac)."
);
if (SOFTWARE_ONLY) {
  console.log(
    `Mode: software only (${DISPLAY_FILE} says {"display":false}) - no USB port is opened and ` +
      `Bluetooth is not started. ` +
      (USAGE_ONLY ? "Usage only, without sessions or token counts. " : "Sessions and usage are on. ") +
      `Settings > General > Deckhand Display turns the display back on.`
  );
} else {
  connectUsb();
  startBle();
}
// Kick the poller; it self-throttles on the persisted back-off AND last-attempt
// state, so a restart never bursts the endpoint's rate limiter even with a
// stale cache - no need to compute a startup delay here anymore.
console.log(
  VOICE_DELIVERY === "dispatch"
    ? "Voice: dictation will RUN HEADLESSLY (claude -p --resume). Set DECKHAND_VOICE_DELIVERY=clipboard to hand it to you instead."
    : VOICE_DELIVERY === "clipboard"
      ? "Voice: dictation goes to the CLIPBOARD + a notification; paste it yourself. Unset DECKHAND_VOICE_DELIVERY to post into the live session instead."
      : VOICE_DELIVERY === "inbox"
        ? "Voice: dictation is POSTED INTO THE LIVE SESSION IMMEDIATELY, with nothing between the microphone and Claude. Unset DECKHAND_VOICE_DELIVERY for a reviewable draft instead."
        : "Voice: dictation becomes a DRAFT on the device - read it, fix it, tap SEND. Nothing reaches Claude until you do. Set DECKHAND_VOICE_DELIVERY=inbox for the old post-immediately behaviour."
);
// AN UNRECOGNISED VALUE IS NOT SILENTLY THE DEFAULT. Every other knob in this file
// that falls back says so by name (see DECKHAND_INBOX_PRIORITY), because a mode that
// quietly does something other than what the environment asked for is worse than one
// that refuses. `draft` is what an unset variable resolves to and is the safe end of
// the range, so the fallback itself is not dangerous - being unable to tell a typo
// from a default is.
if (process.env.DECKHAND_VOICE_DELIVERY &&
    !["draft", "inbox", "clipboard", "dispatch"].includes(VOICE_DELIVERY)) {
  console.log(
    `Voice: DECKHAND_VOICE_DELIVERY="${process.env.DECKHAND_VOICE_DELIVERY}" is not one of ` +
      `draft/inbox/clipboard/dispatch - using draft (the default).`
  );
}
// SAID AT BOOT, the way the voice modes above are, and THREE-WAY rather than
// two: unset, set to something valid, and set to something that is not. The
// third is the one that has to be loud - a typo resolves to the same "next" as
// unset, so without this line a user who set DECKHAND_INBOX_PRIORITY=noew has no
// way at all to learn that nothing they did took effect.
console.log(
  !INBOX_PRIORITY_ENV_RAW
    ? `Inbox: device messages queue at "${INBOX_PRIORITY_DEFAULT}" (behind the turn Claude is in). ` +
        `Set DECKHAND_INBOX_PRIORITY=${INBOX_PRIORITIES.join("|")} to change it.`
    : INBOX_PRIORITY_ENV
      ? `Inbox: DECKHAND_INBOX_PRIORITY=${INBOX_PRIORITY_ENV} - device messages queue at "${INBOX_PRIORITY_ENV}"` +
          `${INBOX_PRIORITY_ENV === "now" ? " and INTERRUPT the turn in progress" : ""}.`
      : `Inbox: DECKHAND_INBOX_PRIORITY=${JSON.stringify(INBOX_PRIORITY_ENV_RAW)} is not one of ` +
          `${INBOX_PRIORITIES.join("|")} - IGNORED, falling back to "${INBOX_PRIORITY_DEFAULT}". ` +
          `It is refused here rather than passed on: the receiver would silently do the same, ` +
          `and a knob that quietly does nothing is worse than one that says it did nothing.`
);
// Checked at STARTUP, not only on first use. The old behaviour accepted a capture, spent
// the transfer, and failed at the end - so a missing dependency presented as "dictation
// is broken" rather than as something to install.
{
  const miss = voiceMissing();
  console.log(
    miss
      ? `Voice: DICTATION DISABLED - ${miss}. Run host/install-voice.sh to fix it.`
      : "Voice: whisper ready."
  );
}
setTimeout(pollOauthUsage, 0);
extraTimer = setTimeout(pollExtraAccounts, EXTRA_ACCOUNTS_FIRST_DELAY_MS);
// Its own schedule, independent of pollOauthUsage's back-off (which can return early for 15 minutes).
// The FIRST read is the startup line below, not here: it has to finish before tick() runs.
setInterval(refreshAccountKey, OAUTH_POLL_INTERVAL_MS);
// Prune once at startup too: captures accumulate across runs, and a host that is only
// restarted occasionally would otherwise never clear anything left by the previous one.
pruneAudioCaptures().catch(() => {});
recordRunStart();
// The first tick waits for the account key. Started unawaited, the read raced the
// first tick and lost, so the first payload went out with no `acct` - and board 2
// then keyed this Mac '@hostId' for one tick: a different account, which reset that
// account's history ring and dropped a selection held on it. refreshAccountKey()
// never rejects (it catches everything), and finally() runs tick() either way; a read
// that never settled would be the watchdog's to restart, exactly like a stuck tick.
refreshAccountKey().finally(tick);
