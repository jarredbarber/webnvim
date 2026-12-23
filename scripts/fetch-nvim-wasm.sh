#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST_DIR="$ROOT_DIR/web/public/nvim-wasm"

# Pinned Neovim wasm32-emscripten build (v0.14.0-dev), built by `scripts/nvim-wasm/build.sh`
DEFAULT_URL="https://github.com/jarredbarber/webnvim/releases/download/nvim-wasm-v0.14.0-dev-53108a6e/nvim-wasm-emscripten.zip"
DEFAULT_SHA256="53108a6eb34dcc930b07e0d9cd59259232da1ec91fe8bb4447a7f64680068deb"

NVIM_WASM_URL="${NVIM_WASM_URL:-$DEFAULT_URL}"
NVIM_WASM_SHA256="${NVIM_WASM_SHA256:-$DEFAULT_SHA256}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/webnvim"
CACHE_ZIP="$CACHE_DIR/nvim-wasm-${NVIM_WASM_SHA256}.zip"
STAMP_FILE="$DEST_DIR/.sha256"

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    echo "error: neither sha256sum nor shasum found" >&2
    exit 1
  fi
}

if [[ -f "$STAMP_FILE" ]] && [[ "$(cat "$STAMP_FILE")" == "$NVIM_WASM_SHA256" ]] \
  && [[ -s "$DEST_DIR/nvim.wasm" ]] \
  && [[ -s "$DEST_DIR/nvim.js" ]] \
  && [[ -s "$DEST_DIR/nvim.data" ]]; then
  echo "nvim-wasm assets up to date ($NVIM_WASM_SHA256)"
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

ZIP_SOURCE="${NVIM_WASM_ZIP:-}"
if [[ -n "$ZIP_SOURCE" ]]; then
  if [[ ! -f "$ZIP_SOURCE" ]]; then
    echo "error: NVIM_WASM_ZIP not found: $ZIP_SOURCE" >&2
    exit 1
  fi
  ACTUAL_SHA="$(sha256_file "$ZIP_SOURCE")"
  if [[ "$ACTUAL_SHA" != "$NVIM_WASM_SHA256" ]]; then
    echo "error: checksum mismatch for $ZIP_SOURCE" >&2
    echo "  expected: $NVIM_WASM_SHA256" >&2
    echo "  actual:   $ACTUAL_SHA" >&2
    exit 1
  fi
  ZIP_FILE="$ZIP_SOURCE"
else
  mkdir -p "$CACHE_DIR"
  if [[ -f "$CACHE_ZIP" ]]; then
    CACHED_SHA="$(sha256_file "$CACHE_ZIP")"
    if [[ "$CACHED_SHA" != "$NVIM_WASM_SHA256" ]]; then
      rm -f "$CACHE_ZIP"
    fi
  fi

  if [[ ! -f "$CACHE_ZIP" ]]; then
    echo "Downloading nvim-wasm-emscripten.zip from $NVIM_WASM_URL..."
    DL_TMP="$TMP_DIR/nvim-wasm-emscripten.zip"
    curl -fsSL --retry 3 --retry-delay 2 -o "$DL_TMP" "$NVIM_WASM_URL"
    ACTUAL_SHA="$(sha256_file "$DL_TMP")"
    if [[ "$ACTUAL_SHA" != "$NVIM_WASM_SHA256" ]]; then
      echo "error: checksum mismatch for downloaded archive" >&2
      echo "  url:      $NVIM_WASM_URL" >&2
      echo "  expected: $NVIM_WASM_SHA256" >&2
      echo "  actual:   $ACTUAL_SHA" >&2
      exit 1
    fi
    mv "$DL_TMP" "$CACHE_ZIP"
  else
    echo "Using cached archive $CACHE_ZIP"
  fi
  ZIP_FILE="$CACHE_ZIP"
fi

EXTRACT_DIR="$TMP_DIR/extracted"
mkdir -p "$EXTRACT_DIR"
unzip -q -o "$ZIP_FILE" nvim.wasm nvim.js nvim.data -d "$EXTRACT_DIR"

for asset in nvim.wasm nvim.js nvim.data; do
  if [[ ! -s "$EXTRACT_DIR/$asset" ]]; then
    echo "error: missing or empty $asset in archive" >&2
    exit 1
  fi
done

mkdir -p "$DEST_DIR"
mv "$EXTRACT_DIR/nvim.wasm" "$DEST_DIR/nvim.wasm"
mv "$EXTRACT_DIR/nvim.js" "$DEST_DIR/nvim.js"
mv "$EXTRACT_DIR/nvim.data" "$DEST_DIR/nvim.data"
printf '%s\n' "$NVIM_WASM_SHA256" > "$STAMP_FILE"

echo "Installed nvim-wasm assets into $DEST_DIR ($NVIM_WASM_SHA256)"
