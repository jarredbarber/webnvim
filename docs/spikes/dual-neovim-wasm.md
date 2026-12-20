# Spike Report: Dual-Neovim WASM Shadow Prediction vs `PredictionEngine` (#161 / #170)

**Verdict: No-Go for shipping Dual-Neovim WASM as the default production prediction engine.**

Keep the existing in-process `PredictionEngine` (`crates/webnvim-wasm/src/prediction.rs`) as the default local-echo engine. If richer Normal-mode motions or edits (such as `w`, `b`, `0`, `$`, `dd`) are desired later, extend `PredictionEngine` with lightweight line/keymap metadata hints from `lua/webnvim/` instead of running a second headless Neovim binary in a browser Web Worker.

---

## 1. What Was Built and Tested

To evaluate Dual-Neovim WASM end-to-end against real `webnvim-daemon` + `nvim --headless`, we integrated the spike components on branch `dual/170-dual-benchmark`:

- **Opt-in Dual-Shadow Controller (`?shadow=1`)**: `web/src/shadow/DualShadowController.ts`, lazy-loaded from `web/src/ui/App.ts` only when `?shadow=1` is present in the URL. `web/src/net/rpcClient.ts` forwards raw `Uint8Array` notification frames to `onNotification` so `NOTIFY_SHADOW_SYNC` (`webnvim_shadow_sync`) frames feed directly into `ShadowReconciler.ingest_rpc_frame(...)` without re-encoding.
- **Real Local WASM Worker + Remote Authoritative Sync**:
  - `ShadowWorkerClient` boots `nvim-opt.wasm` + `nvim-runtime-min.tar.gz` inside a Web Worker over `SabStdinChannel` (`SharedArrayBuffer` + `Atomics.wait`), attaches a separate `WebNvimCore` instance (`shadowCore`) to decode local `redraw` frames, and renders `shadowCore` on the WebGL2 canvas once seeded.
  - On connect, `DualShadowController` calls `require('webnvim.shadow_sync').enable()` on the remote daemon, seeds `nvim-opt.wasm` from the remote `snapshot`, classifies inputs with `ShadowReconciler.classify_input(mode, keys)`, runs predictable inputs locally and remotely, sends `emit_ack(seq)` for sequence-acked reconciliation, and re-seeds on `DivergedRollback` / `ReseedRequired`.
- **Shared WebSocket Delay Proxy**: Extracted `startWsDelayProxy`, `createDelayedWriter`, `DelayProxyHandle`, and `StartWsDelayProxyOptions` from `web/tests/local-echo.spec.ts` into `web/tests/wsDelayProxy.ts` (re-exported from `web/tests/helpers.ts`) with an opt-in `coopCoepHeaders: true` flag to enable `window.crossOriginIsolated === true` and `SharedArrayBuffer` in Playwright tests against `webnvim-daemon`.
- **Playwright Benchmark Suite**: `web/tests/dual-shadow-benchmark.spec.ts` benchmarking `0 ms` baseline, `80 ms` RTT (40 ms one-way, Portland), and `225 ms` RTT (112.5 ms one-way, Melbourne), alongside a `PredictionEngine` comparison test under identical RTT profiles.

---

## 2. Exact Verification Commands

All commands were executed inside the isolated worktree `/tmp/webnvim-worktrees/dual-neovim-wasm/170-dual-benchmark`:

```bash
./scripts/fetch-nvim-wasm.sh
cargo test --workspace
wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg
cd web && npm run typecheck && npm run build
cd web && npx playwright test tests/shadow-worker.spec.ts tests/local-echo.spec.ts tests/dual-shadow-benchmark.spec.ts --reporter=list
```

Observed results:
- `cargo test --workspace`: `36 + 2 + 44 + 16 + 72 = 170 passed; 0 failed`.
- `wasm-pack build` + `npm run typecheck` + `npm run build`: exited `0`. `DualShadowController` code-split into `dist/assets/DualShadowController-DIsMjkZW.js` (`17.44 kB` raw / `5.42 kB` gzip).
- `npx playwright test tests/shadow-worker.spec.ts tests/local-echo.spec.ts tests/dual-shadow-benchmark.spec.ts`: `10 passed` in `22.6s`.

---

## 3. Asset Sizes & Worker Startup Metrics

### Measured Asset Sizes

Measured via `./scripts/fetch-nvim-wasm.sh` (`gzip -9` / `sha256sum`) and `wc -c` / `gzip -c`:

| Asset | Raw (bytes) | Gzip (bytes) | Role |
|---|---:|---:|---|
| `web/src/wasm-pkg/webnvim_wasm_bg.wasm` | 4,361,523 | 2,313,849 | Existing UI core, text shaper, `PredictionEngine`, and `ShadowReconciler` |
| `web/public/vendor/nvim-wasm/nvim-opt.wasm` | 5,285,474 | 1,712,950 (`gzip -9`) / 1,721,845 (default) | Headless Neovim WASM (`v0.1.2`) |
| `web/public/vendor/nvim-wasm/nvim-runtime-min.tar.gz` | 633,030 | 633,030 (decompressed tar: 2,426,880) | Minimal Neovim runtime extracted into in-memory VFS |
| `web/public/vendor/nvim-wasm/nvim.wasm` | 7,906,461 | 2,650,194 (`gzip -9`) / 2,662,611 (default) | Unoptimized reference build (not shipped) |

Enabling Dual-Neovim WASM adds **5,918,504 bytes (5.92 MB) raw / ~2.35 MB gzipped** of static assets over the existing `webnvim_wasm_bg.wasm` payload.

### Measured Chromium Worker Boot Times

Measured in Chromium Playwright against `webnvim-daemon` (`dual-shadow-benchmark.spec.ts`, localhost fetch):

| Run | `fetchMs` | `untarMs` | `wasmCompileMs` | `bootStartMs` | `totalBootMs` |
|---|---:|---:|---:|---:|---:|
| 0 ms baseline run | 43.54 ms | 10.94 ms | 4.31 ms | 5.43 ms | 84.90 ms |
| 80 ms Portland run | 15.97 ms | 6.21 ms | 5.27 ms | 6.03 ms | 41.52 ms |
| 225 ms Melbourne run | 39.21 ms | 6.61 ms | 4.60 ms | 5.74 ms | 62.85 ms |
| `shadow-worker.spec.ts` (Vite dev) | 17.33 ms | 1.84 ms | 5.44 ms | 6.11 ms | 41.20 ms (first redraw: 36.83 ms) |

Note: `fetchMs` above reflects loopback HTTP transfer (`127.0.0.1`). Over a 225 ms RTT WAN connection, downloading ~2.35 MB gzipped adds initial connection setup, TLS, and payload transfer time before local prediction becomes active.

---

## 4. Latency & Correctness Benchmarks (0 ms / 80 ms / 225 ms RTT)

### Dual-Neovim WASM (`?shadow=1`, 60 ms inter-key cadence)

Workloads per RTT profile:
- **Insert typing**: `A`, `" typed123"`, `<Esc>` (11 key events).
- **Normal-mode motions**: `0`, `w`, `w`, `l`, `j`, `b`, `k`, `h` (8 key events).
- **Complex edits**: `2`, `G`, `d`, `d`, `1`, `G`, `0`, `w`, `c`, `i`, `w`, `"beta2"`, `<Esc>` (17 key events).

| RTT Profile | Workload | Local Shadow Redraw p50 / p95 (ms) | Local Worker State Read p50 / p95 (ms) | Remote Authoritative `ack_seq` p50 / p95 (ms) |
|---|---|---:|---:|---:|
| **0 ms baseline** | Insert typing (11) | 27.53 / 34.10 | 27.92 / 34.25 | 29.46 / 40.95 |
| **0 ms baseline** | Normal motions (8) | 7.24 / 22.65 | 22.86 / 31.02 | 24.62 / 31.99 |
| **0 ms baseline** | Complex edits (17) | 8.99 / 27.29 | 25.94 / 92.91 | 26.75 / 94.85 |
| **80 ms Portland** | Insert typing (11) | 26.53 / 28.95 | 26.67 / 31.42 | 109.82 / 127.35 |
| **80 ms Portland** | Normal motions (8) | 7.38 / 7.85 | 22.55 / 23.51 | 105.31 / 106.48 |
| **80 ms Portland** | Complex edits (17) | 9.33 / 36.66 | 27.25 / 93.79 | 113.38 / 176.48 |
| **225 ms Melbourne** | Insert typing (11) | 26.68 / 29.28 | 26.84 / 31.49 | 277.42 / 283.87 |
| **225 ms Melbourne** | Normal motions (8) | 7.45 / 8.13 | 23.11 / 23.40 | 251.50 / 252.47 |
| **225 ms Melbourne** | Complex edits (17) | 9.73 / 27.96 | 26.42 / 93.43 | 271.41 / 336.14 |

Note on `remoteRedraw` vs `remoteAck`: `remoteAck` correlates each input by exact `seq <= acked_seq` (`~25 ms` local compute + RTT), whereas raw `redraw` notifications carry no `seq` tag and coalesce under pipelining.

### `PredictionEngine` Local-Echo Baseline (`delay: 0` burst typing)

Measured in the same suite (`_typed123`, 9 characters with `delay: 0`, default editor mode):

| RTT Profile | Local Echo p50 / p95 (ms) | Remote Redraw (`InputLatencyTracker`) p50 / p95 (ms) |
|---|---:|---:|
| **0 ms baseline** | 1.32 / 2.47 | 14.50 / 16.00 |
| **80 ms Portland** | 1.02 / 1.63 | 82.40 / 83.70 |
| **225 ms Melbourne** | 0.92 / 1.59 | 227.30 / 229.60 |

### Correctness & Reconciliation Verification

Across all 3 RTT profiles (`0 ms`, `80 ms`, `225 ms`):
- `window.crossOriginIsolated` was `true` with zero `SharedArrayBuffer` or page errors.
- All 40 predictable fast-path steps across insert typing, normal motions, and complex edits confirmed via `FastPathConfirmed` (`fastPathConfirmCount: 40`) with **0** unexpected divergences (`[]` predictable steps had `ReconcileStatus::DivergedRollback`).
- **Custom keymap fallback**: Registering `Q -> I[Q]<Esc>` and calling `emit_snapshot(0, true)` gave `classifyInput('n', 'Q') === 1` (`FallbackCustomMapping`). Pressing `Q` skipped local prediction, executed remotely, triggered `DivergedRollback` + reseed, and converged (`localText === remoteText`, canvas row 0 `[Q]alpha beta2 gamma typed123`).
- **Remote mutation divergence recovery**: Mutating line 0 remotely to `[server-mutated]` incremented `divergenceCount` from `3` to `4` and reseeded `nvim-opt.wasm`, converging both `localText === remoteText` and `shadowRowText(0) === getRowText(0) === '[server-mutated]'`.

---

## 5. Architecture Comparison & Observed Edge-Case Tradeoffs

| Dimension | `PredictionEngine` (`prediction.rs`) | Dual-Neovim WASM (`ShadowWorkerClient` + `ShadowReconciler`) |
|---|---|---|
| **Insert local feedback (p50)** | **0.92 to 1.32 ms** | **26.53 to 27.53 ms** (20x slower due to `SabStdinChannel`, WASI `poll_oneoff`, `postMessage`, and Neovim RPC loop) |
| **Normal motion / edit coverage** | Basic (`h/j/k/l`, Insert chars, `BS`, `<Left>/<Right>`) | Full vanilla Vim grammar (`w`, `b`, `0`, `2G`, `dd`, `ciw`) |
| **Zero-delay burst typing (`delay: 0`)** | Handled natively on main thread with 0 false rollbacks | Coalesces in `SabStdinChannel` ahead of deferred `nvim_exec_lua` reads; earlier runs hit 20 to 26 `LineMismatch` rollbacks unless inputs are serialized at ~25 ms/key |
| **`vgetc()` blocking on multi-key commands** | Not affected | `1-9` counts (`2G`), `g` prefixes (`gg`), and operator text-object prefixes (`ci` waiting for `w`) block inside Neovim's `safe_vgetc()`, stalling deferred `nvim_exec_lua` state reads (causing 92.91 to 93.79 ms p95 in `complex`) |
| **Neovim 0.11 default keymap collisions** | Not affected | Built-in normal-mode LSP mappings (`grn`, `gra`, `grr`, `gri`, `grt`, `gO`) prefix-match `'g'` in `ShadowStateMachine.classify_input`, forcing fallback/reseed on `gg` |
| **Extra download & memory** | **0 bytes** (included in existing `webnvim_wasm_bg.wasm`) | **5.92 MB raw (~2.35 MB gzip)** + dedicated Worker WASM memory + second `WebNvimCore` |
| **COOP / COEP requirement** | None | Mandatory (`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`) for `SharedArrayBuffer`, which breaks cross-origin `/p/` preview embeds unless third-party resources send CORP/CORS |
| **Plugins / LSP / FS parity** | Explicit 600 ms suppression / 1500 ms expiry on unconfirmed ops | `nvim-opt.wasm` (`-u NORC --noplugin`) lacks user plugins (`nvim-cmp`, autopairs, Treesitter, Telescope), LSP servers, and host filesystem state; plugin edits trigger `DivergedRollback` flicker |

---

## 6. Recommendation

**No-Go for production integration of Dual-Neovim WASM.**

1. For the primary pain point over 80 ms to 225 ms RTT (Insert-mode typing and cursor navigation), `PredictionEngine` already delivers **~1 ms** visual feedback with **0** bundle overhead, **0** COOP/COEP deployment constraints, and **0** burst-typing race conditions.
2. `ShadowWorkerClient` takes **~27 ms p50** for Insert-mode redraws, **~93 ms p95** when multi-key commands touch `safe_vgetc()`, adds **~2.35 MB gzipped** assets, and still falls back or diverges whenever Neovim plugins, LSPs, or Neovim 0.11 `gr*` keymaps are involved.
3. **Next step if richer Normal-mode prediction is ever needed**: Archive this spike branch without merging dual-Neovim WASM into `main`, and instead consider extending `PredictionEngine` with lightweight line/keymap metadata notifications rather than shipping a second headless Neovim instance in WASM.
