import Foundation

public enum WebNvimAPIError: Error, LocalizedError, Equatable, Sendable {
    case invalidURL(String)
    case httpError(statusCode: Int, message: String)
    case decodingError(String)
    case transportError(String)

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let url):
            return "Invalid URL: \(url)"
        case .httpError(let statusCode, let message):
            return "HTTP \(statusCode): \(message)"
        case .decodingError(let msg):
            return "Failed to decode response: \(msg)"
        case .transportError(let msg):
            return "Transport error: \(msg)"
        }
    }
}

private struct ErrorEnvelope: Decodable {
    let error: String
}

/// REST client for `webnvim-daemon` HTTP endpoints.
public final class WebNvimRESTClient: @unchecked Sendable {
    public let baseURL: URL
    public let auth: CloudflareAccessAuth
    private let session: URLSession
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(
        baseURL: URL,
        auth: CloudflareAccessAuth = CloudflareAccessAuth(),
        session: URLSession = .shared
    ) {
        self.baseURL = baseURL
        self.auth = auth
        self.session = session
    }

    public func buildRequest(
        path: String,
        queryItems: [URLQueryItem] = [],
        method: String = "GET",
        body: Data? = nil,
        accept: String? = "application/json"
    ) throws -> URLRequest {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw WebNvimAPIError.invalidURL(baseURL.absoluteString)
        }
        let basePath = components.path == "/" ? "" : components.path
        let normalizedPath = path.hasPrefix("/") ? path : "/\(path)"
        components.percentEncodedPath = basePath + normalizedPath
        if !queryItems.isEmpty {
            components.queryItems = queryItems
        }
        guard let url = components.url else {
            throw WebNvimAPIError.invalidURL(path)
        }

        var request = URLRequest(url: url)
        request.httpMethod = method
        if let accept {
            request.setValue(accept, forHTTPHeaderField: "Accept")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        auth.apply(to: &request)
        return request
    }

    public static func extractAPIError(statusCode: Int, data: Data) -> WebNvimAPIError {
        if !data.isEmpty,
           let envelope = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
        {
            return .httpError(statusCode: statusCode, message: envelope.error)
        }
        if let text = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !text.isEmpty
        {
            return .httpError(statusCode: statusCode, message: text)
        }
        return .httpError(statusCode: statusCode, message: "Request failed with status \(statusCode)")
    }

    public func health() async throws -> HealthResponse {
        try await requestJSON(path: WebNvimProtocol.healthRoute)
    }

    public func fetchSettings() async throws -> ServerSettings {
        try await requestJSON(path: WebNvimProtocol.settingsRoute)
    }

    public func updateSettings(_ settings: ServerSettings) async throws -> ServerSettings {
        try await sendJSON(path: WebNvimProtocol.settingsRoute, method: "PUT", payload: settings)
    }

    public func listSessions() async throws -> [SessionInfo] {
        try await requestJSON(path: WebNvimProtocol.sessionsRoute)
    }

    public func getSession(id: String) async throws -> SessionInfo {
        try await requestJSON(path: WebNvimProtocol.sessionRoute(id: id))
    }

    public func createSession(_ request: CreateSessionRequest = CreateSessionRequest()) async throws -> SessionInfo {
        try await sendJSON(path: WebNvimProtocol.sessionsRoute, method: "POST", payload: request)
    }

    public func updateSession(id: String, _ request: UpdateSessionRequest) async throws -> SessionInfo {
        try await sendJSON(path: WebNvimProtocol.sessionRoute(id: id), method: "PATCH", payload: request)
    }

    public func deleteSession(id: String) async throws {
        let req = try buildRequest(path: WebNvimProtocol.sessionRoute(id: id), method: "DELETE", accept: nil)
        _ = try await execute(req)
    }

    public func listSessionBuffers(sessionId: String) async throws -> SessionBuffersResponse {
        try await requestJSON(path: WebNvimProtocol.sessionBuffersRoute(id: sessionId))
    }

    public func openInSession(sessionId: String, _ request: OpenInSessionRequest) async throws -> Bool {
        let resp: OkResponse = try await sendJSON(
            path: WebNvimProtocol.sessionOpenRoute(id: sessionId),
            method: "POST",
            payload: request
        )
        return resp.ok
    }

    public func listFiles(path: String? = nil) async throws -> FileListResponse {
        var items: [URLQueryItem] = []
        if let path, !path.isEmpty {
            items.append(URLQueryItem(name: "path", value: path))
        }
        return try await requestJSON(path: WebNvimProtocol.filesRoute, queryItems: items)
    }

    public func searchFiles(query: String, limit: Int? = nil) async throws -> FileSearchResponse {
        var items = [URLQueryItem(name: "q", value: query)]
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        return try await requestJSON(path: WebNvimProtocol.filesSearchRoute, queryItems: items)
    }

    public func fetchImageData(path: String, sessionId: String? = nil, hash: String? = nil) async throws -> Data {
        var items = [URLQueryItem(name: "path", value: path)]
        if let sessionId, !sessionId.isEmpty {
            items.append(URLQueryItem(name: "session", value: sessionId))
        }
        if let hash, !hash.isEmpty {
            items.append(URLQueryItem(name: "v", value: hash))
        }
        let req = try buildRequest(path: WebNvimProtocol.imagesRoute, queryItems: items, method: "GET", accept: nil)
        return try await execute(req)
    }

    private func sendJSON<Payload: Encodable, Response: Decodable>(
        path: String,
        method: String,
        payload: Payload
    ) async throws -> Response {
        let body = try encoder.encode(payload)
        let req = try buildRequest(path: path, method: method, body: body)
        let data = try await execute(req)
        do {
            return try decoder.decode(Response.self, from: data)
        } catch {
            throw WebNvimAPIError.decodingError(error.localizedDescription)
        }
    }

    private func requestJSON<Response: Decodable>(
        path: String,
        queryItems: [URLQueryItem] = []
    ) async throws -> Response {
        let req = try buildRequest(path: path, queryItems: queryItems, method: "GET")
        let data = try await execute(req)
        do {
            return try decoder.decode(Response.self, from: data)
        } catch {
            throw WebNvimAPIError.decodingError(error.localizedDescription)
        }
    }

    private func execute(_ request: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw WebNvimAPIError.transportError(error.localizedDescription)
        }

        guard let http = response as? HTTPURLResponse else {
            throw WebNvimAPIError.transportError("Non-HTTP response received")
        }

        guard (200..<300).contains(http.statusCode) else {
            throw Self.extractAPIError(statusCode: http.statusCode, data: data)
        }

        return data
    }
}
