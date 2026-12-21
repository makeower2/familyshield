use axum::{body::Body, http::{Request, StatusCode}, Router};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn req(app: &Router, method: &str, uri: &str, tok: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(t) = tok {
        b = b.header("authorization", format!("Bearer {t}"));
    }
    let r = if let Some(j) = body {
        b.header("content-type", "application/json").body(Body::from(j.to_string())).unwrap()
    } else {
        b.body(Body::empty()).unwrap()
    };
    let resp = app.clone().oneshot(r).await.unwrap();
    let st = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (st, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn setup() -> (Router, String, String) {
    let (app, parent) = fs_hub::open_with(":memory:", fs_hub::youtube::YtCfg { key: None, base: "http://127.0.0.1:9".into() }).unwrap();
    let router = fs_hub::router(app);
    let parent = parent.expect("first run yields parent token");
    let (st, j) = req(&router, "POST", "/v1/devices", Some(&parent), Some(json!({"name":"TV"}))).await;
    assert_eq!(st, StatusCode::OK);
    let dev = j["token"].as_str().unwrap().to_string();
    (router, parent, dev)
}

#[tokio::test]
async fn auth_and_roles() {
    let (app, parent, dev) = setup().await;
    assert_eq!(req(&app, "GET", "/healthz", None, None).await.0, StatusCode::OK);
    assert_eq!(req(&app, "GET", "/v1/policy", None, None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(req(&app, "GET", "/v1/policy", Some("wrong"), None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(req(&app, "GET", "/v1/policy", Some(&dev), None).await.0, StatusCode::OK);
    // device cannot change anything about protection
    let rule = json!({"kind":"channel","value":"UC1","action":"allow"});
    assert_eq!(req(&app, "POST", "/v1/rules", Some(&dev), Some(rule.clone())).await.0, StatusCode::FORBIDDEN);
    assert_eq!(req(&app, "PUT", "/v1/settings", Some(&dev), Some(json!({"mode":"filtered"}))).await.0, StatusCode::FORBIDDEN);
    assert_eq!(req(&app, "POST", "/v1/devices", Some(&dev), Some(json!({"name":"x"}))).await.0, StatusCode::FORBIDDEN);
    assert_eq!(req(&app, "GET", "/v1/approvals", Some(&dev), None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(req(&app, "POST", "/v1/rules", Some(&parent), Some(rule)).await.0, StatusCode::OK);
}

#[tokio::test]
async fn approval_flow_changes_decisions() {
    let (app, parent, dev) = setup().await;
    let video = json!({"video":{"id":"GOODVIDEO01","channel_id":"UCgood","channel_title":"Dobré pohádky"}});
    let (_, d) = req(&app, "POST", "/v1/decide", Some(&dev), Some(video.clone())).await;
    assert_eq!(d["decision"], "ask");

    let (st, a) = req(&app, "POST", "/v1/approvals", Some(&dev), Some(json!({"media_id":"GOODVIDEO01","channel_id":"UCgood","channel_title":"Dobré pohádky","title":"t"}))).await;
    assert_eq!(st, StatusCode::OK);
    let id = a["id"].as_i64().unwrap();
    // duplicate pending requests collapse
    let (_, a2) = req(&app, "POST", "/v1/approvals", Some(&dev), Some(json!({"media_id":"GOODVIDEO01"}))).await;
    assert_eq!(a2["duplicate"], true);
    // invalid id rejected
    assert_eq!(req(&app, "POST", "/v1/approvals", Some(&dev), Some(json!({"media_id":"nope"}))).await.0, StatusCode::BAD_REQUEST);

    let (_, list) = req(&app, "GET", "/v1/approvals", Some(&parent), None).await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    let rev0 = req(&app, "GET", "/v1/policy", Some(&dev), None).await.1["rev"].as_i64().unwrap();
    assert_eq!(req(&app, "POST", &format!("/v1/approvals/{id}/decision"), Some(&parent), Some(json!({"decision":"approve_channel"}))).await.0, StatusCode::OK);
    // cannot decide twice
    assert_eq!(req(&app, "POST", &format!("/v1/approvals/{id}/decision"), Some(&parent), Some(json!({"decision":"deny"}))).await.0, StatusCode::CONFLICT);

    let (_, p) = req(&app, "GET", "/v1/policy", Some(&dev), None).await;
    assert!(p["rev"].as_i64().unwrap() > rev0);
    assert!(p["approved_channels"].get("UCgood").is_some());
    let (_, d) = req(&app, "POST", "/v1/decide", Some(&dev), Some(video)).await;
    assert_eq!(d["decision"], "play");
}

#[tokio::test]
async fn blocks_and_shorts_and_names() {
    let (app, parent, dev) = setup().await;
    for r in [
        json!({"kind":"video","value":"ybLEIWIoNn0","action":"block"}),
        json!({"kind":"channel_name","value":"Some Bad Channel","action":"block"}),
        json!({"kind":"channel","value":"UCgood","action":"allow"}),
    ] {
        assert_eq!(req(&app, "POST", "/v1/rules", Some(&parent), Some(r)).await.0, StatusCode::OK);
    }
    let dec = |v: Value| { let app = app.clone(); let dev = dev.clone(); async move { req(&app, "POST", "/v1/decide", Some(&dev), Some(json!({"video":v}))).await.1 } };
    assert_eq!(dec(json!({"id":"ybLEIWIoNn0","channel_id":"UCgood"})).await["decision"], "block");
    assert_eq!(dec(json!({"id":"AAAAAAAAAAA","channel_id":"UCx","channel_title":"some  bad CHANNEL"})).await["decision"], "block");
    assert_eq!(dec(json!({"id":"BBBBBBBBBBB","channel_id":"UCgood"})).await["decision"], "play");
    // default shorts policy blocks Shorts even from approved channel
    assert_eq!(dec(json!({"id":"CCCCCCCCCCC","channel_id":"UCgood","is_short":true})).await["decision"], "block");
    let (st, _) = req(&app, "PUT", "/v1/settings", Some(&parent), Some(json!({"shorts":"allow"}))).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dec(json!({"id":"CCCCCCCCCCC","channel_id":"UCgood","is_short":true})).await["decision"], "play");
    // validation
    assert_eq!(req(&app, "PUT", "/v1/settings", Some(&parent), Some(json!({"mode":"yolo"}))).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(req(&app, "POST", "/v1/rules", Some(&parent), Some(json!({"kind":"video","value":"short","action":"allow"}))).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(req(&app, "POST", "/v1/rules", Some(&parent), Some(json!({"kind":"channel_name","value":"x","action":"allow"}))).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn rules_delete_history_and_persistence() {
    let dir = std::env::temp_dir().join(format!("fs-hub-test-{}.db", std::process::id()));
    let path = dir.to_str().unwrap().to_string();
    let _ = std::fs::remove_file(&path);
    let (app, parent) = fs_hub::open(&path).unwrap();
    let parent = parent.unwrap();
    let router = fs_hub::router(app);
    req(&router, "POST", "/v1/rules", Some(&parent), Some(json!({"kind":"channel","value":"UCblock","action":"block"}))).await;
    let (_, rules) = req(&router, "GET", "/v1/rules", Some(&parent), None).await;
    let id = rules[0]["id"].as_i64().unwrap();
    assert_eq!(req(&router, "DELETE", "/v1/rules/999", Some(&parent), None).await.0, StatusCode::NOT_FOUND);
    req(&router, "POST", "/v1/history", Some(&parent), Some(json!({"media_id":"ybLEIWIoNn0","decision":"block","reason":"x"}))).await;
    drop(router);
    // reopen: data persists, no new parent token is issued, old token still works
    let (app2, again) = fs_hub::open(&path).unwrap();
    assert!(again.is_none());
    let router2 = fs_hub::router(app2);
    let (_, rules2) = req(&router2, "GET", "/v1/rules", Some(&parent), None).await;
    assert_eq!(rules2.as_array().unwrap().len(), 1);
    assert_eq!(req(&router2, "DELETE", &format!("/v1/rules/{id}"), Some(&parent), None).await.0, StatusCode::OK);
    let (_, h) = req(&router2, "GET", "/v1/history", Some(&parent), None).await;
    assert_eq!(h[0]["decision"], "block");
    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn cors_allows_only_configured_origin() {
    let (app, _) = fs_hub::open_with(":memory:", fs_hub::youtube::YtCfg { key: None, base: "http://127.0.0.1:9".into() }).unwrap();
    let router = fs_hub::router_cors(app, "http://player.local:8000");
    let pre = |origin: &str| Request::builder().method("OPTIONS").uri("/v1/policy").header("origin", origin)
        .header("access-control-request-method", "GET").header("access-control-request-headers", "authorization")
        .body(Body::empty()).unwrap();
    let ok = router.clone().oneshot(pre("http://player.local:8000")).await.unwrap();
    assert_eq!(ok.headers().get("access-control-allow-origin").unwrap(), "http://player.local:8000");
    let other = router.oneshot(pre("http://evil.example")).await.unwrap();
    assert_eq!(other.headers().get("access-control-allow-origin").map(|v| v.to_str().unwrap()), Some("http://player.local:8000"));
    // browsers compare the returned origin with their own: a different page origin will not match, so it is refused.
}

#[tokio::test]
async fn devices_list_revoke_and_status() {
    let (app, parent, dev) = setup().await;
    // device cannot see devices or status, parent can
    assert_eq!(req(&app, "GET", "/v1/devices", Some(&dev), None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(req(&app, "GET", "/v1/status", Some(&dev), None).await.0, StatusCode::FORBIDDEN);
    // the device has been used once above? make sure last_seen gets set by a call
    assert_eq!(req(&app, "GET", "/v1/policy", Some(&dev), None).await.0, StatusCode::OK);
    let (st, list) = req(&app, "GET", "/v1/devices", Some(&parent), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["name"], "TV");
    assert!(list[0]["last_seen"].is_number());
    assert!(!list.to_string().contains(&dev), "tokens are never listed");
    let (_, s) = req(&app, "GET", "/v1/status", Some(&parent), None).await;
    assert_eq!(s["devices"], 1);
    assert!(s["youtube_key_configured"].is_boolean(), "reports key presence only, never the key");
    assert!(!s.to_string().contains("AIza"), "key never returned");
    assert_eq!(s["youtube_daily"]["used"], 0);
    // revoke: the token stops working at once; unknown id -> 404; parent token cannot be revoked
    let id = list[0]["id"].as_i64().unwrap();
    assert_eq!(req(&app, "DELETE", &format!("/v1/devices/{id}"), Some(&dev), None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(req(&app, "DELETE", &format!("/v1/devices/{id}"), Some(&parent), None).await.0, StatusCode::OK);
    assert_eq!(req(&app, "GET", "/v1/policy", Some(&dev), None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(req(&app, "DELETE", &format!("/v1/devices/{id}"), Some(&parent), None).await.0, StatusCode::NOT_FOUND);
    assert_eq!(req(&app, "DELETE", "/v1/devices/1", Some(&parent), None).await.0, StatusCode::NOT_FOUND, "rowid 1 is the parent token");
    assert_eq!(req(&app, "GET", "/v1/policy", Some(&parent), None).await.0, StatusCode::OK);
}
