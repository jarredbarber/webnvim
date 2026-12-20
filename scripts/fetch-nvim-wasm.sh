#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${NVIM_WASM_DIR:-$ROOT_DIR/web/public/vendor/nvim-wasm}"
VERSION="v0.1.2"
BASE_URL="https://github.com/MuNeNiCK/nvim-wasm/releases/download/${VERSION}"

ASSETS=(
  "nvim-opt.wasm"
  "nvim.wasm"
  "nvim-runtime-min.tar.gz"
  "SHA256SUMS.txt"
)

# Pinned expected SHA256 digests for MuNeNiCK/nvim-wasm v0.1.2
expected_sha256() {
  case "$1" in
    nvim-opt.wasm) echo "fa960dc69fccfbcde08e37b13dd366e8864601a0b4f14fba4258331df3616861" ;;
    nvim.wasm) echo "6509e915a6a4f071dbf017b884c6e548c1df3890ffd87447116a073126efa1d2" ;;
    nvim-runtime-min.tar.gz) echo "30e09412f01ea6c4c58d7520ded7a829cf03099ba7ec97b7829888593f62ee88" ;;
    SHA256SUMS.txt) echo "9b879cff86062e1ac593dfea466a8b5ec0e64d1263fade2f436baf6cf0d9b17e" ;;
    *) return 1 ;;
  esac
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

mkdir -p "$OUT_DIR"

for asset in "${ASSETS[@]}"; do
  dest="$OUT_DIR/$asset"
  want="$(expected_sha256 "$asset")"
  if [[ -f "$dest" ]]; then
    got="$(sha256_file "$dest")"
    if [[ "$got" == "$want" ]]; then
      echo "[ok] $asset already present and verified ($got)"
      continue
    fi
    echo "[warn] $asset checksum mismatch ($got != $want), re-downloading"
  fi
  echo "[fetch] $BASE_URL/$asset -> $dest"
  curl -fsSL --retry 3 -o "$dest.tmp" "$BASE_URL/$asset"
  mv "$dest.tmp" "$dest"
done

echo "[verify] Running sha256sum -c SHA256SUMS.txt in $OUT_DIR"
(
  cd "$OUT_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c SHA256SUMS.txt
  else
    shasum -a 256 -c SHA256SUMS.txt
  fi
)

for asset in "nvim-opt.wasm" "nvim.wasm" "nvim-runtime-min.tar.gz"; do
  want="$(expected_sha256 "$asset")"
  got="$(sha256_file "$OUT_DIR/$asset")"
  if [[ "$got" != "$want" ]]; then
    echo "[error] $asset failed pinned SHA256 check: got $got expected $want" >&2
    exit 1
  fi
done

echo ""
echo "=== Artifact Sizes ($VERSION) ==="
printf "%-26s %12s %12s\n" "Asset" "Raw (bytes)" "Gzip (bytes)"
for asset in "nvim-opt.wasm" "nvim.wasm" "nvim-runtime-min.tar.gz"; do
  path="$OUT_DIR/$asset"
  raw_bytes="$(wc -c < "$path" | tr -d ' ')"
  if [[ "$asset" == *.gz ]]; then
    gz_bytes="$raw_bytes"
    raw_tar_bytes="$(gzip -dc "$path" | wc -c | tr -d ' ')"
    printf "%-26s %12s %12s (decompressed tar: %s bytes)\n" "$asset" "$raw_bytes" "$gz_bytes" "$raw_tar_bytes"
  else
    gz_bytes="$(gzip -9 -c "$path" | wc -c | tr -d ' ')"
    printf "%-26s %12s %12s\n" "$asset" "$raw_bytes" "$gz_bytes"
  fi
done
