import Foundation
import WebNvimKit

/// Server URL and Cloudflare Access credentials persisted per user device.
public struct ConnectionProfile: Codable, Sendable, Equatable {
    public static let defaultServerURL = "http://127.0.0.1:3000"
    public static let userDefaultsKey = "com.jarredbarber.webnvim.connectionProfile"

    public var serverURLString: String
    public var cfAuthorizationCookie: String
    public var serviceTokenClientId: String
    public var serviceTokenClientSecret: String

    public init(
        serverURLString: String = ConnectionProfile.defaultServerURL,
        cfAuthorizationCookie: String = "",
        serviceTokenClientId: String = "",
        serviceTokenClientSecret: String = ""
    ) {
        self.serverURLString = serverURLString
        self.cfAuthorizationCookie = cfAuthorizationCookie
        self.serviceTokenClientId = serviceTokenClientId
        self.serviceTokenClientSecret = serviceTokenClientSecret
    }

    public var parsedBaseURL: URL? {
        let trimmed = serverURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host,
              !host.isEmpty
        else {
            return nil
        }
        return components.url
    }

    public var accessAuth: CloudflareAccessAuth {
        let cookie = cfAuthorizationCookie.trimmingCharacters(in: .whitespacesAndNewlines)
        let clientId = serviceTokenClientId.trimmingCharacters(in: .whitespacesAndNewlines)
        let clientSecret = serviceTokenClientSecret.trimmingCharacters(in: .whitespacesAndNewlines)
        return CloudflareAccessAuth(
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
