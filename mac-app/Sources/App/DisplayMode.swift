import Foundation

// MARK: - Software only: Deckhand with no display
//
// Asked for 2026-12-21: "a new mode, will not show waiting for a display, so software
// only". Someone without the board still gets sessions and usage in the menu bar, and
// the menu should not spend its first line asking them to plug in hardware they do not
// own.
//
// THE FILE IS THE TRUTH, as with the Agents switches: ~/.claude/deckhand-display.json,
// `{"display":false}`, read by the host at startup (host/display-mode.mjs) - there it
// means no USB port is opened and Bluetooth is never started. Only a literal `false` is
// software only; absent or malformed is a display, as before the file existed.
//
// The host reads it ONCE, so changing it restarts the host (setSoftwareOnly in
// AppDelegate), and the heartbeat's `softwareOnly` says which mode the RUNNING host
// started in - HostStatus.hostSoftwareOnly.

enum DisplayMode {
    static let filePath = (NSHomeDirectory() as NSString).appendingPathComponent(".claude/deckhand-display.json")

    /// For --menu-dump / previews: the argument domain (`-softwareOnly YES`) wins over the
    /// file, so a preview never has to write the file a running host reads.
    static var softwareOnly: Bool {
        if let v = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)["softwareOnly"] {
            return (v as? Bool) ?? ((v as? String).map { ["yes", "true", "1"].contains($0.lowercased()) } ?? false)
        }
        guard let data = FileManager.default.contents(atPath: filePath),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        // `as? Bool` alone would also take a JSON 0 for false (NSNumber bridges); the
        // host takes only a literal false, so check it is a real boolean.
        guard let n = obj["display"] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return false }
        return n.boolValue == false
    }

    /// Writes the file atomically, so the host never reads half of it. Returns an error
    /// string for the caller to show, or nil.
    @discardableResult
    static func write(softwareOnly: Bool) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: ["display": !softwareOnly], options: [.sortedKeys])
        else { return "could not encode the setting" }
        do {
            try FileManager.default.createDirectory(atPath: (filePath as NSString).deletingLastPathComponent,
                                                    withIntermediateDirectories: true)
            try data.write(to: URL(fileURLWithPath: filePath), options: .atomic)
            return nil
        } catch {
            NSLog("Deckhand: could not write %@: %@", filePath, error.localizedDescription)
            return error.localizedDescription
        }
    }
}
