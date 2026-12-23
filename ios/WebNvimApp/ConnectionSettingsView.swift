#if canImport(UIKit)
#if canImport(AuthenticationServices)
import AuthenticationServices
#endif
import SwiftUI
import WebNvimAppCore

struct ConnectionSettingsView: View {
    @Bindable var viewModel: AppEditorViewModel
    @Environment(\.dismiss) private var dismiss

    @State private var serverURLString = ""
    @State private var workspaceRootURI = ""
    @State private var bearerToken = ""
    @State private var cfAuthorizationCookie = ""
    @State private var serviceTokenClientId = ""
    @State private var serviceTokenClientSecret = ""
    @State private var authNote: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Daemon WebSocket") {
                    TextField("WebSocket URL", text: $serverURLString)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Text("Examples: ws://127.0.0.1:3000/ws or wss://nvim.example.com/ws")
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    TextField("Workspace root URI (optional)", text: $workspaceRootURI)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Text("Leave blank to auto-discover from daemon /api/health, or enter e.g. file:///Users/me/repo")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Section("Bearer Auth (Optional)") {
                    SecureField("Bearer token", text: $bearerToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                Section("Cloudflare Access (Optional)") {
                    SecureField("CF_Authorization token", text: $cfAuthorizationCookie)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    #if canImport(AuthenticationServices)
                    Button {
                        launchCloudflareWebAuth()
                    } label: {
                        Label("Open Cloudflare Access Sign-In", systemImage: "safari")
                    }
                    #endif

                    if let authNote {
                        Text(authNote)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }

                    TextField("CF-Access-Client-Id", text: $serviceTokenClientId)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("CF-Access-Client-Secret", text: $serviceTokenClientSecret)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
            }
            .navigationTitle("Connection Settings")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Connect") {
                        viewModel.profile = ConnectionProfile(
                            serverURLString: serverURLString,
                            workspaceRootURI: workspaceRootURI,
                            bearerToken: bearerToken,
                            cfAuthorizationCookie: cfAuthorizationCookie,
                            serviceTokenClientId: serviceTokenClientId,
                            serviceTokenClientSecret: serviceTokenClientSecret
                        )
                        viewModel.saveProfile()
                        Task {
                            await viewModel.connect()
                            dismiss()
                        }
                    }
                    .bold()
                }
            }
            .onAppear {
                serverURLString = viewModel.profile.serverURLString
                workspaceRootURI = viewModel.profile.workspaceRootURI
                bearerToken = viewModel.profile.bearerToken
                cfAuthorizationCookie = viewModel.profile.cfAuthorizationCookie
                serviceTokenClientId = viewModel.profile.serviceTokenClientId
                serviceTokenClientSecret = viewModel.profile.serviceTokenClientSecret
            }
        }
    }

    #if canImport(AuthenticationServices)
    private func launchCloudflareWebAuth() {
        guard let rawURL = ConnectionProfile(serverURLString: serverURLString).parsedServerURL,
              var comps = URLComponents(url: rawURL, resolvingAgainstBaseURL: false)
        else {
            authNote = "Enter a valid server URL before starting Cloudflare Access sign-in."
            return
        }
        if comps.scheme?.lowercased() == "ws" { comps.scheme = "http" }
        if comps.scheme?.lowercased() == "wss" { comps.scheme = "https" }
        comps.path = ""
        guard let authURL = comps.url else { return }

        let session = ASWebAuthenticationSession(
            url: authURL,
            callbackURLScheme: "webnvim"
        ) { callbackURL, error in
            if let error {
                Task { @MainActor in
                    authNote = "Sign-in did not return a token (\(error.localizedDescription)). Paste CF_Authorization manually if needed."
                }
                return
            }
            if let callbackURL,
               let callbackComps = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false),
               let token = callbackComps.queryItems?.first(where: { $0.name == "cf_authorization" || $0.name == "CF_Authorization" })?.value
            {
                Task { @MainActor in
                    cfAuthorizationCookie = token
                    authNote = "Captured CF_Authorization token from callback."
                }
            }
        }
        session.prefersEphemeralWebBrowserSession = false
        session.presentationContextProvider = WebAuthPresentationAnchor.shared
        session.start()
    }
    #endif
}

#if canImport(AuthenticationServices)
@MainActor
private final class WebAuthPresentationAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let shared = WebAuthPresentationAnchor()

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }
}
#endif
#endif
