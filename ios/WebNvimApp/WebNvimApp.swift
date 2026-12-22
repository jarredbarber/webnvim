#if canImport(UIKit)
import SwiftUI
import WebNvimAppCore

@main
struct WebNvimApp: App {
    @State private var viewModel = AppEditorViewModel(
        profile: ConnectionProfile.load(),
        userDefaults: .standard
    )

    var body: some Scene {
        WindowGroup {
            ContentView(viewModel: viewModel)
                .task {
                    if viewModel.connectionStatus == .disconnected {
                        await viewModel.connect()
                    }
                }
        }
    }
}
#endif
