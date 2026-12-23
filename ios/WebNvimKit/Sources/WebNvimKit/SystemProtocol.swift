import Foundation

/// Protocol constants matching `crates/webnvim-protocol/src/lib.rs` and `messages.rs`.
public enum SystemProtocolConstants {
    public static let jsonRpcVersion = "2.0"
    public static let wsRoute = "/ws"
    public static let apiHealthRoute = "/api/health"
    public static let fsRoutePrefix = "/api/fs"
    public static let fsStatRoute = "/api/fs/stat"
    public static let fsReaddirRoute = "/api/fs/readdir"
    public static let fsReadRoute = "/api/fs/read"
    public static let fsWriteRoute = "/api/fs/write"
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

    public static func childURI(of directoryURI: String, name: String) -> String {
        let basePath = normalizedDirectoryPath(filePath(from: directoryURI))
        var cleanName = name
        while cleanName.hasPrefix("./") {
            cleanName.removeFirst(2)
        }
        while cleanName.hasPrefix("/") {
            cleanName.removeFirst()
        }
        if cleanName.isEmpty || cleanName == "." {
            return file(basePath)
        }
        if basePath == "/" {
            return file("/\(cleanName)")
        }
        return file("\(basePath)/\(cleanName)")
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

/// Response from `GET /api/health`.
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

// MARK: - HTTP `/api/fs/*` Wire DTOs

private enum PosixMode {
    static let fileTypeMask: UInt32 = 0o170_000
    static let directoryType: UInt32 = 0o040_000
    static let symlinkType: UInt32 = 0o120_000
    static let writeBitsMask: UInt32 = 0o222
}

/// Response from `GET /api/fs/stat`.
public struct HostFsStat: Codable, Sendable, Equatable {
    public var mode: UInt32
    public var size: UInt64
    public var ino: UInt64
    public var rdev: UInt64
    public var nlink: UInt64
    public var uid: UInt32
    public var gid: UInt32
    public var atimeMs: Int64
    public var mtimeMs: Int64
    public var ctimeMs: Int64
    public var blksize: UInt64
    public var blocks: UInt64

    enum CodingKeys: String, CodingKey {
        case mode, size, ino, rdev, nlink, uid, gid
        case atimeMs = "atime_ms"
        case mtimeMs = "mtime_ms"
        case ctimeMs = "ctime_ms"
        case blksize, blocks
    }

    public init(
        mode: UInt32,
        size: UInt64,
        ino: UInt64,
        rdev: UInt64,
        nlink: UInt64,
        uid: UInt32,
        gid: UInt32,
        atimeMs: Int64,
        mtimeMs: Int64,
        ctimeMs: Int64,
        blksize: UInt64,
        blocks: UInt64
    ) {
        self.mode = mode
        self.size = size
        self.ino = ino
        self.rdev = rdev
        self.nlink = nlink
        self.uid = uid
        self.gid = gid
        self.atimeMs = atimeMs
        self.mtimeMs = mtimeMs
        self.ctimeMs = ctimeMs
        self.blksize = blksize
        self.blocks = blocks
    }

    public var isDirectory: Bool {
        (mode & PosixMode.fileTypeMask) == PosixMode.directoryType
    }

    public var isSymlink: Bool {
        (mode & PosixMode.fileTypeMask) == PosixMode.symlinkType
    }

    public var isReadonly: Bool {
        (mode & PosixMode.writeBitsMask) == 0
    }
}

/// Entry item returned inside `GET /api/fs/readdir`.
public struct HostFsDirEntry: Codable, Sendable, Equatable {
    public var name: String
    public var mode: UInt32
    public var rdev: UInt64
    public var ino: UInt64
    public var size: UInt64
    /// Stat of a symlink's target. Absent for non-symlinks, unresolvable links, and older daemons.
    public var targetStat: HostFsStat?

    enum CodingKeys: String, CodingKey {
        case name, mode, rdev, ino, size
        case targetStat = "target_stat"
    }

    public init(
        name: String,
        mode: UInt32,
        rdev: UInt64,
        ino: UInt64,
        size: UInt64,
        targetStat: HostFsStat? = nil
    ) {
        self.name = name
        self.mode = mode
        self.rdev = rdev
        self.ino = ino
        self.size = size
        self.targetStat = targetStat
    }

    public var isDirectory: Bool {
        (mode & PosixMode.fileTypeMask) == PosixMode.directoryType
    }

    public var isSymlink: Bool {
        (mode & PosixMode.fileTypeMask) == PosixMode.symlinkType
    }

    public var isReadonly: Bool {
        (mode & PosixMode.writeBitsMask) == 0
    }
}

/// Response from `GET /api/fs/readdir`.
public struct HostFsReaddirResponse: Codable, Sendable, Equatable {
    public var entries: [HostFsDirEntry]

    public init(entries: [HostFsDirEntry]) {
        self.entries = entries
    }
}

/// Response from `PUT /api/fs/write`.
public struct HostFsWriteResult: Codable, Sendable, Equatable {
    public var written: Int
    public var size: UInt64
    public var mtimeMs: Int64

    enum CodingKeys: String, CodingKey {
        case written
        case size
        case mtimeMs = "mtime_ms"
    }

    public init(written: Int, size: UInt64, mtimeMs: Int64) {
        self.written = written
        self.size = size
        self.mtimeMs = mtimeMs
    }
}

/// Structured error payload returned by `/api/fs/*`.
public struct HostFsErrorResponse: Codable, Sendable, Equatable {
    public var errno: String
    public var error: String

    public init(errno: String, error: String) {
        self.errno = errno
        self.error = error
    }
}

// MARK: - Client Editor Domain Models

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

/// Normalized file/directory metadata derived from `/api/fs/*` responses.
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

/// Metadata surfaced when pre-write CAS check detects a revision mismatch or deletion.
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

/// Search match parsed from host `rg --json` stream output.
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

/// Parses `rg --json` NDJSON match records into `SearchMatch`.
public enum RipgrepJSONParser {
    private struct Envelope: Decodable {
        var type: String
        var data: MatchData?

        enum CodingKeys: String, CodingKey {
            case type
            case data
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            let kind = try container.decode(String.self, forKey: .type)
            self.type = kind
            if kind == "match" {
                self.data = try? container.decode(MatchData.self, forKey: .data)
            } else {
                self.data = nil
            }
        }
    }

    private struct TextOrBytes: Decodable {
        var text: String?
    }

    private struct RawSubmatch: Decodable {
        var start: Int
        var end: Int
    }

    private struct MatchData: Decodable {
        var path: TextOrBytes
        var lines: TextOrBytes
        var lineNumber: UInt64?
        var absoluteOffset: UInt64?
        var submatches: [RawSubmatch]

        enum CodingKeys: String, CodingKey {
            case path
            case lines
            case lineNumber = "line_number"
            case absoluteOffset = "absolute_offset"
            case submatches
        }
    }

    public static func parseMatchLine(_ line: String, searchRootURI: String) -> SearchMatch? {
        let trimmed = stripLineEnding(line)
        guard !trimmed.isEmpty,
              let jsonData = trimmed.data(using: .utf8),
              let envelope = try? JSONDecoder().decode(Envelope.self, from: jsonData),
              envelope.type == "match",
              let data = envelope.data,
              let rawPath = data.path.text,
              let rawLine = data.lines.text
        else {
            return nil
        }

        let uri = rawPath.hasPrefix("/")
            ? SystemURI.file(rawPath)
            : SystemURI.childURI(of: searchRootURI, name: rawPath)

        let lineText = stripLineEnding(rawLine)
        let maxLen = lineText.utf8.count
        let submatches: [SearchSubmatch] = data.submatches.compactMap { sub in
            let start = max(0, min(sub.start, maxLen))
            let end = max(start, min(sub.end, maxLen))
            guard let s32 = UInt32(exactly: start), let e32 = UInt32(exactly: end) else {
                return nil
            }
            return SearchSubmatch(start: s32, end: e32)
        }
        let column = submatches.first?.start ?? 0

        return SearchMatch(
            uri: uri,
            lineNumber: data.lineNumber ?? 1,
            column: column,
            byteOffset: data.absoluteOffset ?? 0,
            lineText: lineText,
            submatches: submatches
        )
    }

    private static func stripLineEnding(_ value: String) -> String {
        var scalars = value.unicodeScalars
        if scalars.last == "\n" {
            scalars.removeLast()
        }
        if scalars.last == "\r" {
            scalars.removeLast()
        }
        return String(scalars)
    }
}

// MARK: - WebSocket `spawn_*` Protocol

/// Signal identifier for `SpawnKill` (either POSIX signal number or signal name).
public enum SpawnSignal: Codable, Sendable, Equatable {
    case number(Int32)
    case name(String)

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let num = try? container.decode(Int32.self) {
            self = .number(num)
            return
        }
        if let str = try? container.decode(String.self) {
            self = .name(str)
            return
        }
        throw DecodingError.typeMismatch(
            SpawnSignal.self,
            DecodingError.Context(
                codingPath: decoder.codingPath,
                debugDescription: "Expected Int32 or String for SpawnSignal"
            )
        )
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .number(let num):
            try container.encode(num)
        case .name(let name):
            try container.encode(name)
        }
    }
}

/// Request to spawn a host process with streaming stdin/stdout/stderr.
public struct SpawnStart: Codable, Sendable, Equatable {
    public var streamId: UInt64
    public var command: String
    public var args: [String]
    public var cwd: String?
    public var env: [String: String]
    public var clearEnv: Bool
    public var timeoutMs: UInt64?
    public var closeStdin: Bool
    public var stdinB64: String?

    enum CodingKeys: String, CodingKey {
        case streamId = "stream_id"
        case command
        case args
        case cwd
        case env
        case clearEnv = "clear_env"
        case timeoutMs = "timeout_ms"
        case closeStdin = "close_stdin"
        case stdinB64 = "stdin_b64"
    }

    public init(
        streamId: UInt64,
        command: String,
        args: [String] = [],
        cwd: String? = nil,
        env: [String: String] = [:],
        clearEnv: Bool = false,
        timeoutMs: UInt64? = nil,
        closeStdin: Bool = false,
        stdinB64: String? = nil
    ) {
        self.streamId = streamId
        self.command = command
        self.args = args
        self.cwd = cwd
        self.env = env
        self.clearEnv = clearEnv
        self.timeoutMs = timeoutMs
        self.closeStdin = closeStdin
        self.stdinB64 = stdinB64
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(streamId, forKey: .streamId)
        try container.encode(command, forKey: .command)
        try container.encode(args, forKey: .args)
        try container.encodeNullable(cwd, forKey: .cwd)
        try container.encode(env, forKey: .env)
        try container.encode(clearEnv, forKey: .clearEnv)
        try container.encodeNullable(timeoutMs, forKey: .timeoutMs)
        try container.encode(closeStdin, forKey: .closeStdin)
        try container.encodeNullable(stdinB64, forKey: .stdinB64)
    }
}

/// Stdin write and/or EOF payload for an active spawned process.
public struct SpawnStdin: Codable, Sendable, Equatable {
    public var streamId: UInt64
    public var dataB64: String
    public var eof: Bool

    enum CodingKeys: String, CodingKey {
        case streamId = "stream_id"
        case dataB64 = "data_b64"
        case eof
    }

    public init(streamId: UInt64, dataB64: String = "", eof: Bool = false) {
        self.streamId = streamId
        self.dataB64 = dataB64
        self.eof = eof
    }
}

/// Request to deliver a signal to an active spawned process.
public struct SpawnKill: Codable, Sendable, Equatable {
    public var streamId: UInt64
    public var signal: SpawnSignal?

    enum CodingKeys: String, CodingKey {
        case streamId = "stream_id"
        case signal
    }

    public init(streamId: UInt64, signal: SpawnSignal? = nil) {
        self.streamId = streamId
        self.signal = signal
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(streamId, forKey: .streamId)
        try container.encodeNullable(signal, forKey: .signal)
    }
}

/// Byte-exact base64-encoded stdout or stderr chunk from a spawned process.
public struct SpawnOutput: Codable, Sendable, Equatable {
    public var streamId: UInt64
    public var isStderr: Bool
    public var dataB64: String

    enum CodingKeys: String, CodingKey {
        case streamId = "stream_id"
        case isStderr = "is_stderr"
        case dataB64 = "data_b64"
    }

    public init(streamId: UInt64, isStderr: Bool, dataB64: String) {
        self.streamId = streamId
        self.isStderr = isStderr
        self.dataB64 = dataB64
    }
}

/// Notification emitted when a spawned process terminates.
public struct SpawnExit: Codable, Sendable, Equatable {
    public var streamId: UInt64
    public var exitCode: Int32?
    public var signal: Int32?
    public var timedOut: Bool

    enum CodingKeys: String, CodingKey {
        case streamId = "stream_id"
        case exitCode = "exit_code"
        case signal
        case timedOut = "timed_out"
    }

    public init(streamId: UInt64, exitCode: Int32? = nil, signal: Int32? = nil, timedOut: Bool = false) {
        self.streamId = streamId
        self.exitCode = exitCode
        self.signal = signal
        self.timedOut = timedOut
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(streamId, forKey: .streamId)
        try container.encodeNullable(exitCode, forKey: .exitCode)
        try container.encodeNullable(signal, forKey: .signal)
        try container.encode(timedOut, forKey: .timedOut)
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
    case spawnStart(SpawnStart)
    case spawnStdin(SpawnStdin)
    case spawnKill(SpawnKill)
    case cancel(targetId: RequestId)

    fileprivate var methodName: String {
        switch self {
        case .spawnStart: return "spawn_start"
        case .spawnStdin: return "spawn_stdin"
        case .spawnKill: return "spawn_kill"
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
        case targetId = "target_id"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        jsonrpc = try container.decode(String.self, forKey: .jsonrpc)
        id = try container.decode(RequestId.self, forKey: .id)
        let method = try container.decode(String.self, forKey: .method)

        switch method {
        case "spawn_start":
            request = .spawnStart(try container.decode(SpawnStart.self, forKey: .params))
        case "spawn_stdin":
            request = .spawnStdin(try container.decode(SpawnStdin.self, forKey: .params))
        case "spawn_kill":
            request = .spawnKill(try container.decode(SpawnKill.self, forKey: .params))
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
        case .spawnStart(let start):
            try container.encode(start, forKey: .params)
        case .spawnStdin(let stdin):
            try container.encode(stdin, forKey: .params)
        case .spawnKill(let kill):
            try container.encode(kill, forKey: .params)
        case .cancel(let targetId):
            var params = container.nestedContainer(keyedBy: ParamKeys.self, forKey: .params)
            try params.encode(targetId, forKey: .targetId)
        }
    }
}

/// Responses and streamed events sent from `webnvim-daemon` to client over `/ws`.
public enum SystemResponse: Sendable, Equatable {
    case spawnStarted(streamId: UInt64)
    case spawnStdinAck(streamId: UInt64)
    case spawnOutput(SpawnOutput)
    case spawnKillAck(streamId: UInt64)
    case spawnExit(SpawnExit)
    case canceled(targetId: RequestId)
    case error(ProtocolError)

    fileprivate var kindName: String {
        switch self {
        case .spawnStarted: return "spawn_started"
        case .spawnStdinAck: return "spawn_stdin_ack"
        case .spawnOutput: return "spawn_output"
        case .spawnKillAck: return "spawn_kill_ack"
        case .spawnExit: return "spawn_exit"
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
        case streamId = "stream_id"
        case targetId = "target_id"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        jsonrpc = try container.decode(String.self, forKey: .jsonrpc)
        id = try container.decodeIfPresent(RequestId.self, forKey: .id)
        let kind = try container.decode(String.self, forKey: .kind)

        switch kind {
        case "spawn_started":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .spawnStarted(streamId: try result.decode(UInt64.self, forKey: .streamId))
        case "spawn_stdin_ack":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .spawnStdinAck(streamId: try result.decode(UInt64.self, forKey: .streamId))
        case "spawn_output":
            response = .spawnOutput(try container.decode(SpawnOutput.self, forKey: .result))
        case "spawn_kill_ack":
            let result = try container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            response = .spawnKillAck(streamId: try result.decode(UInt64.self, forKey: .streamId))
        case "spawn_exit":
            response = .spawnExit(try container.decode(SpawnExit.self, forKey: .result))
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
        case .spawnStarted(let streamId):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(streamId, forKey: .streamId)
        case .spawnStdinAck(let streamId):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(streamId, forKey: .streamId)
        case .spawnOutput(let output):
            try container.encode(output, forKey: .result)
        case .spawnKillAck(let streamId):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(streamId, forKey: .streamId)
        case .spawnExit(let exit):
            try container.encode(exit, forKey: .result)
        case .canceled(let targetId):
            var result = container.nestedContainer(keyedBy: ResultKeys.self, forKey: .result)
            try result.encode(targetId, forKey: .targetId)
        case .error(let err):
            try container.encode(err, forKey: .result)
        }
    }
}

private extension KeyedEncodingContainer {
    mutating func encodeNullable<T: Encodable>(_ value: T?, forKey key: Key) throws {
        if let value {
            try encode(value, forKey: key)
        } else {
            try encodeNil(forKey: key)
        }
    }
}
