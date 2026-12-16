#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "=== 0. Verifying deploy script (syntax, --dry-run, mock-SSH) ==="
./scripts/test-deploy.sh

echo "=== 1. Building WASM package ==="
wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg

echo "=== 2. Running Rust workspace tests & building daemon ==="
cargo test --workspace
cargo build -p webnvim-daemon

echo "=== 3. Typechecking, building, and running Playwright E2E ==="
cd "$ROOT_DIR/web"
npm run typecheck
npm run build
npx playwright test

echo "=== All test seams passed ==="
