import Foundation

/// Single-source protocol constants matching `crates/webnvim-protocol/src/lib.rs`.
public enum WebNvimProtocol {
    public static let defaultHost = "127.0.0.1"
    public static let defaultPort: UInt16 = 3000
    public static let defaultCols: UInt16 = 80
    public static let defaultRows: UInt16 = 24
    public static let defaultWsHeartbeatSecs: UInt64 = 25
    public static let defaultEphemeralTTLSecs: UInt64 = 1800

    public static let wsRoute = "/ws"
    public static let wsSessionPrefix = "/ws/session"

    public static let healthRoute = "/api/health"
    public static let settingsRoute = "/api/settings"
    public static let sessionsRoute = "/api/sessions"
    public static let imagesRoute = "/api/images"
    public static let filesRoute = "/api/files"
    public static let filesSearchRoute = "/api/files/search"

    public static let previewPagePrefix = "/p"
    public static let previewContentRoute = "/api/preview/content"
    public static let previewAssetRoute = "/api/preview/asset"
    public static let previewEventsRoute = "/api/preview/events"

    public static let rpcRequest: UInt64 = 0
    public static let rpcResponse: UInt64 = 1
    public static let rpcNotification: UInt64 = 2

    public static let nvimUiAttach = "nvim_ui_attach"
    public static let nvimUiDetach = "nvim_ui_detach"
    public static let nvimUiTryResize = "nvim_ui_try_resize"
    public static let nvimInput = "nvim_input"
    public static let nvimInputMouse = "nvim_input_mouse"
    public static let nvimCommand = "nvim_command"
    public static let nvimEval = "nvim_eval"
    public static let nvimExecLua = "nvim_exec_lua"
    public static let nvimGetMode = "nvim_get_mode"
    public static let redrawMethod = "redraw"

    public static let nvimBufAttach = "nvim_buf_attach"
    public static let nvimBufDetach = "nvim_buf_detach"
    public static let nvimBufGetLines = "nvim_buf_get_lines"
    public static let nvimBufSetLines = "nvim_buf_set_lines"
    public static let nvimBufLinesEvent = "nvim_buf_lines_event"
    public static let nvimBufChangedtickEvent = "nvim_buf_changedtick_event"
    public static let nvimBufDetachEvent = "nvim_buf_detach_event"

    public static let webnvimEnvVar = "WEBNVIM"

    public static let notifyClipboardSet = "webnvim_clipboard_set"
    public static let notifyImage = "webnvim_image"
    public static let notifyPreview = "webnvim_preview"
    public static let notifyMode = "webnvim_mode"
    public static let notifySplitZoom = "webnvim_split_zoom"
    public static let requestClipboardGet = "webnvim_clipboard_get"

    public static let imageActionPlace = "place"
    public static let imageActionUpdate = "update"
    public static let imageActionClear = "clear"
    public static let imageActionSync = "sync"

    public static let previewEventChange = "change"
    public static let previewEventSave = "save"

    public static func encodePathSegment(_ id: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#")
        return id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
    }

    public static func sessionRoute(id: String) -> String {
        "\(sessionsRoute)/\(encodePathSegment(id))"
    }

    public static func sessionBuffersRoute(id: String) -> String {
        "\(sessionRoute(id: id))/buffers"
    }

    public static func sessionOpenRoute(id: String) -> String {
        "\(sessionRoute(id: id))/open"
    }

    public static func wsSessionRoute(id: String) -> String {
        "\(wsSessionPrefix)/\(encodePathSegment(id))"
    }
}

public struct HealthResponse: Codable, Sendable, Equatable {
    public var status: String
    public var nvimPid: UInt32?
    public var sessionId: String?

    enum CodingKeys: String, CodingKey {
        case status
        case nvimPid = "nvim_pid"
        case sessionId = "session_id"
    }

    public init(status: String, nvimPid: UInt32? = nil, sessionId: String? = nil) {
        self.status = status
        self.nvimPid = nvimPid
        self.sessionId = sessionId
    }
}

public struct OkResponse: Codable, Sendable, Equatable {
    public var ok: Bool

    public init(ok: Bool) {
        self.ok = ok
    }
}

public struct ServerSettings: Codable, Sendable, Equatable {
    public var defaultBaseDir: String
    public var ephemeralTTLSecs: UInt64

    enum CodingKeys: String, CodingKey {
        case defaultBaseDir = "default_base_dir"
        case ephemeralTTLSecs = "ephemeral_ttl_secs"
    }

    public init(defaultBaseDir: String, ephemeralTTLSecs: UInt64 = WebNvimProtocol.defaultEphemeralTTLSecs) {
        self.defaultBaseDir = defaultBaseDir
        self.ephemeralTTLSecs = ephemeralTTLSecs
    }
}

public enum SessionMode: Codable, Sendable, Equatable {
    case normal
    case insert
    case visual
    case replace
    case cmdline
    case terminal
    case other(String)

    enum OtherCodingKeys: String, CodingKey {
        case other
    }

    public static func fromNvimMode(_ mode: String) -> SessionMode {
        guard let first = mode.first else { return .normal }
        switch first {
        case "n": return .normal
        case "i": return .insert
        case "v", "V", "\u{16}", "s", "S", "\u{13}": return .visual
        case "R", "r": return .replace
        case "c": return .cmdline
        case "t": return .terminal
        default: return .other(mode)
        }
    }

    public var rawLabel: String {
        switch self {
        case .normal: return "normal"
        case .insert: return "insert"
        case .visual: return "visual"
        case .replace: return "replace"
        case .cmdline: return "cmdline"
        case .terminal: return "terminal"
        case .other(let s): return s
        }
    }

    public init(from decoder: any Decoder) throws {
        if let container = try? decoder.singleValueContainer(),
           let str = try? container.decode(String.self)
        {
            switch str {
            case "normal": self = .normal
            case "insert": self = .insert
            case "visual": self = .visual
            case "replace": self = .replace
            case "cmdline": self = .cmdline
            case "terminal": self = .terminal
            default: self = .other(str)
            }
            return
        }
        let keyed = try decoder.container(keyedBy: OtherCodingKeys.self)
        let otherValue = try keyed.decode(String.self, forKey: .other)
        self = .other(otherValue)
    }

    public func encode(to encoder: any Encoder) throws {
        switch self {
        case .normal, .insert, .visual, .replace, .cmdline, .terminal:
            var container = encoder.singleValueContainer()
            try container.encode(rawLabel)
        case .other(let value):
            var keyed = encoder.container(keyedBy: OtherCodingKeys.self)
            try keyed.encode(value, forKey: .other)
        }
    }
}

public struct SessionInfo: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var title: String
    public var cwd: String
    public var mode: SessionMode
    public var pid: UInt32?
    public var cols: UInt16
    public var rows: UInt16
    public var pinned: Bool
    public var active: Bool
    public var dirty: Bool
    public var lastActiveAt: UInt64

    enum CodingKeys: String, CodingKey {
        case id, title, cwd, mode, pid, cols, rows, pinned, active, dirty
        case lastActiveAt = "last_active_at"
    }

    public init(
        id: String,
        title: String,
        cwd: String,
        mode: SessionMode,
        pid: UInt32?,
        cols: UInt16,
        rows: UInt16,
        pinned: Bool,
        active: Bool,
        dirty: Bool,
        lastActiveAt: UInt64
    ) {
        self.id = id
        self.title = title
        self.cwd = cwd
        self.mode = mode
        self.pid = pid
        self.cols = cols
        self.rows = rows
        self.pinned = pinned
        self.active = active
        self.dirty = dirty
        self.lastActiveAt = lastActiveAt
    }
}

public struct CreateSessionRequest: Codable, Sendable, Equatable {
    public var title: String?
    public var cwd: String?
    public var file: String?
    public var pinned: Bool?

    public init(
        title: String? = nil,
        cwd: String? = nil,
        file: String? = nil,
        pinned: Bool? = nil
    ) {
        self.title = title
        self.cwd = cwd
        self.file = file
        self.pinned = pinned
    }
}

public struct UpdateSessionRequest: Codable, Sendable, Equatable {
    public var title: String?
    public var pinned: Bool?

    public init(title: String? = nil, pinned: Bool? = nil) {
        self.title = title
        self.pinned = pinned
    }
}

public enum FileEntryKind: String, Codable, Sendable, Equatable {
    case directory
    case file
}

public struct FileBreadcrumb: Codable, Sendable, Equatable {
    public var name: String
    public var path: String

    public init(name: String, path: String) {
        self.name = name
        self.path = path
    }
}

public struct FileEntry: Codable, Sendable, Equatable {
    public var name: String
    public var path: String
    public var kind: FileEntryKind
    public var isDir: Bool
    public var size: UInt64?
    public var modifiedAt: UInt64?

    enum CodingKeys: String, CodingKey {
        case name, path, kind, size
        case isDir = "is_dir"
        case modifiedAt = "modified_at"
    }

    public init(
        name: String,
        path: String,
        kind: FileEntryKind,
        isDir: Bool,
        size: UInt64? = nil,
        modifiedAt: UInt64? = nil
    ) {
        self.name = name
        self.path = path
        self.kind = kind
        self.isDir = isDir
        self.size = size
        self.modifiedAt = modifiedAt
    }
}

public struct FileListResponse: Codable, Sendable, Equatable {
    public var root: String
    public var path: String
    public var breadcrumbs: [FileBreadcrumb]
    public var entries: [FileEntry]

    public init(
        root: String,
        path: String,
        breadcrumbs: [FileBreadcrumb],
        entries: [FileEntry]
    ) {
        self.root = root
        self.path = path
        self.breadcrumbs = breadcrumbs
        self.entries = entries
    }
}

public struct FileSearchHit: Codable, Sendable, Equatable {
    public var name: String
    public var path: String
    public var score: Int64
    public var positions: [Int]
    public var size: UInt64?
    public var modifiedAt: UInt64?

    enum CodingKeys: String, CodingKey {
        case name, path, score, positions, size
        case modifiedAt = "modified_at"
    }

    public init(
        name: String,
        path: String,
        score: Int64,
        positions: [Int],
        size: UInt64? = nil,
        modifiedAt: UInt64? = nil
    ) {
        self.name = name
        self.path = path
        self.score = score
        self.positions = positions
        self.size = size
        self.modifiedAt = modifiedAt
    }
}

public struct FileSearchResponse: Codable, Sendable, Equatable {
    public var root: String
    public var query: String
    public var truncated: Bool
    public var hits: [FileSearchHit]

    public init(root: String, query: String, truncated: Bool, hits: [FileSearchHit]) {
        self.root = root
        self.query = query
        self.truncated = truncated
        self.hits = hits
    }
}

public struct SessionBufferInfo: Codable, Sendable, Equatable {
    public var bufnr: UInt64
    public var name: String
    public var displayPath: String
    public var relPath: String?
    public var listed: Bool
    public var loaded: Bool
    public var modified: Bool
    public var current: Bool

    enum CodingKeys: String, CodingKey {
        case bufnr, name, listed, loaded, modified, current
        case displayPath = "display_path"
        case relPath = "rel_path"
    }

    public init(
        bufnr: UInt64,
        name: String,
        displayPath: String,
        relPath: String? = nil,
        listed: Bool,
        loaded: Bool,
        modified: Bool,
        current: Bool
    ) {
        self.bufnr = bufnr
        self.name = name
        self.displayPath = displayPath
        self.relPath = relPath
        self.listed = listed
        self.loaded = loaded
        self.modified = modified
        self.current = current
    }
}

public struct SessionBuffersResponse: Codable, Sendable, Equatable {
    public var sessionId: String
    public var buffers: [SessionBufferInfo]

    enum CodingKeys: String, CodingKey {
        case sessionId = "session_id"
        case buffers
    }

    public init(sessionId: String, buffers: [SessionBufferInfo]) {
        self.sessionId = sessionId
        self.buffers = buffers
    }
}

public struct OpenInSessionRequest: Codable, Sendable, Equatable {
    public var path: String?
    public var bufnr: UInt64?

    public init(path: String? = nil, bufnr: UInt64? = nil) {
        self.path = path
        self.bufnr = bufnr
    }
}

public struct SplitZoomNotificationPayload: Codable, Sendable, Equatable {
    public var zoomed: Bool
    public var tabpage: UInt64
    public var winId: UInt64

    enum CodingKeys: String, CodingKey {
        case zoomed, tabpage
        case winId = "win_id"
    }

    public init(zoomed: Bool, tabpage: UInt64, winId: UInt64) {
        self.zoomed = zoomed
        self.tabpage = tabpage
        self.winId = winId
    }
}

public enum PreviewEventKind: String, Codable, Sendable, Equatable {
    case change
    case save
}

public enum ImageAction: String, Codable, Sendable, Equatable {
    case place
    case update
    case clear
    case sync
}

public enum ImageAnchor: String, Codable, Sendable, Equatable {
    case buffer
    case grid
}

public enum ImageFit: String, Codable, Sendable, Equatable {
    case contain
    case fill
}

public struct ImageNotificationPayload: Codable, Sendable, Equatable {
    public var action: ImageAction
    public var imageId: String?
    public var gridId: UInt64?
    public var winId: UInt64?
    public var bufnr: UInt64?
    public var row: Double?
    public var col: Double?
    public var width: Double?
    public var height: Double?
    public var pixelWidth: UInt32?
    public var pixelHeight: UInt32?
    public var zindex: Int32?
    public var src: String?
    public var hash: String?
    public var anchor: ImageAnchor?
    public var fit: ImageFit?
    public var topline: UInt64?
    public var leftcol: UInt64?
    public var textoff: UInt64?
    public var placements: [ImageNotificationPayload]?

    enum CodingKeys: String, CodingKey {
        case action, row, col, width, height, zindex, src, hash, anchor, fit, topline, leftcol, textoff, placements
        case imageId = "image_id"
        case gridId = "grid_id"
        case winId = "win_id"
        case bufnr
        case pixelWidth = "pixel_width"
        case pixelHeight = "pixel_height"
    }

    public init(
        action: ImageAction,
        imageId: String? = nil,
        gridId: UInt64? = nil,
        winId: UInt64? = nil,
        bufnr: UInt64? = nil,
        row: Double? = nil,
        col: Double? = nil,
        width: Double? = nil,
        height: Double? = nil,
        pixelWidth: UInt32? = nil,
        pixelHeight: UInt32? = nil,
        zindex: Int32? = nil,
        src: String? = nil,
        hash: String? = nil,
        anchor: ImageAnchor? = nil,
        fit: ImageFit? = nil,
        topline: UInt64? = nil,
        leftcol: UInt64? = nil,
        textoff: UInt64? = nil,
        placements: [ImageNotificationPayload]? = nil
    ) {
        self.action = action
        self.imageId = imageId
        self.gridId = gridId
        self.winId = winId
        self.bufnr = bufnr
        self.row = row
        self.col = col
        self.width = width
        self.height = height
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
        self.zindex = zindex
        self.src = src
        self.hash = hash
        self.anchor = anchor
        self.fit = fit
        self.topline = topline
        self.leftcol = leftcol
        self.textoff = textoff
        self.placements = placements
    }
}
