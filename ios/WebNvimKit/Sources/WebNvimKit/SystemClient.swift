import Foundation

/// Errors raised by `SystemClient` transport or `webnvim-daemon` protocol responses.
public enum SystemClientError: Error, LocalizedError, Sendable, Equatable {
    case invalidURL(String)
    case notConnected
    case protocolError(ProtocolError)
    case unexpectedResponse(String)
    case timeout(method: String)
    case connectionClosed(String)
    case httpError(statusCode: Int, message: String)

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let url):
            return "Invalid daemon URL: \(url)"
        case .notConnected:
            return "Not connected to webnvim-daemon"
        case .protocolError(let err):
            return err.message
        case .unexpectedResponse(let detail):
            return "Unexpected daemon response: \(detail)"
        case .timeout(let method):
            return "Timed out waiting for response to \(method)"
        case .connectionClosed(let reason):
            return "WebSocket connection closed: \(reason)"
        case .httpError(let statusCode, let message):
            return "HTTP \(statusCode): \(message)"
        }
    }
}

public struct ReadResult: Sendable, Equatable {
    public var uri: String
    public var content: String
    public var baseRevision: BaseRevision
    public var metadata: FileMetadata

    public init(uri: String, content: String, baseRevision: BaseRevision, metadata: FileMetadata) {
        self.uri = uri
        self.content = content
        self.baseRevision = baseRevision
        self.metadata = metadata
    }
}

public enum WriteCasResult: Sendable, Equatable {
    case ok(uri: String, baseRevision: BaseRevision, metadata: FileMetadata)
    case conflict(ConflictInfo)
}

public struct ListDirResult: Sendable, Equatable {
    public var uri: String
    public var entries: [FileMetadata]

    public init(uri: String, entries: [FileMetadata]) {
        self.uri = uri
        self.entries = entries
    }
}

public struct SearchResponse: Sendable, Equatable {
    public var matches: [SearchMatch]
    public var totalMatches: UInt64
    public var truncated: Bool

    public init(matches: [SearchMatch], totalMatches: UInt64, truncated: Bool) {
        self.matches = matches
        self.totalMatches = totalMatches
        self.truncated = truncated
    }
}

public enum SystemClientEvent: Sendable, Equatable {
    case connected
    case disconnected(String?)
    case watchEvent(WatchEvent)
    case protocolError(ProtocolError)
}

/// Abstract WebSocket transport used by `SystemClient` (live `URLSessionWebSocketTask` or test mock).
public protocol SystemWebSocketTransport: Sendable {
    func connect() async throws
    func send(text: String) async throws
    func receive() async throws -> String
    func sendPing() async throws
    func close(code: URLSessionWebSocketTask.CloseCode, reason: String?) async
}

/// JSON-RPC 2.0 WebSocket client talking directly to `webnvim-daemon` `/ws`.
public actor SystemClient {
    public typealias TransportFactory = @Sendable (_ url: URL, _ auth: AuthConfig) -> any SystemWebSocketTransport

    public let baseURL: URL
    public let wsURL: URL
    public let healthURL: URL
    public let auth: AuthConfig
    public let heartbeatInterval: Duration
    public let autoReconnect: Bool
    public let initialBackoff: Duration
    public let maxBackoff: Duration

    private let transportFactory: TransportFactory
    private let urlSession: URLSession
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private var transport: (any SystemWebSocketTransport)?
    private var connectionGeneration: UInt64 = 0
    private var nextRequestId: UInt64 = 1
    private var pendingRequests: [RequestId: PendingRequest] = [:]
    private var timeoutTasks: [RequestId: Task<Void, Never>] = [:]
    private var receiveTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var reconnectAttempt = 0
    private var intentionalClose = false
    private var isOpen = false
    private var eventContinuations: [UUID: AsyncStream<SystemClientEvent>.Continuation] = [:]

    private enum PendingRequest {
        case single(CheckedContinuation<SystemResponse, Error>)
        case search(matches: [SearchMatch], continuation: CheckedContinuation<SearchResponse, Error>)

        func fail(with error: Error) {
            switch self {
            case .single(let cont):
                cont.resume(throwing: error)
            case .search(_, let cont):
                cont.resume(throwing: error)
            }
        }
    }

    public init(
        url: URL,
        auth: AuthConfig = AuthConfig(),
        heartbeatInterval: Duration = .seconds(Int64(SystemProtocolConstants.defaultWsHeartbeatSecs)),
        autoReconnect: Bool = true,
        initialBackoff: Duration = .milliseconds(250),
        maxBackoff: Duration = .seconds(15),
        urlSession: URLSession = .shared,
        transportFactory: TransportFactory? = nil
    ) throws {
        self.baseURL = url
        self.wsURL = try Self.buildWebSocketURL(from: url)
        self.healthURL = try Self.buildHealthURL(from: url)
        self.auth = auth
        self.heartbeatInterval = heartbeatInterval
        self.autoReconnect = autoReconnect
        self.initialBackoff = initialBackoff
        self.maxBackoff = maxBackoff
        self.urlSession = urlSession
        self.transportFactory = transportFactory ?? { wsURL, auth in
            URLSessionSystemWebSocketTransport(url: wsURL, auth: auth)
        }
    }

    public static func buildWebSocketURL(from inputURL: URL) throws -> URL {
        guard var components = URLComponents(url: inputURL, resolvingAgainstBaseURL: false) else {
            throw SystemClientError.invalidURL(inputURL.absoluteString)
        }
        switch components.scheme?.lowercased() {
        case "https":
            components.scheme = "wss"
        case "http":
            components.scheme = "ws"
        case "ws", "wss":
            break
        default:
            throw SystemClientError.invalidURL(inputURL.absoluteString)
        }

        guard let host = components.host, !host.isEmpty else {
            throw SystemClientError.invalidURL(inputURL.absoluteString)
        }

        var path = components.percentEncodedPath
        if path == "/" {
            path = ""
        }
        if !path.hasSuffix(SystemProtocolConstants.wsRoute) {
            path += SystemProtocolConstants.wsRoute
        }
        components.percentEncodedPath = path

        guard let built = components.url else {
            throw SystemClientError.invalidURL(inputURL.absoluteString)
        }
        return built
    }

    public static func buildHealthURL(from inputURL: URL) throws -> URL {
        guard var components = URLComponents(url: inputURL, resolvingAgainstBaseURL: false) else {
            throw SystemClientError.invalidURL(inputURL.absoluteString)
        }
        switch components.scheme?.lowercased() {
        case "wss":
            components.scheme = "https"
        case "ws":
            components.scheme = "http"
        case "http", "https":
            break
        default:
            throw SystemClientError.invalidURL(inputURL.absoluteString)
        }

        guard let host = components.host, !host.isEmpty else {
            throw SystemClientError.invalidURL(inputURL.absoluteString)
        }

        var path = components.percentEncodedPath
        if path.hasSuffix(SystemProtocolConstants.wsRoute) {
            path.removeLast(SystemProtocolConstants.wsRoute.count)
        }
        if path == "/" {
            path = ""
        }
        if !path.hasSuffix(SystemProtocolConstants.healthRoute) {
            path += SystemProtocolConstants.healthRoute
        }
        components.percentEncodedPath = path

        guard let built = components.url else {
            throw SystemClientError.invalidURL(inputURL.absoluteString)
        }
        return built
    }

    public var connected: Bool {
        isOpen
    }

    public func eventsStream() -> AsyncStream<SystemClientEvent> {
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

    private func emit(_ event: SystemClientEvent) {
        for continuation in eventContinuations.values {
            continuation.yield(event)
        }
    }

    public func fetchHealth() async throws -> DaemonHealthResponse {
        var request = URLRequest(url: healthURL)
        request.httpMethod = "GET"
        request.timeoutInterval = 10
        auth.apply(to: &request)

        let (data, response) = try await urlSession.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw SystemClientError.unexpectedResponse("Non-HTTP response from /health")
        }
        guard (200..<300).contains(http.statusCode) else {
            let body = String(data: data, encoding: .utf8) ?? ""
            throw SystemClientError.httpError(statusCode: http.statusCode, message: body)
        }
        return try decoder.decode(DaemonHealthResponse.self, from: data)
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

    public func disconnect() async {
        intentionalClose = true
        reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil
        await teardownCurrentSocket(code: .normalClosure, reason: "Client disconnected")
        for continuation in eventContinuations.values {
            continuation.finish()
        }
        eventContinuations.removeAll()
    }

    // MARK: - Typed System Operations

    public func stat(uri: String) async throws -> FileMetadata {
        let response = try await sendSingleRequest(.stat(uri: uri), methodName: "stat")
        guard case .stat(let meta) = response else {
            throw SystemClientError.unexpectedResponse("Expected stat response, got \(response)")
        }
        return meta
    }

    public func read(uri: String) async throws -> ReadResult {
        let response = try await sendSingleRequest(.read(uri: uri), methodName: "read")
        guard case .read(let respUri, let content, let baseRevision, let metadata) = response else {
            throw SystemClientError.unexpectedResponse("Expected read response, got \(response)")
        }
        return ReadResult(uri: respUri, content: content, baseRevision: baseRevision, metadata: metadata)
    }

    public func writeCas(
        uri: String,
        expectedBase: BaseRevision?,
        content: String
    ) async throws -> WriteCasResult {
        let response = try await sendSingleRequest(
            .writeCas(uri: uri, expectedBase: expectedBase, content: content),
            methodName: "write_cas"
        )
        switch response {
        case .writeCasOk(let respUri, let baseRevision, let metadata):
            return .ok(uri: respUri, baseRevision: baseRevision, metadata: metadata)
        case .writeCasConflict(let info):
            return .conflict(info)
        default:
            throw SystemClientError.unexpectedResponse("Expected write_cas response, got \(response)")
        }
    }

    public func listDir(uri: String, recursive: Bool = false) async throws -> ListDirResult {
        let response = try await sendSingleRequest(
            .list(uri: uri, recursive: recursive),
            methodName: "list"
        )
        guard case .list(let respUri, let entries) = response else {
            throw SystemClientError.unexpectedResponse("Expected list response, got \(response)")
        }
        return ListDirResult(uri: respUri, entries: entries)
    }

    public func rename(from: String, to: String) async throws -> (from: String, to: String) {
        let response = try await sendSingleRequest(.rename(from: from, to: to), methodName: "rename")
        guard case .renameOk(let respFrom, let respTo) = response else {
            throw SystemClientError.unexpectedResponse("Expected rename_ok response, got \(response)")
        }
        return (respFrom, respTo)
    }

    public func remove(uri: String) async throws -> String {
        let response = try await sendSingleRequest(.remove(uri: uri), methodName: "remove")
        guard case .removeOk(let respUri) = response else {
            throw SystemClientError.unexpectedResponse("Expected remove_ok response, got \(response)")
        }
        return respUri
    }

    @discardableResult
    public func watch(uri: String, recursive: Bool = true) async throws -> String {
        let response = try await sendSingleRequest(
            .watch(uri: uri, recursive: recursive),
            methodName: "watch"
        )
        guard case .watchAck(let respUri) = response else {
            throw SystemClientError.unexpectedResponse("Expected watch_ack response, got \(response)")
        }
        return respUri
    }

    @discardableResult
    public func unwatch(uri: String) async throws -> String {
        let response = try await sendSingleRequest(.unwatch(uri: uri), methodName: "unwatch")
        guard case .unwatchAck(let respUri) = response else {
            throw SystemClientError.unexpectedResponse("Expected unwatch_ack response, got \(response)")
        }
        return respUri
    }

    public func search(
        query: String,
        root: String? = nil,
        caseSensitive: Bool = false,
        maxResults: UInt32? = 250,
        timeout: Duration = .seconds(20)
    ) async throws -> SearchResponse {
        guard isOpen, let transport else {
            throw SystemClientError.notConnected
        }

        let reqId = allocateRequestId()
        let envelope = SystemRequestEnvelope(
            id: reqId,
            request: .search(
                query: query,
                root: root,
                caseSensitive: caseSensitive,
                maxResults: maxResults
            )
        )
        let jsonText = try encodeEnvelope(envelope)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                pendingRequests[reqId] = .search(matches: [], continuation: continuation)

                Task {
                    do {
                        try await transport.send(text: jsonText)
                    } catch {
                        self.failPendingRequest(id: reqId, error: error)
                    }
                }

                timeoutTasks[reqId] = Task {
                    try? await Task.sleep(for: timeout)
                    guard !Task.isCancelled else { return }
                    self.failPendingRequest(id: reqId, error: SystemClientError.timeout(method: "search"))
                }
            }
        } onCancel: {
            Task {
                await self.cancelPendingRequest(id: reqId)
            }
        }
    }

    // MARK: - Request / Response Machinery

    private func allocateRequestId() -> RequestId {
        let id = nextRequestId
        nextRequestId &+= 1
        return .number(id)
    }

    private func encodeEnvelope(_ envelope: SystemRequestEnvelope) throws -> String {
        let data = try encoder.encode(envelope)
        guard let text = String(data: data, encoding: .utf8) else {
            throw SystemClientError.unexpectedResponse("Failed to UTF-8 encode request")
        }
        return text
    }

    private func sendSingleRequest(
        _ request: SystemRequest,
        methodName: String,
        timeout: Duration = .seconds(15)
    ) async throws -> SystemResponse {
        guard isOpen, let transport else {
            throw SystemClientError.notConnected
        }

        let reqId = allocateRequestId()
        let envelope = SystemRequestEnvelope(id: reqId, request: request)
        let jsonText = try encodeEnvelope(envelope)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                pendingRequests[reqId] = .single(continuation)

                Task {
                    do {
                        try await transport.send(text: jsonText)
                    } catch {
                        self.failPendingRequest(id: reqId, error: error)
                    }
                }

                timeoutTasks[reqId] = Task {
                    try? await Task.sleep(for: timeout)
                    guard !Task.isCancelled else { return }
                    self.failPendingRequest(id: reqId, error: SystemClientError.timeout(method: methodName))
                }
            }
        } onCancel: {
            Task {
                await self.cancelPendingRequest(id: reqId)
            }
        }
    }

    private func cancelPendingRequest(id: RequestId) async {
        failPendingRequest(id: id, error: CancellationError())
        guard isOpen, let transport else { return }
        let cancelEnvelope = SystemRequestEnvelope(
            id: allocateRequestId(),
            request: .cancel(targetId: id)
        )
        if let text = try? encodeEnvelope(cancelEnvelope) {
            try? await transport.send(text: text)
        }
    }

    private func failPendingRequest(id: RequestId, error: Error) {
        timeoutTasks.removeValue(forKey: id)?.cancel()
        if let pending = pendingRequests.removeValue(forKey: id) {
            pending.fail(with: error)
        }
    }

    private func failAllPending(error: Error) {
        let timeouts = timeoutTasks
        timeoutTasks.removeAll()
        for (_, task) in timeouts {
            task.cancel()
        }
        let pending = pendingRequests
        pendingRequests.removeAll()
        for (_, item) in pending {
            item.fail(with: error)
        }
    }

    // MARK: - Socket Lifecycle

    private func openSocket() async throws {
        await teardownCurrentSocket(code: .goingAway, reason: "Replacing connection")

        connectionGeneration &+= 1
        let gen = connectionGeneration

        let newTransport = transportFactory(wsURL, auth)
        self.transport = newTransport

        do {
            try await newTransport.connect()
        } catch {
            if self.connectionGeneration == gen {
                self.transport = nil
                self.isOpen = false
            }
            await newTransport.close(code: .abnormalClosure, reason: error.localizedDescription)
            throw error
        }

        guard self.connectionGeneration == gen else {
            await newTransport.close(code: .goingAway, reason: "Superseded")
            return
        }

        isOpen = true
        reconnectAttempt = 0
        startReceiveLoop(generation: gen, transport: newTransport)
        startHeartbeatLoop(generation: gen, transport: newTransport)
        emit(.connected)
    }

    private func teardownCurrentSocket(
        code: URLSessionWebSocketTask.CloseCode,
        reason: String
    ) async {
        connectionGeneration &+= 1
        isOpen = false
        heartbeatTask?.cancel()
        heartbeatTask = nil
        receiveTask?.cancel()
        receiveTask = nil

        failAllPending(error: SystemClientError.connectionClosed(reason))

        if let current = transport {
            transport = nil
            await current.close(code: code, reason: reason)
        }
    }

    private func startReceiveLoop(generation: UInt64, transport: any SystemWebSocketTransport) {
        receiveTask?.cancel()
        receiveTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    let text = try await transport.receive()
                    guard let self else { return }
                    await self.handleIncomingText(text, generation: generation)
                } catch {
                    guard let self else { return }
                    await self.handleDisconnect(generation: generation, reason: error.localizedDescription)
                    return
                }
            }
        }
    }

    private func handleIncomingText(_ text: String, generation: UInt64) {
        guard generation == connectionGeneration else { return }
        guard let data = text.data(using: .utf8) else { return }

        let envelope: SystemResponseEnvelope
        do {
            envelope = try decoder.decode(SystemResponseEnvelope.self, from: data)
        } catch {
            emit(
                .protocolError(
                    ProtocolError(
                        code: .internal,
                        message: "Failed to decode daemon message: \(error.localizedDescription)",
                        retryable: false
                    )
                )
            )
            return
        }

        if let reqId = envelope.id {
            handleCorrelatedResponse(id: reqId, response: envelope.response)
            return
        }

        switch envelope.response {
        case .watchEvent(let event):
            emit(.watchEvent(event))
        case .error(let err):
            emit(.protocolError(err))
        default:
            break
        }
    }

    private func handleCorrelatedResponse(id: RequestId, response: SystemResponse) {
        guard let pending = pendingRequests.removeValue(forKey: id) else {
            return
        }

        switch pending {
        case .single(let cont):
            timeoutTasks.removeValue(forKey: id)?.cancel()
            if case .error(let err) = response {
                cont.resume(throwing: SystemClientError.protocolError(err))
            } else {
                cont.resume(returning: response)
            }
        case .search(var matches, let cont):
            switch response {
            case .searchMatch(let match):
                matches.append(match)
                pendingRequests[id] = .search(matches: matches, continuation: cont)
            case .searchDone(let totalMatches, let truncated):
                timeoutTasks.removeValue(forKey: id)?.cancel()
                cont.resume(
                    returning: SearchResponse(
                        matches: matches,
                        totalMatches: totalMatches,
                        truncated: truncated
                    )
                )
            case .canceled:
                timeoutTasks.removeValue(forKey: id)?.cancel()
                cont.resume(throwing: CancellationError())
            case .error(let err):
                timeoutTasks.removeValue(forKey: id)?.cancel()
                cont.resume(throwing: SystemClientError.protocolError(err))
            default:
                timeoutTasks.removeValue(forKey: id)?.cancel()
                cont.resume(
                    throwing: SystemClientError.unexpectedResponse(
                        "Unexpected search response: \(response)"
                    )
                )
            }
        }
    }

    private func handleDisconnect(generation: UInt64, reason: String?) async {
        guard generation == connectionGeneration else { return }
        let wasOpen = isOpen
        isOpen = false
        heartbeatTask?.cancel()
        heartbeatTask = nil
        receiveTask?.cancel()
        receiveTask = nil

        failAllPending(error: SystemClientError.connectionClosed(reason ?? "disconnected"))

        if let current = transport {
            transport = nil
            await current.close(code: .goingAway, reason: reason)
        }

        if wasOpen {
            emit(.disconnected(reason))
        }

        if !intentionalClose && autoReconnect {
            scheduleReconnect()
        }
    }

    private func startHeartbeatLoop(generation: UInt64, transport: any SystemWebSocketTransport) {
        heartbeatTask?.cancel()
        let interval = heartbeatInterval
        heartbeatTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                if Task.isCancelled { return }
                guard let self else { return }
                do {
                    try await transport.sendPing()
                } catch {
                    await self.handleDisconnect(
                        generation: generation,
                        reason: "Ping failed: \(error.localizedDescription)"
                    )
                    return
                }
            }
        }
    }

    private func scheduleReconnect() {
        guard reconnectTask == nil, !intentionalClose, autoReconnect else { return }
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

    private func performScheduledReconnect() async {
        guard !Task.isCancelled else { return }
        reconnectTask = nil
        guard !intentionalClose, !isOpen, autoReconnect else { return }
        do {
            try await openSocket()
        } catch {
            if !intentionalClose && autoReconnect && !isOpen {
                scheduleReconnect()
            }
        }
    }

    private func durationNanoseconds(_ duration: Duration) -> UInt64 {
        let comps = duration.components
        let secsNs = UInt64(max(0, comps.seconds)) * 1_000_000_000
        let attoNs = UInt64(max(0, comps.attoseconds)) / 1_000_000_000
        return secsNs + attoNs
    }
}

// MARK: - Live URLSessionWebSocketTask Transport

private actor URLSessionSystemWebSocketTransport: SystemWebSocketTransport {
    private let url: URL
    private let auth: AuthConfig
    private var urlSession: URLSession?
    private var task: URLSessionWebSocketTask?
    private var delegateBridge: WebSocketDelegateBridge?

    init(url: URL, auth: AuthConfig) {
        self.url = url
        self.auth = auth
    }

    func connect() async throws {
        let bridge = WebSocketDelegateBridge()
        let config = URLSessionConfiguration.default
        let session = URLSession(configuration: config, delegate: bridge, delegateQueue: nil)
        var request = URLRequest(url: url)
        auth.apply(to: &request)

        let wsTask = session.webSocketTask(with: request)
        wsTask.maximumMessageSize = 32 * 1024 * 1024

        self.delegateBridge = bridge
        self.urlSession = session
        self.task = wsTask

        try await bridge.waitForOpen {
            wsTask.resume()
        }
    }

    func send(text: String) async throws {
        guard let task else {
            throw SystemClientError.notConnected
        }
        try await task.send(.string(text))
    }

    func receive() async throws -> String {
        guard let task else {
            throw SystemClientError.notConnected
        }
        while true {
            let message = try await task.receive()
            switch message {
            case .string(let text):
                return text
            case .data(let data):
                if let text = String(data: data, encoding: .utf8) {
                    return text
                }
            @unknown default:
                continue
            }
        }
    }

    func sendPing() async throws {
        guard let task else {
            throw SystemClientError.notConnected
        }
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            task.sendPing { error in
                if let error {
                    cont.resume(throwing: error)
                } else {
                    cont.resume()
                }
            }
        }
    }

    func close(code: URLSessionWebSocketTask.CloseCode, reason: String?) async {
        let currentTask = task
        let currentSession = urlSession
        task = nil
        urlSession = nil
        delegateBridge = nil
        currentTask?.cancel(with: code, reason: reason?.data(using: .utf8))
        currentSession?.invalidateAndCancel()
    }
}

private final class WebSocketDelegateBridge: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var openContinuation: CheckedContinuation<Void, Error>?
    private var completedResult: Result<Void, Error>?

    func waitForOpen(_ start: () -> Void) async throws {
        try await withCheckedThrowingContinuation { cont in
            var immediate: Result<Void, Error>?
            lock.lock()
            if let result = completedResult {
                immediate = result
            } else {
                openContinuation = cont
            }
            lock.unlock()

            if let immediate {
                cont.resume(with: immediate)
            } else {
                start()
            }
        }
    }

    private func resolveOpen(with result: Result<Void, Error>) {
        lock.lock()
        let cont = openContinuation
        openContinuation = nil
        if cont == nil && completedResult == nil {
            completedResult = result
        }
        lock.unlock()
        cont?.resume(with: result)
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        resolveOpen(with: .success(()))
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        let reasonStr = reason.flatMap { String(data: $0, encoding: .utf8) } ?? "closed (\(closeCode.rawValue))"
        resolveOpen(with: .failure(SystemClientError.connectionClosed(reasonStr)))
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: (any Error)?
    ) {
        let err = error ?? SystemClientError.connectionClosed("Connection terminated")
        resolveOpen(with: .failure(err))
    }
}
