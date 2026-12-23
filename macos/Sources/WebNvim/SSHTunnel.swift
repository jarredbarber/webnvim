import Foundation

/// `ssh -L` from 127.0.0.1:47815 to the daemon on the loopback of an SSH host, for `ssh://[user@]host[:daemonPort]`.
/// All callbacks run on the main queue, and none runs after `stop()`.
final class SSHTunnel {
    /// Fixed, so that the web storage of the page persists. The local daemon has 47814.
    static let port = 47815
    static let page = URL(string: "http://127.0.0.1:\(port)")!
    private static let marker = "webnvim-tunnel-ready"

    let url: URL
    private(set) var isReady = false
    var isRunning: Bool { process.isRunning }

    private let process = Process()
    /// The remote `cat` ends when this pipe closes. So ssh ends even if the app is killed.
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

    init(url: URL, ready: @escaping () -> Void, ended: @escaping (String) -> Void) throws {
        self.url = url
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
        let forward = "127.0.0.1:\(Self.port):127.0.0.1:\(url.port ?? 3000)"
        var arguments = ["-T"]
        for option in options { arguments += ["-o", option] }
        process.arguments = arguments + ["-L", forward, "--", destination, "cat"]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = error

        var received = Data()
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { return handle.readabilityHandler = nil }
            if received.range(of: Data(Self.marker.utf8)) != nil { return }
            received.append(data)
            if received.range(of: Data(Self.marker.utf8)) == nil { return }
            DispatchQueue.main.async {
                guard let self, !self.stopped else { return }
                self.isReady = true
                ready()
            }
        }
        error.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { return handle.readabilityHandler = nil }
            guard let self else { return }
            self.lock.withLock { self.errorText = (self.errorText + data).suffix(4096) }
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

    /// Returns when ssh has ended, so that the port is free for the next tunnel.
    func stop() {
        stopped = true
        guard process.isRunning else { return }
        process.terminate()
        _ = exited.wait(timeout: .now() + 2)
    }
}
