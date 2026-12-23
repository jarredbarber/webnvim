import CryptoKit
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

/// Client talking directly to `webnvim-daemon` HTTP `/api/fs/*` endpoints and `/ws` `spawn_*` streams.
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
    private var nextStreamId: UInt64 = 1
    private var pendingStartRequests: [RequestId: UInt64] = [:]
    private var activeSpawnSearches: [UInt64: SpawnSearchState] = [:]
    private var spawnTimeoutTasks: [UInt64: Task<Void, Never>] = [:]
    private var sendingSpawnStarts: Set<UInt64> = []
    private var pendingKillsAfterSend: Set<UInt64> = []
    private var receiveTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var reconnectAttempt = 0
    private var intentionalClose = false
    private var isOpen = false
    private var eventContinuations: [UUID: AsyncStream<SystemClientEvent>.Continuation] = [:]
    private var lastWorkspaceRootURI: String?
    private var lastMaxFileBytes: UInt64?

    private struct SpawnSearchState {
        let streamId: UInt64
        let startRequestId: RequestId
        let searchRootURI: String
        let maxResults: UInt64
        let continuation: CheckedContinuation<SearchResponse, Error>
        var startSent = false
        var stdoutBuffer = Data()
        var stderrBuffer = Data()
        var matches: [SearchMatch] = []
        var truncated = false
        var killRequested = false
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
        try buildHTTPURL(from: inputURL, route: SystemProtocolConstants.apiHealthRoute, queryItems: nil)
    }

    public static func buildFsURL(
        from inputURL: URL,
        route: String,
        queryItems: [URLQueryItem] = []
    ) throws -> URL {
        try buildHTTPURL(
            from: inputURL,
            route: route,
            queryItems: queryItems.isEmpty ? nil : queryItems
        )
    }

    private static func buildHTTPURL(
        from inputURL: URL,
        route: String,
        queryItems: [URLQueryItem]?
    ) throws -> URL {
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
        if !path.hasSuffix(route) {
            path += route
        }
        components.percentEncodedPath = path
        components.percentEncodedQueryItems = queryItems?.map { item in
            URLQueryItem(
                name: encodeQueryComponent(item.name),
                value: item.value.map(encodeQueryComponent)
            )
        }

        guard let built = components.url else {
            throw SystemClientError.invalidURL(inputURL.absoluteString)
        }
        return built
    }

    private static let queryComponentAllowedCharacters: CharacterSet = {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "+&=;?#")
        return allowed
    }()

    private static func encodeQueryComponent(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: queryComponentAllowedCharacters) ?? value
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
        let data = try await performHTTPRequest(url: healthURL, method: "GET", timeout: 10)
        let health = try decoder.decode(DaemonHealthResponse.self, from: data)
        lastWorkspaceRootURI = SystemURI.file(health.workspaceRoot)
        lastMaxFileBytes = health.maxFileBytes
        return health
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

    // MARK: - HTTP `/api/fs/*` Filesystem Operations

    public func stat(uri: String) async throws -> FileMetadata {
        let fsPath = SystemURI.filePath(from: uri)
        let normalizedURI = SystemURI.file(fsPath)
        let url = try Self.buildFsURL(
            from: baseURL,
            route: SystemProtocolConstants.fsStatRoute,
            queryItems: [
                URLQueryItem(name: "path", value: fsPath),
                URLQueryItem(name: "follow", value: "1"),
            ]
        )
        let data = try await performHTTPRequest(url: url, method: "GET")
        let fsStat = try decoder.decode(HostFsStat.self, from: data)
        return Self.metadata(from: fsStat, uri: normalizedURI)
    }

    public func listDir(uri: String) async throws -> ListDirResult {
        let fsPath = SystemURI.filePath(from: uri)
        let normalizedDirURI = SystemURI.file(fsPath)
        let url = try Self.buildFsURL(
            from: baseURL,
            route: SystemProtocolConstants.fsReaddirRoute,
            queryItems: [URLQueryItem(name: "path", value: fsPath)]
        )
        let data = try await performHTTPRequest(url: url, method: "GET")
        let readdir = try decoder.decode(HostFsReaddirResponse.self, from: data)

        var entries: [FileMetadata] = []
        entries.reserveCapacity(readdir.entries.count)

        for entry in readdir.entries {
            let entryURI = SystemURI.childURI(of: normalizedDirURI, name: entry.name)
            if entry.isSymlink {
                if let targetStat = entry.targetStat {
                    entries.append(Self.metadata(from: targetStat, uri: entryURI))
                } else if let resolved = try? await stat(uri: entryURI) {
                    entries.append(resolved)
                } else {
                    entries.append(
                        FileMetadata(
                            uri: entryURI,
                            byteLen: entry.size,
                            isDir: false,
                            readonly: entry.isReadonly
                        )
                    )
                }
            } else {
                let isDir = entry.isDirectory
                entries.append(
                    FileMetadata(
                        uri: entryURI,
                        byteLen: isDir ? 0 : entry.size,
                        isDir: isDir,
                        readonly: entry.isReadonly
                    )
                )
            }
        }

        entries.sort { lhs, rhs in
            if lhs.isDir != rhs.isDir {
                return lhs.isDir && !rhs.isDir
            }
            return lhs.uri < rhs.uri
        }

        return ListDirResult(uri: normalizedDirURI, entries: entries)
    }

    public func read(uri: String) async throws -> ReadResult {
        let fsPath = SystemURI.filePath(from: uri)
        let normalizedURI = SystemURI.file(fsPath)

        let meta = try await stat(uri: normalizedURI)
        if meta.isDir {
            throw SystemClientError.protocolError(
                ProtocolError(code: .invalidRequest, message: "Path is a directory", retryable: false)
            )
        }

        let readURL = try Self.buildFsURL(
            from: baseURL,
            route: SystemProtocolConstants.fsReadRoute,
            queryItems: [
                URLQueryItem(name: "path", value: fsPath),
                URLQueryItem(name: "offset", value: "0"),
            ]
        )
        let bytes = try await performHTTPRequest(url: readURL, method: "GET")
        guard let content = String(data: bytes, encoding: .utf8) else {
            throw SystemClientError.protocolError(
                ProtocolError(
                    code: .binaryFile,
                    message: "File is not valid UTF-8 text",
                    retryable: false
                )
            )
        }

        let revision = Self.computeBaseRevision(for: bytes)
        let fullMeta = FileMetadata(
            uri: normalizedURI,
            byteLen: revision.byteLen,
            modifiedUnixMs: meta.modifiedUnixMs,
            baseRevision: revision,
            isDir: false,
            readonly: meta.readonly
        )
        return ReadResult(uri: normalizedURI, content: content, baseRevision: revision, metadata: fullMeta)
    }

    public func writeCas(
        uri: String,
        expectedBase: BaseRevision?,
        content: String
    ) async throws -> WriteCasResult {
        let fsPath = SystemURI.filePath(from: uri)
        let normalizedURI = SystemURI.file(fsPath)

        let remoteStat: FileMetadata?
        do {
            remoteStat = try await stat(uri: normalizedURI)
        } catch let error as SystemClientError {
            if case .protocolError(let proto) = error, proto.code == .notFound {
                remoteStat = nil
            } else {
                throw error
            }
        }

        if let remoteStat {
            if remoteStat.isDir {
                throw SystemClientError.protocolError(
                    ProtocolError(code: .invalidRequest, message: "Target is a directory", retryable: false)
                )
            }

            let remoteRead: ReadResult
            do {
                remoteRead = try await read(uri: normalizedURI)
            } catch let error as SystemClientError {
                if case .protocolError(let proto) = error, proto.code == .binaryFile {
                    return .conflict(
                        ConflictInfo(
                            uri: normalizedURI,
                            expectedBase: expectedBase,
                            currentBase: nil,
                            exists: true,
                            message: "file on disk is binary and differs from opened revision"
                        )
                    )
                }
                if case .protocolError(let proto) = error, proto.code == .notFound {
                    if expectedBase != nil {
                        return .conflict(
                            ConflictInfo(
                                uri: normalizedURI,
                                expectedBase: expectedBase,
                                currentBase: nil,
                                exists: false,
                                message: "file was deleted on disk"
                            )
                        )
                    }
                    return try await performPutWrite(uri: normalizedURI, fsPath: fsPath, content: content)
                }
                throw error
            }

            if let expectedBase {
                if remoteRead.baseRevision != expectedBase {
                    return .conflict(
                        ConflictInfo(
                            uri: normalizedURI,
                            expectedBase: expectedBase,
                            currentBase: remoteRead.baseRevision,
                            exists: true,
                            message: "file revision mismatch on disk"
                        )
                    )
                }
            } else {
                return .conflict(
                    ConflictInfo(
                        uri: normalizedURI,
                        expectedBase: nil,
                        currentBase: remoteRead.baseRevision,
                        exists: true,
                        message: "file already exists on disk"
                    )
                )
            }
        } else if expectedBase != nil {
            return .conflict(
                ConflictInfo(
                    uri: normalizedURI,
                    expectedBase: expectedBase,
                    currentBase: nil,
                    exists: false,
                    message: "file was deleted on disk"
                )
            )
        }

        return try await performPutWrite(uri: normalizedURI, fsPath: fsPath, content: content)
    }

    private func performPutWrite(uri: String, fsPath: String, content: String) async throws -> WriteCasResult {
        let payload = Data(content.utf8)
        let writeURL = try Self.buildFsURL(
            from: baseURL,
            route: SystemProtocolConstants.fsWriteRoute,
            queryItems: [
                URLQueryItem(name: "path", value: fsPath),
            ]
        )
        let respData = try await performHTTPRequest(url: writeURL, method: "PUT", body: payload, timeout: 30)
        let writeResult = try decoder.decode(HostFsWriteResult.self, from: respData)

        let revision = Self.computeBaseRevision(for: payload)
        let mtimeMs = writeResult.mtimeMs >= 0 ? UInt64(writeResult.mtimeMs) : nil
        let metadata = FileMetadata(
            uri: uri,
            byteLen: writeResult.size,
            modifiedUnixMs: mtimeMs,
            baseRevision: revision,
            isDir: false,
            readonly: false
        )
        return .ok(uri: uri, baseRevision: revision, metadata: metadata)
    }

    private func performHTTPRequest(
        url: URL,
        method: String,
        body: Data? = nil,
        timeout: TimeInterval = 15
    ) async throws -> Data {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout
        if let body {
            request.httpBody = body
            request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        }
        auth.apply(to: &request)

        let (data, response) = try await urlSession.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw SystemClientError.unexpectedResponse("Non-HTTP response from \(url.path)")
        }
        guard (200..<300).contains(http.statusCode) else {
            if let fsErr = try? decoder.decode(HostFsErrorResponse.self, from: data) {
                throw SystemClientError.protocolError(Self.mapHostFsError(fsErr))
            }
            let bodyText = String(data: data, encoding: .utf8) ?? ""
            throw SystemClientError.httpError(statusCode: http.statusCode, message: bodyText)
        }
        return data
    }

    private static func mapHostFsError(_ err: HostFsErrorResponse) -> ProtocolError {
        let code: ErrorCode
        switch err.errno {
        case "ENOENT":
            code = .notFound
        case "EACCES", "EPERM", "EROFS":
            code = .permissionDenied
        case "EEXIST", "ENOTEMPTY", "EBUSY":
            code = .conflict
        case "EFBIG":
            code = .fileTooLarge
        case "EINVAL", "EISDIR", "ENOTDIR", "ENAMETOOLONG", "ELOOP":
            code = .invalidRequest
        case "EIO":
            code = .ioError
        default:
            code = .internal
        }
        return ProtocolError(code: code, message: err.error, retryable: false)
    }

    private static func metadata(from stat: HostFsStat, uri: String) -> FileMetadata {
        let isDir = stat.isDirectory
        let mtimeMs = stat.mtimeMs >= 0 ? UInt64(stat.mtimeMs) : nil
        return FileMetadata(
            uri: uri,
            byteLen: isDir ? 0 : stat.size,
            modifiedUnixMs: mtimeMs,
            baseRevision: nil,
            isDir: isDir,
            readonly: stat.isReadonly
        )
    }

    private static func computeBaseRevision(for data: Data) -> BaseRevision {
        let digest = SHA256.hash(data: data)
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return BaseRevision(byteLen: UInt64(data.count), sha256: hex)
    }

    // MARK: - WebSocket `spawn_*` Search (`rg --json`)

    public func search(
        query: String,
        root: String? = nil,
        caseSensitive: Bool = false,
        maxResults: UInt32? = 250,
        timeout: Duration = .seconds(20)
    ) async throws -> SearchResponse {
        guard !query.isEmpty, !query.contains("\0") else {
            throw SystemClientError.protocolError(
                ProtocolError(
                    code: .invalidRequest,
                    message: "search query must not be empty or contain NUL",
                    retryable: false
                )
            )
        }
        guard isOpen, let transport else {
            throw SystemClientError.notConnected
        }

        let streamId = allocateStreamId()
        let startReqId = allocateRequestId()
        let resolvedRoot = root ?? lastWorkspaceRootURI ?? "file:///"
        let maxMatchCount = UInt64(maxResults ?? 10_000)

        var args: [String] = [
            "--json",
            "--color=never",
            "--glob", "!.git",
            "--glob", "!node_modules",
            "--glob", "!target",
            "--glob", "!.hg",
            "--glob", "!.svn",
            caseSensitive ? "--case-sensitive" : "--ignore-case",
        ]
        if let maxBytes = lastMaxFileBytes {
            args.append(contentsOf: ["--max-filesize", String(maxBytes)])
        }
        args.append(contentsOf: ["--", query, "."])

        let start = SpawnStart(
            streamId: streamId,
            command: "rg",
            args: args,
            cwd: root,
            env: [:],
            clearEnv: false,
            timeoutMs: durationMilliseconds(timeout),
            closeStdin: true,
            stdinB64: nil
        )
        let envelope = SystemRequestEnvelope(id: startReqId, request: .spawnStart(start))
        let jsonText = try encodeEnvelope(envelope)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                activeSpawnSearches[streamId] = SpawnSearchState(
                    streamId: streamId,
                    startRequestId: startReqId,
                    searchRootURI: resolvedRoot,
                    maxResults: maxMatchCount,
                    continuation: continuation
                )
                pendingStartRequests[startReqId] = streamId

                Task {
                    await self.dispatchSpawnStart(streamId: streamId, jsonText: jsonText, transport: transport)
                }

                spawnTimeoutTasks[streamId] = Task {
                    try? await Task.sleep(for: timeout)
                    guard !Task.isCancelled else { return }
                    await self.timeoutSpawnSearch(streamId: streamId)
                }
            }
        } onCancel: {
            Task {
                await self.cancelSpawnSearch(streamId: streamId)
            }
        }
    }

    // MARK: - Request / Response Machinery

    private func allocateRequestId() -> RequestId {
        let id = nextRequestId
        nextRequestId &+= 1
        return .number(id)
    }

    private func allocateStreamId() -> UInt64 {
        let id = nextStreamId
        nextStreamId &+= 1
        return id
    }

    private func encodeEnvelope(_ envelope: SystemRequestEnvelope) throws -> String {
        let data = try encoder.encode(envelope)
        guard let text = String(data: data, encoding: .utf8) else {
            throw SystemClientError.unexpectedResponse("Failed to UTF-8 encode request")
        }
        return text
    }

    private func dispatchSpawnStart(
        streamId: UInt64,
        jsonText: String,
        transport: any SystemWebSocketTransport
    ) async {
        guard activeSpawnSearches[streamId] != nil else {
            return
        }
        sendingSpawnStarts.insert(streamId)
        defer { sendingSpawnStarts.remove(streamId) }

        do {
            try await transport.send(text: jsonText)
        } catch {
            pendingKillsAfterSend.remove(streamId)
            failSpawnSearch(streamId: streamId, error: error)
            return
        }

        if pendingKillsAfterSend.remove(streamId) != nil {
            await sendSpawnKill(streamId: streamId)
            return
        }

        if var state = activeSpawnSearches[streamId] {
            state.startSent = true
            activeSpawnSearches[streamId] = state
        }
    }

    private func sendSpawnKill(streamId: UInt64) async {
        guard isOpen, let transport else { return }
        let env = SystemRequestEnvelope(
            id: allocateRequestId(),
            request: .spawnKill(SpawnKill(streamId: streamId, signal: nil))
        )
        if let text = try? encodeEnvelope(env) {
            try? await transport.send(text: text)
        }
    }

    private func cancelSpawnSearch(streamId: UInt64) async {
        let state = activeSpawnSearches[streamId]
        let isSending = sendingSpawnStarts.contains(streamId)
        failSpawnSearch(streamId: streamId, error: CancellationError())
        if isSending {
            pendingKillsAfterSend.insert(streamId)
        } else if state?.startSent == true {
            await sendSpawnKill(streamId: streamId)
        }
    }

    private func timeoutSpawnSearch(streamId: UInt64) async {
        let state = activeSpawnSearches[streamId]
        let isSending = sendingSpawnStarts.contains(streamId)
        failSpawnSearch(streamId: streamId, error: SystemClientError.timeout(method: "spawn_start"))
        if isSending {
            pendingKillsAfterSend.insert(streamId)
        } else if state?.startSent == true {
            await sendSpawnKill(streamId: streamId)
        }
    }

    private func failSpawnSearch(streamId: UInt64, error: Error) {
        spawnTimeoutTasks.removeValue(forKey: streamId)?.cancel()
        if let state = activeSpawnSearches.removeValue(forKey: streamId) {
            pendingStartRequests.removeValue(forKey: state.startRequestId)
            state.continuation.resume(throwing: error)
        }
    }

    private func failAllPending(error: Error) {
        let spawnTimeouts = spawnTimeoutTasks
        spawnTimeoutTasks.removeAll()
        for (_, task) in spawnTimeouts {
            task.cancel()
        }

        pendingStartRequests.removeAll()
        pendingKillsAfterSend.removeAll()

        let searches = activeSpawnSearches
        activeSpawnSearches.removeAll()
        for (_, state) in searches {
            state.continuation.resume(throwing: error)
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

    private func handleIncomingText(_ text: String, generation: UInt64) async {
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
        case .spawnOutput(let output):
            await handleSpawnOutput(output)
        case .spawnExit(let exit):
            handleSpawnExit(exit)
        case .error(let err):
            emit(.protocolError(err))
        default:
            break
        }
    }

    private func handleCorrelatedResponse(id: RequestId, response: SystemResponse) {
        guard let streamId = pendingStartRequests.removeValue(forKey: id) else {
            return
        }

        switch response {
        case .spawnStarted:
            break
        case .error(let err):
            failSpawnSearch(streamId: streamId, error: SystemClientError.protocolError(err))
        case .canceled:
            failSpawnSearch(streamId: streamId, error: CancellationError())
        default:
            failSpawnSearch(
                streamId: streamId,
                error: SystemClientError.unexpectedResponse("Unexpected spawn_start response: \(response)")
            )
        }
    }

    private func handleSpawnOutput(_ output: SpawnOutput) async {
        guard var state = activeSpawnSearches[output.streamId] else {
            return
        }
        guard let decodedBytes = Data(base64Encoded: output.dataB64) else {
            return
        }

        if output.isStderr {
            if state.stderrBuffer.count < 16 * 1024 {
                state.stderrBuffer.append(decodedBytes)
            }
            activeSpawnSearches[output.streamId] = state
            return
        }

        state.stdoutBuffer.append(decodedBytes)
        drainStdoutLines(state: &state)
        let shouldKill = state.truncated && !state.killRequested
        if shouldKill {
            state.killRequested = true
        }
        activeSpawnSearches[output.streamId] = state

        if shouldKill {
            await sendSpawnKill(streamId: output.streamId)
        }
    }

    private func handleSpawnExit(_ exit: SpawnExit) {
        spawnTimeoutTasks.removeValue(forKey: exit.streamId)?.cancel()
        guard var state = activeSpawnSearches.removeValue(forKey: exit.streamId) else {
            return
        }
        pendingStartRequests.removeValue(forKey: state.startRequestId)

        if !state.stdoutBuffer.isEmpty,
           let tailLine = String(data: state.stdoutBuffer, encoding: .utf8)
        {
            state.stdoutBuffer.removeAll()
            processRipgrepLine(tailLine, state: &state)
        }

        if exit.timedOut {
            state.continuation.resume(throwing: SystemClientError.timeout(method: "spawn_start"))
            return
        }

        let stderrText = (String(data: state.stderrBuffer, encoding: .utf8) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        if !state.truncated,
           state.matches.isEmpty,
           let code = exit.exitCode,
           code != 0 && code != 1
        {
            let message = stderrText.isEmpty ? "rg exited with status \(code)" : stderrText
            state.continuation.resume(
                throwing: SystemClientError.protocolError(
                    ProtocolError(code: .invalidRequest, message: message, retryable: false)
                )
            )
            return
        }

        state.continuation.resume(
            returning: SearchResponse(
                matches: state.matches,
                totalMatches: UInt64(state.matches.count),
                truncated: state.truncated
            )
        )
    }

    private func drainStdoutLines(state: inout SpawnSearchState) {
        let newline = UInt8(ascii: "\n")
        while let newlineIdx = state.stdoutBuffer.firstIndex(of: newline) {
            let lineData = state.stdoutBuffer[..<newlineIdx]
            state.stdoutBuffer.removeSubrange(...newlineIdx)
            if let line = String(data: lineData, encoding: .utf8) {
                processRipgrepLine(line, state: &state)
            }
        }
    }

    private func processRipgrepLine(_ line: String, state: inout SpawnSearchState) {
        guard !state.truncated else { return }
        guard let match = RipgrepJSONParser.parseMatchLine(line, searchRootURI: state.searchRootURI) else {
            return
        }
        if UInt64(state.matches.count) >= state.maxResults {
            state.truncated = true
            return
        }
        state.matches.append(match)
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

    private func durationMilliseconds(_ duration: Duration) -> UInt64 {
        max(1, durationNanoseconds(duration) / 1_000_000)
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
