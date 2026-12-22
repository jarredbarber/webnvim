# webnvim

A self-hosted, GPU-accelerated web GUI for full Neovim running on a Linux host.

## Screenshots

| Desktop | Mobile |
| --- | --- |
| ![webnvim desktop view](docs/screenshots/desktop.png) | <img src="docs/screenshots/mobile.png" alt="webnvim mobile view" width="240" /> |

## Features

- **Full Neovim backend (`ext_multigrid`):** Runs your Neovim config, plugins, splits, floating windows (`winblend`), terminals, and colorschemes.
- **WebGL2 + Rust/WASM renderer:** Shapes text with ligatures and Nerd Font fallback on a GPU-accelerated canvas, with optional Mosh-style local echo for responsive typing over high-latency connections.
- **Multi-session daemon:** Manage active sessions from the landing page or open directly via URL (`/s/<id>`, `/f/<path>`, `/p/<path>`), with ephemeral session TTL and pinning.
- **Mobile and PWA ready:** Touch scrolling, mode-aware accessory keybar, touch context menu, and a keyboard-driven file browser.
- **Media, previews, and clipboard:** Inline image rendering, live Markdown/HTML preview, and configurable OS clipboard sync.

## Getting Started

### Prerequisites

- Neovim 0.9+ (`nvim` in `PATH`, or set `WEBNVIM_NVIM_BIN`)
- Rust toolchain (`rustup` + `wasm32-unknown-unknown` target) and `wasm-pack`
- Node.js 20+ and `npm`

### Build and Run

```bash
git clone https://github.com/jarredbarber/webnvim.git
cd webnvim

# 1. Build the WASM core
wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg

# 2. Build the web frontend
(cd web && npm ci && npm run build)

# 3. Build and run the daemon
cargo build --release -p webnvim-daemon
WEBNVIM_STATIC_DIR=web/dist ./target/release/webnvim-daemon
```

By default, `webnvim-daemon` listens on `http://127.0.0.1:3000`. Configure it with flags or environment variables:

- `WEBNVIM_HOST` (default `127.0.0.1`)
- `WEBNVIM_PORT` (default `3000`)
- `WEBNVIM_WORKDIR` (default starting directory for Neovim sessions)
- `WEBNVIM_ORIGINS` (comma-separated origins, such as `https://webnvim.example.com`; required when you open the daemon through a domain name)
- `WEBNVIM_STATIC_DIR` (path to `web/dist`)
- `WEBNVIM_NVIM_BIN` (default `nvim`)
- `WEBNVIM_CONFIG` (path to settings JSON file)

To run all Rust, WASM, and Playwright E2E checks:

```bash
./scripts/test-all.sh
```

## Authentication

`webnvim` has no built-in authentication and binds to `127.0.0.1:3000` by default. If you expose it beyond localhost, wrap it in your own authentication layer, such as Cloudflare Tunnel with Access, Tailscale, or a reverse proxy like Caddy or Nginx with auth middleware.
