#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde::{Deserialize, Serialize};
use std::fmt::Debug;
use std::collections::BTreeMap;
use webnvim_protocol::{
    BaseRevision, ConflictInfo, ErrorCode, FileMetadata, LspStreamCancel, LspStreamChunk,
    LspStreamExit, LspStreamStart, ProtocolError, RequestId, SearchMatch, SearchSubmatch,
    SpawnExit, SpawnKill, SpawnOutput, SpawnSignal, SpawnStart, SpawnStdin, SystemRequest,
    SystemRequestEnvelope, SystemResponse, SystemResponseEnvelope, Uri, UriScheme, WatchEvent,
};

fn assert_json_roundtrip<T>(value: &T)
where
    T: Serialize + for<'de> Deserialize<'de> + PartialEq + Debug,
{
    let json = serde_json::to_string(value)
        .unwrap_or_else(|err| panic!("failed to serialize {:?}: {err}", value));
    let decoded: T = serde_json::from_str(&json)
        .unwrap_or_else(|err| panic!("failed to deserialize {json}: {err}"));
    assert_eq!(&decoded, value);
}

#[test]
fn uri_parses_file_and_mem_and_rejects_invalid() {
    let file_uri = Uri::parse("file:///workspace/src/main.rs")
        .unwrap_or_else(|err| panic!("valid file uri failed: {err}"));
    assert_eq!(file_uri.scheme(), UriScheme::File);
    assert!(file_uri.is_file());
    assert!(!file_uri.is_mem());
    assert_eq!(file_uri.path(), "/workspace/src/main.rs");
    assert_eq!(file_uri.as_str(), "file:///workspace/src/main.rs");
    assert_json_roundtrip(&file_uri);

    let mem_uri =
        Uri::mem("scratch/notes").unwrap_or_else(|err| panic!("valid mem uri failed: {err}"));
    assert_eq!(mem_uri.scheme(), UriScheme::Mem);
    assert!(mem_uri.is_mem());
    assert_eq!(mem_uri.path(), "scratch/notes");
    assert_eq!(mem_uri.as_str(), "mem://scratch/notes");
    assert_json_roundtrip(&mem_uri);

    assert!(Uri::parse("http://example.com").is_err());
    assert!(Uri::parse("mem://").is_err());
    assert!(Uri::parse("file://").is_err());
    assert!(Uri::parse("not-a-uri").is_err());
    assert!(serde_json::from_str::<Uri>("\"http://bad\"").is_err());
}

#[test]
fn resource_and_event_payloads_roundtrip() {
    let base = BaseRevision::new(
        42,
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert_json_roundtrip(&base);

    let uri = Uri::file("/tmp/demo.rs").unwrap_or_else(|e| panic!("uri: {e}"));
    let meta = FileMetadata {
        uri: uri.clone(),
        byte_len: 42,
        modified_unix_ms: Some(1_700_000_000_000),
        base_revision: Some(base.clone()),
        is_dir: false,
        readonly: false,
    };
    assert_json_roundtrip(&meta);

    let events = vec![
        WatchEvent::Created {
            uri: uri.clone(),
            metadata: Some(meta.clone()),
        },
        WatchEvent::Modified {
            uri: uri.clone(),
            metadata: None,
        },
        WatchEvent::Removed { uri: uri.clone() },
    ];
    for event in &events {
        assert_eq!(event.uri(), &uri);
        assert_json_roundtrip(event);
    }

    let conflict = ConflictInfo {
        uri: uri.clone(),
        expected_base: Some(base),
        current_base: Some(BaseRevision::new(99, "abcd")),
        exists: true,
        message: "remote file modified".to_owned(),
    };
    assert_json_roundtrip(&conflict);

    let search = SearchMatch {
        uri,
        line_number: 12,
        column: 4,
        byte_offset: 256,
        line_text: "    let foo = bar();".to_owned(),
        submatches: vec![SearchSubmatch { start: 8, end: 11 }],
    };
    assert_json_roundtrip(&search);
}

#[test]
fn lsp_payloads_roundtrip() {
    let start = LspStreamStart {
        stream_id: 7,
        language_id: "rust".to_owned(),
        command: "rust-analyzer".to_owned(),
        args: vec!["--stdio".to_owned()],
        root_uri: Some(Uri::file("/repo").unwrap_or_else(|e| panic!("uri: {e}"))),
    };
    let chunk = LspStreamChunk {
        stream_id: 7,
        payload: "{\"jsonrpc\":\"2.0\"}".to_owned(),
        is_stderr: false,
    };
    let cancel = LspStreamCancel { stream_id: 7 };
    let exit = LspStreamExit {
        stream_id: 7,
        exit_code: Some(0),
        reason: None,
    };
    assert_json_roundtrip(&start);
    assert_json_roundtrip(&chunk);
    assert_json_roundtrip(&cancel);
    assert_json_roundtrip(&exit);
}

#[test]
fn spawn_payloads_roundtrip() {
    let mut env = BTreeMap::new();
    env.insert("FOO".to_owned(), "bar".to_owned());

    let start = SpawnStart {
        stream_id: 99,
        command: "python3".to_owned(),
        args: vec!["-u".to_owned(), "-c".to_owned(), "pass".to_owned()],
        cwd: Some(Uri::file("/repo").unwrap_or_else(|e| panic!("uri: {e}"))),
        env,
        clear_env: true,
        timeout_ms: Some(2500),
        close_stdin: false,
        stdin_b64: Some("aGVsbG8=".to_owned()),
    };
    let stdin = SpawnStdin {
        stream_id: 99,
        data_b64: "d29ybGQ=".to_owned(),
        eof: true,
    };
    let kill_name = SpawnKill {
        stream_id: 99,
        signal: Some(SpawnSignal::Name("SIGTERM".to_owned())),
    };
    let kill_num = SpawnKill {
        stream_id: 99,
        signal: Some(SpawnSignal::Number(9)),
    };
    let output = SpawnOutput {
        stream_id: 99,
        is_stderr: true,
        data_b64: "gP8A".to_owned(),
    };
    let exit = SpawnExit {
        stream_id: 99,
        exit_code: None,
        signal: Some(15),
        timed_out: true,
    };

    assert_json_roundtrip(&start);
    assert_json_roundtrip(&stdin);
    assert_json_roundtrip(&kill_name);
    assert_json_roundtrip(&kill_num);
    assert_json_roundtrip(&output);
    assert_json_roundtrip(&exit);
}

#[test]
fn system_request_and_response_envelopes_roundtrip() {
    let uri = Uri::file("/repo/lib.rs").unwrap_or_else(|e| panic!("uri: {e}"));
    let base = BaseRevision::new(10, "0123456789abcdef");

    let requests = vec![
        SystemRequest::Stat { uri: uri.clone() },
        SystemRequest::Read { uri: uri.clone() },
        SystemRequest::WriteCas {
            uri: uri.clone(),
            expected_base: Some(base.clone()),
            content: "fn main() {}\n".to_owned(),
        },
        SystemRequest::List {
            uri: uri.clone(),
            recursive: true,
        },
        SystemRequest::Rename {
            from: uri.clone(),
            to: Uri::file("/repo/mod.rs").unwrap_or_else(|e| panic!("uri: {e}")),
        },
        SystemRequest::Remove { uri: uri.clone() },
        SystemRequest::Watch {
            uri: uri.clone(),
            recursive: true,
        },
        SystemRequest::Unwatch { uri: uri.clone() },
        SystemRequest::Search {
            query: "main".to_owned(),
            root: Some(uri.clone()),
            case_sensitive: false,
            max_results: Some(100),
        },
        SystemRequest::Exec {
            command: "cargo".to_owned(),
            args: vec!["check".to_owned()],
            cwd: Some(uri.clone()),
        },
        SystemRequest::LspStreamStart(LspStreamStart {
            stream_id: 1,
            language_id: "rust".to_owned(),
            command: "rust-analyzer".to_owned(),
            args: Vec::new(),
            root_uri: Some(uri.clone()),
        }),
        SystemRequest::LspStreamChunk(LspStreamChunk {
            stream_id: 1,
            payload: "{}".to_owned(),
            is_stderr: false,
        }),
        SystemRequest::LspStreamCancel(LspStreamCancel { stream_id: 1 }),
        SystemRequest::SpawnStart(SpawnStart {
            stream_id: 2,
            command: "cat".to_owned(),
            args: Vec::new(),
            cwd: Some(uri.clone()),
            env: BTreeMap::new(),
            clear_env: false,
            timeout_ms: None,
            close_stdin: false,
            stdin_b64: None,
        }),
        SystemRequest::SpawnStdin(SpawnStdin {
            stream_id: 2,
            data_b64: "aGk=".to_owned(),
            eof: true,
        }),
        SystemRequest::SpawnKill(SpawnKill {
            stream_id: 2,
            signal: Some(SpawnSignal::Number(15)),
        }),
        SystemRequest::Cancel {
            target_id: RequestId::Number(9),
        },
    ];

    for (idx, req) in requests.into_iter().enumerate() {
        let env = SystemRequestEnvelope::new(RequestId::Number(idx as u64 + 1), req);
        assert_json_roundtrip(&env);
    }

    let meta = FileMetadata {
        uri: uri.clone(),
        byte_len: 10,
        modified_unix_ms: None,
        base_revision: Some(base.clone()),
        is_dir: false,
        readonly: false,
    };

    let responses = vec![
        SystemResponse::Stat(meta.clone()),
        SystemResponse::Read {
            uri: uri.clone(),
            content: "fn main() {}".to_owned(),
            base_revision: base.clone(),
            metadata: meta.clone(),
        },
        SystemResponse::WriteCasOk {
            uri: uri.clone(),
            base_revision: base.clone(),
            metadata: meta.clone(),
        },
        SystemResponse::WriteCasConflict(ConflictInfo {
            uri: uri.clone(),
            expected_base: Some(base),
            current_base: None,
            exists: false,
            message: "removed".to_owned(),
        }),
        SystemResponse::List {
            uri: uri.clone(),
            entries: vec![meta],
        },
        SystemResponse::RenameOk {
            from: uri.clone(),
            to: uri.clone(),
        },
        SystemResponse::RemoveOk { uri: uri.clone() },
        SystemResponse::WatchAck { uri: uri.clone() },
        SystemResponse::UnwatchAck { uri: uri.clone() },
        SystemResponse::WatchEvent(WatchEvent::Removed { uri: uri.clone() }),
        SystemResponse::SearchMatch(SearchMatch {
            uri,
            line_number: 1,
            column: 1,
            byte_offset: 0,
            line_text: "fn main() {}".to_owned(),
            submatches: vec![],
        }),
        SystemResponse::SearchDone {
            total_matches: 1,
            truncated: false,
        },
        SystemResponse::ExecOutput {
            stdout: "ok".to_owned(),
            stderr: String::new(),
        },
        SystemResponse::ExecDone { exit_code: Some(0) },
        SystemResponse::LspStreamStarted { stream_id: 1 },
        SystemResponse::LspStreamChunk(LspStreamChunk {
            stream_id: 1,
            payload: "ok".to_owned(),
            is_stderr: false,
        }),
        SystemResponse::LspStreamCanceled { stream_id: 1 },
        SystemResponse::LspStreamExit(LspStreamExit {
            stream_id: 1,
            exit_code: Some(0),
            reason: None,
        }),
        SystemResponse::SpawnStarted { stream_id: 2 },
        SystemResponse::SpawnStdinAck { stream_id: 2 },
        SystemResponse::SpawnOutput(SpawnOutput {
            stream_id: 2,
            is_stderr: false,
            data_b64: "aGk=".to_owned(),
        }),
        SystemResponse::SpawnKillAck { stream_id: 2 },
        SystemResponse::SpawnExit(SpawnExit {
            stream_id: 2,
            exit_code: Some(0),
            signal: None,
            timed_out: false,
        }),
        SystemResponse::Canceled {
            target_id: RequestId::Text("req-9".to_owned()),
        },
        SystemResponse::Error(ProtocolError {
            code: ErrorCode::Conflict,
            message: "cas mismatch".to_owned(),
            retryable: false,
        }),
    ];

    for (idx, resp) in responses.into_iter().enumerate() {
        let env = SystemResponseEnvelope::new(Some(RequestId::Number(idx as u64 + 1)), resp);
        assert_json_roundtrip(&env);
    }
}
