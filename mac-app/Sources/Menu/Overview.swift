import Cocoa
import SwiftUI

extension AppDelegate: NSPopoverDelegate {
    func configureOverview() {
        compactMenu = buildMenu()
        compactMenu.delegate = self
        guard let button = statusItem.button else { return }
        button.target = self
        button.action = #selector(toggleOverview)
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        button.setAccessibilityLabel("Deckhand")
    }

    @objc func toggleOverview(_ button: NSStatusBarButton) {
        if NSApp.currentEvent?.type == .rightMouseUp || NSApp.currentEvent?.modifierFlags.contains(.control) == true {
            showCompactMenu()
            return
        }
        if let overview { overview.performClose(nil); return }
        let panel = NSPopover()
        panel.behavior = .transient
        panel.animates = false
        panel.delegate = self
        overview = panel
        menuNeedsUpdate(compactMenu)
        guard panel.contentViewController != nil else { overview = nil; return }
        panel.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        button.highlight(true)
    }

    func showCompactMenu() {
        overview?.performClose(nil)
        guard let button = statusItem.button else { return }
        compactMenu.popUp(positioning: nil, at: NSPoint(x: 0, y: button.bounds.minY), in: button)
    }

    func popoverDidClose(_ notification: Notification) {
        guard notification.object as? NSPopover === overview else { return }
        overview = nil
        statusItem.button?.highlight(false)
    }

    func updateOverview(_ panel: NSPopover, report: UsageReport, status: HostStatus, normal: Bool) {
        let screen = statusItem?.button?.window?.screen ?? NSScreen.main
        let view = Overview(app: self, report: report, status: status, normal: normal,
                            available: (screen?.visibleFrame.height ?? 760) - 52)
        if let host = panel.contentViewController as? NSHostingController<Overview> {
            host.rootView = view
        } else {
            let host = NSHostingController(rootView: view)
            host.sizingOptions = []
            panel.contentViewController = host
        }
        if panel.contentSize != view.size { panel.contentSize = view.size }
    }
}

struct HarborScene: View {
    @Environment(\.colorScheme) private var scheme
    let width: CGFloat
    let height: CGFloat

    var body: some View {
        Image(nsImage: Harbor.scene(width: width, height: height, dark: scheme == .dark))
            .frame(width: width, height: height)
            .accessibilityHidden(true)
    }
}

struct Overview: View {
    unowned let app: AppDelegate
    let report: UsageReport
    let status: HostStatus
    let normal: Bool
    let available: CGFloat
    @AppStorage("overview.remaining") private var left = true
    @AppStorage("overview.clock") private var clock = false
    private static let logo = deckhandPaperBoatImage(size: 23, style: .solid, colourful: true)

    private var activity: [NSMenuItem] {
        ([app.sessionsHeader] + app.sessionRows + [app.moreSessions, app.voiceHeader, app.voiceHeard, app.voiceReplyItem])
            .filter { !$0.isHidden }
    }
    private var displayInfo: Bool { normal && !status.softwareOnly && report.summary.tightest != nil }
    private var hasData: Bool { !report.sections.isEmpty }
    private var hasMarker: Bool {
        report.sections.contains { !$0.stale && $0.rows.contains { $0.marker(remaining: left) != nil } }
    }
    private var listHeight: CGFloat {
        let rows = report.sections.reduce(0) { $0 + 48 + 26 * $1.rows.count }
        let sessions = activity.reduce(0) { $0 + ($1.representedObject is SessionRow ? 43 : 26) }
        return CGFloat(rows + sessions + (activity.isEmpty ? 0 : 16) + (displayInfo ? 54 : 0))
    }
    var size: NSSize {
        let fixed: CGFloat = 48 + 120 + (hasData ? 44 : 8) + 46
        return NSSize(width: 396, height: fixed + min(listHeight, max(96, available - fixed)))
    }

    private func perform(_ action: () -> Void) {
        app.overview?.performClose(nil)
        action()
    }
    private var resetLabel: String { clock ? "Resets at" : "Resets in" }

    var body: some View {
        VStack(spacing: 0) {
            toolbar.frame(height: 48)
            headline.frame(height: 120)
            if hasData {
                HStack {
                    Picker("Show usage as", selection: $left) {
                        Text("Used").tag(false)
                        Text("Left").tag(true)
                    }
                    .labelsHidden().pickerStyle(.segmented).fixedSize()
                    Spacer()
                    Button { clock.toggle() } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "clock")
                            Text(resetLabel)
                            Image(systemName: "chevron.up.chevron.down").font(.system(size: 10, weight: .medium))
                        }
                    }
                    .buttonStyle(OverviewButton()).foregroundStyle(Color(nsColor: Harbor.blue))
                    .help(clock ? "Show time until reset" : "Show local reset times")
                }
                .padding(.horizontal, 20).frame(height: 44)
            } else {
                Spacer().frame(height: 8)
            }
            if listHeight > 0 {
                ScrollView {
                    VStack(spacing: 0) {
                        if displayInfo {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(message(app.statusLine)).fontWeight(.medium)
                                Text(message(app.deviceLine)).font(.callout).foregroundStyle(.secondary)
                            }.frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
                        }
                        if !activity.isEmpty { activityRows }
                        ForEach(report.sections.indices, id: \.self) { i in
                            account(report.sections[i])
                        }
                    }
                    .padding(.horizontal, 20)
                }.scrollBounceBehavior(.basedOnSize)
            }
            HStack {
                Button { perform(app.openAgents) } label: {
                    Label("Manage accounts", systemImage: "person.2")
                }.buttonStyle(.link)
                Spacer()
                if !status.running {
                    Button("Start Deckhand") { perform(app.toggleHost) }.disabled(!app.startStop.isEnabled)
                } else if status.modePending {
                    Button("Restart") { perform(app.restartHost) }.disabled(!app.startStop.isEnabled)
                } else if hasMarker {
                    HStack(spacing: 6) {
                        Capsule().frame(width: 2, height: 11)
                        Text(left ? "Time left" : "Time elapsed")
                    }
                    .font(.callout).foregroundStyle(.secondary)
                    .help("The mark shows where usage would be at a steady pace across the entire window.")
                }
            }
            .padding(.horizontal, 20).frame(height: 46)
            .overlay(alignment: .top) { Divider() }
        }
        .frame(width: size.width, height: size.height)
        .background(Color(nsColor: Harbor.ink(0xfcfdff, 0x1e2229)))
    }

    private var toolbar: some View {
        HStack(spacing: 8) {
            Image(nsImage: Self.logo).accessibilityHidden(true)
            Text("Deckhand").font(.system(size: 16, weight: .bold, design: .rounded))
            Spacer()
            Button { perform(app.openSettings) } label: {
                Image(systemName: "gearshape").frame(width: 24, height: 26)
            }.buttonStyle(.borderless).help("Settings").accessibilityLabel("Settings")
            Menu {
                Button("Compact Menu") { perform(app.showCompactMenu) }
                Divider()
                Button(app.startStop.title) { perform(app.toggleHost) }.disabled(!app.startStop.isEnabled)
                if !app.pairItem.isHidden { Button(app.pairItem.title) { perform(app.openPairWindow) } }
                if isBundled { Button("Check for Updates…") { perform(app.checkForUpdates) } }
                Divider()
                Button("Quit Deckhand") { perform(app.quit) }
            } label: {
                Image(systemName: "ellipsis.circle").frame(width: 24, height: 26)
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .help("More actions").accessibilityLabel("More actions")
        }
        .font(.system(size: 16)).foregroundStyle(Color(nsColor: Harbor.text))
        .padding(.horizontal, 18)
    }

    private func message(_ item: NSMenuItem) -> String {
        (item.attributedTitle?.string ?? item.title).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var headline: some View {
        HarborScene(width: 364, height: 120)
            .overlay(alignment: .leading) {
                VStack(alignment: .leading, spacing: 3) {
                    if normal, let limit = report.summary.tightest {
                        Text(limit.used == 100 ? "Limit reached" : "Closest to limit")
                            .font(.system(size: 11, weight: .medium)).foregroundStyle(Color(nsColor: Harbor.detail))
                        Text(limit.name).font(.system(size: 14, weight: .semibold))
                            .lineLimit(1).minimumScaleFactor(0.83).truncationMode(.middle).help(limit.name)
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text("\(left ? 100 - limit.used : limit.used)%")
                                .font(.system(size: 36, weight: .bold, design: .rounded))
                                .foregroundStyle(Color(nsColor: limit.used >= 95 ? Harbor.red : Harbor.text))
                            Text(left ? "left" : "used").font(.system(size: 16, weight: .medium))
                        }
                        Text(limit.reset.map { r in
                            r <= 0 ? "Reset due now" : resetLabel + " " + (clock ? resetClock(r) : humanMinutes(r))
                        } ?? "Reset time unknown")
                        .font(.system(size: 13, weight: .medium)).lineLimit(1).minimumScaleFactor(0.85)
                    } else {
                        Text(message(app.statusLine).trimmingCharacters(in: CharacterSet(charactersIn: "◦◌●⚠ "))).font(.system(size: 17, weight: .bold, design: .rounded))
                        Text(message(app.deviceLine)).font(.callout).lineLimit(3).help(message(app.deviceLine))
                    }
                }
                .foregroundStyle(Color(nsColor: Harbor.text))
                .frame(width: 186, alignment: .leading).padding(.leading, 16)
                .accessibilityElement(children: .combine)
            }
    }

    private var activityRows: some View {
        VStack(spacing: 0) {
            ForEach(activity, id: \.self) { item in
                if let row = item.representedObject as? SessionRow {
                    Button { perform { performTarget(sessionTarget(row)) } } label: {
                        HStack(spacing: 8) {
                            Text(sessionAgentTag(row.agent).trimmingCharacters(in: .whitespaces))
                                .font(.caption.monospaced()).foregroundStyle(.secondary).frame(width: 38, alignment: .leading)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(row.name).fontWeight(.medium)
                                if !row.title.isEmpty { Text(row.title).font(.callout).foregroundStyle(.secondary) }
                            }
                            Spacer(minLength: 4)
                            Text(sessionState(row)).font(.callout.weight(.medium))
                                .foregroundStyle(Color(nsColor: row.status == "asking" ? Harbor.orange : Harbor.detail))
                                .fixedSize()
                        }.lineLimit(1).frame(height: 43).contentShape(Rectangle())
                    }
                    .buttonStyle(OverviewButton()).disabled(!item.isEnabled).help(item.toolTip ?? "")
                } else {
                    Text(AttributedString(item.attributedTitle ?? NSAttributedString(string: item.title)))
                        .lineLimit(1).frame(maxWidth: .infinity, minHeight: 26, alignment: .leading)
                }
            }
        }.padding(.vertical, 8).overlay(alignment: .top) { Divider() }
    }

    private func account(_ section: UsageReport.Section) -> some View {
        VStack(spacing: 0) {
            Button { perform(app.openAgents) } label: {
                HStack(spacing: 7) {
                    Image(systemName: section.agent.glyph).foregroundStyle(Color(nsColor: section.agent.tint))
                        .frame(width: 18)
                    Text(section.title).font(.system(size: 14, weight: .semibold)).lineLimit(1)
                    Spacer(minLength: 4)
                    Text(section.ageNote).font(.callout)
                        .foregroundStyle(Color(nsColor: section.stale ? Harbor.orange : Harbor.detail))
                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
                }.frame(height: 37).contentShape(Rectangle())
            }.buttonStyle(OverviewButton()).help("Manage \(section.title) and other accounts")
            ForEach(section.rows.indices, id: \.self) { i in
                let row = section.rows[i]
                let tip = section.tooltip(row)
                HStack(spacing: 8) {
                    Text(row.title).frame(width: 73, alignment: .leading)
                    UsageMeter(row: row, left: left, stale: section.stale)
                    Text(section.stale ? "—" : row.resetText(clock: clock)).font(.callout).foregroundStyle(Color(nsColor: Harbor.detail))
                        .frame(width: 99, alignment: .trailing)
                }
                .lineLimit(1).minimumScaleFactor(0.83).monospacedDigit().frame(height: 26)
                .contentShape(Rectangle()).help(tip)
                .accessibilityElement(children: .ignore).accessibilityLabel(tip)
            }
        }
        .padding(.bottom, 11).overlay(alignment: .top) { Divider() }
    }
}

private struct UsageMeter: View {
    let row: UsageReport.Row
    let left: Bool
    let stale: Bool
    var body: some View {
        let used = row.window.pct ?? 0
        let value = row.value(remaining: left)
        let warning = used >= 95 ? Harbor.red : (used >= 80 ? Harbor.orange : nil)
        HStack(spacing: 8) {
            GeometryReader { g in
                let width = g.size.width
                ZStack(alignment: .leading) {
                    Capsule().fill(Color(nsColor: Harbor.detail).opacity(0.16)).frame(height: 7)
                    if let value {
                        Capsule().fill(Color(nsColor: stale ? .secondaryLabelColor : (warning ?? Harbor.sea)))
                            .frame(width: max(0, width * CGFloat(min(100, value)) / 100), height: 7)
                        if !stale, let pace = row.marker(remaining: left) {
                            Capsule().fill(Color(nsColor: Harbor.text))
                                .frame(width: 2, height: 12)
                                .offset(x: (width - 2) * CGFloat(pace) / 100)
                        }
                    }
                }.frame(height: 12)
            }.frame(height: 12)
            Text(value.map { "\($0)%" } ?? "—").fontWeight(.semibold)
                .foregroundStyle(Color(nsColor: stale ? .secondaryLabelColor : (warning ?? Harbor.text)))
                .frame(width: 43, alignment: .trailing)
        }
    }
}

/// A full-width click target with pointer feedback and native keyboard focus.
struct OverviewButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Highlight(configuration: configuration)
    }

    private struct Highlight: View {
        let configuration: ButtonStyle.Configuration
        @State private var hovering = false
        var body: some View {
            configuration.label
                .background(RoundedRectangle(cornerRadius: 7)
                    .fill(Color(nsColor: Harbor.sea).opacity(configuration.isPressed ? 0.18 : (hovering ? 0.09 : 0)))
                    .padding(.horizontal, -5))
                .onHover { hovering = $0 }
        }
    }
}
