use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use rmpv::Value;
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use webnvim_daemon::session::NvimSessionConfig;
use webnvim_daemon::{build_router, AppState};
use webnvim_protocol::{
    NVIM_EVAL, NVIM_INPUT, NVIM_UI_ATTACH, NVIM_UI_TRY_RESIZE, RPC_REQUEST, RPC_RESPONSE,
    ServerSettings,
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

async fn spawn_test_server(
    nvim_config: NvimSessionConfig,
    static_dir: Option<std::path::PathBuf>,
) -> (String, AppState, tokio::task::JoinHandle<()>) {
    let state = AppState::new(nvim_config, static_dir, ServerSettings::default())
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

#[tokio::test]
async fn serves_static_assets_and_health_endpoint() {
    let static_dir = TempDir::new().unwrap();
    std::fs::write(static_dir.path().join("index.html"), "<html><body>webnvim-ok</body></html>")
        .unwrap();

    let (base_url, state, handle) = spawn_test_server(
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

    let (base_url, state, handle) = spawn_test_server(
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

    let (base_url, state, handle) = spawn_test_server(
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
