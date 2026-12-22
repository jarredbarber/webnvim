import Foundation

public struct StickyModifiers: Sendable, Equatable {
    public var ctrl: Bool
    public var alt: Bool

    public init(ctrl: Bool = false, alt: Bool = false) {
        self.ctrl = ctrl
        self.alt = alt
    }

    public var isAnyActive: Bool {
        ctrl || alt
    }
}

public struct KeyModifierFlags: OptionSet, Sendable, Hashable {
    public let rawValue: UInt

    public init(rawValue: UInt) {
        self.rawValue = rawValue
    }

    public static let control = KeyModifierFlags(rawValue: 1 << 0)
    public static let alternate = KeyModifierFlags(rawValue: 1 << 1)
    public static let shift = KeyModifierFlags(rawValue: 1 << 2)
    public static let command = KeyModifierFlags(rawValue: 1 << 3)
}

public enum HardwareKey: Sendable, Equatable, Hashable {
    case escape
    case tab
    case enter
    case backspace
    case delete
    case up
    case down
    case left
    case right
    case home
    case end
    case pageUp
    case pageDown
    case insert
    case function(Int)
    case character(String)

    var neovimSpecialName: String? {
        switch self {
        case .escape: return "Esc"
        case .tab: return "Tab"
        case .enter: return "CR"
        case .backspace: return "BS"
        case .delete: return "Del"
        case .up: return "Up"
        case .down: return "Down"
        case .left: return "Left"
        case .right: return "Right"
        case .home: return "Home"
        case .end: return "End"
        case .pageUp: return "PageUp"
        case .pageDown: return "PageDown"
        case .insert: return "Insert"
        case .function(let n) where (1...12).contains(n): return "F\(n)"
        case .function, .character: return nil
        }
    }
}

public struct HardwareKeyCommand: Sendable, Equatable, Hashable {
    public var key: HardwareKey
    public var modifiers: KeyModifierFlags
    public var isComposing: Bool

    public init(
        key: HardwareKey,
        modifiers: KeyModifierFlags = [],
        isComposing: Bool = false
    ) {
        self.key = key
        self.modifiers = modifiers
        self.isComposing = isComposing
    }

    /// Standard hardware keyboard shortcuts exposed via `UIKeyCommand` on iOS/iPadOS.
    public static let standardHardwareCommands: [HardwareKeyCommand] = {
        var commands: [HardwareKeyCommand] = [
            HardwareKeyCommand(key: .escape),
            HardwareKeyCommand(key: .tab),
            HardwareKeyCommand(key: .tab, modifiers: .shift),
            HardwareKeyCommand(key: .up),
            HardwareKeyCommand(key: .down),
            HardwareKeyCommand(key: .left),
            HardwareKeyCommand(key: .right),
            HardwareKeyCommand(key: .up, modifiers: .shift),
            HardwareKeyCommand(key: .down, modifiers: .shift),
            HardwareKeyCommand(key: .left, modifiers: .shift),
            HardwareKeyCommand(key: .right, modifiers: .shift),
            HardwareKeyCommand(key: .up, modifiers: .control),
            HardwareKeyCommand(key: .down, modifiers: .control),
            HardwareKeyCommand(key: .left, modifiers: .control),
            HardwareKeyCommand(key: .right, modifiers: .control),
        ]

        // Ctrl+[a-z]
        for scalarValue in UInt32(97)...UInt32(122) {
            if let scalar = UnicodeScalar(scalarValue) {
                commands.append(
                    HardwareKeyCommand(
                        key: .character(String(scalar)),
                        modifiers: .control
                    )
                )
            }
        }

        // Common Cmd shortcuts routed to Neovim
        for ch in ["s", "w", "f", "z", "a", "c", "v"] {
            commands.append(HardwareKeyCommand(key: .character(ch), modifiers: .command))
        }
        commands.append(HardwareKeyCommand(key: .character("z"), modifiers: [.command, .shift]))
        commands.append(HardwareKeyCommand(key: .character("p"), modifiers: [.command, .shift]))

        return commands
    }()
}

public struct KeyEncodeResult: Sendable, Equatable {
    public var encoded: String
    public var consumedSticky: Bool

    public init(encoded: String, consumedSticky: Bool) {
        self.encoded = encoded
        self.consumedSticky = consumedSticky
    }
}

/// Translates hardware keys, text/IME commits, and accessory actions into Neovim `nvim_input` notation,
/// matching `web/src/input/keyEncode.ts`.
public enum KeyEncoder {
    private static let accessorySpecialKeyMap: [String: HardwareKey] = [
        "<Esc>": .escape,
        "<Tab>": .tab,
        "<Space>": .character(" "),
        "<CR>": .enter,
        "<BS>": .backspace,
        "<Del>": .delete,
        "<Up>": .up,
        "<Down>": .down,
        "<Left>": .left,
        "<Right>": .right,
    ]

    public static func encode(
        _ command: HardwareKeyCommand,
        sticky: StickyModifiers = StickyModifiers()
    ) -> KeyEncodeResult? {
        if command.isComposing {
            return nil
        }

        let ctrl = command.modifiers.contains(.control) || sticky.ctrl
        let alt = command.modifiers.contains(.alternate) || sticky.alt
        let shift = command.modifiers.contains(.shift)
        let cmd = command.modifiers.contains(.command)
        let consumedSticky = sticky.isAnyActive

        if let special = command.key.neovimSpecialName {
            let mods = modifierPrefixes(ctrl: ctrl, alt: alt, shift: shift, command: cmd)
            let encoded = mods.isEmpty ? "<\(special)>" : "<\(mods.joined(separator: "-"))-\(special)>"
            return KeyEncodeResult(encoded: encoded, consumedSticky: consumedSticky)
        }

        guard case .character(let raw) = command.key, raw.count == 1 else {
            return nil
        }

        if raw == "\n" || raw == "\r" {
            let mods = modifierPrefixes(ctrl: ctrl, alt: alt, shift: shift, command: cmd)
            let encoded = mods.isEmpty ? "<CR>" : "<\(mods.joined(separator: "-"))-\("CR")>"
            return KeyEncodeResult(encoded: encoded, consumedSticky: consumedSticky)
        }

        if ctrl || alt || cmd {
            // Preserve `keyEncode.ts` behavior: Shift is only emitted for Command chords or when
            // modifying non-case-folded keys; Ctrl+[A-Z] folds to lowercase `<C-a>`.
            let includeShift = cmd && shift
            let mods = modifierPrefixes(ctrl: ctrl, alt: alt, shift: includeShift, command: cmd)
            let base: String
            if raw == "<" {
                base = "lt"
            } else if raw == " " {
                base = "Space"
            } else if ctrl || cmd {
                base = raw.lowercased()
            } else {
                base = raw
            }
            return KeyEncodeResult(
                encoded: "<\(mods.joined(separator: "-"))-\(base)>",
                consumedSticky: consumedSticky
            )
        }

        return KeyEncodeResult(encoded: escapeLiteral(raw), consumedSticky: false)
    }

    public static func encodeText(
        _ text: String,
        sticky: StickyModifiers = StickyModifiers()
    ) -> KeyEncodeResult {
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        guard !normalized.isEmpty else {
            return KeyEncodeResult(encoded: "", consumedSticky: false)
        }

        var encoded = ""
        var consumedSticky = false

        for (index, ch) in normalized.enumerated() {
            if index == 0 && sticky.isAnyActive {
                let key: HardwareKey = ch == "\n" ? .enter : .character(String(ch))
                if let result = encode(HardwareKeyCommand(key: key), sticky: sticky) {
                    encoded.append(result.encoded)
                    consumedSticky = result.consumedSticky
                    continue
                }
            }
            encoded.append(escapeLiteral(String(ch)))
        }

        return KeyEncodeResult(encoded: encoded, consumedSticky: consumedSticky)
    }

    public static func encodeAccessoryKey(
        _ keys: String,
        sticky: StickyModifiers = StickyModifiers()
    ) -> KeyEncodeResult {
        guard sticky.isAnyActive else {
            return KeyEncodeResult(encoded: keys, consumedSticky: false)
        }

        if let mapped = accessorySpecialKeyMap[keys],
           let result = encode(HardwareKeyCommand(key: mapped), sticky: sticky)
        {
            return result
        }

        if keys.count == 1 {
            return encodeText(keys, sticky: sticky)
        }

        return KeyEncodeResult(encoded: keys, consumedSticky: false)
    }

    private static func modifierPrefixes(
        ctrl: Bool,
        alt: Bool,
        shift: Bool,
        command: Bool
    ) -> [String] {
        var mods: [String] = []
        if ctrl { mods.append("C") }
        if alt { mods.append("M") }
        if shift { mods.append("S") }
        if command { mods.append("D") }
        return mods
    }

    private static func escapeLiteral(_ ch: String) -> String {
        if ch == "<" { return "<lt>" }
        if ch == "\n" { return "<CR>" }
        return ch
    }
}
