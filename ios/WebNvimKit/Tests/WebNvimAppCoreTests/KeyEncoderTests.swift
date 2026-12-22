import Testing
@testable import WebNvimAppCore

@Suite("KeyEncoder and HardwareKeyCommand")
struct KeyEncoderTests {
    @Test("Special keys encode to Neovim notation")
    func specialKeys() {
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .escape))?.encoded == "<Esc>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .tab))?.encoded == "<Tab>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .enter))?.encoded == "<CR>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .backspace))?.encoded == "<BS>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .delete))?.encoded == "<Del>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .up))?.encoded == "<Up>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .down))?.encoded == "<Down>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .left))?.encoded == "<Left>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .right))?.encoded == "<Right>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .home))?.encoded == "<Home>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .end))?.encoded == "<End>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .pageUp))?.encoded == "<PageUp>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .pageDown))?.encoded == "<PageDown>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .insert))?.encoded == "<Insert>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .function(1)))?.encoded == "<F1>")
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .function(12)))?.encoded == "<F12>")
    }

    @Test("Ctrl, Alt, Shift, and Command modifiers encode accurately")
    func modifiers() {
        #expect(
            KeyEncoder.encode(HardwareKeyCommand(key: .character("c"), modifiers: .control))?.encoded
                == "<C-c>"
        )
        #expect(
            KeyEncoder.encode(HardwareKeyCommand(key: .character("A"), modifiers: .control))?.encoded
                == "<C-a>"
        )
        #expect(
            KeyEncoder.encode(HardwareKeyCommand(key: .character("x"), modifiers: .alternate))?.encoded
                == "<M-x>"
        )
        #expect(
            KeyEncoder.encode(HardwareKeyCommand(key: .character("s"), modifiers: .command))?.encoded
                == "<D-s>"
        )
        #expect(
            KeyEncoder.encode(HardwareKeyCommand(key: .character("p"), modifiers: [.command, .shift]))?.encoded
                == "<S-D-p>"
        )
        #expect(
            KeyEncoder.encode(HardwareKeyCommand(key: .tab, modifiers: .shift))?.encoded
                == "<S-Tab>"
        )
        #expect(
            KeyEncoder.encode(HardwareKeyCommand(key: .left, modifiers: [.control, .alternate]))?.encoded
                == "<C-M-Left>"
        )
    }

    @Test("Less-than character and spaces escape properly")
    func escaping() {
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .character("<")))?.encoded == "<lt>")
        #expect(
            KeyEncoder.encode(HardwareKeyCommand(key: .character("<"), modifiers: .control))?.encoded
                == "<C-lt>"
        )
        #expect(KeyEncoder.encode(HardwareKeyCommand(key: .character(" ")))?.encoded == " ")
        #expect(
            KeyEncoder.encode(HardwareKeyCommand(key: .character(" "), modifiers: .control))?.encoded
                == "<C-Space>"
        )
    }

    @Test("IME composing suppresses hardware key encoding")
    func composingSuppressed() {
        let cmd = HardwareKeyCommand(key: .character("a"), isComposing: true)
        #expect(KeyEncoder.encode(cmd) == nil)
    }

    @Test("Text encoding escapes < and newlines and consumes sticky modifiers once")
    func textEncodingAndStickyConsumption() {
        let plain = KeyEncoder.encodeText("a<b\r\nc\n")
        #expect(plain.encoded == "a<lt>b<CR>c<CR>")
        #expect(!plain.consumedSticky)

        let withCtrl = KeyEncoder.encodeText("wq", sticky: StickyModifiers(ctrl: true, alt: false))
        #expect(withCtrl.encoded == "<C-w>q")
        #expect(withCtrl.consumedSticky)

        let newlineCtrl = KeyEncoder.encodeText("\n", sticky: StickyModifiers(ctrl: true, alt: false))
        #expect(newlineCtrl.encoded == "<C-CR>")
        #expect(newlineCtrl.consumedSticky)
    }

    @Test("Accessory key encoding applies sticky to single keys and preserves multi-key macros")
    func accessoryKeyEncoding() {
        let sticky = StickyModifiers(ctrl: true, alt: false)

        let space = KeyEncoder.encodeAccessoryKey("<Space>", sticky: sticky)
        #expect(space.encoded == "<C-Space>")
        #expect(space.consumedSticky)

        let esc = KeyEncoder.encodeAccessoryKey("<Esc>", sticky: sticky)
        #expect(esc.encoded == "<C-Esc>")
        #expect(esc.consumedSticky)

        let single = KeyEncoder.encodeAccessoryKey("r", sticky: sticky)
        #expect(single.encoded == "<C-r>")
        #expect(single.consumedSticky)

        let macro = KeyEncoder.encodeAccessoryKey(":w<CR>", sticky: sticky)
        #expect(macro.encoded == ":w<CR>")
        #expect(!macro.consumedSticky)
    }

    @Test("Standard hardware command catalog includes Esc, Tab, arrows, and Ctrl+[a-z]")
    func standardCatalog() {
        let cmds = HardwareKeyCommand.standardHardwareCommands
        #expect(cmds.contains(HardwareKeyCommand(key: .escape)))
        #expect(cmds.contains(HardwareKeyCommand(key: .tab)))
        #expect(cmds.contains(HardwareKeyCommand(key: .up)))
        #expect(cmds.contains(HardwareKeyCommand(key: .character("c"), modifiers: .control)))
        #expect(cmds.contains(HardwareKeyCommand(key: .character("s"), modifiers: .command)))
    }
}
