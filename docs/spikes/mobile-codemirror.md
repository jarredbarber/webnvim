# Spike #162 Report: Mobile CodeMirror 6 Touch Editing Surface

## Verdict: Go

Adopting a lazy-loaded CodeMirror 6 (`TouchEditor`) editing surface behind the Canvas/Touch mode toggle is viable and ready to promote into `main` as a follow-up PR. Under 250 ms simulated RTT, local DOM typing in `.cm-content` updates in **4.18 ms** (single character) and **4.11 ms** (multi-character word) while authoritative Neovim persistence completes in **260.49 ms** and **516.09 ms**. Initial Canvas-only bundle overhead is **+5.30 kB raw (+1.17 kB gzip)**, because CodeMirror 6 is isolated in a lazy **292.20 kB raw (94.42 kB gzip)** chunk loaded only when the user enters Touch mode.

## Measured Bundle Delta vs `main`

Measured directly from production `vite build` outputs on `main` (`d882a60`) and `mobile-codemirror/173-e2e-report` (tip `d990bd9` plus `mobile-codemirror.spec.ts` and this report). Gzipped sizes use default Node `zlib.gzipSync` (level 6), matching Vite's build report.

| Artifact | `main` (`d882a60`) Raw | `main` Gzip | Spike Raw | Spike Gzip | Delta (Raw / Gzip) |
| --- | --- | --- | --- | --- | --- |
| `dist/index.html` | 40.92 kB | 5.85 kB | 41.77 kB | 5.94 kB | +0.85 kB / +0.09 kB |
| `dist/assets/index-*.css` | 39.22 kB | 10.40 kB | 39.22 kB | 10.40 kB | 0.00 kB / 0.00 kB |
| `dist/assets/index-*.js` (initial entry) | 617.29 kB | 173.76 kB | 622.59 kB | 174.93 kB | +5.30 kB / +1.17 kB |
| `dist/assets/TouchEditor-*.js` (lazy CM6 chunk) | 0.00 kB | 0.00 kB | 292.20 kB | 94.42 kB | +292.20 kB / +94.42 kB |
| `dist/assets/webnvim_wasm_bg-*.wasm` | 4,332.28 kB | 2,300.73 kB | 4,332.28 kB | 2,300.73 kB | 0.00 kB / 0.00 kB |

Key chunking result:
- Desktop and Canvas-only mobile loads pay **+1.17 kB gzip** (+0.67% on the entry JS bundle) for mode toggle UI and lazy import plumbing.
- `@codemirror/state`, `@codemirror/view`, and `@codemirror/commands` stay strictly inside `TouchEditor-*.js` via `await import('./TouchEditor')` in `web/src/ui/App.ts`.

## Measured E2E Latencies and Behavior

Measured in headless Chromium against real `webnvim-daemon` and real `nvim --headless` using `web/tests/mobile-codemirror.spec.ts`:

### 1. Local Typing Under 250 ms Simulated RTT

Traffic passed through `startWsDelayProxy(daemon.url, 125)` (125 ms one-way WebSocket delay, ~250 ms RTT) on a `390x844` coarse-pointer phone context (`hasTouch: true`, `isMobile: true`):

| Metric | Full Suite Run | Isolated Spec Run | Notes |
| --- | --- | --- | --- |
| Single char (`"X"`) local `.cm-content` echo | 4.18 ms | 2.84 ms | Measured while `pendingEditCount > 0 \|\| inFlight === true` |
| Single char authoritative Neovim persistence | 260.49 ms | 259.70 ms | 1 RTT through the 250 ms delay proxy |
| Word (`"word"`) local `.cm-content` echo | 4.11 ms | 9.15 ms | All 4 characters render locally before RTT |
| Word authoritative Neovim persistence | 516.09 ms | 515.18 ms | 2 pipelined RTTs (`'w'` in flight, `'ord'` coalesced and drained) |

### 2. Concurrent Bidirectional Sync (Zero Echo Loop)

Measured between Page 1 (Canvas mode, `1024x768`) and Page 2 (Touch CM6 mode, `390x844`, `hasTouch: true`) connected to the same `/s/default` session without artificial WS delay:

| Metric | Full Suite Run | Isolated Spec Run | Notes |
| --- | --- | --- | --- |
| Touch (Page 2) to Canvas (Page 1) live render | 31.55 ms | 31.08 ms | Typed `" [touch]"` in `.cm-content` |
| Canvas (Page 1) to Touch (Page 2) live sync | 68.25 ms | 67.80 ms | Typed `" [canvas]"` in Neovim Insert mode |
| Echo-loop stability check (550 ms settle window) | `changedtick=20`, `editSeq=2` | `changedtick=20`, `editSeq=2` | Remote updates never increment `editSeq` |

### 3. Mobile Coarse-Pointer UX and Input Isolation

Verified in `web/tests/mobile-codemirror.spec.ts`:
- On a `390x844` phone viewport (`data-device-mode="phone"`), `.editor-nav` is hidden and `#editor-sheet-pill` opens the bottom sheet to toggle `#sheet-editor-mode-btn`.
- Entering Touch mode renders `#touch-editor-host .cm-content` with `autocorrect="on"`, `autocapitalize="off"`, `spellcheck="true"`, and `aria-label="Touch editor"`.
- `#editor-canvas` becomes `inert` with `aria-hidden="true"`, `#editor-input` becomes `inert`, and `.accessory-bar` hides so Vim key handling never intercepts DOM input.
- Native DOM caret placement, `Shift+ArrowLeft` text selection (`window.getSelection()`), and CodeMirror 6 `history()` undo/redo (`Mod+z` / `Mod+Shift+z`) persist back to the Neovim Canvas upon toggling back.

## Verification Suite Results

All checks ran in `/tmp/webnvim-worktrees/mobile-codemirror/173-e2e-report` after final code edits:

| Check | Command | Result |
| --- | --- | --- |
| Rust workspace tests | `cargo test --workspace` | **165 passed, 0 failed** (37 `webnvim-daemon` lib, 2 `webnvim-daemon` bin, 44 `daemon_integration`, 16 `webnvim-protocol`, 66 `webnvim-wasm`) |
| Rust linter | `cargo clippy --workspace --all-targets` | **Passed** (0 warnings, 0 errors) |
| WASM package build | `wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg` | **Passed** |
| Buffer sync unit tests | `cd web && node --test src/ui/bufSyncReconciler.test.ts` | **9 passed, 0 failed** |
| Frontend typecheck & build | `cd web && npm run typecheck && npm run build` | **Passed** |
| Full Playwright E2E suite | `cd web && npx playwright test` | **134 passed, 0 failed** (1.4m across all specs in `web/tests/`) |

## Architecture and Sync Guarantees / Limitations

### Architecture Overview

1. **Lua protocol (`lua/webnvim/lua/webnvim/buf_sync.lua`)**: Exposes `subscribe`, `unsubscribe`, and `apply_edits`. Attaches `nvim_buf_attach` callbacks (`on_lines`, `on_changedtick`, `on_reload`, `on_detach`) and a `BufWipeout` autocmd to broadcast `webnvim_buf_sync` notifications (`snapshot`, `lines`, `resync`, `detach`). Echoes produced by `apply_edits` carry `origin_client_id` and `edit_seq` so the originating client suppresses its own `on_lines` round-trip.
2. **Daemon detach guard (`crates/webnvim-daemon/src/rpc_bridge.rs`)**: Tracks whether a WebSocket connection performed `nvim_ui_attach`, preventing unintended `nvim_ui_detach` side effects for connections that only issue non-UI RPCs.
3. **Frontend reconciler (`web/src/ui/bufSyncReconciler.ts`, `web/src/ui/TouchEditor.ts`)**: Converts CodeMirror 6 `ChangeSet` ranges from UTF-16 code units to UTF-8 byte columns, emits multi-edit transactions in reverse document order for atomic Lua replay, queues edits while one batch is in flight, and marks remote `apply_delta` transactions with `remoteSyncAnnotation` and `Transaction.addToHistory.of(false)`.

### Guarantees and Known Limitations

- **Local CM6 `history()` vs Neovim undo tree**: CodeMirror 6 `Mod+z` and `Mod+Shift+z` operate on CM6's local `history()` extension and push reverse edits to Neovim through `apply_edits`. Remote `snapshot` or `resync` payloads call `view.setState(...)`, which clears CM6's local undo stack. Undoing inside Canvas mode (`u`) uses Neovim's `undotree()` and updates CM6 live over `on_lines`.
- **`changedtick` conflict and resync behavior**: `BufSyncReconciler` pipelines at most one `inFlight` batch and coalesces newer local edits into `queuedEdits`. If a non-echo remote `lines` notification arrives while local edits remain unconfirmed, or if Neovim rejects a batch with `stale_changedtick` because another client edited first, `buf_sync.lua` emits an authoritative `resync` snapshot and `TouchEditor` replaces the CM6 document (last-authoritative-snapshot wins, with no OT/CRDT merge).
- **Multi-buffer switching (`switchToCurrentBuffer` / `on_detach` / `buf_wipeout`)**: Switching files or buffers via the web drawer calls `touchEditor.switchToCurrentBuffer()`, flushing in-flight edits, unsubscribing from the old `bufnr`, and subscribing to buffer `0`. If Neovim detaches or wipes the buffer, `on_detach` or `BufWipeout` marks CM6 read-only and re-subscribes to buffer `0`. Buffer switches initiated directly in a separate Neovim client (such as `:e` or `:bn`) do not push a `BufEnter` resync notification; Touch mode remains attached to its subscribed `bufnr` until the user switches via the drawer or re-toggles Touch mode.
- **Plain-text editing scope**: Touch mode is a plain-text mobile editing fallback with OS autocorrect, spellcheck, and native selection. It intentionally omits Neovim LSP completions, Treesitter syntax highlighting, and multi-cursor/CRDT merging.
