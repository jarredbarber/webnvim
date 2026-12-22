#if canImport(UIKit)
import SwiftUI
import WebNvimAppCore

@main
struct WebNvimApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @State private var viewModel = WebNvimApp.makeViewModel()

    private static func makeViewModel() -> AppEditorViewModel {
        let credentialStore = KeychainCredentialStore()
        let profile = ConnectionProfile.load(
            from: .standard,
            credentialStore: credentialStore
        )
        return AppEditorViewModel(
            profile: profile,
            userDefaults: .standard,
            credentialStore: credentialStore
        )
    }

    var body: some Scene {
        WindowGroup {
            ContentView(viewModel: viewModel)
                .task {
                    if viewModel.connectionStatus == .disconnected {
                        await viewModel.connect()
                    }
                }
                .onChange(of: scenePhase) { oldPhase, newPhase in
                    if newPhase == .active && oldPhase != .active {
                        Task {
                            await viewModel.handleAppDidBecomeActive()
                        }
                    }
                }
        }
    }
}
#endif
