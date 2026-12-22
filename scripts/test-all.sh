#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -x "$ROOT_DIR/.agents/skills/deploy-gigahector/scripts/test-deploy.sh" ]]; then
  echo "=== 0. Verifying deploy script (syntax, --dry-run, mock-SSH) ==="
  "$ROOT_DIR/.agents/skills/deploy-gigahector/scripts/test-deploy.sh"
fi

echo "=== 1. Fetching nvim-wasm & building WASM package ==="
"$ROOT_DIR/scripts/fetch-nvim-wasm.sh"
wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg

echo "=== 2. Running Rust workspace clippy, tests & building daemon ==="
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build -p webnvim-daemon

echo "=== 3. Typechecking, building, and running Playwright E2E ==="
cd "$ROOT_DIR/web"
needs_npm_ci() {
  [[ ! -d "$ROOT_DIR/web/node_modules" ]] && return 0
  [[ ! -x "$ROOT_DIR/web/node_modules/.bin/tsc" ]] && return 0
  [[ ! -f "$ROOT_DIR/web/node_modules/.package-lock.json" ]] && return 0
  node -e '
    const fs = require("node:fs");
    const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
    const inst = JSON.parse(fs.readFileSync("node_modules/.package-lock.json", "utf8"));
    if (lock.lockfileVersion !== inst.lockfileVersion) process.exit(1);
    const lp = lock.packages || {};
    const ip = inst.packages || {};
    for (const [k, v] of Object.entries(lp)) {
      if (k === "" || v.optional) continue;
      const iv = ip[k];
      if (!iv || iv.version !== v.version || iv.integrity !== v.integrity) process.exit(1);
    }
    for (const [k, iv] of Object.entries(ip)) {
      const v = lp[k];
      if (!v || iv.version !== v.version || iv.integrity !== v.integrity) process.exit(1);
    }
  ' 2>/dev/null || return 0
  return 1
}

if needs_npm_ci; then
  echo "=== Bootstrapping web dependencies (npm ci) ==="
  npm ci
fi
npm run typecheck
npm run build
npx playwright test

echo "=== All test seams passed ==="
