#!/usr/bin/env bash
# Builds the `nvim-wasm-emscripten.zip` that `scripts/fetch-nvim-wasm.sh` installs.
#
# It applies these patches in file name order. To change the build, add a patch.
#   neovim/      to the pinned Neovim commit
#   libuv/       to the libuv dependency of Neovim
#   ghostty/     to the libghostty dependency of Neovim
#   emscripten/  to a private Emscripten SDK
#
# The toolchain and the build cache go to NVIM_WASM_BUILD_DIR (about 4 GB). You can delete it.
# Needs: git, curl, python3, patch.
set -euo pipefail
shopt -s nullglob

NEOVIM_COMMIT=177799fc012d7cdd5ec445ec84849224112217c2
# The Zig package of libuv that `build.zig` of this commit uses. Change it with NEOVIM_COMMIT.
LIBUV_PACKAGE=N-V-__8AAJDFRwBAOnHfjLo8JKU56CoS83XDbuaNIxTM_WXo
# The Zig package of libghostty. Change it with NEOVIM_COMMIT.
GHOSTTY_PACKAGE=ghostty-1.4.1-dev-5UdBC6pyWwE3CxH7xzVwS5nlqRIJPdlJDMjbbByB7orq
EMSDK_VERSION=6.0.2
ZIG_VERSION=0.17.1

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="${NVIM_WASM_BUILD_DIR:-$HERE/../../target/nvim-wasm}"
mkdir -p "$BUILD_DIR"
BUILD_DIR="$(cd "$BUILD_DIR" && pwd)"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) ZIG_HOST=aarch64-macos ;;
  Darwin-x86_64) ZIG_HOST=x86_64-macos ;;
  Linux-x86_64) ZIG_HOST=x86_64-linux ;;
  Linux-aarch64) ZIG_HOST=aarch64-linux ;;
  *) echo "error: unsupported build host" >&2; exit 1 ;;
esac

ZIG_DIR="$BUILD_DIR/zig-$ZIG_HOST-$ZIG_VERSION"
if [[ ! -x "$ZIG_DIR/zig" ]]; then
  # Download the whole archive first, so that a lost connection leaves no partial toolchain.
  curl -fsSL --retry 3 --retry-all-errors -o "$BUILD_DIR/zig.tar.xz" \
    "https://ziglang.org/download/$ZIG_VERSION/zig-$ZIG_HOST-$ZIG_VERSION.tar.xz"
  tar -xJf "$BUILD_DIR/zig.tar.xz" -C "$BUILD_DIR"
  rm "$BUILD_DIR/zig.tar.xz"
fi

if [[ ! -d "$BUILD_DIR/emsdk" ]]; then
  git clone --depth 1 --branch "$EMSDK_VERSION" https://github.com/emscripten-core/emsdk.git "$BUILD_DIR/emsdk"
fi
"$BUILD_DIR/emsdk/emsdk" install "$EMSDK_VERSION"
"$BUILD_DIR/emsdk/emsdk" activate "$EMSDK_VERSION"
# shellcheck disable=SC1091
source "$BUILD_DIR/emsdk/emsdk_env.sh"

# Patch a fresh copy of the libraries on each run.
LIB="$EMSDK/upstream/emscripten/src/lib"
[[ -d "$LIB.orig" ]] || cp -R "$LIB" "$LIB.orig"
rm -rf "$LIB"
cp -R "$LIB.orig" "$LIB"
for p in "$HERE"/emscripten/*.patch; do
  patch -p1 -d "$EMSDK/upstream/emscripten" <"$p"
done

SRC="$BUILD_DIR/neovim"
if [[ ! -d "$SRC/.git" ]]; then
  git init -q "$SRC"
fi
git -C "$SRC" fetch -q --depth 1 https://github.com/neovim/neovim.git "$NEOVIM_COMMIT"
git -C "$SRC" checkout -qf FETCH_HEAD
git -C "$SRC" clean -qfd
rm -rf "$SRC/zig-out"
for p in "$HERE"/neovim/*.patch; do
  git -C "$SRC" apply "$p"
done
cp "$HERE/side_module.js" "$HERE/webnvim_proc.js" "$SRC/src/wasm/"

zig_build() {
  (
    cd "$SRC"
    ZIG_GLOBAL_CACHE_DIR="$BUILD_DIR/zig-global-cache" "$ZIG_DIR/zig" build nvim_bin \
      --cache-dir "$BUILD_DIR/zig-cache" \
      -Dtarget=wasm32-emscripten \
      -Dcpu=generic+atomics+bulk_memory+mutable_globals \
      -Demscripten-sysroot="$EMSDK/upstream/emscripten/cache/sysroot" \
      -Doptimize=ReleaseSmall \
      "$@"
  )
}

# Zig fetches libuv and libghostty when it configures the build, and unpacks them into `zig-pkg`.
# Listing the steps only configures. A fresh copy of each package gets its patches.
rm -rf "$SRC/zig-pkg/$LIBUV_PACKAGE" "$SRC/zig-pkg/$GHOSTTY_PACKAGE"
zig_build --list-steps >/dev/null
patch_package() {
  if [[ ! -d "$SRC/zig-pkg/$2" ]]; then
    echo "error: $1 package $2 not found in $SRC/zig-pkg" >&2
    exit 1
  fi
  for p in "$HERE/$1"/*.patch; do
    patch -p1 -d "$SRC/zig-pkg/$2" <"$p"
  done
}
patch_package libuv "$LIBUV_PACKAGE"
patch_package ghostty "$GHOSTTY_PACKAGE"
zig_build

OUT="$BUILD_DIR/out"
rm -rf "$OUT"
mkdir -p "$OUT"
cp "$SRC/zig-out/bin/nvim.js" "$SRC/zig-out/bin/nvim.data" "$OUT/"
"$EMSDK/upstream/bin/wasm-opt" \
  --enable-bulk-memory \
  --enable-threads \
  --enable-mutable-globals \
  --enable-sign-ext \
  --enable-nontrapping-float-to-int \
  --enable-reference-types \
  --enable-multivalue \
  --enable-bulk-memory-opt \
  -O3 \
  -o "$OUT/nvim.wasm" "$SRC/zig-out/bin/nvim.wasm"
(cd "$OUT" && python3 -I -m zipfile -c nvim-wasm-emscripten.zip nvim.wasm nvim.js nvim.data)

echo "Built $OUT/nvim-wasm-emscripten.zip"
python3 -I -c 'import hashlib,sys; print("SHA-256:", hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$OUT/nvim-wasm-emscripten.zip"
