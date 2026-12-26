#!/bin/sh
# Generates a macOS .icns icon from web/public/icons/icon.svg using stock macOS tools.
# Usage: ./make-icon.sh [svg-path] [output-icns-path]
set -eu

script_dir=$(cd "$(dirname "$0")" && pwd)
svg_path=${1:-"$script_dir/../web/public/icons/icon.svg"}
out_path=${2:-"$script_dir/build/AppIcon.icns"}

[ -f "$svg_path" ] || { echo "error: SVG not found: $svg_path" >&2; exit 1; }

tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT
iconset="$tmp_dir/AppIcon.iconset"
mkdir -p "$iconset"
mkdir -p "$(dirname "$out_path")"

swift - "$svg_path" "$iconset" <<'SWIFT'
import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

enum Shape {
    case rect(x: CGFloat, y: CGFloat, w: CGFloat, h: CGFloat, rx: CGFloat, fill: CGColor?, stroke: CGColor?, strokeWidth: CGFloat, opacity: CGFloat)
    case polygon(points: [CGPoint], fill: CGColor?, opacity: CGFloat)
}

func parseHexColor(_ raw: String?) -> CGColor? {
    guard let raw = raw, raw != "none" else { return nil }
    let hex = raw.hasPrefix("#") ? String(raw.dropFirst()) : raw
    guard hex.count == 6, let val = UInt32(hex, radix: 16) else {
        fputs("error: unsupported SVG color '\(raw)'\n", stderr)
        exit(1)
    }
    let r = CGFloat((val >> 16) & 0xff) / 255.0
    let g = CGFloat((val >> 8) & 0xff) / 255.0
    let b = CGFloat(val & 0xff) / 255.0
    return CGColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
}

func parseCGFloat(_ raw: String?, default fallback: CGFloat = 0) -> CGFloat {
    guard let raw = raw else { return fallback }
    guard let d = Double(raw) else {
        fputs("error: invalid number '\(raw)' in SVG\n", stderr)
        exit(1)
    }
    return CGFloat(d)
}

final class SimpleSVGParser: NSObject, XMLParserDelegate {
    var viewBoxWidth: CGFloat = 512
    var viewBoxHeight: CGFloat = 512
    var shapes: [Shape] = []
    var parseError: String?

    func parser(_ parser: XMLParser, didStartElement elementName: String,
                namespaceURI: String?, qualifiedName qName: String?,
                attributes attr: [String: String] = [:]) {
        switch elementName {
        case "svg":
            if let vb = attr["viewBox"] {
                let parts = vb.split { $0 == " " || $0 == "," }.compactMap { Double($0) }
                if parts.count == 4 {
                    viewBoxWidth = CGFloat(parts[2])
                    viewBoxHeight = CGFloat(parts[3])
                }
            }
        case "rect":
            let x = parseCGFloat(attr["x"])
            let y = parseCGFloat(attr["y"])
            let w = parseCGFloat(attr["width"])
            let h = parseCGFloat(attr["height"])
            let rx = parseCGFloat(attr["rx"])
            let fill = parseHexColor(attr["fill"])
            let stroke = parseHexColor(attr["stroke"])
            let strokeWidth = parseCGFloat(attr["stroke-width"])
            let opacity = parseCGFloat(attr["opacity"], default: 1.0)
            shapes.append(.rect(x: x, y: y, w: w, h: h, rx: rx, fill: fill, stroke: stroke, strokeWidth: strokeWidth, opacity: opacity))
        case "polygon":
            guard let ptsAttr = attr["points"] else {
                parseError = "polygon missing points attribute"
                parser.abortParsing()
                return
            }
            var pts: [CGPoint] = []
            for pair in ptsAttr.split(whereSeparator: { $0.isWhitespace }) {
                let coords = pair.split(separator: ",")
                guard coords.count == 2, let x = Double(coords[0]), let y = Double(coords[1]) else {
                    parseError = "invalid polygon point '\(pair)'"
                    parser.abortParsing()
                    return
                }
                pts.append(CGPoint(x: x, y: y))
            }
            let fill = parseHexColor(attr["fill"])
            let opacity = parseCGFloat(attr["opacity"], default: 1.0)
            shapes.append(.polygon(points: pts, fill: fill, opacity: opacity))
        default:
            parseError = "unsupported SVG element <\(elementName)>"
            parser.abortParsing()
        }
    }
}

let svgURL = URL(fileURLWithPath: CommandLine.arguments[1])
let iconsetURL = URL(fileURLWithPath: CommandLine.arguments[2])

guard let xmlParser = XMLParser(contentsOf: svgURL) else {
    fputs("error: failed to open \(svgURL.path)\n", stderr)
    exit(1)
}
let delegate = SimpleSVGParser()
xmlParser.delegate = delegate
if !xmlParser.parse() {
    let msg = delegate.parseError ?? xmlParser.parserError?.localizedDescription ?? "unknown XML error"
    fputs("error: failed to parse \(svgURL.path): \(msg)\n", stderr)
    exit(1)
}
guard !delegate.shapes.isEmpty else {
    fputs("error: no shapes found in \(svgURL.path)\n", stderr)
    exit(1)
}

let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
let shadowColor = CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.32)

func renderIcon(size px: Int, to url: URL) {
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: px,
        height: px,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: srgb,
        bitmapInfo: bitmapInfo
    ) else {
        fputs("error: failed to create CGContext for size \(px)\n", stderr)
        exit(1)
    }

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    // macOS HIG icon grid: 824x824 artwork centered in 1024x1024 canvas (100px inset).
    let fpx = CGFloat(px)
    let inset = fpx * (100.0 / 1024.0)
    let body = fpx * (824.0 / 1024.0)
    let scaleX = body / delegate.viewBoxWidth
    let scaleY = body / delegate.viewBoxHeight

    // Flip to SVG top-left origin, then map viewBox into the padded macOS icon body.
    ctx.translateBy(x: 0, y: fpx)
    ctx.scaleBy(x: 1, y: -1)
    ctx.translateBy(x: inset, y: inset)
    ctx.scaleBy(x: scaleX, y: scaleY)

    for (index, shape) in delegate.shapes.enumerated() {
        ctx.saveGState()
        switch shape {
        case let .rect(x, y, w, h, rx, fill, stroke, strokeWidth, opacity):
            ctx.setAlpha(opacity)
            let r = CGRect(x: x, y: y, width: w, height: h)
            let clampedRx = min(rx, min(w, h) / 2.0)
            let path = CGPath(roundedRect: r, cornerWidth: clampedRx, cornerHeight: clampedRx, transform: nil)
            if let fill = fill {
                if index == 0 && px >= 32 {
                    ctx.saveGState()
                    let shadowOffset = CGSize(width: 0, height: -fpx * (10.0 / 1024.0))
                    let shadowBlur = fpx * (24.0 / 1024.0)
                    ctx.setShadow(offset: shadowOffset, blur: shadowBlur, color: shadowColor)
                    ctx.setFillColor(fill)
                    ctx.addPath(path)
                    ctx.fillPath()
                    ctx.restoreGState()
                } else {
                    ctx.setFillColor(fill)
                    ctx.addPath(path)
                    ctx.fillPath()
                }
            }
            if let stroke = stroke, strokeWidth > 0 {
                ctx.setStrokeColor(stroke)
                ctx.setLineWidth(strokeWidth)
                ctx.addPath(path)
                ctx.strokePath()
            }
        case let .polygon(points, fill, opacity):
            guard points.count >= 3, let fill = fill else { break }
            ctx.setAlpha(opacity)
            ctx.setFillColor(fill)
            ctx.beginPath()
            ctx.move(to: points[0])
            for pt in points.dropFirst() {
                ctx.addLine(to: pt)
            }
            ctx.closePath()
            ctx.fillPath()
        }
        ctx.restoreGState()
    }

    guard let image = ctx.makeImage(),
          let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fputs("error: failed to encode PNG at \(url.path)\n", stderr)
        exit(1)
    }
    CGImageDestinationAddImage(dest, image, nil)
    if !CGImageDestinationFinalize(dest) {
        fputs("error: failed to write PNG at \(url.path)\n", stderr)
        exit(1)
    }
}

let sizes: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (filename, px) in sizes {
    renderIcon(size: px, to: iconsetURL.appendingPathComponent(filename))
}
SWIFT

iconutil -c icns "$iconset" -o "$out_path"
