import Foundation

// The app writes this file atomically and restarts a running host. The two
// original values keep their meanings, including for an older host.
enum DisplayMode: String, CaseIterable {
    case usage = "Usage Only"
    case sessions = "Usage & Sessions"
    case display = "Deckhand Display"

    var detail: String {
        switch self {
        case .usage: return "See limits and reset times in the menu bar. No session list, alerts, USB or Bluetooth. No hooks required."
        case .sessions: return "See usage and live sessions in the menu bar, with optional alerts. No USB or Bluetooth."
        case .display: return "Show usage and sessions on your Mac and a Deckhand display. Connect over USB or Bluetooth."
        }
    }

    static let filePath = (NSHomeDirectory() as NSString).appendingPathComponent(".claude/deckhand-display.json")

    static func parse(_ data: Data) -> Self {
        // NSNumber also bridges JSON 0/1 to Bool. Match the host's strict booleans.
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return .display }
        func flag(_ key: String) -> Bool? {
            guard let n = obj[key] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
            return n.boolValue
        }
        guard flag("display") == false else { return .display }
        return flag("usageOnly") == true ? .usage : .sessions
    }

    static var current: Self {
        // A preview never writes the person's file.
        let d = UserDefaults.standard
        let args = d.volatileDomain(forName: UserDefaults.argumentDomain)
        if args["usageOnly"] != nil && d.bool(forKey: "usageOnly") { return .usage }
        if args["softwareOnly"] != nil { return d.bool(forKey: "softwareOnly") ? .sessions : .display }
        return FileManager.default.contents(atPath: filePath).map(parse) ?? .display
    }

    var flags: [String: Bool] {
        self == .usage ? ["display": false, "usageOnly": true] : ["display": self == .display]
    }

    func write() -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: flags, options: [.sortedKeys])
        else { return "could not encode the setting" }
        let filePath = Self.filePath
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
