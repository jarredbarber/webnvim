import Foundation
import Testing
@testable import WebNvimKit

private actor MockWebSocketTransport: SystemWebSocketTransport {
    private(set) var sentMessages: [String] = []
    private(set) var pingCount: Int = 0
    private var inboundQueue: [String] = []
    private var receiveContinuations: [CheckedContinuation<String, Error>] = []
    private var isClosed = false
    private let onSent: (@Sendable (String, MockWebSocketTransport) async -> Void)?

    init(onSent: (@Sendable (String, MockWebSocketTransport) async -> Void)? = nil) {
        self.onSent = onSent
    }

    func connect() async throws {}

    func send(text: String) async throws {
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
        failReceive(with: SystemClientError.connectionClosed(reason ?? "closed"))
    }
}

@Suite("SystemClient Transport and Correlation")
struct SystemClientTests {
    @Test("Builds ws and health URLs from ws, wss, http, and https inputs")
    func urlBuilding() throws {
        let fromHttp = try SystemClient.buildWebSocketURL(from: URL(string: "http://127.0.0.1:3000")!)
        #expect(fromHttp.absoluteString == "ws://127.0.0.1:3000/ws")

        let fromWss = try SystemClient.buildWebSocketURL(from: URL(string: "wss://editor.example.com/ws")!)
        #expect(fromWss.absoluteString == "wss://editor.example.com/ws")

        let healthFromWss = try SystemClient.buildHealthURL(from: URL(string: "wss://editor.example.com/ws")!)
        #expect(healthFromWss.absoluteString == "https://editor.example.com/health")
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

    @Test("Correlates list, read, writeCasConflict, streaming search, and unsolicited watch events")
    func requestCorrelationAndStreaming() async throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let mock = MockWebSocketTransport { sentText, transport in
            guard let data = sentText.data(using: .utf8),
                  let reqEnv = try? decoder.decode(SystemRequestEnvelope.self, from: data)
            else { return }

            func reply(_ response: SystemResponse) async {
                let env = SystemResponseEnvelope(id: reqEnv.id, response: response)
                if let respData = try? encoder.encode(env),
                   let respStr = String(data: respData, encoding: .utf8)
                {
                    await transport.pushInbound(respStr)
                }
            }

            switch reqEnv.request {
            case .list(let uri, _):
                let entry = FileMetadata(uri: "\(uri)/main.swift", byteLen: 12, isDir: false)
                await reply(.list(uri: uri, entries: [entry]))

            case .read(let uri):
                let rev = BaseRevision(byteLen: 5, sha256: "rev1")
                let meta = FileMetadata(uri: uri, byteLen: 5, baseRevision: rev, isDir: false)
                await reply(.read(uri: uri, content: "hello", baseRevision: rev, metadata: meta))

            case .writeCas(let uri, let expectedBase, _):
                await reply(
                    .writeCasConflict(
                        ConflictInfo(
                            uri: uri,
                            expectedBase: expectedBase,
                            currentBase: BaseRevision(byteLen: 8, sha256: "rev2"),
                            exists: true,
                            message: "modified on disk"
                        )
                    )
                )

            case .search:
                await reply(
                    .searchMatch(
                        SearchMatch(
                            uri: "file:///repo/main.swift",
                            lineNumber: 10,
                            column: 4,
                            byteOffset: 100,
                            lineText: "let needle = 1",
                            submatches: [SearchSubmatch(start: 4, end: 10)]
                        )
                    )
                )
                await reply(.searchDone(totalMatches: 1, truncated: false))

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

        let events = await client.eventsStream()
        try await client.connect()

        let listed = try await client.listDir(uri: "file:///repo")
        #expect(listed.entries.count == 1)
        #expect(listed.entries.first?.name == "main.swift")

        let read = try await client.read(uri: "file:///repo/main.swift")
        #expect(read.content == "hello")
        #expect(read.baseRevision.sha256 == "rev1")

        let writeRes = try await client.writeCas(
            uri: "file:///repo/main.swift",
            expectedBase: read.baseRevision,
            content: "edited"
        )
        if case .conflict(let conflict) = writeRes {
            #expect(conflict.currentBase?.sha256 == "rev2")
            #expect(conflict.exists == true)
        } else {
            Issue.record("Expected CAS conflict result")
        }

        let searchRes = try await client.search(query: "needle", root: "file:///repo")
        #expect(searchRes.totalMatches == 1)
        #expect(searchRes.truncated == false)
        #expect(searchRes.matches.first?.lineNumber == 10)

        // Push unsolicited watch notification
        let watchEnv = SystemResponseEnvelope(
            id: nil,
            response: .watchEvent(.removed(uri: "file:///repo/main.swift"))
        )
        let watchStr = String(data: try encoder.encode(watchEnv), encoding: .utf8)!
        await mock.pushInbound(watchStr)

        var receivedWatch = false
        for await event in events {
            if case .watchEvent(.removed(let uri)) = event {
                #expect(uri == "file:///repo/main.swift")
                receivedWatch = true
                break
            }
        }
        #expect(receivedWatch == true)

        await client.disconnect()
    }

    @Test("Throws SystemClientError.protocolError when daemon responds with error")
    func protocolErrorSurfacing() async throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let mock = MockWebSocketTransport { sentText, transport in
            guard let data = sentText.data(using: .utf8),
                  let reqEnv = try? decoder.decode(SystemRequestEnvelope.self, from: data)
            else { return }
            let errEnv = SystemResponseEnvelope(
                id: reqEnv.id,
                response: .error(ProtocolError(code: .notFound, message: "file not found", retryable: false))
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
            _ = try await client.read(uri: "file:///repo/missing.txt")
            Issue.record("Expected protocolError")
        } catch let error as SystemClientError {
            #expect(error == .protocolError(ProtocolError(code: .notFound, message: "file not found", retryable: false)))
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
            try await client.read(uri: "file:///repo/hangs.txt")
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
}
