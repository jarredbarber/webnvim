use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use rmpv::Value;
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use webnvim_daemon::rpc_bridge::HeartbeatConfig;
use webnvim_daemon::session::NvimSessionConfig;
use webnvim_daemon::settings::SettingsStore;
use webnvim_daemon::{build_router, AppState};
use webnvim_protocol::{
    DEFAULT_EPHEMERAL_TTL_SECS, NVIM_COMMAND, NVIM_EVAL, NVIM_INPUT, NVIM_UI_ATTACH,
    NVIM_UI_TRY_RESIZE, RPC_REQUEST, RPC_RESPONSE, SETTINGS_ROUTE, ServerSettings,
};
use webnvim_wasm::decoder::{FrameKind, decode_rpc_frame};
use webnvim_wasm::grid::EditorState;

fn encode_rpc_request(msgid: u64, method: &str, params: Vec<Value>) -> Vec<u8> {
    let req = Value::Array(vec![
        Value::from(RPC_REQUEST),
        Value::from(msgid),
        Value::from(method),
        Value::Array(params),
    ]);
    let mut buf = Vec::new();
    rmpv::encode::write_value(&mut buf, &req).expect("encode rpc request");
    buf
}

fn decode_response(bytes: &[u8]) -> Option<(u64, Value, Value)> {
    let mut cursor = std::io::Cursor::new(bytes);
    let val = rmpv::decode::read_value(&mut cursor).ok()?;
    let arr = val.as_array()?;
    if arr.len() >= 4 && arr[0].as_u64() == Some(RPC_RESPONSE) {
        Some((arr[1].as_u64()?, arr[2].clone(), arr[3].clone()))
    } else {
        None
    }
}

async fn spawn_test_server_with_config(
    nvim_config: NvimSessionConfig,
    static_dir: Option<PathBuf>,
    config_path: PathBuf,
) -> (String, AppState, tokio::task::JoinHandle<()>) {
    let settings = Arc::new(
        SettingsStore::load_or_default(config_path).expect("load settings store for test"),
    );
    let state = AppState::new(nvim_config, static_dir, settings)
        .await
        .expect("start AppState with real nvim");
    let app = build_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), state, handle)
}

async fn spawn_test_server(
    nvim_config: NvimSessionConfig,
    static_dir: Option<PathBuf>,
) -> (String, AppState, tokio::task::JoinHandle<()>, TempDir) {
    let config_dir = TempDir::new().unwrap();
    let config_path = config_dir.path().join("settings.json");
    let (url, state, handle) =
        spawn_test_server_with_config(nvim_config, static_dir, config_path).await;
    (url, state, handle, config_dir)
}

#[tokio::test]
async fn serves_static_assets_and_health_endpoint() {
    let static_dir = TempDir::new().unwrap();
    std::fs::write(static_dir.path().join("index.html"), "<html><body>webnvim-ok</body></html>")
        .unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        Some(static_dir.path().to_path_buf()),
    )
    .await;

    let client = reqwest::Client::new();
    let index_resp = client.get(format!("{base_url}/")).send().await.unwrap();
    assert_eq!(index_resp.status(), 200);
    assert!(index_resp.text().await.unwrap().contains("webnvim-ok"));

    let health_resp = client
        .get(format!("{base_url}/api/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(health_resp.status(), 200);
    let body: serde_json::Value = health_resp.json().await.unwrap();
    assert_eq!(body["status"], "ok");
    assert!(body["nvim_pid"].as_u64().unwrap() > 0);

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn loads_custom_init_lua_via_isolated_xdg_config_home() {
    let xdg_dir = TempDir::new().unwrap();
    let nvim_cfg_dir = xdg_dir.path().join("nvim");
    std::fs::create_dir_all(&nvim_cfg_dir).unwrap();
    std::fs::write(
        nvim_cfg_dir.join("init.lua"),
        "vim.g.webnvim_custom_init_loaded = 'yes_from_init_lua'\n",
    )
    .unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: false,
            xdg_config_home: Some(xdg_dir.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    let eval_req = encode_rpc_request(
        1,
        NVIM_EVAL,
        vec![Value::from("g:webnvim_custom_init_loaded")],
    );
    ws.send(Message::Binary(eval_req.into())).await.unwrap();

    let result = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some((1, err, res)) = decode_response(&bytes) {
                    assert!(err.is_nil(), "unexpected nvim error: {err:?}");
                    return res;
                }
            }
        }
        panic!("websocket closed before response");
    })
    .await
    .expect("timeout waiting for nvim_eval response");

    assert_eq!(result.as_str(), Some("yes_from_init_lua"));

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn attaches_ui_edits_file_saves_to_disk_and_resizes() {
    let workdir = TempDir::new().unwrap();
    let target_file = workdir.path().join("hello.txt");
    std::fs::write(&target_file, "initial\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(target_file.clone()),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    // 1. Attach UI with ext_linegrid + rgb
    let attach_opts = Value::Map(vec![
        (Value::from("ext_linegrid"), Value::from(true)),
        (Value::from("rgb"), Value::from(true)),
    ]);
    ws.send(Message::Binary(
        encode_rpc_request(
            1,
            NVIM_UI_ATTACH,
            vec![Value::from(80), Value::from(24), attach_opts],
        )
        .into(),
    ))
    .await
    .unwrap();

    let mut editor = EditorState::default();
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut got_attach_ok = false;
        let mut got_initial_flush = false;
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                match decode_rpc_frame(&bytes, &mut editor) {
                    Ok(FrameKind::Response { msgid: 1 }) => got_attach_ok = true,
                    Ok(FrameKind::Redraw { flushed: true })
                        if editor.grid.row_text(0).contains("initial") =>
                    {
                        got_initial_flush = true;
                    }
                    _ => {}
                }
                if got_attach_ok && got_initial_flush {
                    break;
                }
            }
        }
    })
    .await
    .expect("timeout waiting for initial nvim redraw");

    assert!(editor.grid.row_text(0).contains("initial"));
    assert_eq!(editor.grid.cols, 80);
    assert_eq!(editor.grid.rows, 24);

    // 2. Edit in Insert mode and save with :w
    ws.send(Message::Binary(
        encode_rpc_request(
            2,
            NVIM_INPUT,
            vec![Value::from("oedited from webnvim<Esc>:w<CR>")],
        )
        .into(),
    ))
    .await
    .unwrap();

    // Wait for flush showing edited line on grid and disk persistence
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { flushed: true }) = decode_rpc_frame(&bytes, &mut editor)
                {
                    if editor.grid.row_text(1).contains("edited from webnvim") {
                        let disk = std::fs::read_to_string(&target_file).unwrap_or_default();
                        if disk.contains("edited from webnvim") {
                            break;
                        }
                    }
                }
            }
        }
    })
    .await
    .expect("timeout waiting for edited text on grid and disk");

    let saved = std::fs::read_to_string(&target_file).unwrap();
    assert_eq!(saved, "initial\nedited from webnvim\n");

    // 3. Resize via nvim_ui_try_resize
    ws.send(Message::Binary(
        encode_rpc_request(3, NVIM_UI_TRY_RESIZE, vec![Value::from(100), Value::from(32)])
            .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { .. }) = decode_rpc_frame(&bytes, &mut editor) {
                    if editor.grid.cols == 100 && editor.grid.rows == 32 {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("timeout waiting for grid_resize 100x32");

    assert_eq!(editor.grid.cols, 100);
    assert_eq!(editor.grid.rows, 32);

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

async fn spawn_test_server_with_heartbeat(
    nvim_config: NvimSessionConfig,
    heartbeat: HeartbeatConfig,
) -> (String, AppState, tokio::task::JoinHandle<()>, TempDir) {
    let config_dir = TempDir::new().unwrap();
    let settings = Arc::new(
        SettingsStore::load_or_default(config_dir.path().join("settings.json"))
            .expect("load settings store for test"),
    );
    let state = AppState::new(nvim_config, None, settings)
        .await
        .expect("start AppState with real nvim")
        .with_heartbeat(heartbeat);
    let app = build_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), state, handle, config_dir)
}

async fn eval_nvim(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    msgid: u64,
    expr: &str,
) -> Value {
    let req = encode_rpc_request(msgid, NVIM_EVAL, vec![Value::from(expr)]);
    ws.send(Message::Binary(req.into())).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some((id, err, res)) = decode_response(&bytes) {
                    if id == msgid {
                        assert!(err.is_nil(), "nvim_eval({expr}) error: {err:?}");
                        return res;
                    }
                }
            }
        }
        panic!("websocket closed before nvim_eval({expr}) response");
    })
    .await
    .unwrap_or_else(|_| panic!("timeout waiting for nvim_eval({expr})"))
}

fn grid_contains_text(editor: &EditorState, needle: &str) -> bool {
    (0..editor.grid.rows).any(|r| editor.grid.row_text(r).contains(needle))
}

#[tokio::test]
async fn websocket_heartbeat_exchanges_pings_and_closes_dead_peer() {
    let (base_url, state, handle, _config_dir) = spawn_test_server_with_heartbeat(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        HeartbeatConfig {
            interval: Duration::from_millis(60),
            timeout: Duration::from_millis(120),
        },
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));

    // 1. Healthy peer polls ws.next() (auto-replying Pong to daemon Ping) and stays alive > 4 intervals.
    let (mut healthy_ws, _) = connect_async(&ws_url).await.expect("connect healthy ws");
    let mut ping_count = 0_usize;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(300);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(100), healthy_ws.next()).await {
            Ok(Some(Ok(Message::Ping(_)))) => {
                ping_count += 1;
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => {
                panic!("healthy websocket was closed unexpectedly during heartbeat exchange");
            }
            Ok(Some(Ok(_))) | Err(_) => {}
        }
    }
    assert!(
        ping_count >= 2,
        "expected daemon to emit >= 2 Ping frames, got {ping_count}"
    );
    let _ = healthy_ws.close(None).await;

    // 2. Dead peer stops reading/responding so no Pong returns; daemon closes it after timeout.
    let (mut dead_ws, _) = connect_async(&ws_url).await.expect("connect dead ws");
    tokio::time::sleep(Duration::from_millis(320)).await;
    let closed_cleanly = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(msg) = dead_ws.next().await {
            match msg {
                Ok(Message::Close(_)) | Err(_) => return true,
                Ok(_) => {}
            }
        }
        true
    })
    .await
    .unwrap_or(false);
    assert!(closed_cleanly, "daemon should close dead peer after heartbeat timeout");

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn disconnect_detaches_ui_and_preserves_unsaved_buffer_undo_and_terminal() {
    let workdir = TempDir::new().unwrap();
    let target_file = workdir.path().join("notes.txt");
    std::fs::write(&target_file, "base line\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(target_file.clone()),
            ..Default::default()
        },
        None,
    )
    .await;

    let client = reqwest::Client::new();
    let initial_health: serde_json::Value = client
        .get(format!("{base_url}/api/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let initial_pid = initial_health["nvim_pid"].as_u64().unwrap();

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws1, _) = connect_async(&ws_url).await.expect("connect ws1");

    // Attach UI on ws1
    let attach_opts = Value::Map(vec![
        (Value::from("ext_linegrid"), Value::from(true)),
        (Value::from("rgb"), Value::from(true)),
    ]);
    ws1.send(Message::Binary(
        encode_rpc_request(
            1,
            NVIM_UI_ATTACH,
            vec![Value::from(80), Value::from(24), attach_opts.clone()],
        )
        .into(),
    ))
    .await
    .unwrap();

    let mut editor1 = EditorState::default();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws1.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { flushed: true }) =
                    decode_rpc_frame(&bytes, &mut editor1)
                {
                    if grid_contains_text(&editor1, "base line") {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("initial attach flush");

    // Track UILeave events and verify 1 UI attached
    ws1.send(Message::Binary(
        encode_rpc_request(
            2,
            NVIM_COMMAND,
            vec![Value::from(
                "let g:webnvim_ui_leave = 0 | autocmd UILeave * let g:webnvim_ui_leave += 1",
            )],
        )
        .into(),
    ))
    .await
    .unwrap();
    assert_eq!(eval_nvim(&mut ws1, 3, "len(nvim_list_uis())").await.as_u64(), Some(1));

    // Create two distinct unsaved undo states without :w
    ws1.send(Message::Binary(
        encode_rpc_request(4, NVIM_INPUT, vec![Value::from("ounsaved_step_1<Esc>")]).into(),
    ))
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    ws1.send(Message::Binary(
        encode_rpc_request(5, NVIM_INPUT, vec![Value::from("ounsaved_step_2<Esc>")]).into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws1.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { flushed: true }) =
                    decode_rpc_frame(&bytes, &mut editor1)
                {
                    if grid_contains_text(&editor1, "unsaved_step_2") {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("wait for unsaved edits on grid");

    // Open a running :terminal split
    ws1.send(Message::Binary(
        encode_rpc_request(
            6,
            NVIM_COMMAND,
            vec![Value::from("split | terminal sh -c 'echo term_alive_xyz; sleep 30'")],
        )
        .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws1.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { flushed: true }) =
                    decode_rpc_frame(&bytes, &mut editor1)
                {
                    if grid_contains_text(&editor1, "term_alive_xyz") {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("wait for terminal output on grid");

    // Confirm file on disk was NOT modified (unsaved buffer)
    assert_eq!(std::fs::read_to_string(&target_file).unwrap(), "base line\n");

    // Drop ws1 abruptly without sending nvim_ui_detach from client
    drop(ws1);

    // Connect ws2 and verify nvim stayed alive, UI detached, and state persisted
    let (mut ws2, _) = connect_async(&ws_url).await.expect("connect ws2");
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let ui_count = eval_nvim(&mut ws2, 10, "len(nvim_list_uis())").await;
            let leaves = eval_nvim(&mut ws2, 11, "g:webnvim_ui_leave").await;
            if ui_count.as_u64() == Some(0) && leaves.as_u64().unwrap_or(0) >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("daemon should call nvim_ui_detach on ws drop");

    let health_after: serde_json::Value = client
        .get(format!("{base_url}/api/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health_after["nvim_pid"].as_u64(), Some(initial_pid));

    // Re-attach UI on ws2 into a fresh EditorState
    ws2.send(Message::Binary(
        encode_rpc_request(
            12,
            NVIM_UI_ATTACH,
            vec![Value::from(80), Value::from(24), attach_opts],
        )
        .into(),
    ))
    .await
    .unwrap();

    let mut editor2 = EditorState::default();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws2.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { flushed: true }) =
                    decode_rpc_frame(&bytes, &mut editor2)
                {
                    if grid_contains_text(&editor2, "term_alive_xyz")
                        && grid_contains_text(&editor2, "unsaved_step_2")
                    {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("re-attach should restore both terminal and unsaved buffer");

    // Terminal job is still running (-1)
    assert_eq!(
        eval_nvim(&mut ws2, 13, "jobwait([b:terminal_job_id], 0)[0]")
            .await
            .as_i64(),
        Some(-1)
    );

    // Switch back to edited file window and verify &modified == 1 and undo history works
    ws2.send(Message::Binary(
        encode_rpc_request(14, NVIM_COMMAND, vec![Value::from("wincmd j")]).into(),
    ))
    .await
    .unwrap();
    assert_eq!(eval_nvim(&mut ws2, 15, "&modified").await.as_u64(), Some(1));

    ws2.send(Message::Binary(
        encode_rpc_request(16, NVIM_INPUT, vec![Value::from("u")]).into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws2.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { flushed: true }) =
                    decode_rpc_frame(&bytes, &mut editor2)
                {
                    if !grid_contains_text(&editor2, "unsaved_step_2")
                        && grid_contains_text(&editor2, "unsaved_step_1")
                    {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("undo after re-attach should revert only the last edit");

    let _ = ws2.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn settings_api_defaults_persists_across_reload_and_rejects_invalid_inputs() {
    let config_root = TempDir::new().unwrap();
    let config_path = config_root.path().join("nested").join("settings.json");
    let workspace_dir = TempDir::new().unwrap();
    let other_file = config_root.path().join("not_a_dir.txt");
    std::fs::write(&other_file, "hello").unwrap();

    // 1. Missing config file falls back to defaults
    let (base_url, state, handle) = spawn_test_server_with_config(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        None,
        config_path.clone(),
    )
    .await;

    let client = reqwest::Client::new();
    let settings_url = format!("{base_url}{SETTINGS_ROUTE}");

    let get_resp = client.get(&settings_url).send().await.unwrap();
    assert_eq!(get_resp.status(), 200);
    let initial: ServerSettings = get_resp.json().await.unwrap();
    assert_eq!(initial.ephemeral_ttl_secs, DEFAULT_EPHEMERAL_TTL_SECS);
    assert!(!initial.default_base_dir.is_empty());

    // 2. PUT valid settings persists atomically (creating parent dir) and updates GET
    let updated_payload = ServerSettings {
        default_base_dir: workspace_dir.path().to_string_lossy().into_owned(),
        ephemeral_ttl_secs: 420,
    };
    let put_resp = client
        .put(&settings_url)
        .json(&updated_payload)
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status(), 200);
    let saved: ServerSettings = put_resp.json().await.unwrap();
    assert_eq!(saved, updated_payload);
    assert!(config_path.exists(), "config file should be persisted on disk");

    let live_after_save: ServerSettings = client
        .get(&settings_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(live_after_save, updated_payload);

    // 3. Invalid inputs return 400 Bad Request and leave live state & disk unchanged
    let invalid_cases = vec![
        serde_json::json!({
            "default_base_dir": workspace_dir.path().to_string_lossy(),
            "ephemeral_ttl_secs": 0,
        }),
        serde_json::json!({
            "default_base_dir": config_root.path().join("does-not-exist").to_string_lossy(),
            "ephemeral_ttl_secs": 300,
        }),
        serde_json::json!({
            "default_base_dir": other_file.to_string_lossy(),
            "ephemeral_ttl_secs": 300,
        }),
        serde_json::json!({
            "default_base_dir": "   ",
            "ephemeral_ttl_secs": 300,
        }),
        serde_json::json!({
            "default_base_dir": workspace_dir.path().to_string_lossy(),
            "ephemeral_ttl_secs": -10,
        }),
    ];

    for bad_body in invalid_cases {
        let bad_resp = client
            .put(&settings_url)
            .json(&bad_body)
            .send()
            .await
            .unwrap();
        assert_eq!(
            bad_resp.status(),
            400,
            "expected 400 Bad Request for payload: {bad_body}"
        );
        let err_json: serde_json::Value = bad_resp.json().await.unwrap();
        assert!(
            err_json["error"].as_str().is_some_and(|s| !s.is_empty()),
            "expected descriptive error message in {err_json}"
        );
    }

    let after_invalid: ServerSettings = client
        .get(&settings_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_invalid, updated_payload);

    // Shut down first server instance and start a new one against the same config file
    state.sessions.shutdown_all().await;
    handle.abort();

    let (base_url_2, state_2, handle_2) = spawn_test_server_with_config(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        None,
        config_path,
    )
    .await;

    let reloaded: ServerSettings = client
        .get(format!("{base_url_2}{SETTINGS_ROUTE}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reloaded, updated_payload);

    state_2.sessions.shutdown_all().await;
    handle_2.abort();
}

#[test]
fn settings_store_fails_fast_on_malformed_or_invalid_existing_config() {
    let dir = TempDir::new().unwrap();

    let malformed_path = dir.path().join("malformed.json");
    std::fs::write(&malformed_path, "{ not valid json").unwrap();
    assert!(SettingsStore::load_or_default(&malformed_path).is_err());

    let invalid_path = dir.path().join("invalid.json");
    std::fs::write(
        &invalid_path,
        r#"{"default_base_dir": "/tmp", "ephemeral_ttl_secs": 0}"#,
    )
    .unwrap();
    assert!(SettingsStore::load_or_default(&invalid_path).is_err());
}
