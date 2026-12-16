# webnvim

GPU-accelerated, mobile-friendly web GUI for full Neovim hosted on a Linux VM (`jarredbarber/webnvim`).

## Architecture & Single Sources of Truth

- `crates/webnvim-protocol` — **Single source of truth** for wire constants, `ServerSettings`, `SessionInfo`, `SessionMode`, and custom RPC notification contracts (clipboard, image, preview, mode, split-zoom). Shared by both `webnvim-daemon` and `webnvim-wasm`.
- `crates/webnvim-daemon` — Axum + Tokio single-port HTTP/WebSocket daemon.
  - `path_guard` — **Single source of truth** (`resolve_within_root`) used by `/f/`, `/p/`, and `/api/images`. Never duplicate path containment logic.
  - `session` — Multi-session `nvim --headless --listen` manager, TTL reaper, pin/unpin, automatic Lua companion plugin injection (`WEBNVIM=1`).
  - `rpc_bridge` — Binary Msgpack-RPC WebSocket bridge with 25s heartbeats and `nvim_ui_detach` on disconnect.
- `crates/webnvim-wasm` — `cdylib` (`wasm-bindgen`), zero DOM/Canvas calls. Decodes Msgpack-RPC frames, owns `ext_multigrid` state, shapes runs (`rustybuzz` + `swash`), runs scroll/cursor springs, packs flat GPU instance buffers in WASM linear memory.
- `lua/webnvim/` — Embedded Lua companion runtime extracted by the daemon and injected automatically into every spawned `nvim`.
- `web/` — Vite + TypeScript + Playwright PWA frontend:
  - `web/src/renderer/` — WebGL2 instanced renderer reading WASM linear memory views directly + grid-anchored image overlays.
  - `web/src/input/` — **Single source of truth** for keyboard/IME encoding (`keydown` + `beforeinput` + `compositionend`), mouse, touch gestures, and `navigator.keyboard.lock()`.
  - `web/src/net/` — **Single source of truth** for WebSocket client (25s heartbeat, backoff, `visibilitychange` reconnect) and REST API client.
  - `web/src/ui/` — **Single source of truth** for responsive device mode detection (phone / folded Fold vs tablet / unfolded Fold / iPad vs desktop), router, views, accessory bar, and bottom sheet / drawer.
- `scripts/` — `deploy-gigahector.sh` (SSH build + `pm2` + Caddy behind Cloudflare Tunnel) and `test-all.sh`.

## Testing Seams & Conventions

1. **Daemon integration tests**: `cargo test --workspace` — run against real `nvim --headless` using `--clean-nvim` or an isolated temp `XDG_CONFIG_HOME` (never load host `~/.config/nvim` in tests; test custom user `init.lua` via temp `XDG_CONFIG_HOME`).
2. **WASM core tests**: `cargo test -p webnvim-wasm` (native target) + `wasm-pack build crates/webnvim-wasm --target web` — verify redraw decoding, layout, shaping, and instance buffer packing without a browser GPU.
3. **Full-stack E2E tests**: `cd web && npm run typecheck && npm run build && npx playwright test` — run against real `webnvim-daemon` + real `nvim --headless` with Chromium SwiftShader WebGL2 flags (`--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader`).

## Workflow Skills

Project-local workflows live in `.agents/skills/`:
- `ticket-triage`: Categorize an issue and post a durable Agent Brief comment.
- `ticket-execute`: Implement a ticket with TDD inside a dedicated git worktree and open a PR.
- `ticket-review`: Audit a PR diff + tests for correctness, DRY, YAGNI, and security.
- `epic-review`: Audit `main` holistically at the end of an epic and file cleanup/refactor tickets.
- `deploy-gigahector`: Build and deploy `main` to `gigahector` via SSH (`pm2` + Caddy).
