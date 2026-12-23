#!/bin/sh
# Builds macos/build/WebNvim.app with the daemon and the editor. Build web/dist first, see the README.
# Arguments go to `swift build`. The daemon gets the same `--arch` values.
set -eu
cd "$(dirname "$0")"
[ -f ../web/dist/index.html ] || { echo "error: build web/dist first, see README.md" >&2; exit 1; }
archs=$(printf '%s\n' "$@" | awk 'prev == "--arch" { print } { prev = $0 }')
daemons=
for arch in ${archs:-$(uname -m)}; do
    target=$(echo "$arch" | sed 's/arm64/aarch64/')-apple-darwin
    cargo build --release -p webnvim-daemon --target "$target"
    daemons="$daemons ../target/$target/release/webnvim-daemon"
done
swift build -c release "$@"
app=build/WebNvim.app
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$(swift build -c release "$@" --show-bin-path)/WebNvim" "$app/Contents/MacOS/"
cp Info.plist "$app/Contents/"
lipo -create $daemons -output "$app/Contents/MacOS/webnvim-daemon"
mkdir -p "$app/Contents/Resources"
cp -R ../web/dist "$app/Contents/Resources/web"
# Compression gains nothing on loopback. The daemon serves the plain files.
find "$app/Contents/Resources/web" -name '*.gz' -delete
codesign --force --sign - "$app/Contents/MacOS/webnvim-daemon"
codesign --force --sign - "$app"
echo "Built $PWD/$app"
