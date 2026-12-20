#if canImport(UIKit)
import SwiftUI
import WebNvimAppCore
import WebNvimKit

struct ContentView: View {
    @Bindable var viewModel: AppEditorViewModel
    @State private var showSessionSwitcher = false
    @State private var showSettings = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let error = viewModel.errorBanner {
                    errorBannerView(error)
                }

                GeometryReader { proxy in
                    NeovimTextView(viewModel: viewModel)
                        .frame(width: proxy.size.width, height: proxy.size.height)
                        .onChange(of: proxy.size, initial: true) { _, newSize in
                            let estimated = Self.estimatedGridSize(for: newSize)
                            Task {
                                await viewModel.resize(cols: estimated.cols, rows: estimated.rows)
                            }
                        }
                }
                .background(Color(uiColor: .systemBackground))
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        showSessionSwitcher = true
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "rectangle.stack")
                            Text(viewModel.activeSession?.title ?? "Sessions")
                                .lineLimit(1)
                        }
                    }
                }

                ToolbarItem(placement: .principal) {
                    HStack(spacing: 8) {
                        modeBadge
                        connectionPill
                    }
                }

                ToolbarItem(placement: .topBarTrailing) {
                    HStack(spacing: 12) {
                        Button {
                            Task {
                                if viewModel.connectionStatus.isConnected {
                                    viewModel.disconnect()
                                } else {
                                    await viewModel.connect(sessionId: viewModel.activeSessionId)
                                }
                            }
                        } label: {
                            Image(
                                systemName: viewModel.connectionStatus.isConnected
                                    ? "bolt.horizontal.fill"
                                    : "arrow.clockwise"
                            )
                        }
                        .accessibilityLabel(
                            viewModel.connectionStatus.isConnected ? "Disconnect" : "Reconnect"
                        )

                        Button {
                            showSettings = true
                        } label: {
                            Image(systemName: "gearshape")
                        }
                        .accessibilityLabel("Connection settings")
                    }
                }
            }
            .sheet(isPresented: $showSessionSwitcher) {
                SessionSwitcherView(viewModel: viewModel)
            }
            .sheet(isPresented: $showSettings) {
                ConnectionSettingsView(viewModel: viewModel)
            }
        }
    }

    private var modeBadge: some View {
        Text(viewModel.modeBadgeText)
            .font(.caption2.monospaced().bold())
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(modeBadgeColor.opacity(0.18), in: Capsule())
            .foregroundStyle(modeBadgeColor)
    }

    private var modeBadgeColor: Color {
        switch viewModel.accessoryBar.modeGroup {
        case .insert: return .green
        case .normal: return .blue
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

    private static func estimatedGridSize(for size: CGSize) -> (cols: Int, rows: Int) {
        let cellWidth: CGFloat = 8.4
        let lineHeight: CGFloat = 19.0
        let horizontalPadding: CGFloat = 16
        let verticalPadding: CGFloat = 16
        let usableWidth = max(120, size.width - horizontalPadding)
        let usableHeight = max(120, size.height - verticalPadding)
        let cols = max(20, Int(floor(usableWidth / cellWidth)))
        let rows = max(8, Int(floor(usableHeight / lineHeight)))
        return (cols, rows)
    }
}
#endif
