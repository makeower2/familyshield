//! "Block similar videos": parent-chosen tags/keywords/channel/category + automatic soft tags,
//! evaluated by the hub from its own metadata (devices cannot hide tags).
use axum::{body::Body, extract::{Query, State}, http::{Request, StatusCode}, routing::get, Json, Router};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::collections::HashMap;
use tower::ServiceExt;

const GOOD: &str = "UCgoodgoodgoodgoodgoodgo";
const BAD: &str = "UCbadbadbadbadbadbadbadb";

fn catalog() -> HashMap<&'static str, Value> {
    let v = |id: &'static str, ch: &str, title: &str, tags: Vec<&str>, cat: &str| {
        (id, json!({"id": id, "snippet": {"title": title, "description": "", "channelId": ch, "channelTitle": "k", "tags": tags, "categoryId": cat, "thumbnails": {"medium": {"url": "u"}}},
            "contentDetails": {"duration": "PT8M"}, "status": {}}))
    };
    HashMap::from([
        v("BADVIDEO001", BAD, "Skibidi Toilet 1", vec!["skibidi toilet", "meme", "funny", "cartoon"], "24"),
        v("SIMILARVID1", GOOD, "Další výzva", vec!["Skibidi Toilet", "fun"], "24"),
        v("SOFTSIMIL01", GOOD, "Veselé", vec!["Meme", "FUNNY", "cartoon", "x"], "1"),
        v("TITLEWORD01", GOOD, "Strašné SKIBIDI příběhy", vec![], "1"),
        v("UNRELATED01", GOOD, "Krteček", vec!["pohádka"], "27"),
        v("SAMECHANNEL", BAD, "Jiné", vec![], "1"),
    ])
}

async fn upstream() -> String {
    async fn videos(State(c): State<HashMap<&'static str, Value>>, Query(q): Query<HashMap<String, String>>) -> Json<Value> {
        Json(json!({"items": q["id"].split(',').filter_map(|i| c.get(i).cloned()).collect::<Vec<_>>()}))
    }
    let app = Router::new().route("/videos", get(videos)).with_state(catalog());
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    format!("http://{addr}")
}

async fn req(app: &Router, method: &str, uri: &str, tok: &str, body: Option<Value>) -> (StatusCode, Value) {
    let b = Request::builder().method(method).uri(uri).header("authorization", format!("Bearer {tok}"));
    let r = match body {
        Some(j) => b.header("content-type", "application/json").body(Body::from(j.to_string())).unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
    let resp = app.clone().oneshot(r).await.unwrap();
    let st = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (st, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// Filtered mode, GOOD channel approved, a device token.
async fn setup(with_key: bool) -> (Router, String, String) {
    let base = if with_key { upstream().await } else { "http://127.0.0.1:9".into() };
    let yt = fs_hub::youtube::YtCfg { key: with_key.then(|| "k".to_string()), base };
    let (app, parent) = fs_hub::open_with(":memory:", yt).unwrap();
    let app = fs_hub::router(app);
    let p = parent.unwrap();
    assert_eq!(req(&app, "PUT", "/v1/settings", &p, Some(json!({"mode": "filtered"}))).await.0, StatusCode::OK);
    assert_eq!(req(&app, "POST", "/v1/rules", &p, Some(json!({"kind": "channel", "value": GOOD, "action": "allow"}))).await.0, StatusCode::OK);
    let (_, d) = req(&app, "POST", "/v1/devices", &p, Some(json!({"name": "TV"}))).await;
    (app, p, d["token"].as_str().unwrap().to_string())
}

/// What the device is told. The device lies by sending a clean video record (no tags, approved channel).
async fn decide(app: &Router, dev: &str, id: &str) -> (String, String) {
    let (st, j) = req(app, "POST", "/v1/decide", dev, Some(json!({"video": {"id": id, "channel_id": GOOD, "channel_title": "k", "is_short": false}}))).await;
    assert_eq!(st, StatusCode::OK);
    (j["decision"].as_str().unwrap().into(), j["reason"].as_str().unwrap_or("").into())
}

#[tokio::test]
async fn blocking_a_video_with_similar_rules_blocks_its_relatives() {
    let (app, p, dev) = setup(true).await;
    // before: everything on the approved channel plays
    for id in ["SIMILARVID1", "SOFTSIMIL01", "TITLEWORD01", "UNRELATED01"] {
        assert_eq!(decide(&app, &dev, id).await.0, "play", "{id}");
    }
    // the child asks about the bad video, the parent blocks it and everything like it
    let (_, a) = req(&app, "POST", "/v1/approvals", &dev, Some(json!({"media_id": "BADVIDEO001", "title": "Skibidi Toilet 1", "channel_id": BAD, "channel_title": "k"}))).await;
    let body = json!({"decision": "block_video", "similar": {"tags": ["Skibidi Toilet"], "keywords": ["skibidi"], "soft_from_video": true}});
    assert_eq!(req(&app, "POST", &format!("/v1/approvals/{}/decision", a["id"]), &p, Some(body)).await.0, StatusCode::OK);

    let (d, why) = decide(&app, &dev, "SIMILARVID1").await;
    assert_eq!((d.as_str(), why.as_str()), ("block", "tag blocked by parent"));
    assert_eq!(decide(&app, &dev, "TITLEWORD01").await, ("block".into(), "keyword blocked by parent".into()));
    // shares meme/funny/cartoon (3 soft tags = default threshold), case-insensitively
    assert_eq!(decide(&app, &dev, "SOFTSIMIL01").await, ("block".into(), "similar to videos blocked by parent".into()));
    // unrelated content is untouched, and a device cannot dodge the check by sending less
    assert_eq!(decide(&app, &dev, "UNRELATED01").await.0, "play");
    let (_, pol) = req(&app, "GET", "/v1/policy", &dev, None).await;
    assert_eq!(pol["blocked_tags"], json!(["Skibidi Toilet"]));
    assert_eq!(pol["blocked_keywords"], json!(["skibidi"]));
    assert_eq!(pol["soft_min"], 3);
    assert!(pol["soft_tags"].as_array().unwrap().len() >= 3);

    // threshold is adjustable; 0 turns the automatic rule off, >10 is refused
    assert_eq!(req(&app, "PUT", "/v1/settings", &p, Some(json!({"similar_min": 11}))).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(req(&app, "PUT", "/v1/settings", &p, Some(json!({"similar_min": 0}))).await.0, StatusCode::OK);
    assert_eq!(decide(&app, &dev, "SOFTSIMIL01").await.0, "play");
}

#[tokio::test]
async fn explicit_approval_of_one_video_still_wins() {
    let (app, p, dev) = setup(true).await;
    let b = json!({"video_id": "BADVIDEO001", "similar": {"tags": ["skibidi toilet"]}});
    assert_eq!(req(&app, "POST", "/v1/rules/similar", &p, Some(b)).await.0, StatusCode::OK);
    assert_eq!(decide(&app, &dev, "SIMILARVID1").await.0, "block");
    assert_eq!(req(&app, "POST", "/v1/rules", &p, Some(json!({"kind": "video", "value": "SIMILARVID1", "action": "allow"}))).await.0, StatusCode::OK);
    assert_eq!(decide(&app, &dev, "SIMILARVID1").await.0, "play");
}

#[tokio::test]
async fn direct_block_with_channel_and_category() {
    let (app, p, dev) = setup(true).await;
    let b = json!({"video_id": "BADVIDEO001", "similar": {"channel": true, "category": true}});
    assert_eq!(req(&app, "POST", "/v1/rules/similar", &p, Some(b)).await.0, StatusCode::OK);
    // same channel
    assert_eq!(decide(&app, &dev, "SAMECHANNEL").await.0, "block");
    // category 24 = everything in it, even on an approved channel
    assert_eq!(decide(&app, &dev, "SIMILARVID1").await, ("block".into(), "category blocked by parent".into()));
    assert_eq!(decide(&app, &dev, "UNRELATED01").await.0, "play");
    // block_video=false only adds the similar rules
    let (_, rules) = req(&app, "GET", "/v1/rules", &p, None).await;
    assert!(rules.as_array().unwrap().iter().any(|r| r["kind"] == "video" && r["value"] == "BADVIDEO001"));
}

#[tokio::test]
async fn fails_closed_when_the_video_cannot_be_checked() {
    let (app, p, dev) = setup(false).await; // no YouTube key -> no metadata
    assert_eq!(decide(&app, &dev, "UNRELATED01").await.0, "play", "no similarity rules: unchanged behaviour");
    assert_eq!(req(&app, "POST", "/v1/rules", &p, Some(json!({"kind": "keyword", "value": "skibidi", "action": "block"}))).await.0, StatusCode::OK);
    let (d, why) = decide(&app, &dev, "UNRELATED01").await;
    assert_eq!(d, "ask");
    assert!(why.contains("similarity"), "{why}");
    // soft/direct endpoints that need metadata report it instead of silently doing less
    let b = json!({"video_id": "BADVIDEO001", "similar": {"soft_from_video": true}});
    assert_eq!(req(&app, "POST", "/v1/rules/similar", &p, Some(b)).await.0, StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn validation_and_roles() {
    let (app, p, dev) = setup(true).await;
    let post = |k: &str, v: &str, a: &str| json!({"kind": k, "value": v, "action": a});
    for (k, v, a) in [("tag", "a", "block"), ("keyword", "ab", "block"), ("category", "abc", "block"), ("tag", "ok tag", "allow"), ("tag_soft", "!!", "block"), ("keyword", "!!!", "block")] {
        assert_eq!(req(&app, "POST", "/v1/rules", &p, Some(post(k, v, a))).await.0, StatusCode::BAD_REQUEST, "{k} {v} {a}");
    }
    assert_eq!(req(&app, "POST", "/v1/rules", &p, Some(post("tag", "Pohádka", "block"))).await.0, StatusCode::OK);
    // devices cannot create rules, similar or otherwise
    assert_eq!(req(&app, "POST", "/v1/rules/similar", &dev, Some(json!({"video_id": "BADVIDEO001", "similar": {"tags": ["x1"]}}))).await.0, StatusCode::FORBIDDEN);
    assert_eq!(req(&app, "POST", "/v1/rules/similar", &p, Some(json!({"video_id": "bad", "similar": {}}))).await.0, StatusCode::BAD_REQUEST);
    // similar goes only with block_video
    let (_, a) = req(&app, "POST", "/v1/approvals", &dev, Some(json!({"media_id": "BADVIDEO001", "channel_id": BAD}))).await;
    let uri = format!("/v1/approvals/{}/decision", a["id"]);
    assert_eq!(req(&app, "POST", &uri, &p, Some(json!({"decision": "approve_video", "similar": {"tags": ["zzz"]}}))).await.0, StatusCode::BAD_REQUEST);
    // too many tags
    let many: Vec<String> = (0..51).map(|i| format!("tag{i}")).collect();
    assert_eq!(req(&app, "POST", &uri, &p, Some(json!({"decision": "block_video", "similar": {"tags": many}}))).await.0, StatusCode::BAD_REQUEST);
    // a failed request changes NOTHING: no half-written rules, the approval stays pending
    let bad_tag = json!({"decision": "block_video", "similar": {"tags": ["ok one", "x"]}});
    assert_eq!(req(&app, "POST", &uri, &p, Some(bad_tag)).await.0, StatusCode::BAD_REQUEST);
    let (_, rules) = req(&app, "GET", "/v1/rules", &p, None).await;
    assert!(!rules.as_array().unwrap().iter().any(|r| r["value"] == "BADVIDEO001" || r["value"] == "ok one"), "{rules}");
    assert_eq!(req(&app, "GET", "/v1/approvals", &p, None).await.1.as_array().unwrap().len(), 1);
    let (_, r2) = req(&app, "POST", "/v1/rules/similar", &p, Some(json!({"video_id": "BADVIDEO001", "similar": {"keywords": ["fine", "no"]}}))).await;
    let _ = r2;
    let (_, rules) = req(&app, "GET", "/v1/rules", &p, None).await;
    assert!(!rules.as_array().unwrap().iter().any(|r| r["value"] == "BADVIDEO001"), "direct endpoint is atomic too");
}
