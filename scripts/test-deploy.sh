#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_SCRIPT="$ROOT_DIR/scripts/deploy-gigahector.sh"

PASS_COUNT=0
FAIL_COUNT=0
TEST_TMP_DIRS=()

cleanup() {
  for dir in "${TEST_TMP_DIRS[@]}"; do
    if [[ -f "$dir/mock_server.pid" ]]; then
      kill "$(cat "$dir/mock_server.pid")" >/dev/null 2>&1 || true
    fi
    rm -rf "$dir"
  done
}
trap cleanup EXIT

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "PASS: $1"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  echo "FAIL: $1" >&2
}

assert_eq() {
  local expected="$1"
  local actual="$2"
  local label="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass "$label"
  else
    fail "$label (expected '$expected', got '$actual')"
  fi
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if grep -Fq -- "$needle" <<<"$haystack"; then
    pass "$label"
  else
    fail "$label (missing '$needle')"
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if ! grep -Fq -- "$needle" <<<"$haystack"; then
    pass "$label"
  else
    fail "$label (unexpectedly found '$needle')"
  fi
}

make_sandbox() {
  local tmp
  tmp="$(mktemp -d)"
  TEST_TMP_DIRS+=("$tmp")
  mkdir -p "$tmp/bin" "$tmp/home/.nvm" "$tmp/home/.cargo/bin" "$tmp/remote" "$tmp/caddy"

  cat >"$tmp/home/.nvm/nvm.sh" <<'EOF'
# mock nvm.sh
export NVM_LOADED=1
EOF

  cat >"$tmp/caddy/Caddyfile" <<'EOF'
http://notes.jbarb.io {
	reverse_proxy localhost:8080
}

http://motif.jbarb.io {
	reverse_proxy localhost:8081
}
EOF

  # Mock rsync: logs args and copies repo excluding build artifacts
  cat >"$tmp/bin/rsync" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf 'rsync %s\n' "\$*" >>"$tmp/calls.log"
mkdir -p "$tmp/remote/crates/webnvim-wasm" "$tmp/remote/web/src"
cp "$ROOT_DIR/Cargo.lock" "$tmp/remote/Cargo.lock"
EOF
  chmod +x "$tmp/bin/rsync"

  # Mock ssh: logs host + executes stdin or command in simulated remote HOME
  cat >"$tmp/bin/ssh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
args=()
while [[ \$# -gt 0 ]]; do
  case "\$1" in
    -o|-p|-i|-F)
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      args+=("\$1")
      shift
      ;;
  esac
done
host="\${args[0]:-}"
printf 'ssh host=%s\n' "\$host" >>"$tmp/calls.log"
if [[ \${#args[@]} -gt 1 ]]; then
  HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" bash -c "\${args[1]}"
else
  HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" bash -s
fi
EOF
  chmod +x "$tmp/bin/ssh"

  # Mock rustup
  cat >"$tmp/bin/rustup" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf 'rustup %s\n' "\$*" >>"$tmp/calls.log"
if [[ "\${1:-}" == "target" && "\${2:-}" == "list" ]]; then
  if [[ -f "$tmp/has_wasm_target" ]]; then
    echo "wasm32-unknown-unknown"
  fi
  exit 0
fi
if [[ "\${1:-}" == "target" && "\${2:-}" == "add" && "\${3:-}" == "wasm32-unknown-unknown" ]]; then
  touch "$tmp/has_wasm_target"
  exit 0
fi
EOF
  chmod +x "$tmp/bin/rustup"

  # Mock cargo
  cat >"$tmp/bin/cargo" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
tmp="__TMP__"
printf 'cargo %s\n' "$*" >>"$tmp/calls.log"
if [[ -f "$tmp/fail_cargo_build" && "$*" == *"build"* && "$*" == *"webnvim-daemon"* ]]; then
  echo "simulated cargo build failure" >&2
  exit 1
fi
if [[ "${1:-}" == "install" && "$*" == *"wasm-bindgen-cli"* ]]; then
  cat >"$tmp/home/.cargo/bin/wasm-bindgen" <<'WBE'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "--version" ]]; then
  echo "wasm-bindgen 0.2.130"
  exit 0
fi
printf 'wasm-bindgen %s\n' "$*" >>"__TMP__/calls.log"
out_dir=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir)
      out_dir="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
mkdir -p "$out_dir"
touch "$out_dir/webnvim_wasm.js" "$out_dir/webnvim_wasm_bg.wasm"
WBE
  sed -i.bak "s|__TMP__|$tmp|g" "$tmp/home/.cargo/bin/wasm-bindgen"
  rm -f "$tmp/home/.cargo/bin/wasm-bindgen.bak"
  chmod +x "$tmp/home/.cargo/bin/wasm-bindgen"
  exit 0
fi
if [[ "$*" == *"--target wasm32-unknown-unknown"* ]]; then
  mkdir -p "$tmp/remote/target/wasm32-unknown-unknown/release"
  touch "$tmp/remote/target/wasm32-unknown-unknown/release/webnvim_wasm.wasm"
fi
if [[ "$*" == *"-p webnvim-daemon"* ]]; then
  mkdir -p "$tmp/remote/target/release"
  printf '#!/usr/bin/env bash\necho daemon\n' >"$tmp/remote/target/release/webnvim-daemon"
  chmod +x "$tmp/remote/target/release/webnvim-daemon"
fi
EOF
  sed -i.bak "s|__TMP__|$tmp|g" "$tmp/bin/cargo"
  rm -f "$tmp/bin/cargo.bak"
  chmod +x "$tmp/bin/cargo"

  # Mock npm
  cat >"$tmp/bin/npm" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf 'npm %s\n' "\$*" >>"$tmp/calls.log"
if [[ "\$*" == *"run build"* ]]; then
  mkdir -p "$tmp/remote/web/dist"
  echo '<!doctype html><html><body>webnvim</body></html>' >"$tmp/remote/web/dist/index.html"
fi
EOF
  chmod +x "$tmp/bin/npm"

  # Mock pm2
  cat >"$tmp/bin/pm2" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf 'pm2 %s (WEBNVIM_HOST=%s WEBNVIM_PORT=%s WEBNVIM_STATIC_DIR=%s WEBNVIM_NVIM_BIN=%s)\n' \
  "\$*" "\${WEBNVIM_HOST:-}" "\${WEBNVIM_PORT:-}" "\${WEBNVIM_STATIC_DIR:-}" "\${WEBNVIM_NVIM_BIN:-}" >>"$tmp/calls.log"
EOF
  chmod +x "$tmp/bin/pm2"

  # Mock sudo -> logs and dispatches cp / caddy / systemctl
  cat >"$tmp/bin/sudo" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf 'sudo %s\n' "\$*" >>"$tmp/calls.log"
cmd="\${1:-}"
shift || true
case "\$cmd" in
  cp)
    cp "\$@"
    ;;
  caddy)
    if [[ "\${1:-}" == "validate" ]]; then
      if [[ -f "$tmp/fail_caddy_validate" ]]; then
        echo "Error: invalid Caddyfile" >&2
        exit 1
      fi
      exit 0
    fi
    ;;
  systemctl)
    exit 0
    ;;
  *)
    "\$cmd" "\$@"
    ;;
esac
EOF
  chmod +x "$tmp/bin/sudo"

  # Link real node and curl into mock bin so PATH works reliably
  local real_node real_curl
  real_node="$(command -v node)"
  real_curl="$(command -v curl)"
  ln -sf "$real_node" "$tmp/bin/node"
  ln -sf "$real_curl" "$tmp/bin/curl"

  # Write mock HTTP + WebSocket server for daemon & caddy verification
  cat >"$tmp/mock_server.mjs" <<'EOF'
import http from 'node:http';

const daemonPort = Number(process.argv[2]);
const caddyPort = Number(process.argv[3]);
const failHealth = process.argv[4] === 'fail-health';
const failWs = process.argv[5] === 'fail-ws';

function handleReq(checkHost) {
  return (req, res) => {
    if (checkHost && req.headers.host !== 'webnvim.jbarb.io') {
      res.writeHead(404);
      res.end('wrong host');
      return;
    }
    if (req.url === '/api/health') {
      if (failHealth) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"status":"unhealthy"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok","nvim_pid":123,"session_id":"default"}');
      return;
    }
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><body>webnvim</body></html>');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  };
}

function handleUpgrade(req, socket) {
  if (req.url !== '/ws' || failWs) {
    socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
    socket.destroy();
    return;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n'
  );
  socket.destroy();
}

const s1 = http.createServer(handleReq(false));
s1.on('upgrade', handleUpgrade);
s1.listen(daemonPort, '127.0.0.1');

const s2 = http.createServer(handleReq(true));
s2.on('upgrade', handleUpgrade);
s2.listen(caddyPort, '127.0.0.1');
EOF

  echo "$tmp"
}

start_mock_servers() {
  local tmp="$1"
  local daemon_port="$2"
  local caddy_port="$3"
  local health_mode="${4:-ok}"
  local ws_mode="${5:-ok}"
  node "$tmp/mock_server.mjs" "$daemon_port" "$caddy_port" "$health_mode" "$ws_mode" &
  echo "$!" >"$tmp/mock_server.pid"
  sleep 0.3
}

echo "=== 1. Syntax & static checks ==="
if [[ -x "$DEPLOY_SCRIPT" ]]; then
  pass "deploy-gigahector.sh exists and is executable"
else
  fail "deploy-gigahector.sh missing or not executable"
  exit 1
fi

if bash -n "$DEPLOY_SCRIPT" && bash -n "$ROOT_DIR/scripts/test-all.sh" && bash -n "$ROOT_DIR/scripts/test-deploy.sh"; then
  pass "bash -n passes for scripts/*.sh"
else
  fail "bash -n failed"
fi

if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck "$DEPLOY_SCRIPT" "$ROOT_DIR/scripts/test-all.sh" "$ROOT_DIR/scripts/test-deploy.sh"; then
    pass "shellcheck passes"
  else
    fail "shellcheck failed"
  fi
else
  echo "INFO: shellcheck not installed; skipping shellcheck"
fi

echo "=== 2. CLI --help, --dry-run, and error flags ==="
help_out="$("$DEPLOY_SCRIPT" --help)"
assert_contains "$help_out" "DEPLOY_HOST" "--help documents DEPLOY_HOST"
assert_contains "$help_out" "REMOTE_DIR" "--help documents REMOTE_DIR"
assert_contains "$help_out" "8085" "--help documents default port 8085"
assert_contains "$help_out" "--dry-run" "--help documents --dry-run"

dry_out="$("$DEPLOY_SCRIPT" --dry-run)"
assert_contains "$dry_out" "gigahector" "--dry-run prints host gigahector"
assert_contains "$dry_out" "/home/jarred/code/webnvim" "--dry-run prints remote dir"
assert_contains "$dry_out" "http://webnvim.jbarb.io" "--dry-run prints Caddy site"

if "$DEPLOY_SCRIPT" --definitely-unknown-flag >/dev/null 2>&1; then
  fail "unknown flag should exit non-zero"
else
  pass "unknown flag exits non-zero"
fi

echo "=== 3. Mock-SSH happy path with wasm-pack ==="
s1="$(make_sandbox)"
cat >"$s1/bin/wasm-pack" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf 'wasm-pack %s\n' "\$*" >>"$s1/calls.log"
mkdir -p "$s1/remote/web/src/wasm-pkg"
touch "$s1/remote/web/src/wasm-pkg/webnvim_wasm.js" "$s1/remote/web/src/wasm-pkg/webnvim_wasm_bg.wasm"
EOF
chmod +x "$s1/bin/wasm-pack"
start_mock_servers "$s1" 18851 18852

if PATH="$s1/bin:$PATH" CADDY_LOCAL_PORT=18852 "$DEPLOY_SCRIPT" \
  --host gigahector \
  --remote-dir "$s1/remote" \
  --port 18851 \
  --caddyfile "$s1/caddy/Caddyfile" >"$s1/deploy.out" 2>&1; then
  pass "mock-SSH happy path exits 0"
else
  cat "$s1/deploy.out" >&2
  fail "mock-SSH happy path failed"
fi

calls1="$(cat "$s1/calls.log")"
assert_contains "$calls1" "--exclude=target/" "rsync excludes target/"
assert_contains "$calls1" "--exclude=web/node_modules/" "rsync excludes web/node_modules/"
assert_contains "$calls1" "--exclude=web/dist/" "rsync excludes web/dist/"
assert_contains "$calls1" "--exclude=web/src/wasm-pkg/" "rsync excludes web/src/wasm-pkg/"
assert_contains "$calls1" "rustup target add wasm32-unknown-unknown" "installs wasm32 target"
assert_contains "$calls1" "wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg" "builds wasm via wasm-pack"
assert_contains "$calls1" "npm run build" "builds web frontend"
assert_contains "$calls1" "cargo build --release -p webnvim-daemon" "builds release daemon"
assert_contains "$calls1" "pm2 start $s1/remote/target/release/webnvim-daemon" "starts daemon with pm2"
assert_contains "$calls1" "WEBNVIM_PORT=18851" "passes WEBNVIM_PORT to pm2"
assert_contains "$calls1" "WEBNVIM_NVIM_BIN=/usr/local/bin/nvim" "passes WEBNVIM_NVIM_BIN to pm2"
assert_contains "$calls1" "pm2 save" "persists pm2 process list"
assert_contains "$calls1" "sudo caddy validate --config $s1/caddy/Caddyfile" "validates Caddyfile"
assert_contains "$calls1" "sudo systemctl reload caddy" "reloads caddy"

caddy1="$(cat "$s1/caddy/Caddyfile")"
assert_contains "$caddy1" "http://notes.jbarb.io" "preserves existing notes block"
assert_contains "$caddy1" "http://motif.jbarb.io" "preserves existing motif block"
assert_contains "$caddy1" "http://webnvim.jbarb.io" "adds webnvim Caddy block"
assert_contains "$caddy1" "reverse_proxy localhost:18851" "configures reverse_proxy port"
assert_contains "$caddy1" "header_up X-User {http.request.header.Cf-Access-Authenticated-User-Email}" "configures X-User header"

echo "=== 4. Idempotent second deploy preserves single Caddy block ==="
: >"$s1/calls.log"
if PATH="$s1/bin:$PATH" CADDY_LOCAL_PORT=18852 "$DEPLOY_SCRIPT" \
  --host gigahector \
  --remote-dir "$s1/remote" \
  --port 18851 \
  --caddyfile "$s1/caddy/Caddyfile" >"$s1/deploy2.out" 2>&1; then
  pass "second deploy exits 0"
else
  cat "$s1/deploy2.out" >&2
  fail "second deploy failed"
fi
block_count="$(grep -c "http://webnvim.jbarb.io" "$s1/caddy/Caddyfile" || true)"
assert_eq "1" "$block_count" "Caddyfile contains exactly one webnvim block after re-deploy"

echo "=== 5. Fallback to wasm-bindgen-cli when wasm-pack is unavailable ==="
s2="$(make_sandbox)"
cat >"$s2/bin/uname" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == "-m" ]]; then
  echo "aarch64"
else
  /usr/bin/uname "$@"
fi
EOF
chmod +x "$s2/bin/uname"
start_mock_servers "$s2" 18853 18854

if PATH="$s2/bin:$PATH" CADDY_LOCAL_PORT=18854 "$DEPLOY_SCRIPT" \
  --host gigahector \
  --remote-dir "$s2/remote" \
  --port 18853 \
  --caddyfile "$s2/caddy/Caddyfile" >"$s2/deploy.out" 2>&1; then
  pass "aarch64 wasm-bindgen-cli fallback succeeds"
else
  cat "$s2/deploy.out" >&2
  fail "aarch64 wasm-bindgen-cli fallback failed"
fi
calls2="$(cat "$s2/calls.log")"
assert_contains "$calls2" "cargo install --locked wasm-bindgen-cli --version 0.2.130" "installs matching wasm-bindgen-cli version"
assert_contains "$calls2" "cargo build -p webnvim-wasm --target wasm32-unknown-unknown --release" "builds wasm target via cargo"
assert_contains "$calls2" "wasm-bindgen --target web --out-dir web/src/wasm-pkg target/wasm32-unknown-unknown/release/webnvim_wasm.wasm" "generates wasm-pkg bindings"

echo "=== 6. Caddy validation failure rolls back Caddyfile and skips reload ==="
s3="$(make_sandbox)"
cp "$s3/caddy/Caddyfile" "$s3/caddy/Caddyfile.orig"
touch "$s3/fail_caddy_validate"
cat >"$s3/bin/wasm-pack" <<EOF
#!/usr/bin/env bash
mkdir -p "$s3/remote/web/src/wasm-pkg"
EOF
chmod +x "$s3/bin/wasm-pack"
start_mock_servers "$s3" 18855 18856

if PATH="$s3/bin:$PATH" CADDY_LOCAL_PORT=18856 "$DEPLOY_SCRIPT" \
  --host gigahector \
  --remote-dir "$s3/remote" \
  --port 18855 \
  --caddyfile "$s3/caddy/Caddyfile" >"$s3/deploy.out" 2>&1; then
  fail "Caddy validation failure should exit non-zero"
else
  pass "Caddy validation failure exits non-zero"
fi

if diff -u "$s3/caddy/Caddyfile.orig" "$s3/caddy/Caddyfile" >/dev/null 2>&1; then
  pass "Caddyfile restored from backup on validation failure"
else
  fail "Caddyfile was NOT restored on validation failure"
fi
calls3="$(cat "$s3/calls.log")"
assert_not_contains "$calls3" "sudo systemctl reload caddy" "does not reload caddy after validation failure"

echo "=== 7. Build failure exits non-zero before pm2/Caddy ==="
s4="$(make_sandbox)"
touch "$s4/fail_cargo_build"
cat >"$s4/bin/wasm-pack" <<EOF
#!/usr/bin/env bash
mkdir -p "$s4/remote/web/src/wasm-pkg"
EOF
chmod +x "$s4/bin/wasm-pack"

if PATH="$s4/bin:$PATH" "$DEPLOY_SCRIPT" \
  --host gigahector \
  --remote-dir "$s4/remote" \
  --port 18857 \
  --caddyfile "$s4/caddy/Caddyfile" >"$s4/deploy.out" 2>&1; then
  fail "cargo build failure should exit non-zero"
else
  pass "cargo build failure exits non-zero"
fi
calls4="$(cat "$s4/calls.log")"
assert_not_contains "$calls4" "pm2 start" "does not start pm2 when cargo build fails"
assert_not_contains "$calls4" "caddy validate" "does not touch caddy when cargo build fails"

echo "=== 8. Post-deploy health and WebSocket failure checks ==="
s5="$(make_sandbox)"
cat >"$s5/bin/wasm-pack" <<EOF
#!/usr/bin/env bash
mkdir -p "$s5/remote/web/src/wasm-pkg"
EOF
chmod +x "$s5/bin/wasm-pack"
start_mock_servers "$s5" 18858 18859 ok fail-ws

if PATH="$s5/bin:$PATH" CADDY_LOCAL_PORT=18859 HEALTH_CHECK_TIMEOUT_SECS=2 "$DEPLOY_SCRIPT" \
  --host gigahector \
  --remote-dir "$s5/remote" \
  --port 18858 \
  --caddyfile "$s5/caddy/Caddyfile" >"$s5/deploy.out" 2>&1; then
  fail "WebSocket upgrade failure should exit non-zero"
else
  pass "WebSocket upgrade failure exits non-zero"
fi

echo ""
echo "Summary: $PASS_COUNT passed, $FAIL_COUNT failed"
if [[ "$FAIL_COUNT" -ne 0 ]]; then
  exit 1
fi
