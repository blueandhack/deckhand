// More than one Claude account on ONE Mac.
//
// Claude Code keeps a second account in a second config dir: `CLAUDE_CONFIG_DIR=
// ~/.claude-personal claude`. That dir has its own `.claude.json` and its own Keychain
// item, `Claude Code-credentials-<first 8 hex of sha256(absolute dir path)>` (verified
// on this Mac 2026-12-11: ~/.claude-personal -> c681a991). The host has only ever
// polled the default item, so a second account's quota was invisible.
//
// This module is the pure half: which dirs are accounts, what they are called, and how
// their readings ride the tick line for the menu-bar app (`accts=`). The polling lives
// in index.mjs beside the default account's, because it shares that code's token
// refresh. Extra accounts go to the MENU ONLY - the device's payload is untouched: the
// firmware's account model is one account per link (usage.ino), so a second account
// from one Mac has nowhere to land on the glass yet.
import crypto from "node:crypto";
import path from "node:path";

export const KEYCHAIN_PREFIX = "Claude Code-credentials";

// The suffix Claude Code itself puts on a non-default config dir's Keychain item, and
// the one deckhand-statusline.mjs puts on that dir's rate-limit cache file.
export function configDirTag(absDir) {
  return crypto.createHash("sha256").update(absDir).digest("hex").slice(0, 8);
}

// What the menu calls an account: the dir's own name, less the `.claude-` everyone
// prefixes it with ("~/.claude-personal" -> "personal"). Restricted to characters the
// tick-line field cannot be confused by (`|`, `;`, `:` and spaces delimit it).
export function accountLabel(absDir) {
  const base = path.basename(absDir).replace(/^\.claude[-_.]?/, "").replace(/^\./, "");
  const clean = base.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16);
  return clean || "account";
}

// Which config dirs to treat as accounts. DECKHAND_CLAUDE_CONFIG_DIRS (colon-separated,
// `~` allowed) wins outright - for a dir not named `.claude-*`, or to leave one out.
// Otherwise every `~/.claude-*` directory holding a `.claude.json`, which is what
// Claude Code writes on first run in a config dir. The default dir is never in the
// list: it is the main account, polled as it always was.
export function discoverConfigDirs({ home, envList, homeEntries, hasClaudeJson }) {
  const defaultDir = path.join(home, ".claude");
  let dirs;
  if (envList && envList.trim()) {
    dirs = envList.split(":").map((d) => d.trim()).filter(Boolean)
      .map((d) => path.resolve(d.replace(/^~(?=$|\/)/, home)));
  } else {
    dirs = homeEntries.filter((n) => /^\.claude-[^/]+$/.test(n)).sort()
      .map((n) => path.join(home, n)).filter((d) => hasClaudeJson(d));
  }
  const seen = new Set();
  const out = [];
  for (const dir of dirs) {
    if (dir === defaultDir || seen.has(dir)) continue;
    seen.add(dir);
    const tag = configDirTag(dir);
    out.push({ dir, tag, label: accountLabel(dir), service: `${KEYCHAIN_PREFIX}-${tag}` });
  }
  // Two dirs with one label ("~/a/.claude-x" via the env list) get their tags appended,
  // so the menu never shows two rows it cannot tell apart.
  // Counted BEFORE any rename: renaming in the same pass made the last of a pair unique
  // again, so it kept the bare label (caught by claude-accounts-check.mjs B6).
  const count = new Map();
  for (const a of out) count.set(a.label, (count.get(a.label) ?? 0) + 1);
  for (const a of out) if (count.get(a.label) > 1) a.label = `${a.label}-${a.tag.slice(0, 4)}`;
  return out;
}

// `accts=personal|5h:12:200|7d:30:9000|age:40;work|5h:?:?|7d:5:100|age:?`
// One entry per extra account, in discovery order. `?` is unknown - never 0, because
// an absent number is not a measurement (the same rule as gmq=).
export function formatAccountsField(readings) {
  const n = (v) => (v == null || !Number.isFinite(v) ? "?" : String(Math.round(v)));
  return readings.map((r) =>
    `${r.label}|5h:${n(r.fiveHourPct)}:${n(r.fiveHourResetInMin)}|7d:${n(r.sevenDayPct)}:${n(r.sevenDayResetInMin)}|age:${n(r.ageSec)}`
  ).join(";");
}
