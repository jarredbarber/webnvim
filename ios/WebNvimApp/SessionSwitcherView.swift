#if canImport(UIKit)
import SwiftUI
import WebNvimAppCore
import WebNvimKit

struct SessionSwitcherView: View {
    @Bindable var viewModel: AppEditorViewModel
    @Environment(\.dismiss) private var dismiss

    @State private var newSessionTitle = ""
    @State private var newSessionFile = ""
    @State private var renamingSession: SessionInfo?
    @State private var renameDraft = ""

    var body: some View {
        NavigationStack {
            List {
                Section("New Session") {
                    TextField("Title (optional)", text: $newSessionTitle)
                    TextField("Initial file path (optional)", text: $newSessionFile)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button {
                        let title = newSessionTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                        let file = newSessionFile.trimmingCharacters(in: .whitespacesAndNewlines)
                        Task {
                            await viewModel.createSession(
                                title: title.isEmpty ? nil : title,
                                file: file.isEmpty ? nil : file,
                                switchToNew: true
                            )
                            newSessionTitle = ""
                            newSessionFile = ""
                            dismiss()
                        }
                    } label: {
                        Label("Create & Switch", systemImage: "plus.circle.fill")
                    }
                    .disabled(viewModel.isBusy)
                }

                Section("Active Sessions (\(viewModel.sessions.count))") {
                    if viewModel.sessions.isEmpty {
                        Text("No sessions available")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(viewModel.sessions) { session in
                            sessionRow(session)
                        }
                    }
                }
            }
            .navigationTitle("Sessions")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Refresh") {
                        Task { await viewModel.refreshSessions() }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .alert(
                "Rename Session",
                isPresented: Binding(
                    get: { renamingSession != nil },
                    set: { if !$0 { renamingSession = nil } }
                )
            ) {
                TextField("Session title", text: $renameDraft)
                Button("Save") {
                    if let target = renamingSession {
                        let trimmed = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty {
                            Task { await viewModel.renameSession(id: target.id, title: trimmed) }
                        }
                    }
                    renamingSession = nil
                }
                Button("Cancel", role: .cancel) {
                    renamingSession = nil
                }
            }
            .task {
                await viewModel.refreshSessions()
            }
        }
    }

    private func sessionRow(_ session: SessionInfo) -> some View {
        Button {
            Task {
                await viewModel.switchSession(id: session.id)
                dismiss()
            }
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(session.title)
                            .font(.headline)
                            .foregroundStyle(.primary)
                        if session.pinned {
                            Image(systemName: "pin.fill")
                                .font(.caption2)
                                .foregroundStyle(.orange)
                        }
                        if session.dirty {
                            Circle()
                                .fill(.orange)
                                .frame(width: 6, height: 6)
                        }
                    }
                    Text("\(session.mode.rawLabel) · \(session.cwd)")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer()

                if session.id == viewModel.activeSessionId {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(.blue)
                }
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                Task { await viewModel.deleteSession(id: session.id) }
            } label: {
                Label("Delete", systemImage: "trash")
            }

            Button {
                renamingSession = session
                renameDraft = session.title
            } label: {
                Label("Rename", systemImage: "pencil")
            }
            .tint(.blue)

            Button {
                Task { await viewModel.togglePinSession(id: session.id) }
            } label: {
                Label(
                    session.pinned ? "Unpin" : "Pin",
                    systemImage: session.pinned ? "pin.slash" : "pin"
                )
            }
            .tint(.orange)
        }
    }
}
#endif
