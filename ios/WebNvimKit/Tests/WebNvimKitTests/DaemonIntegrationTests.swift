import Foundation
import Testing
@testable import WebNvimKit

private actor TestStateCollector {
    var editorState = EditorState()
    var bufferSync = BufferSyncState()

    func handle(method: String, params: [MsgpackValue]) {
        if method == WebNvimProtocol.redrawMethod {
            _ = editorState.applyRedraw(params: params)
        } else {
            bufferSync.applyNotification(method: method, params: params)
        }
    }

    func snapshot() -> (EditorState, BufferSyncState) {
        (editorState, bufferSync)
    }
}

@Suite("Live webnvim-daemon integration")
struct DaemonIntegrationTests {
    @Test("REST endpoints, WebSocket Msgpack-RPC, nvim_ui_attach, nvim_input, and buffer sync")
    func liveDaemonRESTAndWebSocketRPCAndBufferSync() async throws {
        let harness = try await LiveDaemonHarness.launch()
        defer { harness.terminate() }

        let rest = WebNvimRESTClient(baseURL: harness.baseURL)

        // 1. Health & settings
        let health = try await rest.health()
        #expect(health.status == "ok")
        #expect(health.sessionId != nil)
        #expect(health.nvimPid != nil)

        let settings = try await rest.fetchSettings()
        #expect(
            URL(fileURLWithPath: settings.defaultBaseDir).standardizedFileURL.path
                == harness.workdirURL.standardizedFileURL.path
        )

        // 2. Files listing & search
        let files = try await rest.listFiles()
        #expect(files.entries.contains(where: { $0.name == "hello.txt" && !$0.isDir }))

        let search = try await rest.searchFiles(query: "hello")
        #expect(search.hits.contains(where: { $0.name == "hello.txt" }))

        // 3. Session CRUD & open file & buffers
        let created = try await rest.createSession(
            CreateSessionRequest(title: "swift-test", pinned: true)
        )
        #expect(created.title == "swift-test")
        #expect(created.pinned)

        let sessions = try await rest.listSessions()
        #expect(sessions.contains(where: { $0.id == created.id }))

        let updated = try await rest.updateSession(
            id: created.id,
            UpdateSessionRequest(title: "swift-renamed", pinned: false)
        )
        #expect(updated.title == "swift-renamed")
        #expect(!updated.pinned)

        let opened = try await rest.openInSession(
            sessionId: created.id,
            OpenInSessionRequest(path: "hello.txt", bufnr: nil)
        )
        #expect(opened)

        let buffers = try await rest.listSessionBuffers(sessionId: created.id)
        #expect(buffers.buffers.contains(where: { $0.displayPath.contains("hello.txt") }))

        // 4. WebSocket Msgpack-RPC connect to /ws/session/{id}
        let wsURL = try WebNvimRPCClient.buildWebSocketURL(baseURL: harness.baseURL, sessionId: created.id)
        let rpc = WebNvimRPCClient(url: wsURL, autoReconnect: false)
        let events = await rpc.eventsStream()

        try await rpc.connect()

        let collector = TestStateCollector()
        let consumerTask = Task {
            for await event in events {
                if case .notification(let method, let params) = event {
                    await collector.handle(method: method, params: params)
                }
            }
        }
        defer { consumerTask.cancel() }

        try await rpc.attachUI(cols: 80, rows: 24)
        let attached = try await rpc.attachBuffer(.int(0), sendInitial: true)
        #expect(attached)

        // Type into buffer via nvim_input
        _ = try await rpc.input("ggA from swift<Esc>")

        // Verify via nvim_eval and nvim_command
        let lineVal = try await rpc.eval("getline(1)")
        #expect(lineVal.stringValue == "initial line from swift")

        try await rpc.command("echo 'ok'")
        let mode = try await rpc.getMode()
        #expect(mode.mode == "n")

        let linesFromRpc = try await rpc.getBufferLines(.int(0), start: 0, end: -1)
        #expect(linesFromRpc == ["initial line from swift"])

        // Resize UI
        try await rpc.tryResize(cols: 100, rows: 30)

        // Wait briefly for redraw & buffer sync notifications to arrive
        var latestEditor = EditorState()
        var latestBuffers = BufferSyncState()
        let deadline = ContinuousClock.now + .seconds(5)
        while ContinuousClock.now < deadline {
            (latestEditor, latestBuffers) = await collector.snapshot()
            let hasGridLine = latestEditor.grids[1]?.rows == 30
                && latestEditor.grids.values.contains(where: { grid in
                    (0..<grid.rows).contains(where: {
                        grid.rowText($0).contains("initial line from swift")
                    })
                })
            let hasBufSync = latestBuffers.buffers.values.contains(where: {
                $0.lines.contains("initial line from swift")
            })
            if hasGridLine && hasBufSync {
                break
            }
            try await Task.sleep(for: .milliseconds(50))
        }

        #expect(latestEditor.grids[1]?.cols == 100)
        #expect(latestEditor.grids[1]?.rows == 30)
        #expect(!latestEditor.placements.isEmpty)
        let allGridText = latestEditor.grids.values
            .flatMap { grid in (0..<grid.rows).map { grid.rowText($0) } }
            .joined(separator: "\n")
        #expect(allGridText.contains("initial line from swift"))
        #expect(latestBuffers.buffers.values.contains(where: { $0.lines == ["initial line from swift"] }))

        // Exercise nvim_buf_set_lines and verify BufferSyncState observes the update
        try await rpc.setBufferLines(
            .int(0),
            start: 0,
            end: 1,
            replacement: ["replaced via rpc"]
        )
        let setDeadline = ContinuousClock.now + .seconds(5)
        while ContinuousClock.now < setDeadline {
            (_, latestBuffers) = await collector.snapshot()
            if latestBuffers.buffers.values.contains(where: { $0.lines == ["replaced via rpc"] }) {
                break
            }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(latestBuffers.buffers.values.contains(where: { $0.lines == ["replaced via rpc"] }))

        // Verify daemon rejects WebSocket upgrade with Origin: null (403)
        let nullOriginRPC = WebNvimRPCClient(
            url: wsURL,
            auth: CloudflareAccessAuth(additionalHeaders: ["Origin": "null"]),
            autoReconnect: false
        )
        do {
            try await nullOriginRPC.connect()
            Issue.record("Expected Origin: null WebSocket upgrade to be rejected")
            await nullOriginRPC.disconnect()
        } catch {
            // Expected rejection
        }

        await rpc.disconnect()
        try await rest.deleteSession(id: created.id)
    }
}

private final class OutputAccumulator: @unchecked Sendable {
    private let lock = NSLock()
    private var text = ""

    func append(_ chunk: Data) {
        guard let str = String(data: chunk, encoding: .utf8), !str.isEmpty else { return }
        lock.lock()
        text.append(str)
        lock.unlock()
    }

    func snapshot() -> String {
        lock.lock()
        defer { lock.unlock() }
        return text
    }
}

private final class LiveDaemonHarness: @unchecked Sendable {
    let process: Process
    let pipe: Pipe
    let baseURL: URL
    let workdirURL: URL
    let tempRootURL: URL

    private init(process: Process, pipe: Pipe, baseURL: URL, workdirURL: URL, tempRootURL: URL) {
        self.process = process
        self.pipe = pipe
        self.baseURL = baseURL
        self.workdirURL = workdirURL
        self.tempRootURL = tempRootURL
    }

    func terminate() {
        pipe.fileHandleForReading.readabilityHandler = nil
        if process.isRunning {
            process.terminate()
            process.waitUntilExit()
        }
        try? FileManager.default.removeItem(at: tempRootURL)
    }

    static func launch() async throws -> LiveDaemonHarness {
        let repoRoot = findRepoRoot()
        let daemonBin = try ensureDaemonBinary(repoRoot: repoRoot)

        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("webnvimkit-test-\(UUID().uuidString)", isDirectory: true)
        let workdir = tempRoot.appendingPathComponent("workdir", isDirectory: true)
        try FileManager.default.createDirectory(at: workdir, withIntermediateDirectories: true)

        let sampleFile = workdir.appendingPathComponent("hello.txt")
        try "initial line\n".write(to: sampleFile, atomically: true, encoding: .utf8)

        let settingsURL = tempRoot.appendingPathComponent("settings.json")
        let settingsPayload = try JSONEncoder().encode(
            ServerSettings(defaultBaseDir: workdir.path, ephemeralTTLSecs: 300)
        )
        try settingsPayload.write(to: settingsURL)

        let proc = Process()
        proc.executableURL = daemonBin
        proc.arguments = [
            "--host", "127.0.0.1",
            "--port", "0",
            "--clean-nvim",
            "--workdir", workdir.path,
            "--config", settingsURL.path,
        ]
        var env = ProcessInfo.processInfo.environment
        env["RUST_LOG"] = env["RUST_LOG"] ?? "info"
        proc.environment = env

        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe

        let accumulator = OutputAccumulator()
        pipe.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
            } else {
                accumulator.append(data)
            }
        }

        try proc.run()

        do {
            let portURL = try await waitForListeningURL(accumulator: accumulator, process: proc)
            return LiveDaemonHarness(
                process: proc,
                pipe: pipe,
                baseURL: portURL,
                workdirURL: workdir,
                tempRootURL: tempRoot
            )
        } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            if proc.isRunning {
                proc.terminate()
                proc.waitUntilExit()
            }
            try? FileManager.default.removeItem(at: tempRoot)
            throw error
        }
    }

    private static func findRepoRoot() -> URL {
        var url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while url.path != "/" {
            let cargoToml = url.appendingPathComponent("Cargo.toml")
            if FileManager.default.fileExists(atPath: cargoToml.path) {
                return url
            }
            url = url.deletingLastPathComponent()
        }
        return URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
    }

    private static func ensureDaemonBinary(repoRoot: URL) throws -> URL {
        if let envBin = ProcessInfo.processInfo.environment["WEBNVIM_DAEMON_BIN"],
           FileManager.default.isExecutableFile(atPath: envBin)
        {
            return URL(fileURLWithPath: envBin)
        }

        let debugBin = repoRoot.appendingPathComponent("target/debug/webnvim-daemon")
        if FileManager.default.isExecutableFile(atPath: debugBin.path) {
            return debugBin
        }

        let build = Process()
        build.currentDirectoryURL = repoRoot
        build.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        build.arguments = ["cargo", "build", "-p", "webnvim-daemon"]
        try build.run()
        build.waitUntilExit()
        if build.terminationStatus != 0 || !FileManager.default.isExecutableFile(atPath: debugBin.path) {
            throw NSError(
                domain: "DaemonIntegrationTests",
                code: Int(build.terminationStatus),
                userInfo: [NSLocalizedDescriptionKey: "Failed to build webnvim-daemon"]
            )
        }
        return debugBin
    }

    private static func waitForListeningURL(
        accumulator: OutputAccumulator,
        process: Process
    ) async throws -> URL {
        let deadline = ContinuousClock.now + .seconds(15)
        while ContinuousClock.now < deadline {
            let current = accumulator.snapshot()
            if let range = current.range(of: #"http://127\.0\.0\.1:\d+"#, options: .regularExpression) {
                let urlString = String(current[range])
                if let url = URL(string: urlString) {
                    return url
                }
            }
            if !process.isRunning {
                throw NSError(
                    domain: "DaemonIntegrationTests",
                    code: Int(process.terminationStatus),
                    userInfo: [NSLocalizedDescriptionKey: "webnvim-daemon exited early: \(current)"]
                )
            }
            try await Task.sleep(for: .milliseconds(50))
        }
        let output = accumulator.snapshot()
        throw NSError(
            domain: "DaemonIntegrationTests",
            code: -1,
            userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for webnvim-daemon listening URL. Output: \(output)"]
        )
    }
}
