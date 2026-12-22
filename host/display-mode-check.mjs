#!/usr/bin/env node
// SOFTWARE-ONLY MODE: with ~/.claude/deckhand-display.json saying {"display":false},
// does the host leave USB and Bluetooth alone? See host/display-mode.mjs.
//
// Two halves, reported separately: behaviour (the real parser, imported, and a real
// file in a temp dir) and STRUCTURE (host/index.mjs's own text, each rule bound to
// the FUNCTION BODY it lives in - a guard sitting next door does not count).
//
//   node host/display-mode-check.mjs
//   node host/display-mode-check.mjs --selftest         (drops the BLE scan guard; must FAIL)
//   node host/display-mode-check.mjs --selftest-start   (starts both transports unconditionally; must FAIL)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSoftwareOnly, readSoftwareOnly, SOFTWARE_ONLY_PAIR_REFUSAL } from "./display-mode.mjs";

const SELFTEST = process.argv.includes("--selftest");
const SELFTEST_START = process.argv.includes("--selftest-start");
let pass = 0;
const fails = [];
const ok = (c, w) => (c ? pass++ : fails.push(w));

// ---- behaviour ----
ok(parseSoftwareOnly('{"display":false}') === true, "B1 {\"display\":false} is software only");
ok(parseSoftwareOnly('{"display":true}') === false, "B2 {\"display\":true} is a display");
ok(parseSoftwareOnly("{}") === false, "B3 a file without the key is a display (the old behaviour)");
ok(parseSoftwareOnly("not json") === false, "B4 a malformed file is a display");
ok(parseSoftwareOnly('{"display":"false"}') === false, "B5 only a literal false turns it off - the STRING \"false\" does not");
ok(parseSoftwareOnly('{"display":0}') === false, "B6 0 is not false");
ok(parseSoftwareOnly("[false]") === false && parseSoftwareOnly("null") === false, "B7 an array or null is a display");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deckhand-display-"));
try {
  const f = path.join(dir, "deckhand-display.json");
  ok(readSoftwareOnly(f) === false, "B8 no file at all is a display");
  fs.writeFileSync(f, '{"display":false}');
  ok(readSoftwareOnly(f) === true, "B9 the file the app writes is read as software only");
  fs.writeFileSync(f, '{"display":true}');
  ok(readSoftwareOnly(f) === false, "B10 switched back, it is a display again");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
ok(/Settings > General/.test(SOFTWARE_ONLY_PAIR_REFUSAL) && SOFTWARE_ONLY_PAIR_REFUSAL.length < 200,
  "B11 the pairing refusal names where to turn the display back on");

// ---- structure: host/index.mjs ----
let idx = fs.readFileSync(path.join(import.meta.dirname, "index.mjs"), "utf8");
if (SELFTEST) idx = idx.replace("  if (SOFTWARE_ONLY) return;\n  console.log(\"BLE: scanning", "  console.log(\"BLE: scanning");
if (SELFTEST_START) idx = idx.replace(/if \(SOFTWARE_ONLY\) \{\n  console\.log\(\n    `Mode: software only/, "connectUsb();\nstartBle();\nif (SOFTWARE_ONLY) {\n  console.log(\n    `Mode: software only");
const sfails = [];
let spass = 0;
const sok = (c, w) => (c ? spass++ : sfails.push(w));
const fnBody = (sig) => {
  const i = idx.indexOf(sig);
  if (i < 0) return "";
  const j = idx.indexOf("\n}\n", i);
  return j < 0 ? "" : idx.slice(i, j);
};
const before = (body, a, b) => body.indexOf(a) >= 0 && body.indexOf(b) >= 0 && body.indexOf(a) < body.indexOf(b);

sok(/^import \{ readSoftwareOnly, [^}]*\} from "\.\/display-mode\.mjs";$/m.test(idx), "S1 index.mjs imports readSoftwareOnly");
sok(/^const SOFTWARE_ONLY = readSoftwareOnly\(\);$/m.test(idx), "S2 SOFTWARE_ONLY is read from the file, once, at module level");
const scan = fnBody("function startBleScan(");
sok(before(scan, "if (SOFTWARE_ONLY) return;", "noble.startScanningAsync"),
  "S3 startBleScan() returns in software-only mode BEFORE it starts a noble scan");
const usb = fnBody("async function scanUsbPorts(");
sok(before(usb, "if (SOFTWARE_ONLY) return;", "listUsbCandidates()"),
  "S4 scanUsbPorts() returns in software-only mode BEFORE it lists a port");
// The startup block: connectUsb() and startBle() exist ONLY inside the else of the
// software-only test. Counted over the whole file at top level (column 0 or the
// else's two-space indent), so a second unguarded call anywhere fails too.
const start = idx.match(/\nif \(SOFTWARE_ONLY\) \{\n[\s\S]*?\n\} else \{\n  connectUsb\(\);\n  startBle\(\);\n\}\n/);
sok(!!start, "S5 startup calls connectUsb() and startBle() only in the else of if (SOFTWARE_ONLY)");
const bareCalls = [...idx.matchAll(/^\s*(?:await )?(connectUsb|startBle)\(\);$/gm)].length;
sok(bareCalls === 2, `S6 connectUsb() and startBle() are each called exactly once (found ${bareCalls} call(s))`);
const hb = fnBody("async function tick(");
sok(/softwareOnly: SOFTWARE_ONLY,/.test(hb), "S7 the heartbeat says which mode the running host started in");
sok(before(idx, "if (SOFTWARE_ONLY && (command === \"PAIRSCAN\" || command.startsWith(\"PAIRSTART\")))",
  'if (command === "PAIRSCAN") return pairCommand("PAIRSCAN"'),
  "S8 PAIRSCAN/PAIRSTART are refused by name in software-only mode, before they reach noble");

if (SELFTEST || SELFTEST_START) {
  if (sfails.length) {
    console.log(`selftest OK: the fault was caught (${sfails[0]})`);
    process.exit(0);
  }
  console.error("selftest FAILED: the host would touch a transport in software-only mode and nothing noticed");
  process.exit(1);
}
for (const x of [...fails, ...sfails]) console.error(`FAIL ${x}`);
console.log(`behaviour: ${pass} passed, ${fails.length} failed; structural: ${spass} passed, ${sfails.length} failed`);
process.exit(fails.length || sfails.length ? 1 : 0);
