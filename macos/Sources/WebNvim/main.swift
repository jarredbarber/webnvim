import AppKit
import Network
import WebKit

/// `scheme://host[:port]` in the form of `location.origin`.
func originString(_ scheme: String, _ host: String, _ port: Int) -> String {
    let scheme = scheme.lowercased()
    let host = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host.lowercased()
    let isDefault = port == 0 || port == (scheme == "https" ? 443 : 80)
    return "\(scheme)://\(host)" + (isDefault ? "" : ":\(port)")
}

/// The URL if it can be loaded, else the reason why not.
func parseServerURL(_ text: String) -> (url: URL?, reason: String) {
    guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
          let scheme = url.scheme?.lowercased(), url.host != nil
    else { return (nil, "Enter a full URL, such as https://webnvim.example.com or ssh://user@host.") }
    guard ["http", "https", "ssh"].contains(scheme)
    else { return (nil, "The URL must start with https://, http:// or ssh://.") }
    guard (1...65535).contains(url.port ?? 1) else { return (nil, "The port must be from 1 to 65535.") }
    // Nothing else reaches ssh. A password would also be saved as plain text.
    if scheme == "ssh" {
        guard let host = url.host, !host.isEmpty, !host.hasPrefix("-"), url.user?.hasPrefix("-") != true,
              url.password == nil, ["", "/"].contains(url.path), url.query == nil, url.fragment == nil
        else { return (nil, "Use the form ssh://[user@]host[:daemonPort].") }
    }
    return (url, "")
}

/// Unencrypted traffic that leaves this machine. It goes through the `Forwarder`.
func isRemoteHTTP(_ url: URL) -> Bool {
    url.scheme?.lowercased() == "http" && !["localhost", "127.0.0.1", "::1"].contains(url.host?.lowercased())
}

func isSSH(_ url: URL) -> Bool { url.scheme?.lowercased() == "ssh" }

/// These context menu items leave the editor without the close prompt.
final class EditorWebView: WKWebView {
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        let blocked = ["Reload", "GoBack", "GoForward"].map { "WKMenuItemIdentifier" + $0 }
        menu.items.filter { blocked.contains($0.identifier?.rawValue ?? "") }.forEach(menu.removeItem)
        super.willOpenMenu(menu, with: event)
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate,
    WKUIDelegate, WKScriptMessageHandlerWithReply
{
    private let selfCheck = CommandLine.arguments.contains("--self-check")
    private var window: NSWindow!
    private var webView: WKWebView!
    private var confirming = false
    private var serverURL = UserDefaults.standard.string(forKey: "serverURL").flatMap { parseServerURL($0).url }
    /// The server URL of the committed page. Nil means there is no session to lose.
    private var pageURL: URL?
    private var loadingURL: URL?
    /// Serves the editor when no server URL is set. A self-check can run beside the app.
    private lazy var daemon = LocalDaemon(port: selfCheck ? 0 : LocalDaemon.defaultPort)
    /// The origin the web view loads. It is a loopback origin when the `Forwarder` is in use.
    private var loadOrigin: String?
    /// The origin whose `WKUserScript` is registered on `webView`. Cleared whenever `makeWebView()` replaces it.
    private var userScriptOrigin: String?
    private var forwarder: Forwarder?
    private var tunnel: SSHTunnel?
    private var settings: NSWindow!
    private let urlField = NSTextField(frame: NSRect(x: 20, y: 98, width: 400, height: 24))
    private let errorLabel = NSTextField(wrappingLabelWithString: "")

    func applicationDidFinishLaunching(_: Notification) {
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1100, height: 750),
            styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "WebNvim"
        window.backgroundColor = NSColor(srgbRed: 0x1e / 255.0, green: 0x1e / 255.0, blue: 0x2e / 255.0, alpha: 1)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        buildSettings()
        if !selfCheck {
            window.setFrameAutosaveName("main")
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }

        daemon.onExit = { [unowned self] error in
            if !confirming { openSettings(error) }
        }
        load()
        if selfCheck { runSelfCheck() }
    }

    // MARK: Server

    /// A new web view for each load ends the old page at once, before the `Forwarder` changes its target.
    private func makeWebView() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = selfCheck ? .nonPersistent() : .default()
        // `gx` calls `window.open` from a worker message, not from a DOM event handler.
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "clipboard")
        webView = EditorWebView(frame: window.contentLayoutRect, configuration: configuration)
        userScriptOrigin = nil
        // Avoid an opaque white flash before the page paints.
        webView.setValue(false, forKey: "drawsBackground")
        webView.underPageBackgroundColor = window.backgroundColor
        webView.navigationDelegate = self
        webView.uiDelegate = self
        window.contentView = webView
        window.makeFirstResponder(webView)
    }

    private func load(reuseWebView: Bool = false) {
        pageURL = nil
        if !reuseWebView || webView == nil { makeWebView() }
        forwarder?.forward(to: nil)
        if serverURL.map(isSSH) != true {
            tunnel?.stop()
            tunnel = nil
        }
        if let url = serverURL {
            daemon.stop()
            return show(url)
        }
        daemon.start { url, error in
            if let url { self.show(url, token: self.daemon.token) } else { self.openSettings(error) }
        }
    }

    /// `token` is the one of the local daemon. An SSH URL takes it from the tunnel. Else it is nil.
    private func show(_ url: URL, token: String? = nil) {
        guard let host = url.host else { return }
        loadingURL = url
        var target = url
        var token = token
        if isSSH(url) {
            // Loads again when the tunnel is ready.
            guard let tunnel, tunnel.url == url, tunnel.isReady, tunnel.isRunning
            else { return startTunnel(url) { self.load() } }
            target = SSHTunnel.page
            token = tunnel.token
        }
        if isRemoteHTTP(url) {
            do {
                let forwarder = try forwarder ?? Forwarder()
                self.forwarder = forwarder
                let port = NWEndpoint.Port(rawValue: UInt16(clamping: url.port ?? 80))!
                forwarder.forward(to: .hostPort(host: NWEndpoint.Host(host), port: port))
            } catch {
                return openSettings("Cannot listen on 127.0.0.1:\(Forwarder.port): \(error.localizedDescription)")
            }
            var components = URLComponents(url: url, resolvingAgainstBaseURL: true)!
            components.host = "127.0.0.1"
            components.port = Int(Forwarder.port)
            target = components.url!
        }
        let origin = originString(target.scheme!, target.host!, target.port ?? 0)
        loadOrigin = origin
        // Reuse the warm WebContent process on same-origin reloads without duplicating the user script.
        // If the origin changed while reusing a web view, replace it for full isolation.
        if userScriptOrigin != origin {
            if userScriptOrigin != nil { makeWebView() }
            // A dropped file or link must not replace the editor. WebKit also refuses clipboard calls without
            // a user gesture, and yank and paste come from the worker.
            let quoted = String(decoding: try! JSONEncoder().encode(origin), as: UTF8.self)
            let script = """
                if (location.origin === \(quoted)) {
                  for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault());
                  if (navigator.clipboard) {
                    const post = (message) => window.webkit.messageHandlers.clipboard.postMessage(message);
                    navigator.clipboard.writeText = (text) => post({ text: String(text) });
                    navigator.clipboard.readText = () => post({});
                  }
                }
                """
            webView.configuration.userContentController.addUserScript(
                WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            userScriptOrigin = origin
        }
        let view = webView!
        setToken(token) { if view === self.webView { view.load(URLRequest(url: target)) } }
    }

    /// Sets the token cookie, or deletes it for nil. Cookies are not scoped by port, so another server on
    /// 127.0.0.1 would get it.
    private func setToken(_ token: String?, then done: @escaping () -> Void = {}) {
        let header = ["Set-Cookie": "webnvim_token=\(token ?? ""); Path=/; HttpOnly; SameSite=Strict"]
        let cookie = HTTPCookie.cookies(withResponseHeaderFields: header, for: URL(string: "http://127.0.0.1")!)[0]
        let store = webView.configuration.websiteDataStore.httpCookieStore
        if token == nil { return store.delete(cookie, completionHandler: done) }
        store.setCookie(cookie, completionHandler: done)
    }

    private func startTunnel(_ url: URL, then ready: @escaping () -> Void = {}) {
        tunnel?.stop()
        do {
            tunnel = try SSHTunnel(
                url: url, copying: { self.window.subtitle = "Copying webnvim to \(url.host ?? "the host")…" },
                ready: ready
            ) { self.openSettings($0) }
        } catch {
            openSettings("Cannot run ssh: \(error.localizedDescription)")
        }
    }

    /// False if the error is one to ignore.
    @discardableResult
    private func loadFailed(_ error: Error) -> Bool {
        let error = error as NSError
        // A newer navigation replaced this one, or WebKit handed it off.
        if error.code == NSURLErrorCancelled || (error.domain == "WebKitErrorDomain" && error.code == 102) { return false }
        let cause = forwarder?.lastError.map { " (\($0.localizedDescription))" } ?? ""
        let message = "Cannot load \(loadingURL?.absoluteString ?? "the server"): \(error.localizedDescription)\(cause)"
        if let tunnel {
            // ssh reports a refused connection to the daemon on stderr, which can arrive after this error.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                if tunnel === self.tunnel { self.openSettings("\(message)\n\(tunnel.errors)") }
            }
        } else {
            openSettings(message)
        }
        return true
    }

    // MARK: Settings

    private func buildSettings() {
        settings = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 440, height: 160), styleMask: [.titled], backing: .buffered,
            defer: false)
        settings.isReleasedWhenClosed = false
        settings.preventsApplicationTerminationWhenModal = false
        let label = NSTextField(labelWithString: "Server URL")
        label.frame = NSRect(x: 18, y: 127, width: 400, height: 17)
        urlField.placeholderString = "https://webnvim.example.com"
        urlField.setAccessibilityLabel("Server URL")
        urlField.usesSingleLineMode = true
        urlField.cell?.isScrollable = true
        errorLabel.frame = NSRect(x: 18, y: 46, width: 404, height: 48)
        errorLabel.textColor = .systemRed
        errorLabel.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        let connect = NSButton(title: "Connect", target: self, action: #selector(connect(_:)))
        connect.keyEquivalent = "\r"
        connect.frame = NSRect(x: 334, y: 10, width: 92, height: 32)
        let cancel = NSButton(title: "Cancel", target: self, action: #selector(cancelSettings(_:)))
        cancel.keyEquivalent = "\u{1b}"
        cancel.frame = NSRect(x: 242, y: 10, width: 92, height: 32)
        let local = NSButton(title: "Use This Mac", target: self, action: #selector(useThisMac(_:)))
        local.frame = NSRect(x: 14, y: 10, width: 130, height: 32)
        [label, urlField, errorLabel, local, cancel, connect].forEach { settings.contentView?.addSubview($0) }
        settings.initialFirstResponder = urlField
    }

    private func openSettings(_ error: String = "") {
        window.subtitle = ""
        if selfCheck {
            print(error.isEmpty ? "no server URL" : error)
            exit(1)
        }
        errorLabel.stringValue = error
        if settings.sheetParent != nil { return }
        urlField.stringValue = serverURL?.absoluteString ?? ""
        window.beginSheet(settings)
    }

    @objc private func connect(_: Any?) {
        guard !confirming else { return }
        let parsed = parseServerURL(urlField.stringValue)
        guard let url = parsed.url else { return errorLabel.stringValue = parsed.reason }
        errorLabel.stringValue = ""
        if url == pageURL {
            save(url)
            // Only the tunnel starts again. A new load of the page would restart Neovim.
            // The new daemon has a new token.
            if isSSH(url), tunnel?.isRunning != true {
                startTunnel(url) {
                    self.window.subtitle = ""
                    self.setToken(self.tunnel?.token)
                }
            }
            return
        }
        let replace = {
            self.confirmDiscard("Changing the server") { proceed in
                guard proceed else { return }
                // End the old page so that it cannot refill the cache, and block the UI until the load.
                self.confirming = true
                self.pageURL = nil
                self.makeWebView()
                self.forwarder?.forward(to: nil)
                // Forwarded servers share one origin, and so do SSH servers. A cached page or service worker of the old one must go.
                self.webView.configuration.websiteDataStore.removeData(
                    ofTypes: [
                        WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeFetchCache,
                        WKWebsiteDataTypeServiceWorkerRegistrations,
                    ], modifiedSince: .distantPast
                ) {
                    self.confirming = false
                    self.save(url)
                    self.load()
                }
            }
        }
        guard url != serverURL, isRemoteHTTP(url) else { return replace() }
        confirming = true
        ask(
            "Are you sure?",
            "Traffic to \(url.host ?? "this server"), including files, keystrokes and command execution, is unencrypted "
                + "and can be read or changed on the network.",
            proceed: "Connect"
        ) { proceed in
            self.confirming = false
            if proceed { replace() }
        }
    }

    private func save(_ url: URL) {
        UserDefaults.standard.set(url.absoluteString, forKey: "serverURL")
        serverURL = url
        window.endSheet(settings)
    }

    @objc private func cancelSettings(_: Any?) {
        guard !confirming else { return }
        window.endSheet(settings)
    }

    @objc private func useThisMac(_: Any?) {
        guard !confirming else { return }
        if serverURL == nil && pageURL != nil {
            window.endSheet(settings)
            // Restarts a daemon that stopped. The port is the same, so the page reconnects and keeps its buffers.
            return daemon.start { url, error in
                if url == nil { self.openSettings(error) } else { self.setToken(self.daemon.token) }
            }
        }
        confirmDiscard("Changing the server") { proceed in
            guard proceed else { return }
            UserDefaults.standard.removeObject(forKey: "serverURL")
            self.serverURL = nil
            self.window.endSheet(self.settings)
            self.load()
        }
    }

    /// A prompt goes on top of the settings sheet. On the main window it would wait behind that sheet.
    private func ask(_ title: String, _ text: String, proceed: String, then reply: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: proceed)
        alert.window.preventsApplicationTerminationWhenModal = false
        alert.beginSheetModal(for: window.attachedSheet ?? window) { response in
            alert.window.orderOut(nil)
            reply(response == .alertSecondButtonReturn)
        }
    }

    // MARK: Unsaved work

    /// `WKWebView` shows no `beforeunload` prompt on close or quit, so ask the page.
    private func confirmDiscard(_ action: String, then reply: @escaping (Bool) -> Void) {
        guard pageURL != nil else { return reply(true) }
        let probe = "!window.dispatchEvent(new Event('beforeunload', { cancelable: true }))"
        confirming = true
        reveal() // A Dock quit can arrive while the window is hidden or minimized.
        let done = { (proceed: Bool) in
            self.confirming = false
            reply(proceed)
        }
        webView.evaluateJavaScript(probe) { result, _ in
            guard result as? Bool == true else { return done(true) }
            self.ask(
                "You have unsaved changes or a running terminal", "\(action) discards the changes and stops the terminals.",
                proceed: "Discard", then: done)
        }
    }

    private func reveal() {
        if selfCheck { return }
        NSApp.unhide(nil)
        window.deminiaturize(nil)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func windowShouldClose(_: NSWindow) -> Bool {
        NSApp.terminate(nil)
        return false
    }

    func applicationShouldTerminate(_: NSApplication) -> NSApplication.TerminateReply {
        if confirming {
            reveal()
            return .terminateCancel
        }
        // Not the presence of a sheet: the settings sheet can be open over a live session.
        if pageURL == nil { return .terminateNow }
        confirmDiscard("Quitting") { NSApp.reply(toApplicationShouldTerminate: $0) }
        return .terminateLater
    }

    @objc func reloadPage(_: Any?) {
        guard !confirming, window.attachedSheet == nil else { return }
        confirmDiscard("Reloading") { if $0 { self.load(reuseWebView: true) } }
    }

    @objc func showSettings(_: Any?) {
        guard !confirming, window.attachedSheet == nil else { return }
        openSettings()
    }

    // MARK: Web view

    func webView(_: WKWebView, didCommit _: WKNavigation!) {
        pageURL = loadingURL
        window.subtitle = ""
    }

    func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: Error) {
        loadFailed(error)
    }

    func webView(_: WKWebView, didFail _: WKNavigation!, withError error: Error) {
        if loadFailed(error) { pageURL = nil }
    }

    func webViewWebContentProcessDidTerminate(_: WKWebView) {
        load()
    }

    func webView(
        _: WKWebView, createWebViewWith _: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures _: WKWindowFeatures
    ) -> WKWebView? {
        if !selfCheck, let url = action.request.url, ["http", "https"].contains(url.scheme?.lowercased()) {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func userContentController(
        _: WKUserContentController, didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame,
              originString(origin.protocol, origin.host, origin.port) == loadOrigin
        else { return replyHandler(nil, "clipboard access denied") }
        // A test run must not touch the system clipboard. The reply still shows that the origin matched.
        if selfCheck { return replyHandler("", nil) }
        let pasteboard = NSPasteboard.general
        if let text = (message.body as? [String: Any])?["text"] as? String {
            pasteboard.clearContents()
            pasteboard.setString(text, forType: .string)
            replyHandler(nil, nil)
        } else {
            replyHandler(pasteboard.string(forType: .string) ?? "", nil)
        }
    }

    // MARK: Self-check

    /// `--self-check`: waits for the editor, prints the result and exits.
    private func runSelfCheck(waited: Int = 0) {
        // An SSH tunnel delays the load. A script that runs before the commit is lost with the blank page.
        if pageURL == nil, waited < 60 {
            return DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.runSelfCheck(waited: waited + 1) }
        }
        let script = """
            const connected = () => window.__webnvim?.isConnected() && window.__webnvim.isSystemConnected();
            for (let i = 0; i < 300 && !connected(); i++) {
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            const clipboardRoute = await navigator.clipboard.writeText('self-check').then(() => true, () => false);
            return JSON.stringify({
              url: location.href,
              clipboardRoute,
              crossOriginIsolated,
              sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
              nvimConnected: window.__webnvim?.isConnected() === true,
              systemConnected: window.__webnvim?.isSystemConnected() === true,
              fsStatus: (await fetch('/api/fs/stat?path=/')).status,
              tokenHidden: !document.cookie.includes('webnvim_token'),
            });
            """
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            self.webView.callAsyncJavaScript(script, in: nil, in: .page) { result in
                let text = (try? result.get()) as? String ?? "\(result)"
                print(text)
                let expected = [
                    #""clipboardRoute":true"#, #""crossOriginIsolated":true"#, #""nvimConnected":true"#, #""systemConnected":true"#,
                    #""fsStatus":200"#, #""tokenHidden":true"#,
                ]
                exit(expected.allSatisfy(text.contains) ? 0 : 1)
            }
        }
    }
}

func buildMenu(_ delegate: AppDelegate) -> NSMenu {
    let main = NSMenu()
    func submenu(_ title: String, _ items: [NSMenuItem]) {
        let menu = NSMenu(title: title)
        items.forEach(menu.addItem)
        let item = main.addItem(withTitle: title, action: nil, keyEquivalent: "")
        item.submenu = menu
    }
    func item(_ title: String, _ action: Selector, _ key: String, _ target: AnyObject? = nil) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = target
        return item
    }
    submenu("WebNvim", [
        item("Settings…", #selector(AppDelegate.showSettings), ",", delegate),
        .separator(),
        item("Hide WebNvim", #selector(NSApplication.hide), "h"),
        item("Quit WebNvim", #selector(NSApplication.terminate), "q"),
    ])
    submenu("Edit", [
        item("Cut", #selector(NSText.cut), "x"),
        item("Copy", #selector(NSText.copy(_:)), "c"),
        item("Paste", #selector(NSText.paste), "v"),
        item("Select All", #selector(NSText.selectAll), "a"),
    ])
    submenu("View", [item("Reload", #selector(AppDelegate.reloadPage), "r", delegate)])
    submenu("Window", [
        item("Minimize", #selector(NSWindow.performMiniaturize), "m"),
        item("Close", #selector(NSWindow.performClose), "w"),
    ])
    return main
}

// A test run shows no window, takes no focus and writes no preferences.
let testRun = CommandLine.arguments.contains("--self-check")
// Without this a held `j` shows the accent picker and does not repeat.
if !testRun { UserDefaults.standard.set(false, forKey: "ApplePressAndHoldEnabled") }

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(testRun ? .prohibited : .regular)
app.mainMenu = buildMenu(delegate)
app.run()
