#if canImport(UIKit)
import SwiftUI
import WebNvimAppCore
import WebNvimKit

struct SearchSheetView: View {
    @Bindable var viewModel: AppEditorViewModel
    @Environment(\.dismiss) private var dismiss
    var onSelectMatch: (SearchMatch) -> Void

    @FocusState private var queryFocused: Bool

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                searchBar
                Divider()
                resultsList
            }
            .navigationTitle("Search Workspace")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .onAppear {
                queryFocused = true
            }
        }
    }

    private var searchBar: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                TextField("Search files…", text: $viewModel.searchQuery)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($queryFocused)
                    .onSubmit {
                        Task { await viewModel.runSearch() }
                    }

                if !viewModel.searchQuery.isEmpty {
                    Button {
                        viewModel.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .padding(10)
            .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))

            HStack {
                Toggle("Case sensitive", isOn: $viewModel.searchCaseSensitive)
                    .toggleStyle(.button)
                    .controlSize(.small)

                Spacer()

                if viewModel.isSearching {
                    ProgressView()
                        .controlSize(.small)
                    Button("Cancel") {
                        viewModel.cancelSearch()
                    }
                    .controlSize(.small)
                } else {
                    Button("Search") {
                        Task { await viewModel.runSearch() }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(viewModel.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .padding()
    }

    @ViewBuilder
    private var resultsList: some View {
        if viewModel.searchResults.isEmpty {
            ContentUnavailableView(
                viewModel.isSearching ? "Searching…" : "No Results",
                systemImage: "doc.text.magnifyingglass",
                description: Text(
                    viewModel.searchQuery.isEmpty
                        ? "Enter text to search via webnvim-daemon."
                        : "Try a different query or toggle case sensitivity."
                )
            )
        } else {
            List {
                Section {
                    ForEach(viewModel.searchResults) { match in
                        Button {
                            onSelectMatch(match)
                            dismiss()
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(SystemURI.relativePath(of: match.uri, fromRoot: viewModel.workspaceRootURI))
                                        .font(.caption.bold())
                                        .foregroundStyle(Color.accentColor)
                                        .lineLimit(1)
                                    Spacer()
                                    Text("Line \(match.lineNumber)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                                Text(highlightedSnippet(match))
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.primary)
                                    .lineLimit(2)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                } header: {
                    HStack {
                        Text("\(viewModel.searchTotalMatches) matches")
                        if viewModel.searchTruncated {
                            Text("(truncated)")
                                .foregroundStyle(.orange)
                        }
                    }
                }
            }
            .listStyle(.plain)
        }
    }

    private func highlightedSnippet(_ match: SearchMatch) -> AttributedString {
        var attributed = AttributedString(match.lineText)
        let utf8 = match.lineText.utf8
        for sub in match.submatches {
            let startOffset = Int(sub.start)
            let endOffset = Int(sub.end)
            guard startOffset >= 0,
                  endOffset >= startOffset,
                  endOffset <= utf8.count,
                  let startIdx = utf8.index(utf8.startIndex, offsetBy: startOffset, limitedBy: utf8.endIndex),
                  let endIdx = utf8.index(utf8.startIndex, offsetBy: endOffset, limitedBy: utf8.endIndex),
                  let attrStart = AttributedString.Index(startIdx, within: attributed),
                  let attrEnd = AttributedString.Index(endIdx, within: attributed)
            else {
                continue
            }
            attributed[attrStart..<attrEnd].backgroundColor = .yellow.opacity(0.35)
            attributed[attrStart..<attrEnd].foregroundColor = .primary
        }
        return attributed
    }
}
#endif
