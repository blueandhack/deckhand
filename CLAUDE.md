# CLAUDE.md

Guidance for Claude Code (claude.ai/code) working in this repository.

**This file is the RULES. The detail lives in [`docs/reference/`](docs/reference/), and the
index at the bottom says which file to read before touching what.** It used to be 6,600 lines
and was loaded into context on every session, most of it narrative about features nobody was
working on. What stayed here is what causes real damage if an agent does not know it.

## What Deckhand is

A three-part system. The interesting behaviour only makes sense once you see the data flow:

```
Claude Code hooks (ANY surface: terminal, desktop app, VS Code) + statusLine (terminal only)
        |
        v
~/.claude/deckhand-statusline.mjs, ~/.claude/deckhand-session-hook.mjs   (live OUTSIDE this repo)
        |  write to
        v
~/.claude/deckhand-rate-limits.json, ~/.claude/deckhand-sessions/*.json
        |  read every 5s by                       Anthropic OAuth usage endpoint
        v                                          (polled every 5 min) |
host/index.mjs  <----------------------------------------------------- +
        |
        --(USB serial AND/OR BLE, JSON lines)-->  deckhand_display.ino
```

USB and BLE are **independent, not fallbacks**: both are normally live at once and the host
writes the same payload to whichever are connected. **"The USB link" is plural** - every
matching port is opened as its own link, so two boards can be driven at once, and the tick's
`via=` names each link (`via=usb:Deckhand-C114,usb:Deckhand-0528,ble`) because `via=usb,ble`
read identically whether that was one board on two transports or two boards on one each.
See [`docs/reference/host-runtime.md`](docs/reference/host-runtime.md).

## THERE ARE TWO BOARDS

Which one a build targets is decided by the **FQBN, never by a switch in the source**.
`board.h` is three lines: `#if defined(CONFIG_IDF_TARGET_ESP32S3)` picks `board_es3c35p.h`,
else `board_e32r28t.h`. A hand-edited `#define BOARD 2` was rejected because it produces a
binary that looks right and is wrong the first time someone forgets to flip it - and the
failure is a full firmware that boots and draws board 1's 240x320 layout onto a 320x480
panel, which reads as a layout bug rather than a build mistake.

| | board 1 (the default everywhere) | board 2 |
|---|---|---|
| `BOARD_NAME` / header | `E32R28T` / `board_e32r28t.h` | `ES3C35P` / `board_es3c35p.h` |
| SoC + panel | ESP32 + ILI9341 240x320 SPI | ESP32-S3 + ST77922 320x480 QSPI |
| draws through | real TFT_eSPI | `PanelShim` + a 300KB PSRAM shadow framebuffer |
| BLE stack | Bluedroid | NimBLE |
| touch | XPT2046 resistive, 5-point affine calibration | capacitive, inside the display IC |
| serial | CH340, `/dev/cu.usbserial-*`, 11.5KB/s ceiling | native USB CDC, `/dev/cu.usbmodem*` |
| mic / beeper | both fitted and working | both work, via the ES8311 |
| flash it | `./flash.sh` | `./flash.sh --board 2` |
| type scale | Cozette 6x13 / Terminus 10x18b / Cozette 12x26 | Spleen 8x16 / 12x24 / 32x64 |
| size today | flash 1433776, RAM 72420 | flash 1191360, RAM 67084 |

**FOUR of the six numbers this file quotes about the binaries are BOUND and two are not.**
`node firmware/board-baseline.mjs --doc-check` asserts the two **hashes** and the two **sizes**
under *BOARD 1'S BINARY IS A CONTRACT* against `firmware/board-baseline.json`, and the two
**flash** figures on the row above are those same sizes - so `--update` rewrites all of them and
they cannot go stale again (that copy went stale five times in one day). The two **RAM** figures
are `arduino-cli`'s own "Global variables use N bytes", are NOT bound by anything, and are
hand-maintained: check them after any compile that moves `.bss`. **Board 2's fell 16,896
bytes on 2026-09-14** and that is not a typo: `sessions[]` moved to PSRAM when the
sessions list learned to scroll, so ~23.5KB of `SessionInfo` left `.bss` and ~6.6KB of
per-row caches grew to `SESSION_SLOTS`. It then **rose 480 bytes on 2026-09-20**, when
`SDPROBE` linked the FATFS + SDMMC stack for the first time (that also cost 76,304 bytes of
flash - board 1 took +704 for the same change, all of it the refusal's own cause string in
`.flash.rodata`, with `.flash.text` byte-identical). It then **rose 3,512 bytes on
2026-09-21**, when the PROJECTS tab's level 1 (the project list) landed: `ProjInfo
projects[PROJ_SLOTS]` (24 x 96 bytes = 2,304) and its per-row signature cache
`projRowSigCache[PROJ_SLOTS][48]` (1,152) account for nearly all of it, with the rest a
handful of scalar globals (`projectCount`, `projScroll` and its caches). Board 1 took none of
it - the struct, the array and every function around them sit behind `#if BOARD_HAS_PROJECTS`,
which is a real `0` there. It then **rose another 32 bytes on 2026-09-21** (fix round 1 on the
same task): a lost PROJECTS reply left `projectsPending` stuck true forever with no way to
retry, so the fetch gained a timeout (`tickProjectsFetch()`, mirroring `tickScrollFetch()`'s own
shape) and a named on-glass failure state, whose two message lines (`projMsgCache[32]`,
`projMsg2Cache[16]`) plus one new bool account for it. Board 1 took none of this either, for the
same reason. It then **rose 4,776 bytes on 2026-09-21** (later the same day), when PROJECTS'
level 2 (one project's own sessions) landed: `PSessInfo psess[PSESS_SLOTS]` (30 x 72 bytes =
2,160) and its per-row signature cache `psessRowSigCache[PSESS_SLOTS + 1][80]` (31 x 80 =
2,480 - one row longer than `PSESS_SLOTS` itself, for the "N more, showing X of Y" honesty row
past a capped list) account for most of it, the rest level 2's own independent fetch-timeout
trio (`psessPending`, `psessFetchStart`, `psessFetchFailed` - a SEPARATE pair from level 1's,
not a shared one, even though both route through the same `checkFetchTimeout()`) plus
`projLevel`, `projOpenKey[64]`, `psessCount`/`psessTotal`/`psessEverReceived` and two more
message caches. Board 1 took none of it - same `#if BOARD_HAS_PROJECTS` boundary. It then **rose
1,632 bytes on 2026-09-21** (the final fix pass on that same branch), and almost all of it is one
buffer: `ProjInfo.key` went from 64 to `PROJ_KEY_MAX` (128) because the real worst case on this
Mac is an **80-character** project directory name and FOUR of sixteen were 64 or longer - a
silent truncation that listed the project correctly and then asked the host for a directory that
does not exist. 64 x `PROJ_SLOTS`(24) = 1,536, plus 64 for `projOpenKey` (the same constant, so
the two cannot drift), plus `HostLink.resumeNonce[20]` x `MAX_LINKS`(2) for the credential a
signed `RESUME` is HMAC'd against, plus one `bool`. Board 1 took none of it: the key buffers sit
behind `#if BOARD_HAS_PROJECTS` and the nonce behind `#if BOARD_HISTORY_SCROLL`, both `0` there -
its RAM is byte-identical across that change, measured, and its flash fell 192 bytes (`.flash.text`
1,006,932 -> 1,006,764) because the SESSIONS count line ("N more in PROJECTS") now folds away on a
board with no PROJECTS tab to point at. It then **rose 32 bytes on 2026-09-21** (the PROJECTS
scroll rail, SESSIONS' own `drawSessionRail()` mirrored onto both PROJECTS levels): level 1's
`drawProjRail()` carries a three-int cache tuple (`projRailYCache`/`H`/`CountCache` - no `total`
term, unlike SESSIONS, because a PROJECTS reply past `PROJ_SLOTS` is counted and logged rather
than shown as its own overflow strip) and level 2's `drawPSessRail()` carries the full four
(`psessRailYCache`/`H`/`CountCache`/`TotalCache`, `psessTotal` able to exceed `psessCount` the same
way `sessionsTotal` can) - seven `int`s total, 28 bytes, rounded to 32 by alignment. Board 1 took
none of it - the rail sits behind the same `#if BOARD_HAS_PROJECTS` boundary as everything else in
`projects.ino`, and its own binary measured byte-identical across this change. It then **rose 8
bytes on 2026-09-21** (later the same day: `PROJOPEN`'s own double-delivery dedupe, fixing a
spurious timeout on a fetch that had already succeeded - the host delivers every trigger-file
command over both transports, and the second copy of `PROJOPEN <n>` was resetting
`psessEverReceived`/`psessCount` and re-requesting a list the first copy had already loaded and
drawn, which the host's own (device,verb,key) dedupe then correctly dropped as a duplicate,
leaving the device to time out over data it already had). `lastProjOpenIdx` (`int`) and
`lastProjOpenMs` (`unsigned long`) - a static index/timestamp pair inside the `PROJOPEN` arm
itself, `refuseUnavailableCommand()`'s own `lastVerb`/`lastVerbMs` shape - account for all of it.
Flash rose 208 bytes in the same change (1,160,512 -> 1,160,720): the dedupe's own code and
message, plus renaming `PROJSESS`'s own busy/timeout diagnostics to `PSESSFETCH` (two characters
longer) so a lost reply's own report can no longer be read back as a request - see this file's
own command table note on `PROJSESS`'s reply shape, and `commands-check.mjs`'s new assertion that
a diagnostic's first token can never prefix-match a verb the host dispatches on. Board 1 took
none of it - both fixes sit behind the same `#if BOARD_HAS_PROJECTS` boundary, and its own binary
measured byte-identical across this change. It then **rose 8 bytes on 2026-09-21** (fix round 2,
the SAME bug one level up: `TAB 2`'s own double delivery ran `switchTab()`'s PROJECTS arm - and so
`requestProjects()` - twice, the first copy's fetch succeeding and loading level 1's list before
the second copy re-requested it, which the host's own dedupe dropped, timing out over data already
on screen). `projectsLastLoadMs` (`unsigned long`) - set only where a `projs` reply succeeds,
read only by `requestProjects()` to tell a genuine re-open from the double delivery's own echo -
is the one new global; the fix lives inside `requestProjects()` itself (not any one caller) so
all three callers (the `PROJFETCH` command, a real tab switch, and the dead-end retry tap) are
covered at once. Flash rose 160 bytes in the same change (1,160,720 -> 1,160,880): the new
window check's own code and messages, plus renaming level 1's own `PROJECTS busy`/`timeout`
diagnostics to `PROJSFETCH` - fix round 1 had left them alone as "safe today" only because
host/index.mjs's own `PROJECTS` check happens to be exact-match rather than `startsWith`, which
`commands-check.mjs`'s section (9) now treats as no safer than a prefix match, on either side of
the wire. Board 1 took none of it - the same `#if BOARD_HAS_PROJECTS` boundary, binary measured
byte-identical. It then **rose 176 bytes on 2026-09-21** (later the same day: the seqgap task,
the NET of two fix rounds - fix round 1's own board-2 baseline was left deliberately
un-updated pending review, so this entry is their combined effect against the last RECORDED
checkpoint above, not two separate ones). The bug: `PSESSOPEN 1` fetched a 504-entry transcript
COMPLETELY (`SCROLL done entries=504 lines=10438`) and the glass still read "could not reach the
Mac" - `scrollReset()` cleared the store on every fresh stream (`seq==0`) but never
`scrollNextSeq`, so a SECOND stream's own chunk 0 (the host's double-delivered `PSESSOPEN`) was
compared against the FIRST stream's stale tail and declared a false hole. Fix round 1: zeroed
`scrollNextSeq` inside `scrollReset()` itself, and gave `PSESSOPEN` a time-windowed dedupe
(`lastPSessOpenIdx`/`lastPSessOpenMs`, PROJOPEN's own 2000ms shape). Fix round 2: the window was
wrong for this path - PROJOPEN's own fetch is ~200ms, PSESSOPEN's is a full transcript, measured
at 7.5s, and a duplicate landing after the window (which it reliably did) still started a
genuinely second stream, which host/index.mjs's own per-link generation counter
(`nextScrollGen`/`link.scrollGen`) can silently SUPERSEDE the first, still-streaming fetch -
discarding whatever it had accumulated the moment the superseding stream's own `seq=0` reset the
store (fix round 1's own mechanism, just as effective at absorbing an illegitimate second stream
as a legitimate one). Round 2 replaced the time window with a STATE guard inside
`scrollOpenById()` itself - the SAME identity `scrollFetch()`'s own "already held" branch checks
(a non-empty store, the same id, the same chat filter) plus `scrollActive`, checked BEFORE the
function touches any of its own state - which also closes the identical exposure for
`scrollOpenById()`'s OTHER caller (a level-2 row TAP, `projects.ino`) that a `PSESSOPEN`-only
time window never covered at all. RAM is back to exactly what it was before EITHER round
(65,548): round 1's two statics are gone, and the round-2 guard adds no new persistent storage -
it reuses existing globals. Flash is +176 net: round 1's own dedupe code and message minus round
2's removal of it, plus round 2's own (smaller) guard condition, message and call site. Board 1
took none of it - the same `#if BOARD_HISTORY_SCROLL`/`#if BOARD_HAS_PROJECTS` boundary,
confirmed by a same-day rebuild of the untouched prior commit matching the recorded baseline
exactly, byte for byte. It then **rose 592 bytes on 2026-10-03** (65,564 -> 66,156: USAGE per
Claude ACCOUNT, measured at the end of the four-task branch, so this is the NET against the last
recorded figure above and not four separate steps). Task 2's per-account `Usage` arrays
(`usageAcct[MAX_LINKS]`, their first-link/source index arrays, `usageAcctSel[14]`) and the two new
`HostLink` fields (`acct[12]`, `acctTag[8]`) x `MAX_LINKS` made up most of the +176 it measured;
Task 3's `acctCache` replaced the pin/links caches rather than adding to them, but its header-label
bust term added `labelCache` (+8 on BOTH boards: board 2 65,740 -> 65,748, board 1 72,276 ->
72,284); Task 4's
`UsageRing usageRings[MAX_LINKS]` (each ring carries an `owner[14]` key beside the old six
fields) replaced one set of ring globals with two, +408 with its function-local empty ring
(176 + 8 + 408 = 592).
Everything account-shaped sits in code BOTH boards compile, except the ring, which is behind
`BOARD_USAGE_V2` and so is board 2's alone. **Board 1 moved too, on purpose: flash 1,425,680 ->
1,428,080 (+2,400), RAM 72,100 -> 72,284 (+184 = Task 2's 176 + Task 3's 8, `.bss`, none of it
the ring).** The multi-Mac
merge, the header chrome and the `USAGEACCT` verb are shared code, so the shift was expected and
is measured here rather than found later - the rule is that a change to board 1 is measured and
explained, never a surprise; `--update` re-baselined both boards for it. Board 2's flash went
1,161,440 -> 1,164,640 (+3,200). Both compiles were sequential, `--check` reported `CHANGED` with
the core stamp not pooled on both, and neither was flashed from this task: board 2 was flashed
earlier on this branch for the on-glass run (`docs/reference/usage-tab.md`), board 1 was NOT
cabled and has NOT been looked at on glass. **Then both boards moved again the same day, flash
+16 each and RAM unchanged (board 1 1,428,080 -> 1,428,096, RAM 72,284; board 2 1,164,640 ->
1,164,656, RAM 66,156), for the final review's latch** - `mergeUsage()` now stores the displayed
account's key when nothing is selected, so an untapped page no longer follows whichever Mac
holds slot 0 when the two swap slots. Shared code, so board 1 moved again for the latch, on
purpose; one `if` and a call, no new storage (`usageAcctSel` already existed). Sequential
compiles, `--check` `CHANGED` (+16, core stamp not pooled) on both, `--update` on both, not
flashed. **Board 2 then rose 104 bytes on 2026-10-05** (66,156 -> 66,260, branch `anim-core`:
the press layer and tap-on-lift, `docs/reference/animation.md`), measured per commit. +32 is the
flush-time overlay and the draw watch, new fields on `tft`. +56 is `anim.ino`'s tween and its
`PERF anim` stats, including `animR[6]`. +8 is the press state and its counters (the rest of it
packs into existing alignment). +8 is the lift path. Flash went 1,164,864 -> 1,171,200 (+6,336, the last 16 the final review's three fixes).
**Board 1's RAM did not move (72,284), and neither did its code.** Its flash rose 368 bytes
(1,428,096 -> 1,428,464), all of it `PRESSTEST`'s refusal string and table entry in
`.flash.rodata`. `.flash.text` measured byte-identical at 1,008,392 with `xtensa-esp32-elf-size
-A`. The `dispatchTap()` extraction then moved it by two bytes at the same size: one `bne a8,
a10` re-encoded as `bne a10, a8`, the same test with its operands swapped. NEITHER board was
flashed: no board was connected. **Board 2 then rose 400 bytes on 2026-10-05** (66,260 -> 66,660,
branch `anim-transitions`: screen transitions and loaders), most of it `loaders.ino`'s skeleton
table (`SkelBar skelBars[16]`, 192 bytes) and the transition, loader and `PERF` state in
`anim.ino`/`scrollback.ino`. The second framebuffer that holds the outgoing screen is 307,200
bytes of **PSRAM**, allocated at boot, and is not in this figure. Flash went 1,171,184 ->
1,177,520 (+6,336). **Board 1's code did not move again:** its flash rose 432 bytes (1,428,464
-> 1,428,896), all of it `ANIMFREEZE`'s refusal in `.flash.rodata`, with `.flash.text` measured
identical at 1,008,392 against a build of `main`. RAM unchanged. Board 2 WAS flashed for this
one and measured on the glass (`docs/reference/animation.md`). **Board 2's flash then rose 528
bytes at the merge of `anim-transitions` into `main` (2026-10-09; 1,177,520 -> 1,178,048, RAM
unchanged at 66,660).** `main` had meanwhile gained the ES8311 suspend at power-off, +464 on its
own (1,171,184 -> 1,171,648, no RAM - recorded only in the numbers at the time), and the combined
image measured 64 bytes MORE than the two deltas summed: most likely the image's segment
padding, which is not additive, and NOT verified section by section. Board 1 measured
byte-identical to the transitions baseline - neither change reaches its code. The merged image
was not flashed: the board was running another branch at the time. **Board 2 then rose 120 bytes
of RAM on 2026-10-09** (66,660 -> 66,780, branch `projects-multi-mac`: PROJECTS with two Macs, and
the empty SESSIONS list's count line), all of it the multi-Mac fields: `ProjInfo.hostSlot` is one
byte that alignment makes four, x `PROJ_SLOTS` (24) = 96 - `nm` puts `projects[]` at 3,936 bytes,
164 a row - and `BleLink.hostId[12]` x `MAX_LINKS` (2) = 24. The three new one-byte globals
(`projOpenHost`, `scrollProjHost`, `curRxBleSlot`) land in existing padding. Flash 1,178,048 ->
1,179,552 (+1,504) for both changes. **Board 1 measured byte-identical:** every multi-Mac line is
behind `BOARD_HAS_PROJECTS`, and the count line's helper is `static inline` and read once, because
an out-of-line copy called twice measured +80 bytes on board 1 for a line it never draws. **Board 2 then rose 80
bytes of RAM on 2026-10-10** (66,780 -> 66,860, branch `pwroff-deep`: the panel finally sleeps, plus
three power-off steps), all of it `pwrOffReport` growing 176 -> 256 for the receipt's new `pm=`,
`dstb=` and `sd=` fields. Flash 1,179,552 -> 1,182,096 (+2,544): the framed panel commands, deep
standby, the quiet-pin table, `sdStandby()` and the SDMMC host it links, and `PANELPM`. **Board 1
moved too, by its refusal only:** flash 1,428,896 -> 1,429,232 (+336), all of it `PANELPM`'s entry in
`UNAVAILABLE_COMMANDS[]`; `.flash.text` measured identical at 1,008,392 and RAM unchanged at 72,284.
The baselines are the exact images that ran the measured power-off legs (`docs/reference/
power-and-battery.md`, "THE PANEL NEVER SLEPT"). **Board 2 then rose
48 bytes of RAM on 2026-10-11** (66,860 -> 66,908, the rest of branch `pwroff-deep`): the default
becomes `0x3E37`, both ends of the power-off receipt are read raw under the same small load, the
battery number adds the load's sag back on battery (one point per 20 s at most), 100% moves to
4140 mV, and "on the cable" is asked of the USB PHY (`HWCDC::isPlugged`) - the RAM is those
features' dozen scalars. Flash 1,182,096 -> 1,185,056 (+2,960). **Board 1 moved by its refusal
only:** 1,429,232 -> 1,429,584 (+352), `BATTSAG`'s entry in `UNAVAILABLE_COMMANDS[]`;
`.flash.text` identical at 1,008,392, RAM unchanged - its percentage, its curve (`BOARD_BATT_TOP_MV`
4200 is its old top row) and its `usbLinkActive()` are all as they were. **Board 2 then rose 16 bytes of RAM
on 2026-10-11** (66,908 -> 66,924, branch `power-awake`): the audio chain sleeps between sounds
(`audioAwake`, `audioAwakeSince`, `audioLastUseAt`) and the SD card is put in stand-by at boot
(`sdStandbyErr`, `sdStandbyMs` report its deselect). Flash 1,185,056 -> 1,187,024 (+1,968).
**Board 1 measured byte-identical**: every line of it is behind `!BOARD_USES_TFT_ESPI` or
`BOARD_HAS_SD`, both 0 there. **Then 2026-11-08 (branch `screenshot-fix`), both boards moved, on
purpose, and the TOOLCHAIN had to be re-established first.** This Mac had drifted: core 3.3.10
installed (every doc names 3.3.11) and board 2's libraries gone. Restored: core 3.3.11 and
`ESP32_Display_Panel` 1.0.4 (pulling `ESP32_IO_Expander` 1.1.1, `esp-lib-utils` 0.2.3). The
UNCHANGED source at the last commit then rebuilt with RAM exactly as recorded on both boards
(72,284 / 66,924), board 1's size identical and board 2's 32 bytes under (16 of it the build-date
pooling flip) - as close as a later day can get, so the change below is measured against those
same-day builds, not against the October hashes. The change: `SCREENSHOT` refuses its own
double-delivered copy (shared - `shotEndedAt`), and board 2 waits for TX room before each `SHOT`
line (`shotWaitRoom`, behind the new `BOARD_SERIAL_NATIVE_USB`, 0 on board 1). **Board 1: flash
+224 (1,429,584 -> 1,429,808), RAM +8 (72,284 -> 72,292)** - the guard's timestamp and its
refusal string. **Board 2: flash +304 against its same-day build (1,186,992 -> 1,187,296), RAM
unchanged at 66,924** (the timestamp lands in padding). Board 2 was flashed and measured: three
captures with USB and BLE both live, all 480 rows each, where before every capture lost 40-53
rows; board 1 was not cabled and not looked at. **Then 2026-11-11 (Antigravity on the
device), both boards moved, on purpose, all of it shared code.** Sessions gained a third agent
(`ag`: the `AGY` tag and `AgyMark.h`, 8 frames x 256 bytes = 2,048 of flash on each board), and
USAGE an Antigravity strip drawn by the same `renderStrip()` as Codex's - board 2 stacks the two
in a TRIO column, board 1 splits its one row (`docs/reference/usage-tab.md`). **Board 1: flash
+3,968 (1,429,808 -> 1,433,776), RAM +128 (72,292 -> 72,420)** - the AGY strip's caches
(`agPctCache`/`agRightCache`, `CODEX_LANE_CACHE` 24 each) and its four `Usage` fields. **Board 2:
flash +4,064 (1,187,296 -> 1,191,360), RAM +160 (66,924 -> 67,084)**, the same terms at its
32-byte `CODEX_LANE_CACHE`. Board 2 was flashed and looked at (the AGY strip in the duo column,
an Antigravity session row and its card); the TRIO column is bound by `usage-geom-check.mjs`
but NOT yet seen on glass - `MULTITEST`'s synthetic Mac needs a free link slot and two real Macs
held both. Board 1 was not cabled and not looked at. `arduino-cli`'s
"Sketch uses N" is a
slightly smaller number than the `.bin` - the same image without its trailing padding - so do
not expect the compile summary to print these.

**Everything board-specific lives in the two board headers** - pins, capability flags, and
**every layout constant**. Nothing in a shared `.ino` may hardcode a panel dimension; three
separate bugs in the board-2 port were exactly that. Any buffer sized to a panel dimension
must be sized from `BOARD_W`/`BOARD_H`.

## Building and flashing

**`./flash.sh` from the repo root is the whole procedure** - it compiles, resolves the port
(it renumbers), stops the supervised host so the port is free, uploads, and restores the host
even if the upload fails or you Ctrl-C. With the released `Deckhand.app` installed, the host is
ITS launch agent, and flash.sh stops and restarts it through `Deckhand --host stop|start`
(SMAppService) - its old `pkill -f 'MacOS/Deckhand'` also matched the app's menu-bar process. `--board 2` for board 2. `--no-compile` skips the
~3 minute build.

```
arduino-cli compile --fqbn "esp32:esp32:esp32:PartitionScheme=huge_app" firmware/deckhand_display
arduino-cli compile --fqbn "esp32:esp32:esp32s3:PSRAM=opi,FlashMode=dio,USBMode=hwcdc,CDCOnBoot=cdc,PartitionScheme=huge_app" firmware/deckhand_display
```

**A compile takes about 3 minutes - longer than a default command timeout.** Budget for it;
it is not a hang.

Every FQBN option is load-bearing and two of board 2's fail SILENTLY. `PSRAM=opi` or the
307,200-byte framebuffer allocation fails and the shim halts. `CDCOnBoot=cdc` or every
`Serial.print()` from the sketch is silently swallowed while ROM boot text still arrives, so
the board looks half-alive with nothing saying why. `PartitionScheme=huge_app` is required on
both because the BLE stack alone is ~700KB. Board 1 additionally needs `FlashMode=dio` -
the default QIO causes upload failures on that exact board.

### NEVER COMPILE BOTH BOARDS CONCURRENTLY

`arduino-cli` derives its sketch build directory from the sketch PATH, so two FQBNs of the
same sketch share one cache and overwrite each other's objects. The first symptom is honest
(`fatal error: opening dependency file ... No such file or directory`); the second is not -
the next board-2 build links board 1's world and fails on undefined `TFT_eSprite` and
Bluedroid symbols, which reads exactly like `board.h` having chosen the wrong header. It has
not; the cache has. Compile one, check it, then the other. If you see TFT_eSPI or Bluedroid
symbols undefined in a board-2 link, `rm -rf ~/Library/Caches/arduino/sketches/<hash>`.

**The same cache makes `--no-compile` dangerous:** it flashes whatever is in that directory,
which is whichever board was compiled LAST, not the one named on the command line. It has
uploaded a board-1 image to board 2 (`esptool` refused it: `Unexpected chip ID ... Expected 9
but value was 0`, and that refusal is good luck rather than design). **`--no-compile` is only
safe when the last compile was for the same board.**

## BOARD 1'S BINARY IS A CONTRACT

**Not "board 1 never changes" - "board 1 never changes by ACCIDENT".** Board 1 was held
byte-identical for the whole two-board port, and that constraint was LIFTED on the
`compose-surface` branch, deliberately: the user asked for board 1 to be brought into line with
board 2, so shared-code fixes now land on both. What survives is the contract that made the
freeze useful in the first place - every movement of either binary is measured, expected, and
explained in the commit message that causes it. Verify it - do not reason about it:

```
arduino-cli compile --fqbn "esp32:esp32:esp32:PartitionScheme=huge_app" \
  --output-dir /tmp/b1 firmware/deckhand_display
node firmware/board-baseline.mjs /tmp/b1/deckhand_display.ino.bin --check 1
```

Today: `706b9d4330409018...`, size 1433776 (board 2: `7ce4fc5aafb48b48...`, size 1191360).

It compares **BYTES, not sizes**, and that matters: a default argument on a shared function
once changed board 1's codegen with **no size change whatsoever** - invisible to a size
comparison. The build is not reproducible (two compiles of identical source differ in 68 of
1,383,200 bytes), so 95 bytes of toolchain-derived metadata are masked, two of the four ranges
located by CONTENT rather than offset because an offset moves whenever the image layout does.

**The baseline has a one-day shelf life and it is not maskable.** The core's `__DATE__` and the
sketch's are the same literal when both were built on the same day, so the linker pools them;
on different days there are two. That is a real 16-byte difference, so the first build after
midnight reports `CHANGED (+16) on BOTH boards with no source change`. Every line the script
prints says `core stamp pooled` or `not pooled`, and a `CHANGED` whose pooling flipped explains
itself. **Re-baselining is deliberate and cheap** (`--update 1`) - say in the commit message
why the binary was expected to move. The point was never that board 1 must never change; it is
that a change to board 1 must never be a SURPRISE.

**Check BOTH boards.** Board 2's baseline was once allowed to fall 4,112 bytes stale across 42
commits, so `--check 2` reported `CHANGED` through an entire task for reasons unrelated to that
task. A `CHANGED` you have learned to expect is a `CHANGED` you stop reading.

## Rules that cause real damage if unknown

- **THE FONTS ARE ASCII `0x20..0x7E` AND NOTHING ELSE.** An out-of-range codepoint draws
  nothing AND advances nothing - it is not a fallback glyph, it is invisible. This repo has
  paid for it at least six times: `fitText`'s ellipsis, the `CLAUDE/air` tag separator, the
  PAIRED MACS middle dot, the SETTINGS HOME chevron, `histFlatten`'s truncation marker, and
  the scrollback's gutter marks. Use three ASCII dots, never U+2026. Everything device-bound
  is transliterated to ASCII on the host (`host/to-ascii.mjs`), which is also what makes the
  character caps exact in BYTES.
- **EVERY FIELD IS REDRAWN ONLY WHEN ITS VALUE CHANGES**, using fixed-width padded strings
  compared against a per-field cache - never a clear-then-redraw of a large area. The first
  version redrew everything every second and visibly flickered. Any new UI element must follow
  it (`drawIfChanged`, `drawBar`, `drawCardBorder`) or reintroduce that flicker. **Two
  consequences bite constantly:** a cache shorter than the string it holds silently stops
  noticing changes past that point, and a field whose CHROME is repainted must have its cache
  reset or the value is left BLANK ("hasn't changed"). A colour-only change reaches no
  text-comparing cache at all and must bust it explicitly.
- **ON BOARD 2 `SCREENSHOT` CANNOT SEE THE GLASS.** It reads the shadow framebuffer - the same
  buffer the renderer just wrote - so a capture is correct by construction even when the panel
  is wrong. This defeated nine tasks of verification. Every board-2 capture vouches for the
  GEOMETRY the renderer composed and for nothing else; **`COLORTEST` is the instrument for
  colour and a person is the authority.** `SCREENSHOT` is also USB-only in practice: the rows
  go out through `Serial.printf`, so with the cable out the whole capture goes nowhere.
- **`#if` ON A C++ `const int` IS SILENTLY FALSE**, with no `-Wall` warning. Board flags must
  be `#define`. This has shipped twice (`panel_shim.cpp`'s `BOARD_PANEL_INVERT`, and
  `BOARD_USAGE_V2` mid-redesign, where every guarded arm would have taken board 1's branch on
  board 2 - the whole redesign compiling cleanly and never reaching the glass).
- **THE `.ino` FILES ARE ONE TRANSLATION UNIT, CONCATENATED** - the one matching the folder
  name first, then the rest alphabetically. So they share every global and need no `extern`s
  *in that order*. Two consequences: a function whose SIGNATURE names a type declared after
  Arduino's generated prototypes (`HostPairing`, `Theme`, `Usage`, `SessionInfo`,
  `ConfirmAction`) will not compile, and a global defined in a later file (e.g.
  `scrollback.ino`) needs an `extern` in `deckhand_display.ino`. Includes a signature depends
  on must go at the TOP of `deckhand_display.ino`.
- **NEVER OPEN A SECOND SERIAL CONNECTION.** On board 1 it pulses the CH340's reset line and
  reboots the ESP32 before anything arrives. Use the trigger file below on both boards - the
  running host owns the port either way, and one mechanism beats an exception to remember.
- **THE HOST MUST RUN VIA `DeckhandBLE.app`.** macOS TCC SIGABRTs a bare `node` the instant it
  touches CoreBluetooth - not a permission prompt, an immediate crash. There is no bare-node
  fallback even for USB-only work.
- **`processCompletedLine` TAKES `buf` BY REFERENCE - IT IS THE ACCUMULATOR.** A handler that
  `return`s early without setting `buf = ""` leaves the refused text there for the next bytes to
  be APPENDED to, which matches the same verb and refuses again for ever. Measured: one `DETAIL 9`
  produced 63 refusal lines and ~100 seconds in which BOTH boards parsed no payloads at all - a
  frozen display, and a `SCREENSHOT` sent inside that window went nowhere. Four handlers had it.
- **`#if` ARMS THAT DUPLICATE A WHOLE STATEMENT ARE HOSTILE TO EVERY CHECKER HERE.** An `#if`/
  `#else` that opens a brace in both arms leaves any brace-counting tool seeing one more `{`
  than `}`. That broke an unrelated PAIRING assertion, which then reported a defect that did
  not exist. Put only the fragment that differs behind the guard.

## Verification discipline

There is no test suite or linter. Verification is "compile, flash, watch the log, and check
the physical screen" - plus a large set of offline checkers.

```
# firmware geometry and arithmetic
node firmware/deckhand_display/{usage,sessions,settings}-geom-check.mjs
node firmware/deckhand_display/{sessions-rank,scrollback,palette,textwidth}-check.mjs
node firmware/deckhand_display/projects-multimac-check.mjs   # PROJECTS with two Macs: merge, attribution, addressing
node firmware/deckhand_display/commands-check.mjs      # every verb handled or refused BY NAME, both boards
python3 firmware/deckhand_display/{usage-trend,batt-trend}-check.py
node firmware/deckhand_display/geom-sweep.mjs          # fault-injection sweep, ~110s
# the wire and the Mac
node host/{wire-bytes,ask-chips,ask-optdescs,pair-crypto,pair-exchange,voice-answer}-check.mjs
node host/{codex-refresh,line-address,session-lookup}-check.mjs
node host/quota-source-check.mjs                        # a statusLine cache on another account's token, or one that missed a reset, never beats OAuth
node host/claude-accounts-check.mjs                     # other Claude accounts on this Mac (CLAUDE_CONFIG_DIR): menu only, never the device
node host/codex-accounts-check.mjs                      # the Codex figure is the signed-in account's; other Codex accounts reach the menu bar only
node host/codex-rate-limits-check.mjs [--live]          # the free 5-minute Codex usage read; the paid turn is only its fallback
node host/display-mode-check.mjs                        # software-only mode ({"display":false}): no USB port opened, Bluetooth never started
node host/gemini-sessions-check.mjs                     # Antigravity rows on the device, and the field-by-field merge
node host/gemini-quota-check.mjs                        # Antigravity usage: the app's local server, or `agy -p /usage`
node host/session-inbox-check.mjs                       # the inbox frame, over a stand-in socket
node host/agents-check.mjs                              # Settings > Agents (whole off) and session liveness
node host/{host-tag,mac-emoji,run-ledger,watchdog,ccusage}-check.mjs
node host/claude-tokens-check.mjs [--live]              # the USAGE token counts: scanner = JSON.parse, reader = brute force
node host/whisper-prompt-check.mjs                      # the dictation vocabulary, vs whisper's SILENT prompt cap
node host/whisper-prompt-check.mjs --live               # ... and whether its leading terms still bite
node firmware/board-baseline.mjs --doc-check           # the quote above vs the JSON
node host/multi-device-check.mjs                        # two boards on two cables at once
node claude-hooks/answer-status-check.mjs
node claude-hooks/statusline-check.mjs                 # idle sessions' stale quota never overwrites the cache, a window that goes DOWN still does; one cache per CLAUDE_CONFIG_DIR
node claude-hooks/codex-autoreview-check.mjs          # Codex auto mode: its reviewer's approvals never ask the person
node claude-hooks/antigravity-hook-check.mjs            # the Antigravity hook: never PreToolUse, never stdout
node release/notes-check.mjs                            # release notes -> HTML -> the feed item, and the committed feed
node docs/design/*/check.mjs                            # committed mocks, bound to the headers
```

Most take `--selftest`, which injects a fault and **exits 0 only when that fault IS caught**.
Four rules govern all of them, and each was learned by paying for it:

- **A checker must PARSE the constant it certifies, never TRANSCRIBE it.** A literal on the
  checker's side means reverting the constant does not fail. This has bitten at least four
  times.
- **AN ASSERTION THAT CANNOT FAIL IS A DEFECT.** The test is not "does it pass" but **"does
  reverting the constant make it FAIL, and by name"**. A derivation compared against its own
  term always holds; `X >= Y` where `X` is declared `= Y` always holds; `!/re/.test("")` is
  true, so a negative assertion over a missing function passes vacuously.
- **A RULE A NEIGHBOURING LINE CAN SATISFY IS NOT A RULE.** Bind an assertion to a FUNCTION
  BODY, not to the file. Replacing `pairWindowOpen()`'s body with `return true` - deleting the
  entire presence guarantee - once passed all 70 assertions because a copy of the expression
  lived next door.
- **A MIRROR PROVES THE ALGORITHM AND BINDS NOTHING.** A JS re-implementation keeps passing
  with the real code deleted, so checkers report their mirror and structural halves
  separately, and only the structural half reads the firmware's own text.

**And prefer looking at the glass.** On the scrollback alone, four defects were found by
reading a screenshot while all eight checkers were green - and a fifth was a diagnostic whose
own side effect was the thing being reported. **An instrument that cannot observe the thing it
is pointed at is worse than none.**

## Driving the device without reflashing

Write a line to `~/.claude/deckhand-device-command`; the running host forwards it over
whichever transports are live. **The host delivers each command over BOTH transports, so a
cabled device receives it twice** - every handler must tolerate that, and several have had to
learn it (`POWERPROBE` produced four refusal lines; a duplicated scrollback fetch corrupted
itself). **Every refusal must NAME ITS CAUSE**: from the Mac, silence and "impossible here"
look identical. **A verb this board does not have is refused from one table**
(`UNAVAILABLE_COMMANDS[]` in `deckhand_display.ino`), walked at the end of the dispatch
chain, each entry guarded by the exact negation of its handler's guard;
`commands-check.mjs` evaluates both against the two headers and fails by verb name if
one is neither handled nor refused.

| command | what it does |
|---|---|
| `RECAL` / `MICTEST` / `MICMON` / `MICREC` / `MICSTREAM` | touch calibration; mic level, live meter, one-shot and streaming capture. **The four MIC verbs REFUSE BY NAME while a full-screen surface is up** (compose, reader, history, emoji grid, pairing panel) - a capture paints its pill over whatever is there and swallows that surface's taps as stop votes; they had no such guard until 2026-09-13. **`RECAL` is BOARD 1 ONLY** and board 2 refuses it BY NAME (`BOARD_TOUCH_NEEDS_CAL`): its touch is inside the ST77922 and factory-aligned, so there is no mapping to fit, no `runCalibration()` compiled and no `CALIBRATE TOUCH` on its Device group. It used to be handled on both with a stub behind it that printed and returned - from the Mac, indistinguishable from a run that worked |
| `TAB 0..3` (`2` is now PROJECTS, not SETTINGS - `enum Tab` gained a fourth member between SESSIONS and SETTINGS. Safe in code: every site names `TAB_SETTINGS` symbolically rather than comparing the literal, and this refusal's own `%d` prints `TAB_COUNT - 1` so it self-updates; `commands-check.mjs` now parses `enum Tab` against this row and fails by name if the two disagree) / `PAGE 0..SET_GROUP_COUNT` (`0` is the SETTINGS HOME menu, `1..SET_GROUP_COUNT` its groups, the same ids on BOTH boards now - and the firmware DERIVES that bound rather than writing it, under a `static_assert` tying `SET_DANGER` to it. `SET_GROUP_COUNT is 6 today`, and that numeral is the only transcription in this row: `commands-check.mjs` parses this line against both headers and fails by name if it drifts, because the group set has already been re-cut three times on this branch. Out of range, a non-numeric argument, and "SETTINGS is not the live tab" all REFUSE BY NAME, the first two quoting the range they checked) / `KBTEST` / `EMOJITEST` / `EMOJITEST off` / `READTEST` | put a surface on the glass, since a capture can only record what is already there. **`EMOJITEST off` is the escape** - the flag gates payload absorption AND the tick, and without it a `TAB` painted over the grid left a board that looked alive with a frozen footer, recoverable only by reflashing. `TAB` now clears the grid and REFUSES over a reader/transcript rather than stranding its flag |
| `DETAIL <n>` | session `n`'s detail card, or its ask screen, WITHOUT the keyboard over it - the only route to either from the Mac (`KBTEST msg` opens the keyboard over it). Refuses by name on no sessions, an out-of-range `n`, or another full-screen surface |
| `COMPOSE` + `type <text>` / `chip <n>` / `page` / `keys` / `back` / `sent` / `recent <t>` / `off` | the reply panel over the first pending ask, then the draft, a token tap, the pager, the two SCREEN MOVES, the receipt state and the recents ring. `sent` and `recent` SEND NOTHING. `chip`/`page` dedupe the double delivery BY NAME (an insert is not idempotent); opening and the screen moves do not, and say why (they are). **Nothing here can tap a control** - see `KBBUBBLE` |
| `THEME dark\|light` | which palette is live, so "confirm this reads in both themes" stops needing a person at the device. NOT persisted - a reboot restores the stored setting |
| `KBPROBE` / `KBPROBE off` | per keystroke: the key the press ARMED, the key the lift COMMITTED, the pixel delta. Measures where fingers land versus where they lift; says NOTHING about whether the text was right |
| `KBBUBBLE [r c]` / `KBBUBBLE off` | draws the magnified key bubble so a capture can see it - it otherwise exists only while a finger is down. Arms, never commits; declines DEL, which commits on press |
| `SCREENSHOT` | PNG to `~/Deckhand-shots/` (0.5s on board 2, ~18s on board 1). A copy arriving within 3s of a capture's end is the double delivery and is refused by name (`SCREENSHOT skipped: ...`) - it used to run a second full capture. On board 2 each row waits for TX room first: the native USB CDC DISCARDS queued bytes when its link watchdog flaps, and with BLE also live every capture lost 40-53 of 480 rows until it did |
| `COLORTEST` / `SWAP 0\|1` / `INV 0\|1` | board 2: the only instruments that can see the panel's colour pipeline |
| `PERF` / `TEMP` / `TEXTPROBE` | flush timing; SoC DIE temperature; the text-width table |
| `POWERPROBE <label>` | mV/h in the current state; **battery only**, refuses on USB with the cause |
| `AUDIOPROBE` / `TONETEST [vol]` / `TONELADDER` | a ladder of claims: on the bus / configured and playing / find the audible floor |
| `SCROLLFETCH` / `SCROLLOPEN` / `SCROLLTO [line]` / `SCROLLPERF [top\|code\|line]` / `SCROLLCLOSE` | board 2 transcript: fetch without drawing, open, park, measure, close. `SCROLLOPEN` REFUSES BY NAME on an Antigravity session (`historyOffered()`, reader.ino): its transcript is not Claude's format, the host never registers it, and the broadcast request would go unanswered until the reader's timeout said "could not reach the Mac" |
| `PROJFETCH` / `PROJOPEN <n>` / `PSESSOPEN <n>` | board 2 PROJECTS: fetch level 1 without a tap, open project `n`'s own sessions (level 2), open session `n`'s transcript (level 3, the EXISTING scrollback surface via `scrollOpenById()` - no new reader). Each refuses BY NAME on a non-numeric or out-of-range index, PROJECTS not being the live tab, `PSESSOPEN` additionally on level 2 not being open yet or another full-screen surface being up. `PROJOPEN <n>` also DEDUPES a repeat of the SAME `n` within 2000ms and says so BY NAME (`projOpenLevel1()` is not idempotent against its own double delivery: it resets `psessEverReceived`/`psessCount` and re-fetches, which the host's own request dedupe then drops, timing out over a list already loaded) - a later re-open of the same project still works. `PSESSOPEN` needs no such guard: its fetch (`scrollFetch()`, shared with SCROLLFETCH/SCROLLOPEN) already answers a repeat from what is already held in PSRAM rather than re-fetching it. `PROJFETCH` - and `TAB 2`'s own background refresh, and the dead-end retry tap, since all three route through the SAME `requestProjects()` - carries the identical dedupe one level up: a request landing within 2000ms of the LAST successful `projs` reply (`projectsLastLoadMs`) is a no-op that reports "PROJSFETCH held N project(s)" rather than re-fetching, because level 1's own fetch has no per-request key the host could dedupe by identity the way `PSESSOPEN`'s does - only a time window tells a double-delivered echo from a genuine, later re-open (leaving PROJECTS and coming back a minute later still fetches for real). Board 1 refuses all three from `UNAVAILABLE_COMMANDS[]` |
| `RESUME <text>` | a HEADLESS continuation (`claude -p --resume <id> <text>`) of whichever transcript is open, addressed to `scrollLoadedId`. **This does not open a session on the Mac** - one turn runs, replies, and exits; the session hook republishes the record afterwards, which is how it reappears in the live list. Refuses BY NAME on no transcript open, on a LIVE session (a headless turn would become a second, concurrent author of it - `scrollFromProjects`/`scrollProjLive` gate this), and on empty text. Board 1 refuses it from `UNAVAILABLE_COMMANDS[]`. Not yet reachable from a tap - see `docs/reference/scrollback.md` |
| `BLEMTU` | board 2: the negotiated ATT MTU per link |
| `BATTSAG` / `BATTSAG measure` / `BATTSAG reset` | board 2: the display's load-sag model - on battery the shown percentage is the curve at the voltage PLUS the sag the board's own load causes (`battSagMv()`). Bare reports both terms, the live backlight duty, the raw and the shown percentage. `measure` steps the backlight to full and off for 1.5 s each (visibly) and stores the difference as the backlight term; every unplug from a FINISHED charge corrects the base itself. `audio` measures what sleeping the audio chain saves (up 1.5 s, asleep 1.5 s; measured ~5 mV), `sd` what putting the card in stand-by saves (once per card power-up - boot already does it). Refuses `measure` BY NAME on the cable, where the cell carries no load. Board 1 refuses it from `UNAVAILABLE_COMMANDS[]` |
| `PANELPM` / `PANELPM blink` | board 2: read the ST77922's power-mode register (RDDPM) back over QSPI; `blink` sends DISPOFF, holds 1.5 s, sends DISPON and reads it at each step. **The only proof a panel command took**: until 2026-10-10 the shim sent unframed commands the panel ignored while every call returned ESP_OK (`PanelShim::panelCmd`). Measured `pm 156 -> 152 -> 156`. Refuses `blink` BY NAME while blanked. Board 1 refuses it from `UNAVAILABLE_COMMANDS[]` |
| `SDPROBE` | board 2: mount the microSD over SDMMC, report, unmount. Tries 4-bit then 1-bit and REPORTS WHICH WIDTH WON - "4-bit failed, 1-bit worked" is a wiring story and "both failed" is a card-or-slot story. `CARD_NONE` after a successful mount is a THIRD outcome (the slot is empty), not a failure. Measured 2026-09-20: `ok width=4 type=SDHC size=14911MB`. Leaves GPIO 2..7 as it found them, which nothing else in this firmware touches. Board 1 refuses it from `UNAVAILABLE_COMMANDS[]` - and that refusal is NOT "board 1 has no slot", it has one, wired for SPI rather than SDMMC |
| `SDPERF` | board 2: times SD writes, reads and an APPEND, from a PSRAM source buffer because that is where `scrollText` lives - a DRAM-sourced write measures a path the real code never takes. Measured 2026-09-20: write 2048/49152/262144 B in 9/23/66ms, read in 2/9/40ms, append 2048 to a 262144 B file in 9ms, open+close 5ms. **The append costing the same as a small write, not the same as the 66ms rewrite, is what the offline-sessions hybrid write policy stands on.** Board 1 refuses it from `UNAVAILABLE_COMMANDS[]` |
| `SESSIONSCROLL <n>` | board 2: park the SCROLLING session list at step `n` so a capture can see a position other than the top. The unit is STEPS, not pixels - the offset is only ever a multiple of `SESSION_SCROLL_STEP` - and it reports the rows now on screen. Refuses BY NAME on a non-numeric or out-of-range argument (quoting the range), on SESSIONS not being the live tab, on a full-screen surface, and on a list of six or fewer that is not scrolling at all. Board 1 refuses it from `UNAVAILABLE_COMMANDS[]` |
| `PRESSTEST <x> <y>` / `PRESSTEST off` | board 2: light the press layer at a point and HOLD it, so a `SCREENSHOT` (whose `readRect` applies the layer) can check the lit rect against the control. NEVER dispatches - `PRESSTEST off` releases without acting, and the next real press clears it. Refuses BY NAME on no covered control at the point (quoting it), on a surface that still acts on the press (asleep, octopus, emoji grid, keyboard - naming it), and on a non-numeric or off-panel argument (quoting the range). A double-delivered copy reports `already lit` and changes nothing. Board 1 refuses it from `UNAVAILABLE_COMMANDS[]` (`BOARD_HAS_ANIM 0`). See `docs/reference/animation.md` |
| `ANIMFREEZE <0..100>` / `ANIMFREEZE off` | board 2: hold every screen transition (tab slide, row-to-card reveal, transcript sheet) at that progress until `off`, so a `SCREENSHOT` - whose `readRect` composites the transition - can record a mid-motion frame. `off` jumps a held one to its end. Refuses BY NAME on anything that is not 0..100 or `off`. Idempotent, so the double delivery needs no dedupe. Board 1 refuses it from `UNAVAILABLE_COMMANDS[]` (`BOARD_HAS_ANIM 0`) |
| `USAGEACCT <n>` | BOTH boards: show Claude ACCOUNT `n` (0-based, slot order - the order a tap on the cards pages through) on the USAGE tab, so a capture can see an account other than the first. **ABSOLUTE, never "next"**: the host's double delivery would make a relative step toggle there and back, and an absolute one is idempotent, so it is not deduped. Reports `USAGEACCT idx=<0-based> count=<n> key=<acct key> label=<header label> src=<link>`. Refuses BY NAME - naming WHICH one - on a surface over the cards (compose panel, full-text reader, history reader, icon grid, octopus, voice card, mic processing bar, transcript, pairing panel - wider than `TAB`'s set because it repaints the cards in place rather than through `switchTab()`), on USAGE not being the live tab, on no account having a reading yet, and on a non-numeric or out-of-range `n` (quoting `0..count-1`). Nothing on the glass says `N/M` on either board - `BOARD_USAGE_ACCT_INDEX` is `0` on both because the indicator does not fit beside the widest card label (`usage-geom-check.mjs` re-derives the overflow) - so the header's changing account label is the carrier. `MULTITEST` injects `"acct":"feedacct"`, so it always makes a second account |
| `MSGPRI` / `MSGPRI now\|next\|later` | report or set how a message sent FROM this device lands in the Mac's session queue. NVS-backed, on the SETTINGS tab; the device announces it at boot and on `WHOAMI`, and the host asks for it when a HELLO names a link it has no priority for |
| `WHOAMI` | re-emits the boot `HELLO <name> v2` line on demand, over USB. Both boards. The host sends it to an anonymous link before considering a reset - `HELLO` is a boot-only burst, so a host that attached to an already-running board otherwise had to REBOOT it to learn its name |
| `MULTITEST <n>` / `PAIRVECTOR` | inject a synthetic second Mac (its account carries Codex AND Antigravity readings, for board 2's TRIO column and board 1's split strip row, and its row 1 is an `ag` session; it needs a FREE link slot, so it cannot appear while two real Macs hold both); check the pairing crypto against RFC 7748 |

**`SCROLLPERF` and `SCROLLTO` are separate on purpose.** `SCROLLPERF` times twenty frames of
each of two render paths, which sweeps the view top-to-bottom twice - reported twice as the
page scrolling by itself, because positioning the view for a screenshot was only possible
through the measuring command.

## Read this before touching that

| working on | read first |
|---|---|
| anything on board 2's panel, the shim, bring-up, touch, sleep | [`docs/reference/boards.md`](docs/reference/boards.md) |
| animation, the press layer, tap-on-lift (board 2) | [`docs/reference/animation.md`](docs/reference/animation.md) |
| a checker, a baseline, an instrument, `geom-sweep` | [`docs/reference/commands-and-checks.md`](docs/reference/commands-and-checks.md) |
| the SETTINGS tab | [`docs/reference/settings-tab.md`](docs/reference/settings-tab.md) |
| the USAGE tab, quota, burn estimators | [`docs/reference/usage-tab.md`](docs/reference/usage-tab.md) |
| session rows, the detail card, asks, the keyboard | [`docs/reference/sessions-and-asks.md`](docs/reference/sessions-and-asks.md) |
| the scrolling transcript | [`docs/reference/scrollback.md`](docs/reference/scrollback.md) |
| battery, charging, temperature | [`docs/reference/power-and-battery.md`](docs/reference/power-and-battery.md) |
| mic, beeper, dictation, whisper | [`docs/reference/audio-and-voice.md`](docs/reference/audio-and-voice.md) |
| pairing, keys, two Macs at once | [`docs/reference/pairing-and-multi-mac.md`](docs/reference/pairing-and-multi-mac.md) |
| hooks, remote answering, the `ask` object | [`docs/reference/hooks-and-answering.md`](docs/reference/hooks-and-answering.md) |
| Codex, the paged history reader | [`docs/reference/codex-and-history.md`](docs/reference/codex-and-history.md) |
| Antigravity: sessions, its hook, usage (app server or `agy -p /usage`), the `ag` agent on the device | [`docs/reference/gemini.md`](docs/reference/gemini.md) |
| `host/index.mjs`, OAuth, the watchdog, logs | [`docs/reference/host-runtime.md`](docs/reference/host-runtime.md) |
| the menu-bar app | [`docs/reference/menu-bar.md`](docs/reference/menu-bar.md) |
| the released `Deckhand.app`, signing, notarization, Sparkle, `release/` | [`docs/reference/release.md`](docs/reference/release.md) |
| fonts, generated art, themes, the waiting screen | [`docs/reference/ui-details.md`](docs/reference/ui-details.md) |
| board 1's known defects and what is unverified | [`docs/reference/board-1-known-state.md`](docs/reference/board-1-known-state.md) |

Human-facing setup and hardware notes are in [`README.md`](README.md). Design specs and plans
are under [`docs/superpowers/`](docs/superpowers/); committed pixel-accurate mocks, each bound
to the board header, are under [`docs/design/`](docs/design/).

## Firmware file map

| file | what |
|---|---|
| `deckhand_display.ino` | types, globals, components, tab bar, setup/loop, protocol |
| `usage.ino` / `sessions.ino` / `settings.ino` | the three tabs |
| `compose.ino` | the reply panel - the compose surface's other screen, over the keyboard's own draft |
| `reader.ino` | board 1's paged history reader; board-2 arms delegate to `scrollback.ino` |
| `scrollback.ino` | BOARD 2 ONLY, one `#if`: the PSRAM transcript, wrap, line index, renderer, drag |
| `anim.ino` | BOARD 2 ONLY, one `#if`: easing, the press layer's tween, tap-on-lift (`pressRectAt`, `pressLift`), screen transitions (`transBegin`), `PRESSTEST`, `ANIMFREEZE` |
| `loaders.ino` | BOARD 2 ONLY, one `#if`: skeleton rows with a sweeping light for waits with no progress (PROJECTS, a FOCUS detail); the conversation's progress bar is `scrollback.ino`'s |
| `audio.ino` / `power.ino` / `keyboard.ino` / `pairing.ino` | mic and beeper; battery and sleep; the QWERTY; NVS keys and the answer HMAC |
| `touch_cal.ino` / `touch_hal.ino` | board 1's affine calibration; the ONE touch entry point both boards use |
| `board.h`, `board_e32r28t.h`, `board_es3c35p.h` | board selection and every layout constant |
| `panel_shim.{h,cpp}`, `panel_text.cpp`, `panel_sprite.h` | board 2's TFT_eSPI-compatible renderer |
| `st77922_*`, `esp_panel_board_custom_conf.h` | the recovered panel init - artefacts, not code to tidy |

**`firmware/tft_setup/User_Setup.h` is BOARD 1 ONLY** and must be copied into the TFT_eSPI
library (`cp firmware/tft_setup/User_Setup.h ~/Documents/Arduino/libraries/TFT_eSPI/`), because
that library reads it from inside itself - so reinstalling TFT_eSPI silently wipes the pin map.

## Working notes

- **Commit or push only when asked.** Board 1's baseline must be `UNCHANGED` at every commit
  unless the message says why it moved.
- **State what is measured and what is not.** Every claim in `docs/reference/` carries its
  evidence, and "not verified" is written down rather than left implied. Keep that.
- **Correct in place rather than deleting.** A described defect that no longer exists costs the
  next reader either the time to disprove it or a no-op "fix" - so entries that turned out to
  be wrong are kept and marked, not removed.
- **QUOTE BACK ANY MESSAGE THAT ARRIVES FROM THE DEVICE.** It reaches you as "Another Claude
  session sent a message"; the person who typed it SEES NOTHING. Claude Code marks anything
  arriving over `CLAUDE_CODE_MESSAGING_SOCKET` from an external process `isMeta: true`, and the
  UI hides meta entries - so the send works, lands in 125ms, and is invisible at the one end
  that matters. The host cannot fix it (the injection frame carries no field that changes the
  classification). Opening your reply with the text is the only remedy there is. See
  [`docs/reference/audio-and-voice.md`](docs/reference/audio-and-voice.md).
