import Foundation
import Testing
@testable import WebNvimAppCore
@testable import WebNvimKit

private actor MockSystemClient: SystemClientProtocol {
    var healthResponse = DaemonHealthResponse(status: "ok", workspaceRoot: "/repo", maxFileBytes: 1_048_576)
    var listedDirectories: [String: [FileMetadata]] = [:]
    var files: [String: (content: String, revision: BaseRevision)] = [:]
    var searchResultsToReturn: [SearchMatch] = []
    var nextWriteConflict: ConflictInfo?
    private(set) var watchedURIs: [String] = []
    private var eventContinuation: AsyncStream<SystemClientEvent>.Continuation?

    func setFiles(_ entries: [String: (content: String, revision: BaseRevision)]) {
        self.files = entries
    }

    func setDirectory(_ uri: String, entries: [FileMetadata]) {
        listedDirectories[uri] = entries
    }

    func setNextWriteConflict(_ conflict: ConflictInfo?) {
        nextWriteConflict = conflict
    }

    func setSearchResults(_ matches: [SearchMatch]) {
        searchResultsToReturn = matches
    }

    func emitEvent(_ event: SystemClientEvent) {
        eventContinuation?.yield(event)
    }

    func eventsStream() async -> AsyncStream<SystemClientEvent> {
        AsyncStream { continuation in
            self.eventContinuation = continuation
        }
    }

    func connect() async throws {
        eventContinuation?.yield(.connected)
    }

    func disconnect() async {
        eventContinuation?.finish()
    }

    func fetchHealth() async throws -> DaemonHealthResponse {
        healthResponse
    }

    func listDir(uri: String, recursive: Bool) async throws -> ListDirResult {
        ListDirResult(uri: uri, entries: listedDirectories[uri] ?? [])
    }

    func read(uri: String) async throws -> ReadResult {
        guard let item = files[uri] else {
            throw SystemClientError.protocolError(
                ProtocolError(code: .notFound, message: "not found", retryable: false)
            )
        }
        let meta = FileMetadata(
            uri: uri,
            byteLen: UInt64(item.content.utf8.count),
            baseRevision: item.revision,
            isDir: false
        )
        return ReadResult(uri: uri, content: item.content, baseRevision: item.revision, metadata: meta)
    }

    func writeCas(uri: String, expectedBase: BaseRevision?, content: String) async throws -> WriteCasResult {
        if let conflict = nextWriteConflict {
            nextWriteConflict = nil
            return .conflict(conflict)
        }
        let existing = files[uri]
        if let existing, existing.revision != expectedBase {
            return .conflict(
                ConflictInfo(
                    uri: uri,
                    expectedBase: expectedBase,
                    currentBase: existing.revision,
                    exists: true,
                    message: "revision mismatch"
                )
            )
        }
        let nextRev = BaseRevision(
            byteLen: UInt64(content.utf8.count),
            sha256: "sha-\(content.hashValue)"
        )
        files[uri] = (content, nextRev)
        let meta = FileMetadata(
            uri: uri,
            byteLen: nextRev.byteLen,
            baseRevision: nextRev,
            isDir: false
        )
        return .ok(uri: uri, baseRevision: nextRev, metadata: meta)
    }

    func watch(uri: String, recursive: Bool) async throws -> String {
        watchedURIs.append(uri)
        return uri
    }

    func unwatch(uri: String) async throws -> String {
        uri
    }

    func search(
        query: String,
        root: String?,
        caseSensitive: Bool,
        maxResults: UInt32?
    ) async throws -> SearchResponse {
        SearchResponse(
            matches: searchResultsToReturn,
            totalMatches: UInt64(searchResultsToReturn.count),
            truncated: false
        )
    }
}

@Suite("AppEditorViewModel State Machine")
@MainActor
struct AppEditorViewModelTests {
    @Test("Connects, discovers root via /health, lists directory, and watches workspace")
    func connectAndBrowse() async {
        let mock = MockSystemClient()
        await mock.setDirectory("file:///repo", entries: [
            FileMetadata(uri: "file:///repo/src", byteLen: 0, isDir: true),
            FileMetadata(uri: "file:///repo/README.md", byteLen: 20, isDir: false),
        ])
        await mock.setDirectory("file:///repo/src", entries: [
            FileMetadata(uri: "file:///repo/src/main.rs", byteLen: 15, isDir: false),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )

        await vm.connect()

        #expect(vm.connectionStatus == .connected)
        #expect(vm.workspaceRootURI == "file:///repo")
        #expect(vm.currentDirectoryURI == "file:///repo")
        #expect(vm.directoryEntries.count == 2)
        #expect(vm.canNavigateUp == false)
        #expect(await mock.watchedURIs == ["file:///repo"])

        await vm.navigateTo(uri: "file:///repo/src")
        #expect(vm.currentDirectoryURI == "file:///repo/src")
        #expect(vm.currentDirectoryRelativePath == "src")
        #expect(vm.canNavigateUp == true)

        await vm.navigateUp()
        #expect(vm.currentDirectoryURI == "file:///repo")
    }

    @Test("Opens file, tracks dirty state, saves with BaseRevision, and handles CAS conflict")
    func editSaveAndCasConflict() async {
        let mock = MockSystemClient()
        let rev1 = BaseRevision(byteLen: 5, sha256: "rev-1")
        let revRemote = BaseRevision(byteLen: 11, sha256: "rev-remote")
        await mock.setFiles([
            "file:///repo/README.md": ("hello", rev1),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()

        await vm.openFile(uri: "file:///repo/README.md")
        #expect(vm.documentText == "hello")
        #expect(vm.baseRevision == rev1)
        #expect(vm.isDirty == false)

        vm.updateDocumentText("hello world")
        #expect(vm.isDirty == true)

        await vm.save()
        #expect(vm.isDirty == false)
        #expect(vm.statusMessage == "Saved")
        #expect(vm.baseRevision != rev1)

        // Simulate remote modification before next save
        await mock.setFiles([
            "file:///repo/README.md": ("remote text", revRemote),
        ])
        vm.updateDocumentText("local conflicting edit")
        await vm.save()

        #expect(vm.activeConflict != nil)
        #expect(vm.activeConflict?.currentBase == revRemote)
        #expect(vm.isDirty == true)

        // Force overwrite should use conflict.currentBase and succeed
        await vm.forceOverwriteSave()
        #expect(vm.activeConflict == nil)
        #expect(vm.isDirty == false)
        #expect(vm.savedText == "local conflicting edit")
    }

    @Test("Reload remote discards local dirty edit and updates BaseRevision")
    func reloadAfterConflict() async {
        let mock = MockSystemClient()
        let rev1 = BaseRevision(byteLen: 5, sha256: "rev-1")
        let rev2 = BaseRevision(byteLen: 10, sha256: "rev-2")
        await mock.setFiles([
            "file:///repo/note.txt": ("first", rev1),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/note.txt")

        await mock.setFiles([
            "file:///repo/note.txt": ("from disk!", rev2),
        ])
        vm.updateDocumentText("local change")
        await vm.save()
        #expect(vm.activeConflict != nil)

        await vm.reloadCurrentFile()
        #expect(vm.activeConflict == nil)
        #expect(vm.documentText == "from disk!")
        #expect(vm.baseRevision == rev2)
        #expect(vm.isDirty == false)
    }

    @Test("Watch events ignore current saved revision and show banner on external changes")
    func watchEventHandling() async {
        let mock = MockSystemClient()
        let rev1 = BaseRevision(byteLen: 5, sha256: "rev-1")
        let revExternal = BaseRevision(byteLen: 9, sha256: "rev-ext")
        await mock.setFiles([
            "file:///repo/app.swift": ("hello", rev1),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/app.swift")

        // Same revision watch event (e.g., from our own save) must not trigger external-change banner
        vm.handleClientEvent(
            .watchEvent(
                .modified(
                    uri: "file:///repo/app.swift",
                    metadata: FileMetadata(uri: "file:///repo/app.swift", byteLen: 5, baseRevision: rev1, isDir: false)
                )
            )
        )
        #expect(vm.externalChangeNotice == nil)

        // Different revision triggers banner
        vm.handleClientEvent(
            .watchEvent(
                .modified(
                    uri: "file:///repo/app.swift",
                    metadata: FileMetadata(uri: "file:///repo/app.swift", byteLen: 9, baseRevision: revExternal, isDir: false)
                )
            )
        )
        #expect(vm.externalChangeNotice == .modified(uri: "file:///repo/app.swift", remoteRevision: revExternal))

        vm.dismissExternalChangeNotice()
        #expect(vm.externalChangeNotice == nil)

        // Removal triggers removed banner
        vm.handleClientEvent(.watchEvent(.removed(uri: "file:///repo/app.swift")))
        #expect(vm.externalChangeNotice == .removed(uri: "file:///repo/app.swift"))
    }

    @Test("Search populates results and opening match sets pendingLineJump")
    func searchAndOpenMatch() async {
        let mock = MockSystemClient()
        let rev1 = BaseRevision(byteLen: 20, sha256: "rev-1")
        await mock.setFiles([
            "file:///repo/lib.rs": ("line1\nfn target() {}\n", rev1),
        ])
        await mock.setSearchResults([
            SearchMatch(
                uri: "file:///repo/lib.rs",
                lineNumber: 2,
                column: 3,
                byteOffset: 6,
                lineText: "fn target() {}",
                submatches: [SearchSubmatch(start: 3, end: 9)]
            )
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()

        vm.searchQuery = "target"
        await vm.runSearch()

        #expect(vm.searchResults.count == 1)
        #expect(vm.searchTotalMatches == 1)

        if let match = vm.searchResults.first {
            await vm.openFile(uri: match.uri, line: Int(match.lineNumber))
        }
        #expect(vm.openFileURI == "file:///repo/lib.rs")
        #expect(vm.pendingLineJump == 2)
    }

    @Test("Reconnecting re-watches workspace root and refreshes directory")
    func reconnectRewatchesWorkspace() async {
        let mock = MockSystemClient()
        await mock.setDirectory("file:///repo", entries: [
            FileMetadata(uri: "file:///repo/a.txt", byteLen: 4, isDir: false),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        #expect(await mock.watchedURIs == ["file:///repo"])

        vm.handleClientEvent(.disconnected("network drop"))
        #expect(vm.connectionStatus == .reconnecting(reason: "network drop"))

        vm.handleClientEvent(.connected)
        #expect(vm.connectionStatus == .connected)

        try? await Task.sleep(for: .milliseconds(50))
        #expect(await mock.watchedURIs == ["file:///repo", "file:///repo"])
    }
}
