import AppKit
import WebKit

/// `scheme://host[:port]` in the form of `location.origin`.
func originString(_ scheme: String, _ host: String, _ port: Int) -> String {
    let scheme = scheme.lowercased()
    let host = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host.lowercased()
    let isDefault = port == 0 || port == (scheme == "https" ? 443 : 80)
    return "\(scheme)://\(host)" + (isDefault ? "" : ":\(port)")
}

/// The URL if the editor can run there, else the reason why not.
func parseServerURL(_ text: String) -> (url: URL?, reason: String) {
    guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
          let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased()
    else { return (nil, "Enter a full URL, such as https://webnvim.example.com.") }
    switch scheme {
    case "https": return (url, "")
    case "http" where ["localhost", "127.0.0.1", "::1"].contains(host): return (url, "")
    case "http": return (nil, "Plain http works only for localhost. The editor needs https for a remote server.")
    default: return (nil, "The URL must start with https:// or http://.")
    }
}

/// These context menu items leave the editor without the unsaved-work prompt.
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

    private var serverOrigin: String? {
        guard let url = serverURL, let scheme = url.scheme, let host = url.host else { return nil }
        return originString(scheme, host, url.port ?? 0)
    }

    func applicationDidFinishLaunching(_: Notification) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "clipboard")
        webView = EditorWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 750), configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self

        window = NSWindow(
            contentRect: webView.frame, styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "WebNvim"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("main")
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(webView)
        if !selfCheck { NSApp.activate(ignoringOtherApps: true) }

        if serverURL == nil { askForServer() } else { load() }
        if selfCheck { runSelfCheck() }
    }

    // MARK: Server

    private func load() {
        guard let url = serverURL, let origin = serverOrigin else { return }
        // A dropped file or link must not replace the editor. WebKit also refuses clipboard calls without
        // a user gesture, and yank and paste come from the worker.
        let script = """
            if (location.origin === '\(origin.replacingOccurrences(of: "'", with: "\\'"))') {
              for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault());
              if (navigator.clipboard) {
                const post = (message) => window.webkit.messageHandlers.clipboard.postMessage(message);
                navigator.clipboard.writeText = (text) => post({ text: String(text) });
                navigator.clipboard.readText = () => post({});
              }
            }
            """
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView.load(URLRequest(url: url))
    }

    private func askForServer(_ reason: String = "", text: String? = nil) {
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = text ?? serverURL?.absoluteString ?? ""
        field.placeholderString = "https://webnvim.example.com"
        let alert = NSAlert()
        alert.messageText = "WebNvim server URL"
        alert.informativeText = reason
        alert.accessoryView = field
        alert.addButton(withTitle: "Connect")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        alert.window.preventsApplicationTerminationWhenModal = false
        alert.beginSheetModal(for: window) { response in
            alert.window.orderOut(nil)
            guard response == .alertFirstButtonReturn else {
                if self.serverURL == nil { NSApp.terminate(nil) }
                return
            }
            let parsed = parseServerURL(field.stringValue)
            guard let url = parsed.url else { return self.askForServer(parsed.reason, text: field.stringValue) }
            UserDefaults.standard.set(url.absoluteString, forKey: "serverURL")
            self.serverURL = url
            self.load()
        }
    }

    private func loadFailed(_ error: Error) {
        let error = error as NSError
        // A newer navigation replaced this one, or WebKit handed it off.
        if error.code == NSURLErrorCancelled || (error.domain == "WebKitErrorDomain" && error.code == 102) { return }
        if selfCheck { print("load failed: \(error.localizedDescription)") }
        let alert = NSAlert()
        alert.messageText = "Cannot load \(serverURL?.absoluteString ?? "the server")"
        alert.informativeText = error.localizedDescription
        alert.addButton(withTitle: "Retry")
        alert.addButton(withTitle: "Change Server")
        alert.window.preventsApplicationTerminationWhenModal = false
        alert.beginSheetModal(for: window) { response in
            alert.window.orderOut(nil)
            if response == .alertFirstButtonReturn { self.load() } else { self.askForServer() }
        }
    }

    // MARK: Unsaved work

    /// `WKWebView` shows no `beforeunload` prompt on close or quit, so ask the page.
    private func confirmDiscard(_ action: String, then reply: @escaping (Bool) -> Void) {
        let probe = "!window.dispatchEvent(new Event('beforeunload', { cancelable: true }))"
        confirming = true
        reveal() // A Dock quit can arrive while the window is hidden or minimized.
        let done = { (proceed: Bool) in
            self.confirming = false
            reply(proceed)
        }
        webView.evaluateJavaScript(probe) { result, _ in
            guard result as? Bool == true else { return done(true) }
            let alert = NSAlert()
            alert.messageText = "You have unsaved changes"
            alert.informativeText = "\(action) discards them."
            alert.addButton(withTitle: "Cancel")
            alert.addButton(withTitle: "Discard Changes")
            alert.beginSheetModal(for: self.window) { response in
                alert.window.orderOut(nil)
                done(response == .alertSecondButtonReturn)
            }
        }
    }

    private func reveal() {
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
        // The URL prompt and the load error have no session to lose.
        if window.attachedSheet != nil { return .terminateNow }
        confirmDiscard("Quitting") { NSApp.reply(toApplicationShouldTerminate: $0) }
        return .terminateLater
    }

    @objc func reloadPage(_: Any?) {
        guard !confirming, window.attachedSheet == nil else { return }
        confirmDiscard("Reloading") { if $0 { self.load() } }
    }

    @objc func changeServer(_: Any?) {
        guard !confirming, window.attachedSheet == nil else { return }
        confirmDiscard("Changing the server") { if $0 { self.askForServer() } }
    }

    // MARK: Web view

    func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: Error) {
        loadFailed(error)
    }

    func webView(_: WKWebView, didFail _: WKNavigation!, withError error: Error) {
        loadFailed(error)
    }

    func webViewWebContentProcessDidTerminate(_: WKWebView) {
        load()
    }

    func webView(
        _: WKWebView, createWebViewWith _: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures _: WKWindowFeatures
    ) -> WKWebView? {
        if let url = action.request.url, ["http", "https"].contains(url.scheme?.lowercased()) {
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
              originString(origin.protocol, origin.host, origin.port) == serverOrigin
        else { return replyHandler(nil, "clipboard access denied") }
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
    private func runSelfCheck() {
        let script = """
            for (let i = 0; i < 300 && !window.__webnvim?.isConnected(); i++) {
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            return JSON.stringify({
              url: location.href,
              crossOriginIsolated,
              sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
              nvimConnected: window.__webnvim?.isConnected() === true,
            });
            """
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            self.webView.callAsyncJavaScript(script, in: nil, in: .page) { result in
                let text = (try? result.get()) as? String ?? "\(result)"
                print(text)
                exit(text.contains("\"crossOriginIsolated\":true") && text.contains("\"nvimConnected\":true") ? 0 : 1)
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
        item("Change Server…", #selector(AppDelegate.changeServer), ",", delegate),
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

// Without this a held `j` shows the accent picker and does not repeat.
UserDefaults.standard.set(false, forKey: "ApplePressAndHoldEnabled")

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.mainMenu = buildMenu(delegate)
app.run()
