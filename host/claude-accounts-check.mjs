#!/usr/bin/env node
// Extra Claude accounts on one Mac (CLAUDE_CONFIG_DIR), for the menu-bar app.
// See host/claude-accounts.mjs.
//
// Behaviour half: the real module, imported. Structural half: host/index.mjs's own text -
// the tick line carries `accts=`, and the extra accounts are read only AFTER the device
// broadcast, so they cannot leak into the payload of a device that has nowhere to put them.
//
//   node host/claude-accounts-check.mjs
//   node host/claude-accounts-check.mjs --selftest   (moves the read before the broadcast; must FAIL)
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { accountLabel, configDirTag, discoverConfigDirs, formatAccountsField, KEYCHAIN_PREFIX } from "./claude-accounts.mjs";

const SELFTEST = process.argv.includes("--selftest");
let pass = 0;
const fails = [];
const ok = (c, w) => (c ? pass++ : fails.push(w));

const home = "/Users/x";
const has = new Set(["/Users/x/.claude-personal", "/Users/x/.claude-work"]);
const disc = (envList, entries = [".claude", ".claude-personal", ".claude-work", ".claude-empty", ".claude.json", "Projects"]) =>
  discoverConfigDirs({ home, envList, homeEntries: entries, hasClaudeJson: (d) => has.has(d) });

// Discovery.
let d = disc("");
ok(d.map((a) => a.label).join(",") === "personal,work", `B1 ~/.claude-* with a .claude.json are accounts, sorted (got ${d.map((a) => a.label)})`);
ok(!d.some((a) => a.dir === "/Users/x/.claude"), "B2 the default dir is never an extra account");
ok(!d.some((a) => a.label === "empty"), "B3 a ~/.claude-* with no .claude.json is not an account");
ok(d[0].service === `${KEYCHAIN_PREFIX}-${crypto.createHash("sha256").update("/Users/x/.claude-personal").digest("hex").slice(0, 8)}`,
  "B4 the Keychain service is the prefix plus sha256(absolute dir)[:8]");
d = disc("~/alt/claude-b:/Users/x/.claude:/opt/acct/.claude-work");
ok(d.map((a) => a.dir).join(",") === "/Users/x/alt/claude-b,/opt/acct/.claude-work", "B5 DECKHAND_CLAUDE_CONFIG_DIRS overrides, ~ expands, the default dir is dropped");
d = disc("/a/.claude-x:/b/.claude-x");
ok(d[0].label !== d[1].label && d.every((a) => a.label.startsWith("x-")), `B6 two dirs with one label are told apart (got ${d.map((a) => a.label)})`);

// Labels cannot break the field.
ok(accountLabel("/Users/x/.claude-personal") === "personal", "L1 .claude-personal -> personal");
ok(accountLabel("/Users/x/my claude|;:dir") === "myclaudedir", "L2 delimiters and spaces are stripped");
ok(accountLabel("/Users/x/.claude-") === "account", "L3 an empty name falls back to 'account'");
ok(accountLabel("/Users/x/.claude-abcdefghijklmnopqrstu").length === 16, "L4 capped at 16");

// The field.
const f = formatAccountsField([
  { agent: "claude", key: "c681a991", label: "personal", ageSec: 40,
    windows: [{ min: 300, pct: 12.4, resetMin: 200 }, { min: 10080, pct: 30, resetMin: 9000 }] },
  { agent: "codex", key: "1f2e3d4c", label: "work", ageSec: null,
    windows: [{ min: 300, pct: null, resetMin: null }, { min: 10080, pct: 0, resetMin: 100 }] },
]);
ok(f === "claude/c681a991/personal|300:12:200|10080:30:9000|age:40;codex/1f2e3d4c/work|300:?:?|10080:0:100|age:?",
  `F1 the field's exact shape (got ${f})`);
const evil = formatAccountsField([{ agent: "Co dex", key: "a/b;c", label: "x|y:z w", windows: [], ageSec: 1 }]);
ok(evil === "odex/abc/xyzw|age:1", `F3 no field can carry a delimiter (got ${evil})`);
ok(!/\s/.test(f), "F2 the field holds no whitespace (the menu reads it up to the next space)");

// The tag is the statusLine's tag: same function of the same path. Read out of the
// statusLine's own source so a change to either side fails here.
const sl = fs.readFileSync(path.join(import.meta.dirname, "..", "claude-hooks", "deckhand-statusline.mjs"), "utf8");
ok(/createHash\("sha256"\)\.update\(dir\)\.digest\("hex"\)\.slice\(0, 8\)/.test(sl) && configDirTag("/p") ===
  crypto.createHash("sha256").update("/p").digest("hex").slice(0, 8), "T1 the statusLine's cache suffix and configDirTag() are one rule");

// Against this Mac's Keychain where it can be: names only, no secret read.
const real = path.join(os.homedir(), ".claude-personal");
const dump = spawnSync("security", ["dump-keychain"], { encoding: "utf8" }).stdout || "";
if (fs.existsSync(path.join(real, ".claude.json")) && dump.includes(`"${KEYCHAIN_PREFIX}-`)) {
  const live = discoverConfigDirs({ home: os.homedir(), envList: "", homeEntries: fs.readdirSync(os.homedir()),
    hasClaudeJson: (x) => fs.existsSync(path.join(x, ".claude.json")) });
  const mine = live.find((a) => a.dir === real);
  ok(mine && dump.includes(`"${mine.service}"`), `K this Mac's ${real} maps to a Keychain item that exists (${mine?.service})`);
}

// Structural half.
let idx = fs.readFileSync(path.join(import.meta.dirname, "index.mjs"), "utf8");
if (SELFTEST) {
  // The fault: the extra accounts read BEFORE the device's line is built.
  idx = idx.replace('const wire = ', 'const extraAccts = await readExtraAccounts();\n    const wire = ');
}
const sfails = [];
const sok = (c, w) => (c ? null : sfails.push(w));
const bcast = idx.indexOf('await track("broadcast", broadcastToDevices(line));');
const reads = [...idx.matchAll(/readExtraAccounts\(\)/g)].map((m) => m.index).filter((i) => !idx.slice(i - 30, i).includes("function"));
sok(bcast > 0, "S1 the tick's broadcast line is where this checker expects it");
sok(reads.length === 1 && reads[0] > bcast, `S2 readExtraAccounts() is called once, AFTER the device broadcast (calls at ${reads}, broadcast at ${bcast})`);
sok(/\(extraAccts\.length \? `accts=\$\{formatAccountsField\(extraAccts\)\} ` : ""\)/.test(idx), "S3 the tick line carries accts=formatAccountsField(...)");
sok(!/\.\.\.\s*extraAccts|extraAccts\s*[,}]\s*$/m.test(idx.slice(0, bcast)), "S4 extraAccts is not spread into anything before the broadcast");
sok(/setTimeout\(pollExtraAccounts, EXTRA_ACCOUNTS_FIRST_DELAY_MS\)/.test(idx), "S5 the extra-account poller is started");
const cx = [...idx.matchAll(/\bcodexExtraAccounts\b/g)].map((m) => m.index);
const extraDecl = idx.indexOf("const extraAccts = [");
sok(extraDecl > bcast && idx.slice(extraDecl, extraDecl + 400).includes("codexExtraAccounts"),
  "S6 Codex's other accounts join extraAccts, after the broadcast");
sok(!cx.some((i) => i > idx.indexOf("async function readUsage") && i < bcast && !idx.slice(i - 200, i).includes("agents.codex) {")),
  "S7 codexExtraAccounts is not read into the device payload");

if (SELFTEST) {
  if (sfails.length) {
    console.log(`selftest OK: the moved read was caught (${sfails[0]})`);
    process.exit(0);
  }
  console.error("selftest FAILED: extra accounts were read before the broadcast and nothing noticed");
  process.exit(1);
}
for (const x of [...fails, ...sfails]) console.error(`FAIL ${x}`);
console.log(`behaviour: ${pass} passed, ${fails.length} failed; structural: ${7 - sfails.length} passed, ${sfails.length} failed`);
process.exit(fails.length || sfails.length ? 1 : 0);
