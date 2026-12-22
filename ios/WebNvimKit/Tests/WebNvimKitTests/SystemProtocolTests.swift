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

    @Test("SystemRequestEnvelope encodes exact Rust serde format with explicit nulls")
    func requestEncodingMatchesRustSerde() throws {
        let base = BaseRevision(byteLen: 42, sha256: "abc123")
        let req = SystemRequestEnvelope(
            id: .number(7),
            request: .writeCas(uri: "file:///repo/main.rs", expectedBase: nil, content: "fn main() {}\n")
        )
        let data = try encoder.encode(req)
        let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        #expect(obj?["jsonrpc"] as? String == "2.0")
        #expect(obj?["id"] as? Int == 7)
        #expect(obj?["method"] as? String == "write_cas")

        let params = obj?["params"] as? [String: Any]
        #expect(params?["uri"] as? String == "file:///repo/main.rs")
        #expect(params?["content"] as? String == "fn main() {}\n")
        #expect(params?.keys.contains("expected_base") == true)
        #expect(params?["expected_base"] is NSNull)

        let reqWithBase = SystemRequestEnvelope(
            id: .text("save-1"),
            request: .writeCas(uri: "file:///repo/main.rs", expectedBase: base, content: "updated")
        )
        let roundtripped = try decoder.decode(SystemRequestEnvelope.self, from: try encoder.encode(reqWithBase))
        #expect(roundtripped == reqWithBase)
    }

    @Test("All core SystemRequest variants roundtrip cleanly")
    func requestVariantsRoundtrip() throws {
        let requests: [SystemRequest] = [
            .stat(uri: "file:///repo/a.txt"),
            .read(uri: "file:///repo/a.txt"),
            .writeCas(uri: "file:///repo/a.txt", expectedBase: BaseRevision(byteLen: 10, sha256: "deadbeef"), content: "hi"),
            .list(uri: "file:///repo", recursive: false),
            .rename(from: "file:///repo/a.txt", to: "file:///repo/b.txt"),
            .remove(uri: "file:///repo/b.txt"),
            .watch(uri: "file:///repo", recursive: true),
            .unwatch(uri: "file:///repo"),
            .search(query: "needle", root: nil, caseSensitive: true, maxResults: 50),
            .cancel(targetId: .number(99)),
        ]

        for (index, req) in requests.enumerated() {
            let env = SystemRequestEnvelope(id: .number(UInt64(index + 1)), request: req)
            let data = try encoder.encode(env)
            let decoded = try decoder.decode(SystemRequestEnvelope.self, from: data)
            #expect(decoded == env)
        }
    }

    @Test("Decodes exact Rust serde SystemResponseEnvelope payloads")
    func decodesRustWireResponses() throws {
        let readJSON = """
        {
          "jsonrpc": "2.0",
          "id": 1,
          "kind": "read",
          "result": {
            "uri": "file:///repo/doc.txt",
            "content": "hello world",
            "base_revision": { "byte_len": 11, "sha256": "hash1" },
            "metadata": {
              "uri": "file:///repo/doc.txt",
              "byte_len": 11,
              "modified_unix_ms": 1700000000000,
              "base_revision": { "byte_len": 11, "sha256": "hash1" },
              "is_dir": false,
              "readonly": false
            }
          }
        }
        """
        let readEnv = try decoder.decode(SystemResponseEnvelope.self, from: Data(readJSON.utf8))
        #expect(readEnv.id == .number(1))
        if case .read(let uri, let content, let rev, let meta) = readEnv.response {
            #expect(uri == "file:///repo/doc.txt")
            #expect(content == "hello world")
            #expect(rev == BaseRevision(byteLen: 11, sha256: "hash1"))
            #expect(meta.modifiedUnixMs == 1_700_000_000_000)
        } else {
            Issue.record("Expected .read response")
        }

        let conflictJSON = """
        {
          "jsonrpc": "2.0",
          "id": "req-2",
          "kind": "write_cas_conflict",
          "result": {
            "uri": "file:///repo/doc.txt",
            "expected_base": { "byte_len": 11, "sha256": "hash1" },
            "current_base": { "byte_len": 14, "sha256": "hash2" },
            "exists": true,
            "message": "file revision mismatch on disk"
          }
        }
        """
        let conflictEnv = try decoder.decode(SystemResponseEnvelope.self, from: Data(conflictJSON.utf8))
        #expect(conflictEnv.id == .text("req-2"))
        if case .writeCasConflict(let info) = conflictEnv.response {
            #expect(info.exists == true)
            #expect(info.expectedBase == BaseRevision(byteLen: 11, sha256: "hash1"))
            #expect(info.currentBase == BaseRevision(byteLen: 14, sha256: "hash2"))
            #expect(info.message == "file revision mismatch on disk")
        } else {
            Issue.record("Expected .writeCasConflict response")
        }

        let watchJSON = """
        {
          "jsonrpc": "2.0",
          "id": null,
          "kind": "watch_event",
          "result": {
            "kind": "modified",
            "uri": "file:///repo/doc.txt",
            "metadata": {
              "uri": "file:///repo/doc.txt",
              "byte_len": 14,
              "modified_unix_ms": null,
              "base_revision": { "byte_len": 14, "sha256": "hash2" },
              "is_dir": false,
              "readonly": false
            }
          }
        }
        """
        let watchEnv = try decoder.decode(SystemResponseEnvelope.self, from: Data(watchJSON.utf8))
        #expect(watchEnv.id == nil)
        if case .watchEvent(.modified(let uri, let meta)) = watchEnv.response {
            #expect(uri == "file:///repo/doc.txt")
            #expect(meta?.baseRevision?.sha256 == "hash2")
        } else {
            Issue.record("Expected .watchEvent(.modified)")
        }

        let errorJSON = """
        {
          "jsonrpc": "2.0",
          "id": 5,
          "kind": "error",
          "result": {
            "code": "path_outside_root",
            "message": "path resolves outside workspace root",
            "retryable": false
          }
        }
        """
        let errorEnv = try decoder.decode(SystemResponseEnvelope.self, from: Data(errorJSON.utf8))
        if case .error(let err) = errorEnv.response {
            #expect(err.code == .pathOutsideRoot)
            #expect(err.retryable == false)
        } else {
            Issue.record("Expected .error")
        }
    }

    @Test("SystemURI helpers normalize paths, relative paths, and parent boundaries")
    func uriHelpers() {
        #expect(SystemURI.file("/repo/src") == "file:///repo/src")
        #expect(SystemURI.file("file:///repo/src") == "file:///repo/src")
        #expect(SystemURI.isFileURI("file:///repo/src") == true)
        #expect(SystemURI.isFileURI("mem://scratch") == false)
        #expect(SystemURI.relativePath(of: "file:///repo/src/main.rs", fromRoot: "file:///repo") == "src/main.rs")
        #expect(SystemURI.parentDirectoryURI(of: "file:///repo", rootURI: "file:///repo") == nil)
        #expect(SystemURI.parentDirectoryURI(of: "file:///repo/src", rootURI: "file:///repo") == "file:///repo")
    }
}
