import Foundation
import Observation
import WebNvimKit

public protocol WebNvimRESTClientProtocol: Sendable {
    func health() async throws -> HealthResponse
    func listSessions() async throws -> [SessionInfo]
    func createSession(_ request: CreateSessionRequest) async throws -> SessionInfo
    func updateSession(id: String, _ request: UpdateSessionRequest) async throws -> SessionInfo
    func deleteSession(id: String) async throws
    func openInSession(sessionId: String, _ request: OpenInSessionRequest) async throws -> Bool
    func listSessionBuffers(sessionId: String) async throws -> SessionBuffersResponse
    func listFiles(path: String?) async throws -> FileListResponse
}

public protocol WebNvimRPCTransport: Sendable {
    func eventsStream() async -> AsyncStream<RPCEvent>
    func connect() async throws
    func disconnect() async
    @discardableResult
    func attachUI(cols: Int, rows: Int, options: [String: MsgpackValue]?) async throws -> MsgpackValue
    @discardableResult
    func tryResize(cols: Int, rows: Int) async throws -> MsgpackValue
    @discardableResult
    func input(_ keys: String) async throws -> Int64
    func sendInput(_ keys: String) async throws
    func command(_ command: String) async throws
}

extension WebNvimRESTClient: WebNvimRESTClientProtocol {}
extension WebNvimRPCClient: WebNvimRPCTransport {}

public enum ConnectionStatus: Sendable, Equatable {
    case disconnected
    case connecting
    case connected
    case reconnecting(reason: String?)
    case failed(String)

    public var isConnected: Bool {
        if case .connected = self { return true }
        return false
    }

    public var label: String {
        switch self {
        case .disconnected: return "Disconnected"
        case .connecting: return "Connecting…"
        case .connected: return "Connected"
        case .reconnecting(let reason):
            if let reason, !reason.isEmpty {
                return "Reconnecting (\(reason))"
            }
            return "Reconnecting…"
        case .failed(let message):
            return "Failed: \(message)"
        }
    }
}

public struct RenderedGridSnapshot: Sendable, Equatable {
    public var lines: [String]
    public var text: String
    public var cursorOffsetUTF16: Int
}

/// Cross-platform view-model managing daemon connection, session CRUD, Neovim UI state, and input routing.
@MainActor
@Observable
public final class AppEditorViewModel {
    public typealias RESTClientFactory = @Sendable (
        _ baseURL: URL,
        _ auth: CloudflareAccessAuth
    ) -> any WebNvimRESTClientProtocol

    public typealias RPCTransportFactory = @Sendable (
        _ baseURL: URL,
        _ auth: CloudflareAccessAuth,
        _ sessionId: String?
    ) throws -> any WebNvimRPCTransport

    public var profile: ConnectionProfile
    public private(set) var connectionStatus: ConnectionStatus = .disconnected
    public private(set) var sessions: [SessionInfo] = []
    public private(set) var activeSessionId: String?
    public private(set) var editorState = EditorState()
    public private(set) var bufferSync = BufferSyncState()
    public private(set) var accessoryBar = AccessoryBarModel()
    public private(set) var renderedLines: [String] = []
    public private(set) var renderedText: String = ""
    public private(set) var cursorOffset: Int = 0
    public private(set) var gridCols: Int = Int(WebNvimProtocol.defaultCols)
    public private(set) var gridRows: Int = Int(WebNvimProtocol.defaultRows)
    public private(set) var errorBanner: String?
    public private(set) var isBusy: Bool = false

    private let restClientFactory: RESTClientFactory
    private let rpcTransportFactory: RPCTransportFactory
    private let userDefaults: UserDefaults?
    private var restClient: (any WebNvimRESTClientProtocol)?
    private var rpcClient: (any WebNvimRPCTransport)?
    private var eventsTask: Task<Void, Never>?
    private var rpcGeneration: UInt64 = 0

    public init(
        profile: ConnectionProfile = ConnectionProfile(),
        userDefaults: UserDefaults? = nil,
        restClientFactory: RESTClientFactory? = nil,
        rpcTransportFactory: RPCTransportFactory? = nil
    ) {
        self.profile = profile
        self.userDefaults = userDefaults
        self.restClientFactory = restClientFactory ?? Self.liveRESTClientFactory
        self.rpcTransportFactory = rpcTransportFactory ?? Self.liveRPCTransportFactory
    }

    public static let liveRESTClientFactory: RESTClientFactory = { baseURL, auth in
        WebNvimRESTClient(baseURL: baseURL, auth: auth)
    }

    public static let liveRPCTransportFactory: RPCTransportFactory = { baseURL, auth, sessionId in
        let wsURL = try WebNvimRPCClient.buildWebSocketURL(baseURL: baseURL, sessionId: sessionId)
        return WebNvimRPCClient(url: wsURL, auth: auth, autoReconnect: true)
    }

    public var activeSession: SessionInfo? {
        guard let activeSessionId else { return nil }
        return sessions.first(where: { $0.id == activeSessionId })
    }

    public var modeBadgeText: String {
        editorState.currentModeName.uppercased()
    }

    public func saveProfile() {
        if let userDefaults {
            profile.save(to: userDefaults)
        }
    }

    public func dismissError() {
        errorBanner = nil
    }

    public func connect(sessionId: String? = nil) async {
        guard let baseURL = profile.parsedBaseURL else {
            let message = "Invalid server URL: \(profile.serverURLString)"
            connectionStatus = .failed(message)
            errorBanner = message
            return
        }

        saveProfile()
        isBusy = true
        defer { isBusy = false }
        errorBanner = nil
        connectionStatus = .connecting

        do {
            let rest = restClientFactory(baseURL, profile.accessAuth)
            restClient = rest

            _ = try await rest.health()
            var fetched = try await rest.listSessions()
            let targetSessionId: String?
            if let sessionId {
                targetSessionId = sessionId
            } else if let existingActive = fetched.first(where: { $0.active }) ?? fetched.first {
                targetSessionId = existingActive.id
            } else {
                let created = try await rest.createSession(CreateSessionRequest(title: "Main"))
                fetched = [created]
                targetSessionId = created.id
            }

            sessions = fetched
            try await attachRPCSession(baseURL: baseURL, sessionId: targetSessionId)
        } catch {
            connectionStatus = .failed(error.localizedDescription)
            errorBanner = error.localizedDescription
        }
    }

    public func disconnect() {
        rpcGeneration &+= 1
        eventsTask?.cancel()
        eventsTask = nil
        let currentRPC = rpcClient
        rpcClient = nil
        Task {
            await currentRPC?.disconnect()
        }
        connectionStatus = .disconnected
    }

    public func refreshSessions() async {
        guard let restClient else { return }
        do {
            sessions = try await restClient.listSessions()
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    public func createSession(
        title: String? = nil,
        cwd: String? = nil,
        file: String? = nil,
        pinned: Bool = false,
        switchToNew: Bool = true
    ) async {
        guard let restClient else {
            errorBanner = "Not connected to daemon"
            return
        }
        isBusy = true
        defer { isBusy = false }

        do {
            let created = try await restClient.createSession(
                CreateSessionRequest(title: title, cwd: cwd, file: file, pinned: pinned)
            )
            sessions = try await restClient.listSessions()
            if !sessions.contains(where: { $0.id == created.id }) {
                sessions.append(created)
            }
            if switchToNew {
                await switchSession(id: created.id)
            }
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    public func switchSession(id: String) async {
        guard let baseURL = profile.parsedBaseURL else { return }
        isBusy = true
        defer { isBusy = false }
        errorBanner = nil

        do {
            try await attachRPCSession(baseURL: baseURL, sessionId: id)
            await refreshSessions()
        } catch {
            connectionStatus = .failed(error.localizedDescription)
            errorBanner = error.localizedDescription
        }
    }

    public func renameSession(id: String, title: String) async {
        guard let restClient else { return }
        do {
            let updated = try await restClient.updateSession(id: id, UpdateSessionRequest(title: title))
            replaceSession(updated)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    public func togglePinSession(id: String) async {
        guard let restClient,
              let existing = sessions.first(where: { $0.id == id })
        else { return }
        do {
            let updated = try await restClient.updateSession(
                id: id,
                UpdateSessionRequest(pinned: !existing.pinned)
            )
            replaceSession(updated)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    public func deleteSession(id: String) async {
        guard let restClient else { return }
        do {
            try await restClient.deleteSession(id: id)
            sessions.removeAll { $0.id == id }
            if activeSessionId == id {
                if let fallback = sessions.first {
                    await switchSession(id: fallback.id)
                } else {
                    disconnect()
                    activeSessionId = nil
                }
            }
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    public func openFile(path: String) async {
        guard let restClient, let sessionId = activeSessionId else { return }
        do {
            _ = try await restClient.openInSession(
                sessionId: sessionId,
                OpenInSessionRequest(path: path)
            )
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    public func sendRawInput(_ keys: String) async {
        guard !keys.isEmpty, let rpcClient else { return }
        do {
            _ = try await rpcClient.input(keys)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    public func handleTextInput(_ text: String) async {
        guard let encoded = accessoryBar.encodeText(text) else { return }
        await sendRawInput(encoded)
    }

    public func handleBackspace() async {
        await handleHardwareKey(HardwareKeyCommand(key: .backspace))
    }

    public func handleHardwareKey(_ command: HardwareKeyCommand) async {
        guard let encoded = accessoryBar.encodeHardwareKey(command) else { return }
        await sendRawInput(encoded)
    }

    public func handleAccessoryTap(_ item: AccessoryKeyItem) async {
        guard let encoded = accessoryBar.tap(item) else { return }
        await sendRawInput(encoded)
    }

    public func resize(cols: Int, rows: Int) async {
        let clampedCols = max(10, cols)
        let clampedRows = max(4, rows)
        guard clampedCols != gridCols || clampedRows != gridRows else { return }
        gridCols = clampedCols
        gridRows = clampedRows
        guard let rpcClient else { return }
        do {
            _ = try await rpcClient.tryResize(cols: clampedCols, rows: clampedRows)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    public func applyRPCEvent(_ event: RPCEvent) {
        switch event {
        case .connected:
            connectionStatus = .connected
        case .disconnected(let reason):
            if rpcClient != nil {
                connectionStatus = .reconnecting(reason: reason)
            } else {
                connectionStatus = .disconnected
            }
        case .notification(let method, let params):
            if method == WebNvimProtocol.redrawMethod {
                let flushed = editorState.applyRedraw(params: params)
                if accessoryBar.modeName != editorState.currentModeName {
                    accessoryBar.setMode(editorState.currentModeName)
                }
                if flushed || renderedText.isEmpty {
                    syncRenderedSnapshot()
                }
            } else {
                bufferSync.applyNotification(method: method, params: params)
            }
        case .request:
            break
        }
    }

    public static func renderSnapshot(from state: EditorState) -> RenderedGridSnapshot {
        guard let grid = state.grids[1], grid.rows > 0 else {
            return RenderedGridSnapshot(lines: [""], text: "", cursorOffsetUTF16: 0)
        }

        let cursorRow = max(0, min(state.cursorRow, grid.rows - 1))
        let cursorCol = max(0, state.cursorCol)

        var trimmedRows: [String] = []
        trimmedRows.reserveCapacity(grid.rows)
        var lastVisibleRow = 0

        for rowIdx in 0..<grid.rows {
            var line = grid.rowText(rowIdx)
            while line.last == " " {
                line.removeLast()
            }
            if !line.isEmpty || rowIdx == cursorRow {
                lastVisibleRow = rowIdx
            }
            if rowIdx == cursorRow && line.count < cursorCol {
                line.append(String(repeating: " ", count: cursorCol - line.count))
            }
            trimmedRows.append(line)
        }

        let visibleRows = Array(trimmedRows.prefix(lastVisibleRow + 1))
        let joined = visibleRows.joined(separator: "\n")

        var offset = 0
        for rowIdx in 0..<cursorRow where rowIdx < visibleRows.count {
            offset += visibleRows[rowIdx].utf16.count + 1
        }
        if cursorRow < visibleRows.count {
            let linePrefix = visibleRows[cursorRow].prefix(cursorCol)
            offset += String(linePrefix).utf16.count
        }

        return RenderedGridSnapshot(
            lines: visibleRows,
            text: joined,
            cursorOffsetUTF16: offset
        )
    }

    private func attachRPCSession(baseURL: URL, sessionId: String?) async throws {
        rpcGeneration &+= 1
        eventsTask?.cancel()
        eventsTask = nil
        if let previous = rpcClient {
            rpcClient = nil
            await previous.disconnect()
        }

        if restClient == nil {
            restClient = restClientFactory(baseURL, profile.accessAuth)
        }
        let rpc = try rpcTransportFactory(baseURL, profile.accessAuth, sessionId)
        rpcClient = rpc
        activeSessionId = sessionId
        editorState = EditorState()
        bufferSync = BufferSyncState()
        syncRenderedSnapshot()

        let generation = rpcGeneration
        let stream = await rpc.eventsStream()
        eventsTask = Task { [weak self] in
            for await event in stream {
                guard !Task.isCancelled, let self, self.rpcGeneration == generation else { break }
                self.applyRPCEvent(event)
            }
        }

        do {
            try await rpc.connect()
            _ = try await rpc.attachUI(cols: gridCols, rows: gridRows, options: nil)
            if self.rpcGeneration == generation {
                connectionStatus = .connected
            }
        } catch {
            if self.rpcGeneration == generation {
                rpcGeneration &+= 1
                eventsTask?.cancel()
                eventsTask = nil
                rpcClient = nil
            }
            await rpc.disconnect()
            throw error
        }
    }

    private func syncRenderedSnapshot() {
        let snapshot = Self.renderSnapshot(from: editorState)
        renderedLines = snapshot.lines
        renderedText = snapshot.text
        cursorOffset = snapshot.cursorOffsetUTF16
    }

    private func replaceSession(_ updated: SessionInfo) {
        if let idx = sessions.firstIndex(where: { $0.id == updated.id }) {
            sessions[idx] = updated
        } else {
            sessions.append(updated)
        }
    }
}
