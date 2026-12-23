import Foundation

/// Runs the bundled `webnvim-daemon` on a loopback port. All methods and replies are on the main queue.
final class LocalDaemon {
    /// Fixed, so that the page keeps its origin, and with it its storage and cache, between launches.
    static let defaultPort = 47814

    private let port: Int
    /// New for each launch. The daemon rejects each request without the cookie `webnvim_token=<token>`.
    private(set) var token = ""
    private var process: Process?
    /// The daemon exits when this pipe closes, which also happens when the app dies.
    private var input: Pipe?
    private var url: URL?
    private var reply: ((URL?, String) -> Void)?
    /// Counts `stop()` calls, so that a start in progress can see that it is stale.
    private var generation = 0
    private var starting = false

    /// Called if the daemon exits after it was ready.
    var onExit: (String) -> Void = { _ in }

    /// Port 0 selects a free port.
    init(port: Int) { self.port = port }

    /// Replies with the URL of the running daemon, or with the reason why there is none. A newer call
    /// replaces the reply of a call that is still waiting.
    func start(_ reply: @escaping (URL?, String) -> Void) {
        if let url, process?.isRunning == true { return reply(url, "") }
        self.reply = reply
        if starting { return }
        starting = true
        let generation = generation
        DispatchQueue.global().async {
            let environment = loginEnvironment()
            DispatchQueue.main.async {
                if generation == self.generation { self.launch(environment) }
            }
        }
    }

    func stop() {
        generation += 1
        starting = false
        reply = nil
        url = nil
        try? input?.fileHandleForWriting.close()
        input = nil
        process = nil
    }

    private func finish(_ url: URL?, _ error: String) {
        starting = false
        let reply = reply
        self.reply = nil
        reply?(url, error)
    }

    private func launch(_ shellEnvironment: [String: String]) {
        guard let executable = Bundle.main.url(forAuxiliaryExecutable: "webnvim-daemon"),
              let assets = Bundle.main.resourceURL?.appendingPathComponent("web")
        else { return finish(nil, "This build has no local daemon. Build the app with macos/bundle.sh.") }
        // A variable of the shell must not change where the daemon listens or whom it accepts.
        let environment = shellEnvironment.filter { !$0.key.hasPrefix("WEBNVIM_") && $0.key != "RUST_LOG" }
        let home = environment["HOME"] ?? NSHomeDirectory()
        let process = Process()
        process.executableURL = executable
        process.arguments = [
            "--host", "127.0.0.1", "--port", String(port), "--workspace", home, "--home", home,
            "--static-dir", assets.path, "--exit-on-stdin-eof", "--token-stdin",
        ]
        process.environment = environment
        let input = Pipe()
        let output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = output
        let generation = generation
        // Both run on this one queue, so the end of the output is the exit of the daemon.
        var tail = ""
        output.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            // An unread pipe would block the daemon.
            FileHandle.standardError.write(data)
            DispatchQueue.main.async {
                guard generation == self.generation else { return }
                if data.isEmpty { return self.exited(tail) }
                tail = String((tail + String(decoding: data, as: UTF8.self)).suffix(500))
                if self.url == nil, let match = tail.range(of: #"listening on http://[0-9.:]+(?=[^0-9.:])"#, options: .regularExpression) {
                    self.url = URL(string: String(tail[match].dropFirst("listening on ".count)))
                    self.finish(self.url, "")
                }
            }
        }
        // Not argv, which `ps` shows, and not the environment, which Neovim jobs get. Written before `run`, while
        // this process still has the read end, so a daemon that dies early cannot cause `SIGPIPE`.
        token = newToken()
        do {
            try input.fileHandleForWriting.write(contentsOf: Data("\(token)\n".utf8))
            try process.run()
        } catch {
            return finish(nil, "Cannot start the local daemon: \(error.localizedDescription)")
        }
        self.process = process
        self.input = input
    }

    private func exited(_ output: String) {
        let wasReady = url != nil
        url = nil
        process = nil
        input = nil
        let message = "The local daemon stopped. \(output.trimmingCharacters(in: .whitespacesAndNewlines).suffix(200))"
        if wasReady { onExit(message) } else { finish(nil, message) }
    }
}

func newToken() -> String {
    (0..<32).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }.joined()
}

/// The environment of a login shell. An app that starts from Finder has a minimal `PATH`.
private func loginEnvironment() -> [String: String] {
    let own = ProcessInfo.processInfo.environment
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("webnvim-env-\(UUID().uuidString)")
    // A file, not a pipe: a program that a startup file leaves running would hold a pipe open.
    FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600])
    defer { try? FileManager.default.removeItem(at: file) }
    let shell = Process()
    shell.executableURL = URL(fileURLWithPath: own["SHELL"] ?? "/bin/zsh")
    // The leading NUL separates the variables from the output of startup files.
    shell.arguments = ["-ilc", "printf '\\0'; /usr/bin/env -0"]
    shell.standardInput = FileHandle.nullDevice
    shell.standardOutput = try? FileHandle(forWritingTo: file)
    shell.standardError = FileHandle.nullDevice
    let done = DispatchSemaphore(value: 0)
    shell.terminationHandler = { _ in done.signal() }
    guard (try? shell.run()) != nil else { return own }
    if done.wait(timeout: .now() + 10) == .timedOut { kill(shell.processIdentifier, SIGKILL) }
    guard let data = try? Data(contentsOf: file) else { return own }
    var environment: [String: String] = [:]
    for entry in data.split(separator: 0, omittingEmptySubsequences: false).dropFirst() {
        let pair = String(decoding: entry, as: UTF8.self).split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        if pair.count == 2 { environment[String(pair[0])] = String(pair[1]) }
    }
    return environment["PATH"] == nil ? own : environment
}
