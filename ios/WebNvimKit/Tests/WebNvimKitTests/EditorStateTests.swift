import Testing
@testable import WebNvimKit

@Suite("EditorState and BufferSyncState")
struct EditorStateTests {
    @Test("Redraw updates grid lines, highlights, scroll, clear, cursor, and mode")
    func redrawGridLineResizeScrollCursorAndMode() {
        var state = EditorState()

        let batch: [MsgpackValue] = [
            .array([.string("grid_resize"), .array([.int(1), .int(10), .int(4)])]),
            .array([.string("default_colors_set"), .array([.int(0xffffff), .int(0x101010), .int(0xff0000)])]),
            .array([
                .string("hl_attr_define"),
                .array([
                    .int(5),
                    .map([
                        .string("foreground"): .int(0x00ff00),
                        .string("bold"): .bool(true),
                    ]),
                    .map([:]),
                    .array([]),
                ]),
            ]),
            .array([
                .string("grid_line"),
                .array([
                    .int(1), .int(0), .int(0),
                    .array([
                        .array([.string("h"), .int(5)]),
                        .array([.string("i")]),
                        .array([.string("!"), .int(0), .int(2)]),
                    ]),
                ]),
            ]),
            .array([
                .string("grid_line"),
                .array([
                    .int(1), .int(1), .int(0),
                    .array([.array([.string("b"), .int(0), .int(3)])]),
                ]),
            ]),
            .array([.string("grid_cursor_goto"), .array([.int(1), .int(1), .int(2)])]),
            .array([
                .string("mode_info_set"),
                .array([
                    .bool(true),
                    .array([
                        .map([
                            .string("name"): .string("normal"),
                            .string("short_name"): .string("n"),
                            .string("cursor_shape"): .string("block"),
                        ]),
                        .map([
                            .string("name"): .string("insert"),
                            .string("short_name"): .string("i"),
                            .string("cursor_shape"): .string("vertical"),
                            .string("cell_percentage"): .int(25),
                        ]),
                    ]),
                ]),
            ]),
            .array([.string("mode_change"), .array([.string("insert"), .int(1)])]),
            .array([.string("flush")]),
        ]

        let flushed = state.applyRedraw(params: batch)
        #expect(flushed)
        #expect(state.flushCount == 1)
        #expect(state.defaultColors == DefaultColors(fg: 0xffffff, bg: 0x101010, sp: 0xff0000))
        #expect(state.hlAttrs[5]?.fg == 0x00ff00)
        #expect(state.hlAttrs[5]?.bold == true)

        let grid = state.grids[1]
        #expect(grid?.cols == 10)
        #expect(grid?.rows == 4)
        #expect(grid?.rowText(0) == "hi!!      ")
        #expect(grid?.cell(row: 0, col: 0)?.hlId == 5)
        #expect(grid?.cell(row: 0, col: 1)?.hlId == 5)
        #expect(grid?.cell(row: 0, col: 2)?.hlId == 0)
        #expect(grid?.rowText(1) == "bbb       ")

        #expect(state.cursorGrid == 1)
        #expect(state.cursorRow == 1)
        #expect(state.cursorCol == 2)
        #expect(state.currentModeName == "insert")
        #expect(state.currentModeIndex == 1)
        #expect(state.activeModeInfo?.cursorShape == .vertical)
        #expect(state.activeModeInfo?.cellPercentage == 25)

        let scrollBatch: [MsgpackValue] = [
            .array([.string("grid_scroll"), .array([.int(1), .int(0), .int(4), .int(0), .int(10), .int(1), .int(0)])]),
            .array([.string("flush")]),
        ]
        _ = state.applyRedraw(params: scrollBatch)
        #expect(state.grids[1]?.rowText(0) == "bbb       ")
        #expect(state.grids[1]?.rowText(1) == "          ")

        _ = state.applyRedraw(params: [.array([.string("grid_clear"), .array([.int(1)])])])
        #expect(state.grids[1]?.rowText(0) == "          ")
    }

    @Test("BufferSyncState applies lines, changedtick, and detach events")
    func bufferSyncStateHandlesLinesChangedtickAndDetach() throws {
        var sync = BufferSyncState()
        let buf = try MsgpackValue.nvimHandle(kind: .buffer, id: 1)

        sync.applyNotification(
            method: WebNvimProtocol.nvimBufLinesEvent,
            params: [
                buf,
                .int(1),
                .int(0),
                .int(-1),
                .array([.string("first"), .string("second")]),
                .bool(false),
            ]
        )
        #expect(sync.buffers[1]?.lines == ["first", "second"])
        #expect(sync.buffers[1]?.changedtick == 1)

        sync.applyNotification(
            method: WebNvimProtocol.nvimBufLinesEvent,
            params: [
                buf,
                .int(2),
                .int(1),
                .int(1),
                .array([.string("inserted")]),
                .bool(false),
            ]
        )
        #expect(sync.buffers[1]?.lines == ["first", "inserted", "second"])
        #expect(sync.buffers[1]?.changedtick == 2)

        sync.applyNotification(
            method: WebNvimProtocol.nvimBufLinesEvent,
            params: [
                buf,
                .int(3),
                .int(1),
                .int(3),
                .array([.string("updated")]),
                .bool(false),
            ]
        )
        #expect(sync.buffers[1]?.lines == ["first", "updated"])

        sync.applyNotification(
            method: WebNvimProtocol.nvimBufChangedtickEvent,
            params: [buf, .int(9)]
        )
        #expect(sync.buffers[1]?.changedtick == 9)

        sync.applyNotification(
            method: WebNvimProtocol.nvimBufDetachEvent,
            params: [buf]
        )
        #expect(sync.buffers[1]?.detached == true)
    }
}
