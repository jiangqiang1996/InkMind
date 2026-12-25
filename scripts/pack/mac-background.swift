// Run from the repository root with swift scripts/pack/mac-background.swift.
// Finder positions (in points) live in electron-builder.yml. Leave the icon row empty.
import AppKit

func color(_ rgb: Int, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
            blue: CGFloat(rgb & 255) / 255, alpha: alpha)
}
func text(_ value: String, _ x: CGFloat, _ y: CGFloat, _ size: CGFloat, _ weight: NSFont.Weight, _ ink: Int) {
    (value as NSString).draw(at: NSPoint(x: x, y: y), withAttributes: [
        .font: NSFont.systemFont(ofSize: size, weight: weight), .foregroundColor: color(ink)
    ])
}
func star(_ x: CGFloat, _ y: CGFloat, _ r: CGFloat) {
    let p = NSBezierPath()
    for i in 0...7 {
        let d = i % 2 == 0 ? r : r * 0.38
        let angle = CGFloat(i) * .pi / 4
        let pt = NSPoint(x: x + d * cos(angle), y: y + d * sin(angle))
        if i == 0 { p.move(to: pt) } else { p.line(to: pt) }
    }
    p.close()
    color(0xe18436).setFill()
    p.fill()
}
func draw() {
    let canvas = NSRect(x: 0, y: 0, width: 780, height: 460)
    NSGradient(colors: [color(0xfff6ea), color(0xfffdf9), color(0xfff5e8)])!.draw(in: canvas, angle: 70)
    // A fan of page edges, in the two warm tones of the InkMind icon.
    for i in 0...52 {
        let t = CGFloat(i) / 52
        let p = NSBezierPath()
        p.move(to: .init(x: 250 + t * 240, y: -8))
        p.curve(to: .init(x: 805, y: 23 + 159 * t),
                controlPoint1: .init(x: 410 + 48 * t, y: 14 + 215 * t),
                controlPoint2: .init(x: 562 + 120 * t, y: 155 - 188 * t))
        color(0xf59a47, 0.26 + 0.16 * t).setStroke()
        p.lineWidth = 0.72
        p.stroke()
    }
    for i in 0...34 {
        let t = CGFloat(i) / 34
        let p = NSBezierPath()
        p.move(to: .init(x: 440 + t * 170, y: 465))
        p.curve(to: .init(x: 800, y: 231 + 167 * t),
                controlPoint1: .init(x: 590 + 46 * t, y: 350 + 142 * t),
                controlPoint2: .init(x: 740 + 44 * t, y: 490 - 162 * t))
        color(0xeaa05b, 0.24).setStroke()
        p.lineWidth = 0.8
        p.stroke()
    }
    text("墨灵  InkMind", 46, 32, 32, .bold, 0x30251e)
    text("将「墨灵」拖入「应用程序」文件夹即可安装。", 48, 84, 15, .medium, 0x66544a)
    star(682, 117, 10)
    star(701, 104, 4)
    let arrow = NSBezierPath()
    arrow.move(to: .init(x: 356, y: 194))
    arrow.line(to: .init(x: 424, y: 194))
    arrow.move(to: .init(x: 414, y: 184))
    arrow.line(to: .init(x: 424, y: 194))
    arrow.line(to: .init(x: 414, y: 204))
    arrow.lineWidth = 2.8
    arrow.lineCapStyle = .round
    arrow.lineJoinStyle = .round
    color(0xd57227).setStroke()
    arrow.stroke()
    color(0x915224, 0.20).setFill()
    NSRect(x: 48, y: 305, width: 684, height: 1).fill()
    text("首次打开", 48, 325, 15, .semibold, 0x332720)
    text("系统设置  →  隐私与安全性  →  仍要打开", 48, 353, 15, .semibold, 0xa4430b)
}

for scale in [1, 2] {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 780 * scale, pixelsHigh: 460 * scale,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0)!
    rep.size = NSSize(width: 780, height: 460)
    NSGraphicsContext.saveGraphicsState()
    let base = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = NSGraphicsContext(cgContext: base.cgContext, flipped: true)
    base.cgContext.translateBy(x: 0, y: 460)
    base.cgContext.scaleBy(x: 1, y: -1)
    draw()
    NSGraphicsContext.restoreGraphicsState()
    let suffix = scale == 2 ? "@2x" : ""
    try rep.representation(using: .png, properties: [:])!.write(
        to: URL(fileURLWithPath: "resources/installer/mac" + suffix + ".png"))
}
