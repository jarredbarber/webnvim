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
    @State private var cfAuthorizationCookie = ""
    @State private var serviceTokenClientId = ""
    @State private var serviceTokenClientSecret = ""
    @State private var authNote: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Daemon Server") {
                    TextField("Base URL", text: $serverURLString)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Text("Examples: http://127.0.0.1:3000 or https://nvim.example.com")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Section("Cloudflare Access (Cookie)") {
                    SecureField("CF_Authorization token (optional)", text: $cfAuthorizationCookie)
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
                    } else {
                        Text("Paste a CF_Authorization JWT cookie or use Service Token headers below for headless access.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Section("Cloudflare Access (Service Token)") {
                    TextField("CF-Access-Client-Id (optional)", text: $serviceTokenClientId)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("CF-Access-Client-Secret (optional)", text: $serviceTokenClientSecret)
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
                cfAuthorizationCookie = viewModel.profile.cfAuthorizationCookie
                serviceTokenClientId = viewModel.profile.serviceTokenClientId
                serviceTokenClientSecret = viewModel.profile.serviceTokenClientSecret
            }
        }
    }

    #if canImport(AuthenticationServices)
    private func launchCloudflareWebAuth() {
        guard let url = URL(string: serverURLString.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https" || url.scheme == "http"
        else {
            authNote = "Enter a valid server URL before starting Cloudflare Access sign-in."
            return
        }

        let session = ASWebAuthenticationSession(
            url: url,
            callbackURLScheme: "webnvim"
        ) { callbackURL, error in
            if let error {
                Task { @MainActor in
                    authNote = "Sign-in did not return a token (\(error.localizedDescription)). Paste CF_Authorization manually if needed."
                }
                return
            }
            if let callbackURL,
               let comps = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false),
               let token = comps.queryItems?.first(where: { $0.name == "cf_authorization" || $0.name == "CF_Authorization" })?.value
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
