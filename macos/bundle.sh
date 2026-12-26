#!/bin/sh
# Builds macos/build/WebNvim.app with the daemon and the editor. Build web/dist first, see the README.
# Arguments go to `swift build`. The daemon gets the same `--arch` values.
set -eu
cd "$(dirname "$0")"
[ -f ../web/dist/index.html ] || { echo "error: build web/dist first, see README.md" >&2; exit 1; }
target_dir=${CARGO_TARGET_DIR:-../target}
archs=$(printf '%s\n' "$@" | awk 'prev == "--arch" { print } { prev = $0 }')
[ -n "$archs" ] || archs=$(uname -m)
for arch in $archs; do
    target=$(echo "$arch" | sed 's/arm64/aarch64/')-apple-darwin
    cargo build --release -p webnvim-daemon --target "$target" --config 'profile.release.strip="symbols"'
done
# For an SSH host. `rust-lld` and the Rust target are enough to link a static binary, with no C toolchain.
for arch in x86_64 aarch64; do
    target=$arch-unknown-linux-musl
    cargo build --release -p webnvim-daemon --target "$target" --config "target.$target.linker='rust-lld'" --config 'profile.release.strip="symbols"'
done
swift build -c release "$@"
app=build/WebNvim.app
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$(swift build -c release "$@" --show-bin-path)/WebNvim" "$app/Contents/MacOS/"
cp Info.plist "$app/Contents/"
set --
for arch in $archs; do
    target=$(echo "$arch" | sed 's/arm64/aarch64/')-apple-darwin
    set -- "$@" "$target_dir/$target/release/webnvim-daemon"
done
lipo -create "$@" -output "$app/Contents/MacOS/webnvim-daemon"
mkdir -p "$app/Contents/Resources"
./make-icon.sh ../web/public/icons/icon.svg "$app/Contents/Resources/AppIcon.icns"
cp -R ../web/dist "$app/Contents/Resources/web"
# Compression gains nothing on loopback. The daemon serves the plain files.
find "$app/Contents/Resources/web" -name '*.gz' -delete
for arch in x86_64 aarch64; do
    mkdir -p "$app/Contents/Resources/linux/$arch"
    cp "$target_dir/$arch-unknown-linux-musl/release/webnvim-daemon" "$app/Contents/Resources/linux/$arch/"
done
# A host keeps one copy for each content. See `SSHTunnel.swift`.
(cd "$app/Contents/Resources" && find web linux -type f | LC_ALL=C sort | tr '\n' '\0' | xargs -0 shasum -a 256) |
    shasum -a 256 | cut -c1-16 >"$app/Contents/Resources/remote-version"
codesign --force --sign - "$app/Contents/MacOS/webnvim-daemon"
codesign --force --sign - "$app"
echo "Built $PWD/$app"
