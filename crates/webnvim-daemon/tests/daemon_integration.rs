use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use rmpv::Value;
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use webnvim_daemon::rpc_bridge::{
    HeartbeatConfig, decode_rpc_notification, decode_rpc_request, decode_rpc_response,
    encode_rpc_request, encode_rpc_response,
};
use webnvim_daemon::session::{NvimSessionConfig, ReaperConfig};
use webnvim_daemon::settings::SettingsStore;
use webnvim_daemon::{build_router, AppState};
use webnvim_protocol::{
    BUF_SYNC_ACTION_DETACH, BUF_SYNC_ACTION_LINES, BUF_SYNC_ACTION_RESYNC,
    BUF_SYNC_ACTION_SNAPSHOT, CreateSessionRequest, DEFAULT_COLS, DEFAULT_EPHEMERAL_TTL_SECS,
    DEFAULT_ROWS, FILES_ROUTE, FILES_SEARCH_ROUTE, FileEntryKind, FileListResponse,
    FileSearchResponse, IMAGE_ACTION_CLEAR, IMAGE_ACTION_PLACE, IMAGE_ACTION_SYNC,
    IMAGE_ACTION_UPDATE, IMAGES_ROUTE, NOTIFY_BUF_SYNC, NOTIFY_CLIPBOARD_SET, NOTIFY_IMAGE,
    NOTIFY_SPLIT_ZOOM, NVIM_COMMAND, NVIM_EVAL, NVIM_EXEC_LUA, NVIM_INPUT, NVIM_INPUT_MOUSE,
    NVIM_UI_ATTACH, NVIM_UI_TRY_RESIZE, OpenInSessionRequest, PREVIEW_ASSET_ROUTE,
    PREVIEW_CONTENT_ROUTE, PREVIEW_EVENT_CHANGE, PREVIEW_EVENT_SAVE, PREVIEW_EVENTS_ROUTE,
    PREVIEW_PAGE_PREFIX, REQUEST_CLIPBOARD_GET, SESSIONS_ROUTE, SETTINGS_ROUTE, ServerSettings,
    SessionBuffersResponse, SessionInfo, SessionMode, UpdateSessionRequest, WEBNVIM_ENV_VAR,
    WS_SESSION_PREFIX,
};
use webnvim_wasm::decoder::{FrameKind, decode_rpc_frame};
use webnvim_wasm::grid::EditorState;

type WsStream = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

#[derive(Default)]
struct TestServerOptions {
    nvim_config: NvimSessionConfig,
    static_dir: Option<PathBuf>,
    config_path: Option<PathBuf>,
    heartbeat: Option<HeartbeatConfig>,
    reaper: Option<ReaperConfig>,
    initial_settings: Option<ServerSettings>,
}

async fn spawn_test_server_with_options(
    opts: TestServerOptions,
) -> (String, AppState, tokio::task::JoinHandle<()>, Option<TempDir>) {
    let (config_dir, config_path) = match opts.config_path {
        Some(path) => (None, path),
        None => {
            let dir = TempDir::new().unwrap();
            let path = dir.path().join("settings.json");
            (Some(dir), path)
        }
    };
    let settings = Arc::new(
        SettingsStore::load_or_default(config_path).expect("load settings store for test"),
    );
    if let Some(initial) = opts.initial_settings {
        settings
            .update(initial)
            .await
            .expect("apply initial test server settings");
    }
    let mut state = AppState::new_with_reaper(
        opts.nvim_config,
        opts.static_dir,
        settings,
        opts.reaper.unwrap_or_default(),
    )
    .await
    .expect("start AppState with real nvim");
    if let Some(heartbeat) = opts.heartbeat {
        state = state.with_heartbeat(heartbeat);
    }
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

async fn spawn_test_server_with_config(
    nvim_config: NvimSessionConfig,
    static_dir: Option<PathBuf>,
    config_path: PathBuf,
) -> (String, AppState, tokio::task::JoinHandle<()>) {
    let (url, state, handle, _) = spawn_test_server_with_options(TestServerOptions {
        nvim_config,
        static_dir,
        config_path: Some(config_path),
        ..Default::default()
    })
    .await;
    (url, state, handle)
}

async fn spawn_test_server(
    nvim_config: NvimSessionConfig,
    static_dir: Option<PathBuf>,
) -> (String, AppState, tokio::task::JoinHandle<()>, TempDir) {
    let (url, state, handle, config_dir) = spawn_test_server_with_options(TestServerOptions {
        nvim_config,
        static_dir,
        ..Default::default()
    })
    .await;
    (url, state, handle, config_dir.unwrap())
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
async fn serves_pwa_manifest_and_icons_with_proper_mime_types_and_no_spa_fallback() {
    let public_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../web/public");
    let static_dir = TempDir::new().unwrap();
    std::fs::write(
        static_dir.path().join("index.html"),
        "<html><body>webnvim-spa</body></html>",
    )
    .unwrap();

    // Copy web/public PWA assets into temp static_dir
    let manifest_src = public_dir.join("manifest.webmanifest");
    let manifest_bytes = std::fs::read(&manifest_src)
        .unwrap_or_else(|e| panic!("missing {}: {e}", manifest_src.display()));
    std::fs::write(static_dir.path().join("manifest.webmanifest"), &manifest_bytes).unwrap();

    let icons_dst = static_dir.path().join("icons");
    std::fs::create_dir_all(&icons_dst).unwrap();
    for entry in std::fs::read_dir(public_dir.join("icons")).expect("read web/public/icons") {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            std::fs::copy(entry.path(), icons_dst.join(entry.file_name())).unwrap();
        }
    }

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        Some(static_dir.path().to_path_buf()),
    )
    .await;

    let client = reqwest::Client::new();

    // 1. /manifest.webmanifest returns 200 with application/manifest+json
    let manifest_resp = client
        .get(format!("{base_url}/manifest.webmanifest"))
        .send()
        .await
        .unwrap();
    assert_eq!(manifest_resp.status(), 200);
    let manifest_ct = manifest_resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        manifest_ct.starts_with("application/manifest+json"),
        "expected application/manifest+json, got {manifest_ct:?}"
    );

    let manifest: serde_json::Value = manifest_resp.json().await.unwrap();
    assert_eq!(manifest["short_name"], "webnvim");
    assert_eq!(manifest["start_url"], "/");
    assert_eq!(manifest["scope"], "/");
    assert_eq!(manifest["display"], "standalone");
    let icons = manifest["icons"].as_array().expect("manifest.icons array");
    assert!(
        icons.iter().any(|i| i["sizes"] == "192x192" && i["type"] == "image/png"),
        "manifest must declare 192x192 PNG icon"
    );
    assert!(
        icons.iter().any(|i| i["sizes"] == "512x512" && i["type"] == "image/png"),
        "manifest must declare 512x512 PNG icon"
    );

    // 2. Every icon in manifest + apple-touch-icon.png returns 200 with image/* Content-Type
    let mut icon_paths: Vec<String> = icons
        .iter()
        .filter_map(|i| i["src"].as_str().map(ToOwned::to_owned))
        .collect();
    if !icon_paths.iter().any(|p| p.contains("apple-touch-icon")) {
        icon_paths.push("/icons/apple-touch-icon.png".to_string());
    }
    for icon_path in icon_paths {
        let resp = client
            .get(format!("{base_url}{icon_path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "icon {icon_path} should return 200");
        let ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        assert!(
            ct.starts_with("image/"),
            "icon {icon_path} should have image/* Content-Type, got {ct:?}"
        );
        let bytes = resp.bytes().await.unwrap();
        assert!(!bytes.is_empty(), "icon {icon_path} must not be empty");
        if icon_path.ends_with(".png") {
            assert_eq!(
                &bytes[..8],
                b"\x89PNG\r\n\x1a\n",
                "icon {icon_path} must be valid PNG"
            );
        }
    }

    // 3. Missing icon does NOT fall back to index.html; SPA route /settings still does
    let missing_icon = client
        .get(format!("{base_url}/icons/nonexistent.png"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_icon.status(), 404);

    let spa_route = client
        .get(format!("{base_url}/settings"))
        .send()
        .await
        .unwrap();
    assert_eq!(spa_route.status(), 200);
    assert!(spa_route.text().await.unwrap().contains("webnvim-spa"));

    state.sessions.shutdown_all().await;
    handle.abort();

    // 4. Missing /manifest.webmanifest returns 404 rather than falling back to index.html
    let bare_dir = TempDir::new().unwrap();
    std::fs::write(bare_dir.path().join("index.html"), "<html>bare</html>").unwrap();
    let (bare_url, bare_state, bare_handle, _bare_cfg) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        Some(bare_dir.path().to_path_buf()),
    )
    .await;
    let missing_manifest = client
        .get(format!("{bare_url}/manifest.webmanifest"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_manifest.status(), 404);

    bare_state.sessions.shutdown_all().await;
    bare_handle.abort();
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
                if let Some((1, err, res)) = decode_rpc_response(&bytes) {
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
    let mut editor = attach_ui_with(&mut ws, 1, 80, 24, false, |ed| {
        ed.root_grid().row_text(0).contains("initial")
    })
    .await;

    assert!(editor.root_grid().row_text(0).contains("initial"));
    assert_eq!(editor.root_grid().cols, 80);
    assert_eq!(editor.root_grid().rows, 24);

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
                    if editor.root_grid().row_text(1).contains("edited from webnvim") {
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
                    if editor.root_grid().cols == 100 && editor.root_grid().rows == 32 {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("timeout waiting for grid_resize 100x32");

    assert_eq!(editor.root_grid().cols, 100);
    assert_eq!(editor.root_grid().rows, 32);

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

async fn spawn_test_server_with_heartbeat(
    nvim_config: NvimSessionConfig,
    heartbeat: HeartbeatConfig,
) -> (String, AppState, tokio::task::JoinHandle<()>, TempDir) {
    let (url, state, handle, config_dir) = spawn_test_server_with_options(TestServerOptions {
        nvim_config,
        heartbeat: Some(heartbeat),
        ..Default::default()
    })
    .await;
    (url, state, handle, config_dir.unwrap())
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
                if let Some((id, err, res)) = decode_rpc_response(&bytes) {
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
    (0..editor.root_grid().rows).any(|r| editor.root_grid().row_text(r).contains(needle))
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
    let mut editor1 =
        attach_ui_with(&mut ws1, 1, 80, 24, false, |ed| grid_contains_text(ed, "base line"))
            .await;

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
    let mut editor2 = attach_ui_with(&mut ws2, 12, 80, 24, false, |ed| {
        grid_contains_text(ed, "term_alive_xyz") && grid_contains_text(ed, "unsaved_step_2")
    })
    .await;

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

fn map_lookup<'a>(val: &'a Value, key: &str) -> Option<&'a Value> {
    let entries = val.as_map()?;
    entries
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .map(|(_, v)| v)
}

#[tokio::test]
async fn auto_injects_lua_runtime_and_webnvim_env_in_clean_and_custom_init_sessions() {
    // 1. Clean session automatically injects WEBNVIM=1, rtp entry, and clipboard provider
    let (base_url_clean, state_clean, handle_clean, _cfg_clean) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url_clean = format!("{}/ws", base_url_clean.replace("http://", "ws://"));
    let (mut ws_clean, _) = connect_async(&ws_url_clean).await.expect("connect ws clean");

    assert_eq!(
        eval_nvim(&mut ws_clean, 1, &format!("${WEBNVIM_ENV_VAR}")).await.as_str(),
        Some("1")
    );
    assert_eq!(
        eval_nvim(&mut ws_clean, 2, "get(g:, 'loaded_webnvim', 0)").await.as_i64(),
        Some(1)
    );
    assert_eq!(
        eval_nvim(&mut ws_clean, 3, "get(get(g:, 'clipboard', {}), 'name', '')")
            .await
            .as_str(),
        Some("webnvim-clipboard")
    );
    let found_plugin = eval_nvim(
        &mut ws_clean,
        4,
        "len(nvim_get_runtime_file('plugin/webnvim.lua', v:true))",
    )
    .await;
    assert!(
        found_plugin.as_u64().unwrap_or(0) >= 1,
        "expected managed runtime plugin/webnvim.lua on &runtimepath, got {found_plugin:?}"
    );

    let _ = ws_clean.close(None).await;
    state_clean.sessions.shutdown_all().await;
    handle_clean.abort();

    // 2. Custom init.lua via isolated XDG_CONFIG_HOME sees WEBNVIM=1 and gets default clipboard
    let xdg_default = TempDir::new().unwrap();
    let nvim_dir_default = xdg_default.path().join("nvim");
    std::fs::create_dir_all(&nvim_dir_default).unwrap();
    let init_default_content = concat!(
        "vim.g.saw_webnvim_in_init = vim.env.WEBNVIM\n",
        "vim.g.saw_lua_module = (pcall(require, 'webnvim') and 1 or 0)\n",
    );
    let init_default_path = nvim_dir_default.join("init.lua");
    std::fs::write(&init_default_path, init_default_content).unwrap();

    let (base_url_xdg, state_xdg, handle_xdg, _cfg_xdg) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: false,
            xdg_config_home: Some(xdg_default.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url_xdg = format!("{}/ws", base_url_xdg.replace("http://", "ws://"));
    let (mut ws_xdg, _) = connect_async(&ws_url_xdg).await.expect("connect ws xdg");
    assert_eq!(
        eval_nvim(&mut ws_xdg, 10, "g:saw_webnvim_in_init").await.as_str(),
        Some("1")
    );
    assert_eq!(
        eval_nvim(&mut ws_xdg, 11, "g:saw_lua_module").await.as_i64(),
        Some(1)
    );
    assert_eq!(
        eval_nvim(&mut ws_xdg, 12, "get(get(g:, 'clipboard', {}), 'name', '')")
            .await
            .as_str(),
        Some("webnvim-clipboard")
    );
    assert_eq!(
        std::fs::read_to_string(&init_default_path).unwrap(),
        init_default_content,
        "user init.lua on disk must never be modified"
    );

    let _ = ws_xdg.close(None).await;
    state_xdg.sessions.shutdown_all().await;
    handle_xdg.abort();

    // 3. Custom init.lua overriding vim.g.clipboard is preserved without errors
    let xdg_override = TempDir::new().unwrap();
    let nvim_dir_override = xdg_override.path().join("nvim");
    std::fs::create_dir_all(&nvim_dir_override).unwrap();
    std::fs::write(
        nvim_dir_override.join("init.lua"),
        concat!(
            "if vim.env.WEBNVIM == '1' then\n",
            "  vim.g.clipboard = {\n",
            "    name = 'user-custom-clipboard',\n",
            "    copy = { ['+'] = function() end, ['*'] = function() end },\n",
            "    paste = { ['+'] = function() return {{}, 'v'} end, ['*'] = function() return {{}, 'v'} end },\n",
            "  }\n",
            "end\n",
        ),
    )
    .unwrap();

    let (base_url_ovr, state_ovr, handle_ovr, _cfg_ovr) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: false,
            xdg_config_home: Some(xdg_override.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url_ovr = format!("{}/ws", base_url_ovr.replace("http://", "ws://"));
    let (mut ws_ovr, _) = connect_async(&ws_url_ovr).await.expect("connect ws override");
    assert_eq!(
        eval_nvim(&mut ws_ovr, 20, "get(get(g:, 'clipboard', {}), 'name', '')")
            .await
            .as_str(),
        Some("user-custom-clipboard")
    );

    let _ = ws_ovr.close(None).await;
    state_ovr.sessions.shutdown_all().await;
    handle_ovr.abort();
}

#[tokio::test]
async fn reinjects_lua_runtime_when_init_lua_resets_rtp_like_lazy_nvim() {
    let xdg_dir = TempDir::new().unwrap();
    let nvim_dir = xdg_dir.path().join("nvim");
    std::fs::create_dir_all(&nvim_dir).unwrap();
    std::fs::write(
        nvim_dir.join("init.lua"),
        concat!(
            "vim.g.saw_lua_module_before_reset = (pcall(require, 'webnvim') and 1 or 0)\n",
            "vim.opt.rtp = { vim.env.VIMRUNTIME }\n",
            "vim.opt.clipboard = 'unnamedplus'\n",
        ),
    )
    .unwrap();

    let workdir = TempDir::new().unwrap();
    let target_file = workdir.path().join("lazy_clip.txt");
    std::fs::write(&target_file, "lazy clipboard line\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: false,
            xdg_config_home: Some(xdg_dir.path().to_path_buf()),
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(target_file),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    assert_eq!(
        eval_nvim(&mut ws, 1, "g:saw_lua_module_before_reset")
            .await
            .as_i64(),
        Some(1)
    );
    assert_eq!(
        eval_nvim(&mut ws, 2, "get(g:, 'loaded_webnvim', 0)")
            .await
            .as_i64(),
        Some(1)
    );
    assert_eq!(
        eval_nvim(&mut ws, 3, "get(get(g:, 'clipboard', {}), 'name', '')")
            .await
            .as_str(),
        Some("webnvim-clipboard")
    );
    let found_plugin = eval_nvim(
        &mut ws,
        4,
        "len(nvim_get_runtime_file('plugin/webnvim.lua', v:true))",
    )
    .await;
    assert!(
        found_plugin.as_u64().unwrap_or(0) >= 1,
        "expected managed runtime plugin/webnvim.lua on &runtimepath after rtp reset, got {found_plugin:?}"
    );

    let mut editor = attach_ui_with(&mut ws, 5, 80, 24, false, |ed| {
        grid_contains_text(ed, "lazy clipboard line")
    })
    .await;

    ws.send(Message::Binary(
        encode_rpc_request(6, NVIM_INPUT, vec![Value::from("\"+yy")]).into(),
    ))
    .await
    .unwrap();

    let payload = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                let _ = decode_rpc_frame(&bytes, &mut editor);
                if let Some(payload) = decode_rpc_notification(&bytes, NOTIFY_CLIPBOARD_SET) {
                    return payload;
                }
            }
        }
        panic!("ws closed before NOTIFY_CLIPBOARD_SET");
    })
    .await
    .expect("timeout waiting for NOTIFY_CLIPBOARD_SET after rtp reset");

    assert_eq!(
        map_lookup(&payload, "register").and_then(|v| v.as_str()),
        Some("+")
    );
    let lines: Vec<&str> = map_lookup(&payload, "lines")
        .and_then(|v| v.as_array())
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(lines, vec!["lazy clipboard line", ""]);

    let errmsg = eval_nvim(&mut ws, 7, "v:errmsg").await;
    assert_eq!(errmsg.as_str(), Some(""));
    let messages = eval_nvim(&mut ws, 8, "execute('messages')").await;
    let messages_str = messages.as_str().unwrap_or_default();
    assert!(
        !messages_str.contains("clipboard: No provider"),
        "unexpected clipboard error in messages: {messages_str:?}"
    );

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn clipboard_yank_and_paste_roundtrip_plus_timeout_safety() {
    let workdir = TempDir::new().unwrap();
    let target_file = workdir.path().join("clip.txt");
    std::fs::write(&target_file, "hello clipboard\nsecond line\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(target_file),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    // Verify pasting before UI attach does not hang and returns safely
    ws.send(Message::Binary(
        encode_rpc_request(1, NVIM_INPUT, vec![Value::from("\"+p")]).into(),
    ))
    .await
    .unwrap();
    assert_eq!(eval_nvim(&mut ws, 2, "1 + 1").await.as_i64(), Some(2));

    // Attach UI
    let mut editor = attach_ui_with(&mut ws, 3, 80, 24, false, |ed| {
        grid_contains_text(ed, "hello clipboard")
    })
    .await;

    // 1. Yank linewise to + register -> NOTIFY_CLIPBOARD_SET
    ws.send(Message::Binary(
        encode_rpc_request(4, NVIM_INPUT, vec![Value::from("\"+yy")]).into(),
    ))
    .await
    .unwrap();

    let plus_payload = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                let _ = decode_rpc_frame(&bytes, &mut editor);
                if let Some(payload) = decode_rpc_notification(&bytes, NOTIFY_CLIPBOARD_SET) {
                    return payload;
                }
            }
        }
        panic!("ws closed before clipboard_set +");
    })
    .await
    .expect("timeout waiting for NOTIFY_CLIPBOARD_SET (+)");

    assert_eq!(
        map_lookup(&plus_payload, "register").and_then(|v| v.as_str()),
        Some("+")
    );
    assert_eq!(
        map_lookup(&plus_payload, "regtype").and_then(|v| v.as_str()),
        Some("V")
    );
    let plus_lines: Vec<&str> = map_lookup(&plus_payload, "lines")
        .and_then(|v| v.as_array())
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(plus_lines, vec!["hello clipboard", ""]);

    // 2. Yank charwise to * register -> NOTIFY_CLIPBOARD_SET
    ws.send(Message::Binary(
        encode_rpc_request(5, NVIM_INPUT, vec![Value::from("\"*yiw")]).into(),
    ))
    .await
    .unwrap();

    let star_payload = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                let _ = decode_rpc_frame(&bytes, &mut editor);
                if let Some(payload) = decode_rpc_notification(&bytes, NOTIFY_CLIPBOARD_SET) {
                    return payload;
                }
            }
        }
        panic!("ws closed before clipboard_set *");
    })
    .await
    .expect("timeout waiting for NOTIFY_CLIPBOARD_SET (*)");

    assert_eq!(
        map_lookup(&star_payload, "register").and_then(|v| v.as_str()),
        Some("*")
    );
    assert_eq!(
        map_lookup(&star_payload, "regtype").and_then(|v| v.as_str()),
        Some("v")
    );
    let star_lines: Vec<&str> = map_lookup(&star_payload, "lines")
        .and_then(|v| v.as_array())
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(star_lines, vec!["hello"]);

    // 3. Paste from + register -> REQUEST_CLIPBOARD_GET -> respond with [lines, regtype]
    ws.send(Message::Binary(
        encode_rpc_request(6, NVIM_INPUT, vec![Value::from("\"+p")]).into(),
    ))
    .await
    .unwrap();

    let (get_plus_msgid, get_plus_param) = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                let _ = decode_rpc_frame(&bytes, &mut editor);
                if let Some((msgid, method, params)) = decode_rpc_request(&bytes) {
                    if method == REQUEST_CLIPBOARD_GET {
                        let param = params.into_iter().next().unwrap();
                        return (msgid, param);
                    }
                }
            }
        }
        panic!("ws closed before clipboard_get +");
    })
    .await
    .expect("timeout waiting for REQUEST_CLIPBOARD_GET (+)");

    assert_eq!(
        map_lookup(&get_plus_param, "register").and_then(|v| v.as_str()),
        Some("+")
    );

    let resp = encode_rpc_response(
        get_plus_msgid,
        Value::Nil,
        Value::Array(vec![
            Value::Array(vec![Value::from("pasted from os"), Value::from("")]),
            Value::from("V"),
        ]),
    );
    ws.send(Message::Binary(resp.into())).await.unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { flushed: true }) =
                    decode_rpc_frame(&bytes, &mut editor)
                {
                    if grid_contains_text(&editor, "pasted from os") {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("pasted text should appear on grid");

    // 4. Paste from * register with empty response -> does not hang
    ws.send(Message::Binary(
        encode_rpc_request(7, NVIM_INPUT, vec![Value::from("\"*p")]).into(),
    ))
    .await
    .unwrap();

    let (get_star_msgid, get_star_param) = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                let _ = decode_rpc_frame(&bytes, &mut editor);
                if let Some((msgid, method, params)) = decode_rpc_request(&bytes) {
                    if method == REQUEST_CLIPBOARD_GET {
                        let param = params.into_iter().next().unwrap();
                        return (msgid, param);
                    }
                }
            }
        }
        panic!("ws closed before clipboard_get *");
    })
    .await
    .expect("timeout waiting for REQUEST_CLIPBOARD_GET (*)");

    assert_eq!(
        map_lookup(&get_star_param, "register").and_then(|v| v.as_str()),
        Some("*")
    );

    let empty_resp = encode_rpc_response(
        get_star_msgid,
        Value::Nil,
        Value::Array(vec![Value::Array(vec![]), Value::from("v")]),
    );
    ws.send(Message::Binary(empty_resp.into())).await.unwrap();
    assert_eq!(eval_nvim(&mut ws, 8, "21 + 21").await.as_i64(), Some(42));

    // 5. Paste when client intentionally never responds -> daemon bridge timeout unblocks Neovim
    ws.send(Message::Binary(
        encode_rpc_request(9, NVIM_INPUT, vec![Value::from("\"+p")]).into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some((_, method, _)) = decode_rpc_request(&bytes) {
                    if method == REQUEST_CLIPBOARD_GET {
                        return;
                    }
                }
            }
        }
        panic!("ws closed before unanswered clipboard_get");
    })
    .await
    .expect("expected clipboard_get request");

    // Do NOT send any RPC_RESPONSE; Neovim must still unblock and answer nvim_eval within 6s
    assert_eq!(eval_nvim(&mut ws, 10, "40 + 2").await.as_i64(), Some(42));

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn sessions_api_and_session_ws_route_handle_default_and_unknown_sessions() {
    let workdir = TempDir::new().unwrap();
    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let client = reqwest::Client::new();
    let health: serde_json::Value = client
        .get(format!("{base_url}/api/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let expected_pid = health["nvim_pid"].as_u64().unwrap() as u32;

    let sessions_resp = client
        .get(format!("{base_url}{SESSIONS_ROUTE}"))
        .send()
        .await
        .unwrap();
    assert_eq!(sessions_resp.status(), 200);
    let sessions: Vec<SessionInfo> = sessions_resp.json().await.unwrap();
    assert_eq!(sessions.len(), 1);
    let default_session = &sessions[0];
    assert_eq!(default_session.id, "default");
    assert_eq!(default_session.pid, Some(expected_pid));
    assert_eq!(default_session.cols, DEFAULT_COLS);
    assert_eq!(default_session.rows, DEFAULT_ROWS);
    assert_eq!(default_session.mode, SessionMode::Normal);
    assert!(!default_session.active);
    assert!(!default_session.pinned);

    // WS /ws/session/default bridges Msgpack-RPC to the default Neovim session
    let ws_base = base_url.replace("http://", "ws://");
    let (mut ws, _) = connect_async(format!("{ws_base}{WS_SESSION_PREFIX}/default"))
        .await
        .expect("connect /ws/session/default");
    let eval_res = eval_nvim(&mut ws, 1, "40 + 2").await;
    assert_eq!(eval_res.as_u64(), Some(42));
    let _ = ws.close(None).await;

    // WS /ws/session/<unknown> rejects upgrade with 404 Not Found
    let unknown_ws_url = format!("{ws_base}{WS_SESSION_PREFIX}/nonexistent-session");
    let err = connect_async(&unknown_ws_url)
        .await
        .expect_err("unknown session should reject websocket upgrade");
    match err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status().as_u16(), 404);
            if let Some(body) = resp.body() {
                let text = String::from_utf8_lossy(body);
                assert!(
                    text.contains("unknown session: nonexistent-session"),
                    "unexpected 404 body: {text}"
                );
            }
        }
        other => panic!("expected HTTP 404 rejection, got: {other:?}"),
    }

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn missing_static_dir_returns_404_fallback_while_api_remains_available() {
    let temp = TempDir::new().unwrap();
    let missing_static = temp.path().join("does-not-exist-dist");

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        Some(missing_static),
    )
    .await;

    let client = reqwest::Client::new();

    let root_resp = client.get(format!("{base_url}/")).send().await.unwrap();
    assert_eq!(root_resp.status(), 404);
    assert!(root_resp
        .text()
        .await
        .unwrap()
        .contains("webnvim frontend assets not found"));

    let nested_resp = client
        .get(format!("{base_url}/settings"))
        .send()
        .await
        .unwrap();
    assert_eq!(nested_resp.status(), 404);

    let health_resp = client
        .get(format!("{base_url}/api/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(health_resp.status(), 200);

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn attaches_with_ext_multigrid_and_routes_mouse_input_to_split() {
    let workdir = TempDir::new().unwrap();
    let target_file = workdir.path().join("split.txt");
    std::fs::write(&target_file, "row0_text\nrow1_text\nrow2_text\n").unwrap();

    let (base_url, state, handle, _settings_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(target_file),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    let mut editor = attach_ui_with(&mut ws, 1, 80, 24, true, |ed| {
        ed.composited_row_text_with_overlay(0, None)
            .contains("row0_text")
    })
    .await;

    ws.send(Message::Binary(
        encode_rpc_request(2, NVIM_COMMAND, vec![Value::from("vsplit")]).into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { flushed: true }) =
                    decode_rpc_frame(&bytes, &mut editor)
                {
                    let split_count = editor
                        .visible_layers()
                        .iter()
                        .filter(|l| l.kind == webnvim_wasm::grid::LayerKind::Split)
                        .count();
                    if split_count >= 2 {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("wait for vsplit layers");

    // Pick a split that does NOT currently hold cursor_grid and click row 2, col 3 inside it
    let target_split_grid = editor
        .visible_layers()
        .into_iter()
        .find(|l| l.kind == webnvim_wasm::grid::LayerKind::Split && l.grid_id != editor.cursor_grid)
        .expect("non-active split layer")
        .grid_id;

    ws.send(Message::Binary(
        encode_rpc_request(
            3,
            NVIM_INPUT_MOUSE,
            vec![
                Value::from("left"),
                Value::from("press"),
                Value::from(""),
                Value::from(target_split_grid),
                Value::from(2),
                Value::from(3),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();
    ws.send(Message::Binary(
        encode_rpc_request(
            4,
            NVIM_INPUT_MOUSE,
            vec![
                Value::from("left"),
                Value::from("release"),
                Value::from(""),
                Value::from(target_split_grid),
                Value::from(2),
                Value::from(3),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Ok(FrameKind::Redraw { flushed: true }) =
                    decode_rpc_frame(&bytes, &mut editor)
                {
                    if editor.cursor_grid == target_split_grid && editor.cursor_row == 2 {
                        break;
                    }
                }
            }
        }
    })
    .await
    .expect("wait for nvim_input_mouse to focus clicked split grid and move cursor");

    assert_eq!(editor.cursor_grid, target_split_grid);
    assert_eq!(editor.cursor_row, 2);

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

async fn spawn_test_server_with_reaper(
    nvim_config: NvimSessionConfig,
    reaper: ReaperConfig,
) -> (String, AppState, tokio::task::JoinHandle<()>, TempDir) {
    let (url, state, handle, config_dir) = spawn_test_server_with_options(TestServerOptions {
        nvim_config,
        reaper: Some(reaper),
        ..Default::default()
    })
    .await;
    (url, state, handle, config_dir.unwrap())
}

async fn send_ui_attach(
    ws: &mut WsStream,
    msgid: u64,
    cols: u16,
    rows: u16,
    ext_multigrid: bool,
) {
    let mut opts = vec![
        (Value::from("ext_linegrid"), Value::from(true)),
        (Value::from("rgb"), Value::from(true)),
    ];
    if ext_multigrid {
        opts.push((Value::from("ext_multigrid"), Value::from(true)));
    }
    ws.send(Message::Binary(
        encode_rpc_request(
            msgid,
            NVIM_UI_ATTACH,
            vec![Value::from(cols), Value::from(rows), Value::Map(opts)],
        )
        .into(),
    ))
    .await
    .unwrap();
}

async fn attach_ui_with(
    ws: &mut WsStream,
    msgid: u64,
    cols: u16,
    rows: u16,
    ext_multigrid: bool,
    mut ready: impl FnMut(&EditorState) -> bool,
) -> EditorState {
    send_ui_attach(ws, msgid, cols, rows, ext_multigrid).await;

    let mut editor = EditorState::default();
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut got_resp = false;
        let mut got_flush = false;
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                match decode_rpc_frame(&bytes, &mut editor) {
                    Ok(FrameKind::Response { msgid: id }) if id == msgid => got_resp = true,
                    Ok(FrameKind::Redraw { flushed: true }) if ready(&editor) => {
                        got_flush = true;
                    }
                    _ => {}
                }
                if got_resp && got_flush {
                    break;
                }
            }
        }
    })
    .await
    .expect("timeout waiting for initial attach flush");
    editor
}

async fn attach_ui(
    ws: &mut WsStream,
    msgid: u64,
    cols: u16,
    rows: u16,
) -> EditorState {
    attach_ui_with(ws, msgid, cols, rows, false, |_| true).await
}

#[tokio::test]
async fn multi_session_crud_and_isolated_ws_attachment() {
    let default_dir = TempDir::new().unwrap();
    let project_dir = TempDir::new().unwrap();
    let project_file = project_dir.path().join("app.txt");
    std::fs::write(&project_file, "project_file_marker\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server_with_options(TestServerOptions {
        nvim_config: NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(default_dir.path().to_path_buf()),
            ..Default::default()
        },
        initial_settings: Some(ServerSettings {
            default_base_dir: default_dir.path().to_string_lossy().into_owned(),
            ephemeral_ttl_secs: 1800,
        }),
        ..Default::default()
    })
    .await;

    let client = reqwest::Client::new();
    let sessions_url = format!("{base_url}{SESSIONS_ROUTE}");

    // 1. Initially lists default session
    let initial: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(initial.len(), 1);
    assert_eq!(initial[0].id, "default");
    assert!(!initial[0].active);
    assert!(!initial[0].pinned);
    assert!(!initial[0].dirty);
    assert!(initial[0].last_active_at > 0);

    // 2. Create session with custom cwd, title, and file
    let create_resp = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Project Alpha".to_string()),
            cwd: Some(project_dir.path().to_string_lossy().into_owned()),
            file: Some(project_file.to_string_lossy().into_owned()),
            pinned: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), 201);
    let created: SessionInfo = create_resp.json().await.unwrap();
    assert_ne!(created.id, "default");
    assert_eq!(created.title, "Project Alpha");
    assert_eq!(created.cwd, project_dir.path().to_string_lossy());
    assert!(!created.pinned);
    assert!(!created.active);
    assert!(!created.dirty);
    assert!(created.pid.is_some());
    assert_ne!(created.pid, initial[0].pid);

    // 3. Create session with omitted cwd -> defaults to ServerSettings.default_base_dir
    let default_cwd_resp = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Fallback Base".to_string()),
            cwd: None,
            file: None,
            pinned: Some(true),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(default_cwd_resp.status(), 201);
    let fallback_session: SessionInfo = default_cwd_resp.json().await.unwrap();
    assert_eq!(fallback_session.cwd, default_dir.path().to_string_lossy());
    assert!(fallback_session.pinned);

    // 4. Invalid cwd returns 400 Bad Request
    let missing_cwd = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: None,
            cwd: Some(
                project_dir
                    .path()
                    .join("nonexistent-subdir")
                    .to_string_lossy()
                    .into_owned(),
            ),
            file: None,
            pinned: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(missing_cwd.status(), 400);

    // 5. Connect WS to created session, verify isolated nvim process + active tracking
    let ws_url = format!(
        "{}{}/{}",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX,
        created.id
    );
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect session ws");
    let editor = attach_ui(&mut ws, 1, 90, 28).await;
    assert!(grid_contains_text(&editor, "project_file_marker"));
    assert_eq!(
        eval_nvim(&mut ws, 2, "getpid()").await.as_u64(),
        created.pid.map(u64::from)
    );

    let active_list: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let active_entry = active_list.iter().find(|s| s.id == created.id).unwrap();
    assert!(active_entry.active);
    assert_eq!(active_entry.cols, 90);
    assert_eq!(active_entry.rows, 28);

    // 6. Unknown WS session returns 404
    let unknown_ws_url = format!(
        "{}{}/does-not-exist",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX
    );
    let err = connect_async(&unknown_ws_url)
        .await
        .expect_err("unknown session ws should fail");
    let err_str = err.to_string();
    assert!(err_str.contains("404"), "expected 404 error, got: {err_str}");

    // 7. Disconnect WS detaches UI while keeping session alive
    let _ = ws.close(None).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let after_detach: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let detached_entry = after_detach.iter().find(|s| s.id == created.id).unwrap();
    assert!(!detached_entry.active);

    // 8. PATCH renames and pins session; rejects empty title and missing id
    let patch_resp = client
        .patch(format!("{sessions_url}/{}", created.id))
        .json(&UpdateSessionRequest {
            title: Some("Renamed Project".to_string()),
            pinned: Some(true),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(patch_resp.status(), 200);
    let patched: SessionInfo = patch_resp.json().await.unwrap();
    assert_eq!(patched.title, "Renamed Project");
    assert!(patched.pinned);

    let bad_patch = client
        .patch(format!("{sessions_url}/{}", created.id))
        .json(&UpdateSessionRequest {
            title: Some("   ".to_string()),
            pinned: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(bad_patch.status(), 400);

    let missing_patch = client
        .patch(format!("{sessions_url}/missing-id"))
        .json(&UpdateSessionRequest {
            title: Some("Nope".to_string()),
            pinned: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(missing_patch.status(), 404);

    // 9. DELETE kills session and subsequent WS/DELETE return 404
    let del_resp = client
        .delete(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap();
    assert!(
        del_resp.status() == 204 || del_resp.status() == 200,
        "unexpected delete status {}",
        del_resp.status()
    );
    let after_delete: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(after_delete.iter().all(|s| s.id != created.id));

    let missing_del = client
        .delete(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_del.status(), 404);

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn multi_session_independent_viewports_without_clamping() {
    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        None,
    )
    .await;

    let client = reqwest::Client::new();
    let sessions_url = format!("{base_url}{SESSIONS_ROUTE}");

    let desktop_session: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Desktop".to_string()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let mobile_session: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Mobile".to_string()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let ws_desktop_url = format!(
        "{}{}/{}",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX,
        desktop_session.id
    );
    let ws_mobile_url = format!(
        "{}{}/{}",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX,
        mobile_session.id
    );

    let (mut ws_desktop, _) = connect_async(&ws_desktop_url).await.unwrap();
    let (mut ws_mobile, _) = connect_async(&ws_mobile_url).await.unwrap();

    let desktop_editor = attach_ui(&mut ws_desktop, 1, 144, 46).await;
    let mobile_editor = attach_ui(&mut ws_mobile, 1, 42, 26).await;

    assert_eq!(desktop_editor.root_grid().cols, 144);
    assert_eq!(desktop_editor.root_grid().rows, 46);
    assert_eq!(mobile_editor.root_grid().cols, 42);
    assert_eq!(mobile_editor.root_grid().rows, 26);

    assert_eq!(eval_nvim(&mut ws_desktop, 2, "&columns").await.as_u64(), Some(144));
    assert_eq!(eval_nvim(&mut ws_desktop, 3, "&lines").await.as_u64(), Some(46));
    assert_eq!(eval_nvim(&mut ws_mobile, 2, "&columns").await.as_u64(), Some(42));
    assert_eq!(eval_nvim(&mut ws_mobile, 3, "&lines").await.as_u64(), Some(26));

    // Resize mobile only; desktop remains untouched
    ws_mobile
        .send(Message::Binary(
            encode_rpc_request(4, NVIM_UI_TRY_RESIZE, vec![Value::from(38), Value::from(20)])
                .into(),
        ))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(eval_nvim(&mut ws_desktop, 5, "&columns").await.as_u64(), Some(144));
    assert_eq!(eval_nvim(&mut ws_mobile, 5, "&columns").await.as_u64(), Some(38));

    let list: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let d_info = list.iter().find(|s| s.id == desktop_session.id).unwrap();
    let m_info = list.iter().find(|s| s.id == mobile_session.id).unwrap();
    assert_eq!((d_info.cols, d_info.rows), (144, 46));
    assert_eq!((m_info.cols, m_info.rows), (38, 20));

    let _ = ws_desktop.close(None).await;
    let _ = ws_mobile.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn ephemeral_ttl_reaps_clean_sessions_but_protects_dirty_and_pinned() {
    let workdir = TempDir::new().unwrap();
    let save_file = workdir.path().join("dirty.txt");
    std::fs::write(&save_file, "clean\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server_with_reaper(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        ReaperConfig {
            poll_interval: Duration::from_millis(25),
            ttl_override: Some(Duration::from_millis(250)),
        },
    )
    .await;

    let client = reqwest::Client::new();
    let sessions_url = format!("{base_url}{SESSIONS_ROUTE}");

    // 1. Create dirty_s and immediately mark it modified before spawning subsequent sessions
    let dirty_s: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Dirty Ephemeral".to_string()),
            file: Some(save_file.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let dirty_ws_url = format!(
        "{}{}/{}",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX,
        dirty_s.id
    );
    let (mut dirty_ws, _) = connect_async(&dirty_ws_url).await.unwrap();
    let _ = attach_ui(&mut dirty_ws, 1, 80, 24).await;
    dirty_ws
        .send(Message::Binary(
            encode_rpc_request(2, NVIM_INPUT, vec![Value::from("iunsaved_edit<Esc>")]).into(),
        ))
        .await
        .unwrap();
    assert_eq!(eval_nvim(&mut dirty_ws, 3, "&modified").await.as_u64(), Some(1));
    let _ = dirty_ws.close(None).await;

    // 2. Create attached_s and immediately attach WS across TTL window
    let attached_s: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Attached Ephemeral".to_string()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let attached_ws_url = format!(
        "{}{}/{}",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX,
        attached_s.id
    );
    let (mut attached_ws, _) = connect_async(&attached_ws_url).await.unwrap();
    let _ = attach_ui(&mut attached_ws, 1, 80, 24).await;

    // 3. Create pinned_s and clean_s
    let pinned_s: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Pinned Keep".to_string()),
            pinned: Some(true),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let clean_s: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Clean Ephemeral".to_string()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Wait past TTL + reaper ticks
    tokio::time::sleep(Duration::from_millis(380)).await;

    let after_ttl: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert!(
        after_ttl.iter().all(|s| s.id != clean_s.id),
        "clean disconnected ephemeral session should be reaped"
    );
    let dirty_entry = after_ttl
        .iter()
        .find(|s| s.id == dirty_s.id)
        .expect("dirty ephemeral session must not be reaped");
    assert!(dirty_entry.dirty, "dirty session must surface dirty: true");
    assert!(
        after_ttl.iter().any(|s| s.id == pinned_s.id),
        "pinned session must survive past TTL"
    );
    assert!(
        after_ttl.iter().any(|s| s.id == attached_s.id),
        "actively attached ephemeral session must survive past TTL"
    );

    // Detach attached_s and verify it reaps after TTL
    let _ = attached_ws.close(None).await;
    tokio::time::sleep(Duration::from_millis(380)).await;
    let after_detach_ttl: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        after_detach_ttl.iter().all(|s| s.id != attached_s.id),
        "formerly attached clean session should reap after detach + TTL"
    );

    // Save dirty_s via :w and detach -> should reap once clean
    let (mut dirty_ws2, _) = connect_async(&dirty_ws_url).await.unwrap();
    dirty_ws2
        .send(Message::Binary(
            encode_rpc_request(10, NVIM_COMMAND, vec![Value::from("w")]).into(),
        ))
        .await
        .unwrap();
    assert_eq!(eval_nvim(&mut dirty_ws2, 11, "&modified").await.as_u64(), Some(0));
    let _ = dirty_ws2.close(None).await;

    tokio::time::sleep(Duration::from_millis(380)).await;
    let after_save: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        after_save.iter().all(|s| s.id != dirty_s.id),
        "once saved and clean, session should reap after TTL"
    );

    // Unpin pinned_s -> should reap after TTL
    let unpin_resp = client
        .patch(format!("{sessions_url}/{}", pinned_s.id))
        .json(&UpdateSessionRequest {
            title: None,
            pinned: Some(false),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(unpin_resp.status(), 200);
    tokio::time::sleep(Duration::from_millis(380)).await;
    let after_unpin: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        after_unpin.iter().all(|s| s.id != pinned_s.id),
        "unpinned session should reap after TTL"
    );

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn reaper_respects_runtime_settings_ephemeral_ttl_secs() {
    let (base_url, state, handle, _config_dir) = spawn_test_server_with_reaper(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        ReaperConfig {
            poll_interval: Duration::from_millis(50),
            ttl_override: None,
        },
    )
    .await;

    let client = reqwest::Client::new();
    let sessions_url = format!("{base_url}{SESSIONS_ROUTE}");
    let settings_url = format!("{base_url}{SETTINGS_ROUTE}");

    let session: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Dynamic TTL".to_string()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Update settings to 1s TTL at runtime without restarting daemon
    let mut current: ServerSettings = client.get(&settings_url).send().await.unwrap().json().await.unwrap();
    current.ephemeral_ttl_secs = 1;
    let put_resp = client.put(&settings_url).json(&current).send().await.unwrap();
    assert_eq!(put_resp.status(), 200);

    // Still alive shortly after update (< 400ms)
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mid: Vec<SessionInfo> = client.get(&sessions_url).send().await.unwrap().json().await.unwrap();
    assert!(mid.iter().any(|s| s.id == session.id));

    // Reaped after 1s TTL passes
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let after: Vec<SessionInfo> = client.get(&sessions_url).send().await.unwrap().json().await.unwrap();
    assert!(
        after.iter().all(|s| s.id != session.id),
        "ephemeral session should be reaped using updated runtime ephemeral_ttl_secs=1"
    );

    state.sessions.shutdown_all().await;
    handle.abort();
}

async fn next_custom_notification(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    editor: &mut EditorState,
    method: &str,
) -> Value {
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                let _ = decode_rpc_frame(&bytes, editor);
                if let Some(payload) = decode_rpc_notification(&bytes, method) {
                    return payload;
                }
            }
        }
        panic!("ws closed before {method}");
    })
    .await
    .unwrap_or_else(|_| panic!("timeout waiting for {method}"))
}

async fn next_image_notification(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    editor: &mut EditorState,
) -> Value {
    next_custom_notification(ws, editor, NOTIFY_IMAGE).await
}

#[tokio::test]
async fn images_endpoint_serves_formats_caching_etag_and_rejects_traversal_and_escapes() {
    let workdir = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let assets = workdir.path().join("assets");
    std::fs::create_dir_all(&assets).unwrap();

    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    let webp_bytes = b"RIFF\x18\x00\x00\x00WEBPVP8 ";
    let jpg_bytes = b"\xff\xd8\xff\xe0\x00\x10JFIF";
    let svg_bytes = br#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>"#;

    std::fs::write(assets.join("a.png"), png_bytes).unwrap();
    std::fs::write(assets.join("b.webp"), webp_bytes).unwrap();
    std::fs::write(assets.join("c.jpg"), jpg_bytes).unwrap();
    std::fs::write(assets.join("d.svg"), svg_bytes).unwrap();
    std::fs::write(assets.join("notes.txt"), b"not-an-image").unwrap();
    std::fs::create_dir_all(assets.join("dir.png")).unwrap();

    let secret_outside = outside.path().join("secret.png");
    std::fs::write(&secret_outside, png_bytes).unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&secret_outside, assets.join("escape.png")).unwrap();
    }

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let client = reqwest::Client::new();

    for (rel, expected_mime, expected_body, expect_csp) in [
        ("assets/a.png", "image/png", png_bytes.as_slice(), false),
        ("assets/b.webp", "image/webp", webp_bytes.as_slice(), false),
        ("assets/c.jpg", "image/jpeg", jpg_bytes.as_slice(), false),
        ("assets/d.svg", "image/svg+xml", svg_bytes.as_slice(), true),
    ] {
        let url = format!("{base_url}{IMAGES_ROUTE}?path={rel}");
        let resp1 = client.get(&url).send().await.unwrap();
        assert_eq!(resp1.status(), 200, "GET {rel} should succeed");
        assert_eq!(
            resp1
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(expected_mime)
        );
        assert_eq!(
            resp1
                .headers()
                .get(reqwest::header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert!(resp1.headers().contains_key(reqwest::header::CACHE_CONTROL));
        assert_eq!(
            resp1
                .headers()
                .get("X-Webnvim-Cache")
                .and_then(|v| v.to_str().ok()),
            Some("MISS")
        );
        let etag = resp1
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .expect("ETag header")
            .to_string();
        if expect_csp {
            let csp = resp1
                .headers()
                .get(reqwest::header::CONTENT_SECURITY_POLICY)
                .and_then(|v| v.to_str().ok())
                .expect("SVG must include restrictive CSP");
            assert!(csp.contains("default-src 'none'"));
            assert!(csp.contains("sandbox"));
        } else {
            assert!(!resp1.headers().contains_key(reqwest::header::CONTENT_SECURITY_POLICY));
        }
        assert_eq!(resp1.bytes().await.unwrap().as_ref(), expected_body);

        // Conditional If-None-Match -> 304 Not Modified
        let resp304 = client
            .get(&url)
            .header(reqwest::header::IF_NONE_MATCH, &etag)
            .send()
            .await
            .unwrap();
        assert_eq!(resp304.status(), 304);
        assert_eq!(
            resp304
                .headers()
                .get(reqwest::header::ETAG)
                .and_then(|v| v.to_str().ok()),
            Some(etag.as_str())
        );
        assert_eq!(
            resp304
                .headers()
                .get(reqwest::header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("private, max-age=60, must-revalidate")
        );
        assert_eq!(
            resp304
                .headers()
                .get(reqwest::header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            resp304
                .headers()
                .get("X-Webnvim-Cache")
                .and_then(|v| v.to_str().ok()),
            Some("HIT")
        );
    }

    let missing_outside = outside.path().join("missing-outside.png");

    // Security rejections: traversal, absolute out-of-root (existing or nonexistent), symlink escape, non-image
    for bad_path in [
        "../secret.png",
        "assets/../../secret.png",
        &secret_outside.to_string_lossy(),
        &missing_outside.to_string_lossy(),
        "/nonexistent/outside.png",
        "/etc/passwd",
        "/etc/passwd/sub.png",
        "assets/notes.txt",
        "assets/dir.png",
        "assets/dir.png/",
        #[cfg(unix)]
        "assets/escape.png",
    ] {
        let resp = client
            .get(format!("{base_url}{IMAGES_ROUTE}"))
            .query(&[("path", bad_path)])
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            403,
            "expected 403 Forbidden for {bad_path}, got {}",
            resp.status()
        );
    }

    // Verify existing vs nonexistent unregistered out-of-workspace absolute paths produce identical 403 responses
    let resp_existing_outside = client
        .get(format!("{base_url}{IMAGES_ROUTE}"))
        .query(&[("path", secret_outside.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap();
    let resp_missing_outside = client
        .get(format!("{base_url}{IMAGES_ROUTE}"))
        .query(&[("path", "/nonexistent/outside.png")])
        .send()
        .await
        .unwrap();
    assert_eq!(resp_existing_outside.status(), 403);
    assert_eq!(resp_missing_outside.status(), 403);
    assert_eq!(
        resp_existing_outside.text().await.unwrap(),
        resp_missing_outside.text().await.unwrap(),
        "out-of-workspace 403 body must not distinguish existing vs nonexistent paths"
    );

    // Absolute path inside workspace still serves 200 OK (and hits the warm cache)
    let abs_inside_resp = client
        .get(format!("{base_url}{IMAGES_ROUTE}"))
        .query(&[("path", assets.join("a.png").to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap();
    assert_eq!(abs_inside_resp.status(), 200);
    assert_eq!(
        abs_inside_resp
            .headers()
            .get("X-Webnvim-Cache")
            .and_then(|v| v.to_str().ok()),
        Some("HIT")
    );
    let old_a_etag = abs_inside_resp
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .unwrap()
        .to_string();

    // Modifying the file invalidates ImageCache, returning 200 + fresh ETag + X-Webnvim-Cache: MISS
    let updated_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR-updated";
    std::fs::write(assets.join("a.png"), updated_png).unwrap();
    let invalidated_resp = client
        .get(format!("{base_url}{IMAGES_ROUTE}?path=assets/a.png"))
        .header(reqwest::header::IF_NONE_MATCH, &old_a_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(invalidated_resp.status(), 200);
    assert_eq!(
        invalidated_resp
            .headers()
            .get("X-Webnvim-Cache")
            .and_then(|v| v.to_str().ok()),
        Some("MISS")
    );
    assert_ne!(
        invalidated_resp
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok()),
        Some(old_a_etag.as_str())
    );
    assert_eq!(invalidated_resp.bytes().await.unwrap().as_ref(), updated_png);

    let missing = client
        .get(format!("{base_url}{IMAGES_ROUTE}?path=assets/missing.png"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 404);

    let missing_abs_inside = client
        .get(format!("{base_url}{IMAGES_ROUTE}"))
        .query(&[("path", assets.join("missing.png").to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap();
    assert_eq!(missing_abs_inside.status(), 404);

    let empty_path = client
        .get(format!("{base_url}{IMAGES_ROUTE}?path="))
        .send()
        .await
        .unwrap();
    assert_eq!(empty_path.status(), 400);

    let missing_params = client
        .get(format!("{base_url}{IMAGES_ROUTE}"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_params.status(), 400);

    let unknown_id = client
        .get(format!("{base_url}{IMAGES_ROUTE}?id=unknown"))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_id.status(), 404);

    let unknown_session = client
        .get(format!("{base_url}{IMAGES_ROUTE}?session=missing&path=assets/a.png"))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_session.status(), 404);

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn lua_image_api_adapters_temp_registration_and_teardown_autocmds() {
    let workdir = TempDir::new().unwrap();
    let temp_assets = TempDir::new().unwrap();
    let workspace_img = workdir.path().join("logo.png");
    let temp_diagram = temp_assets.path().join("diagram.svg");
    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    let svg_bytes = br#"<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><circle cx="6" cy="6" r="5" fill="blue"/></svg>"#;
    std::fs::write(&workspace_img, png_bytes).unwrap();
    std::fs::write(&temp_diagram, svg_bytes).unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let client = reqwest::Client::new();
    // Unregistered non-workspace temp diagram MUST be rejected initially
    let pre_resp = client
        .get(format!("{base_url}{IMAGES_ROUTE}"))
        .query(&[("path", temp_diagram.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap();
    assert_eq!(pre_resp.status(), 403);

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    let mut editor = attach_ui_with(&mut ws, 1, 80, 24, true, |_| true).await;

    // 1. Place non-workspace temp diagram via require("webnvim.image").place()
    let temp_escaped = temp_diagram.to_string_lossy().replace('\'', "''");
    let place_cmd = format!(
        "lua require('webnvim.image').place({{ id = 'diag1', path = '{temp_escaped}', row = 2, col = 3, width = 10, height = 5 }})"
    );
    ws.send(Message::Binary(
        encode_rpc_request(2, NVIM_COMMAND, vec![Value::from(place_cmd)]).into(),
    ))
    .await
    .unwrap();

    let place_payload = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&place_payload, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_PLACE)
    );
    assert_eq!(
        map_lookup(&place_payload, "image_id").and_then(|v| v.as_str()),
        Some("diag1")
    );
    assert_eq!(
        map_lookup(&place_payload, "row").and_then(|v| v.as_u64()),
        Some(2)
    );
    assert_eq!(
        map_lookup(&place_payload, "col").and_then(|v| v.as_u64()),
        Some(3)
    );

    // Now that the session placed the temp diagram, /api/images serves it with 200 + SVG CSP
    let registered_resp = client
        .get(format!("{base_url}{IMAGES_ROUTE}"))
        .query(&[("path", temp_diagram.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap();
    assert_eq!(registered_resp.status(), 200);
    assert_eq!(
        registered_resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/svg+xml")
    );
    assert!(registered_resp
        .headers()
        .contains_key(reqwest::header::CONTENT_SECURITY_POLICY));

    let registered_by_id = client
        .get(format!("{base_url}{IMAGES_ROUTE}?id=diag1"))
        .send()
        .await
        .unwrap();
    assert_eq!(registered_by_id.status(), 200);
    assert_eq!(registered_by_id.bytes().await.unwrap().as_ref(), svg_bytes);

    // 2. Update placement
    ws.send(Message::Binary(
        encode_rpc_request(
            3,
            NVIM_COMMAND,
            vec![Value::from(
                "lua require('webnvim.image').update('diag1', { row = 4, col = 6 })",
            )],
        )
        .into(),
    ))
    .await
    .unwrap();
    let update_payload = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&update_payload, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_UPDATE)
    );
    assert_eq!(
        map_lookup(&update_payload, "row").and_then(|v| v.as_u64()),
        Some(4)
    );

    // 3. Clear placement -> revokes temp asset registration
    ws.send(Message::Binary(
        encode_rpc_request(
            4,
            NVIM_COMMAND,
            vec![Value::from("lua require('webnvim.image').clear('diag1')")],
        )
        .into(),
    ))
    .await
    .unwrap();
    let clear_payload = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&clear_payload, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_CLEAR)
    );
    assert_eq!(
        map_lookup(&clear_payload, "image_id").and_then(|v| v.as_str()),
        Some("diag1")
    );

    let revoked_resp = client
        .get(format!("{base_url}{IMAGES_ROUTE}"))
        .query(&[("path", temp_diagram.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap();
    assert_eq!(revoked_resp.status(), 403);

    // 4. Adapter shims (image.nvim + snacks.image) + WinClosed / BufWinLeave autocmds
    let ws_img_escaped = workspace_img.to_string_lossy().replace('\'', "''");
    ws.send(Message::Binary(
        encode_rpc_request(
            5,
            NVIM_COMMAND,
            vec![Value::from(format!(
                "vsplit | lua local img = require('webnvim.image'); \
                 assert(img.adapters.image_nvim.is_supported()); \
                 assert(img.adapters.snacks_image.is_supported()); \
                 assert(img.adapters.snacks_image.supported()); \
                 assert(img.image_nvim.is_supported()); \
                 assert(img.snacks_image.is_supported()); \
                 assert(img.snacks_image.supported()); \
                 img.adapters.image_nvim.render({{ id = 'nvim_adp', path = '{ws_img_escaped}' }}, 1, 2, 8, 4)"
            ))],
        )
        .into(),
    ))
    .await
    .unwrap();
    let adp1 = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&adp1, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_PLACE)
    );
    assert_eq!(
        map_lookup(&adp1, "image_id").and_then(|v| v.as_str()),
        Some("nvim_adp")
    );

    // Closing split window automatically emits clear notification via WinClosed / BufWinLeave
    ws.send(Message::Binary(
        encode_rpc_request(6, NVIM_COMMAND, vec![Value::from("close")]).into(),
    ))
    .await
    .unwrap();
    let win_closed_clear = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&win_closed_clear, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_CLEAR)
    );
    assert_eq!(
        map_lookup(&win_closed_clear, "image_id").and_then(|v| v.as_str()),
        Some("nvim_adp")
    );

    // snacks.image adapter + buffer delete (:bd!)
    ws.send(Message::Binary(
        encode_rpc_request(
            7,
            NVIM_COMMAND,
            vec![Value::from(format!(
                "enew | lua require('webnvim.image').adapters.snacks_image.place({{ id = 'snacks1', file = '{ws_img_escaped}', pos = {{ 1, 2 }}, width = 6, height = 3 }})"
            ))],
        )
        .into(),
    ))
    .await
    .unwrap();
    let snacks_place = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&snacks_place, "image_id").and_then(|v| v.as_str()),
        Some("snacks1")
    );
    assert_eq!(
        map_lookup(&snacks_place, "row").and_then(|v| v.as_u64()),
        Some(0)
    );
    assert_eq!(
        map_lookup(&snacks_place, "col").and_then(|v| v.as_u64()),
        Some(2)
    );

    ws.send(Message::Binary(
        encode_rpc_request(8, NVIM_COMMAND, vec![Value::from("bdelete!")]).into(),
    ))
    .await
    .unwrap();
    let buf_clear = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&buf_clear, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_CLEAR)
    );
    assert_eq!(
        map_lookup(&buf_clear, "image_id").and_then(|v| v.as_str()),
        Some("snacks1")
    );

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();

    // 5. Verify vim.g.webnvim_image = false opt-out in isolated XDG_CONFIG_HOME
    let xdg_opt_out = TempDir::new().unwrap();
    let nvim_dir = xdg_opt_out.path().join("nvim");
    std::fs::create_dir_all(&nvim_dir).unwrap();
    std::fs::write(nvim_dir.join("init.lua"), "vim.g.webnvim_image = false\n").unwrap();

    let (opt_url, opt_state, opt_handle, _opt_cfg) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: false,
            xdg_config_home: Some(xdg_opt_out.path().to_path_buf()),
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;
    let opt_ws_url = format!("{}/ws", opt_url.replace("http://", "ws://"));
    let (mut opt_ws, _) = connect_async(&opt_ws_url).await.expect("connect opt-out ws");
    assert_eq!(
        eval_nvim(
            &mut opt_ws,
            1,
            "luaeval(\"require('webnvim.image').is_enabled()\")"
        )
        .await
        .as_bool(),
        Some(false)
    );
    assert_eq!(
        eval_nvim(
            &mut opt_ws,
            2,
            "luaeval(\"require('webnvim.image').place({ src = 'logo.png' }) == nil\")"
        )
        .await
        .as_bool(),
        Some(true)
    );

    let _ = opt_ws.close(None).await;
    opt_state.sessions.shutdown_all().await;
    opt_handle.abort();
}

#[tokio::test]
async fn get_session_item_returns_200_with_refreshed_state_and_404_when_missing_or_deleted() {
    let workdir = TempDir::new().unwrap();
    let target_file = workdir.path().join("item.txt");
    std::fs::write(&target_file, "hello item\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let client = reqwest::Client::new();
    let sessions_url = format!("{base_url}{SESSIONS_ROUTE}");

    // 1. GET /api/sessions/default returns 200 with SessionInfo
    let default_resp = client
        .get(format!("{sessions_url}/default"))
        .send()
        .await
        .unwrap();
    assert_eq!(default_resp.status(), 200);
    let default_info: SessionInfo = default_resp.json().await.unwrap();
    assert_eq!(default_info.id, "default");

    // 2. Create session, dirty its buffer, verify GET /api/sessions/{id} refreshes dirty state
    let created: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Item Probe".to_string()),
            cwd: Some(workdir.path().to_string_lossy().into_owned()),
            file: Some(target_file.to_string_lossy().into_owned()),
            pinned: None,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let ws_url = format!(
        "{}{}/{}",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX,
        created.id
    );
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();
    let _ = attach_ui(&mut ws, 1, 80, 24).await;
    ws.send(Message::Binary(
        encode_rpc_request(2, NVIM_INPUT, vec![Value::from("iunsaved<Esc>")]).into(),
    ))
    .await
    .unwrap();
    assert_eq!(eval_nvim(&mut ws, 3, "&modified").await.as_u64(), Some(1));
    let _ = ws.close(None).await;

    let item_resp = client
        .get(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap();
    assert_eq!(item_resp.status(), 200);
    let item_info: SessionInfo = item_resp.json().await.unwrap();
    assert_eq!(item_info.id, created.id);
    assert!(item_info.dirty, "GET /api/sessions/{{id}} should refresh dirty state");

    // 3. Unknown session returns 404 JSON error
    let missing_resp = client
        .get(format!("{sessions_url}/nonexistent-session-id"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_resp.status(), 404);
    let err_json: serde_json::Value = missing_resp.json().await.unwrap();
    assert!(
        err_json["error"]
            .as_str()
            .is_some_and(|s| s.contains("nonexistent-session-id")),
        "expected 404 error payload, got {err_json}"
    );

    // 4. Deleted session returns 404
    let del_resp = client
        .delete(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), 204);
    let after_del_resp = client
        .get(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap();
    assert_eq!(after_del_resp.status(), 404);

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn cd_away_and_back_to_initial_workdir_updates_session_info_cwd() {
    let workdir = TempDir::new().unwrap();
    let other_dir = TempDir::new().unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let client = reqwest::Client::new();
    let sessions_url = format!("{base_url}{SESSIONS_ROUTE}");
    let created: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Cwd Roundtrip".to_string()),
            cwd: Some(workdir.path().to_string_lossy().into_owned()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let initial_cwd = workdir.path().to_string_lossy().into_owned();
    assert_eq!(created.cwd, initial_cwd);

    let ws_url = format!(
        "{}{}/{}",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX,
        created.id
    );
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();

    // :cd away to other_dir
    let other_escaped = other_dir.path().to_string_lossy().replace('\'', "''");
    ws.send(Message::Binary(
        encode_rpc_request(
            1,
            NVIM_COMMAND,
            vec![Value::from(format!("cd {other_escaped}"))],
        )
        .into(),
    ))
    .await
    .unwrap();
    let _ = eval_nvim(&mut ws, 2, "getcwd()").await;

    let away_info: SessionInfo = client
        .get(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        std::fs::canonicalize(&away_info.cwd).unwrap(),
        std::fs::canonicalize(other_dir.path()).unwrap()
    );

    // :cd back to initial workdir -> SessionInfo.cwd must revert to initial_cwd
    let init_escaped = workdir.path().to_string_lossy().replace('\'', "''");
    ws.send(Message::Binary(
        encode_rpc_request(
            3,
            NVIM_COMMAND,
            vec![Value::from(format!("cd {init_escaped}"))],
        )
        .into(),
    ))
    .await
    .unwrap();
    let _ = eval_nvim(&mut ws, 4, "getcwd()").await;

    let back_info: SessionInfo = client
        .get(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        back_info.cwd, initial_cwd,
        "cwd should revert to initial workdir instead of staying stuck on {}",
        away_info.cwd
    );

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn list_sessions_probes_concurrently_without_head_of_line_blocking_and_preserves_order() {
    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        None,
    )
    .await;

    let client = reqwest::Client::new();
    let sessions_url = format!("{base_url}{SESSIONS_ROUTE}");

    let mut created_ids = Vec::new();
    for idx in 1..=4 {
        let info: SessionInfo = client
            .post(&sessions_url)
            .json(&CreateSessionRequest {
                title: Some(format!("Session {idx}")),
                ..Default::default()
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        created_ids.push(info.id);
    }

    // Block the first 3 created sessions with `:sleep 2` so each probe hits PROBE_TIMEOUT (500ms).
    let ws_base = base_url.replace("http://", "ws://");
    let mut blocked_sockets = Vec::new();
    for id in &created_ids[0..3] {
        let (mut ws, _) = connect_async(format!("{ws_base}{WS_SESSION_PREFIX}/{id}"))
            .await
            .unwrap();
        ws.send(Message::Binary(
            encode_rpc_request(1, NVIM_COMMAND, vec![Value::from("sleep 2")]).into(),
        ))
        .await
        .unwrap();
        blocked_sockets.push(ws);
    }
    // Give the blocked nvim processes a moment to enter `:sleep 2`.
    tokio::time::sleep(Duration::from_millis(80)).await;

    // Mark session 4 dirty so we verify its probe still completes alongside the blocked ones.
    let (mut ws4, _) = connect_async(format!("{ws_base}{WS_SESSION_PREFIX}/{}", created_ids[3]))
        .await
        .unwrap();
    ws4.send(Message::Binary(
        encode_rpc_request(1, NVIM_INPUT, vec![Value::from("iconcurrent<Esc>")]).into(),
    ))
    .await
    .unwrap();
    assert_eq!(eval_nvim(&mut ws4, 2, "&modified").await.as_u64(), Some(1));

    let started = tokio::time::Instant::now();
    let listed: Vec<SessionInfo> = client
        .get(&sessions_url)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let elapsed = started.elapsed();

    // Sequential probing across 3 blocked sessions would take >= 3 * 500ms = 1500ms.
    assert!(
        elapsed < Duration::from_millis(1200),
        "expected concurrent probing (< 1200ms) across 3 blocked sessions, took {elapsed:?}"
    );

    let expected_order = vec![
        "default".to_string(),
        created_ids[0].clone(),
        created_ids[1].clone(),
        created_ids[2].clone(),
        created_ids[3].clone(),
    ];
    let actual_order: Vec<String> = listed.iter().map(|s| s.id.clone()).collect();
    assert_eq!(actual_order, expected_order);
    assert!(listed[4].dirty, "session 4 state should still be probed");

    for mut ws in blocked_sockets {
        let _ = ws.close(None).await;
    }
    let _ = ws4.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn multi_client_ws_attach_refcounting_keeps_ephemeral_session_alive_until_last_detach() {
    let (base_url, state, handle, _config_dir) = spawn_test_server_with_reaper(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        ReaperConfig {
            poll_interval: Duration::from_millis(25),
            ttl_override: Some(Duration::from_millis(250)),
        },
    )
    .await;

    let client = reqwest::Client::new();
    let sessions_url = format!("{base_url}{SESSIONS_ROUTE}");
    let created: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Multi Client".to_string()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let ws_url = format!(
        "{}{}/{}",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX,
        created.id
    );
    let (mut ws1, _) = connect_async(&ws_url).await.unwrap();
    let (mut ws2, _) = connect_async(&ws_url).await.unwrap();
    let _ = attach_ui(&mut ws1, 1, 80, 24).await;
    assert_eq!(eval_nvim(&mut ws2, 1, "1 + 1").await.as_u64(), Some(2));

    let both_resp: SessionInfo = client
        .get(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(both_resp.active);

    // Close first client and wait past TTL: second client must keep session active & alive.
    let _ = ws1.close(None).await;
    tokio::time::sleep(Duration::from_millis(380)).await;

    let one_left = client
        .get(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap();
    assert_eq!(
        one_left.status(),
        200,
        "session must survive TTL while second client remains attached"
    );
    let one_left_info: SessionInfo = one_left.json().await.unwrap();
    assert!(one_left_info.active);

    // Close last client: active becomes false promptly and session reaps after TTL.
    let _ = ws2.close(None).await;
    tokio::time::timeout(Duration::from_millis(200), async {
        loop {
            let resp = client
                .get(format!("{sessions_url}/{}", created.id))
                .send()
                .await
                .unwrap();
            if resp.status() == 200 {
                let info: SessionInfo = resp.json().await.unwrap();
                if !info.active {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("active should become false once last client detaches");

    tokio::time::sleep(Duration::from_millis(380)).await;
    let after_ttl = client
        .get(format!("{sessions_url}/{}", created.id))
        .send()
        .await
        .unwrap();
    assert_eq!(after_ttl.status(), 404);

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn attach_reservation_blocks_reaper_mid_handshake_and_releases_on_cancel_or_connect_failure()
{
    let ttl = Duration::from_millis(60);
    let (base_url, state, handle, _config_dir) = spawn_test_server_with_reaper(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        ReaperConfig {
            // Manual reaper ticks only so timing is deterministic.
            poll_interval: Duration::from_secs(60),
            ttl_override: Some(ttl),
        },
    )
    .await;

    let client = reqwest::Client::new();
    let sessions_url = format!("{base_url}{SESSIONS_ROUTE}");

    // 1. Attach reservation blocks reap_expired_once() even when idle >= ttl, and releases on drop.
    let guarded: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Guarded Handshake".to_string()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    tokio::time::sleep(Duration::from_millis(90)).await;
    let attach_guard = state
        .sessions
        .reserve_attach(&guarded.id)
        .await
        .expect("reserve attach on live session");
    assert!(attach_guard.session().is_active());

    state.sessions.reap_expired_once(ttl).await;
    let still_alive = client
        .get(format!("{sessions_url}/{}", guarded.id))
        .send()
        .await
        .unwrap();
    assert_eq!(still_alive.status(), 200);
    let alive_info: SessionInfo = still_alive.json().await.unwrap();
    assert!(alive_info.active);

    // Dropping the reservation (cancelled handshake) clears active without double-counting.
    let guarded_session = Arc::clone(attach_guard.session());
    drop(attach_guard);
    assert!(!guarded_session.is_active());

    tokio::time::sleep(Duration::from_millis(90)).await;
    state.sessions.reap_expired_once(ttl).await;
    let reaped_resp = client
        .get(format!("{sessions_url}/{}", guarded.id))
        .send()
        .await
        .unwrap();
    assert_eq!(reaped_resp.status(), 404);

    // 2. Failed session.connect() after WebSocket upgrade releases the reservation cleanly.
    let connect_fail: SessionInfo = client
        .post(&sessions_url)
        .json(&CreateSessionRequest {
            title: Some("Connect Fail".to_string()),
            ..Default::default()
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let fail_session = state.sessions.get_session(&connect_fail.id).await.unwrap();
    std::fs::remove_file(&fail_session.socket_path).unwrap();

    let fail_ws_url = format!(
        "{}{}/{}",
        base_url.replace("http://", "ws://"),
        WS_SESSION_PREFIX,
        connect_fail.id
    );
    let (mut fail_ws, _) = connect_async(&fail_ws_url).await.unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while fail_ws.next().await.is_some() {}
    })
    .await;

    tokio::time::timeout(Duration::from_millis(300), async {
        while fail_session.is_active() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("reservation must release when session.connect() fails");

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn lua_image_resync_on_ui_enter_and_prunes_invalid_placements() {
    let workdir = TempDir::new().unwrap();
    let workspace_img = workdir.path().join("logo.png");
    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    std::fs::write(&workspace_img, png_bytes).unwrap();
    let lines: String = (0..40).map(|i| format!("line_{i:02}\n")).collect();
    let target_file = workdir.path().join("notes.txt");
    std::fs::write(&target_file, &lines).unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(target_file),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws1, _) = connect_async(&ws_url).await.expect("connect ws1");

    let mut editor1 = attach_ui_with(&mut ws1, 1, 80, 24, true, |_| true).await;

    // Place one valid image in main window/buffer and two placements whose window/buffer
    // will be invalidated with `noautocmd` while detached.
    let img_escaped = workspace_img.to_string_lossy().replace('\'', "''");
    let setup_cmd = format!(
        "lua local img = require('webnvim.image'); \
         vim.g.main_win = vim.api.nvim_get_current_win(); \
         vim.g.main_buf = vim.api.nvim_get_current_buf(); \
         img.place({{ id = 'valid_img', path = '{img_escaped}', win = vim.g.main_win, buf = vim.g.main_buf, row = 4, col = 2, width = 8, height = 4 }}); \
         vim.cmd('vsplit'); \
         vim.g.stale_win = vim.api.nvim_get_current_win(); \
         img.place({{ id = 'stale_win_img', path = '{img_escaped}', win = vim.g.stale_win, buf = vim.g.main_buf, row = 1, col = 1, width = 4, height = 2 }}); \
         vim.g.stale_buf = vim.api.nvim_create_buf(false, true); \
         img.place({{ id = 'stale_buf_img', path = '{img_escaped}', win = vim.g.main_win, buf = vim.g.stale_buf, row = 1, col = 1, width = 4, height = 2 }}); \
         vim.api.nvim_set_current_win(vim.g.main_win)"
    );
    ws1.send(Message::Binary(
        encode_rpc_request(2, NVIM_COMMAND, vec![Value::from(setup_cmd)]).into(),
    ))
    .await
    .unwrap();

    for expected_id in ["valid_img", "stale_win_img", "stale_buf_img"] {
        let p = next_image_notification(&mut ws1, &mut editor1).await;
        assert_eq!(
            map_lookup(&p, "action").and_then(|v| v.as_str()),
            Some(IMAGE_ACTION_PLACE)
        );
        assert_eq!(
            map_lookup(&p, "image_id").and_then(|v| v.as_str()),
            Some(expected_id)
        );
    }

    // Drop ws1 so daemon detaches UI (nvim stays alive)
    drop(ws1);

    let (mut ws2, _) = connect_async(&ws_url).await.expect("connect ws2");
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if eval_nvim(&mut ws2, 10, "len(nvim_list_uis())")
                .await
                .as_u64()
                == Some(0)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("daemon should call nvim_ui_detach on ws drop");

    // Invalidate stale window and buffer with `noautocmd` while detached, and scroll main window
    // so topline changes before re-attaching UI.
    let mutate_cmd = "noautocmd lua vim.api.nvim_win_close(vim.g.stale_win, true); \
                      vim.api.nvim_buf_delete(vim.g.stale_buf, { force = true }); \
                      vim.cmd('normal! 3' .. vim.api.nvim_replace_termcodes('<C-e>', true, false, true))";
    ws2.send(Message::Binary(
        encode_rpc_request(11, NVIM_COMMAND, vec![Value::from(mutate_cmd)]).into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(msg)) = ws2.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some((11, err, _)) = decode_rpc_response(&bytes) {
                    assert!(err.is_nil(), "mutate command failed: {err:?}");
                    break;
                }
            }
        }
    })
    .await
    .expect("mutate command response");

    // Re-attach UI on ws2 -> triggers UIEnter -> resync() must prune stale placements and
    // re-emit `place` only for `valid_img` with refreshed topline.
    send_ui_attach(&mut ws2, 12, 80, 24, true).await;

    let mut editor2 = EditorState::default();
    let mut reemitted: Vec<Value> = Vec::new();
    let mut got_attach_resp = false;
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws2.next().await {
            if let Message::Binary(bytes) = msg {
                let _ = decode_rpc_frame(&bytes, &mut editor2);
                if let Some((12, _, _)) = decode_rpc_response(&bytes) {
                    got_attach_resp = true;
                }
                if let Some(payload) = decode_rpc_notification(&bytes, NOTIFY_IMAGE) {
                    reemitted.push(payload);
                }
                if got_attach_resp
                    && reemitted
                        .iter()
                        .any(|p| map_lookup(p, "action").and_then(|v| v.as_str()) == Some(IMAGE_ACTION_SYNC))
                {
                    break;
                }
            }
        }
    })
    .await
    .expect("UIEnter should emit sync notification on re-attach");

    // Allow a brief window to confirm no unexpected extra notifications arrive for pruned items
    let extra = tokio::time::timeout(Duration::from_millis(200), async {
        while let Some(Ok(msg)) = ws2.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some(payload) = decode_rpc_notification(&bytes, NOTIFY_IMAGE) {
                    return Some(payload);
                }
            }
        }
        None
    })
    .await;
    assert!(
        !matches!(extra, Ok(Some(_))),
        "unexpected extra image notification after prune: {extra:?}"
    );

    let syncs: Vec<&Value> = reemitted
        .iter()
        .filter(|p| map_lookup(p, "action").and_then(|v| v.as_str()) == Some(IMAGE_ACTION_SYNC))
        .collect();
    assert_eq!(
        syncs.len(),
        1,
        "expected 1 reemitted sync notification, got: {reemitted:?}"
    );
    let placements = map_lookup(syncs[0], "placements")
        .and_then(|v| v.as_array())
        .expect("sync payload should contain placements array");
    assert!(
        placements.iter().all(|p| {
            let id = map_lookup(p, "image_id").and_then(|v| v.as_str());
            id != Some("stale_win_img") && id != Some("stale_buf_img")
        }),
        "stale placements must not appear in sync placements: {placements:?}"
    );
    assert_eq!(
        placements.len(),
        1,
        "expected 1 active placement in sync, got: {placements:?}"
    );
    let place = &placements[0];
    assert_eq!(
        map_lookup(place, "image_id").and_then(|v| v.as_str()),
        Some("valid_img")
    );
    assert_eq!(
        map_lookup(place, "topline").and_then(|v| v.as_u64()),
        Some(3)
    );

    assert_eq!(
        eval_nvim(
            &mut ws2,
            13,
            "luaeval('vim.tbl_count(require(\"webnvim.image\").get_placements())')"
        )
        .await
        .as_u64(),
        Some(1)
    );

    // Calling resync() directly also emits sync with valid active placements
    ws2.send(Message::Binary(
        encode_rpc_request(
            14,
            NVIM_COMMAND,
            vec![Value::from("lua require('webnvim.image').resync()")],
        )
        .into(),
    ))
    .await
    .unwrap();
    let direct_resync = next_image_notification(&mut ws2, &mut editor2).await;
    assert_eq!(
        map_lookup(&direct_resync, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_SYNC)
    );
    let direct_placements = map_lookup(&direct_resync, "placements")
        .and_then(|v| v.as_array())
        .expect("direct resync placements array");
    assert_eq!(direct_placements.len(), 1);
    assert_eq!(
        map_lookup(&direct_placements[0], "image_id").and_then(|v| v.as_str()),
        Some("valid_img")
    );

    let _ = ws2.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn lua_image_topline_scroll_emits_update() {
    let workdir = TempDir::new().unwrap();
    let workspace_img = workdir.path().join("logo.png");
    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    std::fs::write(&workspace_img, png_bytes).unwrap();
    let lines: String = (0..60).map(|i| format!("scroll_line_{i:02}\n")).collect();
    let target_file = workdir.path().join("scroll.txt");
    std::fs::write(&target_file, &lines).unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(target_file),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    let mut editor = attach_ui_with(&mut ws, 1, 80, 24, true, |_| true).await;

    let img_escaped = workspace_img.to_string_lossy().replace('\'', "''");
    ws.send(Message::Binary(
        encode_rpc_request(
            2,
            NVIM_COMMAND,
            vec![Value::from(format!(
                "lua require('webnvim.image').place({{ id = 'scroll_img', path = '{img_escaped}', row = 20, col = 4, width = 8, height = 4 }})"
            ))],
        )
        .into(),
    ))
    .await
    .unwrap();

    let place_payload = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&place_payload, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_PLACE)
    );
    assert_eq!(
        map_lookup(&place_payload, "topline").and_then(|v| v.as_u64()),
        Some(0)
    );

    // Scroll vertically without changing leftcol, textoff, or extmark row
    ws.send(Message::Binary(
        encode_rpc_request(
            3,
            NVIM_COMMAND,
            vec![Value::from(
                "lua vim.cmd('normal! 5' .. vim.api.nvim_replace_termcodes('<C-e>', true, false, true))",
            )],
        )
        .into(),
    ))
    .await
    .unwrap();

    let update_payload = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&update_payload, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_UPDATE)
    );
    assert_eq!(
        map_lookup(&update_payload, "image_id").and_then(|v| v.as_str()),
        Some("scroll_img")
    );
    assert_eq!(
        map_lookup(&update_payload, "topline").and_then(|v| v.as_u64()),
        Some(5)
    );
    assert_eq!(
        map_lookup(&update_payload, "row").and_then(|v| v.as_u64()),
        Some(20)
    );

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn files_listing_search_and_session_buffers_enforce_root_guard_and_query_live_nvim() {
    let root = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();

    // Workspace files & directories
    std::fs::create_dir_all(root.path().join("src/ui")).unwrap();
    std::fs::create_dir_all(root.path().join("docs")).unwrap();
    std::fs::create_dir_all(root.path().join(".git/objects")).unwrap();
    std::fs::create_dir_all(root.path().join("node_modules/pkg")).unwrap();
    std::fs::create_dir_all(root.path().join("target/debug")).unwrap();

    let readme = root.path().join("README.md");
    let app_ts = root.path().join("src/ui/App.ts");
    let router_ts = root.path().join("src/ui/router.ts");
    let guide_md = root.path().join("docs/guide.md");
    std::fs::write(&readme, "# webnvim\n").unwrap();
    std::fs::write(&app_ts, "// app\n").unwrap();
    std::fs::write(&router_ts, "// router\n").unwrap();
    std::fs::write(&guide_md, "guide content\n").unwrap();
    std::fs::write(root.path().join(".git/objects/head"), "ignored").unwrap();
    std::fs::write(root.path().join("node_modules/pkg/index.js"), "ignored").unwrap();
    std::fs::write(root.path().join("target/debug/bin"), "ignored").unwrap();

    let outside_secret = outside.path().join("secret.txt");
    std::fs::write(&outside_secret, "TOP SECRET\n").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&outside_secret, root.path().join("escape_file.txt")).unwrap();
        symlink(outside.path(), root.path().join("escape_dir")).unwrap();
    }

    let config_dir = TempDir::new().unwrap();
    let config_path = config_dir.path().join("settings.json");
    let settings = ServerSettings {
        default_base_dir: root.path().to_string_lossy().into_owned(),
        ephemeral_ttl_secs: DEFAULT_EPHEMERAL_TTL_SECS,
    };
    std::fs::write(&config_path, serde_json::to_string_pretty(&settings).unwrap()).unwrap();

    let (base_url, state, handle) = spawn_test_server_with_config(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(root.path().to_path_buf()),
            initial_file: Some(readme.clone()),
            ..Default::default()
        },
        None,
        config_path,
    )
    .await;

    let client = reqwest::Client::new();

    // 1. GET /api/files (omitted path defaults to root)
    let root_resp = client
        .get(format!("{base_url}{FILES_ROUTE}"))
        .send()
        .await
        .unwrap();
    assert_eq!(root_resp.status(), 200);
    let root_list: FileListResponse = root_resp.json().await.unwrap();
    assert_eq!(root_list.path, "");
    assert_eq!(root_list.breadcrumbs.len(), 1);
    assert_eq!(root_list.breadcrumbs[0].path, "");
    // Directories come before files; escaping symlinks are never returned
    let names: Vec<&str> = root_list.entries.iter().map(|e| e.name.as_str()).collect();
    assert!(names.contains(&"docs"));
    assert!(names.contains(&"src"));
    assert!(names.contains(&"README.md"));
    assert!(!names.contains(&"escape_file.txt"));
    assert!(!names.contains(&"escape_dir"));
    let docs_idx = names.iter().position(|&n| n == "docs").unwrap();
    let readme_idx = names.iter().position(|&n| n == "README.md").unwrap();
    assert!(docs_idx < readme_idx);

    // 2. GET /api/files?path=src/ui returns nested entries + breadcrumbs
    let nested_resp = client
        .get(format!("{base_url}{FILES_ROUTE}?path=src/ui"))
        .send()
        .await
        .unwrap();
    assert_eq!(nested_resp.status(), 200);
    let nested_list: FileListResponse = nested_resp.json().await.unwrap();
    assert_eq!(nested_list.path, "src/ui");
    assert_eq!(
        nested_list
            .breadcrumbs
            .iter()
            .map(|b| b.path.as_str())
            .collect::<Vec<_>>(),
        vec!["", "src", "src/ui"]
    );
    assert_eq!(nested_list.entries.len(), 2);
    assert_eq!(nested_list.entries[0].name, "App.ts");
    assert_eq!(nested_list.entries[0].path, "src/ui/App.ts");
    assert_eq!(nested_list.entries[0].kind, FileEntryKind::File);

    // 3. Traversal, absolute paths, and symlink escapes are rejected with 400 or 403 JSON error
    for bad_path in [
        "../outside",
        "src/../../etc",
        "/etc/passwd",
        "escape_dir",
        "escape_dir/secret.txt",
        "escape_file.txt",
    ] {
        let resp = client
            .get(format!("{base_url}{FILES_ROUTE}"))
            .query(&[("path", bad_path)])
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        assert!(
            status == 400 || status == 403,
            "expected 400/403 for {bad_path:?}, got {status}"
        );
        let body: serde_json::Value = resp.json().await.unwrap();
        assert!(
            body.get("error").and_then(|v| v.as_str()).is_some(),
            "expected JSON error for {bad_path:?}"
        );
    }

    // Non-existent path returns 404
    let missing_resp = client
        .get(format!("{base_url}{FILES_ROUTE}?path=does/not/exist"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_resp.status(), 404);

    // 4. GET /api/files/search?q=appts returns fuzzy matches and skips .git / node_modules / target / escaping symlinks
    let search_resp = client
        .get(format!("{base_url}{FILES_SEARCH_ROUTE}"))
        .query(&[("q", "appts")])
        .send()
        .await
        .unwrap();
    assert_eq!(search_resp.status(), 200);
    let search: FileSearchResponse = search_resp.json().await.unwrap();
    assert!(
        search.hits.iter().any(|h| h.path == "src/ui/App.ts"),
        "expected src/ui/App.ts in fuzzy hits: {:?}",
        search.hits
    );
    assert!(!search.hits[0].positions.is_empty());

    let empty_q_resp = client
        .get(format!("{base_url}{FILES_SEARCH_ROUTE}"))
        .send()
        .await
        .unwrap();
    assert_eq!(empty_q_resp.status(), 200);
    let all_hits: FileSearchResponse = empty_q_resp.json().await.unwrap();
    let hit_paths: Vec<&str> = all_hits.hits.iter().map(|h| h.path.as_str()).collect();
    assert!(hit_paths.contains(&"README.md"));
    assert!(hit_paths.contains(&"docs/guide.md"));
    assert!(!hit_paths.iter().any(|p| p.contains(".git/")));
    assert!(!hit_paths.iter().any(|p| p.contains("node_modules/")));
    assert!(!hit_paths.iter().any(|p| p.contains("target/")));
    assert!(!hit_paths.iter().any(|p| p.contains("escape")));
    assert!(!hit_paths.iter().any(|p| p.contains("secret.txt")));

    // 5. GET /api/sessions/:id/buffers queries live nvim over RPC and returns 404 for unknown sessions
    let unknown_bufs = client
        .get(format!("{base_url}/api/sessions/nonexistent-id/buffers"))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_bufs.status(), 404);

    let bufs_resp = client
        .get(format!("{base_url}/api/sessions/default/buffers"))
        .send()
        .await
        .unwrap();
    assert_eq!(bufs_resp.status(), 200);
    let bufs: SessionBuffersResponse = bufs_resp.json().await.unwrap();
    assert_eq!(bufs.session_id, "default");
    assert!(
        bufs.buffers
            .iter()
            .any(|b| b.rel_path.as_deref() == Some("README.md") && b.current),
        "expected README.md as current buffer: {:?}",
        bufs.buffers
    );

    // 6. POST /api/sessions/:id/open switches file in live session via :edit and updates buffer list
    let bad_open = client
        .post(format!("{base_url}/api/sessions/default/open"))
        .json(&OpenInSessionRequest {
            path: Some("../secret.txt".to_string()),
            bufnr: None,
        })
        .send()
        .await
        .unwrap();
    assert!(bad_open.status() == 400 || bad_open.status() == 403);

    let open_resp = client
        .post(format!("{base_url}/api/sessions/default/open"))
        .json(&OpenInSessionRequest {
            path: Some("docs/guide.md".to_string()),
            bufnr: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(open_resp.status(), 200);

    let bufs_after_open: SessionBuffersResponse = client
        .get(format!("{base_url}/api/sessions/default/buffers"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        bufs_after_open
            .buffers
            .iter()
            .any(|b| b.rel_path.as_deref() == Some("docs/guide.md") && b.current),
        "expected docs/guide.md to become current buffer: {:?}",
        bufs_after_open.buffers
    );

    let readme_bufnr = bufs_after_open
        .buffers
        .iter()
        .find(|b| b.rel_path.as_deref() == Some("README.md"))
        .expect("README.md still listed in buffers")
        .bufnr;

    let switch_resp = client
        .post(format!("{base_url}/api/sessions/default/open"))
        .json(&OpenInSessionRequest {
            path: None,
            bufnr: Some(readme_bufnr),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(switch_resp.status(), 200);

    let bufs_after_switch: SessionBuffersResponse = client
        .get(format!("{base_url}/api/sessions/default/buffers"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        bufs_after_switch
            .buffers
            .iter()
            .any(|b| b.bufnr == readme_bufnr && b.current),
        "expected README.md buffer to be active again: {:?}",
        bufs_after_switch.buffers
    );

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn preview_enforces_workspace_root_containment_and_serves_markdown_html_and_assets() {
    let workdir = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let static_dir = TempDir::new().unwrap();
    std::fs::write(
        static_dir.path().join("index.html"),
        "<html><body>webnvim-preview-spa</body></html>",
    )
    .unwrap();

    let docs = workdir.path().join("docs");
    std::fs::create_dir_all(&docs).unwrap();
    let readme = docs.join("guide.md");
    std::fs::write(&readme, "# Guide\n\nHello **world**!\n").unwrap();

    let page_html = workdir.path().join("demo.html");
    std::fs::write(
        &page_html,
        "<!doctype html><html><body><script>window.x=1;</script></body></html>",
    )
    .unwrap();

    let asset_png = docs.join("diagram.png");
    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    std::fs::write(&asset_png, png_bytes).unwrap();

    let asset_svg = docs.join("diagram.svg");
    let svg_bytes = b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";
    std::fs::write(&asset_svg, svg_bytes).unwrap();

    let secret_txt = workdir.path().join("notes.txt");
    std::fs::write(&secret_txt, "not previewable").unwrap();

    let outside_md = outside.path().join("secret.md");
    std::fs::write(&outside_md, "# Top Secret").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&outside_md, workdir.path().join("escape.md")).unwrap();
        symlink(outside.path(), workdir.path().join("escape_dir")).unwrap();
    }

    let config_dir = TempDir::new().unwrap();
    let config_path = config_dir.path().join("settings.json");
    std::fs::write(
        &config_path,
        serde_json::to_string(&ServerSettings {
            default_base_dir: workdir.path().to_string_lossy().into_owned(),
            ephemeral_ttl_secs: DEFAULT_EPHEMERAL_TTL_SECS,
        })
        .unwrap(),
    )
    .unwrap();

    let (base_url, state, handle) = spawn_test_server_with_config(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        Some(static_dir.path().to_path_buf()),
        config_path,
    )
    .await;

    let client = reqwest::Client::new();

    // 1. Valid Markdown & HTML via /api/preview/content
    let md_resp = client
        .get(format!("{base_url}{PREVIEW_CONTENT_ROUTE}"))
        .query(&[("path", "docs/guide.md")])
        .send()
        .await
        .unwrap();
    assert_eq!(md_resp.status(), 200);
    assert_eq!(
        md_resp
            .headers()
            .get(reqwest::header::X_CONTENT_TYPE_OPTIONS)
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    let md_json: serde_json::Value = md_resp.json().await.unwrap();
    assert_eq!(md_json["path"], "docs/guide.md");
    assert_eq!(md_json["kind"], "markdown");
    assert_eq!(md_json["content"], "# Guide\n\nHello **world**!\n");

    let html_resp = client
        .get(format!("{base_url}{PREVIEW_CONTENT_ROUTE}"))
        .query(&[("path", "demo.html")])
        .send()
        .await
        .unwrap();
    assert_eq!(html_resp.status(), 200);
    // Raw HTML MUST be served as application/json, never text/html on the webnvim origin
    let html_ct = html_resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        html_ct.starts_with("application/json"),
        "unexpected content-type: {html_ct}"
    );
    let html_json: serde_json::Value = html_resp.json().await.unwrap();
    assert_eq!(html_json["kind"], "html");
    assert!(html_json["content"].as_str().unwrap().contains("<script>"));

    // 2. Relative asset endpoint inside root
    let asset_resp = client
        .get(format!("{base_url}{PREVIEW_ASSET_ROUTE}"))
        .query(&[("path", "docs/diagram.png")])
        .send()
        .await
        .unwrap();
    assert_eq!(asset_resp.status(), 200);
    assert_eq!(
        asset_resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(
        asset_resp
            .headers()
            .get(reqwest::header::X_CONTENT_TYPE_OPTIONS)
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        asset_resp
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert!(!asset_resp
        .headers()
        .contains_key(reqwest::header::CONTENT_SECURITY_POLICY));
    assert_eq!(asset_resp.bytes().await.unwrap().as_ref(), png_bytes);

    let svg_asset_resp = client
        .get(format!("{base_url}{PREVIEW_ASSET_ROUTE}"))
        .query(&[("path", "docs/diagram.svg")])
        .send()
        .await
        .unwrap();
    assert_eq!(svg_asset_resp.status(), 200);
    assert_eq!(
        svg_asset_resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/svg+xml")
    );
    assert_eq!(
        svg_asset_resp
            .headers()
            .get(reqwest::header::X_CONTENT_TYPE_OPTIONS)
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        svg_asset_resp
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let svg_csp = svg_asset_resp
        .headers()
        .get(reqwest::header::CONTENT_SECURITY_POLICY)
        .and_then(|v| v.to_str().ok())
        .expect("SVG preview asset must include restrictive CSP");
    assert_eq!(svg_csp, webnvim_daemon::image_service::SVG_CSP);
    assert_eq!(svg_asset_resp.bytes().await.unwrap().as_ref(), svg_bytes);

    // 3. SPA shell at /p/<path> serves index.html for valid paths, 404 for missing, 400/403 for traversal/escape/unsupported
    let spa_resp = client
        .get(format!("{base_url}{PREVIEW_PAGE_PREFIX}/docs/guide.md"))
        .send()
        .await
        .unwrap();
    assert_eq!(spa_resp.status(), 200);
    assert!(spa_resp.text().await.unwrap().contains("webnvim-preview-spa"));

    let spa_missing = client
        .get(format!("{base_url}{PREVIEW_PAGE_PREFIX}/docs/missing.md"))
        .send()
        .await
        .unwrap();
    assert_eq!(spa_missing.status(), 404);

    let spa_unsupported = client
        .get(format!("{base_url}{PREVIEW_PAGE_PREFIX}/notes.txt"))
        .send()
        .await
        .unwrap();
    assert_eq!(spa_unsupported.status(), 403);

    let spa_dir = client
        .get(format!("{base_url}{PREVIEW_PAGE_PREFIX}/docs"))
        .send()
        .await
        .unwrap();
    assert_eq!(spa_dir.status(), 403);

    let spa_traversal = client
        .get(format!("{base_url}{PREVIEW_PAGE_PREFIX}/..%2Fsecret.md"))
        .send()
        .await
        .unwrap();
    assert_eq!(spa_traversal.status(), 400);

    #[cfg(unix)]
    {
        let spa_escape = client
            .get(format!("{base_url}{PREVIEW_PAGE_PREFIX}/escape.md"))
            .send()
            .await
            .unwrap();
        assert_eq!(spa_escape.status(), 403);
    }

    // 4. Security rejections on /api/preview/content and /api/preview/asset
    for bad_traversal in ["../secret.md", "docs/../../etc/passwd"] {
        let resp = client
            .get(format!("{base_url}{PREVIEW_CONTENT_ROUTE}"))
            .query(&[("path", bad_traversal)])
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            400,
            "expected 400 Bad Request for {bad_traversal}, got {}",
            resp.status()
        );
    }

    for bad_path in [
        "/etc/passwd",
        &outside_md.to_string_lossy(),
        "/nonexistent/outside.md",
        "docs",
        "notes.txt",
        #[cfg(unix)]
        "escape.md",
        #[cfg(unix)]
        "escape_dir/secret.md",
        #[cfg(unix)]
        "escape_dir/missing.md",
    ] {
        let resp = client
            .get(format!("{base_url}{PREVIEW_CONTENT_ROUTE}"))
            .query(&[("path", bad_path)])
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            403,
            "expected 403 Forbidden for {bad_path}, got {}",
            resp.status()
        );
    }

    // Zero oracle between existing vs nonexistent out-of-root paths
    let resp_existing_out = client
        .get(format!("{base_url}{PREVIEW_CONTENT_ROUTE}"))
        .query(&[("path", outside_md.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap();
    let resp_missing_out = client
        .get(format!("{base_url}{PREVIEW_CONTENT_ROUTE}"))
        .query(&[("path", "/nonexistent/outside.md")])
        .send()
        .await
        .unwrap();
    assert_eq!(resp_existing_out.status(), 403);
    assert_eq!(resp_missing_out.status(), 403);
    assert_eq!(
        resp_existing_out.text().await.unwrap(),
        resp_missing_out.text().await.unwrap()
    );

    // Missing file inside root returns 404
    let missing_resp = client
        .get(format!("{base_url}{PREVIEW_CONTENT_ROUTE}"))
        .query(&[("path", "docs/missing.md")])
        .send()
        .await
        .unwrap();
    assert_eq!(missing_resp.status(), 404);

    // Empty path returns 400
    let empty_resp = client
        .get(format!("{base_url}{PREVIEW_CONTENT_ROUTE}"))
        .query(&[("path", "")])
        .send()
        .await
        .unwrap();
    assert_eq!(empty_resp.status(), 400);

    // Asset endpoint rejects traversal / escape / non-image
    let bad_asset_traversal = client
        .get(format!("{base_url}{PREVIEW_ASSET_ROUTE}"))
        .query(&[("path", "../secret.md")])
        .send()
        .await
        .unwrap();
    assert_eq!(bad_asset_traversal.status(), 400);

    for bad_asset in ["notes.txt", "docs/guide.md"] {
        let resp = client
            .get(format!("{base_url}{PREVIEW_ASSET_ROUTE}"))
            .query(&[("path", bad_asset)])
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 403, "expected 403 for asset {bad_asset}");
    }

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn websocket_rejects_null_origin_from_sandboxed_iframes() {
    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let req = tokio_tungstenite::tungstenite::http::Request::builder()
        .uri(&ws_url)
        .header("Host", base_url.trim_start_matches("http://"))
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
        .header("Origin", "null")
        .body(())
        .unwrap();

    let err = connect_async(req)
        .await
        .expect_err("Origin: null WebSocket upgrade must be rejected");
    match err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status(), 403);
        }
        other => panic!("expected HTTP 403 error, got {other:?}"),
    }

    state.sessions.shutdown_all().await;
    handle.abort();
}

async fn read_next_sse_preview_event(
    resp: &mut reqwest::Response,
    timeout_dur: Duration,
) -> serde_json::Value {
    let mut buf = String::new();
    tokio::time::timeout(timeout_dur, async {
        loop {
            while let Some(idx) = buf.find("\n\n") {
                let frame = buf[..idx].to_string();
                buf.drain(..idx + 2);
                let mut event_name = None;
                let mut data_lines = Vec::new();
                for line in frame.lines() {
                    let line = line.trim_end_matches('\r');
                    if let Some(ev) = line.strip_prefix("event:") {
                        event_name = Some(ev.trim().to_string());
                    } else if let Some(d) = line.strip_prefix("data:") {
                        data_lines.push(d.trim_start().to_string());
                    }
                }
                if event_name.as_deref() == Some("preview") && !data_lines.is_empty() {
                    let payload = data_lines.join("\n");
                    return serde_json::from_str(&payload)
                        .expect("SSE preview event data must be valid JSON");
                }
            }
            let chunk = resp
                .chunk()
                .await
                .expect("read SSE chunk")
                .expect("SSE stream ended unexpectedly");
            buf.push_str(&String::from_utf8_lossy(&chunk));
        }
    })
    .await
    .expect("timed out waiting for SSE preview event")
}

#[tokio::test]
async fn preview_live_reload_streams_nvim_buffer_edits_and_saves_via_sse() {
    let workdir = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let doc_path = workdir.path().join("live.md");
    std::fs::write(&doc_path, "# Initial\n").unwrap();
    let outside_doc = outside.path().join("outside.md");
    std::fs::write(&outside_doc, "# Outside\n").unwrap();

    let config_dir = TempDir::new().unwrap();
    let config_path = config_dir.path().join("settings.json");
    std::fs::write(
        &config_path,
        serde_json::to_string(&ServerSettings {
            default_base_dir: workdir.path().to_string_lossy().into_owned(),
            ephemeral_ttl_secs: DEFAULT_EPHEMERAL_TTL_SECS,
        })
        .unwrap(),
    )
    .unwrap();

    let (base_url, state, handle) = spawn_test_server_with_config(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(doc_path.clone()),
            ..Default::default()
        },
        None,
        config_path,
    )
    .await;

    let client = reqwest::Client::new();
    let mut sse_resp = client
        .get(format!("{base_url}{PREVIEW_EVENTS_ROUTE}"))
        .query(&[("path", "live.md")])
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), 200);

    // Connect directly to the real headless Neovim RPC socket (without attaching a UI WebSocket)
    // and trigger a buffer edit (TextChanged) followed by a save (BufWritePost).
    let session = state.sessions.default_session().await.unwrap();
    let mut nvim_rpc = session.connect().await.unwrap();

    use tokio::io::AsyncWriteExt;
    let edit_req = encode_rpc_request(
        1,
        NVIM_EXEC_LUA,
        vec![
            Value::from(
                "vim.api.nvim_buf_set_lines(0, 0, -1, false, {'# Live Edit', '', 'Unsaved paragraph'})",
            ),
            Value::Array(vec![]),
        ],
    );
    nvim_rpc.write_all(&edit_req).await.unwrap();
    nvim_rpc.flush().await.unwrap();

    let change_ev = read_next_sse_preview_event(&mut sse_resp, Duration::from_secs(5)).await;
    assert_eq!(change_ev["event"], PREVIEW_EVENT_CHANGE);
    assert_eq!(change_ev["path"], "live.md");
    assert_eq!(change_ev["kind"], "markdown");
    assert!(change_ev["content"]
        .as_str()
        .unwrap()
        .contains("Unsaved paragraph"));

    let save_req = encode_rpc_request(2, NVIM_COMMAND, vec![Value::from("silent write")]);
    nvim_rpc.write_all(&save_req).await.unwrap();
    nvim_rpc.flush().await.unwrap();

    let save_ev = read_next_sse_preview_event(&mut sse_resp, Duration::from_secs(5)).await;
    assert_eq!(save_ev["event"], PREVIEW_EVENT_SAVE);
    assert_eq!(save_ev["path"], "live.md");
    assert!(save_ev["content"]
        .as_str()
        .unwrap()
        .contains("# Live Edit"));

    // Verify out-of-root buffer saves do not leak to subscribers
    let open_out_req = encode_rpc_request(
        3,
        NVIM_COMMAND,
        vec![Value::from(format!("edit {}", outside_doc.display()))],
    );
    nvim_rpc.write_all(&open_out_req).await.unwrap();
    let edit_out_req = encode_rpc_request(
        4,
        NVIM_EXEC_LUA,
        vec![
            Value::from("vim.api.nvim_buf_set_lines(0, 0, -1, false, {'# Leaked?'})"),
            Value::Array(vec![]),
        ],
    );
    nvim_rpc.write_all(&edit_out_req).await.unwrap();
    let save_out_req = encode_rpc_request(5, NVIM_COMMAND, vec![Value::from("silent write")]);
    nvim_rpc.write_all(&save_out_req).await.unwrap();
    nvim_rpc.flush().await.unwrap();

    // Ensure no SSE event arrives within 300ms for the out-of-root file
    let leak_check = tokio::time::timeout(Duration::from_millis(300), sse_resp.chunk()).await;
    assert!(
        leak_check.is_err(),
        "unexpected SSE chunk for out-of-root file"
    );

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn lua_split_zoom_maximizes_restores_proportions_and_degrades_on_win_close() {
    let workdir = TempDir::new().unwrap();
    let file_a = workdir.path().join("a.txt");
    let file_b = workdir.path().join("b.txt");
    let file_c = workdir.path().join("c.txt");
    std::fs::write(&file_a, "alpha 1\nalpha 2\nalpha 3\n").unwrap();
    std::fs::write(&file_b, "beta 1\nbeta 2\nbeta 3\n").unwrap();
    std::fs::write(&file_c, "gamma 1\ngamma 2\ngamma 3\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(file_a.clone()),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    let mut editor = attach_ui_with(&mut ws, 1, 100, 40, true, |_| true).await;

    // Create horizontal and vertical splits with custom non-equal dimensions and cursor positions
    let setup_lua = format!(
        "vim.cmd('vsplit ' .. vim.fn.fnameescape({:?})); \
         local win_b = vim.api.nvim_get_current_win(); \
         vim.cmd('split ' .. vim.fn.fnameescape({:?})); \
         local win_c = vim.api.nvim_get_current_win(); \
         vim.api.nvim_win_set_cursor(win_c, {{2, 1}}); \
         vim.api.nvim_win_set_width(win_b, 34); \
         vim.api.nvim_win_set_height(win_c, 12); \
         local wins = vim.api.nvim_tabpage_list_wins(0); \
         local dims = {{}}; \
         for _, w in ipairs(wins) do \
           dims[tostring(w)] = {{ vim.api.nvim_win_get_width(w), vim.api.nvim_win_get_height(w), vim.api.nvim_win_get_buf(w) }}; \
         end; \
         return {{ active = win_c, wins = wins, dims = dims }}",
        file_b.to_string_lossy(),
        file_c.to_string_lossy()
    );

    ws.send(Message::Binary(
        encode_rpc_request(2, NVIM_EXEC_LUA, vec![Value::from(setup_lua), Value::Array(vec![])])
            .into(),
    ))
    .await
    .unwrap();
    let setup_res = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some((2, _, res)) = decode_rpc_response(&bytes) {
                    return res;
                }
            }
        }
        panic!("ws closed before setup_res");
    })
    .await
    .expect("setup_res");

    let active_win = map_lookup(&setup_res, "active").and_then(|v| v.as_u64()).unwrap();
    let initial_wins = map_lookup(&setup_res, "wins").and_then(|v| v.as_array()).unwrap().clone();
    assert_eq!(initial_wins.len(), 3);
    let initial_dims = map_lookup(&setup_res, "dims").unwrap().clone();

    // 1. Toggle zoom -> maximizes active split without closing any windows or moving cursor
    ws.send(Message::Binary(
        encode_rpc_request(
            3,
            NVIM_EXEC_LUA,
            vec![
                Value::from("return require('webnvim.split_zoom').toggle()"),
                Value::Array(vec![]),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();

    let zoom_notif = next_custom_notification(&mut ws, &mut editor, NOTIFY_SPLIT_ZOOM).await;
    assert_eq!(map_lookup(&zoom_notif, "zoomed").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(map_lookup(&zoom_notif, "win_id").and_then(|v| v.as_u64()), Some(active_win));

    let zoomed_state = eval_nvim(
        &mut ws,
        4,
        "[len(nvim_tabpage_list_wins(0)), winwidth(0), winheight(0), line('.'), col('.'), luaeval('require(\"webnvim.split_zoom\").is_zoomed()')]",
    )
    .await;
    let zs = zoomed_state.as_array().unwrap();
    assert_eq!(zs[0].as_i64(), Some(3), "all 3 split windows remain open");
    assert!(zs[1].as_i64().unwrap() >= 95, "active split width maximized: {:?}", zs[1]);
    assert!(zs[2].as_i64().unwrap() >= 34, "active split height maximized: {:?}", zs[2]);
    assert_eq!(zs[3].as_i64(), Some(2));
    assert_eq!(zs[4].as_i64(), Some(2));
    assert_eq!(zs[5].as_bool(), Some(true));

    // 2. Toggle again -> restores exact prior split proportions
    ws.send(Message::Binary(
        encode_rpc_request(
            5,
            NVIM_EXEC_LUA,
            vec![
                Value::from("return require('webnvim.split_zoom').toggle()"),
                Value::Array(vec![]),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();

    let restore_notif = next_custom_notification(&mut ws, &mut editor, NOTIFY_SPLIT_ZOOM).await;
    assert_eq!(map_lookup(&restore_notif, "zoomed").and_then(|v| v.as_bool()), Some(false));

    ws.send(Message::Binary(
        encode_rpc_request(
            6,
            NVIM_EXEC_LUA,
            vec![
                Value::from("local d = {}; for _, w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do d[tostring(w)] = { vim.api.nvim_win_get_width(w), vim.api.nvim_win_get_height(w), vim.api.nvim_win_get_buf(w) } end; return d"),
                Value::Array(vec![]),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();
    let restored_dims = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some((6, _, res)) = decode_rpc_response(&bytes) {
                    return res;
                }
            }
        }
        panic!("ws closed before restored_dims");
    })
    .await
    .expect("restored_dims");
    assert_eq!(restored_dims, initial_dims);

    // 3. Zoom again, close another split manually while zoomed, then restore gracefully
    ws.send(Message::Binary(
        encode_rpc_request(
            7,
            NVIM_EXEC_LUA,
            vec![
                Value::from("return require('webnvim.split_zoom').zoom()"),
                Value::Array(vec![]),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();
    let zoom2 = next_custom_notification(&mut ws, &mut editor, NOTIFY_SPLIT_ZOOM).await;
    assert_eq!(map_lookup(&zoom2, "zoomed").and_then(|v| v.as_bool()), Some(true));

    // Close the first non-active window manually
    let victim_win = initial_wins
        .iter()
        .filter_map(|v| v.as_u64())
        .find(|&id| id != active_win)
        .unwrap();
    ws.send(Message::Binary(
        encode_rpc_request(
            8,
            NVIM_EXEC_LUA,
            vec![
                Value::from(format!("vim.api.nvim_win_close({victim_win}, true); return require('webnvim.split_zoom').restore()")),
                Value::Array(vec![]),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();

    let restore2 = next_custom_notification(&mut ws, &mut editor, NOTIFY_SPLIT_ZOOM).await;
    assert_eq!(map_lookup(&restore2, "zoomed").and_then(|v| v.as_bool()), Some(false));
    let remaining_wins = eval_nvim(&mut ws, 9, "len(nvim_tabpage_list_wins(0))").await;
    assert_eq!(remaining_wins.as_i64(), Some(2));

    // 4. In a 3-split layout, closing the zoomed window itself clears zoom and equalizes remaining splits
    ws.send(Message::Binary(
        encode_rpc_request(
            10,
            NVIM_EXEC_LUA,
            vec![
                Value::from("vim.cmd('split'); local z = vim.api.nvim_get_current_win(); vim.g.test_zoomed_win = z; return require('webnvim.split_zoom').zoom()"),
                Value::Array(vec![]),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();
    let zoom3 = next_custom_notification(&mut ws, &mut editor, NOTIFY_SPLIT_ZOOM).await;
    assert_eq!(map_lookup(&zoom3, "zoomed").and_then(|v| v.as_bool()), Some(true));

    ws.send(Message::Binary(
        encode_rpc_request(
            11,
            NVIM_EXEC_LUA,
            vec![
                Value::from("vim.api.nvim_win_close(vim.g.test_zoomed_win, true)"),
                Value::Array(vec![]),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();
    let auto_unzoom = next_custom_notification(&mut ws, &mut editor, NOTIFY_SPLIT_ZOOM).await;
    assert_eq!(map_lookup(&auto_unzoom, "zoomed").and_then(|v| v.as_bool()), Some(false));

    let post_close_dims = eval_nvim(
        &mut ws,
        12,
        "[luaeval('require(\"webnvim.split_zoom\").is_zoomed()'), len(nvim_tabpage_list_wins(0)), winwidth(0), winheight(0)]",
    )
    .await;
    let pcd = post_close_dims.as_array().unwrap();
    assert_eq!(pcd[0].as_bool(), Some(false));
    assert_eq!(pcd[1].as_i64(), Some(2));
    assert!(pcd[2].as_i64().unwrap() >= 10, "remaining split should be equalized, width: {:?}", pcd[2]);
    assert!(pcd[3].as_i64().unwrap() >= 10, "remaining split should be equalized, height: {:?}", pcd[3]);

    // 5. Single-window tabpage refuses to enter zoomed state
    ws.send(Message::Binary(
        encode_rpc_request(
            13,
            NVIM_EXEC_LUA,
            vec![
                Value::from("vim.cmd('only'); return require('webnvim.split_zoom').zoom()"),
                Value::Array(vec![]),
            ],
        )
        .into(),
    ))
    .await
    .unwrap();
    let single_zoom = next_custom_notification(&mut ws, &mut editor, NOTIFY_SPLIT_ZOOM).await;
    assert_eq!(map_lookup(&single_zoom, "zoomed").and_then(|v| v.as_bool()), Some(false));

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

async fn exec_rpc_with_notifications(
    ws: &mut WsStream,
    editor: &mut EditorState,
    msgid: u64,
    rpc_method: &str,
    rpc_params: Vec<Value>,
    notify_method: &str,
) -> (Value, Vec<Value>) {
    let req = encode_rpc_request(msgid, rpc_method, rpc_params);
    ws.send(Message::Binary(req.into())).await.unwrap();
    let mut notifications = Vec::new();
    let res = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                let _ = decode_rpc_frame(&bytes, editor);
                if let Some(payload) = decode_rpc_notification(&bytes, notify_method) {
                    notifications.push(payload);
                }
                if let Some((id, err, res)) = decode_rpc_response(&bytes) {
                    if id == msgid {
                        assert!(err.is_nil(), "{rpc_method} error: {err:?}");
                        return res;
                    }
                }
            }
        }
        panic!("websocket closed before {rpc_method}({msgid}) response");
    })
    .await
    .unwrap_or_else(|_| panic!("timeout waiting for {rpc_method}({msgid})"));
    (res, notifications)
}

async fn exec_lua_with_notifications(
    ws: &mut WsStream,
    editor: &mut EditorState,
    msgid: u64,
    code: &str,
    method: &str,
) -> (Value, Vec<Value>) {
    exec_rpc_with_notifications(
        ws,
        editor,
        msgid,
        NVIM_EXEC_LUA,
        vec![Value::from(code), Value::Array(vec![])],
        method,
    )
    .await
}

async fn connect_and_attach_ui(base_url: &str, cols: u16, rows: u16) -> (WsStream, EditorState) {
    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");
    let editor = attach_ui_with(&mut ws, 1, cols, rows, true, |_| true).await;
    (ws, editor)
}

#[tokio::test]
async fn lua_split_zoom_exits_on_new_split_and_ignores_floating_windows() {
    let workdir = TempDir::new().unwrap();
    let file_a = workdir.path().join("a.txt");
    let file_b = workdir.path().join("b.txt");
    std::fs::write(&file_a, "alpha\n").unwrap();
    std::fs::write(&file_b, "beta\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(file_a),
            ..Default::default()
        },
        None,
    )
    .await;

    let (mut ws, mut editor) = connect_and_attach_ui(&base_url, 100, 40).await;

    // Set non-default winminwidth/winminheight, create initial split, and zoom.
    let setup_zoom_lua = format!(
        "vim.o.winwidth = 3; \
         vim.o.winminwidth = 3; \
         vim.o.winheight = 2; \
         vim.o.winminheight = 2; \
         vim.cmd('vsplit ' .. vim.fn.fnameescape({:?})); \
         return require('webnvim.split_zoom').zoom()",
        file_b.to_string_lossy()
    );
    let (zoom_res, zoom_notifs) = exec_lua_with_notifications(
        &mut ws,
        &mut editor,
        2,
        &setup_zoom_lua,
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    assert_eq!(map_lookup(&zoom_res, "zoomed").and_then(|v| v.as_bool()), Some(true));
    assert!(
        zoom_notifs
            .iter()
            .any(|n| map_lookup(n, "zoomed").and_then(|v| v.as_bool()) == Some(true)),
        "expected zoomed=true notification: {zoom_notifs:?}"
    );

    // 1. Opening a floating window while zoomed must preserve zoom state and emit no unzoom.
    let float_lua = "local buf = vim.api.nvim_create_buf(false, true); \
        local fw = vim.api.nvim_open_win(buf, true, { relative = 'editor', row = 2, col = 2, width = 20, height = 8 }); \
        return { float_win = fw, zoomed = require('webnvim.split_zoom').is_zoomed(), winminwidth = vim.o.winminwidth, winminheight = vim.o.winminheight }";
    let (float_res, float_notifs) =
        exec_lua_with_notifications(&mut ws, &mut editor, 3, float_lua, NOTIFY_SPLIT_ZOOM).await;
    assert!(
        float_notifs.is_empty(),
        "opening a floating window must not emit split_zoom unzoom: {float_notifs:?}"
    );
    assert_eq!(map_lookup(&float_res, "zoomed").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(map_lookup(&float_res, "winminwidth").and_then(|v| v.as_i64()), Some(0));
    assert_eq!(map_lookup(&float_res, "winminheight").and_then(|v| v.as_i64()), Some(0));
    let float_win = map_lookup(&float_res, "float_win").and_then(|v| v.as_u64()).unwrap();

    // Close float before testing :vsplit.
    let (close_float_res, _) = exec_lua_with_notifications(
        &mut ws,
        &mut editor,
        4,
        &format!("vim.api.nvim_win_close({float_win}, true); return require('webnvim.split_zoom').is_zoomed()"),
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    assert_eq!(close_float_res.as_bool(), Some(true));

    // 2. Opening :vsplit while zoomed must exit zoom, restore winminwidth/winminheight,
    //    equalize so no split remains collapsed at 0, and emit webnvim_split_zoom(zoomed=false).
    let vsplit_lua = "vim.cmd('vsplit'); \
        local wins = {}; \
        for _, w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do \
          local cfg = vim.api.nvim_win_get_config(w); \
          if cfg.relative == nil or cfg.relative == '' then \
            table.insert(wins, { id = w, width = vim.api.nvim_win_get_width(w), height = vim.api.nvim_win_get_height(w) }); \
          end; \
        end; \
        return { zoomed = require('webnvim.split_zoom').is_zoomed(), winminwidth = vim.o.winminwidth, winminheight = vim.o.winminheight, wins = wins }";
    let (vsplit_res, vsplit_notifs) =
        exec_lua_with_notifications(&mut ws, &mut editor, 5, vsplit_lua, NOTIFY_SPLIT_ZOOM).await;
    assert_eq!(map_lookup(&vsplit_res, "zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(map_lookup(&vsplit_res, "winminwidth").and_then(|v| v.as_i64()), Some(3));
    assert_eq!(map_lookup(&vsplit_res, "winminheight").and_then(|v| v.as_i64()), Some(2));
    let vsplit_wins = map_lookup(&vsplit_res, "wins").and_then(|v| v.as_array()).unwrap();
    assert_eq!(vsplit_wins.len(), 3);
    for w in vsplit_wins {
        let width = map_lookup(w, "width").and_then(|v| v.as_i64()).unwrap();
        let height = map_lookup(w, "height").and_then(|v| v.as_i64()).unwrap();
        assert!(width > 0, "split should not remain collapsed at 0 width: {w:?}");
        assert!(height > 0, "split should not remain collapsed at 0 height: {w:?}");
    }
    let vsplit_unzoom_notif = vsplit_notifs
        .iter()
        .rfind(|n| map_lookup(n, "zoomed").and_then(|v| v.as_bool()) == Some(false))
        .expect("expected zoomed=false notification after :vsplit");
    let notif_win_id = map_lookup(vsplit_unzoom_notif, "win_id")
        .and_then(|v| v.as_u64())
        .unwrap();
    assert!(
        vsplit_wins
            .iter()
            .any(|w| map_lookup(w, "id").and_then(|v| v.as_u64()) == Some(notif_win_id)),
        "notification win_id {notif_win_id} should be a normal split window: {vsplit_wins:?}"
    );

    // 3. Re-zoom and verify :split while zoomed also exits zoom cleanly.
    let (rezoom_res, _) = exec_lua_with_notifications(
        &mut ws,
        &mut editor,
        6,
        "return require('webnvim.split_zoom').zoom()",
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    assert_eq!(map_lookup(&rezoom_res, "zoomed").and_then(|v| v.as_bool()), Some(true));

    let split_lua = "vim.cmd('split'); \
        local wins = {}; \
        for _, w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do \
          local cfg = vim.api.nvim_win_get_config(w); \
          if cfg.relative == nil or cfg.relative == '' then \
            table.insert(wins, { id = w, width = vim.api.nvim_win_get_width(w), height = vim.api.nvim_win_get_height(w) }); \
          end; \
        end; \
        return { zoomed = require('webnvim.split_zoom').is_zoomed(), winminwidth = vim.o.winminwidth, winminheight = vim.o.winminheight, wins = wins }";
    let (split_res, split_notifs) =
        exec_lua_with_notifications(&mut ws, &mut editor, 7, split_lua, NOTIFY_SPLIT_ZOOM).await;
    assert_eq!(map_lookup(&split_res, "zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(map_lookup(&split_res, "winminwidth").and_then(|v| v.as_i64()), Some(3));
    assert_eq!(map_lookup(&split_res, "winminheight").and_then(|v| v.as_i64()), Some(2));
    let split_wins = map_lookup(&split_res, "wins").and_then(|v| v.as_array()).unwrap();
    assert_eq!(split_wins.len(), 4);
    for w in split_wins {
        let width = map_lookup(w, "width").and_then(|v| v.as_i64()).unwrap();
        let height = map_lookup(w, "height").and_then(|v| v.as_i64()).unwrap();
        assert!(width > 0, "split should not remain collapsed at 0 width after :split: {w:?}");
        assert!(height > 0, "split should not remain collapsed at 0 height after :split: {w:?}");
    }
    assert!(
        split_notifs
            .iter()
            .any(|n| map_lookup(n, "zoomed").and_then(|v| v.as_bool()) == Some(false)),
        "expected zoomed=false notification after :split: {split_notifs:?}"
    );

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn lua_split_zoom_restore_and_state_handle_focused_floating_windows() {
    let workdir = TempDir::new().unwrap();
    let file_a = workdir.path().join("a.txt");
    let file_b = workdir.path().join("b.txt");
    std::fs::write(&file_a, "alpha\n").unwrap();
    std::fs::write(&file_b, "beta\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(file_a),
            ..Default::default()
        },
        None,
    )
    .await;

    let (mut ws, mut editor) = connect_and_attach_ui(&base_url, 100, 40).await;

    // Create two splits with custom widths, zoom on win_b, then open and focus a floating window.
    let setup_lua = format!(
        "local win_a = vim.api.nvim_get_current_win(); \
         vim.cmd('vsplit ' .. vim.fn.fnameescape({:?})); \
         local win_b = vim.api.nvim_get_current_win(); \
         vim.api.nvim_win_set_width(win_b, 32); \
         local pre_widths = {{ [tostring(win_a)] = vim.api.nvim_win_get_width(win_a), [tostring(win_b)] = vim.api.nvim_win_get_width(win_b) }}; \
         require('webnvim.split_zoom').zoom(); \
         local buf = vim.api.nvim_create_buf(false, true); \
         local float_win = vim.api.nvim_open_win(buf, true, {{ relative = 'editor', row = 2, col = 2, width = 20, height = 8 }}); \
         return {{ win_a = win_a, win_b = win_b, float_win = float_win, pre_widths = pre_widths }}",
        file_b.to_string_lossy()
    );
    let (setup_res, _) =
        exec_lua_with_notifications(&mut ws, &mut editor, 2, &setup_lua, NOTIFY_SPLIT_ZOOM).await;
    let win_a = map_lookup(&setup_res, "win_a").and_then(|v| v.as_u64()).unwrap();
    let win_b = map_lookup(&setup_res, "win_b").and_then(|v| v.as_u64()).unwrap();
    let float_win = map_lookup(&setup_res, "float_win").and_then(|v| v.as_u64()).unwrap();
    let pre_widths = map_lookup(&setup_res, "pre_widths").unwrap().clone();

    // 1. M.state() while float is focused must return a normal win_id without stealing float focus.
    let state_lua = "local sz = require('webnvim.split_zoom'); \
        local st = sz.state(); \
        return { state = st, cur_win = vim.api.nvim_get_current_win() }";
    let (state_res, state_notifs) =
        exec_lua_with_notifications(&mut ws, &mut editor, 3, state_lua, NOTIFY_SPLIT_ZOOM).await;
    assert!(state_notifs.is_empty());
    let state_obj = map_lookup(&state_res, "state").unwrap();
    let state_win_id = map_lookup(state_obj, "win_id").and_then(|v| v.as_u64()).unwrap();
    assert_eq!(map_lookup(state_obj, "zoomed").and_then(|v| v.as_bool()), Some(true));
    assert_ne!(state_win_id, float_win, "state().win_id must not be the floating window");
    assert!(
        state_win_id == win_a || state_win_id == win_b,
        "state().win_id should be a normal split win ({win_a} or {win_b}), got {state_win_id}"
    );
    assert_eq!(
        map_lookup(&state_res, "cur_win").and_then(|v| v.as_u64()),
        Some(float_win),
        "M.state() must not steal focus from the floating window"
    );

    // 2. M.restore() while float is focused must focus a normal window, restore proportions,
    //    and emit webnvim_split_zoom(zoomed=false, win_id=normal_win).
    let restore_lua = format!(
        "local ret = require('webnvim.split_zoom').restore(); \
         local post_widths = {{ [tostring({win_a})] = vim.api.nvim_win_get_width({win_a}), [tostring({win_b})] = vim.api.nvim_win_get_width({win_b}) }}; \
         return {{ ret = ret, cur_win = vim.api.nvim_get_current_win(), zoomed = require('webnvim.split_zoom').is_zoomed(), post_widths = post_widths }}"
    );
    let (restore_res, restore_notifs) =
        exec_lua_with_notifications(&mut ws, &mut editor, 4, &restore_lua, NOTIFY_SPLIT_ZOOM).await;
    let cur_win_after_restore = map_lookup(&restore_res, "cur_win").and_then(|v| v.as_u64()).unwrap();
    assert_ne!(
        cur_win_after_restore, float_win,
        "M.restore() must focus a normal window instead of leaving the floating window focused"
    );
    assert!(
        cur_win_after_restore == win_a || cur_win_after_restore == win_b,
        "focused window after restore should be a normal split ({win_a} or {win_b}), got {cur_win_after_restore}"
    );
    assert_eq!(map_lookup(&restore_res, "zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(map_lookup(&restore_res, "post_widths").unwrap(), &pre_widths);

    let restore_notif = restore_notifs
        .iter()
        .rfind(|n| map_lookup(n, "zoomed").and_then(|v| v.as_bool()) == Some(false))
        .expect("expected zoomed=false notification from M.restore()");
    let restore_notif_win = map_lookup(restore_notif, "win_id").and_then(|v| v.as_u64()).unwrap();
    assert_ne!(restore_notif_win, float_win);
    assert!(
        restore_notif_win == win_a || restore_notif_win == win_b,
        "restore notification win_id should be a normal split window, got {restore_notif_win}"
    );

    // 3. M.state() while unzoomed and float is focused also returns a normal win_id without stealing focus.
    let unzoomed_state_lua = format!(
        "vim.api.nvim_set_current_win({float_win}); \
         local st = require('webnvim.split_zoom').state(); \
         return {{ state = st, cur_win = vim.api.nvim_get_current_win() }}"
    );
    let (unzoomed_state_res, _) = exec_lua_with_notifications(
        &mut ws,
        &mut editor,
        5,
        &unzoomed_state_lua,
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    let st2 = map_lookup(&unzoomed_state_res, "state").unwrap();
    let st2_win_id = map_lookup(st2, "win_id").and_then(|v| v.as_u64()).unwrap();
    assert_eq!(map_lookup(st2, "zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_ne!(st2_win_id, float_win);
    assert!(st2_win_id == win_a || st2_win_id == win_b);
    assert_eq!(
        map_lookup(&unzoomed_state_res, "cur_win").and_then(|v| v.as_u64()),
        Some(float_win),
        "M.state() must preserve float focus when unzoomed"
    );

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn lua_split_zoom_isolates_tabs_emits_tabenter_and_supports_user_command() {
    let workdir = TempDir::new().unwrap();
    let file_a = workdir.path().join("a.txt");
    let file_b = workdir.path().join("b.txt");
    let file_c = workdir.path().join("c.txt");
    let file_d = workdir.path().join("d.txt");
    std::fs::write(&file_a, "alpha\n").unwrap();
    std::fs::write(&file_b, "beta\n").unwrap();
    std::fs::write(&file_c, "gamma\n").unwrap();
    std::fs::write(&file_d, "delta\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server_with_options(TestServerOptions {
        nvim_config: NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(file_a),
            ..Default::default()
        },
        ..Default::default()
    })
    .await;

    let (mut ws, mut editor) = connect_and_attach_ui(&base_url, 100, 40).await;

    // Setup two tabs, each with two splits of distinct non-equal widths, then focus tab1.
    let setup_tabs_lua = format!(
        "vim.o.winwidth = 3; \
         vim.o.winminwidth = 3; \
         vim.o.winheight = 2; \
         vim.o.winminheight = 2; \
         local tab1 = vim.api.nvim_get_current_tabpage(); \
         local t1_win_a = vim.api.nvim_get_current_win(); \
         vim.cmd('vsplit ' .. vim.fn.fnameescape({:?})); \
         local t1_win_b = vim.api.nvim_get_current_win(); \
         vim.api.nvim_win_set_width(t1_win_b, 30); \
         local t1_widths = {{ [tostring(t1_win_a)] = vim.api.nvim_win_get_width(t1_win_a), [tostring(t1_win_b)] = vim.api.nvim_win_get_width(t1_win_b) }}; \
         vim.cmd('tabnew ' .. vim.fn.fnameescape({:?})); \
         local tab2 = vim.api.nvim_get_current_tabpage(); \
         local t2_win_c = vim.api.nvim_get_current_win(); \
         vim.cmd('vsplit ' .. vim.fn.fnameescape({:?})); \
         local t2_win_d = vim.api.nvim_get_current_win(); \
         vim.api.nvim_win_set_width(t2_win_d, 26); \
         local t2_widths = {{ [tostring(t2_win_c)] = vim.api.nvim_win_get_width(t2_win_c), [tostring(t2_win_d)] = vim.api.nvim_win_get_width(t2_win_d) }}; \
         vim.api.nvim_set_current_tabpage(tab1); \
         return {{ tab1 = tab1, tab2 = tab2, t1_win_a = t1_win_a, t1_win_b = t1_win_b, t2_win_c = t2_win_c, t2_win_d = t2_win_d, t1_widths = t1_widths, t2_widths = t2_widths }}",
        file_b.to_string_lossy(),
        file_c.to_string_lossy(),
        file_d.to_string_lossy(),
    );
    let (setup_res, _) =
        exec_lua_with_notifications(&mut ws, &mut editor, 2, &setup_tabs_lua, NOTIFY_SPLIT_ZOOM)
            .await;
    let tab1 = map_lookup(&setup_res, "tab1").and_then(|v| v.as_u64()).unwrap();
    let tab2 = map_lookup(&setup_res, "tab2").and_then(|v| v.as_u64()).unwrap();
    let t1_win_a = map_lookup(&setup_res, "t1_win_a").and_then(|v| v.as_u64()).unwrap();
    let t1_win_b = map_lookup(&setup_res, "t1_win_b").and_then(|v| v.as_u64()).unwrap();
    let t2_win_c = map_lookup(&setup_res, "t2_win_c").and_then(|v| v.as_u64()).unwrap();
    let t2_win_d = map_lookup(&setup_res, "t2_win_d").and_then(|v| v.as_u64()).unwrap();
    let t1_widths = map_lookup(&setup_res, "t1_widths").unwrap().clone();
    let t2_widths = map_lookup(&setup_res, "t2_widths").unwrap().clone();

    // 1. :WebnvimSplitZoom toggles zoom on tab1 and emits NOTIFY_SPLIT_ZOOM without touching tab2.
    let (_, cmd1_notifs) = exec_rpc_with_notifications(
        &mut ws,
        &mut editor,
        3,
        NVIM_COMMAND,
        vec![Value::from("WebnvimSplitZoom")],
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    let notif1 = cmd1_notifs
        .last()
        .expect("expected NOTIFY_SPLIT_ZOOM from :WebnvimSplitZoom on tab1");
    assert_eq!(map_lookup(notif1, "zoomed").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(map_lookup(notif1, "tabpage").and_then(|v| v.as_u64()), Some(tab1));
    assert_eq!(map_lookup(notif1, "win_id").and_then(|v| v.as_u64()), Some(t1_win_b));

    let check_after_t1_zoom = format!(
        "local sz = require('webnvim.split_zoom'); \
         return {{ \
           t1_zoomed = sz.is_zoomed({tab1}), \
           t2_zoomed = sz.is_zoomed({tab2}), \
           t1_win_b_w = vim.api.nvim_win_get_width({t1_win_b}), \
           t2_widths = {{ [tostring({t2_win_c})] = vim.api.nvim_win_get_width({t2_win_c}), [tostring({t2_win_d})] = vim.api.nvim_win_get_width({t2_win_d}) }}, \
           winminwidth = vim.o.winminwidth, \
           winminheight = vim.o.winminheight \
         }}"
    );
    let (res1, _) = exec_lua_with_notifications(
        &mut ws,
        &mut editor,
        4,
        &check_after_t1_zoom,
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    assert_eq!(map_lookup(&res1, "t1_zoomed").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(map_lookup(&res1, "t2_zoomed").and_then(|v| v.as_bool()), Some(false));
    assert!(map_lookup(&res1, "t1_win_b_w").and_then(|v| v.as_i64()).unwrap() > 80);
    assert_eq!(map_lookup(&res1, "t2_widths").unwrap(), &t2_widths);
    assert_eq!(map_lookup(&res1, "winminwidth").and_then(|v| v.as_i64()), Some(0));
    assert_eq!(map_lookup(&res1, "winminheight").and_then(|v| v.as_i64()), Some(0));

    // 2. Switching to tab2 emits TabEnter NOTIFY_SPLIT_ZOOM with zoomed=false and tab2's active win_id.
    let (_, enter_t2_notifs) = exec_lua_with_notifications(
        &mut ws,
        &mut editor,
        5,
        &format!("vim.api.nvim_set_current_tabpage({tab2})"),
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    let enter_t2 = enter_t2_notifs
        .last()
        .expect("expected TabEnter NOTIFY_SPLIT_ZOOM when entering tab2");
    assert_eq!(map_lookup(enter_t2, "zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(map_lookup(enter_t2, "tabpage").and_then(|v| v.as_u64()), Some(tab2));
    assert_eq!(map_lookup(enter_t2, "win_id").and_then(|v| v.as_u64()), Some(t2_win_d));

    // 3. Zoom tab2 via :WebnvimSplitZoom -> both tabs are independently zoomed.
    let (_, cmd2_notifs) = exec_rpc_with_notifications(
        &mut ws,
        &mut editor,
        6,
        NVIM_COMMAND,
        vec![Value::from("WebnvimSplitZoom")],
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    let notif2 = cmd2_notifs
        .last()
        .expect("expected NOTIFY_SPLIT_ZOOM from :WebnvimSplitZoom on tab2");
    assert_eq!(map_lookup(notif2, "zoomed").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(map_lookup(notif2, "tabpage").and_then(|v| v.as_u64()), Some(tab2));
    assert_eq!(map_lookup(notif2, "win_id").and_then(|v| v.as_u64()), Some(t2_win_d));

    // 4. Switching back to tab1 emits TabEnter NOTIFY_SPLIT_ZOOM with zoomed=true.
    let (_, enter_t1_notifs) = exec_lua_with_notifications(
        &mut ws,
        &mut editor,
        7,
        &format!("vim.api.nvim_set_current_tabpage({tab1})"),
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    let enter_t1 = enter_t1_notifs
        .last()
        .expect("expected TabEnter NOTIFY_SPLIT_ZOOM when returning to zoomed tab1");
    assert_eq!(map_lookup(enter_t1, "zoomed").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(map_lookup(enter_t1, "tabpage").and_then(|v| v.as_u64()), Some(tab1));
    assert_eq!(map_lookup(enter_t1, "win_id").and_then(|v| v.as_u64()), Some(t1_win_b));

    // 5. :WebnvimSplitZoom on tab1 restores tab1 proportions while keeping tab2 zoomed and winmin*=0.
    let (_, cmd3_notifs) = exec_rpc_with_notifications(
        &mut ws,
        &mut editor,
        8,
        NVIM_COMMAND,
        vec![Value::from("WebnvimSplitZoom")],
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    let notif3 = cmd3_notifs
        .last()
        .expect("expected NOTIFY_SPLIT_ZOOM when unzooming tab1");
    assert_eq!(map_lookup(notif3, "zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(map_lookup(notif3, "tabpage").and_then(|v| v.as_u64()), Some(tab1));
    assert_eq!(map_lookup(notif3, "win_id").and_then(|v| v.as_u64()), Some(t1_win_b));

    let check_after_t1_restore = format!(
        "local sz = require('webnvim.split_zoom'); \
         return {{ \
           t1_zoomed = sz.is_zoomed({tab1}), \
           t2_zoomed = sz.is_zoomed({tab2}), \
           t1_widths = {{ [tostring({t1_win_a})] = vim.api.nvim_win_get_width({t1_win_a}), [tostring({t1_win_b})] = vim.api.nvim_win_get_width({t1_win_b}) }}, \
           winminwidth = vim.o.winminwidth, \
           winminheight = vim.o.winminheight \
         }}"
    );
    let (res2, _) = exec_lua_with_notifications(
        &mut ws,
        &mut editor,
        9,
        &check_after_t1_restore,
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    assert_eq!(map_lookup(&res2, "t1_zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(map_lookup(&res2, "t2_zoomed").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(map_lookup(&res2, "t1_widths").unwrap(), &t1_widths);
    assert_eq!(map_lookup(&res2, "winminwidth").and_then(|v| v.as_i64()), Some(0));
    assert_eq!(map_lookup(&res2, "winminheight").and_then(|v| v.as_i64()), Some(0));

    // 6. Switch to tab2 (TabEnter emits zoomed=true), then unzoom tab2 via :WebnvimSplitZoom;
    //    tab2 widths and global winminwidth/winminheight restore cleanly.
    let (_, enter_t2_zoomed_notifs) = exec_lua_with_notifications(
        &mut ws,
        &mut editor,
        10,
        &format!("vim.api.nvim_set_current_tabpage({tab2})"),
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    let enter_t2_zoomed = enter_t2_zoomed_notifs
        .last()
        .expect("expected TabEnter NOTIFY_SPLIT_ZOOM when entering zoomed tab2");
    assert_eq!(map_lookup(enter_t2_zoomed, "zoomed").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(map_lookup(enter_t2_zoomed, "tabpage").and_then(|v| v.as_u64()), Some(tab2));

    let (_, cmd4_notifs) = exec_rpc_with_notifications(
        &mut ws,
        &mut editor,
        11,
        NVIM_COMMAND,
        vec![Value::from("WebnvimSplitZoom")],
        NOTIFY_SPLIT_ZOOM,
    )
    .await;
    let notif4 = cmd4_notifs
        .last()
        .expect("expected NOTIFY_SPLIT_ZOOM when unzooming tab2");
    assert_eq!(map_lookup(notif4, "zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(map_lookup(notif4, "tabpage").and_then(|v| v.as_u64()), Some(tab2));

    let check_final = format!(
        "local sz = require('webnvim.split_zoom'); \
         return {{ \
           t1_zoomed = sz.is_zoomed({tab1}), \
           t2_zoomed = sz.is_zoomed({tab2}), \
           t2_widths = {{ [tostring({t2_win_c})] = vim.api.nvim_win_get_width({t2_win_c}), [tostring({t2_win_d})] = vim.api.nvim_win_get_width({t2_win_d}) }}, \
           winminwidth = vim.o.winminwidth, \
           winminheight = vim.o.winminheight \
         }}"
    );
    let (res3, _) =
        exec_lua_with_notifications(&mut ws, &mut editor, 12, &check_final, NOTIFY_SPLIT_ZOOM)
            .await;
    assert_eq!(map_lookup(&res3, "t1_zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(map_lookup(&res3, "t2_zoomed").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(map_lookup(&res3, "t2_widths").unwrap(), &t2_widths);
    assert_eq!(map_lookup(&res3, "winminwidth").and_then(|v| v.as_i64()), Some(3));
    assert_eq!(map_lookup(&res3, "winminheight").and_then(|v| v.as_i64()), Some(2));

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn special_filenames_and_leading_cli_tokens_open_literally_without_injection() {
    let workdir = TempDir::new().unwrap();

    let plus_cmd_name = "+!touch pwned_spawn.txt";
    let dash_flag_name = "-flag.txt";
    let double_dash_name = "--cmd=echo_pwned.txt";
    let percent_hash_name = "100%done#1.md";
    let spaces_quotes_name = "notes with spaces & 'quotes'.md";
    let open_plus_name = "+!touch pwned_open.txt";

    for (name, body) in [
        (plus_cmd_name, "literal plus file\n"),
        (dash_flag_name, "literal dash file\n"),
        (double_dash_name, "literal double-dash file\n"),
        (percent_hash_name, "# 100% done\n"),
        (spaces_quotes_name, "quoted spaces content\n"),
        (open_plus_name, "literal open plus file\n"),
    ] {
        std::fs::write(workdir.path().join(name), body).unwrap();
    }

    let config_dir = TempDir::new().unwrap();
    let config_path = config_dir.path().join("settings.json");
    let settings = ServerSettings {
        default_base_dir: workdir.path().to_string_lossy().into_owned(),
        ephemeral_ttl_secs: DEFAULT_EPHEMERAL_TTL_SECS,
    };
    std::fs::write(&config_path, serde_json::to_string_pretty(&settings).unwrap()).unwrap();

    let (base_url, state, handle) = spawn_test_server_with_config(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        None,
        config_path,
    )
    .await;

    let client = reqwest::Client::new();

    // 1. POST /api/sessions with leading `+`, `-`, and `--` filenames must not execute commands or parse flags
    for initial_name in [plus_cmd_name, dash_flag_name, double_dash_name] {
        let create_resp = client
            .post(format!("{base_url}{SESSIONS_ROUTE}"))
            .json(&CreateSessionRequest {
                title: None,
                cwd: Some(workdir.path().to_string_lossy().into_owned()),
                file: Some(initial_name.to_string()),
                pinned: Some(false),
            })
            .send()
            .await
            .unwrap();
        assert_eq!(
            create_resp.status(),
            201,
            "expected 201 creating session for {initial_name:?}"
        );
        let created: SessionInfo = create_resp.json().await.unwrap();

        let bufs: SessionBuffersResponse = client
            .get(format!("{base_url}{SESSIONS_ROUTE}/{}/buffers", created.id))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            bufs.buffers
                .iter()
                .any(|b| b.rel_path.as_deref() == Some(initial_name) && b.current),
            "expected {initial_name:?} as current buffer on spawn: {:?}",
            bufs.buffers
        );
    }

    assert!(
        !workdir.path().join("pwned_spawn.txt").exists(),
        "plus-cmd filename must not execute shell command on spawn"
    );

    // 2. POST /api/sessions/:id/open with %, #, spaces/quotes, and leading -/+ filenames
    for target_name in [
        percent_hash_name,
        spaces_quotes_name,
        open_plus_name,
        dash_flag_name,
    ] {
        let open_resp = client
            .post(format!("{base_url}{SESSIONS_ROUTE}/default/open"))
            .json(&OpenInSessionRequest {
                path: Some(target_name.to_string()),
                bufnr: None,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(
            open_resp.status(),
            200,
            "expected 200 opening {target_name:?}"
        );

        let bufs: SessionBuffersResponse = client
            .get(format!("{base_url}{SESSIONS_ROUTE}/default/buffers"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            bufs.buffers
                .iter()
                .any(|b| b.rel_path.as_deref() == Some(target_name) && b.current),
            "expected {target_name:?} as current buffer after :edit: {:?}",
            bufs.buffers
        );
    }

    assert!(
        !workdir.path().join("pwned_open.txt").exists(),
        "plus-cmd filename must not execute shell command on :edit"
    );

    // 3. Switching back to an existing special-character buffer by bufnr continues to work
    let bufs_now: SessionBuffersResponse = client
        .get(format!("{base_url}{SESSIONS_ROUTE}/default/buffers"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let special_bufnr = bufs_now
        .buffers
        .iter()
        .find(|b| b.rel_path.as_deref() == Some(percent_hash_name))
        .expect("100%done#1.md listed in buffers")
        .bufnr;

    let switch_resp = client
        .post(format!("{base_url}{SESSIONS_ROUTE}/default/open"))
        .json(&OpenInSessionRequest {
            path: None,
            bufnr: Some(special_bufnr),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(switch_resp.status(), 200);

    let bufs_after_switch: SessionBuffersResponse = client
        .get(format!("{base_url}{SESSIONS_ROUTE}/default/buffers"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        bufs_after_switch
            .buffers
            .iter()
            .any(|b| b.bufnr == special_bufnr && b.current),
        "expected {percent_hash_name:?} buffer to be active again: {:?}",
        bufs_after_switch.buffers
    );

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn lua_image_shared_buffer_split_close_and_switch_preserves_surviving_split() {
    let workdir = TempDir::new().unwrap();
    let img_path = workdir.path().join("shared.png");
    std::fs::write(&img_path, b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR").unwrap();
    let target_file = workdir.path().join("shared.txt");
    std::fs::write(&target_file, "line 1\nline 2\nline 3\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(target_file),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    let mut editor = attach_ui_with(&mut ws, 1, 80, 24, true, |_| true).await;

    // Two windows w1 (focused) and w2 (unfocused) showing the same buffer buf1
    let img_escaped = img_path.to_string_lossy().replace('\'', "''");
    let setup_cmd = format!(
        "lua local img = require('webnvim.image'); \
         vim.g.test_w1 = vim.api.nvim_get_current_win(); \
         vim.g.test_b1 = vim.api.nvim_get_current_buf(); \
         vim.cmd('vsplit'); \
         vim.g.test_w2 = vim.api.nvim_get_current_win(); \
         vim.g.test_b2 = vim.api.nvim_create_buf(false, true); \
         vim.api.nvim_set_current_win(vim.g.test_w1); \
         img.place({{ id = 'img_w1', path = '{img_escaped}', win = vim.g.test_w1, buf = vim.g.test_b1, row = 1, col = 1 }}); \
         img.place({{ id = 'img_w2', path = '{img_escaped}', win = vim.g.test_w2, buf = vim.g.test_b1, row = 1, col = 1 }})"
    );
    ws.send(Message::Binary(
        encode_rpc_request(2, NVIM_COMMAND, vec![Value::from(setup_cmd)]).into(),
    ))
    .await
    .unwrap();

    for expected_id in ["img_w1", "img_w2"] {
        let p = next_image_notification(&mut ws, &mut editor).await;
        assert_eq!(
            map_lookup(&p, "action").and_then(|v| v.as_str()),
            Some(IMAGE_ACTION_PLACE)
        );
        assert_eq!(
            map_lookup(&p, "image_id").and_then(|v| v.as_str()),
            Some(expected_id)
        );
    }

    // 1. Switch unfocused w2 to another buffer while w1 stays focused -> clears ONLY img_w2
    ws.send(Message::Binary(
        encode_rpc_request(
            3,
            NVIM_COMMAND,
            vec![Value::from("lua vim.api.nvim_win_set_buf(vim.g.test_w2, vim.g.test_b2)")],
        )
        .into(),
    ))
    .await
    .unwrap();

    let switch_clear = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&switch_clear, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_CLEAR)
    );
    assert_eq!(
        map_lookup(&switch_clear, "image_id").and_then(|v| v.as_str()),
        Some("img_w2")
    );
    assert_eq!(
        eval_nvim(
            &mut ws,
            4,
            "luaeval(\"require('webnvim.image').get_placements().img_w1 ~= nil and require('webnvim.image').get_placements().img_w2 == nil\")"
        )
        .await
        .as_bool(),
        Some(true)
    );

    // 2. Switch w2 back to shared buf1, place img_w2_b on w2, then close unfocused w2 -> clears ONLY img_w2_b
    let re_place_cmd = format!(
        "lua vim.api.nvim_win_set_buf(vim.g.test_w2, vim.g.test_b1); \
         require('webnvim.image').place({{ id = 'img_w2_b', path = '{img_escaped}', win = vim.g.test_w2, buf = vim.g.test_b1, row = 1, col = 1 }})"
    );
    ws.send(Message::Binary(
        encode_rpc_request(5, NVIM_COMMAND, vec![Value::from(re_place_cmd)]).into(),
    ))
    .await
    .unwrap();
    let re_place = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&re_place, "image_id").and_then(|v| v.as_str()),
        Some("img_w2_b")
    );

    ws.send(Message::Binary(
        encode_rpc_request(
            6,
            NVIM_COMMAND,
            vec![Value::from("lua vim.api.nvim_win_close(vim.g.test_w2, true)")],
        )
        .into(),
    ))
    .await
    .unwrap();

    let close_clear = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&close_clear, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_CLEAR)
    );
    assert_eq!(
        map_lookup(&close_clear, "image_id").and_then(|v| v.as_str()),
        Some("img_w2_b")
    );

    assert_eq!(
        eval_nvim(
            &mut ws,
            7,
            "luaeval(\"require('webnvim.image').get_placements().img_w1 ~= nil and require('webnvim.image').get_placements().img_w2_b == nil\")"
        )
        .await
        .as_bool(),
        Some(true)
    );

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn lua_image_update_rejects_empty_and_invalid_src_without_mutating() {
    let workdir = TempDir::new().unwrap();
    let img_path = workdir.path().join("valid.png");
    std::fs::write(&img_path, b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.expect("connect ws");

    let mut editor = attach_ui_with(&mut ws, 1, 80, 24, true, |_| true).await;

    let img_escaped = img_path.to_string_lossy().replace('\'', "''");
    ws.send(Message::Binary(
        encode_rpc_request(
            2,
            NVIM_COMMAND,
            vec![Value::from(format!(
                "lua require('webnvim.image').place({{ id = 'upd1', path = '{img_escaped}', row = 2, col = 3 }})"
            ))],
        )
        .into(),
    ))
    .await
    .unwrap();
    let placed = next_image_notification(&mut ws, &mut editor).await;
    assert_eq!(
        map_lookup(&placed, "image_id").and_then(|v| v.as_str()),
        Some("upd1")
    );

    let check_expr = "luaeval(\"(function() \
        local img = require('webnvim.image'); \
        local before = img.get_placements().upd1; \
        local id1, err1 = img.update('upd1', { src = '', row = 9 }); \
        local id2, err2 = img.update('upd1', { path = '' }); \
        local id3, err3 = img.update('upd1', { file = 123 }); \
        local id4, err4 = img.update('missing', { src = '' }); \
        local after = img.get_placements().upd1; \
        return id1 == nil and type(err1) == 'string' \
           and id2 == nil and type(err2) == 'string' \
           and id3 == nil and type(err3) == 'string' \
           and id4 == nil and type(err4) == 'string' \
           and after.src == before.src and after.row == 2; \
    end)()\")";
    assert_eq!(eval_nvim(&mut ws, 3, check_expr).await.as_bool(), Some(true));

    // Confirm no RPC update notification was emitted for the rejected calls
    let unexpected = tokio::time::timeout(Duration::from_millis(150), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some(payload) = decode_rpc_notification(&bytes, NOTIFY_IMAGE) {
                    return Some(payload);
                }
            }
        }
        None
    })
    .await;
    assert!(
        !matches!(unexpected, Ok(Some(_))),
        "rejected M.update must not emit RPC notification: {unexpected:?}"
    );

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn session_image_registry_revokes_detached_cleared_and_pruned_placements_on_reconnect() {
    let workdir = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let temp_cleared = outside.path().join("detached_cleared.png");
    let temp_pruned = outside.path().join("detached_pruned.png");
    let temp_valid = outside.path().join("detached_valid.png");
    std::fs::write(&temp_cleared, b"\x89PNG\r\n\x1a\ncleared").unwrap();
    std::fs::write(&temp_pruned, b"\x89PNG\r\n\x1a\npruned").unwrap();
    std::fs::write(&temp_valid, b"\x89PNG\r\n\x1a\nvalid").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            ..Default::default()
        },
        None,
    )
    .await;

    let client = reqwest::Client::new();
    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws1, _) = connect_async(&ws_url).await.expect("connect ws1");

    let mut editor1 = attach_ui_with(&mut ws1, 1, 80, 24, true, |_| true).await;

    let cleared_escaped = temp_cleared.to_string_lossy().replace('\'', "''");
    let pruned_escaped = temp_pruned.to_string_lossy().replace('\'', "''");
    let valid_escaped = temp_valid.to_string_lossy().replace('\'', "''");
    let place_cmd = format!(
        "lua local img = require('webnvim.image'); \
         vim.g.det_main_win = vim.api.nvim_get_current_win(); \
         img.place({{ id = 'det_valid', path = '{valid_escaped}', win = vim.g.det_main_win, row = 1, col = 1 }}); \
         img.place({{ id = 'det_cleared', path = '{cleared_escaped}', win = vim.g.det_main_win, row = 2, col = 1 }}); \
         vim.cmd('vsplit'); \
         vim.g.det_stale_win = vim.api.nvim_get_current_win(); \
         img.place({{ id = 'det_pruned', path = '{pruned_escaped}', win = vim.g.det_stale_win, row = 3, col = 1 }}); \
         vim.api.nvim_set_current_win(vim.g.det_main_win)"
    );
    ws1.send(Message::Binary(
        encode_rpc_request(2, NVIM_COMMAND, vec![Value::from(place_cmd)]).into(),
    ))
    .await
    .unwrap();
    for expected in ["det_valid", "det_cleared", "det_pruned"] {
        let p = next_image_notification(&mut ws1, &mut editor1).await;
        assert_eq!(
            map_lookup(&p, "image_id").and_then(|v| v.as_str()),
            Some(expected)
        );
    }

    for path in [&temp_valid, &temp_cleared, &temp_pruned] {
        let resp = client
            .get(format!("{base_url}{IMAGES_ROUTE}"))
            .query(&[("path", path.to_string_lossy().as_ref())])
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
    }

    // Disconnect ws1 -> UI detaches
    drop(ws1);
    let (mut ws2, _) = connect_async(&ws_url).await.expect("connect ws2");
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if eval_nvim(&mut ws2, 10, "len(nvim_list_uis())")
                .await
                .as_u64()
                == Some(0)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("daemon should detach UI on ws1 drop");

    // While detached: clear det_cleared on channel 0 and close det_stale_win with noautocmd
    let detached_cmd = "lua require('webnvim.image').clear('det_cleared'); \
                        vim.cmd('noautocmd lua vim.api.nvim_win_close(vim.g.det_stale_win, true)')";
    ws2.send(Message::Binary(
        encode_rpc_request(11, NVIM_COMMAND, vec![Value::from(detached_cmd)]).into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(msg)) = ws2.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some((11, err, _)) = decode_rpc_response(&bytes) {
                    assert!(err.is_nil(), "detached_cmd failed: {err:?}");
                    break;
                }
            }
        }
    })
    .await
    .expect("detached_cmd ack");

    // Re-attach ws2 -> triggers UIEnter -> M.resync() -> sync notification reconciles registry
    send_ui_attach(&mut ws2, 12, 80, 24, true).await;
    let mut editor2 = EditorState::default();
    let sync_payload = next_image_notification(&mut ws2, &mut editor2).await;
    assert_eq!(
        map_lookup(&sync_payload, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_SYNC)
    );

    assert_eq!(
        client
            .get(format!("{base_url}{IMAGES_ROUTE}"))
            .query(&[("path", temp_cleared.to_string_lossy().as_ref())])
            .send()
            .await
            .unwrap()
            .status(),
        403,
        "placement cleared while detached must be revoked on UIEnter resync"
    );
    assert_eq!(
        client
            .get(format!("{base_url}{IMAGES_ROUTE}"))
            .query(&[("path", temp_pruned.to_string_lossy().as_ref())])
            .send()
            .await
            .unwrap()
            .status(),
        403,
        "placement pruned via noautocmd + resync must be revoked on UIEnter resync"
    );
    assert_eq!(
        client
            .get(format!("{base_url}{IMAGES_ROUTE}"))
            .query(&[("path", temp_valid.to_string_lossy().as_ref())])
            .send()
            .await
            .unwrap()
            .status(),
        200,
        "surviving active placement must stay authorized"
    );

    // Clear the final active placement while detached (zero active placements remain) and reconnect
    drop(ws2);
    let (mut ws3, _) = connect_async(&ws_url).await.expect("connect ws3");
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if eval_nvim(&mut ws3, 20, "len(nvim_list_uis())")
                .await
                .as_u64()
                == Some(0)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("daemon should detach UI on ws2 drop");

    ws3.send(Message::Binary(
        encode_rpc_request(
            21,
            NVIM_COMMAND,
            vec![Value::from("lua require('webnvim.image').clear('det_valid')")],
        )
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(msg)) = ws3.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some((21, err, _)) = decode_rpc_response(&bytes) {
                    assert!(err.is_nil());
                    break;
                }
            }
        }
    })
    .await
    .expect("clear last placement while detached");

    send_ui_attach(&mut ws3, 22, 80, 24, true).await;
    let mut editor3 = EditorState::default();
    let empty_sync = next_image_notification(&mut ws3, &mut editor3).await;
    assert_eq!(
        map_lookup(&empty_sync, "action").and_then(|v| v.as_str()),
        Some(IMAGE_ACTION_SYNC)
    );
    assert_eq!(
        client
            .get(format!("{base_url}{IMAGES_ROUTE}"))
            .query(&[("path", temp_valid.to_string_lossy().as_ref())])
            .send()
            .await
            .unwrap()
            .status(),
        403,
        "empty sync on reconnect must revoke the final placement"
    );

    let _ = ws3.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn file_browser_search_limit_truncation_multiterm_and_non_dir_errors() {
    let root = TempDir::new().unwrap();
    let docs_dir = root.path().join("docs");
    let ui_dir = root.path().join("src").join("ui");
    std::fs::create_dir_all(&docs_dir).unwrap();
    std::fs::create_dir_all(&ui_dir).unwrap();

    let readme = root.path().join("README.md");
    std::fs::write(&readme, "# Root\n").unwrap();
    std::fs::write(docs_dir.join("guide.md"), "# Guide\n").unwrap();
    std::fs::write(docs_dir.join("api.md"), "# API\n").unwrap();
    std::fs::write(ui_dir.join("App.ts"), "export const app = 1;\n").unwrap();
    std::fs::write(ui_dir.join("Other.ts"), "export const other = 2;\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server_with_options(TestServerOptions {
        nvim_config: NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(root.path().to_path_buf()),
            initial_file: Some(readme),
            ..Default::default()
        },
        initial_settings: Some(ServerSettings {
            default_base_dir: root.path().to_string_lossy().into_owned(),
            ephemeral_ttl_secs: DEFAULT_EPHEMERAL_TTL_SECS,
        }),
        ..Default::default()
    })
    .await;

    let client = reqwest::Client::new();

    // GET /api/files?path=<regular-file> returns 400
    let file_as_dir_resp = client
        .get(format!("{base_url}{FILES_ROUTE}"))
        .query(&[("path", "README.md")])
        .send()
        .await
        .unwrap();
    assert_eq!(file_as_dir_resp.status(), 400);
    let err_body: serde_json::Value = file_as_dir_resp.json().await.unwrap();
    assert_eq!(err_body["error"], "path is not a directory");

    // GET /api/files/search?limit=2 clamps hits to 2 and sets truncated: true
    let limited_resp = client
        .get(format!("{base_url}{FILES_SEARCH_ROUTE}"))
        .query(&[("limit", "2")])
        .send()
        .await
        .unwrap();
    assert_eq!(limited_resp.status(), 200);
    let limited: FileSearchResponse = limited_resp.json().await.unwrap();
    assert_eq!(limited.hits.len(), 2);
    assert!(
        limited.truncated,
        "expected truncated=true when hits exceed limit=2: {limited:?}"
    );

    // Non-clamped search sets truncated: false
    let full_resp = client
        .get(format!("{base_url}{FILES_SEARCH_ROUTE}"))
        .query(&[("limit", "50")])
        .send()
        .await
        .unwrap();
    assert_eq!(full_resp.status(), 200);
    let full: FileSearchResponse = full_resp.json().await.unwrap();
    assert_eq!(full.hits.len(), 5);
    assert!(!full.truncated);

    // Multi-term whitespace query over HTTP matches only paths matching all terms
    let multi_resp = client
        .get(format!("{base_url}{FILES_SEARCH_ROUTE}"))
        .query(&[("q", "ui app")])
        .send()
        .await
        .unwrap();
    assert_eq!(multi_resp.status(), 200);
    let multi: FileSearchResponse = multi_resp.json().await.unwrap();
    assert!(!multi.truncated);
    let paths: Vec<&str> = multi.hits.iter().map(|h| h.path.as_str()).collect();
    assert_eq!(paths, vec!["src/ui/App.ts"]);

    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn session_open_validation_errors_and_insert_visual_mode_switching() {
    let root = TempDir::new().unwrap();
    let docs_dir = root.path().join("docs");
    std::fs::create_dir_all(&docs_dir).unwrap();

    let readme = root.path().join("README.md");
    let guide = docs_dir.join("guide.md");
    std::fs::write(&readme, "readme line one\nreadme line two\n").unwrap();
    std::fs::write(&guide, "guide line one\nguide line two\n").unwrap();

    let (base_url, state, handle, _config_dir) = spawn_test_server_with_options(TestServerOptions {
        nvim_config: NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(root.path().to_path_buf()),
            initial_file: Some(readme.clone()),
            ..Default::default()
        },
        initial_settings: Some(ServerSettings {
            default_base_dir: root.path().to_string_lossy().into_owned(),
            ephemeral_ttl_secs: DEFAULT_EPHEMERAL_TTL_SECS,
        }),
        ..Default::default()
    })
    .await;

    let client = reqwest::Client::new();
    let open_url = format!("{base_url}{SESSIONS_ROUTE}/default/open");

    // 1. Validation error cases: empty {}, directory path, unknown bufnr
    let empty_resp = client
        .post(&open_url)
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(empty_resp.status(), 400);

    let dir_resp = client
        .post(&open_url)
        .json(&OpenInSessionRequest {
            path: Some("docs".to_string()),
            bufnr: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(dir_resp.status(), 400);

    let unknown_buf_resp = client
        .post(&open_url)
        .json(&OpenInSessionRequest {
            path: None,
            bufnr: Some(999_999),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_buf_resp.status(), 404);

    // 2. Attach UI over WS and verify mode-safe switching from Insert and Visual modes
    let ws_url = format!("{}{WS_SESSION_PREFIX}/default", base_url.replace("http://", "ws://"));
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();
    let _editor = attach_ui_with(&mut ws, 1, 80, 24, false, |ed| {
        grid_contains_text(ed, "readme line one")
    })
    .await;

    let bufs_initial: SessionBuffersResponse = client
        .get(format!("{base_url}{SESSIONS_ROUTE}/default/buffers"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let readme_bufnr = bufs_initial
        .buffers
        .iter()
        .find(|b| b.rel_path.as_deref() == Some("README.md"))
        .expect("README.md buffer present")
        .bufnr;

    async fn send_keys_and_assert_mode(
        ws: &mut WsStream,
        msgid: u64,
        keys: &str,
        expected_prefix: &str,
    ) {
        ws.send(Message::Binary(
            encode_rpc_request(msgid, NVIM_INPUT, vec![Value::from(keys)]).into(),
        ))
        .await
        .unwrap();
        let mode_val = eval_nvim(ws, msgid + 1, "mode(1)").await;
        let mode_str = mode_val.as_str().unwrap_or("");
        assert!(
            mode_str.starts_with(expected_prefix),
            "expected mode starting with {expected_prefix:?}, got {mode_str:?}"
        );
    }

    let mut next_msgid = 10_u64;

    // Insert mode -> open file -> Normal mode on docs/guide.md
    send_keys_and_assert_mode(&mut ws, next_msgid, "i", "i").await;
    next_msgid += 2;

    let insert_open = client
        .post(&open_url)
        .json(&OpenInSessionRequest {
            path: Some("docs/guide.md".to_string()),
            bufnr: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(insert_open.status(), 200);
    assert_eq!(
        eval_nvim(&mut ws, next_msgid, "mode(1)").await.as_str(),
        Some("n"),
        "must return to Normal mode after opening file from Insert mode"
    );
    next_msgid += 1;

    let bufs_after_insert: SessionBuffersResponse = client
        .get(format!("{base_url}{SESSIONS_ROUTE}/default/buffers"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(bufs_after_insert
        .buffers
        .iter()
        .any(|b| b.rel_path.as_deref() == Some("docs/guide.md") && b.current));

    // Characterwise Visual mode -> switch buffer -> Normal mode on README.md
    send_keys_and_assert_mode(&mut ws, next_msgid, "v", "v").await;
    next_msgid += 2;

    let visual_switch = client
        .post(&open_url)
        .json(&OpenInSessionRequest {
            path: None,
            bufnr: Some(readme_bufnr),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(visual_switch.status(), 200);
    assert_eq!(
        eval_nvim(&mut ws, next_msgid, "mode(1)").await.as_str(),
        Some("n"),
        "must return to Normal mode after switching buffer from Visual mode"
    );
    next_msgid += 1;

    let bufs_after_visual: SessionBuffersResponse = client
        .get(format!("{base_url}{SESSIONS_ROUTE}/default/buffers"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(bufs_after_visual
        .buffers
        .iter()
        .any(|b| b.bufnr == readme_bufnr && b.current));

    // Linewise Visual mode -> open file -> Normal mode on docs/guide.md
    send_keys_and_assert_mode(&mut ws, next_msgid, "V", "V").await;
    next_msgid += 2;

    let vline_open = client
        .post(&open_url)
        .json(&OpenInSessionRequest {
            path: Some("docs/guide.md".to_string()),
            bufnr: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(vline_open.status(), 200);
    assert_eq!(
        eval_nvim(&mut ws, next_msgid, "mode(1)").await.as_str(),
        Some("n"),
        "must return to Normal mode after opening file from Visual-line mode"
    );
    next_msgid += 1;

    // Blockwise Visual mode -> switch buffer -> Normal mode on README.md
    send_keys_and_assert_mode(&mut ws, next_msgid, "<C-v>", "\x16").await;
    next_msgid += 2;

    let vblock_switch = client
        .post(&open_url)
        .json(&OpenInSessionRequest {
            path: None,
            bufnr: Some(readme_bufnr),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(vblock_switch.status(), 200);
    assert_eq!(
        eval_nvim(&mut ws, next_msgid, "mode(1)").await.as_str(),
        Some("n"),
        "must return to Normal mode after switching buffer from Visual-block mode"
    );
    next_msgid += 1;

    // Same-buffer switch while in Visual mode must also exit Visual mode cleanly
    send_keys_and_assert_mode(&mut ws, next_msgid, "v", "v").await;
    next_msgid += 2;

    let same_buf_switch = client
        .post(&open_url)
        .json(&OpenInSessionRequest {
            path: None,
            bufnr: Some(readme_bufnr),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(same_buf_switch.status(), 200);
    assert_eq!(
        eval_nvim(&mut ws, next_msgid, "mode(1)").await.as_str(),
        Some("n"),
        "must return to Normal mode even when switching to the active buffer from Visual mode"
    );

    let _ = ws.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn preview_events_validates_paths_and_isolates_concurrent_sse_streams() {
    let workdir = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let docs_dir = workdir.path().join("docs");
    std::fs::create_dir_all(&docs_dir).unwrap();

    let target_md = workdir.path().join("target.md");
    let other_md = workdir.path().join("other.md");
    let notes_txt = workdir.path().join("notes.txt");
    let outside_md = outside.path().join("secret.md");

    std::fs::write(&target_md, "# Target\n").unwrap();
    std::fs::write(&other_md, "# Other\n").unwrap();
    std::fs::write(&notes_txt, "plain text\n").unwrap();
    std::fs::write(&outside_md, "# Secret\n").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&outside_md, workdir.path().join("escape.md")).unwrap();
        symlink(outside.path(), workdir.path().join("escape_dir")).unwrap();
    }

    let (base_url, state, handle, _config_dir) = spawn_test_server_with_options(TestServerOptions {
        nvim_config: NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(target_md.clone()),
            ..Default::default()
        },
        initial_settings: Some(ServerSettings {
            default_base_dir: workdir.path().to_string_lossy().into_owned(),
            ephemeral_ttl_secs: DEFAULT_EPHEMERAL_TTL_SECS,
        }),
        ..Default::default()
    })
    .await;

    let client = reqwest::Client::new();

    // 1. Path validation errors on /api/preview/events
    for bad_req in ["", "../secret.md", "docs/../../etc/passwd"] {
        let resp = client
            .get(format!("{base_url}{PREVIEW_EVENTS_ROUTE}"))
            .query(&[("path", bad_req)])
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "expected 400 for {bad_req:?}");
    }

    for forbidden_path in [
        "/etc/passwd",
        &outside_md.to_string_lossy(),
        "/nonexistent/outside.md",
        "docs",
        "notes.txt",
        #[cfg(unix)]
        "escape.md",
        #[cfg(unix)]
        "escape_dir/secret.md",
    ] {
        let resp = client
            .get(format!("{base_url}{PREVIEW_EVENTS_ROUTE}"))
            .query(&[("path", forbidden_path)])
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 403, "expected 403 for {forbidden_path:?}");
    }

    let missing_resp = client
        .get(format!("{base_url}{PREVIEW_EVENTS_ROUTE}"))
        .query(&[("path", "docs/missing.md")])
        .send()
        .await
        .unwrap();
    assert_eq!(missing_resp.status(), 404);

    // 2. Concurrent SSE stream isolation
    let mut sse_target = client
        .get(format!("{base_url}{PREVIEW_EVENTS_ROUTE}"))
        .query(&[("path", "target.md")])
        .send()
        .await
        .unwrap();
    assert_eq!(sse_target.status(), 200);

    let mut sse_other = client
        .get(format!("{base_url}{PREVIEW_EVENTS_ROUTE}"))
        .query(&[("path", "other.md")])
        .send()
        .await
        .unwrap();
    assert_eq!(sse_other.status(), 200);

    // Emit an edit event for other.md first, then an edit event for target.md
    let other_payload = Value::Map(vec![
        (Value::from("event"), Value::from(PREVIEW_EVENT_CHANGE)),
        (
            Value::from("path"),
            Value::from(other_md.to_string_lossy().as_ref()),
        ),
        (Value::from("content"), Value::from("# Other Updated\n")),
    ]);
    state
        .preview_hub
        .handle_rpc_notification("default", workdir.path(), &other_payload);

    let target_payload = Value::Map(vec![
        (Value::from("event"), Value::from(PREVIEW_EVENT_CHANGE)),
        (
            Value::from("path"),
            Value::from(target_md.to_string_lossy().as_ref()),
        ),
        (Value::from("content"), Value::from("# Target Updated\n")),
    ]);
    state
        .preview_hub
        .handle_rpc_notification("default", workdir.path(), &target_payload);

    let other_ev = read_next_sse_preview_event(&mut sse_other, Duration::from_secs(5)).await;
    assert_eq!(other_ev["path"], "other.md");
    assert_eq!(other_ev["content"], "# Other Updated\n");

    let target_ev = read_next_sse_preview_event(&mut sse_target, Duration::from_secs(5)).await;
    assert_eq!(target_ev["path"], "target.md");
    assert_eq!(target_ev["content"], "# Target Updated\n");

    state.sessions.shutdown_all().await;
    handle.abort();
}

async fn exec_lua_non_ui(
    ws: &mut WsStream,
    msgid: u64,
    code: &str,
    args: Vec<Value>,
) -> (Value, Vec<Value>) {
    let req = encode_rpc_request(
        msgid,
        NVIM_EXEC_LUA,
        vec![Value::from(code), Value::Array(args)],
    );
    ws.send(Message::Binary(req.into())).await.unwrap();
    let mut notifications = Vec::new();
    let res = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some(payload) = decode_rpc_notification(&bytes, NOTIFY_BUF_SYNC) {
                    notifications.push(payload);
                }
                if let Some((id, err, res)) = decode_rpc_response(&bytes) {
                    if id == msgid {
                        assert!(err.is_nil(), "nvim_exec_lua error: {err:?}");
                        return res;
                    }
                }
            }
        }
        panic!("non-ui websocket closed before nvim_exec_lua({msgid}) response");
    })
    .await
    .unwrap_or_else(|_| panic!("timeout waiting for nvim_exec_lua({msgid})"));
    (res, notifications)
}

async fn next_buf_sync_notification(ws: &mut WsStream) -> Value {
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Binary(bytes) = msg {
                if let Some(payload) = decode_rpc_notification(&bytes, NOTIFY_BUF_SYNC) {
                    return payload;
                }
            }
        }
        panic!("ws closed before {NOTIFY_BUF_SYNC}");
    })
    .await
    .unwrap_or_else(|_| panic!("timeout waiting for {NOTIFY_BUF_SYNC}"))
}

fn value_string_vec(val: Option<&Value>) -> Vec<String> {
    val.and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|item| item.as_str().unwrap_or("").to_string())
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn lua_buf_sync_subscribes_streams_deltas_applies_edits_and_resyncs_over_non_ui_ws() {
    let workdir = TempDir::new().unwrap();
    let file_path = workdir.path().join("notes.txt");
    std::fs::write(&file_path, "alpha\nbeta\ngamma\n").unwrap();

    let (base_url, state, handle, _cfg) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(file_path.clone()),
            ..Default::default()
        },
        None,
    )
    .await;

    // 1. Attach a UI socket so we can prove a separate non-UI socket disconnecting
    //    does NOT send `nvim_ui_detach` to Neovim.
    let (mut ws_ui, mut editor) = connect_and_attach_ui(&base_url, 80, 24).await;

    // 2. Connect a non-UI WebSocket that never calls `nvim_ui_attach`.
    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws_sync, _) = connect_async(&ws_url).await.expect("connect non-ui ws");

    let (bufnr_val, _) = exec_lua_non_ui(
        &mut ws_sync,
        10,
        "return vim.api.nvim_get_current_buf()",
        vec![],
    )
    .await;
    let bufnr = bufnr_val.as_u64().expect("current bufnr");

    // 3. Subscribe and verify snapshot + changedtick.
    let (sub_res, mut notifs) = exec_lua_non_ui(
        &mut ws_sync,
        11,
        "return require('webnvim.buf_sync').subscribe(...)",
        vec![Value::from(bufnr)],
    )
    .await;
    let snapshot = if notifs.is_empty() {
        next_buf_sync_notification(&mut ws_sync).await
    } else {
        notifs.remove(0)
    };
    assert_eq!(
        map_lookup(&snapshot, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_SNAPSHOT)
    );
    assert_eq!(
        map_lookup(&snapshot, "bufnr").and_then(|v| v.as_u64()),
        Some(bufnr)
    );
    let tick0 = map_lookup(&snapshot, "changedtick")
        .and_then(|v| v.as_u64())
        .expect("snapshot changedtick");
    assert_eq!(
        map_lookup(&sub_res, "changedtick").and_then(|v| v.as_u64()),
        Some(tick0)
    );
    assert_eq!(
        value_string_vec(map_lookup(&snapshot, "lines")),
        vec!["alpha", "beta", "gamma"]
    );

    // 4. Local Neovim edit emits untagged `lines` delta on the non-UI socket.
    let local_edit_lua = format!(
        "vim.api.nvim_buf_set_lines({bufnr}, 1, 2, false, {{'BETA_LOCAL'}}); return vim.api.nvim_buf_get_changedtick({bufnr})"
    );
    let (tick1_val, _) = exec_lua_with_notifications(
        &mut ws_ui,
        &mut editor,
        21,
        &local_edit_lua,
        NOTIFY_BUF_SYNC,
    )
    .await;
    let tick1 = tick1_val.as_u64().expect("tick1");
    assert!(tick1 > tick0);

    let delta_local = next_buf_sync_notification(&mut ws_sync).await;
    assert_eq!(
        map_lookup(&delta_local, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_LINES)
    );
    assert_eq!(
        map_lookup(&delta_local, "bufnr").and_then(|v| v.as_u64()),
        Some(bufnr)
    );
    assert_eq!(
        map_lookup(&delta_local, "changedtick").and_then(|v| v.as_u64()),
        Some(tick1)
    );
    assert_eq!(
        map_lookup(&delta_local, "first_line").and_then(|v| v.as_u64()),
        Some(1)
    );
    assert_eq!(
        map_lookup(&delta_local, "last_line").and_then(|v| v.as_u64()),
        Some(2)
    );
    assert_eq!(
        map_lookup(&delta_local, "new_last_line").and_then(|v| v.as_u64()),
        Some(2)
    );
    assert_eq!(
        value_string_vec(map_lookup(&delta_local, "lines")),
        vec!["BETA_LOCAL"]
    );
    assert!(map_lookup(&delta_local, "origin_client_id").is_none());
    assert!(map_lookup(&delta_local, "edit_seq").is_none());

    // 5. apply_edits mutates Neovim buffer via nvim_buf_set_text and tags `lines` with origin_client_id + edit_seq.
    let apply_req = Value::Map(vec![
        (Value::from("bufnr"), Value::from(bufnr)),
        (Value::from("changedtick"), Value::from(tick1)),
        (Value::from("origin_client_id"), Value::from("cm-touch-1")),
        (Value::from("edit_seq"), Value::from(7_u64)),
        (
            Value::from("edits"),
            Value::Array(vec![Value::Map(vec![
                (Value::from("start_row"), Value::from(1_u64)),
                (Value::from("start_col"), Value::from(0_u64)),
                (Value::from("end_row"), Value::from(1_u64)),
                (Value::from("end_col"), Value::from(4_u64)),
                (
                    Value::from("replacement"),
                    Value::Array(vec![Value::from("beta")]),
                ),
            ])]),
        ),
    ]);
    let (apply_res, mut apply_notifs) = exec_lua_non_ui(
        &mut ws_sync,
        12,
        "return require('webnvim.buf_sync').apply_edits(...)",
        vec![apply_req],
    )
    .await;
    assert_eq!(map_lookup(&apply_res, "ok").and_then(|v| v.as_bool()), Some(true));
    let tick2 = map_lookup(&apply_res, "changedtick")
        .and_then(|v| v.as_u64())
        .expect("tick2");
    assert!(tick2 > tick1);

    let echo_delta = if apply_notifs.is_empty() {
        next_buf_sync_notification(&mut ws_sync).await
    } else {
        apply_notifs.remove(0)
    };
    assert_eq!(
        map_lookup(&echo_delta, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_LINES)
    );
    assert_eq!(
        map_lookup(&echo_delta, "changedtick").and_then(|v| v.as_u64()),
        Some(tick2)
    );
    assert_eq!(
        map_lookup(&echo_delta, "origin_client_id").and_then(|v| v.as_str()),
        Some("cm-touch-1")
    );
    assert_eq!(
        map_lookup(&echo_delta, "edit_seq").and_then(|v| v.as_u64()),
        Some(7)
    );
    assert_eq!(
        value_string_vec(map_lookup(&echo_delta, "lines")),
        vec!["beta_LOCAL"]
    );

    // 6. Subsequent local Neovim edit must NOT inherit previous echo tag.
    let (tick3_val, _) = exec_lua_with_notifications(
        &mut ws_ui,
        &mut editor,
        22,
        &format!(
            "vim.api.nvim_buf_set_lines({bufnr}, 2, 3, false, {{'GAMMA_LOCAL'}}); return vim.api.nvim_buf_get_changedtick({bufnr})"
        ),
        NOTIFY_BUF_SYNC,
    )
    .await;
    let tick3 = tick3_val.as_u64().expect("tick3");
    let post_echo_delta = next_buf_sync_notification(&mut ws_sync).await;
    assert_eq!(
        map_lookup(&post_echo_delta, "changedtick").and_then(|v| v.as_u64()),
        Some(tick3)
    );
    assert!(map_lookup(&post_echo_delta, "origin_client_id").is_none());
    assert!(map_lookup(&post_echo_delta, "edit_seq").is_none());

    // 7. Stale changedtick aborts mutation and returns/emits resync.
    let stale_req = Value::Map(vec![
        (Value::from("bufnr"), Value::from(bufnr)),
        (Value::from("changedtick"), Value::from(tick1)),
        (Value::from("origin_client_id"), Value::from("cm-touch-1")),
        (Value::from("edit_seq"), Value::from(8_u64)),
        (
            Value::from("edits"),
            Value::Array(vec![Value::Map(vec![
                (Value::from("start_row"), Value::from(0_u64)),
                (Value::from("end_row"), Value::from(1_u64)),
                (
                    Value::from("replacement"),
                    Value::Array(vec![Value::from("SHOULD_NOT_APPLY")]),
                ),
            ])]),
        ),
    ]);
    let (stale_res, mut stale_notifs) = exec_lua_non_ui(
        &mut ws_sync,
        13,
        "return require('webnvim.buf_sync').apply_edits(...)",
        vec![stale_req],
    )
    .await;
    assert_eq!(map_lookup(&stale_res, "ok").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(
        map_lookup(&stale_res, "resync").and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        map_lookup(&stale_res, "reason").and_then(|v| v.as_str()),
        Some("stale_changedtick")
    );
    assert_eq!(
        map_lookup(&stale_res, "changedtick").and_then(|v| v.as_u64()),
        Some(tick3)
    );
    let stale_notif = if stale_notifs.is_empty() {
        next_buf_sync_notification(&mut ws_sync).await
    } else {
        stale_notifs.remove(0)
    };
    assert_eq!(
        map_lookup(&stale_notif, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_RESYNC)
    );
    assert_eq!(
        map_lookup(&stale_notif, "changedtick").and_then(|v| v.as_u64()),
        Some(tick3)
    );
    assert_eq!(
        value_string_vec(map_lookup(&stale_notif, "lines")),
        vec!["alpha", "beta_LOCAL", "GAMMA_LOCAL"]
    );

    // 8. Invalid range aborts mutation and emits resync without partial edits.
    let invalid_range_req = Value::Map(vec![
        (Value::from("bufnr"), Value::from(bufnr)),
        (Value::from("changedtick"), Value::from(tick3)),
        (Value::from("origin_client_id"), Value::from("cm-touch-1")),
        (Value::from("edit_seq"), Value::from(9_u64)),
        (
            Value::from("edits"),
            Value::Array(vec![
                Value::Map(vec![
                    (Value::from("start_row"), Value::from(0_u64)),
                    (Value::from("end_row"), Value::from(1_u64)),
                    (
                        Value::from("replacement"),
                        Value::Array(vec![Value::from("PARTIAL_SHOULD_ABORT")]),
                    ),
                ]),
                Value::Map(vec![
                    (Value::from("start_row"), Value::from(999_u64)),
                    (Value::from("end_row"), Value::from(1000_u64)),
                    (
                        Value::from("replacement"),
                        Value::Array(vec![Value::from("OOB")]),
                    ),
                ]),
            ]),
        ),
    ]);
    let (bad_range_res, mut bad_range_notifs) = exec_lua_non_ui(
        &mut ws_sync,
        14,
        "return require('webnvim.buf_sync').apply_edits(...)",
        vec![invalid_range_req],
    )
    .await;
    assert_eq!(
        map_lookup(&bad_range_res, "ok").and_then(|v| v.as_bool()),
        Some(false)
    );
    assert_eq!(
        map_lookup(&bad_range_res, "resync").and_then(|v| v.as_bool()),
        Some(true)
    );
    let bad_range_notif = if bad_range_notifs.is_empty() {
        next_buf_sync_notification(&mut ws_sync).await
    } else {
        bad_range_notifs.remove(0)
    };
    assert_eq!(
        map_lookup(&bad_range_notif, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_RESYNC)
    );
    assert_eq!(
        value_string_vec(map_lookup(&bad_range_notif, "lines")),
        vec!["alpha", "beta_LOCAL", "GAMMA_LOCAL"]
    );

    // 8b. Non-modifiable buffer aborts mutation cleanly and emits resync.
    let (_, _) = exec_lua_with_notifications(
        &mut ws_ui,
        &mut editor,
        220,
        &format!("vim.bo[{bufnr}].modifiable = false"),
        NOTIFY_BUF_SYNC,
    )
    .await;
    let non_mod_req = Value::Map(vec![
        (Value::from("bufnr"), Value::from(bufnr)),
        (Value::from("changedtick"), Value::from(tick3)),
        (Value::from("origin_client_id"), Value::from("cm-touch-1")),
        (Value::from("edit_seq"), Value::from(10_u64)),
        (
            Value::from("edits"),
            Value::Array(vec![Value::Map(vec![
                (Value::from("start_row"), Value::from(0_u64)),
                (Value::from("end_row"), Value::from(1_u64)),
                (
                    Value::from("replacement"),
                    Value::Array(vec![Value::from("NO_MOD")]),
                ),
            ])]),
        ),
    ]);
    let (non_mod_res, non_mod_notifs) = exec_lua_non_ui(
        &mut ws_sync,
        140,
        "return require('webnvim.buf_sync').apply_edits(...)",
        vec![non_mod_req],
    )
    .await;
    assert_eq!(
        map_lookup(&non_mod_res, "ok").and_then(|v| v.as_bool()),
        Some(false)
    );
    assert_eq!(
        map_lookup(&non_mod_res, "reason").and_then(|v| v.as_str()),
        Some("not_modifiable")
    );
    if non_mod_notifs.is_empty() {
        let _ = next_buf_sync_notification(&mut ws_sync).await;
    }
    let (_, _) = exec_lua_with_notifications(
        &mut ws_ui,
        &mut editor,
        221,
        &format!("vim.bo[{bufnr}].modifiable = true"),
        NOTIFY_BUF_SYNC,
    )
    .await;

    // 8c. Invalid bufnr returns invalid_buffer without crashing.
    let bad_buf_req = Value::Map(vec![
        (Value::from("bufnr"), Value::from(999_999_u64)),
        (Value::from("changedtick"), Value::from(1_u64)),
        (Value::from("origin_client_id"), Value::from("cm-touch-1")),
        (Value::from("edit_seq"), Value::from(11_u64)),
        (Value::from("edits"), Value::Array(vec![])),
    ]);
    let (bad_buf_res, _) = exec_lua_non_ui(
        &mut ws_sync,
        141,
        "return require('webnvim').buf_sync.apply_edits(...)",
        vec![bad_buf_req],
    )
    .await;
    assert_eq!(
        map_lookup(&bad_buf_res, "ok").and_then(|v| v.as_bool()),
        Some(false)
    );
    assert_eq!(
        map_lookup(&bad_buf_res, "reason").and_then(|v| v.as_str()),
        Some("invalid_buffer")
    );

    // 9. External reload (checktime) emits `resync` with disk contents.
    std::fs::write(&file_path, "alpha_disk\nbeta_disk\ngamma_disk\n").unwrap();
    let (_, _) = exec_lua_with_notifications(
        &mut ws_ui,
        &mut editor,
        23,
        &format!("vim.bo[{bufnr}].modified = false; vim.cmd('checktime')"),
        NOTIFY_BUF_SYNC,
    )
    .await;
    let reload_notif = next_buf_sync_notification(&mut ws_sync).await;
    assert_eq!(
        map_lookup(&reload_notif, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_RESYNC)
    );
    assert_eq!(
        map_lookup(&reload_notif, "reason").and_then(|v| v.as_str()),
        Some("on_reload")
    );
    assert_eq!(
        value_string_vec(map_lookup(&reload_notif, "lines")),
        vec!["alpha_disk", "beta_disk", "gamma_disk"]
    );

    // 10. Unsubscribe emits `detach` and suppresses subsequent deltas.
    let (unsub_res, mut unsub_notifs) = exec_lua_non_ui(
        &mut ws_sync,
        15,
        "return require('webnvim.buf_sync').unsubscribe(...)",
        vec![Value::from(bufnr)],
    )
    .await;
    assert_eq!(
        map_lookup(&unsub_res, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_DETACH)
    );
    let unsub_notif = if unsub_notifs.is_empty() {
        next_buf_sync_notification(&mut ws_sync).await
    } else {
        unsub_notifs.remove(0)
    };
    assert_eq!(
        map_lookup(&unsub_notif, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_DETACH)
    );
    assert_eq!(
        map_lookup(&unsub_notif, "bufnr").and_then(|v| v.as_u64()),
        Some(bufnr)
    );

    let (_, _) = exec_lua_with_notifications(
        &mut ws_ui,
        &mut editor,
        24,
        &format!("vim.api.nvim_buf_set_lines({bufnr}, 0, 1, false, {{'AFTER_UNSUB'}})"),
        NOTIFY_BUF_SYNC,
    )
    .await;
    assert!(
        tokio::time::timeout(Duration::from_millis(200), next_buf_sync_notification(&mut ws_sync))
            .await
            .is_err(),
        "must not emit lines notifications after unsubscribe"
    );

    // 11. Re-subscribe, then wipeout buffer -> emits `detach`.
    let (_, resub_notifs) = exec_lua_non_ui(
        &mut ws_sync,
        16,
        "return require('webnvim.buf_sync').subscribe(...)",
        vec![Value::from(bufnr)],
    )
    .await;
    if resub_notifs.is_empty() {
        let _ = next_buf_sync_notification(&mut ws_sync).await;
    }

    let (_, _) = exec_lua_with_notifications(
        &mut ws_ui,
        &mut editor,
        25,
        &format!("vim.api.nvim_buf_delete({bufnr}, {{ force = true }})"),
        NOTIFY_BUF_SYNC,
    )
    .await;
    let wipe_notif = next_buf_sync_notification(&mut ws_sync).await;
    assert_eq!(
        map_lookup(&wipe_notif, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_DETACH)
    );
    assert_eq!(
        map_lookup(&wipe_notif, "bufnr").and_then(|v| v.as_u64()),
        Some(bufnr)
    );

    // 12. Closing the non-UI socket must NOT detach ws_ui from Neovim.
    let _ = ws_sync.close(None).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (ui_check, _) = exec_lua_with_notifications(
        &mut ws_ui,
        &mut editor,
        26,
        "return #vim.api.nvim_list_uis()",
        NOTIFY_BUF_SYNC,
    )
    .await;
    assert_eq!(ui_check.as_u64(), Some(1));

    let _ = ws_ui.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}

#[tokio::test]
async fn lua_buf_sync_rejects_newlines_atomically_and_tracks_empty_buffer_invariant() {
    let workdir = TempDir::new().unwrap();
    let file_path = workdir.path().join("atomic.txt");
    std::fs::write(&file_path, "one\ntwo\nthree\n").unwrap();

    let (base_url, state, handle, _cfg) = spawn_test_server(
        NvimSessionConfig {
            clean_nvim: true,
            workdir: Some(workdir.path().to_path_buf()),
            initial_file: Some(file_path.clone()),
            ..Default::default()
        },
        None,
    )
    .await;

    let ws_url = format!("{}/ws", base_url.replace("http://", "ws://"));
    let (mut ws_sync, _) = connect_async(&ws_url).await.expect("connect non-ui ws");

    let (bufnr_val, _) = exec_lua_non_ui(
        &mut ws_sync,
        1,
        "return vim.api.nvim_get_current_buf()",
        vec![],
    )
    .await;
    let bufnr = bufnr_val.as_u64().expect("current bufnr");

    let (sub_res, sub_notifs) = exec_lua_non_ui(
        &mut ws_sync,
        2,
        "return require('webnvim.buf_sync').subscribe(...)",
        vec![Value::from(bufnr)],
    )
    .await;
    if sub_notifs.is_empty() {
        let _ = next_buf_sync_notification(&mut ws_sync).await;
    }
    let tick0 = map_lookup(&sub_res, "changedtick")
        .and_then(|v| v.as_u64())
        .expect("tick0");

    // 1. Multi-edit batch where edit 1 is valid and edit 2 has `\n` in set_lines replacement
    //    must reject atomically without mutating line 0.
    let newline_batch_req = Value::Map(vec![
        (Value::from("bufnr"), Value::from(bufnr)),
        (Value::from("changedtick"), Value::from(tick0)),
        (Value::from("origin_client_id"), Value::from("cm-touch-1")),
        (Value::from("edit_seq"), Value::from(1_u64)),
        (
            Value::from("edits"),
            Value::Array(vec![
                Value::Map(vec![
                    (Value::from("start_row"), Value::from(0_u64)),
                    (Value::from("end_row"), Value::from(1_u64)),
                    (
                        Value::from("replacement"),
                        Value::Array(vec![Value::from("SHOULD_NOT_MUTATE")]),
                    ),
                ]),
                Value::Map(vec![
                    (Value::from("start_row"), Value::from(1_u64)),
                    (Value::from("end_row"), Value::from(2_u64)),
                    (
                        Value::from("replacement"),
                        Value::Array(vec![Value::from("x\ny")]),
                    ),
                ]),
            ]),
        ),
    ]);
    let (nl_res, mut nl_notifs) = exec_lua_non_ui(
        &mut ws_sync,
        3,
        "return require('webnvim.buf_sync').apply_edits(...)",
        vec![newline_batch_req],
    )
    .await;
    assert_eq!(map_lookup(&nl_res, "ok").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(
        map_lookup(&nl_res, "resync").and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        map_lookup(&nl_res, "reason").and_then(|v| v.as_str()),
        Some("invalid_replacement")
    );
    let nl_notif = if nl_notifs.is_empty() {
        next_buf_sync_notification(&mut ws_sync).await
    } else {
        nl_notifs.remove(0)
    };
    assert_eq!(
        map_lookup(&nl_notif, "action").and_then(|v| v.as_str()),
        Some(BUF_SYNC_ACTION_RESYNC)
    );
    assert_eq!(
        value_string_vec(map_lookup(&nl_notif, "lines")),
        vec!["one", "two", "three"]
    );
    // Verify changedtick and buffer lines in Neovim are completely unchanged.
    let (lines_after_nl, _) = exec_lua_non_ui(
        &mut ws_sync,
        4,
        &format!("return vim.api.nvim_buf_get_lines({bufnr}, 0, -1, false)"),
        vec![],
    )
    .await;
    assert_eq!(
        value_string_vec(Some(&lines_after_nl)),
        vec!["one", "two", "three"]
    );

    // 2. Deleting all lines leaves Neovim with one empty line `{ "" }` so a follow-up
    //    `nvim_buf_set_text` at `(0, 0, 0, 0)` in the same batch must succeed.
    let delete_all_then_insert_req = Value::Map(vec![
        (Value::from("bufnr"), Value::from(bufnr)),
        (Value::from("changedtick"), Value::from(tick0)),
        (Value::from("origin_client_id"), Value::from("cm-touch-1")),
        (Value::from("edit_seq"), Value::from(2_u64)),
        (
            Value::from("edits"),
            Value::Array(vec![
                Value::Map(vec![
                    (Value::from("start_row"), Value::from(0_u64)),
                    (Value::from("end_row"), Value::from(3_u64)),
                    (Value::from("replacement"), Value::Array(vec![])),
                ]),
                Value::Map(vec![
                    (Value::from("start_row"), Value::from(0_u64)),
                    (Value::from("start_col"), Value::from(0_u64)),
                    (Value::from("end_row"), Value::from(0_u64)),
                    (Value::from("end_col"), Value::from(0_u64)),
                    (
                        Value::from("replacement"),
                        Value::Array(vec![Value::from("rebuilt")]),
                    ),
                ]),
            ]),
        ),
    ]);
    let (rebuild_res, _) = exec_lua_non_ui(
        &mut ws_sync,
        5,
        "return require('webnvim.buf_sync').apply_edits(...)",
        vec![delete_all_then_insert_req],
    )
    .await;
    assert_eq!(
        map_lookup(&rebuild_res, "ok").and_then(|v| v.as_bool()),
        Some(true)
    );
    let (lines_after_rebuild, _) = exec_lua_non_ui(
        &mut ws_sync,
        6,
        &format!("return vim.api.nvim_buf_get_lines({bufnr}, 0, -1, false)"),
        vec![],
    )
    .await;
    assert_eq!(
        value_string_vec(Some(&lines_after_rebuild)),
        vec!["rebuilt"]
    );

    let _ = ws_sync.close(None).await;
    state.sessions.shutdown_all().await;
    handle.abort();
}
