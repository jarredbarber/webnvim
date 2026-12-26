# webnvim

Neovim in a browser tab, enabling the same editing workflow on a remote machine from anywhere without the lag of an ssh connection. 

- Small remote daemon proxies filesystem and shell commands
- Connect from anywhere (bring your own auth)
- Use the browser or a native Mac app. Native app supports ssh connections and local connections (making it a self-contained neovim UI)
- Renders images and Markdown preview

![webnvim desktop view](docs/screenshots/desktop.png)

## Setup

### Requirements

- **Host:** macOS or Linux.
- **Build:** Rust (`rustup` with the `wasm32-unknown-unknown` target), `wasm-pack`, Node.js 20 or later with `npm`, `curl` and `unzip`.
- **Browser:** A current desktop browser with WebGL2. The automated tests run only in Chromium.
- **Address:** Open the editor on `localhost` or over HTTPS. It does not start on plain HTTP to another machine. The [macOS app](#macos-app) is the exception.

### Build and run

```bash
git clone https://github.com/jarredbarber/webnvim.git
cd webnvim

./scripts/fetch-nvim-wasm.sh
wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg
(cd web && npm ci && npm run build)
cargo build --release -p webnvim-daemon

WEBNVIM_HOME="$HOME" WEBNVIM_STATIC_DIR=web/dist \
  ./target/release/webnvim-daemon --workspace /path/to/project
```

Then open `http://127.0.0.1:3000`. With `WEBNVIM_HOME="$HOME"`, Neovim uses your config, plugins and state on the host. Without it, `$HOME` is the workspace.

### Security

**webnvim has no login and no sandbox.** Except in the local daemon of the [macOS app](#macos-app), a client that can reach the daemon can read and write each file that the daemon user can, and can run any command. The daemon listens on `127.0.0.1` by default. To use it from another machine, put it behind your own authentication, such as Cloudflare Tunnel with Access, Tailscale, or a reverse proxy with auth.

### Daemon options

Each variable also has a CLI flag, see `webnvim-daemon --help`. The flag `--token-stdin` has no variable. With it, the daemon reads a token from the first line of stdin and answers 401 to each request without the cookie `webnvim_token=<token>`. The [macOS app](#macos-app) uses it.

| Variable | Default | Meaning |
| --- | --- | --- |
| `WEBNVIM_HOST` | `127.0.0.1` | Listen address |
| `WEBNVIM_PORT` | `3000` | Listen port |
| `WEBNVIM_WORKSPACE` | `.` | Directory that Neovim starts in |
| `WEBNVIM_HOME` | the workspace | `$HOME` of Neovim |
| `WEBNVIM_STATIC_DIR` | | Path to `web/dist` |
| `WEBNVIM_ORIGINS` | | Allowed origins, comma-separated. Required when you open the daemon through a domain name. The flag is `--origin`. |
| `WEBNVIM_MAX_FILE_BYTES` | `134217728` | Maximum size in bytes of one write. A larger file can be read |

## What works

webnvim runs Neovim 0.14.0-dev.

### Supported

- **Editing:** Modes, motions, registers, macros, splits, tabs, floating windows, folds, spell check, `:help` and `:Tutor`.
- **Host files:** `:edit`, `:write`, netrw, completion of paths, undo files and ShaDa. Paths are the same as on the host.
- **Config and plugins:** `init.lua`, colorschemes and Lua plugins that are already installed. `vim.pack` and `lazy.nvim` (for plugins on disk) work. The [plugin smoke suite](web/tests/plugins/README.md) checks `which-key.nvim`, `lualine.nvim`, `mini.nvim` (`mini.surround`, `mini.ai`), `conform.nvim` with a host formatter, and `oil.nvim`, `toggleterm.nvim` (a command in a pty job), `gitsigns.nvim` (hunks from the host `git`) and `snacks.nvim` (`scratch` and `notifier`), each at a pinned commit. `neo-tree.nvim` (without icons) opens a file from its tree. `nvim-lspconfig` with a host `clangd` and `nvim-cmp` with `cmp-nvim-lsp` also pass. `blink.cmp` is not tested because it ships native code ([#406](https://github.com/jarredbarber/webnvim/issues/406)).
- **Shell commands:** `:!`, `:%!`, `:r !`, `:w !`, `:make` and `:grep`. They run on the host.
- **Processes:** `system()`, `jobstart()`, `vim.system()`, `vim.uv.spawn()`, `io.popen()` and `os.execute()` run programs on the host, from Vimscript and Lua. `executable()` and `exepath()` search the `PATH` of the host. A terminal shows the stderr of `io.popen()` and `os.execute()` commands over the screen. In webnvim, that output goes to the browser console.
- **Remote plugins:** The Python and Node providers run on the host. Install [`pynvim`](https://pypi.org/project/pynvim/) so that `pynvim-python` is on the `PATH` of the daemon (for example `uv tool install pynvim`), or set `g:python3_host_prog`. For Node, run `npm install -g neovim`. Then run `:UpdateRemotePlugins`.
- **Terminal:** `:terminal`, `:terminal {cmd}`, and jobs with `term` or `pty`, such as those of `toggleterm.nvim`. They run on a pseudoterminal of the host, with resize, signals and exit status. `'shell'` starts as the `$SHELL` of the daemon.
- **Sockets:** `serverstart()`, `sockconnect()` and `vim.uv` TCP, UDP and pipes (Unix sockets) use the host. `v:servername` and `$NVIM` are real addresses, so `nvim --server "$NVIM" --remote {file}` and `--remote-expr` work from a terminal or a job, and other programs on the host can connect to Neovim. A socket is closed when the page closes or the connection is lost.
- **LSP:** The built-in client, with language servers that are installed on the host.
- **Tree-sitter:** The grammars that come with Neovim, and [grammars that you add](#tree-sitter-grammars).
- **Clipboard:** The `+` and `*` registers use the clipboard of your computer. Browser paste also works.
- **Text:** IME input, CJK, emoji, ligatures and Nerd Font icons.
- **Mouse:** Click, drag and scroll.
- **Phone mode (experimental):** A window up to 639 px wide, or a touch screen up to 499 px high, gets a top bar with Insert, Normal and Command buttons. File buffers start in insert mode, and `'mouse'` is `a`. Tap to move the cursor, swipe to scroll, and long-press to select. A menu then offers Copy, Cut and Paste. Normal mode stays on after you tap Normal, until you tap Insert.
- **Mobile editor (`/mobile/`):** Open `/mobile/` on a phone to browse host files, search with `rg`, manage files, and edit a single file in CodeMirror 6 without starting Neovim or downloading WASM. See [Mobile editor](#mobile-editor).
- **Opening URLs:** `gx` and `vim.ui.open()` open `http` and `https` URLs in a new browser tab, and in your default browser from the macOS app. In Safari, or when a URL opens without a recent key press or click, a notice shows the link instead. Paths and other schemes behave as over ssh.

### Not supported

- **Windows hosts:** `:terminal` and `pty` jobs need a Unix host.
- **Plugin managers:** `lazy.nvim` and `vim.pack` install plugins with the `git` of the host. Other managers are not tested.
- **Remote plugins:** The Ruby and Perl providers have tests ([`remote-providers-extra.spec.ts`](web/tests/remote-providers-extra.spec.ts)) that have not run on a host with the `neovim` gem or `Neovim::Ext` yet ([#423](https://github.com/jarredbarber/webnvim/issues/423)). Treat them as untested.
- **Process options:** No interactive input for `:!`, no `detached`, `uid` or `gid`, at most 3 stdio pipes, and process IDs are not those of the host, also not in a terminal. Each process stops when the page closes, the connection is lost or the daemon stops, and a reload cannot attach to it again. A process that detaches, for example with `setsid` or with `nohup` in a terminal, keeps running. With about 250 open files, pipes and sockets, a new process or socket fails.
- **Sockets:** A Unix socket listens as soon as you `bind` it, and a Unix socket cannot be in `/dev`, `/proc`, `/runtime` or `/webnvim`. UDP sockets work for IP addresses only. A host name resolves with IPv4 addresses first. Sockets need a Unix host for `serverstart()` with a path.
- **Large directories:** A directory listing stops at 50,000 entries.
- **Pickers:** `telescope.nvim` finds nothing. It first failed on a Lua 5.1 yield, and it still fails after the `pcall` fix, so the cause is open ([#431](https://github.com/jarredbarber/webnvim/issues/431)). `fzf-lua` cannot start fzf, because the host shell cannot read the script that it writes to `tempname()` ([#432](https://github.com/jarredbarber/webnvim/issues/432)). `telescope-fzf-native.nvim` needs a native `.so` ([#406](https://github.com/jarredbarber/webnvim/issues/406)).
- **Compiled modules:** No C modules, no native `.so` parsers and no `ffi`. Lua is 5.1, not LuaJIT, so plugins that need LuaJIT do not work.
- **GUI options:** `guifont` sets only the size (`:h14`), not the font family. `title` needs `:set title` and sets the title of the browser tab. The bell is a short flash, without sound.
- **Command line:** Add `?arg=` values to the page URL, for example `?arg=-R&arg=notes.txt`. A file name is relative to the workspace. The only options are `-R`, `-d`, `-o`, `-O` and `-p`, so that a link cannot run commands.
- **Touch:** Touch works only in phone mode. On a tablet or a desktop touch screen, touch input is ignored.

### Differences from a terminal

- **Sessions:** Each tab is its own Neovim. A reload or a closed tab ends it. The browser asks first if a buffer has unsaved changes or a terminal job runs.
- **Crash recovery:** Swap files are in `~/.local/state/nvim/swap` on the host, so Neovim offers recovery after a reload or a crash. Each swap write goes through the connection. Processes and the session do not survive a reload.
- **Changes on disk:** webnvim checks for them in the background when the tab gets focus (unless `vim.g.webnvim.focus_check` is `false`), after host commands exit, and on `:checktime`. `autoread` is on, so Neovim reloads a changed buffer that you did not edit. On command exit, plugin directories (`~/.local/share/nvim`, `~/.config/nvim/pack`) are checked only if the command's working directory or an argument names a plugin directory; a command run elsewhere that changes plugin files is not seen until the next focus or `:checktime`.
- **Browser shortcuts:** A browser tab can keep keys such as `Ctrl+W`, `Ctrl+T` and `Ctrl+N`. In Chromium, install webnvim as an app or use full screen to send them to Neovim.
- **Command key:** `Cmd` and `Super` keys arrive as `<D-...>`, except `Cmd+C`, `Cmd+V` and `Cmd+X`, which the browser keeps for the clipboard. A browser can keep other shortcuts, such as `Cmd+T` and `Cmd+W`.
- **Paste:** On Linux and Windows, `Ctrl+Shift+V` pastes and `Ctrl+V` stays visual block mode.
- **Browser directories:** `/dev`, `/proc`, `/runtime` and `/webnvim` belong to the browser, not to the host. With a daemon, `tempname()` files are in the host directory of the session, so host commands can read them. Without a daemon, they are in `/webnvim/tmp`. `'shelltemp'` is off and `'makeef'` is in the `/tmp` of the host.
- **Process environment:** A process gets the environment of the daemon, plus the variables that you set in `vim.env` or in the job options.
- **Large files:** A write of more than `WEBNVIM_MAX_FILE_BYTES` (128 MiB by default) fails with an error, and the file on the host stays as it was. Neovim holds the whole file in the memory of the tab, so a very large file can also fail to open for lack of memory.

## macOS app

`macos/` holds a small native window (`WKWebView`) for the editor. The app contains `webnvim-daemon` and the editor files, so it works as a standalone Neovim app for the files of your Mac. It can also connect to a server that you run. It needs macOS 13. To build it, you need the [build tools](#requirements) and the Xcode command line tools.

```bash
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl   # the daemons for SSH hosts
./scripts/fetch-nvim-wasm.sh
wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg
(cd web && npm ci && npm run build)
./macos/bundle.sh
open macos/build/WebNvim.app
```

To use a released build instead, download `WebNvim.zip` from a `macos-build-*` [release](https://github.com/jarredbarber/webnvim/releases) and unzip it. The app is signed ad hoc and is not notarized, so macOS blocks a downloaded copy. Remove the quarantine mark, then open the app:

```bash
xattr -dr com.apple.quarantine WebNvim.app
open WebNvim.app
```

You can also try to open the app once, then select **Open Anyway** in **System Settings > Privacy & Security**.

The app starts its own daemon on `127.0.0.1:47814` and stops it when you quit. Neovim starts in your home directory and uses your config. The daemon gets the environment of your login shell, so commands find the programs in your `PATH`.

To connect to a server, open **WebNvim > Settings…** (Cmd+,) and enter its URL, such as `https://webnvim.example.com` or `http://192.168.1.10:3000`. **Use This Mac** goes back to the local daemon. A load failure opens the settings with the error. If a proxy protects the server, log in on its page inside the app. The daemon needs `--origin` as it does for a browser.

Plain `http` to another machine is unencrypted: files, keystrokes and command execution can be read or changed on the network. The app asks "Are you sure?" when you save such a URL. WebKit does not run the editor on such an origin, so the app listens on `127.0.0.1:47813`, forwards the TCP connections to your server and loads the page from there. `https`, and `http` to `localhost`, `127.0.0.1` or `::1`, load directly.

To edit on a Linux x86_64 or aarch64 host through SSH, enter `ssh://[user@]host`. Nothing needs to be installed there, not even Neovim. The app copies `webnvim-daemon` and the editor files to `~/.cache/webnvim/<version>` on the host if that version is missing, and runs the daemon there until the connection ends. The daemon listens on the loopback of the host and accepts only requests with a random token, so other users of the host cannot use it. It gets the environment of your login shell.

To reach a daemon that you run on the host, enter `ssh://[user@]host:daemonPort`, with the port of the daemon on the loopback of that host. Such a daemon needs no `--origin` and no open network port.

In both cases the app runs `/usr/bin/ssh`, so the SSH port, keys, agent, jump hosts and other options come from `~/.ssh/config`. It forwards `127.0.0.1:47815` to the daemon and loads the page from there.

```bash
ssh user@host true   # accept the host key once, then enter ssh://user@host in the app
```

ssh cannot ask questions, so the host key must be known and the login must work without a typed password. An error from ssh shows in the settings window. If the connection drops, select **Connect** there with the same URL. This restarts only the tunnel, or the tunnel and its daemon, and Neovim keeps its unsaved buffers.

`macos/build/WebNvim.app/Contents/MacOS/WebNvim --self-check` loads the server, prints whether the page is cross-origin isolated, whether Neovim and `/ws` are connected, the status of a file request and whether page scripts cannot read the token cookie, and exits.

Limits:

- Some identity providers, such as Google, refuse login in an embedded web view. Passkey login is likely to fail. These two limits are not verified.
- When the proxy session expires, file and process requests fail until you reload and log in again. A reload restarts Neovim.
- The local daemon accepts only requests with a random token, which the app makes for each launch of the daemon. A browser or `curl` gets 401. If the daemon stops while the page is open and another program then takes port 47814, the page can send the old token to that program and get false data from it.
- Only one app at a time can run the local daemon.
- An app started from Finder has a short `PATH`. Give a full path for a program in `ProxyCommand` or `Match exec` in `~/.ssh/config`.
- While the SSH tunnel is open, other processes on your Mac can connect to port 47815. Only one app can use the tunnel at a time.
- The host needs `sh`, `tar`, `gzip`, `head` and `env`. A login shell of the `csh` family is not supported.
- Old versions stay in `~/.cache/webnvim` on the host. You can delete them.
- If the network drops, the daemon on the host can run until `sshd` sees that the connection is gone.
- A forward that `~/.ssh/config` sets for the same host, such as `LocalForward`, also starts. If it fails, the tunnel fails.
- There is one window and one server. The app is signed ad hoc and is not notarized.
- Over remote `http`, the server sees `Host: 127.0.0.1:47813`. A reverse proxy that routes by host name does not work.
- While the app forwards, other processes on your Mac can connect to port 47813. Only one app can forward at a time.
- Cookies ignore the port. Servers that you reach over remote `http` share the cookies of `127.0.0.1` with each other and with other local servers.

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
  focus_check = true,       -- check host files for changes when the tab gets focus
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

The limits are 20 MiB for each file and 4096 × 4096 pixels. Images use virtual lines, so they do not wrap: a narrower split cuts an image off. An image keeps its size in cells when the window or the font size changes. Remote URLs and animations are not supported.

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
- **`nvim-treesitter`:** Its queries and `highlight = { enable = true }` work with a `.wasm` grammar in `parser/`. `:TSInstall` runs on the host and builds a native `parser/<lang>.so` with the host compiler, but Neovim cannot load it (`need to see wasm magic number`). Native parsers are tracked in [#406](https://github.com/jarredbarber/webnvim/issues/406). Both results are checked by [`treesitter.spec.ts`](web/tests/plugins/treesitter.spec.ts), at a pinned commit of the frozen `master` branch.

## Preview

`:WebnvimPreview` opens or closes the pane for a `markdown` buffer. `Escape` in the pane, or a click on the editor, gives the keys back to Neovim. The header of the pane shows the path of the file and a close button.

- **File:** `:WebnvimPreview {file}` shows a Markdown file from any buffer. The pane stays on that file until you close it or enter another `markdown` buffer. No buffer is created for the file. Changes on disk do not update the pane unless the file is loaded in a buffer.
- **Links:** A click on a link to a local `.md` or `.markdown` file shows that file. A relative link starts at the directory of the shown file, and an absolute link is a path on the host. `#` links scroll. Other links do nothing.

The preview is a sandboxed frame. It cannot reach the daemon, the editor page or the network.

- **Network:** Remote images, stylesheets, scripts and links do not load. There is no opt-in.
- **Scripts:** Scripts in Markdown do not run.
- **Local assets:** Only `<img src>` and `<link rel="stylesheet">` load local files. The reference must be relative and point into the directory of the shown file or below it. Hidden names, `..` and symlinks are refused. Allowed types are png, jpg, jpeg, gif, webp, avif, bmp, ico, svg and css. The limits are 10 MiB for each file and 25 MiB for each render. `url()` and `@import` in CSS are not followed.

## Mobile editor

Open `/mobile/` to browse host files or `/mobile/?file=<absolute path>` to open one host file directly in CodeMirror 6 with no Neovim worker or WASM download. The daemon serves `/mobile`, `/mobile/`, and `/mobile/index.html` with `Cache-Control: no-cache`, the same COOP/COEP headers, host/origin checks, and `webnvim_token` cookie check as the main editor.

- **File browser (`/mobile/`):** Opens at the last visited folder (falling back to the daemon workspace root, then home directory, then `/`) with recent files at the top. Breadcrumbs navigate to ancestor folders, folders sort before files (by name or modified time), and a toggle controls hidden files. The browser Back button and gesture move between the editor and visited folders and restore the folder scroll position. Long-press an entry (or tap its `⋯` button) for Rename, Move, Duplicate (files only), and Delete. Create, rename, move, and duplicate never replace an existing entry. Delete asks for confirmation naming the entry and removes only files, symlinks, or empty folders. Renaming or moving a file keeps its unsaved local draft.
- **File browser search:** Typing in the search box runs `rg --files --null` on the host over `/ws` (adding `--hidden` when hidden files are shown) so ignore files are respected. Starting a new search stops the previous `rg` process, and displayed results are capped at 200 matches. If `rg` is not on the host `PATH`, a notice is shown and search filters only the current folder.
- **File browser limits:** Daemon `readdir` caps listings at 50,000 entries and skips unreadable or non-UTF-8 entry names. Recursive search requires `rg` on the host. Delete is non-recursive (non-empty folders fail with an error). Folders and broken symlinks cannot be duplicated. Moving across filesystems fails with `EXDEV`, and duplicating a file larger than `WEBNVIM_MAX_FILE_BYTES` fails with `EFBIG`. Unreadable folders show an error and broken symlinks are marked while the rest of the list remains usable.
- **Editing:** Markdown and common code languages get syntax highlighting, and Markdown continues lists on Enter. Autocorrect, autocapitalize, and spellcheck are on for Markdown and plain text and off for code. Undo and Redo sit in a key row above the on-screen keyboard and inside the safe area.
- **Saving and drafts:** Changes autosave after a short pause and when you hide or leave the page. Unsaved text and the original `mtime_ms` stay in `localStorage` until the host confirms the save, so edits typed offline survive a reload and sync once the connection returns.
- **Conflict check (`expect_mtime_ms`):** `PUT /api/fs/write` accepts an optional `expect_mtime_ms` query parameter (not allowed with `append=1`, which returns HTTP 400 `EINVAL`). The daemon checks it under the per-path write lock before creating a backup or writing, and returns HTTP 409 `ESTALE` without changing the host if the file is missing or its modification time differs. On `ESTALE`, `/mobile/` compares the host file with the text it tried to save so a lost reply reconciles silently. A real conflict pauses autosave and offers to reload the host version or save your version as a non-replacing copy beside the file.
- **Markdown preview:** For Markdown files (including read-only ones), a **Preview** button in the key row opens a full-screen rendered preview showing current editor text (including unsaved edits), KaTeX math, heading `#slug` links, and local images/CSS under the same sandbox, CSP, and local-asset limits as `:WebnvimPreview`. Preview colors follow the mobile Theme setting (default `system`, tracking `prefers-color-scheme`). Relative and absolute links to local `.md` or `.markdown` files open inside the preview with a history stack: **Back** returns to the previous document (or back to the editor near the visible block), and **Edit** opens the currently previewed file in the editor without dropping unsaved edits or drafts.
- **Settings:** Open **Settings** from Files. Every change applies immediately without a Save button and is stored only in `localStorage` on the phone (nothing is stored on the host). Missing or damaged stored values fall back to defaults:
  - **Theme:** `system` (default), `light`, or `dark`. Applies across Files, Editor, Preview, and Settings using Catppuccin Mocha (dark) and Latte (light).
  - **Editor font size:** `16` px by default (avoids iOS zoom on focus), clamped between `12` and `32` px.
  - **Line wrap:** On by default. Wraps long lines in CodeMirror.
  - **Autocorrect (prose):** On by default for Markdown and plain text. Controls `autocorrect`, `autocapitalize`, and `spellcheck`. Code files always keep all three off.
  - **Hidden files:** Off by default. Shares the same state as the **Hidden** toggle in Files.
  - **Start folder:** `Last folder` (default) or `Fixed folder` with an absolute path. If a configured fixed start folder no longer exists or is not a directory, `/mobile/` falls back to the workspace root (then home directory, then `/`) and shows a notice in Files.
- **Limits:** Binary files, invalid UTF-8, and files over 1 MiB show a message instead of opening the editor. Read-only files open in read-only mode. CRLF line endings, a UTF-8 BOM, and the presence or absence of a final newline are preserved across open and save.
