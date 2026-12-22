import Foundation
import Observation
import WebNvimKit

public protocol SystemClientProtocol: Sendable {
    func eventsStream() async -> AsyncStream<SystemClientEvent>
    func connect() async throws
    func disconnect() async
    func fetchHealth() async throws -> DaemonHealthResponse
    func listDir(uri: String, recursive: Bool) async throws -> ListDirResult
    func read(uri: String) async throws -> ReadResult
    func writeCas(uri: String, expectedBase: BaseRevision?, content: String) async throws -> WriteCasResult
    @discardableResult
    func watch(uri: String, recursive: Bool) async throws -> String
    @discardableResult
    func unwatch(uri: String) async throws -> String
    func search(
        query: String,
        root: String?,
        caseSensitive: Bool,
        maxResults: UInt32?
    ) async throws -> SearchResponse
}

extension SystemClient: SystemClientProtocol {
    public func search(
        query: String,
        root: String?,
        caseSensitive: Bool,
        maxResults: UInt32?
    ) async throws -> SearchResponse {
        try await search(
            query: query,
            root: root,
            caseSensitive: caseSensitive,
            maxResults: maxResults,
            timeout: .seconds(20)
        )
    }
}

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
        case .disconnected:
            return "Disconnected"
        case .connecting:
            return "Connecting…"
        case .connected:
            return "Connected"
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

public enum ExternalChangeNotice: Sendable, Equatable {
    case modified(uri: String, remoteRevision: BaseRevision?)
    case removed(uri: String)

    public var uri: String {
        switch self {
        case .modified(let uri, _), .removed(let uri):
            return uri
        }
    }

    public var message: String {
        switch self {
        case .modified(let uri, _):
            return "\(SystemURI.fileName(for: uri)) changed on disk."
        case .removed(let uri):
            return "\(SystemURI.fileName(for: uri)) was removed on disk."
        }
    }

    public var canReload: Bool {
        if case .modified = self { return true }
        return false
    }
}

public enum PendingUnsavedAction: Sendable, Equatable {
    case openFile(uri: String, line: Int?)
    case reloadCurrentFile
}

/// Cross-platform view model managing `webnvim-daemon` `/ws` connection, file browsing,
/// native buffer editing, CAS saves, ripgrep search, and filesystem watch notifications.
@MainActor
@Observable
public final class AppEditorViewModel {
    public typealias ClientFactory = @Sendable (
        _ url: URL,
        _ auth: AuthConfig
    ) throws -> any SystemClientProtocol

    public var profile: ConnectionProfile
    public private(set) var connectionStatus: ConnectionStatus = .disconnected
    public private(set) var workspaceRootURI: String?
    public private(set) var currentDirectoryURI: String?
    public private(set) var directoryEntries: [FileMetadata] = []

    public private(set) var openFileURI: String?
    public private(set) var openFileMetadata: FileMetadata?
    public private(set) var baseRevision: BaseRevision?
    public var documentText: String = ""
    public private(set) var savedText: String = ""

    public private(set) var pendingLineJump: Int?
    public private(set) var pendingJumpToken: UInt64 = 0

    public private(set) var activeConflict: ConflictInfo?
    public private(set) var externalChangeNotice: ExternalChangeNotice?
    public private(set) var pendingUnsavedAction: PendingUnsavedAction?

    public var searchQuery: String = ""
    public var searchCaseSensitive: Bool = false
    public private(set) var searchResults: [SearchMatch] = []
    public private(set) var searchTotalMatches: UInt64 = 0
    public private(set) var searchTruncated: Bool = false
    public private(set) var isSearching: Bool = false

    public private(set) var errorBanner: String?
    public private(set) var statusMessage: String?
    public private(set) var isBusy: Bool = false

    private let clientFactory: ClientFactory
    private let userDefaults: UserDefaults?
    private let credentialStore: any CredentialStore
    private var client: (any SystemClientProtocol)?
    private var eventsTask: Task<Void, Never>?
    private var searchTask: Task<Void, Never>?
    private var directoryRefreshTask: Task<Void, Never>?
    private var clientGeneration: UInt64 = 0

    public init(
        profile: ConnectionProfile = ConnectionProfile(),
        userDefaults: UserDefaults? = nil,
        credentialStore: any CredentialStore = KeychainCredentialStore(),
        clientFactory: ClientFactory? = nil
    ) {
        self.profile = profile
        self.userDefaults = userDefaults
        self.credentialStore = credentialStore
        self.clientFactory = clientFactory ?? Self.liveClientFactory
    }

    public static let liveClientFactory: ClientFactory = { url, auth in
        try SystemClient(url: url, auth: auth, autoReconnect: true)
    }

    public var isDirty: Bool {
        openFileURI != nil && documentText != savedText
    }

    public var canSave: Bool {
        openFileURI != nil && isDirty && !(openFileMetadata?.readonly ?? false) && !isBusy
    }

    public var openFileName: String {
        guard let openFileURI else { return "WebNvim" }
        return SystemURI.fileName(for: openFileURI)
    }

    public var openFileRelativePath: String? {
        guard let openFileURI else { return nil }
        return SystemURI.relativePath(of: openFileURI, fromRoot: workspaceRootURI)
    }

    public var currentDirectoryRelativePath: String {
        guard let currentDirectoryURI else { return "." }
        return SystemURI.relativePath(of: currentDirectoryURI, fromRoot: workspaceRootURI)
    }

    public var canNavigateUp: Bool {
        guard let currentDirectoryURI else { return false }
        return SystemURI.parentDirectoryURI(of: currentDirectoryURI, rootURI: workspaceRootURI) != nil
    }

    public func saveProfile() {
        if let userDefaults {
            profile.save(to: userDefaults, credentialStore: credentialStore)
        }
    }

    public func dismissError() {
        errorBanner = nil
    }

    public func clearStatusMessage() {
        statusMessage = nil
    }

    public func clearPendingLineJump() {
        pendingLineJump = nil
    }

    public func dismissConflict() {
        activeConflict = nil
    }

    public func dismissExternalChangeNotice() {
        externalChangeNotice = nil
    }

    // MARK: - Connection

    public func connect() async {
        guard let serverURL = profile.parsedServerURL else {
            let message = "Invalid daemon URL: \(profile.serverURLString)"
            connectionStatus = .failed(message)
            errorBanner = message
            return
        }

        saveProfile()
        await teardownClient()

        isBusy = true
        defer { isBusy = false }
        errorBanner = nil
        statusMessage = nil
        connectionStatus = .connecting

        do {
            clientGeneration &+= 1
            let generation = clientGeneration
            let newClient = try clientFactory(serverURL, profile.authConfig)
            self.client = newClient

            let stream = await newClient.eventsStream()
            eventsTask = Task { [weak self] in
                for await event in stream {
                    guard !Task.isCancelled, let self, self.clientGeneration == generation else { break }
                    self.handleClientEvent(event)
                }
            }

            try await newClient.connect()

            let resolvedRootURI: String
            if let configured = profile.normalizedWorkspaceRootURI {
                resolvedRootURI = configured
            } else {
                let health = try await newClient.fetchHealth()
                resolvedRootURI = SystemURI.file(health.workspaceRoot)
            }

            workspaceRootURI = resolvedRootURI
            currentDirectoryURI = resolvedRootURI
            connectionStatus = .connected

            let listed = try await newClient.listDir(uri: resolvedRootURI, recursive: false)
            currentDirectoryURI = listed.uri
            directoryEntries = listed.entries

            _ = try? await newClient.watch(uri: resolvedRootURI, recursive: true)
        } catch {
            await teardownClient()
            connectionStatus = .failed(error.localizedDescription)
            errorBanner = error.localizedDescription
        }
    }

    public func disconnect() {
        Task {
            await teardownClient()
            connectionStatus = .disconnected
        }
    }

    private func teardownClient() async {
        clientGeneration &+= 1
        pendingUnsavedAction = nil
        eventsTask?.cancel()
        eventsTask = nil
        searchTask?.cancel()
        searchTask = nil
        directoryRefreshTask?.cancel()
        directoryRefreshTask = nil
        let existing = client
        client = nil
        await existing?.disconnect()
    }

    // MARK: - File Browser

    public func navigateTo(uri: String) async {
        guard let client else {
            errorBanner = "Not connected to daemon"
            return
        }
        isBusy = true
        defer { isBusy = false }
        errorBanner = nil

        do {
            let listed = try await client.listDir(uri: uri, recursive: false)
            currentDirectoryURI = listed.uri
            directoryEntries = listed.entries
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    public func navigateUp() async {
        guard let currentDirectoryURI,
              let parent = SystemURI.parentDirectoryURI(of: currentDirectoryURI, rootURI: workspaceRootURI)
        else { return }
        await navigateTo(uri: parent)
    }

    public func refreshDirectory() async {
        guard let target = currentDirectoryURI ?? workspaceRootURI else { return }
        await navigateTo(uri: target)
    }

    // MARK: - Editor Operations

    @discardableResult
    public func openFile(uri: String, line: Int? = nil) async -> Bool {
        await requestOpenFile(uri: uri, line: line)
    }

    @discardableResult
    public func requestOpenFile(uri: String, line: Int? = nil) async -> Bool {
        if isDirty {
            if uri == openFileURI {
                if let line {
                    pendingLineJump = max(1, line)
                    pendingJumpToken &+= 1
                }
                return true
            }
            pendingUnsavedAction = .openFile(uri: uri, line: line)
            return false
        }
        return await performOpenFile(uri: uri, line: line)
    }

    public func requestReloadCurrentFile() async {
        guard openFileURI != nil else { return }
        if isDirty {
            pendingUnsavedAction = .reloadCurrentFile
            return
        }
        _ = await performReloadCurrentFile()
    }

    public func cancelPendingUnsavedAction() {
        pendingUnsavedAction = nil
    }

    @discardableResult
    public func discardPendingUnsavedAction() async -> Bool {
        guard let action = pendingUnsavedAction else { return false }
        pendingUnsavedAction = nil
        return await executeUnsavedAction(action)
    }

    @discardableResult
    public func saveAndContinuePendingUnsavedAction() async -> Bool {
        guard let action = pendingUnsavedAction else { return false }
        guard canSave else {
            pendingUnsavedAction = nil
            return false
        }
        await save()
        guard errorBanner == nil, activeConflict == nil, !isDirty else {
            pendingUnsavedAction = nil
            return false
        }
        pendingUnsavedAction = nil
        return await executeUnsavedAction(action)
    }

    private func executeUnsavedAction(_ action: PendingUnsavedAction) async -> Bool {
        switch action {
        case .openFile(let uri, let line):
            return await performOpenFile(uri: uri, line: line)
        case .reloadCurrentFile:
            return await performReloadCurrentFile()
        }
    }

    @discardableResult
    private func performOpenFile(uri: String, line: Int? = nil) async -> Bool {
        guard let client else {
            errorBanner = "Not connected to daemon"
            return false
        }
        isBusy = true
        defer { isBusy = false }
        errorBanner = nil
        statusMessage = nil

        do {
            let result = try await client.read(uri: uri)
            openFileURI = result.uri
            openFileMetadata = result.metadata
            baseRevision = result.baseRevision
            savedText = result.content
            documentText = result.content
            activeConflict = nil
            externalChangeNotice = nil
            if let line {
                pendingLineJump = max(1, line)
                pendingJumpToken &+= 1
            } else {
                pendingLineJump = nil
            }
            return true
        } catch {
            errorBanner = error.localizedDescription
            return false
        }
    }

    public func updateDocumentText(_ newText: String) {
        guard documentText != newText else { return }
        documentText = newText
        if statusMessage == "Saved" {
            statusMessage = nil
        }
    }

    public func save() async {
        guard let uri = openFileURI, canSave else { return }
        await performWriteCas(uri: uri, expectedBase: baseRevision)
    }

    public func reloadCurrentFile() async {
        _ = await performReloadCurrentFile()
    }

    @discardableResult
    private func performReloadCurrentFile() async -> Bool {
        guard let uri = openFileURI else { return false }
        let reloaded = await performOpenFile(uri: uri)
        if reloaded {
            statusMessage = "Reloaded"
        }
        return reloaded
    }

    public func forceOverwriteSave() async {
        guard let uri = openFileURI, let conflict = activeConflict else { return }
        let expected = conflict.exists ? conflict.currentBase : nil
        await performWriteCas(uri: uri, expectedBase: expected)
    }

    private func performWriteCas(uri: String, expectedBase: BaseRevision?) async {
        guard let client else {
            errorBanner = "Not connected to daemon"
            return
        }
        isBusy = true
        defer { isBusy = false }
        errorBanner = nil

        do {
            let contentSnapshot = documentText
            let result = try await client.writeCas(
                uri: uri,
                expectedBase: expectedBase,
                content: contentSnapshot
            )
            switch result {
            case .ok(let savedUri, let newBase, let metadata):
                openFileURI = savedUri
                openFileMetadata = metadata
                baseRevision = newBase
                savedText = contentSnapshot
                activeConflict = nil
                externalChangeNotice = nil
                statusMessage = "Saved"
            case .conflict(let info):
                activeConflict = info
            }
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    // MARK: - Search

    public func runSearch() async {
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            searchResults = []
            searchTotalMatches = 0
            searchTruncated = false
            return
        }
        guard let client else {
            errorBanner = "Not connected to daemon"
            return
        }

        searchTask?.cancel()
        isSearching = true
        errorBanner = nil

        let root = workspaceRootURI
        let caseSensitive = searchCaseSensitive
        let task = Task { [weak self] in
            do {
                let response = try await client.search(
                    query: query,
                    root: root,
                    caseSensitive: caseSensitive,
                    maxResults: 250
                )
                guard !Task.isCancelled, let self else { return }
                self.searchResults = response.matches
                self.searchTotalMatches = response.totalMatches
                self.searchTruncated = response.truncated
                self.isSearching = false
            } catch is CancellationError {
                guard let self else { return }
                self.isSearching = false
            } catch {
                guard !Task.isCancelled, let self else { return }
                self.isSearching = false
                self.errorBanner = error.localizedDescription
            }
        }
        searchTask = task
        await task.value
    }

    public func cancelSearch() {
        searchTask?.cancel()
        searchTask = nil
        isSearching = false
    }

    // MARK: - Watch & Connection Events

    public func handleClientEvent(_ event: SystemClientEvent) {
        switch event {
        case .connected:
            let wasReconnecting: Bool
            if case .reconnecting = connectionStatus {
                wasReconnecting = true
            } else {
                wasReconnecting = false
            }
            connectionStatus = .connected
            if wasReconnecting, let root = workspaceRootURI, let client {
                Task { [weak self] in
                    _ = try? await client.watch(uri: root, recursive: true)
                    await self?.refreshDirectory()
                }
            }
        case .disconnected(let reason):
            if client != nil {
                connectionStatus = .reconnecting(reason: reason)
            } else {
                connectionStatus = .disconnected
            }
        case .protocolError(let err):
            errorBanner = err.message
        case .watchEvent(let watchEvent):
            handleWatchEvent(watchEvent)
        }
    }

    private func handleWatchEvent(_ watchEvent: WatchEvent) {
        if let openFileURI, watchEvent.uri == openFileURI {
            switch watchEvent {
            case .created(_, let metadata), .modified(_, let metadata):
                if let remoteRev = metadata?.baseRevision, remoteRev == baseRevision {
                    break
                }
                externalChangeNotice = .modified(
                    uri: watchEvent.uri,
                    remoteRevision: metadata?.baseRevision
                )
            case .removed(let uri):
                externalChangeNotice = .removed(uri: uri)
            }
        }

        if let currentDir = currentDirectoryURI {
            let parentURI = SystemURI.parentDirectoryURI(of: watchEvent.uri)
            if parentURI == currentDir || watchEvent.uri == currentDir {
                scheduleDirectoryRefresh()
            }
        }
    }

    private func scheduleDirectoryRefresh() {
        directoryRefreshTask?.cancel()
        directoryRefreshTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled, let self else { return }
            await self.refreshDirectory()
        }
    }
}
