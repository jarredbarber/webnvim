#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

DEPLOY_HOST="${DEPLOY_HOST:-gigahector}"
REMOTE_DIR="${REMOTE_DIR:-/home/jarred/code/webnvim}"
WEBNVIM_HOST="${WEBNVIM_HOST:-127.0.0.1}"
WEBNVIM_PORT="${WEBNVIM_PORT:-8085}"
CADDY_SITE="${CADDY_SITE:-http://webnvim.jbarb.io}"
CADDYFILE_PATH="${CADDYFILE_PATH:-/etc/caddy/Caddyfile}"
CADDY_LOCAL_PORT="${CADDY_LOCAL_PORT:-}"
PM2_APP_NAME="${PM2_APP_NAME:-webnvim}"
WEBNVIM_NVIM_BIN="${WEBNVIM_NVIM_BIN:-/usr/local/bin/nvim}"
HEALTH_CHECK_TIMEOUT_SECS="${HEALTH_CHECK_TIMEOUT_SECS:-15}"
DRY_RUN=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [OPTIONS]

Build and deploy webnvim (WASM core, Vite frontend, release daemon) to a remote
Linux host over SSH, managed by pm2 and Caddy.

Options:
  --host <alias>          SSH host alias (env: DEPLOY_HOST, default: $DEPLOY_HOST)
  --remote-dir <path>     Remote checkout path (env: REMOTE_DIR, default: $REMOTE_DIR)
  --bind-host <ip>        Daemon bind host (env: WEBNVIM_HOST, default: $WEBNVIM_HOST)
  --port <port>           Daemon bind port (env: WEBNVIM_PORT, default: $WEBNVIM_PORT)
  --caddy-site <url>      Caddy site address (env: CADDY_SITE, default: $CADDY_SITE)
  --caddyfile <path>      Remote Caddyfile path (env: CADDYFILE_PATH, default: $CADDYFILE_PATH)
  --pm2-app <name>        pm2 application name (env: PM2_APP_NAME, default: $PM2_APP_NAME)
  --nvim-bin <path>       Remote nvim binary (env: WEBNVIM_NVIM_BIN, default: $WEBNVIM_NVIM_BIN)
  --dry-run               Print configuration and planned commands without executing SSH/rsync
  -h, --help              Show this help message and exit

Environment overrides:
  DEPLOY_HOST, REMOTE_DIR, WEBNVIM_HOST, WEBNVIM_PORT, CADDY_SITE,
  CADDYFILE_PATH, CADDY_LOCAL_PORT, PM2_APP_NAME, WEBNVIM_NVIM_BIN,
  HEALTH_CHECK_TIMEOUT_SECS
EOF
}

require_arg() {
  local flag="$1"
  local val="${2:-}"
  if [[ -z "$val" ]]; then
    echo "Error: $flag requires a value" >&2
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)
      require_arg "$1" "${2:-}"
      DEPLOY_HOST="$2"
      shift 2
      ;;
    --remote-dir)
      require_arg "$1" "${2:-}"
      REMOTE_DIR="$2"
      shift 2
      ;;
    --bind-host)
      require_arg "$1" "${2:-}"
      WEBNVIM_HOST="$2"
      shift 2
      ;;
    --port)
      require_arg "$1" "${2:-}"
      WEBNVIM_PORT="$2"
      shift 2
      ;;
    --caddy-site)
      require_arg "$1" "${2:-}"
      CADDY_SITE="$2"
      shift 2
      ;;
    --caddyfile)
      require_arg "$1" "${2:-}"
      CADDYFILE_PATH="$2"
      shift 2
      ;;
    --pm2-app)
      require_arg "$1" "${2:-}"
      PM2_APP_NAME="$2"
      shift 2
      ;;
    --nvim-bin)
      require_arg "$1" "${2:-}"
      WEBNVIM_NVIM_BIN="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if ! [[ "$WEBNVIM_PORT" =~ ^[0-9]+$ ]] || (( WEBNVIM_PORT < 1 || WEBNVIM_PORT > 65535 )); then
  echo "Error: invalid port '$WEBNVIM_PORT'" >&2
  exit 1
fi

RSYNC_ARGS=(
  -az
  --delete
  --exclude=target/
  --exclude=web/node_modules/
  --exclude=web/dist/
  --exclude=web/src/wasm-pkg/
  --exclude=playwright-report/
  --exclude=test-results/
  --exclude=.git/
  --exclude=.DS_Store
)

SSH_OPTS=(-o ConnectTimeout=15)

render_remote_script() {
  cat <<'REMOTE_EOF'
set -euo pipefail

export PATH="$HOME/.cargo/bin:/usr/local/bin:$PATH"
if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh"
fi

for cmd in cargo rustup node npm pm2 curl sudo; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "[deploy] ERROR: required command '$cmd' not found in PATH ($PATH)" >&2
    exit 1
  fi
done

cd "$REMOTE_DIR"

echo "[deploy] Ensuring wasm32-unknown-unknown target..."
if ! rustup target list --installed | grep -qx 'wasm32-unknown-unknown'; then
  rustup target add wasm32-unknown-unknown
fi

WASM_BINDGEN_VER="$(awk '/^name = "wasm-bindgen"$/{getline; if ($1 == "version") { gsub(/"/, "", $3); print $3; exit }}' Cargo.lock)"
if [[ -z "$WASM_BINDGEN_VER" ]]; then
  echo "[deploy] ERROR: could not determine wasm-bindgen version from Cargo.lock" >&2
  exit 1
fi

install_wasm_bindgen_cli() {
  local current_ver=""
  if command -v wasm-bindgen >/dev/null 2>&1; then
    current_ver="$(wasm-bindgen --version | awk '{print $2}')"
  fi
  if [[ "$current_ver" != "$WASM_BINDGEN_VER" ]]; then
    echo "[deploy] Installing wasm-bindgen-cli $WASM_BINDGEN_VER..."
    cargo install --locked wasm-bindgen-cli --version "$WASM_BINDGEN_VER"
  fi
}

build_wasm_with_bindgen() {
  install_wasm_bindgen_cli
  echo "[deploy] Building webnvim-wasm (wasm32-unknown-unknown release)..."
  cargo build -p webnvim-wasm --target wasm32-unknown-unknown --release
  mkdir -p web/src/wasm-pkg
  wasm-bindgen --target web --out-dir web/src/wasm-pkg target/wasm32-unknown-unknown/release/webnvim_wasm.wasm
}

echo "[deploy] Building WASM package..."
if command -v wasm-pack >/dev/null 2>&1; then
  if ! wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg; then
    echo "[deploy] wasm-pack build failed; falling back to wasm-bindgen-cli..." >&2
    build_wasm_with_bindgen
  fi
else
  arch="$(uname -m)"
  if [[ "$(uname -s)" == "Linux" && "$arch" == "x86_64" ]]; then
    if curl -LsSf https://rustwasm.github.io/wasm-pack/installer/init.sh | sh; then
      if ! wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg; then
        echo "[deploy] wasm-pack build failed; falling back to wasm-bindgen-cli..." >&2
        build_wasm_with_bindgen
      fi
    else
      echo "[deploy] wasm-pack installer failed; falling back to wasm-bindgen-cli..." >&2
      build_wasm_with_bindgen
    fi
  else
    echo "[deploy] wasm-pack unavailable on $(uname -s)/$arch; using wasm-bindgen-cli..."
    build_wasm_with_bindgen
  fi
fi

echo "[deploy] Installing web dependencies and building Vite frontend..."
cd "$REMOTE_DIR/web"
if [[ -f package-lock.json ]]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi
npm run build

echo "[deploy] Building release webnvim-daemon..."
cd "$REMOTE_DIR"
cargo build --release -p webnvim-daemon
DAEMON_BIN="$REMOTE_DIR/target/release/webnvim-daemon"
if [[ ! -x "$DAEMON_BIN" ]]; then
  echo "[deploy] ERROR: release binary missing at $DAEMON_BIN" >&2
  exit 1
fi

echo "[deploy] Starting/reloading pm2 app '$PM2_APP_NAME'..."
pm2 delete "$PM2_APP_NAME" >/dev/null 2>&1 || true
WEBNVIM_HOST="$WEBNVIM_HOST" \
WEBNVIM_PORT="$WEBNVIM_PORT" \
WEBNVIM_STATIC_DIR="$REMOTE_DIR/web/dist" \
WEBNVIM_NVIM_BIN="$WEBNVIM_NVIM_BIN" \
RUST_LOG="${RUST_LOG:-info}" \
pm2 start "$DAEMON_BIN" \
  --name "$PM2_APP_NAME" \
  --cwd "$REMOTE_DIR" \
  --interpreter none \
  --update-env
pm2 save

echo "[deploy] Updating Caddy configuration ($CADDYFILE_PATH)..."
UPSTREAM_HOST="$WEBNVIM_HOST"
if [[ "$UPSTREAM_HOST" == "127.0.0.1" || "$UPSTREAM_HOST" == "0.0.0.0" ]]; then
  UPSTREAM_HOST="localhost"
fi

TMP_CADDY="$(mktemp /tmp/webnvim-caddy.XXXXXX)"
BACKUP_CADDY="$(mktemp /tmp/Caddyfile.webnvim.bak.XXXXXX)"
if [[ -f "$CADDYFILE_PATH" ]]; then
  sudo cp "$CADDYFILE_PATH" "$BACKUP_CADDY"
fi

node - "$CADDYFILE_PATH" "$TMP_CADDY" "$CADDY_SITE" "${UPSTREAM_HOST}:${WEBNVIM_PORT}" <<'NODE_EOF'
const fs = require('node:fs');

const [, , caddyfilePath, tmpOutPath, caddySite, upstream] = process.argv;
let existing = '';
if (fs.existsSync(caddyfilePath)) {
  existing = fs.readFileSync(caddyfilePath, 'utf8').replace(/\r\n/g, '\n');
}

const beginMarker = '# BEGIN webnvim managed block';
const endMarker = '# END webnvim managed block';
const block = [
  beginMarker,
  `${caddySite} {`,
  `\treverse_proxy ${upstream} {`,
  '\t\theader_up X-User {http.request.header.Cf-Access-Authenticated-User-Email}',
  '\t}',
  '}',
  endMarker,
].join('\n');

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let updated;
const markerRe = new RegExp(`${escapeRegex(beginMarker)}[\\s\\S]*?${escapeRegex(endMarker)}`, 'm');
if (markerRe.test(existing)) {
  updated = existing.replace(markerRe, block);
} else {
  const siteHeaderRe = new RegExp(`^\\s*${escapeRegex(caddySite)}\\s*\\{`, 'm');
  const match = siteHeaderRe.exec(existing);
  if (match) {
    let idx = existing.indexOf('{', match.index);
    let depth = 0;
    let endIdx = existing.length;
    for (let i = idx; i < existing.length; i++) {
      if (existing[i] === '{') depth++;
      else if (existing[i] === '}') {
        depth--;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }
    updated = existing.slice(0, match.index) + block + existing.slice(endIdx);
  } else if (existing.trim().length === 0) {
    updated = block;
  } else {
    updated = existing.replace(/\s*$/, '') + '\n\n' + block;
  }
}

fs.writeFileSync(tmpOutPath, updated.replace(/\s*$/, '') + '\n', 'utf8');
NODE_EOF

sudo cp "$TMP_CADDY" "$CADDYFILE_PATH"
if ! sudo caddy validate --config "$CADDYFILE_PATH"; then
  echo "[deploy] ERROR: Caddyfile validation failed; restoring backup..." >&2
  if [[ -s "$BACKUP_CADDY" ]]; then
    sudo cp "$BACKUP_CADDY" "$CADDYFILE_PATH" || true
  fi
  rm -f "$TMP_CADDY" "$BACKUP_CADDY"
  exit 1
fi
rm -f "$TMP_CADDY" "$BACKUP_CADDY"
sudo systemctl reload caddy

CADDY_SCHEME="http"
CADDY_HOST_PORT="$CADDY_SITE"
if [[ "$CADDY_HOST_PORT" == https://* ]]; then
  CADDY_SCHEME="https"
  CADDY_HOST_PORT="${CADDY_HOST_PORT#https://}"
elif [[ "$CADDY_HOST_PORT" == http://* ]]; then
  CADDY_HOST_PORT="${CADDY_HOST_PORT#http://}"
fi
CADDY_HOST_PORT="${CADDY_HOST_PORT%%/*}"
CADDY_HOST="${CADDY_HOST_PORT%%:*}"
if [[ -z "$CADDY_LOCAL_PORT" ]]; then
  if [[ "$CADDY_HOST_PORT" == *:* ]]; then
    CADDY_LOCAL_PORT="${CADDY_HOST_PORT##*:}"
  elif [[ "$CADDY_SCHEME" == "https" ]]; then
    CADDY_LOCAL_PORT=443
  else
    CADDY_LOCAL_PORT=80
  fi
fi

echo "[deploy] Verifying daemon HTTP readiness at http://${WEBNVIM_HOST}:${WEBNVIM_PORT}..."
healthy=0
for ((i = 1; i <= HEALTH_CHECK_TIMEOUT_SECS; i++)); do
  if body="$(curl -fsS --max-time 3 "http://${WEBNVIM_HOST}:${WEBNVIM_PORT}/api/health" 2>/dev/null)" && [[ "$body" == *'"status"'*'"ok"'* ]]; then
    healthy=1
    break
  fi
  sleep 1
done
if [[ "$healthy" -ne 1 ]]; then
  echo "[deploy] ERROR: daemon /api/health failed after ${HEALTH_CHECK_TIMEOUT_SECS}s" >&2
  pm2 logs "$PM2_APP_NAME" --nostream --lines 30 >&2 || true
  exit 1
fi

daemon_index="$(curl -fsS --max-time 5 "http://${WEBNVIM_HOST}:${WEBNVIM_PORT}/")"
if ! grep -qi '<html' <<<"$daemon_index"; then
  echo "[deploy] ERROR: daemon GET / did not return HTML" >&2
  exit 1
fi

echo "[deploy] Verifying Caddy HTTP readiness (Host: ${CADDY_HOST} via 127.0.0.1:${CADDY_LOCAL_PORT})..."
caddy_health="$(curl -fsS --max-time 5 -H "Host: ${CADDY_HOST}" "http://127.0.0.1:${CADDY_LOCAL_PORT}/api/health")"
if [[ "$caddy_health" != *'"status"'*'"ok"'* ]]; then
  echo "[deploy] ERROR: Caddy /api/health unexpected response: $caddy_health" >&2
  exit 1
fi

caddy_index="$(curl -fsS --max-time 5 -H "Host: ${CADDY_HOST}" "http://127.0.0.1:${CADDY_LOCAL_PORT}/")"
if ! grep -qi '<html' <<<"$caddy_index"; then
  echo "[deploy] ERROR: Caddy GET / did not return HTML" >&2
  exit 1
fi

echo "[deploy] Verifying WebSocket (/ws) upgrade readiness through daemon and Caddy..."
node - "$WEBNVIM_HOST" "$WEBNVIM_PORT" "$CADDY_LOCAL_PORT" "$CADDY_HOST" <<'WS_EOF'
const http = require('node:http');

const [, , daemonHost, daemonPort, caddyPort, caddyHost] = process.argv;

function checkWs(label, host, port, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host,
      port: Number(port),
      path: '/ws',
      method: 'GET',
      headers: {
        Host: hostHeader,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    req.setTimeout(5000, () => {
      req.destroy(new Error(`${label}: WebSocket upgrade timed out`));
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      if (res.statusCode === 101) {
        resolve();
      } else {
        reject(new Error(`${label}: expected 101, got ${res.statusCode}`));
      }
    });
    req.on('response', (res) => {
      res.resume();
      reject(new Error(`${label}: expected 101 upgrade, got HTTP ${res.statusCode}`));
    });
    req.on('error', (err) => {
      reject(new Error(`${label}: ${err.message}`));
    });
    req.end();
  });
}

(async () => {
  await checkWs('daemon', daemonHost, daemonPort, `${daemonHost}:${daemonPort}`);
  await checkWs('caddy', '127.0.0.1', caddyPort, caddyHost);
  console.log('[deploy] WebSocket /ws upgrade verified on daemon and Caddy');
})().catch((err) => {
  console.error(`[deploy] ERROR: ${err.message}`);
  process.exit(1);
});
WS_EOF

echo "[deploy] Deployment to $DEPLOY_HOST succeeded!"
REMOTE_EOF
}

remote_env_prefix() {
  printf 'export DEPLOY_HOST=%q REMOTE_DIR=%q WEBNVIM_HOST=%q WEBNVIM_PORT=%q CADDY_SITE=%q CADDYFILE_PATH=%q CADDY_LOCAL_PORT=%q PM2_APP_NAME=%q WEBNVIM_NVIM_BIN=%q HEALTH_CHECK_TIMEOUT_SECS=%q\n' \
    "$DEPLOY_HOST" \
    "$REMOTE_DIR" \
    "$WEBNVIM_HOST" \
    "$WEBNVIM_PORT" \
    "$CADDY_SITE" \
    "$CADDYFILE_PATH" \
    "$CADDY_LOCAL_PORT" \
    "$PM2_APP_NAME" \
    "$WEBNVIM_NVIM_BIN" \
    "$HEALTH_CHECK_TIMEOUT_SECS"
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "=== webnvim deploy dry-run ==="
  echo "DEPLOY_HOST:      $DEPLOY_HOST"
  echo "REMOTE_DIR:       $REMOTE_DIR"
  echo "WEBNVIM_HOST:     $WEBNVIM_HOST"
  echo "WEBNVIM_PORT:     $WEBNVIM_PORT"
  echo "CADDY_SITE:       $CADDY_SITE"
  echo "CADDYFILE_PATH:   $CADDYFILE_PATH"
  echo "PM2_APP_NAME:     $PM2_APP_NAME"
  echo "WEBNVIM_NVIM_BIN: $WEBNVIM_NVIM_BIN"
  echo ""
  echo "Planned remote mkdir:"
  printf '  ssh %s %q "mkdir -p %q"\n' "${SSH_OPTS[*]}" "$DEPLOY_HOST" "$REMOTE_DIR"
  echo "Planned rsync:"
  printf '  rsync %s %q %q\n' "${RSYNC_ARGS[*]}" "$ROOT_DIR/" "${DEPLOY_HOST}:${REMOTE_DIR}/"
  echo "Planned remote steps:"
  echo "  1. Source ~/.nvm/nvm.sh and prepend ~/.cargo/bin:/usr/local/bin to PATH"
  echo "  2. Idempotently ensure wasm32-unknown-unknown + wasm-pack (or wasm-bindgen-cli fallback)"
  echo "  3. Build WASM -> web/src/wasm-pkg, npm ci && npm run build -> web/dist, cargo build --release -p webnvim-daemon"
  echo "  4. Start/reload pm2 '$PM2_APP_NAME' on ${WEBNVIM_HOST}:${WEBNVIM_PORT} and pm2 save"
  echo "  5. Backup $CADDYFILE_PATH, update $CADDY_SITE block, sudo caddy validate (rollback on error), sudo systemctl reload caddy"
  echo "  6. Verify HTTP (/api/health, /) and WebSocket (/ws) on daemon and Caddy"
  exit 0
fi

echo "[deploy] Ensuring remote directory $REMOTE_DIR on $DEPLOY_HOST..."
ssh "${SSH_OPTS[@]}" "$DEPLOY_HOST" "mkdir -p $(printf '%q' "$REMOTE_DIR")"

echo "[deploy] Syncing source to ${DEPLOY_HOST}:${REMOTE_DIR}..."
rsync "${RSYNC_ARGS[@]}" "$ROOT_DIR/" "${DEPLOY_HOST}:${REMOTE_DIR}/"

echo "[deploy] Running remote build, pm2, Caddy, and health checks on $DEPLOY_HOST..."
{
  remote_env_prefix
  render_remote_script
} | ssh "${SSH_OPTS[@]}" "$DEPLOY_HOST"
