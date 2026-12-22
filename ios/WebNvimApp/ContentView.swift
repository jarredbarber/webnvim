#if canImport(UIKit)
import SwiftUI
import WebNvimAppCore
import WebNvimKit

struct ContentView: View {
    @Bindable var viewModel: AppEditorViewModel
    @State private var columnVisibility: NavigationSplitViewVisibility = .all
    @State private var preferredCompactColumn: NavigationSplitViewColumn = .sidebar
    @State private var showSearchSheet = false
    @State private var showSettings = false

    var body: some View {
        NavigationSplitView(
            columnVisibility: $columnVisibility,
            preferredCompactColumn: $preferredCompactColumn
        ) {
            FileBrowserView(
                viewModel: viewModel,
                onSelectFile: { uri in
                    Task {
                        if await viewModel.requestOpenFile(uri: uri) {
                            preferredCompactColumn = .detail
                        }
                    }
                },
                onOpenSettings: {
                    showSettings = true
                }
            )
        } detail: {
            editorDetailView
        }
        .sheet(isPresented: $showSearchSheet) {
            SearchSheetView(viewModel: viewModel) { match in
                Task {
                    if await viewModel.requestOpenFile(uri: match.uri, line: Int(match.lineNumber)) {
                        preferredCompactColumn = .detail
                    }
                }
            }
        }
        .sheet(isPresented: $showSettings) {
            ConnectionSettingsView(viewModel: viewModel)
        }
        .alert(
            "Save Conflict",
            isPresented: Binding(
                get: { viewModel.activeConflict != nil },
                set: { if !$0 { viewModel.dismissConflict() } }
            ),
            presenting: viewModel.activeConflict
        ) { conflict in
            if conflict.exists {
                Button("Reload Remote") {
                    Task { await viewModel.reloadCurrentFile() }
                }
            }
            Button("Force Overwrite", role: .destructive) {
                Task { await viewModel.forceOverwriteSave() }
            }
            Button("Cancel", role: .cancel) {
                viewModel.dismissConflict()
            }
        } message: { conflict in
            Text(conflictMessage(for: conflict))
        }
        .alert(
            "Unsaved Changes",
            isPresented: Binding(
                get: { viewModel.pendingUnsavedAction != nil },
                set: { if !$0 { viewModel.cancelPendingUnsavedAction() } }
            ),
            presenting: viewModel.pendingUnsavedAction
        ) { action in
            if !(viewModel.openFileMetadata?.readonly ?? false) {
                Button("Save") {
                    Task {
                        let shouldFocusDetail = isOpenFileAction(action)
                        if await viewModel.saveAndContinuePendingUnsavedAction(), shouldFocusDetail {
                            preferredCompactColumn = .detail
                        }
                    }
                }
            }
            Button("Discard", role: .destructive) {
                Task {
                    let shouldFocusDetail = isOpenFileAction(action)
                    if await viewModel.discardPendingUnsavedAction(), shouldFocusDetail {
                        preferredCompactColumn = .detail
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                viewModel.cancelPendingUnsavedAction()
            }
        } message: { action in
            Text(unsavedChangesMessage(for: action))
        }
    }

    private var editorDetailView: some View {
        VStack(spacing: 0) {
            if let error = viewModel.errorBanner {
                errorBannerView(error)
            }

            if let watchNotice = viewModel.externalChangeNotice {
                externalChangeBannerView(watchNotice)
            }

            if viewModel.openFileURI != nil {
                editorHeaderBar
                Divider()
                NativeEditorTextView(viewModel: viewModel) {
                    showSearchSheet = true
                }
            } else {
                emptyEditorPlaceholder
            }
        }
        .navigationTitle(viewModel.openFileName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    showSearchSheet = true
                } label: {
                    Image(systemName: "magnifyingglass")
                }
                .disabled(!viewModel.connectionStatus.isConnected)
                .keyboardShortcut("p", modifiers: .command)
                .accessibilityLabel("Search workspace")

                Button {
                    Task { await viewModel.save() }
                } label: {
                    if viewModel.isDirty {
                        Label("Save", systemImage: "square.and.arrow.down.fill")
                    } else {
                        Label("Save", systemImage: "square.and.arrow.down")
                    }
                }
                .disabled(!viewModel.canSave)
                .keyboardShortcut("s", modifiers: .command)
                .accessibilityLabel("Save buffer")

                Button {
                    showSettings = true
                } label: {
                    Image(systemName: "gearshape")
                }
                .accessibilityLabel("Connection settings")
            }
        }
        .background(
            Button("") {
                if viewModel.connectionStatus.isConnected {
                    showSearchSheet = true
                }
            }
            .keyboardShortcut("f", modifiers: .command)
            .hidden()
        )
    }

    private var editorHeaderBar: some View {
        HStack(spacing: 8) {
            connectionPill

            if let relPath = viewModel.openFileRelativePath {
                Text(relPath)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer()

            if viewModel.openFileMetadata?.readonly == true {
                Text("Read-Only")
                    .font(.caption2.bold())
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.secondary.opacity(0.18), in: Capsule())
            } else if viewModel.isDirty {
                HStack(spacing: 4) {
                    Circle()
                        .fill(Color.orange)
                        .frame(width: 7, height: 7)
                    Text("Modified")
                        .font(.caption2.bold())
                        .foregroundStyle(.orange)
                }
            } else if let status = viewModel.statusMessage {
                Text(status)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(Color(uiColor: .secondarySystemBackground))
    }

    private var emptyEditorPlaceholder: some View {
        ContentUnavailableView {
            Label("No File Open", systemImage: "doc.text")
        } description: {
            Text(
                viewModel.connectionStatus.isConnected
                    ? "Choose a file from the workspace browser or search with Cmd+P."
                    : "Connect to a webnvim-daemon instance to browse and edit files."
            )
        } actions: {
            if viewModel.connectionStatus.isConnected {
                Button("Search Files") {
                    showSearchSheet = true
                }
                .buttonStyle(.borderedProminent)
            } else {
                HStack(spacing: 12) {
                    Button("Connect") {
                        Task { await viewModel.connect() }
                    }
                    .buttonStyle(.borderedProminent)
                    Button("Settings") {
                        showSettings = true
                    }
                    .buttonStyle(.bordered)
                }
            }
        }
    }

    private var connectionPill: some View {
        HStack(spacing: 4) {
            Circle()
                .fill(statusColor)
                .frame(width: 7, height: 7)
            Text(viewModel.connectionStatus.label)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
    }

    private var statusColor: Color {
        switch viewModel.connectionStatus {
        case .connected: return .green
        case .connecting, .reconnecting: return .orange
        case .disconnected: return .gray
        case .failed: return .red
        }
    }

    private func errorBannerView(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.yellow)
            Text(message)
                .font(.caption)
                .lineLimit(2)
            Spacer()
            Button("Dismiss") {
                viewModel.dismissError()
            }
            .font(.caption.bold())
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color.red.opacity(0.14))
    }

    private func externalChangeBannerView(_ notice: ExternalChangeNotice) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "arrow.triangle.2.circlepath")
                .foregroundStyle(.blue)
            Text(notice.message)
                .font(.caption)
                .lineLimit(2)
            Spacer()
            if notice.canReload {
                Button("Reload") {
                    Task { await viewModel.requestReloadCurrentFile() }
                }
                .font(.caption.bold())
            }
            Button("Dismiss") {
                viewModel.dismissExternalChangeNotice()
            }
            .font(.caption)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color.blue.opacity(0.14))
    }

    private func conflictMessage(for conflict: ConflictInfo) -> String {
        if conflict.exists {
            return "\(conflict.message). Reload the remote file to discard local edits, or force overwrite the file on disk."
        }
        return "\(conflict.message). The file no longer exists on disk. Force overwrite will recreate it."
    }

    private func isOpenFileAction(_ action: PendingUnsavedAction) -> Bool {
        if case .openFile = action {
            return true
        }
        return false
    }

    private func unsavedChangesMessage(for action: PendingUnsavedAction) -> String {
        switch action {
        case .openFile(let uri, _):
            return "Save changes to \(viewModel.openFileName) before opening \(SystemURI.fileName(for: uri))?"
        case .reloadCurrentFile:
            return "Save changes to \(viewModel.openFileName) before reloading from disk?"
        }
    }
}
#endif
