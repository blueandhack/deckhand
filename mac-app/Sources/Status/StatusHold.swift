import Foundation

/// THE BAR DOES NOT BLINK WHEN THE HOST IS BRIEFLY SILENT (2026-12-22, user report: "I
/// always see the backend restart ... the menubar shifting").
///
/// "Running" means a heartbeat under 12s old, so every wake from sleep (265 in one 7-day
/// run), every restart and every log rotation used to read as a host with no figures: the
/// bar collapsed to the boat, pushed its neighbours along, and grew back seconds later.
/// Now the last good snapshot stays up for `limit` seconds. A host still silent after that
/// is shown as stopped, as before - and so, at once, is one the person stopped.
///
/// `now` is SYSTEM UPTIME, which does not advance while the Mac sleeps: eight hours with
/// the lid shut is no silence at all, because the host was asleep too.
struct StatusHold {
    /// Longer than the watchdog's 30s plus a restart, so a hang it recovers never shows.
    static let limit: TimeInterval = 45
    private var last: HostStatus?
    private var lastAt: TimeInterval = 0

    mutating func step(_ live: HostStatus, now: TimeInterval, expected: Bool) -> HostStatus {
        if live.running && live.hasTick { last = live; lastAt = now; return live }
        guard expected, var held = last, now - lastAt < Self.limit else {
            if !live.running { last = nil }
            return live
        }
        if live.running {
            // Back, but with no tick line yet: the connection is live, the figures held.
            held.pid = live.pid
            held.deviceConnected = live.deviceConnected
            held.softwareOnly = live.softwareOnly
            held.hostSoftwareOnly = live.hostSoftwareOnly
        } else {
            held.catchingUp = true
        }
        return held
    }
}

/// Seconds awake since boot. See StatusHold.
func awakeNow() -> TimeInterval { ProcessInfo.processInfo.systemUptime }
