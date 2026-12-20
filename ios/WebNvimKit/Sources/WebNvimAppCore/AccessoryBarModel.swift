import Foundation

public enum AccessoryModeGroup: String, Sendable, Equatable {
    case insert
    case normal
}

public enum StickyModifierKind: String, Sendable, Equatable {
    case ctrl
    case alt
}

public enum AccessoryKeyAction: Sendable, Equatable {
    case key(String)
    case sticky(StickyModifierKind)
}

public struct AccessoryCustomKey: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(label)::\(keys)" }
    public var label: String
    public var keys: String

    public init(label: String, keys: String) {
        self.label = label
        self.keys = keys
    }
}

public struct AccessoryKeyItem: Identifiable, Sendable, Equatable {
    public var id: String
    public var label: String
    public var accessibilityLabel: String
    public var action: AccessoryKeyAction

    public init(
        id: String,
        label: String,
        accessibilityLabel: String? = nil,
        action: AccessoryKeyAction
    ) {
        self.id = id
        self.label = label
        self.accessibilityLabel = accessibilityLabel ?? label
        self.action = action
    }
}

public func classifyNeovimMode(_ modeName: String) -> AccessoryModeGroup {
    if modeName.hasPrefix("insert")
        || modeName.hasPrefix("replace")
        || modeName.hasPrefix("cmdline")
        || modeName == "terminal"
    {
        return .insert
    }
    return .normal
}

/// Mode-aware accessory bar state matching `web/src/ui/AccessoryBar.ts` with touch arrow keys
/// and one-shot sticky `Ctrl`/`Alt` modifiers.
public struct AccessoryBarModel: Sendable, Equatable {
    public private(set) var modeName: String
    public private(set) var modeGroup: AccessoryModeGroup
    public var sticky: StickyModifiers
    public var leaderKeys: String
    public var customKeys: [AccessoryCustomKey]

    private static let insertCompletionKeys: [AccessoryCustomKey] = [
        AccessoryCustomKey(label: "C-n", keys: "<C-n>"),
        AccessoryCustomKey(label: "C-p", keys: "<C-p>"),
        AccessoryCustomKey(label: "C-y", keys: "<C-y>"),
    ]

    private static let insertPunctuationKeys: [String] = [
        "-", "_", "{", "}", "(", ")", "[", "]", "=",
    ]

    public init(
        modeName: String = "normal",
        sticky: StickyModifiers = StickyModifiers(),
        leaderKeys: String = "<Space>",
        customKeys: [AccessoryCustomKey] = []
    ) {
        self.modeName = modeName
        self.modeGroup = classifyNeovimMode(modeName)
        self.sticky = sticky
        self.leaderKeys = leaderKeys
        self.customKeys = customKeys
    }

    public var items: [AccessoryKeyItem] {
        var result: [AccessoryKeyItem] = [
            AccessoryKeyItem(id: "core.esc", label: "Esc", accessibilityLabel: "Escape", action: .key("<Esc>")),
            AccessoryKeyItem(id: "core.tab", label: "Tab", accessibilityLabel: "Tab", action: .key("<Tab>")),
            AccessoryKeyItem(id: "mod.ctrl", label: "Ctrl", accessibilityLabel: "Sticky Control modifier", action: .sticky(.ctrl)),
            AccessoryKeyItem(id: "mod.alt", label: "Alt", accessibilityLabel: "Sticky Alt modifier", action: .sticky(.alt)),
            AccessoryKeyItem(id: "core.slash", label: "/", accessibilityLabel: "Slash", action: .key("/")),
            AccessoryKeyItem(id: "core.colon", label: ":", accessibilityLabel: "Colon", action: .key(":")),
            AccessoryKeyItem(id: "nav.left", label: "←", accessibilityLabel: "Left arrow", action: .key("<Left>")),
            AccessoryKeyItem(id: "nav.down", label: "↓", accessibilityLabel: "Down arrow", action: .key("<Down>")),
            AccessoryKeyItem(id: "nav.up", label: "↑", accessibilityLabel: "Up arrow", action: .key("<Up>")),
            AccessoryKeyItem(id: "nav.right", label: "→", accessibilityLabel: "Right arrow", action: .key("<Right>")),
        ]

        if modeGroup == .insert {
            for item in Self.insertCompletionKeys {
                result.append(AccessoryKeyItem(id: "ins.\(item.label)", label: item.label, action: .key(item.keys)))
            }
            for ch in Self.insertPunctuationKeys {
                result.append(AccessoryKeyItem(id: "punct.\(ch)", label: ch, action: .key(ch)))
            }
        } else {
            result.append(AccessoryKeyItem(id: "norm.leader", label: "Leader", accessibilityLabel: "Leader key", action: .key(leaderKeys)))
            result.append(AccessoryKeyItem(id: "norm.undo", label: "Undo", accessibilityLabel: "Undo", action: .key("u")))
            result.append(AccessoryKeyItem(id: "norm.redo", label: "Redo", accessibilityLabel: "Redo", action: .key("<C-r>")))
        }

        for macro in customKeys where !isBuiltInCoreKey(macro) {
            result.append(AccessoryKeyItem(id: "custom.\(macro.id)", label: macro.label, action: .key(macro.keys)))
        }

        return result
    }

    public func isStickyActive(_ kind: StickyModifierKind) -> Bool {
        switch kind {
        case .ctrl: return sticky.ctrl
        case .alt: return sticky.alt
        }
    }

    public mutating func setMode(_ modeName: String) {
        self.modeName = modeName
        self.modeGroup = classifyNeovimMode(modeName)
    }

    public mutating func toggleSticky(_ kind: StickyModifierKind) {
        switch kind {
        case .ctrl:
            sticky.ctrl.toggle()
        case .alt:
            sticky.alt.toggle()
        }
    }

    public mutating func clearSticky() {
        sticky = StickyModifiers()
    }

    /// Handles tapping an accessory item. Returns the Neovim key sequence to send, or `nil` for sticky toggles.
    public mutating func tap(_ item: AccessoryKeyItem) -> String? {
        switch item.action {
        case .sticky(let kind):
            toggleSticky(kind)
            return nil
        case .key(let keys):
            let res = KeyEncoder.encodeAccessoryKey(keys, sticky: sticky)
            if res.consumedSticky {
                clearSticky()
            }
            return res.encoded
        }
    }

    /// Encodes committed software keyboard text, consuming any active one-shot sticky modifier.
    public mutating func encodeText(_ text: String) -> String? {
        guard !text.isEmpty else { return nil }
        let res = KeyEncoder.encodeText(text, sticky: sticky)
        if res.consumedSticky {
            clearSticky()
        }
        return res.encoded.isEmpty ? nil : res.encoded
    }

    /// Encodes a hardware key command, consuming any active one-shot sticky modifier.
    public mutating func encodeHardwareKey(_ command: HardwareKeyCommand) -> String? {
        guard let res = KeyEncoder.encode(command, sticky: sticky) else {
            return nil
        }
        if res.consumedSticky {
            clearSticky()
        }
        return res.encoded
    }

    private func isBuiltInCoreKey(_ macro: AccessoryCustomKey) -> Bool {
        (macro.label == "Esc" && macro.keys == "<Esc>")
            || (macro.label == "Tab" && macro.keys == "<Tab>")
    }
}
