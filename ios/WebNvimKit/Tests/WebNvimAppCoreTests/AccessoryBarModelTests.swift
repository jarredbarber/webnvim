import Testing
@testable import WebNvimAppCore

@Suite("AccessoryBarModel")
struct AccessoryBarModelTests {
    @Test("Mode classification matches AccessoryBar.ts rules")
    func modeClassification() {
        #expect(classifyNeovimMode("normal") == .normal)
        #expect(classifyNeovimMode("visual") == .normal)
        #expect(classifyNeovimMode("operator") == .normal)
        #expect(classifyNeovimMode("insert") == .insert)
        #expect(classifyNeovimMode("insert_completion") == .insert)
        #expect(classifyNeovimMode("replace") == .insert)
        #expect(classifyNeovimMode("cmdline_normal") == .insert)
        #expect(classifyNeovimMode("terminal") == .insert)
    }

    @Test("Mode-aware item lists expose core, arrow, and mode-specific keys")
    func modeAwareItems() {
        var model = AccessoryBarModel()
        let normalLabels = model.items.map(\.label)
        #expect(normalLabels.contains("Esc"))
        #expect(normalLabels.contains("Tab"))
        #expect(normalLabels.contains("Ctrl"))
        #expect(normalLabels.contains("/"))
        #expect(normalLabels.contains(":"))
        #expect(normalLabels.contains("←"))
        #expect(normalLabels.contains("↓"))
        #expect(normalLabels.contains("↑"))
        #expect(normalLabels.contains("→"))
        #expect(normalLabels.contains("Leader"))
        #expect(normalLabels.contains("Undo"))
        #expect(normalLabels.contains("Redo"))
        #expect(!normalLabels.contains("C-n"))

        model.setMode("insert")
        #expect(model.modeGroup == .insert)
        let insertLabels = model.items.map(\.label)
        #expect(insertLabels.contains("Esc"))
        #expect(insertLabels.contains("Tab"))
        #expect(insertLabels.contains("Ctrl"))
        #expect(insertLabels.contains("/"))
        #expect(insertLabels.contains(":"))
        #expect(insertLabels.contains("←"))
        #expect(insertLabels.contains("C-n"))
        #expect(insertLabels.contains("C-p"))
        #expect(insertLabels.contains("C-y"))
        #expect(!insertLabels.contains("Undo"))
    }

    @Test("Sticky Ctrl modifies next single key or text input and resets afterward")
    func stickyCtrlLifecycle() throws {
        var model = AccessoryBarModel()
        let ctrlItem = try #require(model.items.first { $0.label == "Ctrl" })

        #expect(model.tap(ctrlItem) == nil)
        #expect(model.sticky.ctrl)

        let textResult = model.encodeText("r")
        #expect(textResult == "<C-r>")
        #expect(!model.sticky.ctrl)

        // Toggle Ctrl again, then tap Undo ('u') -> <C-u>
        #expect(model.tap(ctrlItem) == nil)
        #expect(model.sticky.ctrl)
        let undoItem = try #require(model.items.first { $0.label == "Undo" })
        #expect(model.tap(undoItem) == "<C-u>")
        #expect(!model.sticky.ctrl)
    }

    @Test("Multi-key macro preserves sticky modifier")
    func macroPreservesSticky() throws {
        var model = AccessoryBarModel(customKeys: [AccessoryCustomKey(label: "Save", keys: ":w<CR>")])
        model.toggleSticky(.ctrl)
        let saveItem = try #require(model.items.first { $0.label == "Save" })

        #expect(model.tap(saveItem) == ":w<CR>")
        #expect(model.sticky.ctrl)
    }
}
