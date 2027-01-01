import Cocoa

/// Both presentations use the same visibility, age, ordering and window rules.
/// The host never needs to know how the person prefers to read a percentage.
struct UsageReport {
    struct Row {
        let window: UsageWindow
        var shortName: String?
        var group: String?
        var title: String { shortName ?? windowName(window.min) }

        func value(remaining: Bool) -> Int? {
            window.pct.map { remaining ? 100 - $0 : $0 }
        }

        func marker(remaining: Bool) -> Int? {
            guard window.pct != nil, let elapsed = pacePct(resetInMin: window.reset, windowMin: window.min)
            else { return nil }
            return remaining ? 100 - elapsed : elapsed
        }

        func resetText(clock: Bool) -> String {
            guard let reset = window.reset else { return "—" }
            if reset <= 0 { return "Due now" }
            return clock ? resetClock(reset) : humanMinutes(reset)
        }
    }

    struct Section {
        let agent: AgentSwitch
        let title: String
        let age: Int?
        let rows: [Row]
        var extra: UsageAccount?
        var stale: Bool { (age ?? 0) > QUOTA_STALE_SEC }
        var ageNote: String {
            guard let age, age >= 0 else { return "Update time unknown" }
            if stale { return "Stale · \(humanMinutes(age / 60)) old" }
            return age < 60 ? "Updated just now" : "Updated \(humanMinutes(age / 60)) ago"
        }
        func formatted(_ row: Row) -> (NSAttributedString, String) {
            let w = row.window
            let (title, tip) = quotaRow(w.min, w.pct, w.reset, stale: stale, name: row.shortName,
                                        fullName: row.group == nil ? nil : windowName(w.min))
            return (title, labelled(tip, group: row.group))
        }

        func tooltip(_ row: Row) -> String {
            guard let pct = row.window.pct else { return formatted(row).1 }
            let tip = quotaDescription(name: windowName(row.window.min), pct: pct, reset: row.window.reset,
                                       pace: row.marker(remaining: false), stale: stale)
            return labelled(tip, group: row.group)
        }

        private func labelled(_ tip: String, group: String?) -> String {
            if let group {
                return group + ", " + tip.prefix(1).lowercased() + tip.dropFirst()
                    + "\nRead from Antigravity or the agy CLI."
            }
            guard let extra else { return tip }
            let source = agent == .claude ? "its own CLAUDE_CONFIG_DIR" : "separate from ~/.codex"
            return "\(agent.title) account “\(extra.label)” (\(source)) · " + tip
        }
    }

    private(set) var sections: [Section] = []
    private(set) var summary = UsageSummary()
    static let modelLimit = 6

    init(_ s: HostStatus) {
        for agent in [AgentSwitch.claude, .codex] {
            let extras = s.accounts.filter { $0.agent == agent.rawValue && $0.shown(.menu) }.prefix(MAX_EXTRA_ACCOUNTS)
            let claude = agent == .claude
            let title = claude ? "Claude" : "Codex"
            let suffix = extras.isEmpty ? "" : (claude ? " · default" : " · signed in")
            var windows = claude
                ? [UsageWindow(min: WINDOW_5H_MIN, pct: s.pct5h, reset: s.reset5h),
                   UsageWindow(min: WINDOW_7D_MIN, pct: s.pct7d, reset: s.reset7d)]
                : [UsageWindow(min: s.cxWinMin, pct: s.cxPct, reset: s.cxReset),
                   UsageWindow(min: s.cx2WinMin, pct: s.cx2Pct, reset: s.cx2Reset)]
            if !claude && s.cx2Pct == nil { windows.removeLast() }
            if agent.inMenu && windows.contains(where: { $0.pct != nil }) {
                sections.append(Section(agent: agent, title: title + suffix, age: claude ? s.quotaAgeSec : s.cxAgeSec,
                                        rows: windows.map { Row(window: $0) }))
            }
            for a in extras {
                sections.append(Section(agent: agent, title: title + " · " + a.label, age: a.ageSec,
                                        rows: a.windows.prefix(2).map { Row(window: $0) }, extra: a))
            }
        }

        // Name non-general Gemini groups explicitly, even when one is primary.
        var rows: [Row] = []
        let primary = GeminiGroup.primary(s.gemini)
        for g in AgentSwitch.antigravity.inMenu ? s.gemini : [] {
            let isPrimary = g.name == primary?.name
            guard isPrimary || GeminiGroup.isOwn(g) || g.buckets.contains(where: { $0.pct > 0 }) else { continue }
            let n = g.name.lowercased()
            let name = n.contains("argon") ? "Argon" : (n.contains("claude") ? "C/GPT"
                       : (n == "gemini models" ? "Gemini" : String(g.name.prefix(6))))
            for b in g.buckets {
                let w = b.window == "weekly" ? "7d" : b.window
                let short = isPrimary && n == "gemini models" ? nil : name + " " + w
                rows.append(Row(window: UsageWindow(min: geminiWindowMinutes(b.window), pct: b.pct, reset: b.reset),
                                shortName: short, group: g.name))
            }
        }
        if !rows.isEmpty {
            sections.append(Section(agent: .antigravity, title: "Antigravity", age: s.gmAgeSec,
                                    rows: Array(rows.prefix(Self.modelLimit))))
        }
        for section in sections {
            for row in section.rows {
                summary.include(section.title + " · " + row.title, pct: row.window.pct,
                                reset: row.window.reset, age: section.age)
            }
        }
    }
}

// The compact, keyboard-navigable alternate menu still uses fixed slots so
// a live update never removes the menu item under the pointer.
extension AppDelegate {
    func renderQuotas(_ report: UsageReport, showAge: Bool) {
        let primary: [AgentSwitch: AccountSlot] = [
            .claude: AccountSlot(header: claudeHeader, rows: [q5, q7]),
            .codex: AccountSlot(header: codexHeader, rows: [cxLine, cx2Line]),
            .antigravity: AccountSlot(header: geminiHeader, rows: geminiRows)
        ]
        for (agent, first) in primary {
            let sections = report.sections.filter { $0.agent == agent }
            let extra = sections.filter { $0.extra != nil }
            let slots = [first] + (accountPools[agent] ?? [])
            for (index, slot) in slots.enumerated() {
                let section = index == 0 ? sections.first(where: { $0.extra == nil }) :
                    (index <= extra.count ? extra[index - 1] : nil)
                guard let section else { slot.items.forEach { $0.isHidden = true }; continue }
                slot.header.attributedTitle = usageHeading(section.title, note: section.stale || showAge ? section.ageNote : "")
                slot.header.isHidden = false
                for (i, item) in slot.rows.enumerated() {
                    item.isHidden = i >= section.rows.count
                    if !item.isHidden { (item.attributedTitle, item.toolTip) = section.formatted(section.rows[i]) }
                }
            }
        }
    }
}
