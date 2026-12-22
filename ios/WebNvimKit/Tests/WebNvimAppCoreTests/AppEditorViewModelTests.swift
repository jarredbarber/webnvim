import Foundation
import Testing
@testable import WebNvimAppCore
@testable import WebNvimKit

private actor MockRESTClient: WebNvimRESTClientProtocol {
    var sessionsList: [SessionInfo]
    var buffersBySession: [String: [SessionBufferInfo]] = [:]
    var openedPaths: [(sessionId: String, path: String?)] = []
    var shouldFailHealth = false

    init(sessions: [SessionInfo] = []) {
        self.sessionsList = sessions
    }

    func health() async throws -> HealthResponse {
        if shouldFailHealth {
            throw WebNvimAPIError.transportError("Offline")
        }
        return HealthResponse(status: "ok", nvimPid: 100, sessionId: sessionsList.first?.id)
    }

    func listSessions() async throws -> [SessionInfo] {
        sessionsList
    }

    func createSession(_ request: CreateSessionRequest) async throws -> SessionInfo {
        let id = "session-\(sessionsList.count + 1)"
        let info = SessionInfo(
            id: id,
            title: request.title ?? "New Session",
            cwd: request.cwd ?? "/tmp",
            mode: .normal,
            pid: 123,
            cols: 80,
            rows: 24,
            pinned: request.pinned ?? false,
            active: true,
            dirty: false,
            lastActiveAt: 1000
        )
        sessionsList.append(info)
        return info
    }

    func updateSession(id: String, _ request: UpdateSessionRequest) async throws -> SessionInfo {
        guard let idx = sessionsList.firstIndex(where: { $0.id == id }) else {
            throw WebNvimAPIError.httpError(statusCode: 404, message: "Not found")
        }
        if let title = request.title {
            sessionsList[idx].title = title
        }
        if let pinned = request.pinned {
            sessionsList[idx].pinned = pinned
        }
        return sessionsList[idx]
    }

    func deleteSession(id: String) async throws {
        sessionsList.removeAll { $0.id == id }
    }

    func openInSession(sessionId: String, _ request: OpenInSessionRequest) async throws -> Bool {
        openedPaths.append((sessionId, request.path))
        return true
    }

    func listSessionBuffers(sessionId: String) async throws -> SessionBuffersResponse {
        SessionBuffersResponse(sessionId: sessionId, buffers: buffersBySession[sessionId] ?? [])
    }

    func listFiles(path: String?) async throws -> FileListResponse {
        FileListResponse(root: "/tmp", path: path ?? "", breadcrumbs: [], entries: [])
    }

    func recordedOpens() -> [(sessionId: String, path: String?)] {
        openedPaths
    }
}

private actor MockRPCTransport: WebNvimRPCTransport {
    let sessionId: String?
    private(set) var isConnected = false
    private(set) var disconnectCount = 0
    private(set) var attachedCols: Int?
    private(set) var attachedRows: Int?
    private(set) var sentInputs: [String] = []
    private(set) var resizedTo: [(Int, Int)] = []
    private var continuation: AsyncStream<RPCEvent>.Continuation?
    private let connectError: Error?
    private let attachError: Error?
    private let emitDisconnectedOnDisconnect: Bool

    init(
        sessionId: String?,
        connectError: Error? = nil,
        attachError: Error? = nil,
        emitDisconnectedOnDisconnect: Bool = true
    ) {
        self.sessionId = sessionId
        self.connectError = connectError
        self.attachError = attachError
        self.emitDisconnectedOnDisconnect = emitDisconnectedOnDisconnect
    }

    func eventsStream() -> AsyncStream<RPCEvent> {
        AsyncStream { cont in
            self.continuation = cont
        }
    }

    func connect() async throws {
        if let connectError {
            throw connectError
        }
        isConnected = true
        continuation?.yield(.connected)
    }

    func disconnect() {
        isConnected = false
        disconnectCount += 1
        if emitDisconnectedOnDisconnect {
            continuation?.yield(.disconnected("closed"))
        }
        continuation?.finish()
    }

    func attachUI(cols: Int, rows: Int, options: [String: MsgpackValue]?) async throws -> MsgpackValue {
        if let attachError {
            throw attachError
        }
        attachedCols = cols
        attachedRows = rows
        return .nil
    }

    func tryResize(cols: Int, rows: Int) async throws -> MsgpackValue {
        resizedTo.append((cols, rows))
        return .nil
    }

    func input(_ keys: String) async throws -> Int64 {
        sentInputs.append(keys)
        return Int64(keys.count)
    }

    func sendInput(_ keys: String) async throws {
        sentInputs.append(keys)
    }

    func command(_ command: String) async throws {}

    func emit(_ event: RPCEvent) {
        continuation?.yield(event)
    }

    func recordedInputs() -> [String] { sentInputs }
    func recordedResizes() -> [(Int, Int)] { resizedTo }
    func recordedDisconnectCount() -> Int { disconnectCount }
}

private final class MockRPCRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var transports: [String: MockRPCTransport] = [:]
    private(set) var factoryCallCount = 0

    func transport(for sessionId: String?) -> MockRPCTransport {
        let key = sessionId ?? "default"
        lock.lock()
        defer { lock.unlock() }
        factoryCallCount += 1
        if let existing = transports[key] {
            return existing
        }
        let created = MockRPCTransport(sessionId: sessionId)
        transports[key] = created
        return created
    }
}

@Suite("ConnectionProfile and AppEditorViewModel")
struct AppEditorViewModelTests {
    @Test("ConnectionProfile validates URL, builds CloudflareAccessAuth, and persists to UserDefaults")
    func connectionProfilePersistence() throws {
        let suiteName = "webnvim-test-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let profile = ConnectionProfile(
            serverURLString: "https://nvim.example.com",
            cfAuthorizationCookie: "jwt-token-123",
            serviceTokenClientId: "client-id",
            serviceTokenClientSecret: "client-secret"
        )
        #expect(profile.parsedBaseURL?.absoluteString == "https://nvim.example.com")
        #expect(profile.accessAuth.cfAuthorizationCookie == "jwt-token-123")
        #expect(profile.accessAuth.serviceTokenClientId == "client-id")
        #expect(profile.accessAuth.serviceTokenClientSecret == "client-secret")

        profile.save(to: defaults)
        let loaded = ConnectionProfile.load(from: defaults)
        #expect(loaded == profile)

        let invalid = ConnectionProfile(serverURLString: "not a url")
        #expect(invalid.parsedBaseURL == nil)
    }

    @Test("ViewModel connects, attaches UI, renders grid text, and tracks cursor/mode")
    @MainActor
    func connectAndRedrawFlow() async throws {
        let session1 = SessionInfo(
            id: "s1",
            title: "Main",
            cwd: "/workspace",
            mode: .normal,
            pid: 42,
            cols: 80,
            rows: 24,
            pinned: true,
            active: true,
            dirty: false,
            lastActiveAt: 10
        )
        let rest = MockRESTClient(sessions: [session1])
        let registry = MockRPCRegistry()

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "http://127.0.0.1:3000"),
            restClientFactory: { _, _ in rest },
            rpcTransportFactory: { _, _, sid in registry.transport(for: sid) }
        )

        await vm.connect()
        #expect(vm.connectionStatus == .connected)
        #expect(vm.activeSessionId == "s1")
        #expect(vm.sessions.count == 1)
        #expect(registry.factoryCallCount == 1)

        let rpc = registry.transport(for: "s1")

        // Drive redraw notification: grid_resize + grid_line + grid_cursor_goto + mode_change + flush
        await rpc.emit(.notification(
            method: WebNvimProtocol.redrawMethod,
            params: [
                .array([.string("grid_resize"), .array([.uint(1), .uint(40), .uint(10)])]),
                .array([
                    .string("grid_line"),
                    .array([
                        .uint(1),
                        .uint(0),
                        .uint(0),
                        .array([
                            .array([.string("h")]),
                            .array([.string("e")]),
                            .array([.string("l")]),
                            .array([.string("l")]),
                            .array([.string("o")]),
                        ]),
                    ]),
                ]),
                .array([.string("grid_cursor_goto"), .array([.uint(1), .uint(0), .uint(5)])]),
                .array([.string("mode_change"), .array([.string("insert"), .uint(1)])]),
                .array([.string("flush")]),
            ]
        ))

        // Yield briefly for event stream consumption
        try await Task.sleep(for: .milliseconds(30))

        #expect(vm.renderedText == "hello")
        #expect(vm.cursorOffset == 5)
        #expect(vm.accessoryBar.modeName == "insert")
        #expect(vm.accessoryBar.modeGroup == .insert)
        #expect(vm.modeBadgeText == "INSERT")
    }

    @Test("ViewModel routes hardware, text, and accessory input through KeyEncoder and consumes sticky Ctrl")
    @MainActor
    func inputRoutingAndStickyCtrl() async throws {
        let session = SessionInfo(
            id: "s1",
            title: "Main",
            cwd: "/workspace",
            mode: .normal,
            pid: 42,
            cols: 80,
            rows: 24,
            pinned: false,
            active: true,
            dirty: false,
            lastActiveAt: 10
        )
        let rest = MockRESTClient(sessions: [session])
        let rpc = MockRPCTransport(sessionId: "s1")

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "http://127.0.0.1:3000"),
            restClientFactory: { _, _ in rest },
            rpcTransportFactory: { _, _, _ in rpc }
        )
        await vm.connect()

        let ctrlItem = try #require(vm.accessoryBar.items.first { $0.label == "Ctrl" })
        await vm.handleAccessoryTap(ctrlItem)
        #expect(vm.accessoryBar.sticky.ctrl)

        await vm.handleTextInput("c")
        #expect(!vm.accessoryBar.sticky.ctrl)

        await vm.handleHardwareKey(HardwareKeyCommand(key: .escape))
        await vm.handleBackspace()
        await vm.resize(cols: 120, rows: 40)

        let inputs = await rpc.recordedInputs()
        #expect(inputs == ["<C-c>", "<Esc>", "<BS>"])
        let resizes = await rpc.recordedResizes()
        #expect(resizes.last?.0 == 120 && resizes.last?.1 == 40)
    }

    @Test("ViewModel session CRUD and switching updates active session and transport")
    @MainActor
    func sessionManagement() async throws {
        let s1 = SessionInfo(
            id: "s1",
            title: "First",
            cwd: "/workspace",
            mode: .normal,
            pid: 1,
            cols: 80,
            rows: 24,
            pinned: false,
            active: true,
            dirty: false,
            lastActiveAt: 1
        )
        let rest = MockRESTClient(sessions: [s1])
        let registry = MockRPCRegistry()

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "http://127.0.0.1:3000"),
            restClientFactory: { _, _ in rest },
            rpcTransportFactory: { _, _, sid in registry.transport(for: sid) }
        )

        await vm.connect()
        #expect(vm.activeSessionId == "s1")

        await vm.createSession(title: "Second", pinned: true, switchToNew: true)
        #expect(vm.sessions.count == 2)
        #expect(vm.activeSessionId == "session-2")

        await vm.renameSession(id: "s1", title: "Renamed")
        #expect(vm.sessions.first(where: { $0.id == "s1" })?.title == "Renamed")

        await vm.togglePinSession(id: "s1")
        #expect(vm.sessions.first(where: { $0.id == "s1" })?.pinned == true)

        await vm.switchSession(id: "s1")
        #expect(vm.activeSessionId == "s1")

        await vm.deleteSession(id: "session-2")
        #expect(vm.sessions.count == 1)
    }

    @Test("Invalid URL sets failed status and error banner")
    @MainActor
    func invalidURLFailsGracefully() async {
        let vm = AppEditorViewModel(profile: ConnectionProfile(serverURLString: ":::invalid"))
        await vm.connect()
        #expect(!vm.connectionStatus.isConnected)
        #expect(vm.errorBanner != nil)
        vm.dismissError()
        #expect(vm.errorBanner == nil)
    }

    @Test("Failed attachRPCSession disconnects transport, cancels stream, and keeps failed status")
    @MainActor
    func failedAttachCleansUpTransportAndKeepsFailedStatus() async throws {
        let session = SessionInfo(
            id: "s1",
            title: "Main",
            cwd: "/workspace",
            mode: .normal,
            pid: 42,
            cols: 80,
            rows: 24,
            pinned: false,
            active: true,
            dirty: false,
            lastActiveAt: 10
        )
        let rest = MockRESTClient(sessions: [session])
        let failingRPC = MockRPCTransport(
            sessionId: "s1",
            attachError: WebNvimRPCError.connectionClosed("attach failed")
        )

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "http://127.0.0.1:3000"),
            restClientFactory: { _, _ in rest },
            rpcTransportFactory: { _, _, _ in failingRPC }
        )

        await vm.connect()

        // Allow any late async stream task yield to process before asserting status
        await failingRPC.emit(.disconnected("reconnect backoff"))
        try await Task.sleep(for: .milliseconds(30))

        let disconnectCount = await failingRPC.recordedDisconnectCount()
        #expect(disconnectCount == 1)
        if case .failed = vm.connectionStatus {
            // Expected
        } else {
            Issue.record("Expected failed status, got \(vm.connectionStatus)")
        }
        #expect(vm.errorBanner != nil)
    }
}
