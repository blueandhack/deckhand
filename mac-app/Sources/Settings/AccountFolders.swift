import Cocoa
import SwiftUI

/// Links to existing logins. The provider keeps all credentials in its own store.
struct AccountFolder: Identifiable, Codable, Equatable {
    var id = UUID().uuidString
    var agent: String
    var dir: String
    var label: String

    static let file = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".claude/deckhand-accounts.json")

    static func load(from url: URL = file) throws -> [Self] {
        do { return try JSONDecoder().decode([Self].self, from: Data(contentsOf: url)) }
        catch CocoaError.fileReadNoSuchFile { return [] }
    }

    static func save(_ folders: [Self], to url: URL = file) throws {
        let data = try JSONEncoder().encode(folders)
        guard data.count < 65536 else { throw CocoaError(.fileWriteOutOfSpace) }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url, options: .atomic)
    }

    static func folderProblem(_ folder: Self, among folders: [Self]) -> String? {
        let url = URL(fileURLWithPath: folder.dir).resolvingSymlinksInPath()
        let main = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("." + folder.agent)
        if url.path == main.resolvingSymlinksInPath().path { return "Deckhand already tracks the default login." }
        let required = folder.agent == "codex" ? "auth.json" : ".claude.json"
        if !FileManager.default.isReadableFile(atPath: url.appendingPathComponent(required).path) {
            return "Choose a signed-in folder containing \(required)."
        }
        for other in folders where other.agent == folder.agent && other.id != folder.id {
            if URL(fileURLWithPath: other.dir).resolvingSymlinksInPath().path == url.path {
                return "This folder is already linked as \(other.label)."
            }
        }
        return nil
    }

    static func nameProblem(_ folder: Self, among folders: [Self]) -> String? {
        if folder.label.isEmpty || folder.label.utf8.count > 16 ||
            !folder.label.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) ||
                                           (48...57).contains($0) || $0 == 45 || $0 == 95 }) {
            return "Use 1–16 letters (A–Z), digits, hyphens or underscores."
        }
        for other in folders where other.agent == folder.agent && other.id != folder.id {
            if other.label.lowercased() == folder.label.lowercased() { return "Choose a different account name." }
        }
        return nil
    }
}

struct FolderStatus: Equatable {
    let state: String
    let key: String

    static func parse(_ text: String) -> [String: Self] {
        var result: [String: Self] = [:]
        for part in text.split(separator: ";") {
            let fields = part.split(separator: ":")
            guard fields.count == 3 else { continue }
            result[String(fields[0])] = Self(state: String(fields[1]), key: String(fields[2]))
        }
        return result
    }

    var detail: String {
        switch state {
        case "duplicate", "same-as-main": return "Already tracked under another login"
        case "signed-out": return "Sign in again or check the folder"
        case "backoff": return "Rate limited · will retry automatically"
        case "error": return "Refresh failed · will retry automatically"
        case "spacing": return "Waiting for the next refresh"
        case "off": return "Tracking is off"
        case "ok": return "Linked"
        default: return "Checking login…"
        }
    }
}

extension SettingsModel {
    func editFolder(for agent: AgentSwitch, existing: AccountFolder? = nil) {
        var folder: AccountFolder
        if let existing { folder = existing }
        else {
            let picker = NSOpenPanel()
            picker.canChooseDirectories = true
            picker.canChooseFiles = false
            picker.canCreateDirectories = false
            picker.showsHiddenFiles = true
            picker.directoryURL = URL(fileURLWithPath: NSHomeDirectory())
            picker.prompt = "Choose Folder"
            picker.message = agent == .codex
                ? "Choose a trusted CODEX_HOME folder containing auth.json. Deckhand will use the Codex CLI to check its limits."
                : "Choose a signed-in CLAUDE_CONFIG_DIR folder containing .claude.json. Deckhand will use its Claude Code Keychain login."
            guard picker.runModal() == .OK, let url = picker.url else { return }
            let name = url.lastPathComponent.replacingOccurrences(of: "^\\.\(agent.rawValue)-?", with: "", options: .regularExpression)
            folder = AccountFolder(agent: agent.rawValue, dir: url.path, label: String(name.prefix(16)))
        }
        if existing == nil, let problem = AccountFolder.folderProblem(folder, among: folders) {
            let notice = NSAlert()
            notice.messageText = problem
            notice.runModal()
            return
        }
        let dialog = NSAlert()
        dialog.messageText = existing == nil ? "Add \(agent.title) account" : "Rename account"
        dialog.informativeText = "Choose a short name for the menu and local log.\n" + folder.dir
        let name = NSTextField(string: folder.label)
        name.frame.size = NSSize(width: 290, height: 24)
        name.placeholderString = "Work"
        dialog.accessoryView = name
        dialog.window.initialFirstResponder = name
        dialog.addButton(withTitle: existing == nil ? "Add Account" : "Save")
        dialog.addButton(withTitle: "Cancel")
        while dialog.runModal() == .alertFirstButtonReturn {
            folder.label = name.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            if let problem = AccountFolder.nameProblem(folder, among: folders) {
                dialog.informativeText = problem + "\n" + folder.dir
                continue
            }
            var updated = folders
            if let i = updated.firstIndex(where: { $0.id == folder.id }) { updated[i] = folder }
            else { updated.append(folder) }
            saveFolders(updated)
            return
        }
    }

    func saveFolders(_ updated: [AccountFolder]) {
        do {
            try AccountFolder.save(updated)
            folders = updated
        } catch { NSAlert(error: error).runModal() }
    }
}

struct AccountFolders: View {
    @ObservedObject var m: SettingsModel
    let agent: AgentSwitch
    let enabled: Bool

    var body: some View {
        ForEach(m.folders.filter { $0.agent == agent.rawValue }) { folder in
            let status = m.s.folderStatus[folder.id]
            let account = m.s.accounts.first { $0.agent == agent.rawValue && $0.key == status?.key }
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(folder.label).fontWeight(.medium)
                    Spacer()
                    Menu {
                        Button("Rename…") { m.editFolder(for: agent, existing: folder) }
                        Button("Show in Finder") { NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: folder.dir) }
                        Divider()
                        Button("Unlink Folder") { m.saveFolders(m.folders.filter { $0.id != folder.id }) }
                    } label: { Image(systemName: "ellipsis.circle") }
                        .menuStyle(.borderlessButton).fixedSize()
                        .accessibilityLabel("Manage \(folder.label)")
                }
                let detail = !enabled ? "Tracking is off" : !m.s.running ? "Host stopped" : status?.detail ?? "Waiting for host…"
                Text(detail + " · " + (folder.dir as NSString).abbreviatingWithTildeInPath)
                    .font(.caption).foregroundStyle(.secondary).lineLimit(2).truncationMode(.middle)
                    .help(folder.dir)
                if let account, enabled, status?.state != "duplicate" {
                    HStack {
                        ForEach([AccountPlace.bar, .menu], id: \.rawValue) { place in
                            Toggle(place == .bar ? "Beside the icon" : "In the menu",
                                   isOn: Binding(get: { m.accountPrefs[account.prefKey(place)] ?? account.shown(place) },
                                                 set: { m.app?.setAccountShown(account, place, $0) }))
                                .toggleStyle(.checkbox)
                        }
                    }
                }
            }
        }
        if let error = m.folderError {
            Text(error).foregroundStyle(.secondary)
        } else {
            Button { m.editFolder(for: agent) } label: { Label("Add \(agent.title) Account…", systemImage: "plus") }
                .disabled(!enabled)
        }
    }
}
