import Foundation
import WebNvimKit

/// Daemon WebSocket URL, workspace root URI, and authentication credentials persisted per user device.
public struct ConnectionProfile: Codable, Sendable, Equatable {
    public static let defaultServerURL = "ws://127.0.0.1:3000/ws"
    public static let userDefaultsKey = "com.jarredbarber.webnvim.connectionProfile.v2"

    public var serverURLString: String
    public var workspaceRootURI: String
    public var bearerToken: String
    public var cfAuthorizationCookie: String
    public var serviceTokenClientId: String
    public var serviceTokenClientSecret: String

    public init(
        serverURLString: String = ConnectionProfile.defaultServerURL,
        workspaceRootURI: String = "",
        bearerToken: String = "",
        cfAuthorizationCookie: String = "",
        serviceTokenClientId: String = "",
        serviceTokenClientSecret: String = ""
    ) {
        self.serverURLString = serverURLString
        self.workspaceRootURI = workspaceRootURI
        self.bearerToken = bearerToken
        self.cfAuthorizationCookie = cfAuthorizationCookie
        self.serviceTokenClientId = serviceTokenClientId
        self.serviceTokenClientSecret = serviceTokenClientSecret
    }

    public var parsedServerURL: URL? {
        let trimmed = serverURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "ws" || scheme == "wss" || scheme == "http" || scheme == "https",
              let host = components.host,
              !host.isEmpty
        else {
            return nil
        }
        return components.url
    }

    public var normalizedWorkspaceRootURI: String? {
        let trimmed = workspaceRootURI.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return SystemURI.file(trimmed)
    }

    public var authConfig: AuthConfig {
        let bearer = bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let cookie = cfAuthorizationCookie.trimmingCharacters(in: .whitespacesAndNewlines)
        let clientId = serviceTokenClientId.trimmingCharacters(in: .whitespacesAndNewlines)
        let clientSecret = serviceTokenClientSecret.trimmingCharacters(in: .whitespacesAndNewlines)
        return AuthConfig(
            bearerToken: bearer.isEmpty ? nil : bearer,
            cfAuthorizationCookie: cookie.isEmpty ? nil : cookie,
            serviceTokenClientId: clientId.isEmpty ? nil : clientId,
            serviceTokenClientSecret: clientSecret.isEmpty ? nil : clientSecret
        )
    }

    public static func load(
        from defaults: UserDefaults = .standard,
        key: String = userDefaultsKey
    ) -> ConnectionProfile {
        guard let data = defaults.data(forKey: key),
              let decoded = try? JSONDecoder().decode(ConnectionProfile.self, from: data)
        else {
            return ConnectionProfile()
        }
        return decoded
    }

    public func save(
        to defaults: UserDefaults = .standard,
        key: String = userDefaultsKey
    ) {
        if let data = try? JSONEncoder().encode(self) {
            defaults.set(data, forKey: key)
        }
    }
}
