import Cocoa

/// Resolution-independent artwork for the overview and General pane. Coordinates
/// start at the upper left. No asset downloads, animation or background timer.
enum Harbor {
    static func color(_ hex: Int, _ alpha: CGFloat = 1) -> NSColor {
        NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255,
                blue: CGFloat(hex & 255) / 255, alpha: alpha)
    }

    static func ink(_ light: Int, _ dark: Int) -> NSColor {
        NSColor(name: nil) { appearance in
            color(appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light)
        }
    }

    static let blue = ink(0x1260b4, 0x83c6ff)
    static let text = ink(0x132943, 0xf1f7ff)
    static let detail = ink(0x49617c, 0xb8cce2)
    static let sea = ink(0x237fc2, 0x64baf7)
    static let orange = ink(0xb14c13, 0xffb37c)
    static let red = ink(0xb82d34, 0xff9c96)

    static func scene(width: CGFloat, height: CGFloat, dark: Bool) -> NSImage {
        NSImage(size: NSSize(width: width, height: height), flipped: true) { rect in
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            NSBezierPath(roundedRect: rect, xRadius: 15, yRadius: 15).addClip()
            let paper = color(dark ? 0x182f49 : 0xe8f4ff)
            paper.setFill()
            rect.fill()
            let t = NSAffineTransform()
            t.translateX(by: width - 360, yBy: 0)
            t.scaleX(by: 1, yBy: height / 120)
            t.concat()
            let bounds = NSRect(x: 0, y: 0, width: 360, height: 120)
            func palette(_ light: Int, _ night: Int) -> NSColor { color(dark ? night : light) }
            func shape(_ pts: [(CGFloat, CGFloat)], _ c: NSColor) {
                let path = NSBezierPath()
                for (i, p) in pts.enumerated() {
                    let point = NSPoint(x: p.0, y: p.1)
                    if i == 0 { path.move(to: point) } else { path.line(to: point) }
                }
                path.close()
                c.setFill()
                path.fill()
            }
            func dash(_ x: CGFloat, _ y: CGFloat, _ length: CGFloat, _ c: NSColor, _ h: CGFloat = 1) {
                c.setFill()
                NSBezierPath(roundedRect: NSRect(x: x, y: y, width: length, height: h),
                             xRadius: h / 2, yRadius: h / 2).fill()
            }
            NSGradient(starting: palette(0xaad8fb, 0x112442), ending: palette(0xffefcf, 0x5478a4))?
                .draw(in: NSRect(x: 0, y: 0, width: 360, height: 85), angle: 90)
            let sun = palette(0xffc26b, 0xfff4d9)
            let disc = NSRect(x: 294, y: 17, width: 34, height: 34)
            for i in [12, 6, 0] {
                sun.withAlphaComponent(i == 0 ? 1 : 0.13).setFill()
                NSBezierPath(ovalIn: disc.insetBy(dx: -CGFloat(i), dy: -CGFloat(i))).fill()
            }
            if dark {
                for (x,y) in [(201, 15), (229, 29), (273, 14), (339, 35), (254, 9), (322, 51), (217, 43), (344, 12)] {
                    dash(CGFloat(x), CGFloat(y), 1.8, color(0xffffff, 0.8), 1.8)
                }
            } else {
                let haze = color(0xffffff, 0.7)
                dash(310, 40, 39, haze, 2)
                dash(325, 36, 35, haze, 1.5)
                dash(187, 43, 47, haze, 1.5)
                for (x, y, w): (CGFloat,CGFloat,CGFloat) in [(232,24,6), (214,31,4), (244,15,3.5)] {
                    let bird = NSBezierPath()
                    bird.move(to: NSPoint(x:x-w, y:y-2))
                    bird.curve(to: NSPoint(x:x, y:y+1), controlPoint1: NSPoint(x:x-w/2,y:y-2), controlPoint2: NSPoint(x:x-1,y:y))
                    bird.curve(to: NSPoint(x:x+w, y:y-3), controlPoint1: NSPoint(x:x+1,y:y-2), controlPoint2: NSPoint(x:x+w/2,y:y-3))
                    bird.lineWidth = 1.25
                    bird.lineCapStyle = .round
                    color(0x325779).setStroke()
                    bird.stroke()
                }
            }
            // The far headland, then the closer ridge and three bands of water.
            shape([(130,77),(173,56),(185,58),(208,49),(228,61),(250,55),(288,71),(332,52),(339,54),(360,42),(360,85),(130,85)], palette(0x94bdd3,0x35587d))
            shape([(144,78),(198,58),(208,63),(216,62),(240,72),(298,73),(322,64),(331,65),(360,54),(360,83),(144,83)], palette(0x598eab,0x223f61))
            shape([(0,75),(360,75),(360,120),(0,120)], palette(0x6cb9cf,0x2d678a))
            shape([(96,92),(189,86),(215,87),(262,94),(310,91),(360,84),(360,120),(96,120)], palette(0x328ab6,0x195176))
            shape([(81,109),(179,96),(230,105),(292,111),(360,98),(360,120),(81,120)], palette(0x15639f,0x0f385e))
            for (x,y,w) in [(305,77,20),(296,80,29),(303,83,14),(308,86,19),(337,89,9),(320,95,23),(308,99,10),(218,95,12),(227,99,19),(248,111,13),(332,108,14),(283,116,14)] {
                dash(CGFloat(x), CGFloat(y), CGFloat(w), color(0xffffff, 0.48), 1.3)
            }
            // Folded paper boat, with a broken reflection below its keel.
            dash(240, 92, 64, color(0x073765, 0.34), 3)
            shape([(235,69),(262,32),(264,72)], color(0xfafcff))
            shape([(262,32),(285,64),(264,72)], color(0xb5d7ed))
            shape([(222,62),(260,73),(310,58),(283,92),(247,92)], color(0xffffff))
            shape([(222,62),(261,74),(247,92)], color(0xd6eaf9))
            shape([(247,92),(260,73),(310,58)], color(0x4193d9))
            shape([(247,92),(310,58),(283,92)], color(0x1765b9))
            shape([(260,73),(276,68),(247,92)], color(0x1a5297))
            dash(250, 96, 34, color(0xffffff,0.57), 1.8)
            dash(262, 100, 31, color(0xffffff,0.36))
            dash(251, 104, 18, color(0xffffff,0.32))
            NSGradient(colors: [paper, paper, paper.withAlphaComponent(0), paper.withAlphaComponent(0)],
                       atLocations: [0, 0.39, 0.66, 1], colorSpace: .sRGB)?.draw(in: bounds, angle: 0)
            return true
        }
    }
}

extension AgentSwitch {
    var glyph: String {
        switch self {
        case .claude: return "sun.max.fill"
        case .codex: return "terminal.fill"
        case .antigravity: return "sparkles"
        }
    }
    var tint: NSColor {
        switch self {
        case .claude: return Harbor.ink(0xcd613c, 0xff9976)
        case .codex: return Harbor.blue
        case .antigravity: return Harbor.ink(0x197a73, 0x63dace)
        }
    }
}
