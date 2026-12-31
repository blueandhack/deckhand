// SOFTWARE ONLY: Deckhand with no display at all (asked for 2026-12-21: "a new mode,
// will not show waiting for a display, so software only").
//
// One small file, ~/.claude/deckhand-display.json, `{"display":false}`. The MENU-BAR
// APP WRITES IT (Settings > General, or the first-run window's "Use Without a
// Display") and the host reads it ONCE, AT STARTUP. In software-only mode the host:
//   - never lists or opens a USB serial port. That matters beyond saving a scan
//     every 3 seconds: listUsbCandidates() matches any CH340 or Espressif port, so
//     a host with no Deckhand would open SOMEONE ELSE'S ESP32 dev board, and on
//     board 1's CH340 an open can pulse its reset line.
//   - never starts noble. noble initialises its CoreBluetooth binding on the first
//     `stateChange` listener (startBle()) or scan, so not calling startBle() means
//     Bluetooth is never touched - no permission prompt, no radio scan.
//   - refuses PAIRSCAN / PAIRSTART BY NAME, since both need the radio.
// With "usageOnly":true as well, skip session and device-only work. Older
// hosts still see display:false, so downgrading never turns hardware on.
//
// READ AT STARTUP, NOT EVERY TICK, unlike deckhand-agents.json: going software-only
// at run time would mean tearing down live USB and BLE links, and coming back would
// mean starting noble mid-run - two paths that would exist for this switch alone.
// The app restarts the host when the switch changes instead (it already has a
// Restart that waits for a fresh pid), and the heartbeat's `softwareOnly` says which
// mode the RUNNING host is in, so a file changed behind a host's back shows.
//
// ABSENT OR MALFORMED MEANS A DISPLAY - the behaviour of every Deckhand before this
// file existed. Only a literal `false` turns the display off, so a typo or a file
// from a future build can never quietly stop the host looking for a board.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DISPLAY_FILE = path.join(os.homedir(), ".claude", "deckhand-display.json");

const withDisplay = { softwareOnly: false, usageOnly: false };

export function parseDisplayMode(text) {
  try {
    const o = JSON.parse(text);
    if (o?.display === false) return { softwareOnly: true, usageOnly: o.usageOnly === true };
  } catch {}
  return withDisplay;
}

export function readDisplayMode(file = DISPLAY_FILE) {
  try {
    return parseDisplayMode(readFileSync(file, "utf8"));
  } catch {
    return withDisplay;
  }
}

// The refusal a pairing command gets in software-only mode. One string so the log
// line and the pairing block's error (which the Pair window shows) say the same.
export const SOFTWARE_ONLY_PAIR_REFUSAL =
  "Deckhand is in software-only mode, so it does not use Bluetooth. " +
  "Choose Deckhand Display in Settings > General first.";
