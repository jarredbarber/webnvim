#!/bin/sh
# Builds macos/build/WebNvim.app. Arguments go to `swift build`.
set -eu
cd "$(dirname "$0")"
swift build -c release "$@"
app=build/WebNvim.app
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$(swift build -c release "$@" --show-bin-path)/WebNvim" "$app/Contents/MacOS/"
cp Info.plist "$app/Contents/"
codesign --force --sign - "$app"
echo "Built $PWD/$app"
