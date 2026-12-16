# webnvim

A self-hosted, GPU-accelerated, mobile-friendly web GUI for full Neovim running on a Linux VM.

## Specification

See the full product and architecture specification in [Issue #1](https://github.com/jarredbarber/webnvim/issues/1).

## Deployment (`gigahector`)

Deploy the current checkout to `gigahector` over SSH (`pm2` + Caddy behind Cloudflare Tunnel) in one command:

```bash
./scripts/deploy-gigahector.sh
```

Preview planned commands and configuration without running SSH or `rsync`:

```bash
./scripts/deploy-gigahector.sh --dry-run
```

### Prerequisites on the remote host (`gigahector`)

- Rust toolchain (`cargo`, `rustup`) in `~/.cargo/bin`
- Node.js, `npm`, and `pm2` via `~/.nvm/nvm.sh`
- Neovim binary at `/usr/local/bin/nvim` (override with `WEBNVIM_NVIM_BIN` / `--nvim-bin`)
- Caddy (`/usr/bin/caddy`) and passwordless `sudo` for `/etc/caddy/Caddyfile` updates, `caddy validate`, and `systemctl reload caddy`

On first deploy, the script idempotently adds the `wasm32-unknown-unknown` target and uses `wasm-pack` if available, falling back to `wasm-bindgen-cli` (matching the locked `wasm-bindgen` version in `Cargo.lock`) on Linux `aarch64`.

### Configuration

All settings can be overridden via environment variables or CLI flags (`./scripts/deploy-gigahector.sh --help`):

| Variable | Flag | Default | Purpose |
| --- | --- | --- | --- |
| `DEPLOY_HOST` | `--host` | `gigahector` | SSH host alias |
| `REMOTE_DIR` | `--remote-dir` | `/home/jarred/code/webnvim` | Remote checkout directory |
| `WEBNVIM_HOST` | `--bind-host` | `127.0.0.1` | Daemon bind address |
| `WEBNVIM_PORT` | `--port` | `8085` | Daemon HTTP/WS port |
| `CADDY_SITE` | `--caddy-site` | `http://webnvim.jbarb.io` | Caddy site block address |
| `CADDYFILE_PATH` | `--caddyfile` | `/etc/caddy/Caddyfile` | Remote Caddyfile path |
| `PM2_APP_NAME` | `--pm2-app` | `webnvim` | `pm2` process name |
| `WEBNVIM_NVIM_BIN` | `--nvim-bin` | `/usr/local/bin/nvim` | Remote `nvim` executable |

The script syncs source via `rsync` (preserving remote `target/`, `web/node_modules/`, `web/dist/`, and `web/src/wasm-pkg/`), builds WASM/frontend/daemon, restarts the `pm2` app + runs `pm2 save`, backs up `/etc/caddy/Caddyfile` before updating the `webnvim` managed block (rolling back if `caddy validate` fails), reloads Caddy, and verifies HTTP (`/api/health`, `/`) and WebSocket (`/ws`) readiness on both `127.0.0.1:8085` and Caddy.
