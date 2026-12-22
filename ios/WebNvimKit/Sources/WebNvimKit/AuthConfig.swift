import Foundation

/// Authentication headers and cookies for Cloudflare Access-protected `webnvim-daemon` instances.
public struct CloudflareAccessAuth: Sendable, Equatable {
    public var cfAuthorizationCookie: String?
    public var serviceTokenClientId: String?
    public var serviceTokenClientSecret: String?
    public var additionalHeaders: [String: String]

    public init(
        cfAuthorizationCookie: String? = nil,
        serviceTokenClientId: String? = nil,
        serviceTokenClientSecret: String? = nil,
        additionalHeaders: [String: String] = [:]
    ) {
        self.cfAuthorizationCookie = cfAuthorizationCookie
        self.serviceTokenClientId = serviceTokenClientId
        self.serviceTokenClientSecret = serviceTokenClientSecret
        self.additionalHeaders = additionalHeaders
    }

    public func apply(to request: inout URLRequest) {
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
