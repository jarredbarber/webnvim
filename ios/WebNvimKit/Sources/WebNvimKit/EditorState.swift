import Foundation

public struct DefaultColors: Sendable, Equatable {
    public static let fallbackFg: UInt32 = 0xCDD6F4
    public static let fallbackBg: UInt32 = 0x1E1E2E
    public static let fallbackSp: UInt32 = 0xF38BA8

    public var fg: UInt32
    public var bg: UInt32
    public var sp: UInt32

    public init(fg: UInt32 = fallbackFg, bg: UInt32 = fallbackBg, sp: UInt32 = fallbackSp) {
        self.fg = fg
        self.bg = bg
        self.sp = sp
    }
}

public enum UnderlineStyle: Sendable, Equatable {
    case none
    case single
    case double
    case curl
    case dotted
    case dashed
}

public struct HlAttr: Sendable, Equatable {
    public var fg: UInt32?
    public var bg: UInt32?
    public var sp: UInt32?
    public var blend: UInt8
    public var reverse: Bool
    public var bold: Bool
    public var italic: Bool
    public var underline: UnderlineStyle
    public var strikethrough: Bool

    public init(
        fg: UInt32? = nil,
        bg: UInt32? = nil,
        sp: UInt32? = nil,
        blend: UInt8 = 0,
        reverse: Bool = false,
        bold: Bool = false,
        italic: Bool = false,
        underline: UnderlineStyle = .none,
        strikethrough: Bool = false
    ) {
        self.fg = fg
        self.bg = bg
        self.sp = sp
        self.blend = blend
        self.reverse = reverse
        self.bold = bold
        self.italic = italic
        self.underline = underline
        self.strikethrough = strikethrough
    }
}

public enum CursorShape: String, Sendable, Equatable {
    case block
    case vertical
    case horizontal
}

public struct ModeInfo: Sendable, Equatable {
    public var name: String
    public var shortName: String
    public var cursorShape: CursorShape
    public var cellPercentage: UInt16
    public var attrId: UInt64

    public init(
        name: String = "normal",
        shortName: String = "n",
        cursorShape: CursorShape = .block,
        cellPercentage: UInt16 = 0,
        attrId: UInt64 = 0
    ) {
        self.name = name
        self.shortName = shortName
        self.cursorShape = cursorShape
        self.cellPercentage = cellPercentage
        self.attrId = attrId
    }
}

public struct GridCell: Sendable, Equatable {
    public var text: String
    public var hlId: UInt64

    public init(text: String = " ", hlId: UInt64 = 0) {
        self.text = text
        self.hlId = hlId
    }
}

public struct Grid: Sendable, Equatable {
    public private(set) var cols: Int
    public private(set) var rows: Int
    public private(set) var cells: [GridCell]

    public init(cols: Int, rows: Int) {
        let safeCols = max(0, cols)
        let safeRows = max(0, rows)
        self.cols = safeCols
        self.rows = safeRows
        self.cells = Array(repeating: GridCell(), count: safeCols * safeRows)
    }

    public mutating func resize(cols newCols: Int, rows newRows: Int) {
        let safeCols = max(0, newCols)
        let safeRows = max(0, newRows)
        var next = Array(repeating: GridCell(), count: safeCols * safeRows)
        let copyRows = min(rows, safeRows)
        let copyCols = min(cols, safeCols)
        for r in 0..<copyRows {
            for c in 0..<copyCols {
                next[r * safeCols + c] = cells[r * cols + c]
            }
        }
        cols = safeCols
        rows = safeRows
        cells = next
    }

    public mutating func clear() {
        for i in cells.indices {
            cells[i] = GridCell()
        }
    }

    public func cell(row: Int, col: Int) -> GridCell? {
        guard row >= 0, row < rows, col >= 0, col < cols else {
            return nil
        }
        return cells[row * cols + col]
    }

    public mutating func setCell(row: Int, col: Int, text: String, hlId: UInt64) {
        guard row >= 0, row < rows, col >= 0, col < cols else {
            return
        }
        cells[row * cols + col] = GridCell(text: text, hlId: hlId)
    }

    public mutating func scroll(top: Int, bot: Int, left: Int, right: Int, rows deltaRows: Int, cols deltaCols: Int) {
        _ = deltaCols
        let t = max(0, min(top, rows))
        let b = max(0, min(bot, rows))
        let l = max(0, min(left, cols))
        let r = max(0, min(right, cols))
        guard t < b, l < r, deltaRows != 0 else { return }

        let height = b - t
        let shift = abs(deltaRows)
        if shift >= height {
            for row in t..<b {
                for col in l..<r {
                    cells[row * cols + col] = GridCell()
                }
            }
            return
        }

        if deltaRows > 0 {
            for row in t..<(b - shift) {
                let srcRow = row + shift
                for col in l..<r {
                    cells[row * cols + col] = cells[srcRow * cols + col]
                }
            }
            for row in (b - shift)..<b {
                for col in l..<r {
                    cells[row * cols + col] = GridCell()
                }
            }
        } else {
            for row in stride(from: b - 1, through: t + shift, by: -1) {
                let srcRow = row - shift
                for col in l..<r {
                    cells[row * cols + col] = cells[srcRow * cols + col]
                }
            }
            for row in t..<(t + shift) {
                for col in l..<r {
                    cells[row * cols + col] = GridCell()
                }
            }
        }
    }

    public func rowText(_ row: Int) -> String {
        guard row >= 0, row < rows, cols > 0 else { return "" }
        var out = ""
        out.reserveCapacity(cols)
        let start = row * cols
        for idx in start..<(start + cols) {
            let t = cells[idx].text
            if !t.isEmpty {
                out.append(t)
            }
        }
        return out
    }
}

public enum FloatAnchor: String, Sendable, Equatable {
    case nw = "NW"
    case ne = "NE"
    case sw = "SW"
    case se = "SE"

    public static func parse(_ raw: String) -> FloatAnchor {
        FloatAnchor(rawValue: raw.uppercased()) ?? .nw
    }
}

public enum WindowPlacementKind: Sendable, Equatable {
    case split(win: UInt64, startRow: Int, startCol: Int, width: Int, height: Int)
    case float(
        win: UInt64,
        anchor: FloatAnchor,
        anchorGrid: UInt64,
        anchorRow: Double,
        anchorCol: Double,
        focusable: Bool,
        zindex: Int64
    )
    case external(win: UInt64)
    case message(row: Int, scrolled: Bool, sepChar: String, zindex: Int64)
}

public struct WindowPlacement: Sendable, Equatable {
    public var kind: WindowPlacementKind
    public var hidden: Bool

    public init(kind: WindowPlacementKind, hidden: Bool = false) {
        self.kind = kind
        self.hidden = hidden
    }
}

public struct WinViewport: Sendable, Equatable {
    public var win: UInt64
    public var topline: UInt64
    public var botline: UInt64
    public var curline: UInt64
    public var curcol: UInt64
    public var lineCount: UInt64
    public var scrollDelta: Int64
}

/// Neovim UI grid, cursor, mode, highlight, and window-placement state machine.
public struct EditorState: Sendable, Equatable {
    public var grids: [UInt64: Grid] = [:]
    public var cursorGrid: UInt64 = 1
    public var cursorRow: Int = 0
    public var cursorCol: Int = 0
    public var defaultColors: DefaultColors = DefaultColors()
    public var hlAttrs: [UInt64: HlAttr] = [:]
    public var modes: [ModeInfo] = [ModeInfo()]
    public var cursorStyleEnabled: Bool = true
    public var currentModeName: String = "normal"
    public var currentModeIndex: Int = 0
    public var placements: [UInt64: WindowPlacement] = [:]
    public var viewports: [UInt64: WinViewport] = [:]
    public var flushCount: UInt64 = 0

    public init() {}

    public var activeModeInfo: ModeInfo? {
        guard currentModeIndex >= 0, currentModeIndex < modes.count else {
            return modes.first
        }
        return modes[currentModeIndex]
    }

    public mutating func ensureGrid(_ gridId: UInt64) {
        if grids[gridId] == nil {
            grids[gridId] = Grid(
                cols: Int(WebNvimProtocol.defaultCols),
                rows: Int(WebNvimProtocol.defaultRows)
            )
        }
    }

    /// Applies the `params` array of a `redraw` RPC notification and returns `true` if `flush` appeared.
    @discardableResult
    public mutating func applyRedraw(params: [MsgpackValue]) -> Bool {
        var flushed = false
        for groupValue in params {
            guard let group = groupValue.arrayValue,
                  let eventName = group.first?.stringValue
            else {
                continue
            }
            if eventName == "flush" {
                flushCount &+= 1
                flushed = true
                continue
            }
            for argsValue in group.dropFirst() {
                guard let args = argsValue.arrayValue else { continue }
                applyEvent(name: eventName, args: args)
            }
        }
        return flushed
    }

    private mutating func applyEvent(name: String, args: [MsgpackValue]) {
        switch name {
        case "grid_resize" where args.count >= 3:
            let gridId = args[0].uintValue ?? 1
            let width = Int(args[1].intValue ?? Int64(WebNvimProtocol.defaultCols))
            let height = Int(args[2].intValue ?? Int64(WebNvimProtocol.defaultRows))
            if var grid = grids[gridId] {
                grid.resize(cols: width, rows: height)
                grids[gridId] = grid
            } else {
                grids[gridId] = Grid(cols: width, rows: height)
            }

        case "grid_clear" where args.count >= 1:
            let gridId = args[0].uintValue ?? 1
            grids[gridId]?.clear()

        case "grid_line" where args.count >= 4:
            let gridId = args[0].uintValue ?? 1
            let row = Int(args[1].intValue ?? 0)
            var col = Int(args[2].intValue ?? 0)
            guard let cells = args[3].arrayValue else { return }
            ensureGrid(gridId)
            var grid = grids[gridId]!
            var currentHl: UInt64 = 0
            for cellVal in cells {
                guard let cellArr = cellVal.arrayValue, !cellArr.isEmpty else { continue }
                let text = cellArr[0].stringValue ?? " "
                if cellArr.count >= 2, let hl = cellArr[1].uintValue {
                    currentHl = hl
                }
                let repeatCount: Int
                if cellArr.count >= 3, let rep = cellArr[2].intValue, rep >= 0 {
                    repeatCount = Int(rep)
                } else {
                    repeatCount = 1
                }
                let boundedCount = min(repeatCount, max(0, grid.cols - col))
                for offset in 0..<boundedCount {
                    grid.setCell(row: row, col: col + offset, text: text, hlId: currentHl)
                }
                col += repeatCount
            }
            grids[gridId] = grid

        case "grid_scroll" where args.count >= 7:
            let gridId = args[0].uintValue ?? 1
            let top = Int(args[1].intValue ?? 0)
            let bot = Int(args[2].intValue ?? 0)
            let left = Int(args[3].intValue ?? 0)
            let right = Int(args[4].intValue ?? 0)
            let deltaRows = Int(args[5].intValue ?? 0)
            let deltaCols = Int(args[6].intValue ?? 0)
            grids[gridId]?.scroll(top: top, bot: bot, left: left, right: right, rows: deltaRows, cols: deltaCols)

        case "grid_cursor_goto" where args.count >= 3:
            cursorGrid = args[0].uintValue ?? 1
            cursorRow = Int(args[1].intValue ?? 0)
            cursorCol = Int(args[2].intValue ?? 0)

        case "grid_destroy" where args.count >= 1:
            let gridId = args[0].uintValue ?? 0
            if gridId > 1 {
                grids.removeValue(forKey: gridId)
                placements.removeValue(forKey: gridId)
                viewports.removeValue(forKey: gridId)
            }

        case "win_pos" where args.count >= 6:
            let gridId = args[0].uintValue ?? 0
            let win = args[1].nvimHandleId ?? 0
            let startRow = Int(args[2].intValue ?? 0)
            let startCol = Int(args[3].intValue ?? 0)
            let width = Int(args[4].intValue ?? 0)
            let height = Int(args[5].intValue ?? 0)
            if gridId != 0 {
                ensureGrid(gridId)
                placements[gridId] = WindowPlacement(
                    kind: .split(win: win, startRow: startRow, startCol: startCol, width: width, height: height)
                )
            }

        case "win_float_pos" where args.count >= 8:
            let gridId = args[0].uintValue ?? 0
            let win = args[1].nvimHandleId ?? 0
            let anchor = FloatAnchor.parse(args[2].stringValue ?? "NW")
            let anchorGrid = args[3].uintValue ?? 1
            let anchorRow = args[4].doubleValue ?? 0
            let anchorCol = args[5].doubleValue ?? 0
            let focusable = args[6].boolValue ?? true
            let zindex = args[7].intValue ?? 50
            if gridId != 0 {
                ensureGrid(gridId)
                placements[gridId] = WindowPlacement(
                    kind: .float(
                        win: win,
                        anchor: anchor,
                        anchorGrid: anchorGrid,
                        anchorRow: anchorRow,
                        anchorCol: anchorCol,
                        focusable: focusable,
                        zindex: zindex
                    )
                )
            }

        case "win_external_pos" where args.count >= 2:
            let gridId = args[0].uintValue ?? 0
            let win = args[1].nvimHandleId ?? 0
            if gridId > 1 {
                placements[gridId] = WindowPlacement(kind: .external(win: win))
            }

        case "win_hide" where args.count >= 1:
            let gridId = args[0].uintValue ?? 0
            if gridId > 1 {
                placements[gridId]?.hidden = true
            }

        case "win_close" where args.count >= 1:
            let gridId = args[0].uintValue ?? 0
            if gridId > 1 {
                placements.removeValue(forKey: gridId)
            }

        case "win_viewport" where args.count >= 6:
            let gridId = args[0].uintValue ?? 0
            if gridId != 0 {
                viewports[gridId] = WinViewport(
                    win: args[1].nvimHandleId ?? 0,
                    topline: args[2].uintValue ?? 0,
                    botline: args[3].uintValue ?? 0,
                    curline: args[4].uintValue ?? 0,
                    curcol: args[5].uintValue ?? 0,
                    lineCount: args.count >= 7 ? (args[6].uintValue ?? 0) : 0,
                    scrollDelta: args.count >= 8 ? (args[7].intValue ?? 0) : 0
                )
            }

        case "msg_set_pos" where args.count >= 4:
            let gridId = args[0].uintValue ?? 0
            if gridId > 1 {
                ensureGrid(gridId)
                placements[gridId] = WindowPlacement(
                    kind: .message(
                        row: Int(args[1].intValue ?? 0),
                        scrolled: args[2].boolValue ?? false,
                        sepChar: args[3].stringValue ?? " ",
                        zindex: args.count >= 5 ? (args[4].intValue ?? 200) : 200
                    )
                )
            }

        case "default_colors_set" where args.count >= 3:
            if let fg = parseRGB(args[0]) { defaultColors.fg = fg }
            if let bg = parseRGB(args[1]) { defaultColors.bg = bg }
            if let sp = parseRGB(args[2]) { defaultColors.sp = sp }

        case "hl_attr_define" where args.count >= 2:
            let id = args[0].uintValue ?? 0
            var attr = HlAttr()
            if let map = args[1].mapValue {
                if let fg = map[.string("foreground")].flatMap(parseRGB) { attr.fg = fg }
                if let bg = map[.string("background")].flatMap(parseRGB) { attr.bg = bg }
                if let sp = map[.string("special")].flatMap(parseRGB) { attr.sp = sp }
                if let blend = map[.string("blend")]?.uintValue { attr.blend = UInt8(min(100, blend)) }
                attr.reverse = map[.string("reverse")]?.boolValue ?? false
                attr.bold = map[.string("bold")]?.boolValue ?? false
                attr.italic = map[.string("italic")]?.boolValue ?? false
                attr.strikethrough = map[.string("strikethrough")]?.boolValue ?? false
                if map[.string("underline")]?.boolValue == true { attr.underline = .single }
                if map[.string("underdouble")]?.boolValue == true { attr.underline = .double }
                if map[.string("undercurl")]?.boolValue == true { attr.underline = .curl }
                if map[.string("underdotted")]?.boolValue == true { attr.underline = .dotted }
                if map[.string("underdashed")]?.boolValue == true { attr.underline = .dashed }
            }
            hlAttrs[id] = attr

        case "mode_info_set" where args.count >= 2:
            cursorStyleEnabled = args[0].boolValue ?? true
            if let list = args[1].arrayValue {
                var parsed: [ModeInfo] = []
                parsed.reserveCapacity(list.count)
                for item in list {
                    var info = ModeInfo()
                    if let map = item.mapValue {
                        if let name = map[.string("name")]?.stringValue { info.name = name }
                        if let short = map[.string("short_name")]?.stringValue { info.shortName = short }
                        if let shape = map[.string("cursor_shape")]?.stringValue {
                            info.cursorShape = CursorShape(rawValue: shape) ?? .block
                        }
                        if let pct = map[.string("cell_percentage")]?.uintValue {
                            info.cellPercentage = UInt16(min(100, pct))
                        }
                        if let attrId = map[.string("attr_id")]?.uintValue {
                            info.attrId = attrId
                        }
                    }
                    parsed.append(info)
                }
                if !parsed.isEmpty {
                    modes = parsed
                }
            }

        case "mode_change" where args.count >= 2:
            if let mode = args[0].stringValue {
                currentModeName = mode
            }
            if let idx = args[1].intValue, idx >= 0 {
                currentModeIndex = Int(idx)
            }

        default:
            break
        }
    }

    private func parseRGB(_ value: MsgpackValue) -> UInt32? {
        guard let intVal = value.intValue, intVal >= 0 else { return nil }
        return UInt32(intVal) & 0x00FF_FFFF
    }
}

public struct BufferDocument: Sendable, Equatable {
    public var handleId: UInt64
    public var changedtick: Int64?
    public var lines: [String]
    public var more: Bool
    public var detached: Bool

    public init(
        handleId: UInt64,
        changedtick: Int64? = nil,
        lines: [String] = [],
        more: Bool = false,
        detached: Bool = false
    ) {
        self.handleId = handleId
        self.changedtick = changedtick
        self.lines = lines
        self.more = more
        self.detached = detached
    }
}

/// Synchronizes Neovim buffer line events (`nvim_buf_lines_event`, `nvim_buf_changedtick_event`, `nvim_buf_detach_event`).
public struct BufferSyncState: Sendable, Equatable {
    public var buffers: [UInt64: BufferDocument] = [:]

    public init() {}

    public mutating func applyNotification(method: String, params: [MsgpackValue]) {
        switch method {
        case WebNvimProtocol.nvimBufLinesEvent where params.count >= 6:
            guard let bufId = params[0].nvimHandleId else { return }
            let changedtick = params[1].intValue
            let firstLineRaw = params[2].intValue ?? 0
            let lastLineRaw = params[3].intValue ?? -1
            let lineData = (params[4].arrayValue ?? []).map { $0.stringValue ?? "" }
            let more = params[5].boolValue ?? false

            var doc = buffers[bufId] ?? BufferDocument(handleId: bufId)
            doc.detached = false
            if let changedtick {
                doc.changedtick = changedtick
            }
            doc.more = more

            let count = doc.lines.count
            let start = max(0, min(Int(firstLineRaw), count))
            let end: Int
            if lastLineRaw < 0 {
                end = count
            } else {
                end = max(start, min(Int(lastLineRaw), count))
            }
            doc.lines.replaceSubrange(start..<end, with: lineData)
            buffers[bufId] = doc

        case WebNvimProtocol.nvimBufChangedtickEvent where params.count >= 2:
            guard let bufId = params[0].nvimHandleId else { return }
            var doc = buffers[bufId] ?? BufferDocument(handleId: bufId)
            doc.changedtick = params[1].intValue
            buffers[bufId] = doc

        case WebNvimProtocol.nvimBufDetachEvent where params.count >= 1:
            guard let bufId = params[0].nvimHandleId else { return }
            var doc = buffers[bufId] ?? BufferDocument(handleId: bufId)
            doc.detached = true
            buffers[bufId] = doc

        default:
            break
        }
    }
}
