//! Hub <-> (mock) YouTube Data API. The upstream is a local server that checks the API key.
use axum::{body::Body, extract::{Query, State}, http::{Request, StatusCode}, routing::get, Json, Router};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::{atomic::{AtomicUsize, Ordering}, Arc}};
use tower::ServiceExt;

async fn mock_upstream(hits: Arc<AtomicUsize>) -> String {
    async fn videos(State(h): State<Arc<AtomicUsize>>, Query(q): Query<HashMap<String, String>>) -> Result<Json<Value>, StatusCode> {
        h.fetch_add(1, Ordering::SeqCst);
        if q.get("key").map(String::as_str) != Some("secret-key") {
            return Err(StatusCode::FORBIDDEN);
        }
        if q.get("chart").map(String::as_str) == Some("mostPopular") {
            return Ok(Json(json!({"items":[{"id":"POPULARVID1"},{"id":"POPULARVID2"}]})));
        }
        let items: Vec<Value> = q["id"].split(',').filter(|i| *i != "NOTFOUND000").map(|id| json!({
            "id": id, "snippet": {"title": format!("t-{id}"), "description": "", "channelId": "UCgood", "channelTitle": "Dobré", "thumbnails": {"medium": {"url": "http://t/x.jpg"}}},
            "contentDetails": {"duration": if id == "SHORTVIDEO1" { "PT30S" } else { "PT8M" }}, "status": {"madeForKids": true}})).collect();
        Ok(Json(json!({"items": items})))
    }
    async fn channels(Query(q): Query<HashMap<String, String>>) -> Result<Json<Value>, StatusCode> {
        if q.get("key").map(String::as_str) != Some("secret-key") { return Err(StatusCode::FORBIDDEN); }
        if q.get("part").map(String::as_str) == Some("snippet") {
            return Ok(Json(json!({"items":[{"snippet":{"title":"Dobré pohádky","description":"d","thumbnails":{"default":{"url":"http://t/c.jpg"}}}}]})));
        }
        Ok(Json(json!({"items":[{"contentDetails":{"relatedPlaylists":{"uploads":"UUgood"}}}]})))
    }
    async fn playlist(Query(q): Query<HashMap<String, String>>) -> Result<Json<Value>, StatusCode> {
        if q.get("key").map(String::as_str) != Some("secret-key") || q.get("playlistId").map(String::as_str) != Some("UUabcdefghijklmnopqrstuv") { return Err(StatusCode::FORBIDDEN); }
        Ok(Json(json!({"items":[{"contentDetails":{"videoId":"GOODVIDEO01"}},{"contentDetails":{"videoId":"GOODVIDEO02"}}]})))
    }
    async fn search(Query(q): Query<HashMap<String, String>>) -> Result<Json<Value>, StatusCode> {
        if q.get("key").map(String::as_str) != Some("secret-key") || q.get("safeSearch").map(String::as_str) != Some("strict") || q.get("type").map(String::as_str) != Some("video") { return Err(StatusCode::FORBIDDEN); }
        Ok(Json(json!({"items":[{"id":{"videoId":"SEARCHVID01"}},{"id":{"videoId":"SEARCHVID02"}}]})))
    }
    let app = Router::new().route("/search", get(search)).route("/videos", get(videos)).route("/channels", get(channels)).route("/playlistItems", get(playlist)).with_state(hits);
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    format!("http://{addr}")
}

async fn req(app: &Router, uri: &str, tok: &str) -> (StatusCode, Value) {
    let r = Request::builder().uri(uri).header("authorization", format!("Bearer {tok}")).body(Body::empty()).unwrap();
    let resp = app.clone().oneshot(r).await.unwrap();
    let st = resp.status();
    let b = resp.into_body().collect().await.unwrap().to_bytes();
    (st, serde_json::from_slice(&b).unwrap_or(Value::Null))
}

async fn hub(key: Option<&str>, base: String) -> (Router, String) {
    let (app, parent) = fs_hub::open_with(":memory:", fs_hub::youtube::YtCfg { key: key.map(String::from), base }).unwrap();
    (fs_hub::router(app), parent.unwrap())
}

#[tokio::test]
async fn videos_are_fetched_normalised_and_cached() {
    let hits = Arc::new(AtomicUsize::new(0));
    let base = mock_upstream(hits.clone()).await;
    let (app, tok) = hub(Some("secret-key"), base).await;
    let (st, j) = req(&app, "/v1/youtube/videos?ids=GOODVIDEO01,SHORTVIDEO1,NOTFOUND000", &tok).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(j["items"]["GOODVIDEO01"]["channel_title"], "Dobré");
    assert_eq!(j["items"]["GOODVIDEO01"]["is_short"], false);
    assert_eq!(j["items"]["SHORTVIDEO1"]["is_short"], true);
    assert_eq!(j["items"]["GOODVIDEO01"]["made_for_kids"], true); // informational only
    assert!(j["items"]["NOTFOUND000"].is_null());
    assert!(!j.to_string().contains("secret-key"), "key must never be returned");
    // second call is served from cache (no extra upstream request)
    let before = hits.load(Ordering::SeqCst);
    let (_, j2) = req(&app, "/v1/youtube/videos?ids=GOODVIDEO01,SHORTVIDEO1", &tok).await;
    assert_eq!(j2["items"]["SHORTVIDEO1"]["is_short"], true);
    assert_eq!(hits.load(Ordering::SeqCst), before);
}

#[tokio::test]
async fn uploads_and_validation() {
    let hits = Arc::new(AtomicUsize::new(0));
    let base = mock_upstream(hits).await;
    let (app, tok) = hub(Some("secret-key"), base).await;
    let (st, j) = req(&app, "/v1/youtube/uploads?channel=UCabcdefghijklmnopqrstuv", &tok).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(j["ids"], json!(["GOODVIDEO01", "GOODVIDEO02"]));
    assert_eq!(req(&app, "/v1/youtube/uploads?channel=bad", &tok).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(req(&app, "/v1/youtube/videos?ids=short", &tok).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(req(&app, "/v1/youtube/videos?ids=", &tok).await.0, StatusCode::BAD_REQUEST);
    let many = (0..51).map(|i| format!("AAAAAAAAA{i:02}")).collect::<Vec<_>>().join(",");
    assert_eq!(req(&app, &format!("/v1/youtube/videos?ids={many}"), &tok).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO01", "wrong").await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn missing_key_and_upstream_errors_do_not_leak_the_key() {
    let hits = Arc::new(AtomicUsize::new(0));
    let base = mock_upstream(hits).await;
    let (app, tok) = hub(None, base.clone()).await;
    assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO01", &tok).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let (app, tok) = hub(Some("wrong-key"), base).await;
    let r = Request::builder().uri("/v1/youtube/videos?ids=GOODVIDEO01").header("authorization", format!("Bearer {tok}")).body(Body::empty()).unwrap();
    let resp = app.oneshot(r).await.unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    let body = String::from_utf8(resp.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
    assert!(!body.contains("wrong-key") && !body.contains("key="), "{body}");
    // unreachable upstream
    let (app, tok) = hub(Some("k"), "http://127.0.0.1:9".into()).await;
    assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO01", &tok).await.0, StatusCode::BAD_GATEWAY);
}

fn limited(l: fs_hub::Limits, base: String) -> (Router, String) {
    let (app, parent) = fs_hub::open_with_limits(":memory:", fs_hub::youtube::YtCfg { key: Some("secret-key".into()), base }, l).unwrap();
    (fs_hub::router(app), parent.unwrap())
}

#[tokio::test]
async fn request_rate_limit_per_token() {
    let l = fs_hub::Limits { req_per_min: 3, yt_per_token_hour: 100, yt_global_day: 100, ..Default::default() };
    let (app, tok) = limited(l, "http://127.0.0.1:9".into());
    for _ in 0..3 {
        assert_eq!(req(&app, "/v1/policy", &tok).await.0, StatusCode::OK);
    }
    let r = Request::builder().uri("/v1/policy").header("authorization", format!("Bearer {tok}")).body(Body::empty()).unwrap();
    let resp = app.clone().oneshot(r).await.unwrap();
    assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(resp.headers().contains_key("retry-after"));
}

#[tokio::test]
async fn youtube_upstream_budget_per_token_and_global_cache_hits_free() {
    let hits = Arc::new(AtomicUsize::new(0));
    let base = mock_upstream(hits.clone()).await;
    let l = fs_hub::Limits { req_per_min: 1000, yt_per_token_hour: 2, yt_global_day: 100, ..Default::default() };
    let (app, tok) = limited(l, base.clone());
    assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO01", &tok).await.0, StatusCode::OK);
    // cache hits cost nothing, however many
    for _ in 0..10 {
        assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO01", &tok).await.0, StatusCode::OK);
    }
    assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO02", &tok).await.0, StatusCode::OK);
    let before = hits.load(Ordering::SeqCst);
    assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO03", &tok).await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(hits.load(Ordering::SeqCst), before, "no upstream call once over budget");
    // global cap
    let l = fs_hub::Limits { req_per_min: 1000, yt_per_token_hour: 100, yt_global_day: 1, ..Default::default() };
    let (app, tok) = limited(l, base);
    assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO01", &tok).await.0, StatusCode::OK);
    assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO02", &tok).await.0, StatusCode::TOO_MANY_REQUESTS);
    // uploads now cost 1 unit; the global budget of 1 was used by the video lookup
    assert_eq!(req(&app, "/v1/youtube/uploads?channel=UCabcdefghijklmnopqrstuv", &tok).await.0, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn search_is_cached_validated_and_budgeted_separately() {
    let hits = Arc::new(AtomicUsize::new(0));
    let base = mock_upstream(hits).await;
    let (app, tok) = hub(Some("secret-key"), base).await;
    let (st, j) = req(&app, "/v1/youtube/search?q=pohadky%20pro%20deti", &tok).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(j["ids"], json!(["SEARCHVID01", "SEARCHVID02"]));
    assert_eq!(j["cached"], false);
    // same query (case / spacing / diacritics folded) is served from cache and costs no budget
    let (_, j2) = req(&app, "/v1/youtube/search?q=%20Pohádky%20%20PRO%20děti", &tok).await;
    assert_eq!(j2["cached"], true);
    assert_eq!(req(&app, "/v1/youtube/search?q=a", &tok).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(req(&app, "/v1/youtube/search?q=abc", "wrong").await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn search_budget_is_separate_from_lookups() {
    let hits = Arc::new(AtomicUsize::new(0));
    let base = mock_upstream(hits.clone()).await;
    let l = fs_hub::Limits { req_per_min: 1000, search_per_token_hour: 2, ..Default::default() };
    let (app, tok) = limited(l, base);
    assert_eq!(req(&app, "/v1/youtube/search?q=one", &tok).await.0, StatusCode::OK);
    assert_eq!(req(&app, "/v1/youtube/search?q=two", &tok).await.0, StatusCode::OK);
    let before = hits.load(Ordering::SeqCst);
    assert_eq!(req(&app, "/v1/youtube/search?q=three", &tok).await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(hits.load(Ordering::SeqCst), before, "no upstream call once over budget");
    // video lookups are unaffected by the exhausted search budget
    assert_eq!(req(&app, "/v1/youtube/videos?ids=GOODVIDEO01", &tok).await.0, StatusCode::OK);
}

#[tokio::test]
async fn popular_and_channel_pages() {
    let hits = Arc::new(AtomicUsize::new(0));
    let base = mock_upstream(hits.clone()).await;
    let (app, tok) = hub(Some("secret-key"), base).await;
    let (st, j) = req(&app, "/v1/youtube/popular", &tok).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(j["ids"], json!(["POPULARVID1", "POPULARVID2"]));
    let (st, j) = req(&app, "/v1/youtube/channel?id=UCabcdefghijklmnopqrstuv", &tok).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(j["channel"]["title"], "Dobré pohádky");
    assert_eq!(j["ids"], json!(["GOODVIDEO01", "GOODVIDEO02"]));
    let before = hits.load(Ordering::SeqCst);
    let _ = req(&app, "/v1/youtube/channel?id=UCabcdefghijklmnopqrstuv", &tok).await;
    let _ = req(&app, "/v1/youtube/popular", &tok).await;
    assert_eq!(hits.load(Ordering::SeqCst), before, "cached");
    assert_eq!(req(&app, "/v1/youtube/channel?id=bad", &tok).await.0, StatusCode::BAD_REQUEST);
}
