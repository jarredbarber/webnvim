#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -x "$ROOT_DIR/.agents/skills/deploy-gigahector/scripts/test-deploy.sh" ]]; then
  echo "=== 0. Verifying deploy script (syntax, --dry-run, mock-SSH) ==="
  "$ROOT_DIR/.agents/skills/deploy-gigahector/scripts/test-deploy.sh"
fi

echo "=== 1. Building WASM package ==="
wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg

echo "=== 2. Running Rust workspace tests & building daemon ==="
cargo test --workspace
cargo build -p webnvim-daemon

echo "=== 3. Typechecking, building, and running Playwright E2E ==="
cd "$ROOT_DIR/web"
if [[ ! -d "$ROOT_DIR/web/node_modules" || ! -x "$ROOT_DIR/web/node_modules/.bin/tsc" ]]; then
  echo "=== Bootstrapping web dependencies (npm ci) ==="
  npm ci
fi
npm run typecheck
npm run build
npx playwright test

echo "=== All test seams passed ==="
