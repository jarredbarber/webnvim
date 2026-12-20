import Foundation
import Testing
@testable import WebNvimKit

@Suite("Protocol constants, Codable DTOs, and REST/Auth helpers")
struct ProtocolAndRESTTests {
    @Test("Protocol constants match Rust contract")
    func protocolConstantsMatchRustContract() {
        #expect(WebNvimProtocol.defaultHost == "127.0.0.1")
        #expect(WebNvimProtocol.defaultPort == 3000)
        #expect(WebNvimProtocol.defaultCols == 80)
        #expect(WebNvimProtocol.defaultRows == 24)
        #expect(WebNvimProtocol.defaultWsHeartbeatSecs == 25)
        #expect(WebNvimProtocol.healthRoute == "/api/health")
        #expect(WebNvimProtocol.settingsRoute == "/api/settings")
        #expect(WebNvimProtocol.sessionsRoute == "/api/sessions")
        #expect(WebNvimProtocol.filesRoute == "/api/files")
        #expect(WebNvimProtocol.filesSearchRoute == "/api/files/search")
        #expect(WebNvimProtocol.imagesRoute == "/api/images")
        #expect(WebNvimProtocol.wsRoute == "/ws")
        #expect(WebNvimProtocol.wsSessionPrefix == "/ws/session")
        #expect(WebNvimProtocol.rpcRequest == 0)
        #expect(WebNvimProtocol.rpcResponse == 1)
        #expect(WebNvimProtocol.rpcNotification == 2)
        #expect(WebNvimProtocol.nvimUiAttach == "nvim_ui_attach")
        #expect(WebNvimProtocol.nvimUiDetach == "nvim_ui_detach")
        #expect(WebNvimProtocol.nvimUiTryResize == "nvim_ui_try_resize")
        #expect(WebNvimProtocol.nvimInput == "nvim_input")
        #expect(WebNvimProtocol.redrawMethod == "redraw")
        #expect(WebNvimProtocol.sessionRoute(id: "a/b") == "/api/sessions/a%2Fb")
        #expect(WebNvimProtocol.sessionBuffersRoute(id: "s1") == "/api/sessions/s1/buffers")
        #expect(WebNvimProtocol.sessionOpenRoute(id: "s1") == "/api/sessions/s1/open")
        #expect(WebNvimProtocol.wsSessionRoute(id: "s1") == "/ws/session/s1")
    }

    @Test("Codable DTOs round-trip")
    func codableRoundTrips() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let settings = ServerSettings(defaultBaseDir: "/tmp/work", ephemeralTTLSecs: 1800)
        #expect(try decoder.decode(ServerSettings.self, from: encoder.encode(settings)) == settings)

        let session = SessionInfo(
            id: "default",
            title: "main.rs",
            cwd: "/tmp",
            mode: .normal,
            pid: 42,
            cols: 80,
            rows: 24,
            pinned: false,
            active: true,
            dirty: false,
            lastActiveAt: 1_700_000_000_000
        )
        #expect(try decoder.decode(SessionInfo.self, from: encoder.encode(session)) == session)

        let otherMode = SessionMode.other("select")
        let encodedMode = try encoder.encode(otherMode)
        #expect(String(data: encodedMode, encoding: .utf8) == "{\"other\":\"select\"}")
        #expect(try decoder.decode(SessionMode.self, from: encodedMode) == otherMode)

        let createReq = CreateSessionRequest(title: "api", cwd: "/srv/app", file: "src/main.rs", pinned: true)
        #expect(try decoder.decode(CreateSessionRequest.self, from: encoder.encode(createReq)) == createReq)

        let updateReq = UpdateSessionRequest(title: "renamed", pinned: false)
        #expect(try decoder.decode(UpdateSessionRequest.self, from: encoder.encode(updateReq)) == updateReq)

        let fileList = FileListResponse(
            root: "/srv/repo",
            path: "src/ui",
            breadcrumbs: [FileBreadcrumb(name: "repo", path: "")],
            entries: [
                FileEntry(
                    name: "App.swift",
                    path: "src/ui/App.swift",
                    kind: .file,
                    isDir: false,
                    size: 1234,
                    modifiedAt: 1_700_000_000_000
                ),
            ]
        )
        #expect(try decoder.decode(FileListResponse.self, from: encoder.encode(fileList)) == fileList)

        let fileSearch = FileSearchResponse(
            root: "/srv/repo",
            query: "app",
            truncated: false,
            hits: [
                FileSearchHit(
                    name: "App.swift",
                    path: "src/ui/App.swift",
                    score: 42,
                    positions: [7, 8, 9],
                    size: 1234,
                    modifiedAt: 1_700_000_000_000
                ),
            ]
        )
        #expect(try decoder.decode(FileSearchResponse.self, from: encoder.encode(fileSearch)) == fileSearch)

        let buffers = SessionBuffersResponse(
            sessionId: "default",
            buffers: [
                SessionBufferInfo(
                    bufnr: 1,
                    name: "/srv/repo/App.swift",
                    displayPath: "App.swift",
                    relPath: "App.swift",
                    listed: true,
                    loaded: true,
                    modified: false,
                    current: true
                ),
            ]
        )
        #expect(try decoder.decode(SessionBuffersResponse.self, from: encoder.encode(buffers)) == buffers)

        let openReq = OpenInSessionRequest(path: "App.swift", bufnr: nil)
        #expect(try decoder.decode(OpenInSessionRequest.self, from: encoder.encode(openReq)) == openReq)

        let splitZoom = SplitZoomNotificationPayload(zoomed: true, tabpage: 1, winId: 1002)
        #expect(try decoder.decode(SplitZoomNotificationPayload.self, from: encoder.encode(splitZoom)) == splitZoom)

        let imagePayload = ImageNotificationPayload(
            action: .place,
            imageId: "img-1",
            gridId: 2,
            winId: 1000,
            bufnr: 1,
            row: 3.0,
            col: 4.0,
            width: 12.0,
            height: 6.0,
            pixelWidth: 480,
            pixelHeight: 240,
            zindex: 10,
            src: "assets/diagram.png",
            hash: "abc123",
            anchor: .buffer,
            fit: .contain,
            topline: 0,
            leftcol: 0,
            textoff: 2,
            placements: nil
        )
        #expect(try decoder.decode(ImageNotificationPayload.self, from: encoder.encode(imagePayload)) == imagePayload)
    }

    @Test("Cloudflare Access headers and cookie injected on REST and WS requests")
    func cloudflareAccessHeaderAndCookieInjection() throws {
        let auth = CloudflareAccessAuth(
            cfAuthorizationCookie: "jwt-cookie-token",
            serviceTokenClientId: "client-id-123",
            serviceTokenClientSecret: "client-secret-456"
        )

        let restClient = WebNvimRESTClient(baseURL: URL(string: "https://nvim.example.com")!, auth: auth)
        let restReq = try restClient.buildRequest(path: WebNvimProtocol.sessionsRoute, method: "GET")
        #expect(restReq.value(forHTTPHeaderField: "Cookie") == "CF_Authorization=jwt-cookie-token")
        #expect(restReq.value(forHTTPHeaderField: "CF-Access-Client-Id") == "client-id-123")
        #expect(restReq.value(forHTTPHeaderField: "CF-Access-Client-Secret") == "client-secret-456")

        let wsURL = try WebNvimRPCClient.buildWebSocketURL(
            baseURL: URL(string: "https://nvim.example.com")!,
            sessionId: "work-1"
        )
        #expect(wsURL.absoluteString == "wss://nvim.example.com/ws/session/work-1")

        let wsReq = WebNvimRPCClient.buildWebSocketRequest(url: wsURL, auth: auth)
        #expect(wsReq.value(forHTTPHeaderField: "Cookie") == "CF_Authorization=jwt-cookie-token")
        #expect(wsReq.value(forHTTPHeaderField: "CF-Access-Client-Id") == "client-id-123")
        #expect(wsReq.value(forHTTPHeaderField: "CF-Access-Client-Secret") == "client-secret-456")
        #expect(wsReq.value(forHTTPHeaderField: "Origin")?.lowercased() != "null")
    }

    @Test("REST error extraction parses JSON error envelope")
    func restErrorExtraction() {
        let body = Data(#"{"error":"unknown session: missing"}"#.utf8)
        let err = WebNvimRESTClient.extractAPIError(statusCode: 404, data: body)
        #expect(err == .httpError(statusCode: 404, message: "unknown session: missing"))
    }
}
