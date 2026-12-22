#if canImport(UIKit)
import SwiftUI
import WebNvimAppCore
import WebNvimKit

struct FileBrowserView: View {
    @Bindable var viewModel: AppEditorViewModel
    var onSelectFile: (String) -> Void
    var onOpenSettings: () -> Void

    private static let byteFormatter: ByteCountFormatter = {
        let formatter = ByteCountFormatter()
        formatter.countStyle = .file
        return formatter
    }()

    var body: some View {
        List {
            if viewModel.connectionStatus.isConnected {
                Section {
                    pathHeader
                    if viewModel.directoryEntries.isEmpty {
                        Text("Empty directory")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(viewModel.directoryEntries) { entry in
                            entryRow(entry)
                        }
                    }
                } header: {
                    Text("Workspace")
                }
            } else {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(viewModel.connectionStatus.label)
                            .font(.headline)
                        Text(viewModel.profile.serverURLString)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                        HStack(spacing: 12) {
                            Button("Connect") {
                                Task { await viewModel.connect() }
                            }
                            .buttonStyle(.borderedProminent)
                            Button("Settings") {
                                onOpenSettings()
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    .padding(.vertical, 6)
                }
            }
        }
        .navigationTitle("Files")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await viewModel.refreshDirectory() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(!viewModel.connectionStatus.isConnected || viewModel.isBusy)
                .accessibilityLabel("Refresh directory")
            }
        }
        .refreshable {
            await viewModel.refreshDirectory()
        }
    }

    private var pathHeader: some View {
        HStack(spacing: 8) {
            if viewModel.canNavigateUp {
                Button {
                    Task { await viewModel.navigateUp() }
                } label: {
                    Label("Up", systemImage: "chevron.left")
                        .labelStyle(.iconOnly)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .accessibilityLabel("Parent directory")
            }

            Text(viewModel.currentDirectoryRelativePath)
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.head)

            Spacer()
        }
    }

    @ViewBuilder
    private func entryRow(_ entry: FileMetadata) -> some View {
        Button {
            if entry.isDir {
                Task { await viewModel.navigateTo(uri: entry.uri) }
            } else {
                onSelectFile(entry.uri)
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: entry.isDir ? "folder.fill" : "doc.text")
                    .foregroundStyle(entry.isDir ? Color.accentColor : Color.secondary)
                    .frame(width: 20)

                Text(entry.name)
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                Spacer()

                if entry.readonly && !entry.isDir {
                    Image(systemName: "lock.fill")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                if entry.isDir {
                    Image(systemName: "chevron.right")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                } else {
                    Text(Self.byteFormatter.string(fromByteCount: Int64(entry.byteLen)))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
        }
        .listRowBackground(
            entry.uri == viewModel.openFileURI
                ? Color.accentColor.opacity(0.14)
                : nil
        )
    }
}
#endif
