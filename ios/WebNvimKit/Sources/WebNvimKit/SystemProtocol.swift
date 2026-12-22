import Foundation

/// Protocol constants matching `crates/webnvim-protocol/src/lib.rs` and `messages.rs`.
public enum SystemProtocolConstants {
    public static let jsonRpcVersion = "2.0"
    public static let wsRoute = "/ws"
    public static let healthRoute = "/health"
    public static let apiHealthRoute = "/api/health"
    public static let defaultHost = "127.0.0.1"
    public static let defaultPort: UInt16 = 3000
    public static let defaultWsHeartbeatSecs: UInt64 = 25
}

/// URI helpers for canonical `file://` URIs used by `webnvim-daemon`.
public enum SystemURI {
    public static func file(_ path: String) -> String {
        if path.hasPrefix("file://") {
            return path
        }
        let normalized = path.hasPrefix("/") ? path : "/\(path)"
        return "file://\(normalized)"
    }

    public static func isFileURI(_ uri: String) -> Bool {
        guard uri.hasPrefix("file://") else { return false }
        let rest = uri.dropFirst("file://".count)
        return rest.hasPrefix("/")
    }

    public static func filePath(from uri: String) -> String {
        if uri.hasPrefix("file://") {
            return String(uri.dropFirst("file://".count))
        }
        return uri
    }

    public static func fileName(for uri: String) -> String {
        let path = filePath(from: uri)
        let name = (path as NSString).lastPathComponent
        return name.isEmpty ? path : name
    }

    public static func parentDirectoryURI(of uri: String, rootURI: String? = nil) -> String? {
        let path = filePath(from: uri)
        if let rootURI {
            let rootPath = normalizedDirectoryPath(filePath(from: rootURI))
            let currentPath = normalizedDirectoryPath(path)
            if currentPath == rootPath {
                return nil
            }
        }
        let parentPath = (path as NSString).deletingLastPathComponent
        guard !parentPath.isEmpty, parentPath != path else {
            return nil
        }
        if let rootURI {
            let rootPath = normalizedDirectoryPath(filePath(from: rootURI))
            let normParent = normalizedDirectoryPath(parentPath)
            if normParent != rootPath && !normParent.hasPrefix(rootPath == "/" ? "/" : "\(rootPath)/") {
                return nil
            }
        }
        return file(parentPath)
    }

    public static func relativePath(of uri: String, fromRoot rootURI: String?) -> String {
        let path = filePath(from: uri)
        guard let rootURI else { return path }
        let rootPath = normalizedDirectoryPath(filePath(from: rootURI))
        if path == rootPath {
            return "."
        }
        let prefix = rootPath == "/" ? "/" : "\(rootPath)/"
        if path.hasPrefix(prefix) {
            return String(path.dropFirst(prefix.count))
        }
        return path
    }

    private static func normalizedDirectoryPath(_ path: String) -> String {
        if path.count > 1 && path.hasSuffix("/") {
            return String(path.dropLast())
        }
        return path
    }
}

/// Response from `GET /health` or `GET /api/health`.
public struct DaemonHealthResponse: Codable, Sendable, Equatable {
    public var status: String
    public var workspaceRoot: String
    public var maxFileBytes: UInt64

    enum CodingKeys: String, CodingKey {
        case status
        case workspaceRoot = "workspace_root"
        case maxFileBytes = "max_file_bytes"
    }

    public init(status: String, workspaceRoot: String, maxFileBytes: UInt64) {
        self.status = status
        self.workspaceRoot = workspaceRoot
        self.maxFileBytes = maxFileBytes
    }
}

/// Compare-and-swap content identity for a file on disk (`BaseRevision`).
public struct BaseRevision: Codable, Sendable, Equatable, Hashable {
    public var byteLen: UInt64
    public var sha256: String

    enum CodingKeys: String, CodingKey {
        case byteLen = "byte_len"
        case sha256
    }

    public init(byteLen: UInt64, sha256: String) {
        self.byteLen = byteLen
        self.sha256 = sha256
    }
}

/// Metadata returned for `stat`, `read`, `write_cas`, `list`, and `watch` events.
public struct FileMetadata: Codable, Sendable, Equatable, Identifiable {
    public var id: String { uri }
    public var uri: String
    public var byteLen: UInt64
    public var modifiedUnixMs: UInt64?
    public var baseRevision: BaseRevision?
    public var isDir: Bool
    public var readonly: Bool

    enum CodingKeys: String, CodingKey {
        case uri
        case byteLen = "byte_len"
        case modifiedUnixMs = "modified_unix_ms"
        case baseRevision = "base_revision"
        case isDir = "is_dir"
        case readonly
    }

    public init(
        uri: String,
        byteLen: UInt64,
        modifiedUnixMs: UInt64? = nil,
        baseRevision: BaseRevision? = nil,
        isDir: Bool,
        readonly: Bool = false
    ) {
        self.uri = uri
        self.byteLen = byteLen
        self.modifiedUnixMs = modifiedUnixMs
        self.baseRevision = baseRevision
        self.isDir = isDir
        self.readonly = readonly
    }

    public var name: String {
        SystemURI.fileName(for: uri)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(uri, forKey: .uri)
        try container.encode(byteLen, forKey: .byteLen)
        try container.encodeNullable(modifiedUnixMs, forKey: .modifiedUnixMs)
        try container.encodeNullable(baseRevision, forKey: .baseRevision)
        try container.encode(isDir, forKey: .isDir)
        try container.encode(readonly, forKey: .readonly)
    }
}

/// Filesystem watcher events emitted by `webnvim-daemon`.
public enum WatchEvent: Codable, Sendable, Equatable {
    case created(uri: String, metadata: FileMetadata?)
    case modified(uri: String, metadata: FileMetadata?)
    case removed(uri: String)

    public var uri: String {
        switch self {
        case .created(let uri, _), .modified(let uri, _), .removed(let uri):
            return uri
        }
    }

    enum CodingKeys: String, CodingKey {
        case kind
        case uri
        case metadata
    }

    private enum Kind: String, Codable {
        case created
        case modified
        case removed
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(Kind.self, forKey: .kind)
        let uri = try container.decode(String.self, forKey: .uri)
        switch kind {
        case .created:
            let metadata = try container.decodeIfPresent(FileMetadata.self, forKey: .metadata)
            self = .created(uri: uri, metadata: metadata)
        case .modified:
            let metadata = try container.decodeIfPresent(FileMetadata.self, forKey: .metadata)
            self = .modified(uri: uri, metadata: metadata)
        case .removed:
            self = .removed(uri: uri)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .created(let uri, let metadata):
            try container.encode(Kind.created, forKey: .kind)
            try container.encode(uri, forKey: .uri)
            try container.encodeNullable(metadata, forKey: .metadata)
        case .modified(let uri, let metadata):
            try container.encode(Kind.modified, forKey: .kind)
            try container.encode(uri, forKey: .uri)
            try container.encodeNullable(metadata, forKey: .metadata)
        case .removed(let uri):
            try container.encode(Kind.removed, forKey: .kind)
            try container.encode(uri, forKey: .uri)
        }
    }
}

/// Metadata returned when `write_cas` detects a base revision mismatch.
public struct ConflictInfo: Codable, Sendable, Equatable {
    public var uri: String
    public var expectedBase: BaseRevision?
    public var currentBase: BaseRevision?
    public var exists: Bool
    public var message: String

    enum CodingKeys: String, CodingKey {
        case uri
        case expectedBase = "expected_base"
        case currentBase = "current_base"
        case exists
        case message
    }

    public init(
        uri: String,
        expectedBase: BaseRevision?,
        currentBase: BaseRevision?,
        exists: Bool,
        message: String
    ) {
        self.uri = uri
        self.expectedBase = expectedBase
        self.currentBase = currentBase
        self.exists = exists
        self.message = message
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(uri, forKey: .uri)
        try container.encodeNullable(expectedBase, forKey: .expectedBase)
        try container.encodeNullable(currentBase, forKey: .currentBase)
        try container.encode(exists, forKey: .exists)
        try container.encode(message, forKey: .message)
    }
}

/// Byte submatch range within `SearchMatch.lineText`.
public struct SearchSubmatch: Codable, Sendable, Equatable {
    public var start: UInt32
    public var end: UInt32

    public init(start: UInt32, end: UInt32) {
        self.start = start
        self.end = end
    }
}

/// Streaming search match returned by `webnvim-daemon`.
public struct SearchMatch: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(uri):\(lineNumber):\(column):\(byteOffset)" }
    public var uri: String
    public var lineNumber: UInt64
    public var column: UInt32
    public var byteOffset: UInt64
    public var lineText: String
    public var submatches: [SearchSubmatch]

    enum CodingKeys: String, CodingKey {
        case uri
        case lineNumber = "line_number"
        case column
        case byteOffset = "byte_offset"
        case lineText = "line_text"
        case submatches
    }

    public init(
        uri: String,
        lineNumber: UInt64,
        column: UInt32,
        byteOffset: UInt64,
        lineText: String,
        submatches: [SearchSubmatch] = []
    ) {
        self.uri = uri
        self.lineNumber = lineNumber
        self.column = column
        self.byteOffset = byteOffset
        self.lineText = lineText
        self.submatches = submatches
    }
}

public struct LspStreamStart: Codable, Sendable, Equatable {
    public var streamId: UInt64
    public var languageId: String
    public var command: String
    public var args: [String]
    public var rootUri: String?

    enum CodingKeys: String, CodingKey {
        case streamId = "stream_id"
        case languageId = "language_id"
        case command
        case args
        case rootUri = "root_uri"
    }

    public init(
        streamId: UInt64,
        languageId: String,
        command: String,
        args: [String] = [],
        rootUri: String? = nil
    ) {
        self.streamId = streamId
        self.languageId = languageId
        self.command = command
        self.args = args
        self.rootUri = rootUri
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(streamId, forKey: .streamId)
        try container.encode(languageId, forKey: .languageId)
        try container.encode(command, forKey: .command)
        try container.encode(args, forKey: .args)
        try container.encodeNullable(rootUri, forKey: .rootUri)
    }
}

public struct LspStreamChunk: Codable, Sendable, Equatable {
    public var streamId: UInt64
    public var payload: String
    public var isStderr: Bool

    enum CodingKeys: String, CodingKey {
        case streamId = "stream_id"
        case payload
        case isStderr = "is_stderr"
    }

    public init(streamId: UInt64, payload: String, isStderr: Bool = false) {
        self.streamId = streamId
        self.payload = payload
        self.isStderr = isStderr
    }
}

public struct LspStreamCancel: Codable, Sendable, Equatable {
    public var streamId: UInt64

    enum CodingKeys: String, CodingKey {
        case streamId = "stream_id"
    }

    public init(streamId: UInt64) {
        self.streamId = streamId
    }
}

public struct LspStreamExit: Codable, Sendable, Equatable {
    public var streamId: UInt64
    public var exitCode: Int32?
    public var reason: String?

    enum CodingKeys: String, CodingKey {
        case streamId = "stream_id"
        case exitCode = "exit_code"
        case reason
    }

    public init(streamId: UInt64, exitCode: Int32? = nil, reason: String? = nil) {
        self.streamId = streamId
        self.exitCode = exitCode
        self.reason = reason
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(streamId, forKey: .streamId)
        try container.encodeNullable(exitCode, forKey: .exitCode)
        try container.encodeNullable(reason, forKey: .reason)
    }
}

/// JSON-RPC request correlation identifier (`u64` or `String`).
public enum RequestId: Codable, Sendable, Equatable, Hashable {
    case number(UInt64)
    case text(String)

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let num = try? container.decode(UInt64.self) {
            self = .number(num)
            return
        }
        if let str = try? container.decode(String.self) {
            self = .text(str)
            return
        }
        throw DecodingError.typeMismatch(
            RequestId.self,
            DecodingError.Context(
                codingPath: decoder.codingPath,
                debugDescription: "Expected UInt64 or String for RequestId"
            )
        )
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .number(let num):
            try container.encode(num)
        case .text(let str):
            try container.encode(str)
        }
    }
}

/// Canonical error classification across `system` boundaries.
public enum ErrorCode: String, Codable, Sendable, Equatable {
    case invalidRequest = "invalid_request"
    case notFound = "not_found"
    case permissionDenied = "permission_denied"
    case conflict
    case pathOutsideRoot = "path_outside_root"
    case binaryFile = "binary_file"
    case fileTooLarge = "file_too_large"
    case canceled
    case ioError = "io_error"
    case `internal`
}

/// Structured error response payload.
public struct ProtocolError: Codable, Error, LocalizedError, Sendable, Equatable {
    public var code: ErrorCode
    public var message: String
    public var retryable: Bool

    public init(code: ErrorCode, message: String, retryable: Bool = false) {
        self.code = code
        self.message = message
        self.retryable = retryable
    }

    public var errorDescription: String? {
        message
    }
}

/// Requests sent from client to `webnvim-daemon` over `/ws`.
public enum SystemRequest: Sendable, Equatable {
    case stat(uri: String)
    case read(uri: String)
    case writeCas(uri: String, expectedBase: BaseRevision?, content: String)
    case list(uri: String, recursive: Bool)
    case rename(from: String, to: String)
    case remove(uri: String)
    case watch(uri: String, recursive: Bool)
    case unwatch(uri: String)
    case search(query: String, root: String?, caseSensitive: Bool, maxResults: UInt32?)
    case exec(command: String, args: [String], cwd: String?)
    case lspStreamStart(LspStreamStart)
    case lspStreamChunk(LspStreamChunk)
    case lspStreamCancel(LspStreamCancel)
    case cancel(targetId: RequestId)

    fileprivate var methodName: String {
        switch self {
        case .stat: return "stat"
        case .read: return "read"
        case .writeCas: return "write_cas"
        case .list: return "list"
        case .rename: return "rename"
        case .remove: return "remove"
        case .watch: return "watch"
        case .unwatch: return "unwatch"
        case .search: return "search"
        case .exec: return "exec"
        case .lspStreamStart: return "lsp_stream_start"
        case .lspStreamChunk: return "lsp_stream_chunk"
        case .lspStreamCancel: return "lsp_stream_cancel"
        case .cancel: return "cancel"
        }
    }
}

/// JSON-RPC 2.0 request envelope for `SystemRequest`.
public struct SystemRequestEnvelope: Codable, Sendable, Equatable {
    public var jsonrpc: String
    public var id: RequestId
    public var request: SystemRequest

    public init(
        jsonrpc: String = SystemProtocolConstants.jsonRpcVersion,
        id: RequestId,
        request: SystemRequest
    ) {
        self.jsonrpc = jsonrpc
        self.id = id
        self.request = request
    }

    enum CodingKeys: String, CodingKey {
        case jsonrpc
        case id
        case method
        case params
    }

    private enum ParamKeys: String, CodingKey {
        case uri
        case expectedBase = "expected_base"
        case content
        case recursive
        case from
        case to
        case query
        case root
        case caseSensitive = "case_sensitive"
        case maxResults = "max_results"
        case command
        case args
        case cwd
        case targetId = "target_id"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        jsonrpc = try container.decode(String.self, forKey: .jsonrpc)
        id = try container.decode(RequestId.self, forKey: .id)
        let method = try container.decode(String.self, forKey: .method)

        switch method {
        case "stat":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .stat(uri: try params.decode(String.self, forKey: .uri))
        case "read":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .read(uri: try params.decode(String.self, forKey: .uri))
        case "write_cas":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .writeCas(
                uri: try params.decode(String.self, forKey: .uri),
                expectedBase: try params.decodeIfPresent(BaseRevision.self, forKey: .expectedBase),
                content: try params.decode(String.self, forKey: .content)
            )
        case "list":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .list(
                uri: try params.decode(String.self, forKey: .uri),
                recursive: try params.decode(Bool.self, forKey: .recursive)
            )
        case "rename":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .rename(
                from: try params.decode(String.self, forKey: .from),
                to: try params.decode(String.self, forKey: .to)
            )
        case "remove":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .remove(uri: try params.decode(String.self, forKey: .uri))
        case "watch":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .watch(
                uri: try params.decode(String.self, forKey: .uri),
                recursive: try params.decode(Bool.self, forKey: .recursive)
            )
        case "unwatch":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .unwatch(uri: try params.decode(String.self, forKey: .uri))
        case "search":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .search(
                query: try params.decode(String.self, forKey: .query),
                root: try params.decodeIfPresent(String.self, forKey: .root),
                caseSensitive: try params.decode(Bool.self, forKey: .caseSensitive),
                maxResults: try params.decodeIfPresent(UInt32.self, forKey: .maxResults)
            )
        case "exec":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .exec(
                command: try params.decode(String.self, forKey: .command),
                args: try params.decode([String].self, forKey: .args),
                cwd: try params.decodeIfPresent(String.self, forKey: .cwd)
            )
        case "lsp_stream_start":
            request = .lspStreamStart(try container.decode(LspStreamStart.self, forKey: .params))
        case "lsp_stream_chunk":
            request = .lspStreamChunk(try container.decode(LspStreamChunk.self, forKey: .params))
        case "lsp_stream_cancel":
            request = .lspStreamCancel(try container.decode(LspStreamCancel.self, forKey: .params))
        case "cancel":
            let params = try container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            request = .cancel(targetId: try params.decode(RequestId.self, forKey: .targetId))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .method,
                in: container,
                debugDescription: "Unknown SystemRequest method: \(method)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(jsonrpc, forKey: .jsonrpc)
        try container.encode(id, forKey: .id)
        try container.encode(request.methodName, forKey: .method)

        switch request {
        case .stat(let uri):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(uri, forKey: .uri)
        case .read(let uri):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(uri, forKey: .uri)
        case .writeCas(let uri, let expectedBase, let content):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(uri, forKey: .uri)
            try params.encodeNullable(expectedBase, forKey: .expectedBase)
            try params.encode(content, forKey: .content)
        case .list(let uri, let recursive):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(uri, forKey: .uri)
            try params.encode(recursive, forKey: .recursive)
        case .rename(let from, let to):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(from, forKey: .from)
            try params.encode(to, forKey: .to)
        case .remove(let uri):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(uri, forKey: .uri)
        case .watch(let uri, let recursive):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(uri, forKey: .uri)
            try params.encode(recursive, forKey: .recursive)
        case .unwatch(let uri):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(uri, forKey: .uri)
        case .search(let query, let root, let caseSensitive, let maxResults):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(query, forKey: .query)
            try params.encodeNullable(root, forKey: .root)
            try params.encode(caseSensitive, forKey: .caseSensitive)
            try params.encodeNullable(maxResults, forKey: .maxResults)
        case .exec(let command, let args, let cwd):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(command, forKey: .command)
            try params.encode(args, forKey: .args)
            try params.encodeNullable(cwd, forKey: .cwd)
        case .lspStreamStart(let start):
            try container.encode(start, forKey: .params)
        case .lspStreamChunk(let chunk):
            try container.encode(chunk, forKey: .params)
        case .lspStreamCancel(let cancel):
            try container.encode(cancel, forKey: .params)
        case .cancel(let targetId):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(targetId, forKey: .targetId)
        }
    }
}

/// Responses and streamed events sent from `webnvim-daemon` to client.
public enum SystemResponse: Sendable, Equatable {
    case stat(FileMetadata)
    case read(uri: String, content: String, baseRevision: BaseRevision, metadata: FileMetadata)
    case writeCasOk(uri: String, baseRevision: BaseRevision, metadata: FileMetadata)
    case writeCasConflict(ConflictInfo)
    case list(uri: String, entries: [FileMetadata])
    case renameOk(from: String, to: String)
    case removeOk(uri: String)
    case watchAck(uri: String)
    case unwatchAck(uri: String)
    case watchEvent(WatchEvent)
    case searchMatch(SearchMatch)
    case searchDone(totalMatches: UInt64, truncated: Bool)
    case execOutput(stdout: String, stderr: String)
    case execDone(exitCode: Int32?)
    case lspStreamStarted(streamId: UInt64)
    case lspStreamChunk(LspStreamChunk)
    case lspStreamCanceled(streamId: UInt64)
    case lspStreamExit(LspStreamExit)
    case canceled(targetId: RequestId)
    case error(ProtocolError)

    fileprivate var kindName: String {
        switch self {
        case .stat: return "stat"
        case .read: return "read"
        case .writeCasOk: return "write_cas_ok"
        case .writeCasConflict: return "write_cas_conflict"
        case .list: return "list"
        case .renameOk: return "rename_ok"
        case .removeOk: return "remove_ok"
        case .watchAck: return "watch_ack"
        case .unwatchAck: return "unwatch_ack"
        case .watchEvent: return "watch_event"
        case .searchMatch: return "search_match"
        case .searchDone: return "search_done"
        case .execOutput: return "exec_output"
        case .execDone: return "exec_done"
        case .lspStreamStarted: return "lsp_stream_started"
        case .lspStreamChunk: return "lsp_stream_chunk"
        case .lspStreamCanceled: return "lsp_stream_canceled"
        case .lspStreamExit: return "lsp_stream_exit"
        case .canceled: return "canceled"
        case .error: return "error"
        }
    }
}

/// JSON-RPC 2.0 response/notification envelope for `SystemResponse`.
public struct SystemResponseEnvelope: Codable, Sendable, Equatable {
    public var jsonrpc: String
    public var id: RequestId?
    public var response: SystemResponse

    public init(
        jsonrpc: String = SystemProtocolConstants.jsonRpcVersion,
        id: RequestId? = nil,
        response: SystemResponse
    ) {
        self.jsonrpc = jsonrpc
        self.id = id
        self.response = response
    }

    enum CodingKeys: String, CodingKey {
        case jsonrpc
        case id
        case kind
        case result
    }

    private enum ResultKeys: String, CodingKey {
        case uri
        case content
        case baseRevision = "base_revision"
        case metadata
        case entries
        case from
        case to
        case totalMatches = "total_matches"
        case truncated
        case stdout
        case stderr
        case exitCode = "exit_code"
        case streamId = "stream_id"
        case targetId = "target_id"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        jsonrpc = try container.decode(String.self, forKey: .jsonrpc)
        id = try container.decodeIfPresent(RequestId.self, forKey: .id)
        let kind = try container.decode(String.self, forKey: .kind)

        switch kind {
        case "stat":
            response = .stat(try container.decode(FileMetadata.self, forKey: .result))
        case "read":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .read(
                uri: try result.decode(String.self, forKey: .uri),
                content: try result.decode(String.self, forKey: .content),
                baseRevision: try result.decode(BaseRevision.self, forKey: .baseRevision),
                metadata: try result.decode(FileMetadata.self, forKey: .metadata)
            )
        case "write_cas_ok":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .writeCasOk(
                uri: try result.decode(String.self, forKey: .uri),
                baseRevision: try result.decode(BaseRevision.self, forKey: .baseRevision),
                metadata: try result.decode(FileMetadata.self, forKey: .metadata)
            )
        case "write_cas_conflict":
            response = .writeCasConflict(try container.decode(ConflictInfo.self, forKey: .result))
        case "list":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .list(
                uri: try result.decode(String.self, forKey: .uri),
                entries: try result.decode([FileMetadata].self, forKey: .entries)
            )
        case "rename_ok":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .renameOk(
                from: try result.decode(String.self, forKey: .from),
                to: try result.decode(String.self, forKey: .to)
            )
        case "remove_ok":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .removeOk(uri: try result.decode(String.self, forKey: .uri))
        case "watch_ack":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .watchAck(uri: try result.decode(String.self, forKey: .uri))
        case "unwatch_ack":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .unwatchAck(uri: try result.decode(String.self, forKey: .uri))
        case "watch_event":
            response = .watchEvent(try container.decode(WatchEvent.self, forKey: .result))
        case "search_match":
            response = .searchMatch(try container.decode(SearchMatch.self, forKey: .result))
        case "search_done":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .searchDone(
                totalMatches: try result.decode(UInt64.self, forKey: .totalMatches),
                truncated: try result.decode(Bool.self, forKey: .truncated)
            )
        case "exec_output":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .execOutput(
                stdout: try result.decode(String.self, forKey: .stdout),
                stderr: try result.decode(String.self, forKey: .stderr)
            )
        case "exec_done":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .execDone(exitCode: try result.decodeIfPresent(Int32.self, forKey: .exitCode))
        case "lsp_stream_started":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .lspStreamStarted(streamId: try result.decode(UInt64.self, forKey: .streamId))
        case "lsp_stream_chunk":
            response = .lspStreamChunk(try container.decode(LspStreamChunk.self, forKey: .result))
        case "lsp_stream_canceled":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .lspStreamCanceled(streamId: try result.decode(UInt64.self, forKey: .streamId))
        case "lsp_stream_exit":
            response = .lspStreamExit(try container.decode(LspStreamExit.self, forKey: .result))
        case "canceled":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .canceled(targetId: try result.decode(RequestId.self, forKey: .targetId))
        case "error":
            response = .error(try container.decode(ProtocolError.self, forKey: .result))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown SystemResponse kind: \(kind)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(jsonrpc, forKey: .jsonrpc)
        try container.encodeNullable(id, forKey: .id)
        try container.encode(response.kindName, forKey: .kind)

        switch response {
        case .stat(let meta):
            try container.encode(meta, forKey: .result)
        case .read(let uri, let content, let baseRevision, let metadata):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(uri, forKey: .uri)
            try result.encode(content, forKey: .content)
            try result.encode(baseRevision, forKey: .baseRevision)
            try result.encode(metadata, forKey: .metadata)
        case .writeCasOk(let uri, let baseRevision, let metadata):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(uri, forKey: .uri)
            try result.encode(baseRevision, forKey: .baseRevision)
            try result.encode(metadata, forKey: .metadata)
        case .writeCasConflict(let info):
            try container.encode(info, forKey: .result)
        case .list(let uri, let entries):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(uri, forKey: .uri)
            try result.encode(entries, forKey: .entries)
        case .renameOk(let from, let to):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(from, forKey: .from)
            try result.encode(to, forKey: .to)
        case .removeOk(let uri):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(uri, forKey: .uri)
        case .watchAck(let uri):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(uri, forKey: .uri)
        case .unwatchAck(let uri):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(uri, forKey: .uri)
        case .watchEvent(let event):
            try container.encode(event, forKey: .result)
        case .searchMatch(let match):
            try container.encode(match, forKey: .result)
        case .searchDone(let totalMatches, let truncated):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(totalMatches, forKey: .totalMatches)
            try result.encode(truncated, forKey: .truncated)
        case .execOutput(let stdout, let stderr):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(stdout, forKey: .stdout)
            try result.encode(stderr, forKey: .stderr)
        case .execDone(let exitCode):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encodeNullable(exitCode, forKey: .exitCode)
        case .lspStreamStarted(let streamId):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(streamId, forKey: .streamId)
        case .lspStreamChunk(let chunk):
            try container.encode(chunk, forKey: .result)
        case .lspStreamCanceled(let streamId):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(streamId, forKey: .streamId)
        case .lspStreamExit(let exit):
            try container.encode(exit, forKey: .result)
        case .canceled(let targetId):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(targetId, forKey: .targetId)
        case .error(let err):
            try container.encode(err, forKey: .result)
        }
    }
}

/// Alias matching JSON-RPC notification terminology for unsolicited daemon events.
public typealias SystemNotification = WatchEvent

private extension KeyedEncodingContainer {
    mutating func encodeNullable<T: Encodable>(_ value: T?, forKey key: Key) throws {
        if let value {
            try encode(value, forKey: key)
        } else {
            try encodeNil(forKey: key)
        }
    }
}
