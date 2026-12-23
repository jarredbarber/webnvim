import Foundation
import Testing
@testable import WebNvimKit

@Suite("SystemProtocol JSON Wire Compatibility")
struct SystemProtocolTests {
    private let encoder: JSONEncoder = {
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys]
        return enc
    }()
    private let decoder = JSONDecoder()

    @Test("Protocol constants include /api/fs/* routes matching webnvim-protocol")
    func protocolConstantsIncludeFsRoutes() {
        #expect(SystemProtocolConstants.fsRoutePrefix == "/api/fs")
        #expect(SystemProtocolConstants.fsStatRoute == "/api/fs/stat")
        #expect(SystemProtocolConstants.fsReaddirRoute == "/api/fs/readdir")
        #expect(SystemProtocolConstants.fsReadRoute == "/api/fs/read")
        #expect(SystemProtocolConstants.fsWriteRoute == "/api/fs/write")
    }

    @Test("Decodes /api/fs/* JSON payloads matching Rust HostFs structs")
    func decodesHostFsPayloads() throws {
        let statJSON = """
        {
          "mode": 33188,
          "size": 1024,
          "ino": 42,
          "rdev": 0,
          "nlink": 1,
          "uid": 501,
          "gid": 20,
          "atime_ms": 1700000001000,
          "mtime_ms": 1700000002000,
          "ctime_ms": 1700000003000,
          "blksize": 4096,
          "blocks": 8
        }
        """
        let stat = try decoder.decode(HostFsStat.self, from: Data(statJSON.utf8))
        #expect(stat.mode == 0o100_644)
        #expect(stat.size == 1024)
        #expect(stat.mtimeMs == 1_700_000_002_000)
        #expect(stat.isDirectory == false)
        #expect(stat.isSymlink == false)
        #expect(stat.isReadonly == false)

        let dirStat = HostFsStat(
            mode: 0o040_755,
            size: 4096,
            ino: 2,
            rdev: 0,
            nlink: 2,
            uid: 0,
            gid: 0,
            atimeMs: 0,
            mtimeMs: 0,
            ctimeMs: 0,
            blksize: 4096,
            blocks: 0
        )
        #expect(dirStat.isDirectory == true)
        #expect(dirStat.isReadonly == false)

        let readonlyStat = HostFsStat(
            mode: 0o100_444,
            size: 10,
            ino: 3,
            rdev: 0,
            nlink: 1,
            uid: 0,
            gid: 0,
            atimeMs: 0,
            mtimeMs: 0,
            ctimeMs: 0,
            blksize: 4096,
            blocks: 1
        )
        #expect(readonlyStat.isReadonly == true)

        let readdirJSON = """
        {
          "entries": [
            { "name": "src", "mode": 16877, "rdev": 0, "ino": 10, "size": 4096 },
            { "name": "readonly.txt", "mode": 33060, "rdev": 0, "ino": 11, "size": 12 },
            { "name": "link", "mode": 41471, "rdev": 0, "ino": 12, "size": 4 }
          ]
        }
        """
        let readdir = try decoder.decode(HostFsReaddirResponse.self, from: Data(readdirJSON.utf8))
        #expect(readdir.entries.count == 3)
        #expect(readdir.entries[0].isDirectory == true)
        #expect(readdir.entries[1].isDirectory == false)
        #expect(readdir.entries[1].isReadonly == true)
        #expect(readdir.entries[2].isSymlink == true)

        let writeJSON = """
        { "written": 14, "size": 14, "mtime_ms": 1700000005000 }
        """
        let writeRes = try decoder.decode(HostFsWriteResult.self, from: Data(writeJSON.utf8))
        #expect(writeRes.written == 14)
        #expect(writeRes.size == 14)
        #expect(writeRes.mtimeMs == 1_700_000_005_000)

        let errJSON = """
        { "errno": "ENOENT", "error": "no such file or directory" }
        """
        let errRes = try decoder.decode(HostFsErrorResponse.self, from: Data(errJSON.utf8))
        #expect(errRes.errno == "ENOENT")
        #expect(errRes.error == "no such file or directory")
    }

    @Test("HostFsDirEntry decodes with and without target_stat and ignores stat and link_target")
    func decodesDirEntryTargetStat() throws {
        let statJSON = #"{"mode":33188,"size":1234,"ino":9,"rdev":0,"nlink":1,"uid":501,"gid":20,"atime_ms":1,"mtime_ms":2,"ctime_ms":3,"blksize":4096,"blocks":1}"#
        let entry = #""name":"l","mode":41471,"rdev":0,"ino":3,"size":7"#
        let json = """
        {"entries":[
            {\(entry)},
            {\(entry),"target_stat":\(statJSON)},
            {\(entry),"stat":\(statJSON),"link_target":"a.txt","target_stat":\(statJSON)}
        ]}
        """

        let decoder = JSONDecoder()
        let entries = try decoder.decode(HostFsReaddirResponse.self, from: Data(json.utf8)).entries
        let expected = try decoder.decode(HostFsStat.self, from: Data(statJSON.utf8))

        #expect(entries.map(\.targetStat) == [nil, expected, expected])
    }

    @Test("SystemRequestEnvelope encodes spawn_* requests matching Rust serde format")
    func requestEncodingMatchesRustSpawnSerde() throws {
        let start = SpawnStart(
            streamId: 7,
            command: "rg",
            args: ["--json", "needle", "."],
            cwd: "file:///repo",
            env: ["FOO": "bar"],
            clearEnv: false,
            timeoutMs: 20_000,
            closeStdin: true,
            stdinB64: nil
        )
        let req = SystemRequestEnvelope(id: .number(7), request: .spawnStart(start))
        let data = try encoder.encode(req)
        let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        #expect(obj?["jsonrpc"] as? String == "2.0")
        #expect(obj?["id"] as? Int == 7)
        #expect(obj?["method"] as? String == "spawn_start")

        let params = obj?["params"] as? [String: Any]
        #expect(params?["stream_id"] as? Int == 7)
        #expect(params?["command"] as? String == "rg")
        #expect(params?["args"] as? [String] == ["--json", "needle", "."])
        #expect(params?["cwd"] as? String == "file:///repo")
        #expect(params?["close_stdin"] as? Bool == true)
        #expect(params?["timeout_ms"] as? Int == 20_000)
        #expect(params?.keys.contains("stdin_b64") == true)
        #expect(params?["stdin_b64"] is NSNull)

        let roundtripped = try decoder.decode(SystemRequestEnvelope.self, from: data)
        #expect(roundtripped == req)
    }

    @Test("All supported SystemRequest variants roundtrip cleanly and exclude legacy methods")
    func requestVariantsRoundtrip() throws {
        let requests: [SystemRequest] = [
            .spawnStart(SpawnStart(streamId: 1, command: "rg", args: ["--json", "hi", "."], cwd: "file:///repo", closeStdin: true)),
            .spawnStdin(SpawnStdin(streamId: 1, dataB64: "aGVsbG8=", eof: true)),
            .spawnKill(SpawnKill(streamId: 1, signal: .name("SIGTERM"))),
            .spawnKill(SpawnKill(streamId: 2, signal: .number(9))),
            .cancel(targetId: .number(99)),
        ]

        let legacyMethods: Set<String> = [
            "stat", "read", "write_cas", "list", "rename", "remove",
            "watch", "unwatch", "search", "exec",
            "lsp_stream_start", "lsp_stream_chunk", "lsp_stream_cancel",
        ]

        for (index, req) in requests.enumerated() {
            let env = SystemRequestEnvelope(id: .number(UInt64(index + 1)), request: req)
            let data = try encoder.encode(env)
            let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            let method = obj?["method"] as? String ?? ""
            #expect(!legacyMethods.contains(method))
            let decoded = try decoder.decode(SystemRequestEnvelope.self, from: data)
            #expect(decoded == env)
        }
    }

    @Test("Decodes exact Rust serde spawn SystemResponseEnvelope payloads")
    func decodesRustSpawnResponses() throws {
        let startedJSON = """
        {
          "jsonrpc": "2.0",
          "id": 1,
          "kind": "spawn_started",
          "result": { "stream_id": 42 }
        }
        """
        let startedEnv = try decoder.decode(SystemResponseEnvelope.self, from: Data(startedJSON.utf8))
        #expect(startedEnv.id == .number(1))
        #expect(startedEnv.response == .spawnStarted(streamId: 42))

        let outputB64 = Data("hello\n".utf8).base64EncodedString()
        let outputJSON = """
        {
          "jsonrpc": "2.0",
          "id": null,
          "kind": "spawn_output",
          "result": {
            "stream_id": 42,
            "is_stderr": false,
            "data_b64": "\(outputB64)"
          }
        }
        """
        let outputEnv = try decoder.decode(SystemResponseEnvelope.self, from: Data(outputJSON.utf8))
        #expect(outputEnv.id == nil)
        #expect(outputEnv.response == .spawnOutput(SpawnOutput(streamId: 42, isStderr: false, dataB64: outputB64)))

        let killAckJSON = """
        {
          "jsonrpc": "2.0",
          "id": "kill-1",
          "kind": "spawn_kill_ack",
          "result": { "stream_id": 42 }
        }
        """
        let killAckEnv = try decoder.decode(SystemResponseEnvelope.self, from: Data(killAckJSON.utf8))
        #expect(killAckEnv.id == .text("kill-1"))
        #expect(killAckEnv.response == .spawnKillAck(streamId: 42))

        let exitJSON = """
        {
          "jsonrpc": "2.0",
          "id": null,
          "kind": "spawn_exit",
          "result": {
            "stream_id": 42,
            "exit_code": 0,
            "signal": null,
            "timed_out": false
          }
        }
        """
        let exitEnv = try decoder.decode(SystemResponseEnvelope.self, from: Data(exitJSON.utf8))
        #expect(exitEnv.id == nil)
        #expect(exitEnv.response == .spawnExit(SpawnExit(streamId: 42, exitCode: 0, signal: nil, timedOut: false)))

        let errorJSON = """
        {
          "jsonrpc": "2.0",
          "id": 5,
          "kind": "error",
          "result": {
            "code": "not_found",
            "message": "no such directory",
            "retryable": false
          }
        }
        """
        let errorEnv = try decoder.decode(SystemResponseEnvelope.self, from: Data(errorJSON.utf8))
        if case .error(let err) = errorEnv.response {
            #expect(err.code == .notFound)
            #expect(err.retryable == false)
        } else {
            Issue.record("Expected .error")
        }
    }

    @Test("RipgrepJSONParser parses rg --json match lines and skips non-match events")
    func parsesRipgrepJsonLines() {
        let beginLine = #"{"type":"begin","data":{"path":{"text":"./src/main.rs"}}}"#
        #expect(RipgrepJSONParser.parseMatchLine(beginLine, searchRootURI: "file:///repo") == nil)

        let matchLine = #"{"type":"match","data":{"path":{"text":"./src/main.rs"},"lines":{"text":"fn needle() {}\r\n"},"line_number":12,"absolute_offset":140,"submatches":[{"match":{"text":"needle"},"start":3,"end":9}]}}"#
        let parsed = RipgrepJSONParser.parseMatchLine(matchLine, searchRootURI: "file:///repo")
        #expect(parsed == SearchMatch(
            uri: "file:///repo/src/main.rs",
            lineNumber: 12,
            column: 3,
            byteOffset: 140,
            lineText: "fn needle() {}",
            submatches: [SearchSubmatch(start: 3, end: 9)]
        ))
    }

    @Test("SystemURI helpers normalize paths, relative paths, child URIs, and parent boundaries")
    func uriHelpers() {
        #expect(SystemURI.file("/repo/src") == "file:///repo/src")
        #expect(SystemURI.file("file:///repo/src") == "file:///repo/src")
        #expect(SystemURI.isFileURI("file:///repo/src") == true)
        #expect(SystemURI.isFileURI("mem://scratch") == false)
        #expect(SystemURI.relativePath(of: "file:///repo/src/main.rs", fromRoot: "file:///repo") == "src/main.rs")
        #expect(SystemURI.parentDirectoryURI(of: "file:///repo", rootURI: "file:///repo") == nil)
        #expect(SystemURI.parentDirectoryURI(of: "file:///repo/src", rootURI: "file:///repo") == "file:///repo")
        #expect(SystemURI.childURI(of: "file:///repo", name: "src/main.rs") == "file:///repo/src/main.rs")
        #expect(SystemURI.childURI(of: "file:///repo/", name: "./README.md") == "file:///repo/README.md")
        #expect(SystemURI.childURI(of: "file:///", name: "top.txt") == "file:///top.txt")
    }
}
