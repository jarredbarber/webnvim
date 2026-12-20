#if canImport(UIKit)
import SwiftUI
import UIKit
import WebNvimAppCore

struct NeovimTextView: UIViewRepresentable {
    var viewModel: AppEditorViewModel

    func makeCoordinator() -> Coordinator {
        Coordinator(viewModel: viewModel)
    }

    func makeUIView(context: Context) -> NeovimInputTextView {
        let textView = NeovimInputTextView()
        textView.delegate = context.coordinator
        textView.font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
        textView.backgroundColor = .systemBackground
        textView.textColor = .label
        textView.autocorrectionType = .no
        textView.autocapitalizationType = .none
        textView.smartQuotesType = .no
        textView.smartDashesType = .no
        textView.smartInsertDeleteType = .no
        textView.spellCheckingType = .no
        textView.keyboardDismissMode = .interactive
        textView.alwaysBounceVertical = true
        textView.textContainerInset = UIEdgeInsets(top: 8, left: 8, bottom: 8, right: 8)

        let accessory = AccessoryToolbarView(model: viewModel.accessoryBar)
        accessory.onTapItem = { [weak coordinator = context.coordinator] item in
            coordinator?.handleAccessoryTap(item)
        }
        textView.accessoryToolbar = accessory
        textView.inputAccessoryView = accessory

        textView.onTextCommit = { [weak coordinator = context.coordinator] text in
            coordinator?.handleTextCommit(text)
        }
        textView.onBackspace = { [weak coordinator = context.coordinator] in
            coordinator?.handleBackspace()
        }
        textView.onHardwareKey = { [weak coordinator = context.coordinator] command in
            coordinator?.handleHardwareKey(command)
        }

        return textView
    }

    func updateUIView(_ uiView: NeovimInputTextView, context: Context) {
        context.coordinator.viewModel = viewModel
        uiView.accessoryToolbar?.apply(model: viewModel.accessoryBar)

        let targetText = viewModel.renderedText
        let targetCursor = max(0, min(viewModel.cursorOffset, targetText.utf16.count))
        let targetRange = NSRange(location: targetCursor, length: 0)

        context.coordinator.isApplyingRemoteUpdate = true
        defer { context.coordinator.isApplyingRemoteUpdate = false }

        if uiView.markedTextRange == nil {
            if uiView.text != targetText {
                uiView.text = targetText
            }
            if uiView.selectedRange != targetRange {
                uiView.selectedRange = targetRange
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var viewModel: AppEditorViewModel
        var isApplyingRemoteUpdate = false

        init(viewModel: AppEditorViewModel) {
            self.viewModel = viewModel
        }

        func textView(
            _ textView: UITextView,
            shouldChangeTextIn range: NSRange,
            replacementText text: String
        ) -> Bool {
            if isApplyingRemoteUpdate {
                return true
            }
            // Allow IME composition while markedTextRange is active; committed text is routed
            // through NeovimInputTextView.insertText / deleteBackward.
            if textView.markedTextRange != nil {
                return true
            }
            if text.isEmpty && range.length > 0 {
                handleBackspace()
                return false
            }
            if !text.isEmpty {
                handleTextCommit(text)
                return false
            }
            return true
        }

        func handleTextCommit(_ text: String) {
            Task { @MainActor in
                await viewModel.handleTextInput(text)
            }
        }

        func handleBackspace() {
            Task { @MainActor in
                await viewModel.handleBackspace()
            }
        }

        func handleHardwareKey(_ command: HardwareKeyCommand) {
            Task { @MainActor in
                await viewModel.handleHardwareKey(command)
            }
        }

        func handleAccessoryTap(_ item: AccessoryKeyItem) {
            Task { @MainActor in
                await viewModel.handleAccessoryTap(item)
            }
        }
    }
}

/// Custom `UITextView` forwarding software keyboard text, IME commits, and `UIKeyCommand` hardware keys to Neovim.
final class NeovimInputTextView: UITextView {
    var onTextCommit: ((String) -> Void)?
    var onBackspace: (() -> Void)?
    var onHardwareKey: ((HardwareKeyCommand) -> Void)?
    var accessoryToolbar: AccessoryToolbarView?
    private var isInsertingMarkedCommit = false

    private lazy var hardwareCommandMap: [(uiCommand: UIKeyCommand, command: HardwareKeyCommand)] = {
        HardwareKeyCommand.standardHardwareCommands.compactMap { cmd in
            guard let input = Self.uiKeyInput(for: cmd.key) else { return nil }
            let flags = Self.uiModifierFlags(for: cmd.modifiers)
            let uiCmd = UIKeyCommand(
                input: input,
                modifierFlags: flags,
                action: #selector(handleUIKeyCommand(_:))
            )
            uiCmd.wantsPriorityOverSystemBehavior = true
            return (uiCmd, cmd)
        }
    }()

    override var keyCommands: [UIKeyCommand]? {
        hardwareCommandMap.map(\.uiCommand)
    }

    override func insertText(_ text: String) {
        if markedTextRange != nil {
            isInsertingMarkedCommit = true
            super.insertText(text)
            isInsertingMarkedCommit = false
            if !text.isEmpty {
                onTextCommit?(text)
            }
            return
        }
        if !text.isEmpty {
            onTextCommit?(text)
        }
    }

    override func unmarkText() {
        let committed = isInsertingMarkedCommit ? nil : markedTextRange.flatMap { self.text(in: $0) }
        super.unmarkText()
        if let committed, !committed.isEmpty {
            onTextCommit?(committed)
        }
    }

    override func deleteBackward() {
        if markedTextRange != nil {
            super.deleteBackward()
            return
        }
        onBackspace?()
    }

    @objc private func handleUIKeyCommand(_ sender: UIKeyCommand) {
        if let match = hardwareCommandMap.first(where: {
            $0.uiCommand.input == sender.input && $0.uiCommand.modifierFlags == sender.modifierFlags
        }) {
            onHardwareKey?(match.command)
        }
    }

    private static func uiKeyInput(for key: HardwareKey) -> String? {
        switch key {
        case .escape: return UIKeyCommand.inputEscape
        case .tab: return "\t"
        case .enter: return "\r"
        case .backspace: return "\u{08}"
        case .delete: return UIKeyCommand.inputDelete
        case .up: return UIKeyCommand.inputUpArrow
        case .down: return UIKeyCommand.inputDownArrow
        case .left: return UIKeyCommand.inputLeftArrow
        case .right: return UIKeyCommand.inputRightArrow
        case .home: return UIKeyCommand.inputHome
        case .end: return UIKeyCommand.inputEnd
        case .pageUp: return UIKeyCommand.inputPageUp
        case .pageDown: return UIKeyCommand.inputPageDown
        case .insert, .function: return nil
        case .character(let ch): return ch
        }
    }

    private static func uiModifierFlags(for flags: KeyModifierFlags) -> UIKeyModifierFlags {
        var out: UIKeyModifierFlags = []
        if flags.contains(.control) { out.insert(.control) }
        if flags.contains(.alternate) { out.insert(.alternate) }
        if flags.contains(.shift) { out.insert(.shift) }
        if flags.contains(.command) { out.insert(.command) }
        return out
    }
}

/// Touch `inputAccessoryView` rendering mode-aware keys from `AccessoryBarModel`.
final class AccessoryToolbarView: UIInputView {
    var onTapItem: ((AccessoryKeyItem) -> Void)?

    private let scrollView = UIScrollView()
    private let stackView = UIStackView()
    private var currentModel: AccessoryBarModel
    private var renderedItems: [AccessoryKeyItem] = []

    init(model: AccessoryBarModel) {
        self.currentModel = model
        super.init(
            frame: CGRect(x: 0, y: 0, width: UIScreen.main.bounds.width, height: 44),
            inputViewStyle: .keyboard
        )
        setupHierarchy()
        apply(model: model)
    }

    required init?(coder: NSCoder) {
        self.currentModel = AccessoryBarModel()
        super.init(coder: coder)
        setupHierarchy()
        apply(model: currentModel)
    }

    private func setupHierarchy() {
        allowsSelfSizing = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        stackView.axis = .horizontal
        stackView.spacing = 6
        stackView.alignment = .center
        stackView.translatesAutoresizingMaskIntoConstraints = false

        addSubview(scrollView)
        scrollView.addSubview(stackView)

        NSLayoutConstraint.activate([
            scrollView.leadingAnchor.constraint(equalTo: leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: trailingAnchor),
            scrollView.topAnchor.constraint(equalTo: topAnchor),
            scrollView.bottomAnchor.constraint(equalTo: bottomAnchor),

            stackView.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor, constant: 8),
            stackView.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor, constant: -8),
            stackView.topAnchor.constraint(equalTo: scrollView.frameLayoutGuide.topAnchor, constant: 4),
            stackView.bottomAnchor.constraint(equalTo: scrollView.frameLayoutGuide.bottomAnchor, constant: -4),
        ])
    }

    func apply(model: AccessoryBarModel) {
        let itemsChanged = model.items != renderedItems
        let stickyChanged = model.sticky != currentModel.sticky
        currentModel = model

        guard itemsChanged || stickyChanged else { return }

        if itemsChanged {
            renderedItems = model.items
            for view in stackView.arrangedSubviews {
                stackView.removeArrangedSubview(view)
                view.removeFromSuperview()
            }

            for (index, item) in renderedItems.enumerated() {
                let button = UIButton(type: .system)
                button.tag = index
                button.setTitle(item.label, for: .normal)
                button.accessibilityLabel = item.accessibilityLabel
                button.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 13, weight: .medium)
                button.layer.cornerRadius = 6
                button.contentEdgeInsets = UIEdgeInsets(top: 6, left: 10, bottom: 6, right: 10)
                button.addTarget(self, action: #selector(handleButtonTap(_:)), for: .touchUpInside)
                styleButton(button, for: item, model: model)
                stackView.addArrangedSubview(button)
            }
        } else {
            for case let button as UIButton in stackView.arrangedSubviews {
                let idx = button.tag
                if idx >= 0 && idx < renderedItems.count {
                    styleButton(button, for: renderedItems[idx], model: model)
                }
            }
        }
    }

    private func styleButton(_ button: UIButton, for item: AccessoryKeyItem, model: AccessoryBarModel) {
        let isActive: Bool
        if case .sticky(let kind) = item.action {
            isActive = model.isStickyActive(kind)
        } else {
            isActive = false
        }

        if isActive {
            button.backgroundColor = tintColor
            button.setTitleColor(.white, for: .normal)
        } else {
            button.backgroundColor = .secondarySystemBackground
            button.setTitleColor(.label, for: .normal)
        }
    }

    @objc private func handleButtonTap(_ sender: UIButton) {
        let idx = sender.tag
        guard idx >= 0 && idx < renderedItems.count else { return }
        onTapItem?(renderedItems[idx])
    }
}
#endif
