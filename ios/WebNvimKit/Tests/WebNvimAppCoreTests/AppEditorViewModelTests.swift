import Foundation
import Testing
@testable import WebNvimAppCore
@testable import WebNvimKit

private actor MockSystemClient: SystemClientProtocol {
    var healthResponse = DaemonHealthResponse(status: "ok", workspaceRoot: "/repo", maxFileBytes: 1_048_576)
    var listedDirectories: [String: [FileMetadata]] = [:]
    var files: [String: (content: String, revision: BaseRevision, mtimeMs: UInt64?)] = [:]
    var searchResultsToReturn: [SearchMatch] = []
    var nextWriteConflict: ConflictInfo?
    var nextWriteError: Error?
    private(set) var readCalls: [String] = []
    private(set) var statCalls: [String] = []
    private var statContinuation: CheckedContinuation<Void, Never>?
    private var holdNextStat = false
    private var readContinuation: CheckedContinuation<Void, Never>?
    private var holdNextRead = false
    private var searchContinuations: [CheckedContinuation<Void, Never>] = []
    private var holdNextSearchCount = 0
    private var eventContinuation: AsyncStream<SystemClientEvent>.Continuation?

    func setFiles(_ entries: [String: (content: String, revision: BaseRevision)]) {
        self.files = entries.mapValues { ($0.content, $0.revision, 1_700_000_000_000) }
    }

    func setFilesWithMtime(_ entries: [String: (content: String, revision: BaseRevision, mtimeMs: UInt64?)]) {
        self.files = entries
    }

    func fileContent(_ uri: String) -> String? {
        files[uri]?.content
    }

    func setDirectory(_ uri: String, entries: [FileMetadata]) {
        listedDirectories[uri] = entries
    }

    func setNextWriteConflict(_ conflict: ConflictInfo?) {
        nextWriteConflict = conflict
    }

    func setNextWriteError(_ error: Error?) {
        nextWriteError = error
    }

    func setSearchResults(_ matches: [SearchMatch]) {
        searchResultsToReturn = matches
    }

    func resetCallCounts() {
        readCalls.removeAll()
        statCalls.removeAll()
    }

    func setHoldNextStat(_ hold: Bool) {
        holdNextStat = hold
    }

    func resumeHeldStat() {
        statContinuation?.resume()
        statContinuation = nil
    }

    func setHoldNextRead(_ hold: Bool) {
        holdNextRead = hold
    }

    func resumeHeldRead() {
        readContinuation?.resume()
        readContinuation = nil
    }

    func setHoldNextSearch(count: Int) {
        holdNextSearchCount = count
    }

    func resumeNextHeldSearch() {
        guard !searchContinuations.isEmpty else { return }
        let cont = searchContinuations.removeFirst()
        cont.resume()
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

    func listDir(uri: String) async throws -> ListDirResult {
        ListDirResult(uri: uri, entries: listedDirectories[uri] ?? [])
    }

    func stat(uri: String) async throws -> FileMetadata {
        statCalls.append(uri)
        if holdNextStat {
            holdNextStat = false
            await withCheckedContinuation { cont in
                statContinuation = cont
            }
        }
        guard let item = files[uri] else {
            throw SystemClientError.protocolError(
                ProtocolError(code: .notFound, message: "not found", retryable: false)
            )
        }
        return FileMetadata(
            uri: uri,
            byteLen: UInt64(item.content.utf8.count),
            modifiedUnixMs: item.mtimeMs,
            baseRevision: nil,
            isDir: false
        )
    }

    func read(uri: String) async throws -> ReadResult {
        readCalls.append(uri)
        if holdNextRead {
            holdNextRead = false
            await withCheckedContinuation { cont in
                readContinuation = cont
            }
        }
        guard let item = files[uri] else {
            throw SystemClientError.protocolError(
                ProtocolError(code: .notFound, message: "not found", retryable: false)
            )
        }
        let meta = FileMetadata(
            uri: uri,
            byteLen: UInt64(item.content.utf8.count),
            modifiedUnixMs: item.mtimeMs,
            baseRevision: item.revision,
            isDir: false
        )
        return ReadResult(uri: uri, content: item.content, baseRevision: item.revision, metadata: meta)
    }

    func writeCas(
        uri: String,
        expectedBase: BaseRevision?,
        content: String
    ) async throws -> WriteCasResult {
        if let error = nextWriteError {
            nextWriteError = nil
            throw error
        }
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
        let nextMtime = (existing?.mtimeMs ?? 1_700_000_000_000) + 1000
        files[uri] = (content, nextRev, nextMtime)
        let meta = FileMetadata(
            uri: uri,
            byteLen: nextRev.byteLen,
            modifiedUnixMs: nextMtime,
            baseRevision: nextRev,
            isDir: false
        )
        return .ok(uri: uri, baseRevision: nextRev, metadata: meta)
    }

    func search(
        query: String,
        root: String?,
        caseSensitive: Bool,
        maxResults: UInt32?
    ) async throws -> SearchResponse {
        if holdNextSearchCount > 0 {
            holdNextSearchCount -= 1
            try await withTaskCancellationHandler {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    searchContinuations.append(cont)
                }
                try Task.checkCancellation()
            } onCancel: {
                Task { await self.resumeNextHeldSearch() }
            }
        }
        return SearchResponse(
            matches: searchResultsToReturn,
            totalMatches: UInt64(searchResultsToReturn.count),
            truncated: false
        )
    }
}

@Suite("AppEditorViewModel State Machine")
@MainActor
struct AppEditorViewModelTests {
    @Test("Connects, discovers root via /api/health, and lists directory")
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

    @Test("Foreground check skips unchanged files and detects external modifications and removals")
    func foregroundExternalChangeDetection() async {
        let mock = MockSystemClient()
        let rev1 = BaseRevision(byteLen: 5, sha256: "rev-1")
        let revExternal = BaseRevision(byteLen: 9, sha256: "rev-ext")
        await mock.setFilesWithMtime([
            "file:///repo/app.swift": ("hello", rev1, 1_700_000_001_000),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/app.swift")
        await mock.resetCallCounts()

        // 1. Unchanged mtime_ms and size -> stat only, no read, no banner
        await vm.checkOpenFileForExternalChanges()
        #expect(vm.externalChangeNotice == nil)
        #expect(await mock.statCalls == ["file:///repo/app.swift"])
        #expect(await mock.readCalls.isEmpty)

        // 2. Touched mtime_ms with identical SHA-256 -> reads to confirm, no banner
        await mock.setFilesWithMtime([
            "file:///repo/app.swift": ("hello", rev1, 1_700_000_002_000),
        ])
        await vm.checkOpenFileForExternalChanges()
        #expect(vm.externalChangeNotice == nil)
        #expect(await mock.readCalls == ["file:///repo/app.swift"])

        // 3. Different revision triggers banner
        await mock.setFilesWithMtime([
            "file:///repo/app.swift": ("hello ext", revExternal, 1_700_000_003_000),
        ])
        await vm.checkOpenFileForExternalChanges()
        #expect(vm.externalChangeNotice == .modified(uri: "file:///repo/app.swift", remoteRevision: revExternal))

        // 4. Dismissing and re-checking when remote is still revExternal does not re-notify
        vm.dismissExternalChangeNotice()
        #expect(vm.externalChangeNotice == nil)
        await vm.checkOpenFileForExternalChanges()
        #expect(vm.externalChangeNotice == nil)

        // 5. Removal triggers removed banner
        await mock.setFilesWithMtime([:])
        await vm.checkOpenFileForExternalChanges()
        #expect(vm.externalChangeNotice == .removed(uri: "file:///repo/app.swift"))

        // 6. Dismissing removal and re-checking while still absent does not duplicate
        vm.dismissExternalChangeNotice()
        await vm.checkOpenFileForExternalChanges()
        #expect(vm.externalChangeNotice == nil)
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

    @Test("Reconnecting refreshes directory and checks open file for external changes")
    func reconnectRefreshesDirectoryAndChecksOpenFile() async {
        let mock = MockSystemClient()
        let rev1 = BaseRevision(byteLen: 5, sha256: "rev-1")
        let rev2 = BaseRevision(byteLen: 7, sha256: "rev-2")
        await mock.setDirectory("file:///repo", entries: [
            FileMetadata(uri: "file:///repo/a.txt", byteLen: 5, isDir: false),
        ])
        await mock.setFilesWithMtime([
            "file:///repo/a.txt": ("hello", rev1, 1_700_000_001_000),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/a.txt")

        await mock.setDirectory("file:///repo", entries: [
            FileMetadata(uri: "file:///repo/a.txt", byteLen: 7, isDir: false),
            FileMetadata(uri: "file:///repo/b.txt", byteLen: 3, isDir: false),
        ])
        await mock.setFilesWithMtime([
            "file:///repo/a.txt": ("changed", rev2, 1_700_000_002_000),
        ])

        vm.handleClientEvent(.disconnected("network drop"))
        #expect(vm.connectionStatus == .reconnecting(reason: "network drop"))

        vm.handleClientEvent(.connected)
        #expect(vm.connectionStatus == .connected)

        try? await Task.sleep(for: .milliseconds(50))
        #expect(vm.directoryEntries.count == 2)
        #expect(vm.externalChangeNotice == .modified(uri: "file:///repo/a.txt", remoteRevision: rev2))
    }

    @Test("Opening another file while dirty prompts and cancel keeps edits intact")
    func guardOpenFileCancelKeepsEdits() async {
        let mock = MockSystemClient()
        let revA = BaseRevision(byteLen: 8, sha256: "rev-a")
        let revB = BaseRevision(byteLen: 6, sha256: "rev-b")
        await mock.setFiles([
            "file:///repo/a.txt": ("original", revA),
            "file:///repo/b.txt": ("file b", revB),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/a.txt")
        vm.updateDocumentText("edited")

        let openedImmediately = await vm.requestOpenFile(uri: "file:///repo/b.txt")
        #expect(openedImmediately == false)
        #expect(vm.pendingUnsavedAction == .openFile(uri: "file:///repo/b.txt", line: nil))
        #expect(vm.openFileURI == "file:///repo/a.txt")
        #expect(vm.documentText == "edited")
        #expect(vm.savedText == "original")
        #expect(vm.baseRevision == revA)
        #expect(vm.isDirty == true)

        vm.cancelPendingUnsavedAction()
        #expect(vm.pendingUnsavedAction == nil)
        #expect(vm.openFileURI == "file:///repo/a.txt")
        #expect(vm.documentText == "edited")
        #expect(vm.savedText == "original")
        #expect(vm.baseRevision == revA)
        #expect(vm.isDirty == true)
    }

    @Test("Discarding unsaved changes proceeds with pending open file")
    func guardOpenFileDiscardProceeds() async {
        let mock = MockSystemClient()
        let revA = BaseRevision(byteLen: 8, sha256: "rev-a")
        let revB = BaseRevision(byteLen: 6, sha256: "rev-b")
        await mock.setFiles([
            "file:///repo/a.txt": ("original", revA),
            "file:///repo/b.txt": ("file b", revB),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/a.txt")
        vm.updateDocumentText("edited")

        _ = await vm.requestOpenFile(uri: "file:///repo/b.txt")
        let proceeded = await vm.discardPendingUnsavedAction()

        #expect(proceeded == true)
        #expect(vm.pendingUnsavedAction == nil)
        #expect(vm.openFileURI == "file:///repo/b.txt")
        #expect(vm.documentText == "file b")
        #expect(vm.savedText == "file b")
        #expect(vm.baseRevision == revB)
        #expect(vm.isDirty == false)
        #expect(await mock.fileContent("file:///repo/a.txt") == "original")
    }

    @Test("Saving before opening search result saves first and navigates to target line")
    func guardSearchResultSaveSucceeds() async {
        let mock = MockSystemClient()
        let revA = BaseRevision(byteLen: 8, sha256: "rev-a")
        let revB = BaseRevision(byteLen: 15, sha256: "rev-b")
        await mock.setFiles([
            "file:///repo/a.txt": ("original", revA),
            "file:///repo/b.txt": ("one\ntarget line\n", revB),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/a.txt")
        vm.updateDocumentText("edited a")

        let openedImmediately = await vm.requestOpenFile(uri: "file:///repo/b.txt", line: 2)
        #expect(openedImmediately == false)
        #expect(vm.pendingUnsavedAction == .openFile(uri: "file:///repo/b.txt", line: 2))

        let proceeded = await vm.saveAndContinuePendingUnsavedAction()
        #expect(proceeded == true)
        #expect(vm.pendingUnsavedAction == nil)
        #expect(vm.openFileURI == "file:///repo/b.txt")
        #expect(vm.pendingLineJump == 2)
        #expect(vm.isDirty == false)
        #expect(await mock.fileContent("file:///repo/a.txt") == "edited a")
    }

    @Test("Save failure aborts pending open and keeps current file edits intact")
    func guardOpenFileSaveFailsAbortsNavigation() async {
        let mock = MockSystemClient()
        let revA = BaseRevision(byteLen: 8, sha256: "rev-a")
        let revB = BaseRevision(byteLen: 6, sha256: "rev-b")
        await mock.setFiles([
            "file:///repo/a.txt": ("original", revA),
            "file:///repo/b.txt": ("file b", revB),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/a.txt")
        vm.updateDocumentText("unsaved edits")

        _ = await vm.requestOpenFile(uri: "file:///repo/b.txt")
        await mock.setNextWriteError(
            SystemClientError.protocolError(
                ProtocolError(code: .ioError, message: "disk full", retryable: false)
            )
        )

        let proceeded = await vm.saveAndContinuePendingUnsavedAction()
        #expect(proceeded == false)
        #expect(vm.pendingUnsavedAction == nil)
        #expect(vm.openFileURI == "file:///repo/a.txt")
        #expect(vm.documentText == "unsaved edits")
        #expect(vm.savedText == "original")
        #expect(vm.baseRevision == revA)
        #expect(vm.isDirty == true)
        #expect(vm.errorBanner != nil)
    }

    @Test("CAS conflict during save aborts pending open and keeps current file edits intact")
    func guardOpenFileSaveConflictAbortsNavigation() async {
        let mock = MockSystemClient()
        let revA = BaseRevision(byteLen: 8, sha256: "rev-a")
        let revRemoteA = BaseRevision(byteLen: 12, sha256: "rev-a-remote")
        let revB = BaseRevision(byteLen: 6, sha256: "rev-b")
        await mock.setFiles([
            "file:///repo/a.txt": ("original", revA),
            "file:///repo/b.txt": ("file b", revB),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/a.txt")
        vm.updateDocumentText("unsaved edits")

        _ = await vm.requestOpenFile(uri: "file:///repo/b.txt")
        await mock.setFiles([
            "file:///repo/a.txt": ("remote edits", revRemoteA),
            "file:///repo/b.txt": ("file b", revB),
        ])

        let proceeded = await vm.saveAndContinuePendingUnsavedAction()
        #expect(proceeded == false)
        #expect(vm.pendingUnsavedAction == nil)
        #expect(vm.openFileURI == "file:///repo/a.txt")
        #expect(vm.documentText == "unsaved edits")
        #expect(vm.savedText == "original")
        #expect(vm.baseRevision == revA)
        #expect(vm.isDirty == true)
        #expect(vm.activeConflict?.currentBase == revRemoteA)
    }

    @Test("Requesting reload while dirty prompts and supports cancel, discard, and save conflict")
    func guardReloadCurrentFile() async {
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
        vm.updateDocumentText("local draft")

        await mock.setFiles([
            "file:///repo/note.txt": ("from disk!", rev2),
        ])

        // Request reload while dirty -> prompts
        await vm.requestReloadCurrentFile()
        #expect(vm.pendingUnsavedAction == .reloadCurrentFile)
        #expect(vm.documentText == "local draft")
        #expect(vm.isDirty == true)

        // Cancel preserves local draft
        vm.cancelPendingUnsavedAction()
        #expect(vm.pendingUnsavedAction == nil)
        #expect(vm.documentText == "local draft")
        #expect(vm.isDirty == true)

        // Request reload -> Save hits CAS conflict and aborts reload
        await vm.requestReloadCurrentFile()
        let saveProceeded = await vm.saveAndContinuePendingUnsavedAction()
        #expect(saveProceeded == false)
        #expect(vm.pendingUnsavedAction == nil)
        #expect(vm.activeConflict?.currentBase == rev2)
        #expect(vm.documentText == "local draft")
        #expect(vm.isDirty == true)

        // Dismiss conflict, request reload -> Discard loads remote content
        vm.dismissConflict()
        await vm.requestReloadCurrentFile()
        let discardProceeded = await vm.discardPendingUnsavedAction()
        #expect(discardProceeded == true)
        #expect(vm.pendingUnsavedAction == nil)
        #expect(vm.documentText == "from disk!")
        #expect(vm.baseRevision == rev2)
        #expect(vm.isDirty == false)
    }

    @Test("Opening search match in same dirty file jumps to line without losing edits")
    func sameFileSearchMatchPreservesEdits() async {
        let mock = MockSystemClient()
        let rev1 = BaseRevision(byteLen: 18, sha256: "rev-1")
        await mock.setFiles([
            "file:///repo/lib.rs": ("line1\nline2\nline3\n", rev1),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/lib.rs")
        vm.updateDocumentText("line1\nedited line2\nline3\n")

        let opened = await vm.requestOpenFile(uri: "file:///repo/lib.rs", line: 2)
        #expect(opened == true)
        #expect(vm.pendingUnsavedAction == nil)
        #expect(vm.openFileURI == "file:///repo/lib.rs")
        #expect(vm.documentText == "line1\nedited line2\nline3\n")
        #expect(vm.savedText == "line1\nline2\nline3\n")
        #expect(vm.isDirty == true)
        #expect(vm.pendingLineJump == 2)
    }

    @Test("Foreground external-change check ignores stale results after switching files, saving, or disconnecting")
    func foregroundCheckIgnoresStaleResponses() async {
        let mock = MockSystemClient()
        let revA1 = BaseRevision(byteLen: 5, sha256: "rev-a1")
        let revAExt = BaseRevision(byteLen: 8, sha256: "rev-a-ext")
        let revB1 = BaseRevision(byteLen: 5, sha256: "rev-b1")
        await mock.setFilesWithMtime([
            "file:///repo/a.txt": ("alpha", revA1, 1_700_000_001_000),
            "file:///repo/b.txt": ("bravo", revB1, 1_700_000_001_000),
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()
        await vm.openFile(uri: "file:///repo/a.txt")

        // 1. Race with switching to file b.txt while stat is in flight
        await mock.setFilesWithMtime([
            "file:///repo/a.txt": ("alphaext", revAExt, 1_700_000_002_000),
            "file:///repo/b.txt": ("bravo", revB1, 1_700_000_001_000),
        ])
        await mock.setHoldNextStat(true)
        let checkSwitchTask = Task { await vm.checkOpenFileForExternalChanges() }
        try? await Task.sleep(for: .milliseconds(20))

        _ = await vm.openFile(uri: "file:///repo/b.txt")
        await mock.resumeHeldStat()
        await checkSwitchTask.value

        #expect(vm.openFileURI == "file:///repo/b.txt")
        #expect(vm.externalChangeNotice == nil)

        // 2. Race with saving while read is in flight
        await vm.openFile(uri: "file:///repo/a.txt")
        await mock.setHoldNextRead(true)
        await mock.setFilesWithMtime([
            "file:///repo/a.txt": ("alphaext", revAExt, 1_700_000_003_000),
        ])
        let checkSaveTask = Task { await vm.checkOpenFileForExternalChanges() }
        try? await Task.sleep(for: .milliseconds(20))

        // Local save succeeds (suppose disk matched revAExt before save)
        vm.updateDocumentText("local saved")
        await mock.setFilesWithMtime([
            "file:///repo/a.txt": ("alphaext", revAExt, 1_700_000_003_000),
        ])
        // Directly test with matching remote base so save succeeds
        await vm.openFile(uri: "file:///repo/b.txt")
        await mock.setHoldNextRead(true)
        await mock.setFilesWithMtime([
            "file:///repo/b.txt": ("bravo", revB1, 1_700_000_004_000), // touched mtime triggers read
        ])
        let checkSaveTask2 = Task { await vm.checkOpenFileForExternalChanges() }
        try? await Task.sleep(for: .milliseconds(20))
        vm.updateDocumentText("saved b")
        await vm.save()
        let savedRevAfterSave = vm.baseRevision
        let savedMetaAfterSave = vm.openFileMetadata

        await mock.resumeHeldRead()
        await checkSaveTask.value
        await checkSaveTask2.value

        #expect(vm.baseRevision == savedRevAfterSave)
        #expect(vm.openFileMetadata == savedMetaAfterSave)
        #expect(vm.externalChangeNotice == nil)

        // 3. Race with disconnect while stat is in flight (simulate deletion after disconnect)
        await mock.setHoldNextStat(true)
        let checkDisconnectTask = Task { await vm.checkOpenFileForExternalChanges() }
        try? await Task.sleep(for: .milliseconds(20))

        await mock.setFilesWithMtime([:])
        vm.handleClientEvent(.disconnected("offline"))
        await mock.resumeHeldStat()
        await checkDisconnectTask.value

        #expect(vm.externalChangeNotice == nil)
    }

    @Test("Superseded runSearch does not clear isSearching for the active newer search")
    func supersededRunSearchPreservesIsSearching() async {
        let mock = MockSystemClient()
        await mock.setHoldNextSearch(count: 2)
        await mock.setSearchResults([
            SearchMatch(
                uri: "file:///repo/a.swift",
                lineNumber: 1,
                column: 0,
                byteOffset: 0,
                lineText: "match",
                submatches: [SearchSubmatch(start: 0, end: 5)]
            )
        ])

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(serverURLString: "ws://127.0.0.1:3000/ws"),
            clientFactory: { _, _ in mock }
        )
        await vm.connect()

        vm.searchQuery = "first"
        let firstTask = Task { await vm.runSearch() }
        try? await Task.sleep(for: .milliseconds(20))
        #expect(vm.isSearching == true)

        vm.searchQuery = "second"
        let secondTask = Task { await vm.runSearch() }
        try? await Task.sleep(for: .milliseconds(30))

        // First search was cancelled by second search, but second search is still running -> isSearching MUST remain true!
        #expect(vm.isSearching == true)

        await mock.resumeNextHeldSearch()
        await firstTask.value
        await secondTask.value

        #expect(vm.isSearching == false)
        #expect(vm.searchResults.count == 1)
    }
}

@Suite("ConnectionProfile Credential Storage and Migration")
@MainActor
struct ConnectionProfileTests {
    private func makeIsolatedDefaults() -> (UserDefaults, String) {
        let suiteName = "com.jarredbarber.webnvim.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return (defaults, suiteName)
    }

    @Test("Saves non-secret fields in UserDefaults and tokens in CredentialStore")
    func separatesSecretsFromUserDefaults() throws {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = InMemoryCredentialStore()

        let profile = ConnectionProfile(
            serverURLString: "wss://nvim.example.com/ws",
            workspaceRootURI: "file:///Users/dev/repo",
            bearerToken: "secret-bearer",
            cfAuthorizationCookie: "secret-cf-cookie",
            serviceTokenClientId: "secret-client-id",
            serviceTokenClientSecret: "secret-client-secret"
        )
        profile.save(to: defaults, credentialStore: store)

        let rawData = try #require(defaults.data(forKey: ConnectionProfile.userDefaultsKey))
        let jsonObject = try #require(
            JSONSerialization.jsonObject(with: rawData) as? [String: Any]
        )
        #expect(jsonObject["serverURLString"] as? String == "wss://nvim.example.com/ws")
        #expect(jsonObject["workspaceRootURI"] as? String == "file:///Users/dev/repo")
        #expect(jsonObject["bearerToken"] == nil)
        #expect(jsonObject["cfAuthorizationCookie"] == nil)
        #expect(jsonObject["serviceTokenClientId"] == nil)
        #expect(jsonObject["serviceTokenClientSecret"] == nil)

        let loaded = ConnectionProfile.load(from: defaults, credentialStore: store)
        #expect(loaded == profile)
    }

    @Test("Saving empty or whitespace credentials removes them from CredentialStore")
    func clearingSecretsDeletesFromCredentialStore() {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = InMemoryCredentialStore()

        let initial = ConnectionProfile(
            serverURLString: "wss://nvim.example.com/ws",
            bearerToken: "bearer-1",
            cfAuthorizationCookie: "cookie-1",
            serviceTokenClientId: "id-1",
            serviceTokenClientSecret: "secret-1"
        )
        initial.save(to: defaults, credentialStore: store)
        #expect(store.count == 4)

        let cleared = ConnectionProfile(
            serverURLString: "wss://nvim.example.com/ws",
            bearerToken: "",
            cfAuthorizationCookie: "   ",
            serviceTokenClientId: "id-1",
            serviceTokenClientSecret: ""
        )
        cleared.save(to: defaults, credentialStore: store)
        #expect(store.count == 1)

        let loaded = ConnectionProfile.load(from: defaults, credentialStore: store)
        #expect(loaded.bearerToken == "")
        #expect(loaded.cfAuthorizationCookie == "")
        #expect(loaded.serviceTokenClientId == "id-1")
        #expect(loaded.serviceTokenClientSecret == "")
    }

    @Test("Migrates legacy UserDefaults secrets into CredentialStore and strips UserDefaults")
    func migratesLegacyV2Payload() throws {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = InMemoryCredentialStore()

        let legacyJSON: [String: Any] = [
            "serverURLString": "wss://legacy.example.com/ws",
            "workspaceRootURI": "file:///legacy/repo",
            "bearerToken": "legacy-bearer",
            "cfAuthorizationCookie": "legacy-cookie",
            "serviceTokenClientId": "legacy-id",
            "serviceTokenClientSecret": "legacy-secret",
        ]
        let legacyData = try JSONSerialization.data(withJSONObject: legacyJSON)
        defaults.set(legacyData, forKey: ConnectionProfile.userDefaultsKey)

        let loaded = ConnectionProfile.load(from: defaults, credentialStore: store)
        #expect(loaded.serverURLString == "wss://legacy.example.com/ws")
        #expect(loaded.workspaceRootURI == "file:///legacy/repo")
        #expect(loaded.bearerToken == "legacy-bearer")
        #expect(loaded.cfAuthorizationCookie == "legacy-cookie")
        #expect(loaded.serviceTokenClientId == "legacy-id")
        #expect(loaded.serviceTokenClientSecret == "legacy-secret")

        let rewrittenData = try #require(defaults.data(forKey: ConnectionProfile.userDefaultsKey))
        let rewrittenJSON = try #require(
            JSONSerialization.jsonObject(with: rewrittenData) as? [String: Any]
        )
        #expect(rewrittenJSON["serverURLString"] as? String == "wss://legacy.example.com/ws")
        #expect(rewrittenJSON["workspaceRootURI"] as? String == "file:///legacy/repo")
        #expect(rewrittenJSON["bearerToken"] == nil)
        #expect(rewrittenJSON["cfAuthorizationCookie"] == nil)
        #expect(rewrittenJSON["serviceTokenClientId"] == nil)
        #expect(rewrittenJSON["serviceTokenClientSecret"] == nil)
    }

    @Test("Legacy migration preserves existing CredentialStore values")
    func migrationDoesNotOverwriteExistingSecrets() throws {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = InMemoryCredentialStore()

        ConnectionProfile(
            serverURLString: "wss://existing.example.com/ws",
            bearerToken: "newer-bearer",
            serviceTokenClientSecret: "newer-secret"
        ).save(to: defaults, credentialStore: store)

        let legacyJSON: [String: Any] = [
            "serverURLString": "wss://legacy.example.com/ws",
            "workspaceRootURI": "",
            "bearerToken": "older-bearer",
            "cfAuthorizationCookie": "migrated-cookie",
            "serviceTokenClientId": "migrated-id",
            "serviceTokenClientSecret": "older-secret",
        ]
        defaults.set(
            try JSONSerialization.data(withJSONObject: legacyJSON),
            forKey: ConnectionProfile.userDefaultsKey
        )

        let loaded = ConnectionProfile.load(from: defaults, credentialStore: store)
        #expect(loaded.bearerToken == "newer-bearer")
        #expect(loaded.cfAuthorizationCookie == "migrated-cookie")
        #expect(loaded.serviceTokenClientId == "migrated-id")
        #expect(loaded.serviceTokenClientSecret == "newer-secret")

        let rewrittenData = try #require(defaults.data(forKey: ConnectionProfile.userDefaultsKey))
        let rewrittenJSON = try #require(
            JSONSerialization.jsonObject(with: rewrittenData) as? [String: Any]
        )
        #expect(rewrittenJSON["bearerToken"] == nil)
        #expect(rewrittenJSON["cfAuthorizationCookie"] == nil)
    }

    @Test("Migrates legacy v1 UserDefaults entry and removes v1 key")
    func migratesLegacyV1Payload() throws {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = InMemoryCredentialStore()

        let v1JSON: [String: Any] = [
            "serverURLString": "https://v1.example.com",
            "cfAuthorizationCookie": "v1-cookie",
            "serviceTokenClientId": "v1-id",
            "serviceTokenClientSecret": "v1-secret",
        ]
        defaults.set(
            try JSONSerialization.data(withJSONObject: v1JSON),
            forKey: ConnectionProfile.legacyV1UserDefaultsKey
        )

        let loaded = ConnectionProfile.load(from: defaults, credentialStore: store)
        #expect(loaded.serverURLString == "https://v1.example.com")
        #expect(loaded.cfAuthorizationCookie == "v1-cookie")
        #expect(loaded.serviceTokenClientId == "v1-id")
        #expect(loaded.serviceTokenClientSecret == "v1-secret")
        #expect(defaults.data(forKey: ConnectionProfile.legacyV1UserDefaultsKey) == nil)

        let v2Data = try #require(defaults.data(forKey: ConnectionProfile.userDefaultsKey))
        let v2JSON = try #require(JSONSerialization.jsonObject(with: v2Data) as? [String: Any])
        #expect(v2JSON["serverURLString"] as? String == "https://v1.example.com")
        #expect(v2JSON["cfAuthorizationCookie"] == nil)
    }

    @Test("AppEditorViewModel saveProfile persists secrets in CredentialStore only")
    func viewModelSaveProfileSeparatesCredentials() throws {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = InMemoryCredentialStore()

        let vm = AppEditorViewModel(
            profile: ConnectionProfile(
                serverURLString: "wss://vm.example.com/ws",
                bearerToken: "vm-token"
            ),
            userDefaults: defaults,
            credentialStore: store
        )
        vm.saveProfile()

        let rawData = try #require(defaults.data(forKey: ConnectionProfile.userDefaultsKey))
        let jsonObject = try #require(
            JSONSerialization.jsonObject(with: rawData) as? [String: Any]
        )
        #expect(jsonObject["bearerToken"] == nil)
        #expect(ConnectionProfile.load(from: defaults, credentialStore: store).bearerToken == "vm-token")
    }
}
