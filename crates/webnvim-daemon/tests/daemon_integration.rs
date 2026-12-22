use tempfile::tempdir;
use tokio::net::TcpListener;
use webnvim_daemon::{AppState, build_router};
use webnvim_protocol::HEALTH_ROUTE;

async fn spawn_daemon(static_dir: Option<std::path::PathBuf>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local addr");
    let app = build_router(AppState::new(static_dir));
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn health_and_static_responses_include_coop_coep_headers() {
    let dir = tempdir().expect("tempdir");
    std::fs::write(dir.path().join("index.html"), "<!doctype html><html></html>")
        .expect("write index.html");

    let base_url = spawn_daemon(Some(dir.path().to_path_buf())).await;
    let client = reqwest::Client::new();

    let health = client
        .get(format!("{base_url}{HEALTH_ROUTE}"))
        .send()
        .await
        .expect("GET health");
    assert_eq!(health.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = health.json().await.expect("health json");
    assert_eq!(body["status"], "ok");

    let index = client
        .get(format!("{base_url}/"))
        .send()
        .await
        .expect("GET /");
    assert_eq!(index.status(), reqwest::StatusCode::OK);
    assert_eq!(
        index
            .headers()
            .get("cross-origin-opener-policy")
            .and_then(|v| v.to_str().ok()),
        Some("same-origin")
    );
    assert_eq!(
        index
            .headers()
            .get("cross-origin-embedder-policy")
            .and_then(|v| v.to_str().ok()),
        Some("require-corp")
    );
}
