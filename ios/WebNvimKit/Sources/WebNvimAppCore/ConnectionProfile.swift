import Foundation
import Security
import WebNvimKit

/// Persistent storage abstraction for authentication tokens and secrets.
public protocol CredentialStore: Sendable {
    func string(forAccount account: String) -> String?
    func set(_ value: String, forAccount account: String)
    func removeValue(forAccount account: String)
}

/// Keychain-backed `CredentialStore` using `Security` generic password items.
public struct KeychainCredentialStore: CredentialStore {
    public static let defaultService = "com.jarredbarber.webnvim.credentials"

    public let service: String

    public init(service: String = KeychainCredentialStore.defaultService) {
        self.service = service
    }

    public func string(forAccount account: String) -> String? {
        var query = baseQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess,
              let data = result as? Data,
              let value = String(data: data, encoding: .utf8)
        else {
            return nil
        }
        return value
    }

    public func set(_ value: String, forAccount account: String) {
        if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            removeValue(forAccount: account)
            return
        }
        guard let data = value.data(using: .utf8) else { return }

        let query = baseQuery(account: account)
        let attributesToUpdate: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, attributesToUpdate as CFDictionary)
        if status == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(addQuery as CFDictionary, nil)
        }
    }

    public func removeValue(forAccount account: String) {
        SecItemDelete(baseQuery(account: account) as CFDictionary)
    }

    private func baseQuery(account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}

/// Thread-safe in-memory `CredentialStore` for deterministic unit tests without host Keychain access.
public final class InMemoryCredentialStore: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: String]

    public init(initialValues: [String: String] = [:]) {
        self.storage = initialValues
    }

    public var count: Int {
        lock.withLock { storage.count }
    }

    public func string(forAccount account: String) -> String? {
        lock.withLock { storage[account] }
    }

    public func set(_ value: String, forAccount account: String) {
        lock.withLock {
            if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                storage.removeValue(forKey: account)
            } else {
                storage[account] = value
            }
        }
    }

    public func removeValue(forAccount account: String) {
        lock.withLock {
            _ = storage.removeValue(forKey: account)
        }
    }
}

/// Daemon WebSocket URL, workspace root URI, and authentication credentials persisted per user device.
public struct ConnectionProfile: Codable, Sendable, Equatable {
    public static let defaultServerURL = "ws://127.0.0.1:3000/ws"
    public static let userDefaultsKey = "com.jarredbarber.webnvim.connectionProfile.v2"
    public static let legacyV1UserDefaultsKey = "com.jarredbarber.webnvim.connectionProfile"

    private enum CredentialField: String, CaseIterable {
        case bearerToken
        case cfAuthorizationCookie
        case serviceTokenClientId
        case serviceTokenClientSecret

        func account(forProfileKey profileKey: String) -> String {
            "\(profileKey).\(rawValue)"
        }
    }

    private struct PersistedConnectionSettings: Codable {
        var serverURLString: String
        var workspaceRootURI: String
    }

    private struct LegacyConnectionProfilePayload: Codable {
        var serverURLString: String?
        var workspaceRootURI: String?
        var bearerToken: String?
        var cfAuthorizationCookie: String?
        var serviceTokenClientId: String?
        var serviceTokenClientSecret: String?

        var hasAnySecretKey: Bool {
            bearerToken != nil
                || cfAuthorizationCookie != nil
                || serviceTokenClientId != nil
                || serviceTokenClientSecret != nil
        }

        func secret(for field: CredentialField) -> String? {
            switch field {
            case .bearerToken: return bearerToken
            case .cfAuthorizationCookie: return cfAuthorizationCookie
            case .serviceTokenClientId: return serviceTokenClientId
            case .serviceTokenClientSecret: return serviceTokenClientSecret
            }
        }
    }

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
        key: String = userDefaultsKey,
        credentialStore: any CredentialStore = KeychainCredentialStore()
    ) -> ConnectionProfile {
        var settings: PersistedConnectionSettings?

        if let data = defaults.data(forKey: key),
           let legacyPayload = try? JSONDecoder().decode(LegacyConnectionProfilePayload.self, from: data)
        {
            let resolvedSettings = PersistedConnectionSettings(
                serverURLString: legacyPayload.serverURLString ?? defaultServerURL,
                workspaceRootURI: legacyPayload.workspaceRootURI ?? ""
            )
            settings = resolvedSettings

            if legacyPayload.hasAnySecretKey {
                migrateSecrets(from: legacyPayload, profileKey: key, into: credentialStore)
                persistSettings(resolvedSettings, to: defaults, key: key)
            }
        }

        if key == userDefaultsKey,
           let v1Data = defaults.data(forKey: legacyV1UserDefaultsKey)
        {
            if let v1Payload = try? JSONDecoder().decode(LegacyConnectionProfilePayload.self, from: v1Data) {
                if settings == nil {
                    let resolvedSettings = PersistedConnectionSettings(
                        serverURLString: v1Payload.serverURLString ?? defaultServerURL,
                        workspaceRootURI: v1Payload.workspaceRootURI ?? ""
                    )
                    settings = resolvedSettings
                    persistSettings(resolvedSettings, to: defaults, key: key)
                }
                migrateSecrets(from: v1Payload, profileKey: key, into: credentialStore)
            }
            defaults.removeObject(forKey: legacyV1UserDefaultsKey)
        }

        let resolved = settings ?? PersistedConnectionSettings(
            serverURLString: defaultServerURL,
            workspaceRootURI: ""
        )

        return ConnectionProfile(
            serverURLString: resolved.serverURLString,
            workspaceRootURI: resolved.workspaceRootURI,
            bearerToken: readSecret(.bearerToken, profileKey: key, from: credentialStore),
            cfAuthorizationCookie: readSecret(.cfAuthorizationCookie, profileKey: key, from: credentialStore),
            serviceTokenClientId: readSecret(.serviceTokenClientId, profileKey: key, from: credentialStore),
            serviceTokenClientSecret: readSecret(.serviceTokenClientSecret, profileKey: key, from: credentialStore)
        )
    }

    public func save(
        to defaults: UserDefaults = .standard,
        key: String = userDefaultsKey,
        credentialStore: any CredentialStore = KeychainCredentialStore()
    ) {
        let settings = PersistedConnectionSettings(
            serverURLString: serverURLString,
            workspaceRootURI: workspaceRootURI
        )
        Self.persistSettings(settings, to: defaults, key: key)

        let pairs: [(CredentialField, String)] = [
            (.bearerToken, bearerToken),
            (.cfAuthorizationCookie, cfAuthorizationCookie),
            (.serviceTokenClientId, serviceTokenClientId),
            (.serviceTokenClientSecret, serviceTokenClientSecret),
        ]
        for (field, value) in pairs {
            let account = field.account(forProfileKey: key)
            if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                credentialStore.removeValue(forAccount: account)
            } else {
                credentialStore.set(value, forAccount: account)
            }
        }

        if key == Self.userDefaultsKey {
            defaults.removeObject(forKey: Self.legacyV1UserDefaultsKey)
        }
    }

    private static func persistSettings(
        _ settings: PersistedConnectionSettings,
        to defaults: UserDefaults,
        key: String
    ) {
        if let data = try? JSONEncoder().encode(settings) {
            defaults.set(data, forKey: key)
        }
    }

    private static func readSecret(
        _ field: CredentialField,
        profileKey: String,
        from credentialStore: any CredentialStore
    ) -> String {
        credentialStore.string(forAccount: field.account(forProfileKey: profileKey)) ?? ""
    }

    private static func migrateSecrets(
        from payload: LegacyConnectionProfilePayload,
        profileKey: String,
        into credentialStore: any CredentialStore
    ) {
        for field in CredentialField.allCases {
            guard let legacyValue = payload.secret(for: field),
                  !legacyValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else {
                continue
            }
            let account = field.account(forProfileKey: profileKey)
            let existing = credentialStore.string(forAccount: account)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if existing.isEmpty {
                credentialStore.set(legacyValue, forAccount: account)
            }
        }
    }
}
