# webnvim

Local-first Neovim in the browser (`nvim-wasm` + WebGL2), paired with a stateless host capability daemon (`jarredbarber/webnvim`).

## North Star: Transparent Neovim

For the user, webnvim should be no different from running `nvim` over ssh, as far as we can manage, plus add-ons such as the Markdown preview. A difference from that is a defect or a documented limit. The list of limits is in `README.md` under "What works"; update it when a change adds or removes one.

## Architecture & Single Sources of Truth

- **Browser Neovim + GPU Renderer**:
  - `nvim-wasm` (`v0.14.0`) runs in a dedicated Web Worker using `SharedArrayBuffer` for stdin ring buffering, mounts the whole host filesystem at the same absolute paths via Emscripten `HOSTFS` over `/api/fs/*` when connected to `webnvim-daemon` (one mount per directory in `/`, and `HOSTFS.overlayRoot` gives the root node of MEMFS the host operations for the other entries of `/`; `/dev`, `/proc`, `/runtime` and `/webnvim` stay in MEMFS, writes to those four fail except in `/webnvim/{tmp,cache}`, and standalone mode is all MEMFS), and requires `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on all static/HTML responses.
  - `crates/webnvim-wasm` (`cdylib` via `wasm-bindgen`, zero DOM/Canvas calls) decodes Msgpack-RPC `redraw` frames, owns `ext_multigrid` state, shapes runs (`rustybuzz` + `swash`), steps scroll/cursor springs, and packs flat GPU instance buffers in WASM linear memory.
  - `web/src/worker/` — The worker that runs `nvim-wasm`; `vite.config.ts` emits it as the classic script `/nvim-worker.js`. All HOSTFS cache filling and clearing rules belong in `hostFsCache.ts`, which must not depend on Emscripten or the network.
  - `web/src/renderer/` (`WebGL2Renderer`) reads WASM linear memory views directly for instanced WebGL2 rendering.
  - `web/src/input/` — **Single source of truth** for keyboard/IME encoding (`keydown` + `beforeinput` + `compositionend`), mouse encoding, and `navigator.keyboard.lock()`.
  - `web/src/ui/phoneMode.ts` + `web/src/input/touch.ts` + `lua/webnvim/lua/webnvim/phone.lua` — Phone mode: top bar, touch gestures, selection menu and layout around the keyboard. It is active only while `PHONE_MEDIA_QUERY` matches, and `mouse.ts` always ignores touch. Mode rules belong in `phone.lua`, which sends keys with `nvim_feedkeys` and the `n` flag so that user maps do not apply. Call it only through `callLuaInOrder`, which keeps the order with typed input.
  - `web/mobile/index.html` + `web/src/mobile/` — Standalone mobile editor at `/mobile/?file=<absolute path>` built on CodeMirror 6 with zero `nvim.wasm`, `nvim.data`, or renderer WASM preloads or requests. All `/api/fs/*` calls go through `web/src/mobile/hostFs.ts` (using `FS_ROUTE_PREFIX`). Autosave chains `mtime_ms` via `expect_mtime_ms` on `PUT /api/fs/write`, reconciles lost replies by comparing host bytes, and saves conflict copies atomically with `mknod` + `rename` (`no_replace: true`). `web/src/mobile/preview.ts` adds full-screen Markdown preview (following `prefers-color-scheme`) by reusing `PreviewPane`, `previewDocument.ts` (with a `hostFs` asset reader), and `previewLink.ts`. The daemon serves `/mobile`, `/mobile/`, and `/mobile/index.html` with `Cache-Control: no-cache`, COOP/COEP, host/origin, and `webnvim_token` checks.
  - `web/src/net/` (`RpcClient`, `SystemWsClient`, `ProcProxy`, `ClipboardBridge`) — **Single source of truth** for Msgpack-RPC transport, `/ws` `spawn_*` process streaming, and browser clipboard integration.
  - `web/src/ui/` (`App.ts`, `settingsStore.ts`, `settingsModal.ts`) — Minimal editor shell mounting the WebGL2 canvas, input controllers, RPC client, and top-right Settings modal backed by `localStorage` (`webnvim.settings.v1`).
  - `web/src/ui/previewPane.ts` + `previewDocument.ts` + `previewLink.ts` — `:WebnvimPreview [file]` and `/mobile/` Markdown preview (Markdown only). `PreviewPane` takes `onClose`, `onFollowLink`, and optional `onScrollLine` callbacks plus an injectable `PreviewAssetReader` (defaulting to `/api/fs/*` fetch on desktop and `hostFs` on mobile). Links resolve only in `M.resolve_link` of `lua/webnvim/lua/webnvim/preview.lua` and `resolvePreviewLink` of `web/src/ui/previewLink.ts`; both must stay in sync and pass `web/tests/fixtures/preview-links.json`. Untrusted content: keep `sandbox="allow-scripts"` exactly, the frame CSP at the start of `srcdoc`, `frame-src 'none'` in both `web/index.html` and `web/mobile/index.html` (it blocks all network navigation by the frame), and no source markup in the live document. Local assets are inlined only if relative, at or below the directory of the shown file, not hidden, not a symlink, of an image or CSS type, and within 10 MiB each and 25 MiB per render. No script from the source may run: the pane has no defense against a script that reads keys or takes focus. `allow-scripts` is only for the nonce bootstrap script (Escape, links, scroll, live update). `web/tests/preview.spec.ts` and `web/tests/mobile-preview.spec.ts` must not evaluate inside the frame when testing focus theft.
- **Host processes**: Neovim's own process calls run on the daemon. The `libuv/` patch in `scripts/nvim-wasm/` replaces `uv_spawn`, `uv_kill` and `uv_pipe`. The `neovim/` patches define `popen`, `pclose` and `system` for Lua in C, because C callers need the answer before they return. `web/src/worker/proc.ts` and `web/src/net/procProxy.ts` carry all of these over `spawn_*`. Do not replace Neovim's process functions in Lua. Remote plugin providers run unchanged over this proxy; `web/tests/remote-providers.spec.ts` skips if the host has no `pynvim-python` or npm `neovim`.
- **Sockets**: `webnvim_proc.js` replaces the socket syscalls and `getaddrinfo` of Emscripten. `web/src/worker/sock.ts` backs each socket with a device fd of `proc.ts`, and the daemon holds the real socket (`sock_*` on `/ws`, `sock_service.rs`). `sock_bind` makes a TCP or UDP socket that `sock_listen` or `sock_connect` continues by id; a Unix socket binds and listens in one `sock_listen`. `sock_send` and `sock_datagram` carry UDP datagrams, `sock_set_opt` sets keepalive, and `sock_resolve` returns every address and the port of a service. The `libuv/` patch `0002` makes `uv_freeaddrinfo` free that list. A failed write reaches libuv as `EPIPE` or `ECONNRESET`. Sockets give a page no more access than `spawn_*`; they stay behind the same Origin and token checks. The daemon's `runtime_dir` is the base of the editor's `XDG_RUNTIME_DIR`, so that host processes reach `v:servername`.
- **Terminals**: `:terminal` and `pty` jobs are Neovim's own code. The `neovim/` patch makes `pty_proc_unix.c` call `uv_spawn` with `webnvim_pty_next`, and the daemon owns the pseudoterminal. Stdin `eof` hangs it up. `spawn_started` carries the name of the slave (`pty_name`), and `spawn_state` reports a stop or continue, which the daemon finds by polling `waitid` without `WEXITED`. The daemon stops reading after `PTY_WINDOW_BYTES` until `spawn_consumed`, which the worker sends as Neovim reads, so that `Ctrl-C` still works during a flood.
- **Stateless Host Capability Daemon**:
  - `crates/webnvim-protocol` — **Single source of truth** for wire constants, `/api/fs/*` routes, `spawn_*` RPC contracts, and shared protocol types across the daemon and web frontend.
  - `crates/webnvim-system` — Stateless multi-root `HostFsService` backing `/api/fs/*` (the daemon's roots are the workspace, for relative paths, and `/`) with `path_guard` containment, and streaming `SpawnManager` (`spawn_*`) primitives that run in any existing directory, and `SockManager` (`sock_*`).
  - `crates/webnvim-daemon` — Axum + Tokio HTTP/WebSocket daemon serving `/ws` (`spawn_*`, `sock_*`), `/api/fs/*` (`HOSTFS`), a health check (`/api/health`), and static `web/dist` assets with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers (never duplicate `path_guard::resolve_within_canon_roots`).
- **macOS app**:
  - `macos/` — SwiftPM executable and `bundle.sh`, with no Xcode project or dependencies. A `WKWebView` host for the served web editor. Keys stay in `web/src/input`. The app adds only menus, the server URL, the unsaved-work prompt and an `NSPasteboard` route for `navigator.clipboard`. With no server URL, `LocalDaemon.swift` runs the bundled `webnvim-daemon` on `127.0.0.1:47814` with `--token-stdin`. `show` in `main.swift` must set the `webnvim_token` cookie for the local daemon and delete it before each other page load, because cookies are not scoped by port.
- **Companion Lua Bridge**:
  - `lua/webnvim/` — Companion Lua modules for `HOSTFS` cache invalidation, clipboard sync, inline images (`image.lua`), unsaved-buffer tracking, `:WebnvimPreview`, and LuaJIT compatibility shims.
- `scripts/` — `test-all.sh` (full-stack local verification across Rust, WASM, web build, and Playwright E2E).
- `scripts/nvim-wasm/` — `build.sh` builds `nvim.wasm` from pinned Neovim, Zig, and Emscripten versions. Change `nvim.wasm` only with a patch in `neovim/`, `libuv/`, `ghostty/`, or `emscripten/`, then publish a new release and update `scripts/fetch-nvim-wasm.sh`.

## Repo Invariants & Testing Conventions

1. **Rust lint & safety**: `cargo clippy --workspace --all-targets -- -D warnings` must pass cleanly. Zero `unwrap()`/`expect()` or unsafe indexing in non-test code, zero `#[allow(dead_code)]`, and prefer `.as_chunks::<N>().0` instead of `chunks_exact`.
2. **COOP/COEP headers**: Static/HTML responses from `webnvim-daemon` and Caddy must emit `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.
3. **Isolated Neovim tests**: Tests invoking `nvim` must pass `--clean` or use an isolated temp `XDG_CONFIG_HOME` (never load host `~/.config/nvim`).
4. **Secret / deploy hygiene**: Keep `git ls-files '.agents/skills/deploy-*'` empty; host deploy skills remain gitignored.
5. **Web & WASM verification**:
   - `wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg`
   - `cd web && npm run typecheck && npm run build`
   - `cargo test --workspace`

## Frontend Dev Server

After the WASM build, `scripts/fetch-nvim-wasm.sh` and `npm ci`, run `cargo run -p webnvim-daemon -- --workspace <dir>` and `cd web && npm run dev`, then open `http://localhost:5173`. Vite forwards `/ws` and `/api` to `127.0.0.1:3000` and keeps the `Host` and `Origin` headers, so no `--origin` is necessary. The daemon answers `403` to a page on another local port unless `--origin` lists its origin.

## Workflow Skills

Project-local workflows live in `.agents/skills/`:
- `ticket-triage`: Categorize an issue and post a durable Agent Brief comment.
- `ticket-execute`: Implement a ticket with TDD inside a dedicated git worktree and open a PR.
- `ticket-review`: Audit a PR diff + tests for correctness, DRY, YAGNI, and security.
- `epic-review`: Audit `main` holistically at the end of an epic and file cleanup/refactor tickets.
- 
## Rules

- This is a greenfield project with no users. Backward compatibility is a non-issue. Radical design changes are ok if they improve the code/design.
- Complexity must be earned.
- When draining the ticket DAG, maximize parallelism via subagents
- Maximize velocity: 
  - don't wait for CI before approving/merging work; occasional breakages become follow-up tickets.
  - don't run unnecessary builds/tests, which are slow in Rust
- Don't overindex on my personal neovim config
