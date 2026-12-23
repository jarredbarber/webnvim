#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt::Debug;
use webnvim_protocol::{
    ErrorCode, ProtocolError, RequestId, SpawnCloseOutput, SpawnExit, SpawnKill, SpawnOutput, SpawnSignal, SpawnState,
    SpawnStart, SpawnStdin, SystemRequest, SystemRequestEnvelope, SystemResponse,
    SystemResponseEnvelope, Uri, UriScheme, SockAddr, SockDatagram, SockKind, SockOpen, SockOption, SockSend,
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
        pty: None,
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

    let requests = vec![
        SystemRequest::SpawnStart(SpawnStart {
            stream_id: 2,
            command: "cat".to_owned(),
            args: Vec::new(),
            cwd: Some(uri),
            env: BTreeMap::new(),
            clear_env: false,
            timeout_ms: None,
            close_stdin: false,
            stdin_b64: None,
            pty: None,
        }),
        SystemRequest::SpawnStdin(SpawnStdin {
            stream_id: 2,
            data_b64: "aGk=".to_owned(),
            eof: true,
        }),
        SystemRequest::SpawnCloseOutput(SpawnCloseOutput {
            stream_id: 2,
            is_stderr: true,
        }),
        SystemRequest::SpawnKill(SpawnKill {
            stream_id: 2,
            signal: Some(SpawnSignal::Number(15)),
        }),
    ];

    for (idx, req) in requests.into_iter().enumerate() {
        let env = SystemRequestEnvelope::new(RequestId::Number(idx as u64 + 1), req);
        assert_json_roundtrip(&env);
    }

    let responses = vec![
        SystemResponse::SpawnStarted {
            stream_id: 2,
            pty_name: None,
        },
        SystemResponse::SpawnStarted {
            stream_id: 3,
            pty_name: Some("/dev/pts/3".to_owned()),
        },
        SystemResponse::SpawnState(SpawnState {
            stream_id: 3,
            stopped: true,
        }),
        SystemResponse::SpawnStdinAck { stream_id: 2 },
        SystemResponse::SpawnOutput(SpawnOutput {
            stream_id: 2,
            is_stderr: false,
            data_b64: "aGk=".to_owned(),
        }),
        SystemResponse::SpawnKillAck { stream_id: 2 },
        SystemResponse::SpawnCloseOutputAck { stream_id: 2 },
        SystemResponse::SpawnProcessExit(SpawnExit {
            stream_id: 2,
            exit_code: Some(0),
            signal: None,
            timed_out: false,
        }),
        SystemResponse::SpawnExit(SpawnExit {
            stream_id: 2,
            exit_code: Some(0),
            signal: None,
            timed_out: false,
        }),
        SystemResponse::Error(ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: "bad spawn request".to_owned(),
            retryable: false,
        }),
    ];

    for (idx, resp) in responses.into_iter().enumerate() {
        let env = SystemResponseEnvelope::new(Some(RequestId::Number(idx as u64 + 1)), resp);
        assert_json_roundtrip(&env);
    }
}

#[test]
fn spawn_started_and_state_have_the_wire_shape_the_web_client_reads() {
    let started = SystemResponse::SpawnStarted {
        stream_id: 1,
        pty_name: None,
    };
    assert_eq!(
        serde_json::to_string(&started).unwrap_or_default(),
        r#"{"kind":"spawn_started","result":{"stream_id":1}}"#
    );
    let state = SystemResponse::SpawnState(SpawnState {
        stream_id: 1,
        stopped: false,
    });
    assert_eq!(
        serde_json::to_string(&state).unwrap_or_default(),
        r#"{"kind":"spawn_state","result":{"stream_id":1,"stopped":false}}"#
    );
}

#[test]
fn sock_messages_roundtrip_and_keep_their_wire_names() {
    let addr = SockAddr::Tcp {
        host: "127.0.0.1".to_owned(),
        port: 9,
    };
    let requests = [
        SystemRequest::SockBind(SockOpen {
            stream_id: 1,
            addr: addr.clone(),
            kind: SockKind::Datagram,
        }),
        SystemRequest::SockSend(SockSend {
            stream_id: 1,
            addr: Some(addr.clone()),
            data_b64: "aGk=".to_owned(),
        }),
        SystemRequest::SockSetOpt {
            stream_id: 1,
            option: SockOption::KeepIdle(10),
        },
        SystemRequest::SockResolve {
            host: Some("localhost".to_owned()),
            service: Some("http".to_owned()),
        },
    ];
    for (idx, request) in requests.into_iter().enumerate() {
        assert_json_roundtrip(&SystemRequestEnvelope::new(
            RequestId::Number(idx as u64),
            request,
        ));
    }
    // A request without `kind` is a stream.
    let open: SockOpen = serde_json::from_str(r#"{"stream_id":1,"addr":{"unix":{"path":"/x"}}}"#)
        .unwrap_or_else(|err| panic!("{err}"));
    assert_eq!(open.kind, SockKind::Stream);
    assert_eq!(
        serde_json::to_string(&SockOption::KeepAlive(true)).unwrap_or_default(),
        r#"{"keep_alive":true}"#
    );
    let datagram = SystemResponse::SockDatagram(SockDatagram {
        stream_id: 1,
        from: addr,
        data_b64: String::new(),
    });
    assert_json_roundtrip(&SystemResponseEnvelope::new(None, datagram));
}
