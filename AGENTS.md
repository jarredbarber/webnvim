# webnvim

Local-first Neovim in the browser (`nvim-wasm` + WebGL2), paired with a stateless host capability daemon and a native iOS client (`jarredbarber/webnvim`).

## Architecture & Single Sources of Truth

- **Browser Neovim + GPU Renderer**:
  - `nvim-wasm` (`v0.14.0`) runs in a dedicated Web Worker using `SharedArrayBuffer` for stdin ring buffering, requiring `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on all static/HTML responses.
  - `crates/webnvim-wasm` (`cdylib` via `wasm-bindgen`, zero DOM/Canvas calls) decodes Msgpack-RPC `redraw` frames, owns `ext_multigrid` state, shapes runs (`rustybuzz` + `swash`), steps scroll/cursor springs, and packs flat GPU instance buffers in WASM linear memory.
  - `web/src/renderer/` (`WebGL2Renderer`) reads WASM linear memory views directly for instanced WebGL2 rendering.
  - `web/src/input/` — **Single source of truth** for keyboard/IME encoding (`keydown` + `beforeinput` + `compositionend`), mouse encoding, and `navigator.keyboard.lock()`.
  - `web/src/net/` (`RpcClient`, `ClipboardBridge`) — **Single source of truth** for Msgpack-RPC transport and browser clipboard integration.
  - `web/src/ui/` (`App.ts`, `settingsStore.ts`) — Minimal editor shell mounting the WebGL2 canvas, input controllers, and RPC client.
- **Stateless Host Capability Daemon**:
  - `crates/webnvim-protocol` — **Single source of truth** for wire constants, RPC contracts, and shared protocol types across the daemon, web frontend, and iOS client.
  - `crates/webnvim-system` — Stateless host filesystem, `rg` search, and revision/CAS capability primitives.
  - `crates/webnvim-daemon` — Axum + Tokio HTTP/WebSocket daemon serving `/ws`, health checks, and static `web/dist` assets with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers (never duplicate `path_guard::resolve_within_root`).
- **Companion Lua Bridge**:
  - `lua/webnvim/` — Companion Lua modules for remote VFS (`BufReadCmd`/`BufWriteCmd` with `BaseRevision` CAS), `rg` search, clipboard sync, and IDBFS persistence.
- **Native iOS Client**:
  - `ios/` (`WebNvimApp` + `WebNvimKit`) — Native SwiftUI + `UITextView` client connecting directly to `webnvim-daemon` `/ws`.
- `scripts/` — `test-all.sh` (full-stack local verification across Rust, WASM, web build, and Playwright E2E).

## Repo Invariants & Testing Conventions

1. **Rust lint & safety**: `cargo clippy --workspace --all-targets -- -D warnings` must pass cleanly. Zero `unwrap()`/`expect()` or unsafe indexing in non-test code, zero `#[allow(dead_code)]`, and prefer `.as_chunks::<N>().0` instead of `chunks_exact`.
2. **COOP/COEP headers**: Static/HTML responses from `webnvim-daemon` and Caddy must emit `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.
3. **Isolated Neovim tests**: Tests invoking `nvim` must pass `--clean` or use an isolated temp `XDG_CONFIG_HOME` (never load host `~/.config/nvim`).
4. **Secret / deploy hygiene**: Keep `git ls-files '.agents/skills/deploy-*'` empty; host deploy skills remain gitignored.
5. **Web & WASM verification**:
   - `wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg`
   - `cd web && npm run typecheck && npm run build`
   - `cargo test --workspace`

## Workflow Skills

Project-local workflows live in `.agents/skills/`:
- `ticket-triage`: Categorize an issue and post a durable Agent Brief comment.
- `ticket-execute`: Implement a ticket with TDD inside a dedicated git worktree and open a PR.
- `ticket-review`: Audit a PR diff + tests for correctness, DRY, YAGNI, and security.
- `epic-review`: Audit `main` holistically at the end of an epic and file cleanup/refactor tickets.
