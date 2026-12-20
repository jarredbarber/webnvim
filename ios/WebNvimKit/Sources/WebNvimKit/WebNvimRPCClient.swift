import Foundation

public enum WebNvimRPCError: Error, LocalizedError, Sendable {
    case invalidURL(String)
    case notConnected
    case rpcError(MsgpackValue)
    case timeout(method: String)
    case connectionClosed(String)

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let url):
            return "Invalid WebSocket URL: \(url)"
        case .notConnected:
            return "WebSocket RPC client is not connected"
        case .rpcError(let value):
            return "Neovim RPC error: \(value)"
        case .timeout(let method):
            return "Timed out waiting for RPC response to \(method)"
        case .connectionClosed(let reason):
            return "WebSocket RPC connection closed: \(reason)"
        }
    }
}

public enum RPCEvent: Sendable {
    case connected
    case disconnected(String?)
    case notification(method: String, params: [MsgpackValue])
    case request(msgid: UInt64, method: String, params: [MsgpackValue])
}

/// Binary Msgpack-RPC WebSocket client for `webnvim-daemon` (`/ws` or `/ws/session/{id}`).
public actor WebNvimRPCClient {
    public let url: URL
    public let auth: CloudflareAccessAuth
    public let heartbeatInterval: Duration
    public let autoReconnect: Bool
    public let initialBackoff: Duration
    public let maxBackoff: Duration

    private var urlSession: URLSession?
    private var delegateBridge: WebSocketDelegateBridge?
    private var task: URLSessionWebSocketTask?
    private var connectionGeneration: UInt64 = 0
    private var nextMsgId: UInt64 = 1
    private var pendingRequests: [UInt64: CheckedContinuation<MsgpackValue, Error>] = [:]
    private var connectContinuation: CheckedContinuation<Void, Error>?
    private var streamBuffer = MsgpackStreamBuffer()
    private var receiveTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var reconnectAttempt = 0
    private var intentionalClose = false
    private var isOpen = false
    private var eventContinuations: [UUID: AsyncStream<RPCEvent>.Continuation] = [:]

    public init(
        url: URL,
        auth: CloudflareAccessAuth = CloudflareAccessAuth(),
        heartbeatInterval: Duration = .seconds(Int64(WebNvimProtocol.defaultWsHeartbeatSecs)),
        autoReconnect: Bool = true,
        initialBackoff: Duration = .milliseconds(250),
        maxBackoff: Duration = .seconds(15)
    ) {
        self.url = url
        self.auth = auth
        self.heartbeatInterval = heartbeatInterval
        self.autoReconnect = autoReconnect
        self.initialBackoff = initialBackoff
        self.maxBackoff = maxBackoff
    }

    public static func buildWebSocketURL(baseURL: URL, sessionId: String? = nil) throws -> URL {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw WebNvimRPCError.invalidURL(baseURL.absoluteString)
        }
        switch components.scheme?.lowercased() {
        case "https":
            components.scheme = "wss"
        case "http":
            components.scheme = "ws"
        case "ws", "wss":
            break
        default:
            throw WebNvimRPCError.invalidURL(baseURL.absoluteString)
        }

        let basePath = components.path == "/" ? "" : components.path
        let route = if let sessionId, !sessionId.isEmpty {
            WebNvimProtocol.wsSessionRoute(id: sessionId)
        } else {
            WebNvimProtocol.wsRoute
        }
        components.percentEncodedPath = basePath + route
        guard let wsURL = components.url else {
            throw WebNvimRPCError.invalidURL(baseURL.absoluteString)
        }
        return wsURL
    }

    public static func buildWebSocketRequest(url: URL, auth: CloudflareAccessAuth) -> URLRequest {
        var request = URLRequest(url: url)
        auth.apply(to: &request)
        return request
    }

    public func eventsStream() -> AsyncStream<RPCEvent> {
        let id = UUID()
        return AsyncStream { continuation in
            eventContinuations[id] = continuation
            continuation.onTermination = { [weak self] _ in
                Task { await self?.removeEventContinuation(id: id) }
            }
        }
    }

    private func removeEventContinuation(id: UUID) {
        eventContinuations.removeValue(forKey: id)
    }

    private func emit(_ event: RPCEvent) {
        for continuation in eventContinuations.values {
            continuation.yield(event)
        }
    }

    public var connected: Bool {
        isOpen
    }

    public func connect() async throws {
        intentionalClose = false
        reconnectTask?.cancel()
        reconnectTask = nil

        if isOpen {
            return
        }

        try await openSocket()
    }

    public func disconnect() {
        intentionalClose = true
        reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil
        teardownCurrentSocket(closeCode: .normalClosure, reason: "Client disconnected")
        for continuation in eventContinuations.values {
            continuation.finish()
        }
        eventContinuations.removeAll()
    }

    public func sendRequest(
        method: String,
        params: [MsgpackValue] = [],
        timeout: Duration = .seconds(10)
    ) async throws -> MsgpackValue {
        guard isOpen, let task else {
            throw WebNvimRPCError.notConnected
        }

        let msgid = nextMsgId
        nextMsgId &+= 1
        let payload = try MsgpackRPCCodec.encode(.request(msgid: msgid, method: method, params: params))

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                pendingRequests[msgid] = continuation

                Task {
                    do {
                        try await task.send(.data(payload))
                    } catch {
                        self.failPendingRequest(msgid: msgid, error: error)
                    }
                }

                Task {
                    try? await Task.sleep(for: timeout)
                    self.failPendingRequest(msgid: msgid, error: WebNvimRPCError.timeout(method: method))
                }
            }
        } onCancel: {
            Task { await self.failPendingRequest(msgid: msgid, error: CancellationError()) }
        }
    }

    public func sendNotification(method: String, params: [MsgpackValue] = []) async throws {
        guard isOpen, let task else {
            throw WebNvimRPCError.notConnected
        }
        let payload = try MsgpackRPCCodec.encode(.notification(method: method, params: params))
        try await task.send(.data(payload))
    }

    public func sendResponse(
        msgid: UInt64,
        error: MsgpackValue = .nil,
        result: MsgpackValue = .nil
    ) async throws {
        guard isOpen, let task else {
            throw WebNvimRPCError.notConnected
        }
        let payload = try MsgpackRPCCodec.encode(.response(msgid: msgid, error: error, result: result))
        try await task.send(.data(payload))
    }

    // MARK: - Neovim Typed Helpers

    @discardableResult
    public func attachUI(
        cols: Int = Int(WebNvimProtocol.defaultCols),
        rows: Int = Int(WebNvimProtocol.defaultRows),
        options: [String: MsgpackValue]? = nil
    ) async throws -> MsgpackValue {
        let resolvedOpts = options ?? [
            "ext_linegrid": .bool(true),
            "ext_multigrid": .bool(true),
            "rgb": .bool(true),
        ]
        var optionMap: [MsgpackValue: MsgpackValue] = [:]
        for (k, v) in resolvedOpts {
            optionMap[.string(k)] = v
        }
        return try await sendRequest(
            method: WebNvimProtocol.nvimUiAttach,
            params: [.int(Int64(cols)), .int(Int64(rows)), .map(optionMap)]
        )
    }

    @discardableResult
    public func detachUI() async throws -> MsgpackValue {
        try await sendRequest(method: WebNvimProtocol.nvimUiDetach, params: [])
    }

    @discardableResult
    public func tryResize(cols: Int, rows: Int) async throws -> MsgpackValue {
        try await sendRequest(
            method: WebNvimProtocol.nvimUiTryResize,
            params: [.int(Int64(cols)), .int(Int64(rows))]
        )
    }

    @discardableResult
    public func input(_ keys: String) async throws -> Int64 {
        let result = try await sendRequest(method: WebNvimProtocol.nvimInput, params: [.string(keys)])
        return result.intValue ?? 0
    }

    public func sendInput(_ keys: String) async throws {
        try await sendNotification(method: WebNvimProtocol.nvimInput, params: [.string(keys)])
    }

    public func sendMouseInput(
        button: String,
        action: String,
        modifier: String,
        grid: Int,
        row: Int,
        col: Int
    ) async throws {
        try await sendNotification(
            method: WebNvimProtocol.nvimInputMouse,
            params: [
                .string(button),
                .string(action),
                .string(modifier),
                .int(Int64(grid)),
                .int(Int64(row)),
                .int(Int64(col)),
            ]
        )
    }

    public func command(_ command: String) async throws {
        _ = try await sendRequest(method: WebNvimProtocol.nvimCommand, params: [.string(command)])
    }

    public func eval(_ expr: String) async throws -> MsgpackValue {
        try await sendRequest(method: WebNvimProtocol.nvimEval, params: [.string(expr)])
    }

    public func execLua(_ code: String, args: [MsgpackValue] = []) async throws -> MsgpackValue {
        try await sendRequest(method: WebNvimProtocol.nvimExecLua, params: [.string(code), .array(args)])
    }

    public func getMode() async throws -> (mode: String, blocking: Bool) {
        let val = try await sendRequest(method: WebNvimProtocol.nvimGetMode, params: [])
        let mode = val["mode"]?.stringValue ?? "n"
        let blocking = val["blocking"]?.boolValue ?? false
        return (mode, blocking)
    }

    public func attachBuffer(
        _ buffer: MsgpackValue = .int(0),
        sendInitial: Bool = true,
        opts: [String: MsgpackValue] = [:]
    ) async throws -> Bool {
        var optsMap: [MsgpackValue: MsgpackValue] = [:]
        for (k, v) in opts {
            optsMap[.string(k)] = v
        }
        let val = try await sendRequest(
            method: WebNvimProtocol.nvimBufAttach,
            params: [buffer, .bool(sendInitial), .map(optsMap)]
        )
        return val.boolValue ?? false
    }

    public func detachBuffer(_ buffer: MsgpackValue = .int(0)) async throws -> Bool {
        let val = try await sendRequest(method: WebNvimProtocol.nvimBufDetach, params: [buffer])
        return val.boolValue ?? false
    }

    public func getBufferLines(
        _ buffer: MsgpackValue = .int(0),
        start: Int64 = 0,
        end: Int64 = -1,
        strictIndexing: Bool = false
    ) async throws -> [String] {
        let val = try await sendRequest(
            method: WebNvimProtocol.nvimBufGetLines,
            params: [buffer, .int(start), .int(end), .bool(strictIndexing)]
        )
        return (val.arrayValue ?? []).map { $0.stringValue ?? "" }
    }

    public func setBufferLines(
        _ buffer: MsgpackValue = .int(0),
        start: Int64,
        end: Int64,
        strictIndexing: Bool = false,
        replacement: [String]
    ) async throws {
        _ = try await sendRequest(
            method: WebNvimProtocol.nvimBufSetLines,
            params: [
                buffer,
                .int(start),
                .int(end),
                .bool(strictIndexing),
                .array(replacement.map { .string($0) }),
            ]
        )
    }

    // MARK: - Socket Lifecycle

    private func openSocket() async throws {
        teardownCurrentSocket(closeCode: .goingAway, reason: "Replacing connection")

        connectionGeneration &+= 1
        let gen = connectionGeneration

        let bridge = WebSocketDelegateBridge(
            onOpen: { [weak self] in
                Task { await self?.handleOpen(generation: gen) }
            },
            onClose: { [weak self] _, reasonData in
                let reason = reasonData.flatMap { String(data: $0, encoding: .utf8) }
                Task { await self?.handleDisconnect(generation: gen, reason: reason) }
            },
            onComplete: { [weak self] error in
                Task { await self?.handleDisconnect(generation: gen, reason: error?.localizedDescription) }
            }
        )

        let config = URLSessionConfiguration.default
        let session = URLSession(configuration: config, delegate: bridge, delegateQueue: nil)
        let request = Self.buildWebSocketRequest(url: url, auth: auth)
        let wsTask = session.webSocketTask(with: request)
        wsTask.maximumMessageSize = 32 * 1024 * 1024

        self.delegateBridge = bridge
        self.urlSession = session
        self.task = wsTask
        self.streamBuffer.clear()

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            self.connectContinuation = continuation
            wsTask.resume()
        }
    }

    private func handleOpen(generation: UInt64) {
        guard generation == connectionGeneration else { return }
        isOpen = true
        reconnectAttempt = 0
        if let cont = connectContinuation {
            connectContinuation = nil
            cont.resume()
        }
        startReceiveLoop(generation: generation)
        startHeartbeatLoop(generation: generation)
        emit(.connected)
    }

    private func handleDisconnect(generation: UInt64, reason: String?) {
        guard generation == connectionGeneration else { return }
        let wasOpen = isOpen
        isOpen = false
        heartbeatTask?.cancel()
        heartbeatTask = nil
        receiveTask?.cancel()
        receiveTask = nil

        let error = WebNvimRPCError.connectionClosed(reason ?? "disconnected")
        if let cont = connectContinuation {
            connectContinuation = nil
            cont.resume(throwing: error)
        }
        failAllPending(error: error)

        task = nil
        urlSession?.invalidateAndCancel()
        urlSession = nil
        delegateBridge = nil

        if wasOpen {
            emit(.disconnected(reason))
        }

        if !intentionalClose && autoReconnect {
            scheduleReconnect()
        }
    }

    private func startReceiveLoop(generation: UInt64) {
        receiveTask?.cancel()
        guard let wsTask = task else { return }
        receiveTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    let message = try await wsTask.receive()
                    guard let self else { return }
                    switch message {
                    case .data(let data):
                        try await self.handleBinaryMessage(data, generation: generation)
                    case .string:
                        break
                    @unknown default:
                        break
                    }
                } catch {
                    await self?.handleDisconnect(generation: generation, reason: error.localizedDescription)
                    return
                }
            }
        }
    }

    private func handleBinaryMessage(_ data: Data, generation: UInt64) throws {
        guard generation == connectionGeneration else { return }
        streamBuffer.append(data)
        let frames = try streamBuffer.drainFrames()
        for rawFrame in frames {
            let frame = try MsgpackRPCCodec.decode(rawFrame)
            switch frame {
            case .response(let msgid, let error, let result):
                if let cont = pendingRequests.removeValue(forKey: msgid) {
                    if !error.isNil {
                        cont.resume(throwing: WebNvimRPCError.rpcError(error))
                    } else {
                        cont.resume(returning: result)
                    }
                }
            case .notification(let method, let params):
                emit(.notification(method: method, params: params))
            case .request(let msgid, let method, let params):
                emit(.request(msgid: msgid, method: method, params: params))
            }
        }
    }

    private func startHeartbeatLoop(generation: UInt64) {
        heartbeatTask?.cancel()
        let interval = heartbeatInterval
        heartbeatTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                if Task.isCancelled { return }
                guard let self else { return }
                await self.sendPing(generation: generation)
            }
        }
    }

    private func sendPing(generation: UInt64) {
        guard generation == connectionGeneration, isOpen, let wsTask = task else { return }
        wsTask.sendPing { [weak self] error in
            if let error {
                Task { await self?.handleDisconnect(generation: generation, reason: "Ping failed: \(error.localizedDescription)") }
            }
        }
    }

    private func scheduleReconnect() {
        guard reconnectTask == nil, !intentionalClose else { return }
        let attempt = reconnectAttempt
        reconnectAttempt += 1

        let initialNs = durationNanoseconds(initialBackoff)
        let maxNs = max(initialNs, durationNanoseconds(maxBackoff))
        let multiplier = pow(2.0, Double(min(attempt, 16)))
        let delayNs = min(maxNs, UInt64(Double(initialNs) * multiplier))

        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delayNs)
            guard let self, !Task.isCancelled else { return }
            await self.performScheduledReconnect()
        }
    }

    private func performScheduledReconnect() {
        reconnectTask = nil
        guard !intentionalClose, !isOpen else { return }
        Task {
            try? await self.openSocket()
        }
    }

    private func durationNanoseconds(_ duration: Duration) -> UInt64 {
        let comps = duration.components
        let secsNs = UInt64(max(0, comps.seconds)) * 1_000_000_000
        let attoNs = UInt64(max(0, comps.attoseconds)) / 1_000_000_000
        return secsNs + attoNs
    }

    private func teardownCurrentSocket(closeCode: URLSessionWebSocketTask.CloseCode, reason: String) {
        connectionGeneration &+= 1
        isOpen = false
        heartbeatTask?.cancel()
        heartbeatTask = nil
        receiveTask?.cancel()
        receiveTask = nil

        let error = WebNvimRPCError.connectionClosed(reason)
        if let cont = connectContinuation {
            connectContinuation = nil
            cont.resume(throwing: error)
        }
        failAllPending(error: error)

        task?.cancel(with: closeCode, reason: reason.data(using: .utf8))
        task = nil
        urlSession?.invalidateAndCancel()
        urlSession = nil
        delegateBridge = nil
        streamBuffer.clear()
    }

    private func failPendingRequest(msgid: UInt64, error: Error) {
        if let cont = pendingRequests.removeValue(forKey: msgid) {
            cont.resume(throwing: error)
        }
    }

    private func failAllPending(error: Error) {
        let pending = pendingRequests
        pendingRequests.removeAll()
        for (_, cont) in pending {
            cont.resume(throwing: error)
        }
    }
}

private final class WebSocketDelegateBridge: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let onOpen: @Sendable () -> Void
    private let onClose: @Sendable (URLSessionWebSocketTask.CloseCode, Data?) -> Void
    private let onComplete: @Sendable (Error?) -> Void

    init(
        onOpen: @escaping @Sendable () -> Void,
        onClose: @escaping @Sendable (URLSessionWebSocketTask.CloseCode, Data?) -> Void,
        onComplete: @escaping @Sendable (Error?) -> Void
    ) {
        self.onOpen = onOpen
        self.onClose = onClose
        self.onComplete = onComplete
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        onOpen()
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        onClose(closeCode, reason)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: (any Error)?
    ) {
        onComplete(error)
    }
}
