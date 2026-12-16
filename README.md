# webnvim

A self-hosted, GPU-accelerated, mobile-friendly web GUI for full Neovim running on a Linux VM.

## Specification

See the full product and architecture specification in [Issue #1](https://github.com/jarredbarber/webnvim/issues/1).

## Running Locally

Build the WASM core, run all tests, and launch Playwright E2E verification:

```bash
./scripts/test-all.sh
```

Run `webnvim-daemon` directly with configurable bind/runtime environment variables (`WEBNVIM_HOST`, `WEBNVIM_PORT`, `WEBNVIM_STATIC_DIR`, `WEBNVIM_NVIM_BIN`):

```bash
WEBNVIM_HOST=127.0.0.1 WEBNVIM_PORT=8085 WEBNVIM_STATIC_DIR=web/dist cargo run --release -p webnvim-daemon
```
