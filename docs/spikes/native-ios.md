# Native iOS Spike Report (`spike/native-ios`)

**Epic:** #163 | **Spike Report Issue:** #166 | **Human Verification Issue:** #167  
**Target Branch:** `spike/native-ios` (evaluated at commit `9de8179`)

## 1. Executive Summary and Go/No-Go Verdict

**Verdict: GO for `WebNvimKit` + `WebNvimApp` over remote `webnvim-daemon`; NO-GO for embedding `libnvim` on iOS in v1.**

The prototype in `ios/WebNvimKit` and `ios/WebNvimApp` proves that a zero-dependency Swift 6 client can speak the full `webnvim-daemon` REST and binary Msgpack-RPC WebSocket protocol without modifying any Rust crate. On macOS ARM64, `WebNvimKit` and `WebNvimAppCore` build cleanly and pass all 30 Swift tests, including a live end-to-end integration test against `webnvim-daemon` and headless Neovim (`NVIM v0.11.5`).

Embedding `libnvim` inside an iOS app in v1 is rejected. Apple W^X memory enforcement blocks LuaJIT dynamic code generation, static C dependencies plus pre-linked Tree-sitter parsers bloat the app binary and cannot load downloaded `.so` parsers at runtime, and the iOS app sandbox denies access to host shells, git, and language servers. Connecting over WebSocket to `webnvim-daemon` preserves full Neovim, plugins, LSPs, and toolchains while keeping the iOS client small and App Store compatible.

## 2. Prototype Architecture Implemented

The native iOS prototype mirrors the single-source protocol contract in `crates/webnvim-protocol/src/lib.rs` and the Axum router in `crates/webnvim-daemon/src/lib.rs`.

### 2.1 `ios/WebNvimKit` (SwiftPM Package)

`ios/WebNvimKit/Package.swift` targets macOS 14+ and iOS 17+ using Swift 6.0 tools with zero external SwiftPM dependencies. It exposes two library products:

1. **`WebNvimKit`** (`ios/WebNvimKit/Sources/WebNvimKit/`):
   - `WebNvimProtocol.swift`: Wire constants, REST/WebSocket route builders, and `Codable` DTOs matching `crates/webnvim-protocol/src/lib.rs` (`ServerSettings`, `SessionInfo`, `SessionMode`, `CreateSessionRequest`, `UpdateSessionRequest`, `FileListResponse`, `FileSearchResponse`, `SessionBuffersResponse`, `OpenInSessionRequest`, `SplitZoomNotificationPayload`, `ImageNotificationPayload`).
   - `Msgpack.swift` and `MsgpackRPC.swift`: Pure-Swift Msgpack encoder/decoder (nil, bool, signed/unsigned ints, floats, strings, binary, arrays, maps, and Neovim `ext` handles for Buffer `0`, Window `1`, Tabpage `2`), streaming frame accumulator (`MsgpackStreamBuffer`), and `[0, msgid, method, params]` / `[1, msgid, error, result]` / `[2, method, params]` RPC framing.
   - `AuthConfig.swift`: `CloudflareAccessAuth` injecting `CF_Authorization` cookie and `CF-Access-Client-Id` / `CF-Access-Client-Secret` headers.
   - `WebNvimRESTClient.swift`: Async `URLSession` client covering `/api/health`, `/api/settings`, `/api/sessions`, `/api/sessions/{id}`, `/api/sessions/{id}/buffers`, `/api/sessions/{id}/open`, `/api/files`, `/api/files/search`, and `/api/images`, with JSON `{"error": "..."}` envelope extraction.
   - `WebNvimRPCClient.swift`: Actor-isolated `URLSessionWebSocketTask` client connecting to `/ws` or `/ws/session/{id}`, sending 25-second WebSocket `Ping` heartbeats matching `DEFAULT_WS_HEARTBEAT_SECS`, correlating request `msgid` responses, reconnecting with exponential backoff, and providing typed helpers (`attachUI` with `ext_linegrid`, `ext_multigrid`, and `rgb`; `detachUI`; `tryResize`; `input`; `command`; `eval`; `execLua`; `getMode`; and buffer sync calls).
   - `EditorState.swift`: Neovim `redraw` state machine (`grid_resize`, `grid_clear`, `grid_line`, `grid_scroll`, `grid_cursor_goto`, `grid_destroy`, `win_pos`, `win_float_pos`, `win_external_pos`, `win_hide`, `win_close`, `win_viewport`, `msg_set_pos`, `default_colors_set`, `hl_attr_define`, `mode_info_set`, `mode_change`, `flush`) alongside `BufferSyncState` (`nvim_buf_lines_event`, `nvim_buf_changedtick_event`, `nvim_buf_detach_event`).

2. **`WebNvimAppCore`** (`ios/WebNvimKit/Sources/WebNvimAppCore/`):
   - `ConnectionProfile.swift`: Server URL validation (`http`/`https`), `CloudflareAccessAuth` construction, and `UserDefaults` persistence.
   - `KeyEncoder.swift`: Neovim `nvim_input` notation encoder matching `web/src/input/keyEncode.ts`, covering special keys, modifier chords (`<C-*>`, `<M-*>`, `<S-*>`, `<D-*>`), `<lt>` / `<Space>` / `<CR>` escaping, IME composition suppression (`isComposing`), and `HardwareKeyCommand.standardHardwareCommands` (`Esc`, `Tab`, arrows, `Ctrl+[a-z]`, and `Cmd` shortcuts).
   - `AccessoryBarModel.swift`: Mode-aware touch key bar matching `web/src/ui/AccessoryBar.ts` (insert/replace/cmdline/terminal vs normal/visual key sets) plus one-shot sticky `Ctrl` and `Alt` state.
   - `AppEditorViewModel.swift`: `@MainActor @Observable` view-model managing connection lifecycle, session CRUD, `EditorState` grid snapshots (`RenderedGridSnapshot`), mode badge state, resize requests, and injectable `WebNvimRESTClientProtocol` / `WebNvimRPCTransport` seams for unit testing.

### 2.2 `ios/WebNvimApp` and `ios/project.yml`

`ios/WebNvimApp/` holds five SwiftUI/UIKit files wrapped in `#if canImport(UIKit)` so shared targets compile and test on macOS Command Line Tools without an iOS SDK:
- `WebNvimApp.swift`: `@main` entry point instantiating `AppEditorViewModel` from `ConnectionProfile.load()`.
- `ContentView.swift`: `NavigationStack` shell with session switcher button, mode badge, connection status pill, reconnect/disconnect control, error banner, and `GeometryReader`-driven grid resize estimation.
- `NeovimTextView.swift`: `UIViewRepresentable` wrapping `NeovimInputTextView` (a `UITextView` subclass forwarding software keyboard text, marked IME commits via `insertText` / `unmarkText`, `deleteBackward`, and `UIKeyCommand` hardware keys) and `AccessoryToolbarView` (`UIInputView` `inputAccessoryView`).
- `SessionSwitcherView.swift`: Session list, create-and-switch form, and swipe actions for pin, rename, and delete.
- `ConnectionSettingsView.swift`: Server base URL form, `CF_Authorization` input with `ASWebAuthenticationSession` launcher, and Service Token inputs.

`ios/project.yml` defines the XcodeGen iOS 17.0 `WebNvimApp` target (`com.jarredbarber.webnvim.app`, Swift 6.0, automatic signing, `NSLocalNetworkUsageDescription`, and `webnvim://` URL scheme) linking local `WebNvimKit` and `WebNvimAppCore`.

## 3. Measured Verification Results and Environment Constraints

### 3.1 Host Environment

All commands below ran in the isolated worktree `/tmp/webnvim-worktrees/native-ios/166-spike-report` on commit `9de8179`:

- **OS & Kernel:** macOS 15.7.4 (Build `24G517`), Darwin 24.6.0 `arm64`
- **Developer Tools:** `/Library/Developer/CommandLineTools` (macOS Command Line Tools only)
- **Swift:** Apple Swift 6.1.2 (`swiftlang-6.1.2.1.2 clang-1700.0.13.5`, target `arm64-apple-macosx15.0`)
- **Rust & Neovim:** `rustc 1.96.0`, `NVIM v0.11.5` (`LuaJIT 2.1.1765228720`)
- **Missing iOS Tooling:** `xcodebuild -version` fails because `Xcode.app` and the iOS SDK are not installed; `xcodegen` is not installed (`xcodegen not found`).

### 3.2 Measured Commands and Outcomes

| Command | Scope | Measured Outcome | Timing |
| :--- | :--- | :--- | :--- |
| `cargo build -p webnvim-daemon` | Rust daemon binary for integration tests | Exit 0 (`dev` profile) | 11.00s |
| `cargo test -p webnvim-protocol` | Single-source protocol crate tests | Exit 0: 15 passed, 0 failed, 0 ignored | 2.89s compile; 0.00s run |
| `cd ios/WebNvimKit && swift build` | `WebNvimKit` + `WebNvimAppCore` (0 external deps) | Exit 0 | 33.99s |
| `cd ios/WebNvimKit && swift test` | 7 Swift Testing suites (unit + live daemon) | Exit 0: 30 passed, 0 failed | 3.36s build; 0.342s run |
| `swiftc -parse ios/WebNvimApp/*.swift` | Syntax check across all 5 app files | Exit 0 (`swiftc -parse OK`) | < 1s |
| `swiftc -typecheck -parse-as-library ios/WebNvimApp/*.swift` | Guarded non-UIKit typecheck on macOS CLT | Exit 0 (`swiftc -typecheck OK`) | < 1s |

Measured Swift test breakdown across the 7 suites in `swift test` (30 tests total):
- `Msgpack and RPC framing` (`MsgpackTests.swift`): 6 passed
- `Protocol constants, Codable DTOs, and REST/Auth helpers` (`ProtocolAndRESTTests.swift`): 4 passed
- `EditorState and BufferSyncState` (`EditorStateTests.swift`): 2 passed
- `Live webnvim-daemon integration` (`DaemonIntegrationTests.swift`): 1 passed in 0.341s
- `AccessoryBarModel` (`AccessoryBarModelTests.swift`): 4 passed
- `KeyEncoder and HardwareKeyCommand` (`KeyEncoderTests.swift`): 7 passed
- `ConnectionProfile and AppEditorViewModel` (`AppEditorViewModelTests.swift`): 6 passed

The `Live webnvim-daemon integration` suite spawns `target/debug/webnvim-daemon` with `--host 127.0.0.1 --port 0 --clean-nvim` against real headless Neovim, exercises `/api/health`, `/api/settings`, `/api/files`, `/api/files/search`, session CRUD, `/api/sessions/{id}/open`, and `/api/sessions/{id}/buffers`, connects over `/ws/session/{id}`, runs `nvim_ui_attach`, `nvim_input`, `nvim_eval`, `nvim_command`, `nvim_get_mode`, `nvim_ui_try_resize`, and `nvim_buf_set_lines`, verifies `redraw` and `nvim_buf_lines_event` state convergence, and confirms that `Origin: null` WebSocket upgrades are rejected.

Because the autonomous macOS CLT host cannot invoke `xcodebuild` or `xcodegen`, compiling against UIKit/SwiftUI iOS SDK headers and deploying to an iPhone are tracked separately in #167 (`needs-human`).

## 4. Local Embedded `libnvim` (ARM64 Non-JIT) Feasibility Assessment

Running Neovim directly inside the iOS app via a statically linked `libnvim.a` was evaluated against Apple platform rules and Neovim's runtime model:

1. **W^X Memory Rules and JIT Prohibition:** iOS enforces strict Write-Xor-Execute (`W^X`) page protections on third-party apps. Mapping writable and executable anonymous memory (`MAP_JIT`) or unsigned code pages (`CS_EXECSEG_ALLOW_UNSIGNED`) requires restricted entitlements unavailable to standard App Store or Personal Team apps.
2. **LuaJIT `LUAJIT_ENABLE_JIT=0` vs PUC Lua 5.1:** To run LuaJIT under iOS W^X rules, LuaJIT must be compiled in interpreter-only mode (`LUAJIT_ENABLE_JIT=0`, disabling `jit.on()`), or Neovim must be built against PUC Lua 5.1 (`PREFER_LUA=ON`). Interpreter-only LuaJIT retains LuaJIT's `bit` and FFI-compatible C APIs without emitting machine code at runtime, though `ffi` callbacks that allocate executable trampolines still fail under W^X. PUC Lua 5.1 avoids LuaJIT assembly entirely, but breaks plugins that require LuaJIT extensions.
3. **Transitive Static Library Graph and Runtime Assets:** Cross-compiling `libnvim.a` for `arm64-apple-ios` requires statically building and linking its C dependencies (`libuv`, `luv`, `unibilium`, `msgpack-c`, `tree-sitter`, `iconv`, and `utf8proc` / gettext) plus bundling Neovim's `runtime/` Vimscript and Lua tree inside the `.app` resource bundle.
4. **Tree-sitter Parsers and App Store Signing:** `nvim-treesitter` normally compiles and loads parser shared libraries (`.so` / `.dylib`) into a writable data directory at runtime. iOS blocks `dlopen()` of unsigned dynamic libraries outside the signed app bundle, forcing any embedded build to statically link a fixed set of Tree-sitter parsers at compile time and increasing binary size.
5. **App Sandbox Isolation:** An embedded Neovim instance runs inside the iOS app container with no host shell (`bash` / `zsh`), no `git`, `rg`, or compiler toolchains, and no external LSP servers (`rust-analyzer`, `clangd`, `pyright`).

**Comparison vs Remote `webnvim-daemon`:**

| Dimension | Embedded `libnvim` on iOS | Remote `webnvim-daemon` (`WebNvimKit`) |
| :--- | :--- | :--- |
| Offline editing | Local container files only | Requires network/tunnel |
| W^X / App Store compliance | Needs `LUAJIT_ENABLE_JIT=0` or PUC Lua 5.1; no JIT | Standard Swift app; zero JIT |
| Toolchains, git, LSPs | Unavailable in iOS sandbox | Full Linux/macOS host environment |
| Tree-sitter parsers | Must be statically pre-linked in bundle | Dynamic host parsers work unmodified |
| Session persistence | Killed when iOS suspends app | Survives app suspension; `nvim_ui_detach` on WS close |

For these reasons, embedding `libnvim` is **NO-GO** for v1, while `WebNvimKit` + remote `webnvim-daemon` is **GO**.

## 5. Cloudflare Access Authentication Flow

`CloudflareAccessAuth` (`ios/WebNvimKit/Sources/WebNvimKit/AuthConfig.swift`) supports both interactive user tokens and headless Service Tokens across REST and WebSocket transports:

1. **Interactive Cookie Auth (`CF_Authorization`):** `CloudflareAccessAuth.cfAuthorizationCookie` injects `Cookie: CF_Authorization=<token>` (preserving any existing `Cookie` header values). In `ConnectionSettingsView.swift`, users can paste the JWT cookie directly or trigger `ASWebAuthenticationSession` (configured with `callbackURLScheme: "webnvim"` from `ios/project.yml` and `prefersEphemeralWebBrowserSession = false`) to capture `cf_authorization` / `CF_Authorization` query items from a `webnvim://` redirect. Because `ASWebAuthenticationSession` isolates cookies from `URLSession.shared.httpCookieStorage`, a future production flow that does not redirect back via `webnvim://` should use an embedded `WKWebView` inspecting `WKHTTPCookieStore` for `CF_Authorization`.
2. **Headless Service Token Auth:** `serviceTokenClientId` and `serviceTokenClientSecret` set `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers, enabling zero-UI authentication against Cloudflare Access service-token policies.
3. **Propagation Across REST and WebSocket Upgrades:** `WebNvimRESTClient.buildRequest` calls `auth.apply(to: &request)` for every HTTP call, and `WebNvimRPCClient.buildWebSocketRequest` applies the exact same headers and cookie onto the `URLRequest` passed to `URLSession.webSocketTask(with:)`. Both paths are verified by `ProtocolAndRESTTests.cloudflareAccessHeaderAndCookieInjection`.
4. **`Origin: null` Guard Behavior:** `crates/webnvim-daemon/src/lib.rs` enforces `is_null_origin(&headers)` on `/ws` and `/ws/session/{id}`, returning HTTP 403 (`opaque origin is not allowed`) when a client sends `Origin: null`. Native `URLSessionWebSocketTask` requests omit `Origin: null` and upgrade cleanly, while `DaemonIntegrationTests` confirms the daemon rejects explicit `Origin: null` upgrade attempts.

## 6. Free Apple ID Personal Team Distribution Workflow

Building and sideloading `WebNvimApp` with a free Apple ID Personal Team works for personal spike testing under strict Apple constraints:

- **7-Day Provisioning Expiry:** Apps signed by a Personal Team expire 7 days after installation and must be rebuilt or re-signed via Xcode before they launch again.
- **3-App Active Sideload Cap:** iOS 17+ limits a free Apple ID to 3 active sideloaded apps installed on a device simultaneously.
- **Developer Mode Requirement:** iOS 16 and later require enabling `Settings -> Privacy & Security -> Developer Mode` (followed by a reboot) before running Xcode-installed Personal Team builds.
- **Missing Entitlements:** Free Personal Teams cannot enable Push Notifications, iCloud, App Groups, or Associated Domains (Universal Links). `WebNvimApp` avoids these entitlements by using `NSLocalNetworkUsageDescription`, `UserDefaults` storage, and the custom `webnvim://` URL scheme in `ios/project.yml`.
- **Upgrade Path:** Moving beyond personal 7-day sideloading requires either a paid Apple Developer Program membership ($99/year, unlocking 1-year profiles, TestFlight distribution, and Keychain sharing / Associated Domains) or automated 7-day re-signing tools such as AltStore or SideStore for self-hosted personal devices.

## 7. Next Steps

1. **Physical iPhone Xcode Verification (#167):** On a Mac with full Xcode 16+, XcodeGen (`brew install xcodegen`), and a physical iPhone running iOS 17+ in Developer Mode, run `cd ios && xcodegen generate`, assign a Personal Team in Xcode Signing & Capabilities, and verify session switching, `UITextView` touch editing, accessory bar keys, hardware `UIKeyCommand` chords, and Cloudflare Access connectivity against a live `webnvim-daemon`.
2. **Attributed / CoreText or Metal Grid Renderer:** Replace the plain-text `RenderedGridSnapshot` projection in `NeovimTextView` with a styled renderer consuming `EditorState.hlAttrs`, `defaultColors`, and `placements` (`win_pos`, `win_float_pos`, `ext_multigrid`) while keeping `NeovimInputTextView` as the invisible text/IME/hardware-key input sink.
3. **Keychain and `WKWebView` Cookie Capture:** Move `cfAuthorizationCookie` and `serviceTokenClientSecret` out of `UserDefaults` (`ConnectionProfile`) into iOS Keychain, and add `WKHTTPCookieStore` extraction so standard Cloudflare Access IdP logins do not require manual JWT pasting or custom-scheme redirects.
4. **File Browser and Buffer Switcher Views:** Expose `WebNvimRESTClient.listFiles`, `searchFiles`, `listSessionBuffers`, and `openInSession` in SwiftUI sheets alongside `SessionSwitcherView`.
