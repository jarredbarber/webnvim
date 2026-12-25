import Foundation

/// `ssh -L` from 127.0.0.1:47815 to a daemon on the loopback of an SSH host. `ssh://[user@]host:daemonPort` uses
/// a daemon that already runs. Without a port, the same connection copies the bundled Linux daemon to
/// `~/.cache/webnvim/<version>` on the host if it is missing, and runs it until the connection ends.
/// All callbacks run on the main queue, and none runs after `stop()`.
final class SSHTunnel {
    /// Fixed, so that the web storage of the page persists. The local daemon has 47814.
    static let port = 47815
    static let page = URL(string: "http://127.0.0.1:\(port)")!
    private static let marker = "webnvim-tunnel-ready"

    let url: URL
    /// The token of the daemon that this connection runs. Nil for a daemon that already runs.
    let token: String?
    private(set) var isReady = false
    var isRunning: Bool { process.isRunning }

    private let process = Process()
    /// The remote `cat` or daemon ends when this pipe closes. So ssh ends even if the app is killed.
    private let input = Pipe()
    private let exited = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var errorText = Data() // Guarded by `lock`.
    private var stopped = false

    /// The last lines that ssh wrote to stderr.
    var errors: String {
        let text = String(decoding: lock.withLock { errorText }, as: UTF8.self)
        var seen = Set<Substring>() // WebKit tries again, so ssh repeats a line.
        return text.split(whereSeparator: \.isNewline).filter { seen.insert($0).inserted }.suffix(3).joined(separator: "\n")
    }

    init(
        url: URL, copying: @escaping () -> Void, ready: @escaping () -> Void, ended: @escaping (String) -> Void
    ) throws {
        self.url = url
        let token = url.port == nil ? newToken() : nil
        self.token = token
        // Picked here because the forward needs it before the daemon runs. It is below the ephemeral ports of
        // Linux. If it is taken, the daemon exits before it gets a request, and Connect picks another one.
        let daemonPort = url.port ?? Int.random(in: 20000..<32768)
        let output = Pipe(), error = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/ssh")
        let options = [
            "BatchMode=yes", "ConnectTimeout=15", "ExitOnForwardFailure=yes", "ControlMaster=no", "ControlPath=none",
            "ServerAliveInterval=15", "ServerAliveCountMax=3", "RemoteCommand=none",
            // ~/.ssh/config must not detach ssh, drop the forward or the errors, or close the stdin of `cat`.
            "ForkAfterAuthentication=no", "LogLevel=INFO", "ClearAllForwardings=no", "StdinNull=no",
            "SessionType=default",
            // Runs after the forward listens. So another process on the port cannot look like a ready tunnel.
            "PermitLocalCommand=yes", "LocalCommand=echo \(Self.marker)",
        ]
        let destination = (url.user.map { "\($0)@" } ?? "") + (url.host ?? "")
        let forward = "127.0.0.1:\(Self.port):127.0.0.1:\(daemonPort)"
        var arguments = ["-T"]
        for option in options { arguments += ["-o", option] }
        var command = "cat"
        if token != nil {
            // The daemon serves the files uncompressed.
            arguments += ["-o", "Compression=yes"]
            command = try Self.remoteCommand(port: daemonPort)
        }
        process.arguments = arguments + ["-L", forward, "--", destination, command]
        // A write after ssh ended must fail, not end the app with `SIGPIPE`.
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        process.standardInput = input
        process.standardOutput = output
        process.standardError = error

        // The text that means the tunnel can be used. The daemon prints its line after the forward listens.
        let readyText = token == nil ? Self.marker : "listening on http://127.0.0.1:\(daemonPort)"
        var received = "" // The unfinished last line.
        var done = false
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { return handle.readabilityHandler = nil }
            if done { return } // Still read: an unread pipe would block the daemon.
            var lines = (received + String(decoding: data, as: UTF8.self))
                .split(separator: "\n", omittingEmptySubsequences: false)
            received = String(lines.removeLast())
            if let token {
                for line in lines {
                    if line.hasPrefix("webnvim-need ") {
                        DispatchQueue.main.async { if self?.stopped == false { copying() } }
                        self?.copy(to: String(line.dropFirst("webnvim-need ".count)))
                    } else if line == "webnvim-token" {
                        self?.send(Data("\(token)\n".utf8))
                    }
                }
            }
            if !lines.contains(where: { $0.contains(readyText) }) { return }
            done = true
            DispatchQueue.main.async {
                guard let self, !self.stopped else { return }
                self.isReady = true
                ready()
            }
        }
        error.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { return handle.readabilityHandler = nil }
            self?.addError(data)
        }
        process.terminationHandler = { [weak self, exited] process in
            exited.signal()
            // The last of stderr can arrive after the exit.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                guard let self, !self.stopped else { return }
                let errors = self.errors
                ended(errors.isEmpty ? "ssh ended with status \(process.terminationStatus)." : errors)
            }
        }
        try process.run()
    }

    private func addError(_ data: Data) {
        lock.withLock { errorText = (errorText + data).suffix(4096) }
    }

    /// A failed write means that ssh ended, which `ended` reports.
    private func send(_ data: Data) {
        try? input.fileHandleForWriting.write(contentsOf: data)
    }

    /// Sends the size and then the archive of the daemon and the editor, for `uname -sm` of the host.
    private func copy(to system: String) {
        do {
            let archs = ["Linux x86_64": "x86_64", "Linux aarch64": "aarch64"]
            guard let arch = archs[system] else {
                throw CopyError("No daemon for \(system). Run one on the host and use ssh://host:port.")
            }
            let resources = Bundle.main.resourceURL!
            let tar = Process(), output = Pipe()
            tar.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
            tar.arguments = [
                "--no-mac-metadata", "--no-xattrs", "-czf", "-",
                "-C", resources.appendingPathComponent("linux/\(arch)").path, "webnvim-daemon",
                "-C", resources.path, "web",
            ]
            tar.standardOutput = output
            try tar.run()
            let archive = output.fileHandleForReading.readDataToEndOfFile()
            tar.waitUntilExit()
            guard tar.terminationStatus == 0 else { throw CopyError("Cannot pack the daemon for the host.") }
            send(Data("\(archive.count)\n".utf8))
            send(archive)
        } catch {
            addError(Data("\(error.localizedDescription)\n".utf8))
            process.terminate()
        }
    }

    /// The `sh` script that the host runs. It must not contain `'`.
    private static func remoteCommand(port: Int) throws -> String {
        guard let file = Bundle.main.url(forResource: "remote-version", withExtension: nil) else {
            throw CopyError("This build has no Linux daemon. Build the app with macos/bundle.sh.")
        }
        let version = try String(contentsOf: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        // The daemon starts through the login shell, so that jobs get the `PATH` of the user. The token is
        // sent after the startup files ran, so they cannot read it. The `echo` before each marker ends a line that
        // a startup file left open. The subshell keeps the `umask` away from the daemon.
        let script = """
            d="$HOME/.cache/webnvim/\(version)"
            if [ ! -x "$d/webnvim-daemon" ]; then
              echo
              echo "webnvim-need $(uname -sm)"
              (
                read -r size || exit 1
                umask 077
                t="$d.$$"
                mkdir -p "$t" && head -c "$size" | tar -xzf - -C "$t" || { rm -rf "$t"; exit 1; }
                [ -e "$d" ] || mv "$t" "$d"
                rm -rf "$t"
              ) || exit 1
            fi
            exec "${SHELL:-/bin/sh}" -ilc "echo; echo webnvim-token; exec env -u WEBNVIM_ORIGINS -u WEBNVIM_MAX_FILE_BYTES -u RUST_LOG \\"$d/webnvim-daemon\\" --host 127.0.0.1 --port \(port) --workspace \\"$HOME\\" --home \\"$HOME\\" --static-dir \\"$d/web\\" --exit-on-stdin-eof --token-stdin"
            """
        return "exec sh -c '\(script)'"
    }

    /// Returns when ssh has ended, so that the port is free for the next tunnel.
    func stop() {
        stopped = true
        guard process.isRunning else { return }
        process.terminate()
        if exited.wait(timeout: .now() + 2) == .timedOut { kill(process.processIdentifier, SIGKILL) }
    }
}

private struct CopyError: LocalizedError {
    let errorDescription: String?
    init(_ description: String) { errorDescription = description }
}
