import Foundation

/// Authentication headers and cookies for `webnvim-daemon` instances (Bearer token, Cloudflare Access, custom headers).
public struct AuthConfig: Sendable, Equatable {
    public var bearerToken: String?
    public var cfAuthorizationCookie: String?
    public var serviceTokenClientId: String?
    public var serviceTokenClientSecret: String?
    public var additionalHeaders: [String: String]

    public init(
        bearerToken: String? = nil,
        cfAuthorizationCookie: String? = nil,
        serviceTokenClientId: String? = nil,
        serviceTokenClientSecret: String? = nil,
        additionalHeaders: [String: String] = [:]
    ) {
        self.bearerToken = bearerToken
        self.cfAuthorizationCookie = cfAuthorizationCookie
        self.serviceTokenClientId = serviceTokenClientId
        self.serviceTokenClientSecret = serviceTokenClientSecret
        self.additionalHeaders = additionalHeaders
    }

    public func apply(to request: inout URLRequest) {
        if let bearer = bearerToken?.trimmingCharacters(in: .whitespacesAndNewlines),
           !bearer.isEmpty
        {
            request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }

        if let token = cfAuthorizationCookie?.trimmingCharacters(in: .whitespacesAndNewlines),
           !token.isEmpty
        {
            let cookiePair = "CF_Authorization=\(token)"
            if let existing = request.value(forHTTPHeaderField: "Cookie"), !existing.isEmpty {
                request.setValue("\(existing); \(cookiePair)", forHTTPHeaderField: "Cookie")
            } else {
                request.setValue(cookiePair, forHTTPHeaderField: "Cookie")
            }
        }

        if let clientId = serviceTokenClientId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !clientId.isEmpty
        {
            request.setValue(clientId, forHTTPHeaderField: "CF-Access-Client-Id")
        }

        if let clientSecret = serviceTokenClientSecret?.trimmingCharacters(in: .whitespacesAndNewlines),
           !clientSecret.isEmpty
        {
            request.setValue(clientSecret, forHTTPHeaderField: "CF-Access-Client-Secret")
        }

        for (name, value) in additionalHeaders {
            request.setValue(value, forHTTPHeaderField: name)
        }
    }
}

public typealias CloudflareAccessAuth = AuthConfig
