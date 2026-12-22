#if canImport(UIKit)
import SwiftUI
import UIKit
import WebNvimAppCore

/// Native `UITextView` buffer editor preserving iOS autocorrect, spellcheck, selection handles,
/// and hardware keyboard shortcuts (`Cmd+S`, `Cmd+P`, `Cmd+F`).
struct NativeEditorTextView: UIViewRepresentable {
    @Bindable var viewModel: AppEditorViewModel
    var onQuickSearch: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(viewModel: viewModel, onQuickSearch: onQuickSearch)
    }

    func makeUIView(context: Context) -> BufferUITextView {
        let textView = BufferUITextView()
        textView.delegate = context.coordinator
        textView.font = UIFont.monospacedSystemFont(ofSize: 15, weight: .regular)
        textView.backgroundColor = .systemBackground
        textView.textColor = .label
        textView.autocorrectionType = .default
        textView.spellCheckingType = .default
        textView.autocapitalizationType = .none
        textView.smartQuotesType = .no
        textView.smartDashesType = .no
        textView.smartInsertDeleteType = .yes
        textView.isSelectable = true
        textView.isEditable = !(viewModel.openFileMetadata?.readonly ?? false)
        textView.keyboardDismissMode = .interactive
        textView.alwaysBounceVertical = true
        textView.textContainerInset = UIEdgeInsets(top: 12, left: 10, bottom: 12, right: 10)

        textView.onSaveCommand = { [weak coordinator = context.coordinator] in
            coordinator?.triggerSave()
        }
        textView.onQuickSearchCommand = { [weak coordinator = context.coordinator] in
            coordinator?.triggerQuickSearch()
        }

        return textView
    }

    func updateUIView(_ uiView: BufferUITextView, context: Context) {
        context.coordinator.viewModel = viewModel
        context.coordinator.onQuickSearch = onQuickSearch

        let shouldBeEditable = viewModel.openFileURI != nil && !(viewModel.openFileMetadata?.readonly ?? false)
        if uiView.isEditable != shouldBeEditable {
            uiView.isEditable = shouldBeEditable
        }

        context.coordinator.isApplyingModelUpdate = true
        defer { context.coordinator.isApplyingModelUpdate = false }

        let targetText = viewModel.documentText
        let switchedFile = context.coordinator.lastFileURI != viewModel.openFileURI
        if switchedFile {
            context.coordinator.lastFileURI = viewModel.openFileURI
        }

        if uiView.markedTextRange == nil && uiView.text != targetText {
            let previousSelection = uiView.selectedRange
            uiView.text = targetText
            if switchedFile {
                uiView.selectedRange = NSRange(location: 0, length: 0)
            } else {
                let utf16Count = (targetText as NSString).length
                let clampedLoc = min(previousSelection.location, utf16Count)
                let clampedLen = min(previousSelection.length, max(0, utf16Count - clampedLoc))
                uiView.selectedRange = NSRange(location: clampedLoc, length: clampedLen)
            }
        }

        if let line = viewModel.pendingLineJump,
           context.coordinator.lastJumpToken != viewModel.pendingJumpToken
        {
            context.coordinator.lastJumpToken = viewModel.pendingJumpToken
            let range = Self.utf16Range(forLine: line, in: uiView.text ?? "")
            uiView.selectedRange = range
            uiView.scrollRangeToVisible(range)
            Task { @MainActor in
                viewModel.clearPendingLineJump()
            }
        }
    }

    private static func utf16Range(forLine targetLine: Int, in text: String) -> NSRange {
        guard targetLine > 1 else {
            return NSRange(location: 0, length: 0)
        }
        let nsText = text as NSString
        var currentLine = 1
        var index = 0
        while currentLine < targetLine && index < nsText.length {
            let nextNewline = nsText.range(
                of: "\n",
                options: [],
                range: NSRange(location: index, length: nsText.length - index)
            )
            if nextNewline.location == NSNotFound {
                return NSRange(location: nsText.length, length: 0)
            }
            index = nextNewline.location + 1
            currentLine += 1
        }
        return NSRange(location: min(index, nsText.length), length: 0)
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var viewModel: AppEditorViewModel
        var onQuickSearch: () -> Void
        var isApplyingModelUpdate = false
        var lastFileURI: String?
        var lastJumpToken: UInt64 = 0

        init(viewModel: AppEditorViewModel, onQuickSearch: @escaping () -> Void) {
            self.viewModel = viewModel
            self.onQuickSearch = onQuickSearch
        }

        func textViewDidChange(_ textView: UITextView) {
            guard !isApplyingModelUpdate else { return }
            viewModel.updateDocumentText(textView.text ?? "")
        }

        func triggerSave() {
            guard viewModel.canSave else { return }
            Task {
                await viewModel.save()
            }
        }

        func triggerQuickSearch() {
            onQuickSearch()
        }
    }
}

final class BufferUITextView: UITextView {
    var onSaveCommand: (() -> Void)?
    var onQuickSearchCommand: (() -> Void)?

    override var keyCommands: [UIKeyCommand]? {
        let save = UIKeyCommand(
            title: "Save",
            action: #selector(handleSaveCommand),
            input: "s",
            modifierFlags: .command
        )
        let quickOpen = UIKeyCommand(
            title: "Quick Search",
            action: #selector(handleQuickSearchCommand),
            input: "p",
            modifierFlags: .command
        )
        let find = UIKeyCommand(
            title: "Search Workspace",
            action: #selector(handleQuickSearchCommand),
            input: "f",
            modifierFlags: .command
        )
        return (super.keyCommands ?? []) + [save, quickOpen, find]
    }

    @objc private func handleSaveCommand() {
        onSaveCommand?()
    }

    @objc private func handleQuickSearchCommand() {
        onQuickSearchCommand?()
    }
}
#endif
