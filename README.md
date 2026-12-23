# webnvim

Local-first Neovim in the browser (`nvim-wasm` + WebGL2), paired with a stateless host capability daemon (`webnvim-daemon`).

## Screenshot

![webnvim desktop view](docs/screenshots/desktop.png)

## Features

- **Browser Neovim (`nvim-wasm`):** Runs Neovim (`ext_multigrid`) inside a dedicated Web Worker using `SharedArrayBuffer`, mounting the host filesystem at the same absolute paths through Emscripten `HOSTFS` over `/api/fs/*` with companion Lua modules for [configuration](#configuration).
- **WebGL2 + Rust/WASM renderer:** Decodes Msgpack-RPC frames, shapes text with ligatures and Nerd Font fallback (`rustybuzz` + `swash`), and renders smoothly via instanced WebGL2 with optional backdrop blur behind floating windows.
- **Stateless host daemon (`webnvim-daemon`):** Serves the web bundle with required `COOP`/`COEP` headers, provides `/api/fs/*` endpoints for `HOSTFS`, and exposes `/ws` JSON-RPC process streaming (`spawn_*`) for shell commands and host language servers.
- **Markdown preview (`:WebnvimPreview`):** Toggles a live preview of the current buffer beside the editor, including unsaved edits. `:WebnvimPreview {file}` previews a file, and links to local Markdown files work. See [Preview](#preview).

## Getting Started

### Prerequisites

- Rust toolchain (`rustup` + `wasm32-unknown-unknown` target) and `wasm-pack`
- Node.js 20+ and `npm`
- `curl` and `unzip` (used by `./scripts/fetch-nvim-wasm.sh`)

### Build and Run

```bash
git clone https://github.com/jarredbarber/webnvim.git
cd webnvim

# 1. Fetch nvim-wasm assets and build the WASM core
./scripts/fetch-nvim-wasm.sh
wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg

# 2. Build the web frontend
(cd web && npm ci && npm run build)

# 3. Build and run the daemon
cargo build --release -p webnvim-daemon
WEBNVIM_STATIC_DIR=web/dist ./target/release/webnvim-daemon
```

### Host filesystem

With a daemon, the editor shows the whole host filesystem at the same absolute paths. **There is no sandbox:** a client that can reach the daemon can read and write each file that the daemon user can, and `:!` already runs any command.

- `/dev`, `/proc`, `/runtime` and `/webnvim` belong to the browser. Cache, swap and `tempname()` files are under `/webnvim`, so host processes cannot see them.
- Files directly in `/` are not shown, and you cannot create an entry there.
- A directory that the host adds to `/` appears after you reload the page.

By default, `webnvim-daemon` listens on `http://127.0.0.1:3000`. Configure it with CLI flags or environment variables:

- `WEBNVIM_HOST` (default `127.0.0.1`)
- `WEBNVIM_PORT` (default `3000`)
- `WEBNVIM_WORKSPACE` (default `.`, host workspace root exposed to the client)
- `WEBNVIM_HOME` (optional host directory to use as `$HOME` for Neovim config, plugins, and state; default is the workspace)
- `WEBNVIM_STATIC_DIR` (path to `web/dist`)
- `WEBNVIM_ORIGINS` (comma-separated allowed origins, such as `https://webnvim.example.com`; required when you open the daemon through a domain name)
- `WEBNVIM_MAX_FILE_BYTES` (default `16777216`, maximum file size in bytes)

### Frontend Dev Server

After steps 1 and 2 above, run the daemon and the Vite dev server in two terminals:

```bash
# Terminal 1: daemon on 127.0.0.1:3000
cargo run -p webnvim-daemon -- --workspace /path/to/project

# Terminal 2: Vite on http://localhost:5173
cd web && npm run dev
```

Open `http://localhost:5173`. Vite forwards `/ws` and `/api` to the daemon at `127.0.0.1:3000`. This setup does not need `--origin`, because Vite keeps the browser's `Host` and `Origin` headers and they match.

The daemon rejects a page on any other local port with `403`, unless `WEBNVIM_ORIGINS` or `--origin` lists the origin of that page.

### Tests

To run all Rust, WASM, and Playwright E2E checks:

```bash
./scripts/test-all.sh
```

## macOS app

`macos/` holds a small native window (`WKWebView`) for the editor that a `webnvim-daemon` serves. Neovim still runs in the web view, and the daemon provides files and processes. It needs macOS 13 and the Xcode command line tools.

```bash
./macos/bundle.sh
open macos/build/WebNvim.app
```

To use a released build instead, download `WebNvim.zip` from a `macos-build-*` [release](https://github.com/jarredbarber/webnvim/releases) and unzip it. The app is signed ad hoc and is not notarized, so macOS blocks a downloaded copy. Remove the quarantine mark, then open the app:

```bash
xattr -dr com.apple.quarantine WebNvim.app
open WebNvim.app
```

You can also try to open the app once, then select **Open Anyway** in **System Settings > Privacy & Security**.

At first launch, enter the server URL, such as `https://webnvim.example.com` or `http://127.0.0.1:3000`. Plain `http` works only for `localhost`, `127.0.0.1` and `::1`. Change the URL with **WebNvim > Change Server…** (Cmd+,). If a proxy protects the server, log in on its page inside the app. The daemon needs `--origin` as it does for a browser.

`macos/build/WebNvim.app/Contents/MacOS/WebNvim --self-check` loads the server, prints whether the page is cross-origin isolated and Neovim is connected, and exits.

Limits:

- Some identity providers, such as Google, refuse login in an embedded web view. Passkey login is likely to fail. These two limits are not verified.
- When the proxy session expires, file and process requests fail until you reload and log in again. A reload restarts Neovim.
- There is one window and one server. The app is signed ad hoc and is not notarized.

## Configuration

Set `vim.g.webnvim` in your `init.lua`. Desktop Neovim ignores it, so a shared config needs no guard. All keys are optional:

```lua
vim.g.webnvim = {
  font_size = 14,           -- CSS pixels, 8 to 72
  line_height = 1.25,       -- multiplier, 1.0 to 2.5
  smooth_scroll = true,     -- animate window scroll
  cursor_animation = false, -- animate cursor movement
  clipboard_sync = true,    -- sync the + and * registers with the browser clipboard
  markdown_images = true,   -- show the images of Markdown links below their line
  -- backdrop_blur = true,  -- blur behind translucent floating windows
}
```

`backdrop_blur` has no default value. When you do not set it, blur is on unless the system asks for reduced transparency or reduced motion.

To change settings while Neovim runs, call `require("webnvim").configure({ font_size = 16 })`. These values override `vim.g.webnvim` until you reload the page.

## Inline images

webnvim shows PNG, JPEG, WebP, and SVG files below a line of the buffer. It does this for local image links in Markdown buffers. Lua code can show an image too:

```lua
local image = require("webnvim.image")
local id = image.place("diagram.png", { line = 10 }) -- also: buf, max_cols, max_rows
image.clear(id) -- clear() removes all images of the current buffer
```

The file must be in a directory that the daemon serves. The limits are 20 MiB for each file and 4096 × 4096 pixels. Images use virtual lines, so they do not wrap: a narrower split cuts an image off. An image keeps its size in cells when the window or the font size changes. Remote URLs and animations are not supported.

webnvim also shows images that a plugin sends with the Kitty graphics protocol through `nvim_ui_send`, for example `snacks.image`. Only file transmission with Unicode placeholders is supported. `snacks.image` needs ImageMagick to convert other formats, so only PNG files work with it. If a plugin shows Markdown images, set `markdown_images = false` to prevent two copies.

## Tree-sitter grammars

Put a grammar and its queries in the Neovim config of the host:

```bash
lang=json version=v0.24.8 # a release tag of the grammar
curl -fLo ~/.config/nvim/parser/$lang.so --create-dirs \
  https://github.com/tree-sitter/tree-sitter-$lang/releases/download/$version/tree-sitter-$lang.wasm
curl -fLo ~/.config/nvim/queries/$lang/highlights.scm --create-dirs \
  https://raw.githubusercontent.com/tree-sitter/tree-sitter-$lang/$version/queries/highlights.scm
```

Then start highlighting in `init.lua`:

```lua
vim.api.nvim_create_autocmd("FileType", {
  pattern = { "json" },
  callback = function() vim.treesitter.start() end,
})
```

- **Grammar:** Use the `.wasm` file from the release of the grammar, for example under [github.com/tree-sitter](https://github.com/tree-sitter). Name it `parser/<lang>.so`. A file name that ends in `.wasm` does not load.
- **Desktop Neovim:** It cannot load these files, so a config that you share with it needs another directory. Set `vim.opt.rtp:prepend(...)` under `if vim.env.WEBNVIM then`.
- **Same version:** Take the grammar and its queries from the same release. A query for another version can fail with `Invalid node type`. This also applies to the queries of `nvim-treesitter`, which follow its own grammar versions.
- **Queries:** Some queries inherit from another language. JavaScript for example also has `highlights-jsx.scm` and `highlights-params.scm`.
- **Not supported:** `:TSInstall` of `nvim-treesitter` needs a compiler.
- **Build:** `scripts/nvim-wasm/build.sh` builds the `nvim-wasm` that loads grammars.

## Preview

`:WebnvimPreview` opens or closes the pane for a `markdown` buffer. `Escape` in the pane, or a click on the editor, gives the keys back to Neovim. The header of the pane shows the path of the file and a close button.

- **File:** `:WebnvimPreview {file}` shows a Markdown file from any buffer. The pane stays on that file until you close it or enter another `markdown` buffer. No buffer is created for the file. Changes on disk do not update the pane unless the file is loaded in a buffer.
- **Links:** A click on a link to a local `.md` or `.markdown` file shows that file. A relative link starts at the directory of the shown file, and an absolute link is a path on the host. `#` links scroll. Other links do nothing.

The preview is a sandboxed frame. It cannot reach the daemon, the editor page or the network.

- **Network:** Remote images, stylesheets, scripts and links do not load. There is no opt-in.
- **Scripts:** Scripts in Markdown do not run.
- **Local assets:** Only `<img src>` and `<link rel="stylesheet">` load local files. The reference must be relative and point into the directory of the shown file or below it. Hidden names, `..` and symlinks are refused. Allowed types are png, jpg, jpeg, gif, webp, avif, bmp, ico, svg and css. The limits are 10 MiB for each file and 25 MiB for each render. `url()` and `@import` in CSS are not followed.

## Authentication

`webnvim` has no built-in authentication and binds to `127.0.0.1:3000` by default. If you expose it beyond localhost, wrap it in your own authentication layer, such as Cloudflare Tunnel with Access, Tailscale, or a reverse proxy like Caddy or Nginx with auth middleware.
