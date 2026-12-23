import CryptoKit
import Foundation
import Testing
@testable import WebNvimKit

private actor MockWebSocketTransport: SystemWebSocketTransport {
    private(set) var sentMessages: [String] = []
    private(set) var pingCount: Int = 0
    private(set) var closeCount: Int = 0
    private var inboundQueue: [String] = []
    private var receiveContinuations: [CheckedContinuation<String, Error>] = []
    private var isClosed = false
    private let connectError: Error?
    private let onSent: (@Sendable (String, MockWebSocketTransport) async -> Void)?
    private var holdNextSend = false
    private var sendContinuation: CheckedContinuation<Void, Never>?

    init(
        connectError: Error? = nil,
        onSent: (@Sendable (String, MockWebSocketTransport) async -> Void)? = nil
    ) {
        self.connectError = connectError
        self.onSent = onSent
    }

    func setHoldNextSend(_ hold: Bool) {
        holdNextSend = hold
    }

    func resumeHeldSend() {
        sendContinuation?.resume()
        sendContinuation = nil
    }

    func connect() async throws {
        if let connectError {
            throw connectError
        }
    }

    func send(text: String) async throws {
        if holdNextSend {
            holdNextSend = false
            await withCheckedContinuation { cont in
                sendContinuation = cont
            }
        }
        sentMessages.append(text)
        if let onSent {
            await onSent(text, self)
        }
    }

    func pushInbound(_ text: String) {
        if let cont = receiveContinuations.first {
            receiveContinuations.removeFirst()
            cont.resume(returning: text)
        } else {
            inboundQueue.append(text)
        }
    }

    func failReceive(with error: Error) {
        isClosed = true
        let pending = receiveContinuations
        receiveContinuations.removeAll()
        for cont in pending {
            cont.resume(throwing: error)
        }
    }

    func receive() async throws -> String {
        if !inboundQueue.isEmpty {
            return inboundQueue.removeFirst()
        }
        if isClosed {
            throw SystemClientError.connectionClosed("mock closed")
        }
        return try await withCheckedThrowingContinuation { cont in
            receiveContinuations.append(cont)
        }
    }

    func sendPing() async throws {
        pingCount += 1
    }

    func close(code: URLSessionWebSocketTask.CloseCode, reason: String?) async {
        closeCount += 1
        failReceive(with: SystemClientError.connectionClosed(reason ?? "closed"))
    }
}

private final class MockHTTPURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest, Data?) throws -> (HTTPURLResponse, Data)

    private final class HandlerRegistry: @unchecked Sendable {
        private let lock = NSLock()
        private var handlers: [String: Handler] = [:]

        func set(_ handler: @escaping Handler, for id: String) {
            lock.lock()
            handlers[id] = handler
            lock.unlock()
        }

        func remove(_ id: String) {
            lock.lock()
            handlers.removeValue(forKey: id)
            lock.unlock()
        }

        func get(_ id: String) -> Handler? {
            lock.lock()
            defer { lock.unlock() }
            return handlers[id]
        }
    }

    private static let registry = HandlerRegistry()

    static func makeSession(handler: @escaping Handler) -> (session: URLSession, sessionID: String) {
        let sessionID = UUID().uuidString
        registry.set(handler, for: sessionID)

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockHTTPURLProtocol.self]
        config.httpAdditionalHeaders = ["X-Mock-Session-ID": sessionID]
        return (URLSession(configuration: config), sessionID)
    }

    static func unregister(sessionID: String) {
        registry.remove(sessionID)
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        let sessionID = request.value(forHTTPHeaderField: "X-Mock-Session-ID") ?? ""
        guard let handler = Self.registry.get(sessionID) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }

        let bodyData = Self.readBody(from: request)
        do {
            let (response, data) = try handler(request, bodyData)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}

    private static func readBody(from request: URLRequest) -> Data? {
        if let body = request.httpBody {
            return body
        }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count > 0 {
                data.append(buffer, count: count)
            } else {
                break
            }
        }
        return data
    }
}

private final class RecordedHTTPRequests: @unchecked Sendable {
    private let lock = NSLock()
    private(set) var requests: [(method: String, path: String, urlString: String, queryItems: [String: String], headers: [String: String], body: Data?)] = []

    func record(_ request: URLRequest, body: Data?) {
        let comps = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        var queryMap: [String: String] = [:]
        for item in comps?.queryItems ?? [] {
            queryMap[item.name] = item.value ?? ""
        }
        let entry = (
            method: request.httpMethod ?? "",
            path: comps?.path ?? "",
            urlString: request.url?.absoluteString ?? "",
            queryItems: queryMap,
            headers: request.allHTTPHeaderFields ?? [:],
            body: body
        )
        lock.lock()
        requests.append(entry)
        lock.unlock()
    }
}

private func sha256Hex(_ text: String) -> String {
    let digest = SHA256.hash(data: Data(text.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
}

private func jsonResponse(url: URL, statusCode: Int = 200, object: Any) throws -> (HTTPURLResponse, Data) {
    let data = try JSONSerialization.data(withJSONObject: object)
    let resp = HTTPURLResponse(
        url: url,
        statusCode: statusCode,
        httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/json"]
    )!
    return (resp, data)
}

private func bytesResponse(url: URL, statusCode: Int = 200, data: Data) -> (HTTPURLResponse, Data) {
    let resp = HTTPURLResponse(
        url: url,
        statusCode: statusCode,
        httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/octet-stream"]
    )!
    return (resp, data)
}

@Suite("SystemClient HTTP /api/fs/* and /ws Spawn Transport")
struct SystemClientTests {
    @Test("Builds ws, health, and /api/fs/* URLs from ws, wss, http, and https inputs")
    func urlBuilding() throws {
        let fromHttp = try SystemClient.buildWebSocketURL(from: URL(string: "http://127.0.0.1:3000")!)
        #expect(fromHttp.absoluteString == "ws://127.0.0.1:3000/ws")

        let fromWss = try SystemClient.buildWebSocketURL(from: URL(string: "wss://editor.example.com/ws")!)
        #expect(fromWss.absoluteString == "wss://editor.example.com/ws")

        let healthFromWss = try SystemClient.buildHealthURL(from: URL(string: "wss://editor.example.com/ws")!)
        #expect(healthFromWss.absoluteString == "https://editor.example.com/api/health")

        let fsRead = try SystemClient.buildFsURL(
            from: URL(string: "wss://editor.example.com/ws")!,
            route: SystemProtocolConstants.fsReadRoute,
            queryItems: [URLQueryItem(name: "path", value: "/repo/a b+c.txt")]
        )
        #expect(fsRead.absoluteString == "https://editor.example.com/api/fs/read?path=/repo/a%20b%2Bc.txt")
    }

    @Test("AuthConfig applies Bearer token, Cloudflare Access cookie, and service headers")
    func authConfigHeaders() {
        let auth = AuthConfig(
            bearerToken: "secret-jwt",
            cfAuthorizationCookie: "cf-cookie",
            serviceTokenClientId: "cid",
            serviceTokenClientSecret: "csec",
            additionalHeaders: ["X-Custom": "val"]
        )
        var req = URLRequest(url: URL(string: "https://editor.example.com/ws")!)
        auth.apply(to: &req)

        #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer secret-jwt")
        #expect(req.value(forHTTPHeaderField: "Cookie") == "CF_Authorization=cf-cookie")
        #expect(req.value(forHTTPHeaderField: "CF-Access-Client-Id") == "cid")
        #expect(req.value(forHTTPHeaderField: "CF-Access-Client-Secret") == "csec")
        #expect(req.value(forHTTPHeaderField: "X-Custom") == "val")
    }

    @Test("HTTP /api/fs/* browse, stat, read, and pre-write CAS conflict flow work with AuthConfig")
    func httpFsOperationsAndCasConflict() async throws {
        final class MockDiskState: @unchecked Sendable {
            private let lock = NSLock()
            var content = "hello"
            var mtime: Int64 = 1_700_000_001_000
            var exists = true

            func snapshot() -> (content: String, mtime: Int64, exists: Bool) {
                lock.withLock { (content, mtime, exists) }
            }

            func write(_ text: String) -> Int64 {
                lock.withLock {
                    content = text
                    mtime += 5000
                    exists = true
                    return mtime
                }
            }

            func setContent(_ text: String) {
                lock.withLock { content = text }
            }

            func setExists(_ flag: Bool) {
                lock.withLock { exists = flag }
            }
        }

        let recorder = RecordedHTTPRequests()
        let disk = MockDiskState()

        let (session, sessionID) = MockHTTPURLProtocol.makeSession { request, body in
            recorder.record(request, body: body)
            let url = request.url!
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            let path = comps.queryItems?.first(where: { $0.name == "path" })?.value ?? ""

            let (content, mtime, exists) = disk.snapshot()

            switch comps.path {
            case "/api/fs/readdir":
                return try jsonResponse(url: url, object: [
                    "entries": [
                        ["name": "README.md", "mode": 0o100_444, "rdev": 0, "ino": 2, "size": 10],
                        ["name": "src", "mode": 0o040_755, "rdev": 0, "ino": 1, "size": 4096],
                        ["name": "linked_dir", "mode": 0o120_777, "rdev": 0, "ino": 3, "size": 4],
                    ],
                ])
            case "/api/fs/stat":
                if path == "/repo/linked_dir" {
                    return try jsonResponse(url: url, object: [
                        "mode": 0o040_755, "size": 4096, "ino": 9, "rdev": 0, "nlink": 2,
                        "uid": 0, "gid": 0, "atime_ms": 0, "mtime_ms": mtime, "ctime_ms": mtime,
                        "blksize": 4096, "blocks": 0,
                    ])
                }
                if !exists {
                    return try jsonResponse(url: url, statusCode: 404, object: [
                        "errno": "ENOENT",
                        "error": "no such file or directory",
                    ])
                }
                return try jsonResponse(url: url, object: [
                    "mode": 0o100_644,
                    "size": UInt64(content.utf8.count),
                    "ino": 42,
                    "rdev": 0,
                    "nlink": 1,
                    "uid": 501,
                    "gid": 20,
                    "atime_ms": mtime,
                    "mtime_ms": mtime,
                    "ctime_ms": mtime,
                    "blksize": 4096,
                    "blocks": 1,
                ])
            case "/api/fs/read":
                if path == "/repo/binary.bin" {
                    return bytesResponse(url: url, data: Data([0xFF, 0xFE, 0x00, 0x01]))
                }
                if !exists {
                    return try jsonResponse(url: url, statusCode: 404, object: [
                        "errno": "ENOENT",
                        "error": "no such file or directory",
                    ])
                }
                return bytesResponse(url: url, data: Data(content.utf8))
            case "/api/fs/write":
                let text = String(data: body ?? Data(), encoding: .utf8) ?? ""
                let newMtime = disk.write(text)
                return try jsonResponse(url: url, object: [
                    "written": text.utf8.count,
                    "size": text.utf8.count,
                    "mtime_ms": newMtime,
                ])
            default:
                return try jsonResponse(url: url, statusCode: 404, object: [
                    "errno": "ENOENT",
                    "error": "unknown route",
                ])
            }
        }
        defer { MockHTTPURLProtocol.unregister(sessionID: sessionID) }

        let mockWS = MockWebSocketTransport()
        let client = try SystemClient(
            url: URL(string: "wss://editor.example.com/ws")!,
            auth: AuthConfig(bearerToken: "tok-123"),
            autoReconnect: false,
            urlSession: session,
            transportFactory: { _, _ in mockWS }
        )

        // 1. readdir resolves POSIX modes, symlinks, and sorts directories first
        let listed = try await client.listDir(uri: "file:///repo")
        #expect(listed.entries.count == 3)
        #expect(listed.entries[0].name == "linked_dir")
        #expect(listed.entries[0].isDir == true)
        #expect(listed.entries[1].name == "src")
        #expect(listed.entries[1].isDir == true)
        #expect(listed.entries[2].name == "README.md")
        #expect(listed.entries[2].isDir == false)
        #expect(listed.entries[2].readonly == true)

        // 2. read fetches stat + bytes, computes SHA-256 BaseRevision
        let readRes = try await client.read(uri: "file:///repo/main.swift")
        #expect(readRes.content == "hello")
        #expect(readRes.baseRevision == BaseRevision(byteLen: 5, sha256: sha256Hex("hello")))
        #expect(readRes.metadata.modifiedUnixMs == 1_700_000_001_000)

        // 3. binary read surfaces .binaryFile protocol error
        do {
            _ = try await client.read(uri: "file:///repo/binary.bin")
            Issue.record("Expected binaryFile error")
        } catch let error as SystemClientError {
            guard case .protocolError(let proto) = error else {
                Issue.record("Expected protocolError, got \(error)")
                return
            }
            #expect(proto.code == .binaryFile)
        }

        // 4. writeCas succeeds when remote matches
        let writeOk = try await client.writeCas(
            uri: "file:///repo/main.swift",
            expectedBase: readRes.baseRevision,
            content: "hello world"
        )
        guard case .ok(_, let savedRev, let savedMeta) = writeOk else {
            Issue.record("Expected .ok write result")
            return
        }
        #expect(savedRev == BaseRevision(byteLen: 11, sha256: sha256Hex("hello world")))
        #expect(savedMeta.modifiedUnixMs == 1_700_000_006_000)

        // 5. external host modification triggers conflict before PUT /api/fs/write
        disk.setContent("external !!") // same byte length (11), different sha256!

        let conflictRes = try await client.writeCas(
            uri: "file:///repo/main.swift",
            expectedBase: savedRev,
            content: "local edit"
        )
        guard case .conflict(let conflict) = conflictRes else {
            Issue.record("Expected .conflict when host file changed")
            return
        }
        #expect(conflict.exists == true)
        #expect(conflict.expectedBase == savedRev)
        #expect(conflict.currentBase == BaseRevision(byteLen: 11, sha256: sha256Hex("external !!")))

        // 6. deleted host file triggers conflict with exists == false
        disk.setExists(false)

        let deletedConflict = try await client.writeCas(
            uri: "file:///repo/main.swift",
            expectedBase: savedRev,
            content: "recreate"
        )
        guard case .conflict(let delInfo) = deletedConflict else {
            Issue.record("Expected .conflict when host file was deleted")
            return
        }
        #expect(delInfo.exists == false)
        #expect(delInfo.currentBase == nil)

        // Verify Authorization Bearer header was applied on HTTP FS requests and zero WS calls were made
        #expect(!recorder.requests.isEmpty)
        for req in recorder.requests {
            #expect(req.headers["Authorization"] == "Bearer tok-123")
        }
        #expect(await mockWS.sentMessages.isEmpty)
    }

    @Test("listDir uses readdir target_stat and sends /api/fs/stat only for symlinks without it")
    func listDirUsesTargetStat() async throws {
        let recorder = RecordedHTTPRequests()
        let (session, sessionID) = MockHTTPURLProtocol.makeSession { request, body in
            recorder.record(request, body: body)
            let url = request.url!
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            let path = comps.queryItems?.first(where: { $0.name == "path" })?.value ?? ""

            func statObject(mode: Int, size: Int, mtime: Int) -> [String: Any] {
                [
                    "mode": mode, "size": size, "ino": 9, "rdev": 0, "nlink": 1,
                    "uid": 0, "gid": 0, "atime_ms": 0, "mtime_ms": mtime, "ctime_ms": 0,
                    "blksize": 4096, "blocks": 1,
                ]
            }
            func link(_ name: String, extra: [String: Any]) -> [String: Any] {
                ["name": name, "mode": 0o120_777, "rdev": 0, "ino": 3, "size": 7]
                    .merging(extra) { _, new in new }
            }

            if comps.path == "/api/fs/readdir" {
                return try jsonResponse(url: url, object: [
                    "entries": [
                        ["name": "a.txt", "mode": 0o100_644, "rdev": 0, "ino": 1, "size": 10],
                        link("link_broken", extra: ["link_target": "missing"]),
                        link("link_dir", extra: [
                            "link_target": "dir",
                            "target_stat": statObject(mode: 0o040_755, size: 4096, mtime: 1_000),
                        ]),
                        link("link_file", extra: [
                            "link_target": "a.txt",
                            "target_stat": statObject(mode: 0o100_444, size: 1234, mtime: 2_000),
                        ]),
                        link("link_plain", extra: [:]),
                    ],
                ])
            }
            if path == "/repo/link_plain" {
                return try jsonResponse(url: url, object: statObject(mode: 0o100_644, size: 55, mtime: 3_000))
            }
            return try jsonResponse(url: url, statusCode: 404, object: [
                "errno": "ENOENT",
                "error": "no such file or directory",
            ])
        }
        defer { MockHTTPURLProtocol.unregister(sessionID: sessionID) }

        let client = try SystemClient(
            url: URL(string: "http://127.0.0.1:3000/ws")!,
            autoReconnect: false,
            urlSession: session,
            transportFactory: { _, _ in MockWebSocketTransport() }
        )

        let listed = try await client.listDir(uri: "file:///repo")

        let statPaths = recorder.requests
            .filter { $0.path == "/api/fs/stat" }
            .compactMap { $0.queryItems["path"] }
        #expect(statPaths.sorted() == ["/repo/link_broken", "/repo/link_plain"])
        #expect(listed.entries == [
            FileMetadata(uri: "file:///repo/link_dir", byteLen: 0, modifiedUnixMs: 1_000, isDir: true),
            FileMetadata(uri: "file:///repo/a.txt", byteLen: 10, isDir: false),
            FileMetadata(uri: "file:///repo/link_broken", byteLen: 7, isDir: false),
            FileMetadata(
                uri: "file:///repo/link_file",
                byteLen: 1234,
                modifiedUnixMs: 2_000,
                isDir: false,
                readonly: true
            ),
            FileMetadata(uri: "file:///repo/link_plain", byteLen: 55, modifiedUnixMs: 3_000, isDir: false),
        ])
    }

    @Test("HTTP /api/fs/* encodes '+' in path query parameters as %2B")
    func httpFsEncodesPlusAsPercent2B() async throws {
        let recorder = RecordedHTTPRequests()
        let (session, sessionID) = MockHTTPURLProtocol.makeSession { request, body in
            recorder.record(request, body: body)
            let url = request.url!
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            if comps.path == "/api/fs/stat" {
                return try jsonResponse(url: url, object: [
                    "mode": 0o100_644,
                    "size": 2,
                    "ino": 1,
                    "rdev": 0,
                    "nlink": 1,
                    "uid": 0,
                    "gid": 0,
                    "atime_ms": 0,
                    "mtime_ms": 1_700_000_000_000,
                    "ctime_ms": 0,
                    "blksize": 4096,
                    "blocks": 1,
                ])
            }
            return bytesResponse(url: url, data: Data("ok".utf8))
        }
        defer { MockHTTPURLProtocol.unregister(sessionID: sessionID) }

        let client = try SystemClient(
            url: URL(string: "http://127.0.0.1:3000/ws")!,
            autoReconnect: false,
            urlSession: session,
            transportFactory: { _, _ in MockWebSocketTransport() }
        )

        let res = try await client.read(uri: "file:///repo/c++/main+test.cpp")
        #expect(res.content == "ok")
        #expect(recorder.requests.count == 2)
        for req in recorder.requests {
            #expect(req.queryItems["path"] == "/repo/c++/main+test.cpp")
            #expect(req.urlString.contains("c%2B%2B/main%2Btest.cpp"))
        }
    }

    @Test("Search runs rg --json over spawn_start, streams chunked output, and sends zero legacy WS methods")
    func spawnSearchStreamingAndZeroLegacyMethods() async throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let mock = MockWebSocketTransport { sentText, transport in
            guard let data = sentText.data(using: .utf8),
                  let reqEnv = try? decoder.decode(SystemRequestEnvelope.self, from: data)
            else { return }

            switch reqEnv.request {
            case .spawnStart(let start):
                #expect(start.command == "rg")
                #expect(start.args.contains("--json"))
                #expect(start.cwd == "file:///repo")
                #expect(start.closeStdin == true)

                let started = SystemResponseEnvelope(id: reqEnv.id, response: .spawnStarted(streamId: start.streamId))
                await transport.pushInbound(String(data: try! encoder.encode(started), encoding: .utf8)!)

                let line1 = #"{"type":"begin","data":{"path":{"text":"./main.swift"}}}"# + "\n"
                let line2 = #"{"type":"match","data":{"path":{"text":"./main.swift"},"lines":{"text":"let needle = 1\n"},"line_number":10,"absolute_offset":100,"submatches":[{"match":{"text":"needle"},"start":4,"end":10}]}}"# + "\n"
                let combined = line1 + line2
                let splitIdx = combined.index(combined.startIndex, offsetBy: 45)
                let chunk1 = String(combined[..<splitIdx])
                let chunk2 = String(combined[splitIdx...])

                let out1 = SystemResponseEnvelope(
                    id: nil,
                    response: .spawnOutput(SpawnOutput(
                        streamId: start.streamId,
                        isStderr: false,
                        dataB64: Data(chunk1.utf8).base64EncodedString()
                    ))
                )
                let out2 = SystemResponseEnvelope(
                    id: nil,
                    response: .spawnOutput(SpawnOutput(
                        streamId: start.streamId,
                        isStderr: false,
                        dataB64: Data(chunk2.utf8).base64EncodedString()
                    ))
                )
                let exit = SystemResponseEnvelope(
                    id: nil,
                    response: .spawnExit(SpawnExit(streamId: start.streamId, exitCode: 0, signal: nil, timedOut: false))
                )
                await transport.pushInbound(String(data: try! encoder.encode(out1), encoding: .utf8)!)
                await transport.pushInbound(String(data: try! encoder.encode(out2), encoding: .utf8)!)
                await transport.pushInbound(String(data: try! encoder.encode(exit), encoding: .utf8)!)

            default:
                Issue.record("Unexpected WS request: \(reqEnv.request)")
            }
        }

        let client = try SystemClient(
            url: URL(string: "ws://127.0.0.1:3000/ws")!,
            heartbeatInterval: .seconds(60),
            autoReconnect: false,
            transportFactory: { _, _ in mock }
        )

        try await client.connect()
        let searchRes = try await client.search(query: "needle", root: "file:///repo")
        #expect(searchRes.totalMatches == 1)
        #expect(searchRes.truncated == false)
        #expect(searchRes.matches.first == SearchMatch(
            uri: "file:///repo/main.swift",
            lineNumber: 10,
            column: 4,
            byteOffset: 100,
            lineText: "let needle = 1",
            submatches: [SearchSubmatch(start: 4, end: 10)]
        ))

        let legacyMethods: Set<String> = [
            "list", "read", "write_cas", "stat", "watch", "unwatch", "search",
            "exec", "lsp_stream_start", "lsp_stream_chunk", "lsp_stream_cancel",
            "sys.read", "sys.write_cas", "sys.list", "sys.search", "sys.watch", "sys.unwatch", "sys.exec",
        ]
        for sent in await mock.sentMessages {
            let obj = try JSONSerialization.jsonObject(with: Data(sent.utf8)) as? [String: Any]
            let method = obj?["method"] as? String ?? ""
            #expect(!legacyMethods.contains(method))
        }

        await client.disconnect()
    }

    @Test("Search surfaces rg stderr error on exit code 2 and sends spawn_kill on cancellation")
    func spawnSearchErrorsAndKillOnCancel() async throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let mock = MockWebSocketTransport { sentText, transport in
            guard let data = sentText.data(using: .utf8),
                  let reqEnv = try? decoder.decode(SystemRequestEnvelope.self, from: data)
            else { return }

            switch reqEnv.request {
            case .spawnStart(let start):
                let started = SystemResponseEnvelope(id: reqEnv.id, response: .spawnStarted(streamId: start.streamId))
                await transport.pushInbound(String(data: try! encoder.encode(started), encoding: .utf8)!)

                if start.args.contains("bad[regex") {
                    let stderrOut = SystemResponseEnvelope(
                        id: nil,
                        response: .spawnOutput(SpawnOutput(
                            streamId: start.streamId,
                            isStderr: true,
                            dataB64: Data("regex parse error\n".utf8).base64EncodedString()
                        ))
                    )
                    let exit = SystemResponseEnvelope(
                        id: nil,
                        response: .spawnExit(SpawnExit(streamId: start.streamId, exitCode: 2, signal: nil, timedOut: false))
                    )
                    await transport.pushInbound(String(data: try! encoder.encode(stderrOut), encoding: .utf8)!)
                    await transport.pushInbound(String(data: try! encoder.encode(exit), encoding: .utf8)!)
                }
            case .spawnKill(let kill):
                let ack = SystemResponseEnvelope(id: reqEnv.id, response: .spawnKillAck(streamId: kill.streamId))
                await transport.pushInbound(String(data: try! encoder.encode(ack), encoding: .utf8)!)
            default:
                break
            }
        }

        let client = try SystemClient(
            url: URL(string: "ws://127.0.0.1:3000/ws")!,
            heartbeatInterval: .seconds(60),
            autoReconnect: false,
            transportFactory: { _, _ in mock }
        )
        try await client.connect()

        // 1. Exit code 2 with stderr surfaces protocolError
        do {
            _ = try await client.search(query: "bad[regex", root: "file:///repo")
            Issue.record("Expected protocolError for rg exit code 2")
        } catch let error as SystemClientError {
            guard case .protocolError(let proto) = error else {
                Issue.record("Expected protocolError, got \(error)")
                return
            }
            #expect(proto.message.contains("regex parse error"))
        }

        // 2. Cancelling a running search sends spawn_kill
        let hangingTask = Task {
            try await client.search(query: "hang", root: "file:///repo")
        }
        try? await Task.sleep(for: .milliseconds(30))
        hangingTask.cancel()

        do {
            _ = try await hangingTask.value
            Issue.record("Expected CancellationError")
        } catch is CancellationError {
            // expected
        }

        try? await Task.sleep(for: .milliseconds(30))
        let sentMethods: [String] = try await mock.sentMessages.map { text in
            let obj = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
            return obj?["method"] as? String ?? ""
        }
        #expect(sentMethods.contains("spawn_kill"))

        await client.disconnect()
    }

    @Test("Pre-cancelled search does not send spawn_kill before spawn_start")
    func preCancelledSearchDoesNotLeakSpawnOrSendOutOfOrderKill() async throws {
        let mock = MockWebSocketTransport()
        let client = try SystemClient(
            url: URL(string: "ws://127.0.0.1:3000/ws")!,
            heartbeatInterval: .seconds(60),
            autoReconnect: false,
            transportFactory: { _, _ in mock }
        )
        try await client.connect()

        let task = Task {
            try await client.search(query: "needle", root: "file:///repo")
        }
        // Cancel immediately before spawn_start is dispatched.
        task.cancel()

        do {
            _ = try await task.value
            Issue.record("Expected CancellationError")
        } catch is CancellationError {
            // expected
        }

        try? await Task.sleep(for: .milliseconds(30))
        let sentMethods: [String] = try await mock.sentMessages.map { text in
            let obj = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
            return obj?["method"] as? String ?? ""
        }
        // Either neither was sent (cancelled pre-dispatch) or spawn_start strictly preceded spawn_kill.
        if let killIdx = sentMethods.firstIndex(of: "spawn_kill") {
            let startIdx = try #require(sentMethods.firstIndex(of: "spawn_start"))
            #expect(startIdx < killIdx)
        } else {
            #expect(!sentMethods.contains("spawn_start"))
        }

        // Also test cancelling while spawn_start is in flight inside transport.send():
        // spawn_kill must be deferred until spawn_start finishes sending.
        let sendingMock = MockWebSocketTransport()
        let sendingClient = try SystemClient(
            url: URL(string: "ws://127.0.0.1:3000/ws")!,
            heartbeatInterval: .seconds(60),
            autoReconnect: false,
            transportFactory: { _, _ in sendingMock }
        )
        try await sendingClient.connect()
        await sendingMock.setHoldNextSend(true)

        let inFlightTask = Task {
            try await sendingClient.search(query: "inflight", root: "file:///repo")
        }
        try? await Task.sleep(for: .milliseconds(20))
        inFlightTask.cancel()
        try? await Task.sleep(for: .milliseconds(20))
        await sendingMock.resumeHeldSend()

        do {
            _ = try await inFlightTask.value
            Issue.record("Expected CancellationError")
        } catch is CancellationError {
            // expected
        }

        try? await Task.sleep(for: .milliseconds(20))
        let orderedMethods: [String] = try await sendingMock.sentMessages.map { text in
            let obj = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
            return obj?["method"] as? String ?? ""
        }
        #expect(orderedMethods == ["spawn_start", "spawn_kill"])

        await sendingClient.disconnect()
        await client.disconnect()
    }

    @Test("Search truncates at maxResults and sends spawn_kill")
    func spawnSearchTruncatesAndKills() async throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let mock = MockWebSocketTransport { sentText, transport in
            guard let data = sentText.data(using: .utf8),
                  let reqEnv = try? decoder.decode(SystemRequestEnvelope.self, from: data)
            else { return }

            switch reqEnv.request {
            case .spawnStart(let start):
                let started = SystemResponseEnvelope(id: reqEnv.id, response: .spawnStarted(streamId: start.streamId))
                await transport.pushInbound(String(data: try! encoder.encode(started), encoding: .utf8)!)

                let m1 = #"{"type":"match","data":{"path":{"text":"./a.swift"},"lines":{"text":"hit 1\n"},"line_number":1,"absolute_offset":0,"submatches":[{"start":0,"end":3}]}}"# + "\n"
                let m2 = #"{"type":"match","data":{"path":{"text":"./a.swift"},"lines":{"text":"hit 2\n"},"line_number":2,"absolute_offset":6,"submatches":[{"start":0,"end":3}]}}"# + "\n"
                let m3 = #"{"type":"match","data":{"path":{"text":"./a.swift"},"lines":{"text":"hit 3\n"},"line_number":3,"absolute_offset":12,"submatches":[{"start":0,"end":3}]}}"# + "\n"
                let out = SystemResponseEnvelope(
                    id: nil,
                    response: .spawnOutput(SpawnOutput(
                        streamId: start.streamId,
                        isStderr: false,
                        dataB64: Data((m1 + m2 + m3).utf8).base64EncodedString()
                    ))
                )
                await transport.pushInbound(String(data: try! encoder.encode(out), encoding: .utf8)!)
            case .spawnKill(let kill):
                let ack = SystemResponseEnvelope(id: reqEnv.id, response: .spawnKillAck(streamId: kill.streamId))
                let exit = SystemResponseEnvelope(
                    id: nil,
                    response: .spawnExit(SpawnExit(streamId: kill.streamId, exitCode: nil, signal: 15, timedOut: false))
                )
                await transport.pushInbound(String(data: try! encoder.encode(ack), encoding: .utf8)!)
                await transport.pushInbound(String(data: try! encoder.encode(exit), encoding: .utf8)!)
            default:
                break
            }
        }

        let client = try SystemClient(
            url: URL(string: "ws://127.0.0.1:3000/ws")!,
            heartbeatInterval: .seconds(60),
            autoReconnect: false,
            transportFactory: { _, _ in mock }
        )
        try await client.connect()

        let res = try await client.search(query: "hit", root: "file:///repo", maxResults: 2)
        #expect(res.truncated == true)
        #expect(res.totalMatches == 2)
        #expect(res.matches.count == 2)

        let sentMethods: [String] = try await mock.sentMessages.map { text in
            let obj = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
            return obj?["method"] as? String ?? ""
        }
        #expect(sentMethods.contains("spawn_kill"))

        await client.disconnect()
    }

    @Test("Throws SystemClientError.protocolError when daemon responds with error on spawn_start")
    func protocolErrorSurfacing() async throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let mock = MockWebSocketTransport { sentText, transport in
            guard let data = sentText.data(using: .utf8),
                  let reqEnv = try? decoder.decode(SystemRequestEnvelope.self, from: data)
            else { return }
            let errEnv = SystemResponseEnvelope(
                id: reqEnv.id,
                response: .error(ProtocolError(code: .notFound, message: "failed to spawn 'rg'", retryable: false))
            )
            if let respData = try? encoder.encode(errEnv),
               let str = String(data: respData, encoding: .utf8)
            {
                await transport.pushInbound(str)
            }
        }

        let client = try SystemClient(
            url: URL(string: "ws://127.0.0.1:3000/ws")!,
            autoReconnect: false,
            transportFactory: { _, _ in mock }
        )
        try await client.connect()

        do {
            _ = try await client.search(query: "needle", root: "file:///repo")
            Issue.record("Expected protocolError")
        } catch let error as SystemClientError {
            #expect(error == .protocolError(ProtocolError(code: .notFound, message: "failed to spawn 'rg'", retryable: false)))
        }

        await client.disconnect()
    }

    @Test("Disconnect fails any pending in-flight requests cleanly")
    func disconnectFailsPendingRequests() async throws {
        let mock = MockWebSocketTransport()
        let client = try SystemClient(
            url: URL(string: "ws://127.0.0.1:3000/ws")!,
            autoReconnect: false,
            transportFactory: { _, _ in mock }
        )
        try await client.connect()

        let task = Task {
            try await client.search(query: "hangs", root: "file:///repo")
        }
        try? await Task.sleep(for: .milliseconds(20))
        await client.disconnect()

        do {
            _ = try await task.value
            Issue.record("Expected pending request to fail on disconnect")
        } catch let error as SystemClientError {
            if case .connectionClosed = error {
                // expected
            } else {
                Issue.record("Expected .connectionClosed, got \(error)")
            }
        }
    }

    @Test("Reconnect reschedules across multiple failed connect() attempts and closes failed transports")
    func reconnectRetriesAfterFailedAttemptsAndClosesFailedTransports() async throws {
        let state = ReconnectAttemptTracker()

        let client = try SystemClient(
            url: URL(string: "ws://127.0.0.1:3000/ws")!,
            heartbeatInterval: .seconds(60),
            autoReconnect: true,
            initialBackoff: .milliseconds(10),
            maxBackoff: .milliseconds(30),
            transportFactory: { _, _ in
                let idx = state.nextAttemptIndex()
                let err: Error? = (idx == 1 || idx == 2)
                    ? SystemClientError.connectionClosed("attempt \(idx) failed")
                    : nil
                let transport = MockWebSocketTransport(connectError: err)
                state.record(transport)
                return transport
            }
        )

        let events = await client.eventsStream()
        try await client.connect()
        #expect(state.transports.count == 1)

        await state.transports[0].failReceive(with: SystemClientError.connectionClosed("drop"))

        var connectedCount = 0
        var disconnectedCount = 0
        for await event in events {
            switch event {
            case .connected:
                connectedCount += 1
            case .disconnected:
                disconnectedCount += 1
            default:
                break
            }
            if connectedCount == 2 {
                break
            }
        }

        #expect(disconnectedCount == 1)
        #expect(connectedCount == 2)
        #expect(state.transports.count == 4)
        #expect(await state.transports[1].closeCount >= 1)
        #expect(await state.transports[2].closeCount >= 1)

        await client.disconnect()
    }
}

private final class ReconnectAttemptTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var attempt = 0
    private(set) var transports: [MockWebSocketTransport] = []

    func nextAttemptIndex() -> Int {
        lock.lock()
        defer { lock.unlock() }
        let current = attempt
        attempt += 1
        return current
    }

    func record(_ transport: MockWebSocketTransport) {
        lock.lock()
        transports.append(transport)
        lock.unlock()
    }
}
