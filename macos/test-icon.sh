#!/bin/sh
# Verifies macOS app icon metadata, generation, dimensions, padding, and bundle wiring.
set -eu

cd "$(dirname "$0")"
repo_root=$(cd .. && pwd)
tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT

echo "1. Checking macos/Info.plist..."
plutil -lint Info.plist >/dev/null
icon_file=$(plutil -extract CFBundleIconFile raw Info.plist)
[ "$icon_file" = "AppIcon" ] || {
    echo "FAIL: expected CFBundleIconFile=AppIcon, got '$icon_file'" >&2
    exit 1
}

echo "2. Generating AppIcon.icns from web/public/icons/icon.svg..."
icns="$tmp_dir/AppIcon.icns"
./make-icon.sh "$repo_root/web/public/icons/icon.svg" "$icns"
[ -s "$icns" ] || {
    echo "FAIL: AppIcon.icns was not created or is empty" >&2
    exit 1
}

echo "3. Checking icns format and iconset resolutions..."
file_desc=$(file "$icns")
case "$file_desc" in
    *"Mac OS X icon"*) ;;
    *)
        echo "FAIL: unexpected file type for AppIcon.icns: $file_desc" >&2
        exit 1
        ;;
esac

iconset="$tmp_dir/unpacked.iconset"
iconutil -c iconset "$icns" -o "$iconset"

check_png() {
    name=$1
    expected=$2
    path="$iconset/$name"
    [ -f "$path" ] || {
        echo "FAIL: missing $name in unpacked iconset" >&2
        exit 1
    }
    w=$(sips -g pixelWidth "$path" | awk '/pixelWidth:/ { print $2 }')
    h=$(sips -g pixelHeight "$path" | awk '/pixelHeight:/ { print $2 }')
    [ "$w" = "$expected" ] && [ "$h" = "$expected" ] || {
        echo "FAIL: $name expected ${expected}x${expected}, got ${w}x${h}" >&2
        exit 1
    }
}

check_png icon_16x16.png 16
check_png icon_16x16@2x.png 32
check_png icon_32x32.png 32
check_png icon_32x32@2x.png 64
check_png icon_128x128.png 128
check_png icon_128x128@2x.png 256
check_png icon_256x256.png 256
check_png icon_256x256@2x.png 512
check_png icon_512x512.png 512
check_png icon_512x512@2x.png 1024

echo "4. Checking macOS icon padding and artwork content..."
swift - "$iconset/icon_512x512@2x.png" <<'SWIFT'
import Foundation
import CoreGraphics
import ImageIO

let path = CommandLine.arguments[1]
guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
      let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    fputs("FAIL: could not load 1024x1024 icon PNG\n", stderr)
    exit(1)
}
let w = img.width
let h = img.height
var rgba = [UInt8](repeating: 0, count: w * h * 4)
let cs = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(
    data: &rgba,
    width: w,
    height: h,
    bitsPerComponent: 8,
    bytesPerRow: w * 4,
    space: cs,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    fputs("FAIL: could not create CGContext\n", stderr)
    exit(1)
}
ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))

func pixel(_ x: Int, _ y: Int) -> (UInt8, UInt8, UInt8, UInt8) {
    let i = (y * w + x) * 4
    return (rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3])
}

// Corners must be transparent (macOS icon padding)
for (x, y) in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)] {
    let (_, _, _, a) = pixel(x, y)
    if a != 0 {
        fputs("FAIL: corner (\(x),\(y)) expected alpha=0 for macOS padding, got \(a)\n", stderr)
        exit(1)
    }
}

// Center must be opaque artwork
let (cr, cg, cb, ca) = pixel(w / 2, h / 2)
if ca != 255 || (cr == 0 && cg == 0 && cb == 0) {
    fputs("FAIL: center pixel expected opaque non-black artwork, got (\(cr),\(cg),\(cb),\(ca))\n", stderr)
    exit(1)
}
SWIFT

echo "5. Checking bundle.sh places AppIcon.icns before codesign and keeps remote-version scoped..."
icon_line=$(grep -n 'AppIcon.icns' bundle.sh | head -n1 | cut -d: -f1)
codesign_line=$(grep -n 'codesign --force --sign - "\$app"' bundle.sh | head -n1 | cut -d: -f1)
[ -n "$icon_line" ] && [ -n "$codesign_line" ] && [ "$icon_line" -lt "$codesign_line" ] || {
    echo "FAIL: bundle.sh must place AppIcon.icns before signing \$app" >&2
    exit 1
}
grep -Fq 'find web linux -type f' bundle.sh || {
    echo "FAIL: bundle.sh remote-version must hash only web and linux" >&2
    exit 1
}

echo "PASS: all macOS app icon checks passed."
