//! FamilyShield Hub v0. Two roles: `parent` (everything) and `device` (read policy, ask for approval,
//! report history). Tokens are random 256-bit values, stored only as SHA-256 hashes.
//! Rate limits (fixed windows, in memory, per token): general requests/min and YouTube upstream calls/hour,
//! plus one global daily cap on upstream calls so no device can drain the API quota. Cache hits are free.
//! NOT YET: device-key signatures; limits reset on restart.
use axum::{
    body::Body,
    extract::{Path, Query, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{delete, get, post, put},
    Extension, Json, Router,
};
pub mod tls;
pub mod youtube;

use fs_core::media::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Rate limits. YouTube Data API default quota is 10 000 units/day; each upstream call costs 1 unit.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Authenticated requests per token per minute.
    pub req_per_min: u32,
    /// Upstream YouTube calls per token per hour (cache misses only).
    pub yt_per_token_hour: u32,
    /// Upstream YouTube calls for the whole hub per day.
    pub yt_global_day: u32,
    /// Searches per token per hour. One search costs 100 YouTube quota units (of 10 000 per day).
    pub search_per_token_hour: u32,
    /// Searches for the whole hub per day (default 90 = 9 000 quota units, leaving room for lookups).
    pub search_global_day: u32,
}
impl Default for Limits {
    fn default() -> Self {
        Limits { req_per_min: 120, yt_per_token_hour: 300, yt_global_day: 3000, search_per_token_hour: 20, search_global_day: 90 }
    }
}
impl Limits {
    /// Optional overrides: FS_LIMIT_REQ_PER_MIN, FS_LIMIT_YT_PER_TOKEN_HOUR, FS_LIMIT_YT_GLOBAL_DAY.
    pub fn from_env() -> Self {
        let g = |k: &str, d: u32| std::env::var(k).ok().and_then(|v| v.trim().parse().ok()).unwrap_or(d);
        let d = Limits::default();
        Limits {
            req_per_min: g("FS_LIMIT_REQ_PER_MIN", d.req_per_min),
            yt_per_token_hour: g("FS_LIMIT_YT_PER_TOKEN_HOUR", d.yt_per_token_hour),
            yt_global_day: g("FS_LIMIT_YT_GLOBAL_DAY", d.yt_global_day),
            search_per_token_hour: g("FS_LIMIT_SEARCH_PER_TOKEN_HOUR", d.search_per_token_hour),
            search_global_day: g("FS_LIMIT_SEARCH_GLOBAL_DAY", d.search_global_day),
        }
    }
}

pub struct App {
    db: Mutex<Connection>,
    yt: youtube::YtCfg,
    limits: Limits,
    windows: Mutex<HashMap<String, (i64, u32)>>,
}

/// Identifies the authenticated token (hash) for per-token limits.
#[derive(Clone)]
pub struct Caller(String);

impl App {
    /// Fixed-window counter: consumes `cost` units of `limit` per `period` seconds, or returns seconds to wait.
    fn take(&self, key: String, cost: u32, limit: u32, period: i64) -> Result<(), i64> {
        let t = now();
        let mut w = self.windows.lock().unwrap();
        if w.len() > 10_000 {
            w.retain(|_, (start, _)| t - *start < 86_400);
        }
        let e = w.entry(key).or_insert((t, 0));
        if t - e.0 >= period {
            *e = (t, 0);
        }
        if e.1.saturating_add(cost) > limit {
            return Err((e.0 + period - t).max(1));
        }
        e.1 += cost;
        Ok(())
    }
    fn usage(&self, key: &str, limit: u32, period: i64) -> Value {
        let t = now();
        let w = self.windows.lock().unwrap();
        let (used, resets) = match w.get(key) {
            Some((start, n)) if t - *start < period => (*n, *start + period - t),
            _ => (0, period),
        };
        json!({"used": used, "limit": limit, "resets_in_s": resets})
    }
    /// Reserve upstream YouTube calls for this caller; 429 with Retry-After when over budget.
    fn yt_budget(&self, who: &Caller, cost: u32) -> Result<(), (StatusCode, String)> {
        let l = self.limits;
        let over = |s: i64, what: &str| (StatusCode::TOO_MANY_REQUESTS, format!("{what}; retry after {s}s"));
        self.take("ytg".to_string(), 0, l.yt_global_day, 86_400).map_err(|s| over(s, "hub YouTube daily budget used up"))?;
        self.take(format!("yt:{}", who.0), cost, l.yt_per_token_hour, 3_600).map_err(|s| over(s, "YouTube lookup limit for this token reached"))?;
        self.take("ytg".to_string(), cost, l.yt_global_day, 86_400).map_err(|s| over(s, "hub YouTube daily budget used up"))
    }
}
impl App {
    /// A search is billed separately (100 quota units each), so it has its own, much smaller budget.
    fn search_budget(&self, who: &Caller) -> Result<(), (StatusCode, String)> {
        let l = self.limits;
        let over = |s: i64, what: &str| (StatusCode::TOO_MANY_REQUESTS, format!("{what}; retry after {s}s"));
        self.take("sg".to_string(), 0, l.search_global_day, 86_400).map_err(|s| over(s, "hub search budget for today used up"))?;
        self.take(format!("s:{}", who.0), 1, l.search_per_token_hour, 3_600).map_err(|s| over(s, "search limit for this token reached"))?;
        self.take("sg".to_string(), 1, l.search_global_day, 86_400).map_err(|s| over(s, "hub search budget for today used up"))
    }
}
type S = Arc<App>;
type R = Result<Json<Value>, (StatusCode, String)>;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Parent,
    Device,
}

fn e500<E: std::fmt::Display>(e: E) -> (StatusCode, String) {
    (StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
}
fn bad(m: &str) -> (StatusCode, String) {
    (StatusCode::BAD_REQUEST, m.to_string())
}
fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}
fn sha(s: &str) -> String {
    Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}
pub fn new_token() -> String {
    let mut b = [0u8; 32];
    getrandom::getrandom(&mut b).expect("os randomness");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rules(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL,
  action TEXT NOT NULL, shorts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE(kind,value));
CREATE TABLE IF NOT EXISTS tokens(hash TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS approvals(id INTEGER PRIMARY KEY, media_id TEXT NOT NULL, kind TEXT, title TEXT,
  channel_id TEXT, channel_title TEXT, status TEXT NOT NULL DEFAULT 'pending', requested_at INTEGER NOT NULL, decided_at INTEGER);
CREATE TABLE IF NOT EXISTS yt_video(id TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS yt_uploads(channel TEXT PRIMARY KEY, ids TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS yt_channel(id TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS yt_popular(k TEXT PRIMARY KEY, ids TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS yt_search(q TEXT PRIMARY KEY, ids TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, media_id TEXT, title TEXT, decision TEXT, reason TEXT);
";

/// Opens the DB, creates schema/defaults. Returns the app and, on first run, the new parent token.
pub fn open(path: &str) -> rusqlite::Result<(S, Option<String>)> {
    open_with(path, youtube::YtCfg::from_env())
}

pub fn open_with(path: &str, yt: youtube::YtCfg) -> rusqlite::Result<(S, Option<String>)> {
    open_with_limits(path, yt, Limits::from_env())
}

pub fn open_with_limits(path: &str, yt: youtube::YtCfg, limits: Limits) -> rusqlite::Result<(S, Option<String>)> {
    let c = if path == ":memory:" { Connection::open_in_memory()? } else { Connection::open(path)? };
    c.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;
    c.execute_batch(SCHEMA)?;
    // additive migration for databases created before `last_seen` existed (error = column already there)
    let _ = c.execute("ALTER TABLE tokens ADD COLUMN last_seen INTEGER", []);
    c.execute("INSERT OR IGNORE INTO settings(key,value) VALUES('mode','allowlist'),('shorts','block'),('rev','1'),('similar_min','3')", [])?;
    let have: i64 = c.query_row("SELECT COUNT(*) FROM tokens WHERE role='parent'", [], |r| r.get(0))?;
    let mut first = None;
    if have == 0 {
        let t = new_token();
        c.execute("INSERT INTO tokens(hash,role,name,created_at) VALUES(?1,'parent','initial',?2)", params![sha(&t), now()])?;
        first = Some(t);
    }
    Ok((Arc::new(App { db: Mutex::new(c), yt, limits, windows: Mutex::new(HashMap::new()) }), first))
}

/// Same as `router` but allows browser requests from exactly one origin (e.g. the player's address).
pub fn router_cors(app: S, origin: &str) -> Router {
    use axum::http::{HeaderValue, Method};
    use tower_http::cors::CorsLayer;
    let o = HeaderValue::from_str(origin).expect("valid origin header value");
    router(app).layer(
        CorsLayer::new()
            .allow_origin(o)
            .allow_methods([Method::GET, Method::POST, Method::PUT, Method::DELETE])
            .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]),
    )
}

pub fn router(app: S) -> Router {
    Router::new()
        .route("/v1/policy", get(get_policy))
        .route("/v1/settings", put(put_settings))
        .route("/v1/rules", get(list_rules).post(add_rule))
        .route("/v1/rules/similar", post(block_similar))
        .route("/v1/rules/:id", delete(del_rule))
        .route("/v1/devices", get(list_devices).post(add_device))
        .route("/v1/devices/:id", delete(del_device))
        .route("/v1/status", get(status))
        .route("/v1/youtube/videos", get(yt_videos))
        .route("/v1/youtube/uploads", get(yt_uploads))
        .route("/v1/youtube/search", get(yt_search))
        .route("/v1/youtube/popular", get(yt_popular))
        .route("/v1/youtube/channel", get(yt_channel))
        .route("/v1/decide", post(decide))
        .route("/v1/approvals", get(list_approvals).post(ask_approval))
        .route("/v1/approvals/:id/decision", post(decide_approval))
        .route("/v1/history", get(get_history).post(add_history))
        .layer(middleware::from_fn_with_state(app.clone(), auth))
        .route("/healthz", get(|| async { "ok" }))
        .with_state(app)
}

async fn auth(State(app): State<S>, mut req: Request<Body>, next: Next) -> Result<Response, StatusCode> {
    let tok = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?
        .to_string();
    let hash = sha(&tok);
    let role: Option<String> = app
        .db
        .lock()
        .unwrap()
        .query_row("SELECT role FROM tokens WHERE hash=?1", [&hash], |r| r.get(0))
        .optional()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let role = match role.as_deref() {
        Some("parent") => Role::Parent,
        Some("device") => Role::Device,
        _ => return Err(StatusCode::UNAUTHORIZED),
    };
    {
        // at most one write per token per minute
        let t = now();
        let _ = app.db.lock().unwrap().execute("UPDATE tokens SET last_seen=?2 WHERE hash=?1 AND (last_seen IS NULL OR last_seen < ?2 - 60)", params![&hash, t]);
    }
    if let Err(wait) = app.take(format!("req:{hash}"), 1, app.limits.req_per_min, 60) {
        return Ok(Response::builder()
            .status(StatusCode::TOO_MANY_REQUESTS)
            .header(header::RETRY_AFTER, wait.to_string())
            .body(Body::from("rate limit exceeded"))
            .unwrap());
    }
    req.extensions_mut().insert(role);
    req.extensions_mut().insert(Caller(hash));
    Ok(next.run(req).await)
}

fn parent_only(r: Role) -> Result<(), (StatusCode, String)> {
    if r == Role::Parent { Ok(()) } else { Err((StatusCode::FORBIDDEN, "parent only".into())) }
}

fn bump_rev(c: &Connection) -> rusqlite::Result<()> {
    c.execute("UPDATE settings SET value=CAST(value AS INTEGER)+1 WHERE key='rev'", []).map(|_| ())
}
fn setting(c: &Connection, k: &str) -> rusqlite::Result<String> {
    c.query_row("SELECT value FROM settings WHERE key=?1", [k], |r| r.get(0))
}

fn build_policy(c: &Connection) -> rusqlite::Result<(MediaPolicy, Value)> {
    let mode = setting(c, "mode")?;
    let shorts = setting(c, "shorts")?;
    let rev: i64 = setting(c, "rev")?.parse().unwrap_or(1);
    let mut p = MediaPolicy::new(
        if mode == "filtered" { Mode::Filtered } else { Mode::AllowlistOnly },
        match shorts.as_str() {
            "approved_only" => ShortsPolicy::ApprovedOnly,
            "allow" => ShortsPolicy::AllowFiltered,
            _ => ShortsPolicy::Block,
        },
    );
    let mut st = c.prepare("SELECT kind,value,action,shorts FROM rules")?;
    let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?)))?;
    let (mut ac, mut bc, mut av, mut bv, mut bn) = (serde_json::Map::new(), vec![], vec![], vec![], vec![]);
    let (mut bt, mut stg, mut bk, mut bcat) = (vec![], vec![], vec![], vec![]);
    let similar_min: usize = setting(c, "similar_min").ok().and_then(|v| v.parse().ok()).unwrap_or(3);
    p.soft_min = similar_min;
    for row in rows {
        let (kind, value, action, sh) = row?;
        match (kind.as_str(), action.as_str()) {
            ("channel", "allow") => {
                p.approved_channels.insert(value.clone(), sh != 0);
                ac.insert(value, json!(sh != 0));
            }
            ("channel", "block") => {
                p.blocked_channels.insert(value.clone());
                bc.push(value);
            }
            ("video", "allow") => {
                p.approved_videos.insert(value.clone());
                av.push(value);
            }
            ("video", "block") => {
                p.blocked_videos.insert(value.clone());
                bv.push(value);
            }
            ("channel_name", "block") => {
                p.blocked_channel_names.insert(normalize_channel_name(&value));
                bn.push(value);
            }
            ("tag", "block") => {
                p.block_tag(&value);
                bt.push(value);
            }
            ("tag_soft", "block") => {
                p.soft_tag(&value);
                stg.push(value);
            }
            ("keyword", "block") => {
                p.block_keyword(&value);
                bk.push(value);
            }
            ("category", "block") => {
                p.blocked_categories.insert(value.clone());
                bcat.push(value);
            }
            _ => {}
        }
    }
    let doc = json!({"rev":rev,"mode":mode,"shorts":shorts,"approved_channels":ac,"blocked_channels":bc,
        "approved_videos":av,"blocked_videos":bv,"blocked_channel_names":bn,
        "blocked_tags":bt,"soft_tags":stg,"soft_min":similar_min,"blocked_keywords":bk,"blocked_categories":bcat});
    Ok((p, doc))
}

async fn get_policy(State(a): State<S>) -> R {
    let c = a.db.lock().unwrap();
    Ok(Json(build_policy(&c).map_err(e500)?.1))
}

#[derive(Deserialize)]
struct SettingsIn {
    mode: Option<String>,
    shorts: Option<String>,
    /// How many tags of a video must match auto-collected tags of blocked videos (0 = off, max 10).
    similar_min: Option<u32>,
}
async fn put_settings(State(a): State<S>, Extension(r): Extension<Role>, Json(i): Json<SettingsIn>) -> R {
    parent_only(r)?;
    let c = a.db.lock().unwrap();
    if let Some(m) = i.mode {
        if m != "allowlist" && m != "filtered" {
            return Err(bad("mode must be allowlist|filtered"));
        }
        c.execute("UPDATE settings SET value=?1 WHERE key='mode'", [m]).map_err(e500)?;
    }
    if let Some(s) = i.shorts {
        if !["block", "approved_only", "allow"].contains(&s.as_str()) {
            return Err(bad("shorts must be block|approved_only|allow"));
        }
        c.execute("UPDATE settings SET value=?1 WHERE key='shorts'", [s]).map_err(e500)?;
    }
    if let Some(n) = i.similar_min {
        if n > 10 {
            return Err(bad("similar_min must be 0-10"));
        }
        c.execute("UPDATE settings SET value=?1 WHERE key='similar_min'", [n.to_string()]).map_err(e500)?;
    }
    bump_rev(&c).map_err(e500)?;
    Ok(Json(build_policy(&c).map_err(e500)?.1))
}

#[derive(Deserialize)]
struct RuleIn {
    kind: String,
    value: String,
    action: String,
    #[serde(default)]
    shorts: bool,
}
fn put_rule(c: &Connection, i: &RuleIn) -> Result<(), (StatusCode, String)> {
    let similar_kind = ["tag", "tag_soft", "keyword", "category"].contains(&i.kind.as_str());
    if similar_kind {
        // heuristic rules: block only; sensible lengths so one stray letter cannot block half of YouTube
        let f = fold_text(&i.value);
        let min = if i.kind == "keyword" { 3 } else { 2 };
        let ok = i.action == "block"
            && f.len() >= min
            && i.value.len() <= 100
            && (i.kind != "category" || i.value.trim().bytes().all(|b| b.is_ascii_digit()));
        if !ok {
            return Err(bad("invalid similarity rule"));
        }
    }
    let ok_kind = similar_kind || ["video", "channel", "channel_name"].contains(&i.kind.as_str());
    if !ok_kind || !["allow", "block"].contains(&i.action.as_str()) || i.value.trim().is_empty() || i.value.len() > 200 {
        return Err(bad("invalid rule"));
    }
    if i.kind == "channel_name" && i.action == "allow" {
        return Err(bad("channel_name supports block only"));
    }
    if i.kind == "video" && parse_valid_video_id(&i.value).is_none() {
        return Err(bad("video value must be an 11-char YouTube id"));
    }
    c.execute(
        "INSERT INTO rules(kind,value,action,shorts,created_at) VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(kind,value) DO UPDATE SET action=excluded.action, shorts=excluded.shorts",
        params![i.kind, i.value.trim(), i.action, i.shorts as i64, now()],
    )
    .map_err(e500)?;
    bump_rev(c).map_err(e500)
}
fn parse_valid_video_id(s: &str) -> Option<()> {
    parse_youtube_url(&format!("https://youtu.be/{s}")).map(|_| ())
}
async fn add_rule(State(a): State<S>, Extension(r): Extension<Role>, Json(i): Json<RuleIn>) -> R {
    parent_only(r)?;
    let c = a.db.lock().unwrap();
    put_rule(&c, &i)?;
    Ok(Json(json!({"ok":true})))
}
async fn list_rules(State(a): State<S>, Extension(r): Extension<Role>) -> R {
    parent_only(r)?;
    let c = a.db.lock().unwrap();
    let mut st = c.prepare("SELECT id,kind,value,action,shorts FROM rules ORDER BY id").map_err(e500)?;
    let v: Vec<Value> = st
        .query_map([], |r| Ok(json!({"id":r.get::<_,i64>(0)?,"kind":r.get::<_,String>(1)?,"value":r.get::<_,String>(2)?,"action":r.get::<_,String>(3)?,"shorts":r.get::<_,i64>(4)? != 0})))
        .map_err(e500)?
        .filter_map(|x| x.ok())
        .collect();
    Ok(Json(json!(v)))
}
async fn del_rule(State(a): State<S>, Extension(r): Extension<Role>, Path(id): Path<i64>) -> R {
    parent_only(r)?;
    let c = a.db.lock().unwrap();
    let n = c.execute("DELETE FROM rules WHERE id=?1", [id]).map_err(e500)?;
    if n == 0 {
        return Err((StatusCode::NOT_FOUND, "no such rule".into()));
    }
    bump_rev(&c).map_err(e500)?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
struct DeviceIn {
    name: String,
}
/// Returns the new device token ONCE; only its hash is stored.
async fn add_device(State(a): State<S>, Extension(r): Extension<Role>, Json(i): Json<DeviceIn>) -> R {
    parent_only(r)?;
    if i.name.trim().is_empty() || i.name.len() > 80 {
        return Err(bad("name required"));
    }
    let t = new_token();
    a.db.lock().unwrap().execute("INSERT INTO tokens(hash,role,name,created_at) VALUES(?1,'device',?2,?3)", params![sha(&t), i.name.trim(), now()]).map_err(e500)?;
    Ok(Json(json!({"token":t})))
}

async fn list_devices(State(a): State<S>, Extension(r): Extension<Role>) -> R {
    parent_only(r)?;
    let c = a.db.lock().unwrap();
    let mut st = c.prepare("SELECT rowid,name,created_at,last_seen FROM tokens WHERE role='device' ORDER BY rowid").map_err(e500)?;
    let v: Vec<Value> = st
        .query_map([], |r| Ok(json!({"id":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,"created_at":r.get::<_,i64>(2)?,"last_seen":r.get::<_,Option<i64>>(3)?})))
        .map_err(e500)?
        .filter_map(|x| x.ok())
        .collect();
    Ok(Json(json!(v)))
}
/// Revokes a device token immediately (parent tokens cannot be removed here).
async fn del_device(State(a): State<S>, Extension(r): Extension<Role>, Path(id): Path<i64>) -> R {
    parent_only(r)?;
    let n = a.db.lock().unwrap().execute("DELETE FROM tokens WHERE rowid=?1 AND role='device'", [id]).map_err(e500)?;
    if n == 0 {
        return Err((StatusCode::NOT_FOUND, "no such device".into()));
    }
    Ok(Json(json!({"ok":true})))
}
async fn status(State(a): State<S>, Extension(r): Extension<Role>) -> R {
    parent_only(r)?;
    let (pending, devices, rev) = {
        let c = a.db.lock().unwrap();
        let n = |q: &str| c.query_row(q, [], |r| r.get::<_, i64>(0)).unwrap_or(0);
        (n("SELECT COUNT(*) FROM approvals WHERE status='pending'"), n("SELECT COUNT(*) FROM tokens WHERE role='device'"), setting(&c, "rev").unwrap_or_default())
    };
    Ok(Json(json!({
        "youtube_key_configured": a.yt.key.is_some(),
        "youtube_daily": a.usage("ytg", a.limits.yt_global_day, 86_400),
        "limits": {"req_per_min": a.limits.req_per_min, "yt_per_token_hour": a.limits.yt_per_token_hour, "yt_global_day": a.limits.yt_global_day},
        "pending_approvals": pending, "devices": devices, "rev": rev,
    })))
}

#[derive(Deserialize)]
struct VideoIn {
    id: String,
    #[serde(default)]
    channel_id: String,
    channel_title: Option<String>,
    #[serde(default)]
    is_short: bool,
}
#[derive(Deserialize)]
struct DecideIn {
    video: VideoIn,
}
fn decision_json(d: Decision) -> Value {
    match d {
        Decision::Play => json!({"decision":"play"}),
        Decision::AskParent(r) => json!({"decision":"ask","reason":r}),
        Decision::Block(r) => json!({"decision":"block","reason":r}),
    }
}
/// Authoritative decision. Verdict is always "not classified" until the classifier exists;
/// the uploader's "made for kids" flag is deliberately not accepted as input.
async fn decide(State(a): State<S>, Extension(who): Extension<Caller>, Json(i): Json<DecideIn>) -> R {
    // The hub looks the video up itself: a device cannot hide tags/title/channel by sending less.
    let id = i.video.id.clone();
    let meta = if parse_valid_video_id(&id).is_some() && a.yt.key.is_some() {
        meta_for(&a, &who, vec![id.clone()]).await.ok().and_then(|mut m| m.remove(&id)).filter(|v| v.is_object())
    } else {
        None
    };
    let c = a.db.lock().unwrap();
    let (p, _) = build_policy(&c).map_err(e500)?;
    let mut v = VideoInfo {
        id: i.video.id,
        channel_id: i.video.channel_id,
        channel_title: i.video.channel_title,
        is_short: i.video.is_short,
        verdict: None,
        title: None,
        tags: vec![],
        category_id: None,
    };
    if let Some(m) = &meta {
        v.channel_id = m["channel_id"].as_str().unwrap_or("").to_string();
        v.channel_title = m["channel_title"].as_str().map(String::from);
        v.is_short = m["is_short"].as_bool().unwrap_or(false);
        v.title = m["title"].as_str().map(String::from);
        v.tags = m["tags"].as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(String::from)).collect()).unwrap_or_default();
        v.category_id = m["category_id"].as_str().map(String::from);
    }
    let mut d = p.decide(&v);
    // Fail closed: similarity rules exist but this video could not be checked against them.
    if meta.is_none() && p.has_similarity_rules() && d == Decision::Play {
        d = Decision::AskParent("could not check the video against similarity rules");
    }
    Ok(Json(decision_json(d)))
}

#[derive(Deserialize)]
struct AskIn {
    media_id: String,
    kind: Option<String>,
    title: Option<String>,
    channel_id: Option<String>,
    channel_title: Option<String>,
}
async fn ask_approval(State(a): State<S>, Json(i): Json<AskIn>) -> R {
    if parse_valid_video_id(&i.media_id).is_none() {
        return Err(bad("media_id must be a YouTube video id"));
    }
    let c = a.db.lock().unwrap();
    let dup: Option<i64> = c.query_row("SELECT id FROM approvals WHERE media_id=?1 AND status='pending'", [&i.media_id], |r| r.get(0)).optional().map_err(e500)?;
    if let Some(id) = dup {
        return Ok(Json(json!({"id":id,"duplicate":true})));
    }
    c.execute(
        "INSERT INTO approvals(media_id,kind,title,channel_id,channel_title,requested_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![i.media_id, i.kind, i.title, i.channel_id, i.channel_title, now()],
    )
    .map_err(e500)?;
    Ok(Json(json!({"id":c.last_insert_rowid()})))
}
#[derive(Deserialize)]
struct StatusQ {
    status: Option<String>,
}
async fn list_approvals(State(a): State<S>, Extension(r): Extension<Role>, Query(q): Query<StatusQ>) -> R {
    parent_only(r)?;
    let c = a.db.lock().unwrap();
    let st = q.status.unwrap_or_else(|| "pending".into());
    let mut s = c.prepare("SELECT id,media_id,kind,title,channel_id,channel_title,status,requested_at FROM approvals WHERE status=?1 ORDER BY id").map_err(e500)?;
    let v: Vec<Value> = s
        .query_map([st], |r| Ok(json!({"id":r.get::<_,i64>(0)?,"media_id":r.get::<_,String>(1)?,"kind":r.get::<_,Option<String>>(2)?,"title":r.get::<_,Option<String>>(3)?,
            "channel_id":r.get::<_,Option<String>>(4)?,"channel_title":r.get::<_,Option<String>>(5)?,"status":r.get::<_,String>(6)?,"requested_at":r.get::<_,i64>(7)?})))
        .map_err(e500)?
        .filter_map(|x| x.ok())
        .collect();
    Ok(Json(json!(v)))
}
/// Extra rules a parent can attach to blocking a video: "and also everything like it".
#[derive(Deserialize, Default)]
struct SimilarIn {
    /// Block the whole channel of the video.
    #[serde(default)]
    channel: bool,
    /// Tags that block on a single match (chosen by the parent from the video's tags).
    #[serde(default)]
    tags: Vec<String>,
    /// Whole words/phrases in titles (chosen by the parent).
    #[serde(default)]
    keywords: Vec<String>,
    /// Automatically take the video's tags as "soft" tags (blocks videos sharing `similar_min` of them).
    #[serde(default)]
    soft_from_video: bool,
    /// Block the whole YouTube category of the video (coarse, e.g. all of "Gaming").
    #[serde(default)]
    category: bool,
}
impl SimilarIn {
    fn needs_meta(&self) -> bool {
        self.soft_from_video || self.category
    }
}

/// All-or-nothing: if `f` fails, every rule it wrote is rolled back.
fn atomic<T>(c: &Connection, f: impl FnOnce() -> Result<T, (StatusCode, String)>) -> Result<T, (StatusCode, String)> {
    c.execute_batch("SAVEPOINT fs_atomic").map_err(e500)?;
    match f() {
        Ok(v) => {
            c.execute_batch("RELEASE fs_atomic").map_err(e500)?;
            Ok(v)
        }
        Err(e) => {
            let _ = c.execute_batch("ROLLBACK TO fs_atomic; RELEASE fs_atomic");
            Err(e)
        }
    }
}

/// Writes the similarity rules. `meta` is the video's cached metadata (required for soft tags / category).
fn apply_similar(c: &Connection, s: &SimilarIn, channel_id: Option<&str>, meta: Option<&Value>) -> Result<(), (StatusCode, String)> {
    let rule = |kind: &str, value: &str| RuleIn { kind: kind.into(), value: value.to_string(), action: "block".into(), shorts: false };
    if s.tags.len() > 50 || s.keywords.len() > 20 {
        return Err(bad("too many tags/keywords"));
    }
    if s.channel {
        let ch = channel_id.filter(|c| !c.is_empty()).ok_or_else(|| bad("channel id unknown"))?;
        put_rule(c, &rule("channel", ch))?;
    }
    for t in &s.tags {
        put_rule(c, &rule("tag", t.trim()))?;
    }
    for k in &s.keywords {
        put_rule(c, &rule("keyword", k.trim()))?;
    }
    if s.needs_meta() {
        let m = meta.filter(|m| m.is_object()).ok_or_else(|| (StatusCode::BAD_GATEWAY, "video metadata unavailable".into()))?;
        if s.soft_from_video {
            for t in m["tags"].as_array().into_iter().flatten().filter_map(|t| t.as_str()).take(15) {
                if fold_text(t).len() >= 2 {
                    put_rule(c, &rule("tag_soft", t.trim()))?;
                }
            }
        }
        if s.category {
            let cat = m["category_id"].as_str().ok_or_else(|| bad("video has no category"))?;
            put_rule(c, &rule("category", cat))?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct DecisionIn {
    decision: String,
    /// Only with `block_video`.
    similar: Option<SimilarIn>,
}
async fn decide_approval(State(a): State<S>, Extension(r): Extension<Role>, Extension(who): Extension<Caller>, Path(id): Path<i64>, Json(i): Json<DecisionIn>) -> R {
    parent_only(r)?;
    if i.similar.is_some() && i.decision != "block_video" {
        return Err(bad("similar only goes with block_video"));
    }
    let row: Option<(String, Option<String>, String)> = a
        .db
        .lock()
        .unwrap()
        .query_row("SELECT media_id,channel_id,status FROM approvals WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()
        .map_err(e500)?;
    let (media, chan, status) = row.ok_or((StatusCode::NOT_FOUND, "no such approval".into()))?;
    if status != "pending" {
        return Err((StatusCode::CONFLICT, "already decided".into()));
    }
    let meta = match &i.similar {
        Some(s) if s.needs_meta() => meta_for(&a, &who, vec![media.clone()]).await?.remove(&media),
        _ => None,
    };
    let c = a.db.lock().unwrap();
    let rule = |kind: &str, value: String, action: &str| RuleIn { kind: kind.into(), value, action: action.into(), shorts: false };
    atomic(&c, || {
        match i.decision.as_str() {
            "approve_video" => put_rule(&c, &rule("video", media, "allow"))?,
            "block_video" => {
                put_rule(&c, &rule("video", media, "block"))?;
                if let Some(s) = &i.similar {
                    apply_similar(&c, s, chan.as_deref(), meta.as_ref())?;
                }
            }
            "approve_channel" | "block_channel" => {
                let ch = chan.filter(|s| !s.is_empty()).ok_or_else(|| bad("request has no channel id"))?;
                put_rule(&c, &rule("channel", ch, if i.decision == "approve_channel" { "allow" } else { "block" }))?
            }
            "deny" => {}
            _ => return Err(bad("unknown decision")),
        }
        let n = c.execute("UPDATE approvals SET status=?1, decided_at=?2 WHERE id=?3 AND status='pending'", params![i.decision, now(), id]).map_err(e500)?;
        if n == 0 {
            return Err((StatusCode::CONFLICT, "already decided".into()));
        }
        Ok(())
    })?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
struct BlockSimilarIn {
    video_id: String,
    /// Also block the video itself (default true).
    #[serde(default = "yes")]
    block_video: bool,
    #[serde(default)]
    similar: SimilarIn,
}
fn yes() -> bool {
    true
}
/// Parent: block a video (given by id, e.g. from the lists screen) together with chosen similar content.
async fn block_similar(State(a): State<S>, Extension(r): Extension<Role>, Extension(who): Extension<Caller>, Json(i): Json<BlockSimilarIn>) -> R {
    parent_only(r)?;
    if parse_valid_video_id(&i.video_id).is_none() {
        return Err(bad("video_id must be a YouTube video id"));
    }
    let meta = if i.similar.needs_meta() || i.similar.channel {
        meta_for(&a, &who, vec![i.video_id.clone()]).await?.remove(&i.video_id).filter(|m| m.is_object())
    } else {
        None
    };
    let c = a.db.lock().unwrap();
    atomic(&c, || {
        if i.block_video {
            put_rule(&c, &RuleIn { kind: "video".into(), value: i.video_id.clone(), action: "block".into(), shorts: false })?;
        }
        let ch = meta.as_ref().and_then(|m| m["channel_id"].as_str());
        apply_similar(&c, &i.similar, ch, meta.as_ref())
    })?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
struct HistIn {
    media_id: Option<String>,
    title: Option<String>,
    decision: String,
    reason: Option<String>,
}
async fn add_history(State(a): State<S>, Json(i): Json<HistIn>) -> R {
    let c = a.db.lock().unwrap();
    c.execute("INSERT INTO history(ts,media_id,title,decision,reason) VALUES(?1,?2,?3,?4,?5)", params![now(), i.media_id, i.title, i.decision, i.reason]).map_err(e500)?;
    // bounded retention: keep newest 5000 rows
    c.execute("DELETE FROM history WHERE id <= (SELECT MAX(id) FROM history) - 5000", []).map_err(e500)?;
    Ok(Json(json!({"ok":true})))
}
async fn get_history(State(a): State<S>, Extension(r): Extension<Role>) -> R {
    parent_only(r)?;
    let c = a.db.lock().unwrap();
    let mut s = c.prepare("SELECT ts,media_id,title,decision,reason FROM history ORDER BY id DESC LIMIT 200").map_err(e500)?;
    let v: Vec<Value> = s
        .query_map([], |r| Ok(json!({"ts":r.get::<_,i64>(0)?,"media_id":r.get::<_,Option<String>>(1)?,"title":r.get::<_,Option<String>>(2)?,"decision":r.get::<_,String>(3)?,"reason":r.get::<_,Option<String>>(4)?})))
        .map_err(e500)?
        .filter_map(|x| x.ok())
        .collect();
    Ok(Json(json!(v)))
}

const VIDEO_TTL: i64 = 6 * 3600; // retention of API data is limited by YouTube's terms; stay far below
const UPLOADS_TTL: i64 = 30 * 60;

#[derive(Deserialize)]
struct IdsQ {
    ids: String,
}
async fn yt_videos(State(a): State<S>, Extension(who): Extension<Caller>, Query(q): Query<IdsQ>) -> R {
    let ids: Vec<String> = q.ids.split(',').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect();
    if ids.is_empty() || ids.len() > 50 || ids.iter().any(|i| parse_valid_video_id(i).is_none()) {
        return Err(bad("ids: 1-50 comma separated YouTube video ids"));
    }
    Ok(Json(json!({"items": meta_for(&a, &who, ids).await?})))
}

/// Metadata for valid video ids from the cache, fetching misses from YouTube (costs budget). Unknown ids map to null.
async fn meta_for(a: &S, who: &Caller, ids: Vec<String>) -> Result<serde_json::Map<String, Value>, (StatusCode, String)> {
    let mut out = serde_json::Map::new();
    let mut missing = vec![];
    {
        let c = a.db.lock().unwrap();
        for id in &ids {
            let row: Option<(String, i64)> = c
                .query_row("SELECT json,at FROM yt_video WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .map_err(e500)?;
            match row {
                Some((j, at)) if now() - at < VIDEO_TTL => {
                    out.insert(id.clone(), serde_json::from_str(&j).unwrap_or(Value::Null));
                }
                _ => missing.push(id.clone()),
            }
        }
    }
    if !missing.is_empty() {
        if a.yt.key.is_none() {
            return Err((StatusCode::SERVICE_UNAVAILABLE, "YouTube API key is not configured on the hub".into()));
        }
        a.yt_budget(who, 1)?;
        let (cfg, m2) = (a.yt.clone(), missing.clone());
        let items = tokio::task::spawn_blocking(move || youtube::fetch_videos(&cfg, &m2))
            .await
            .map_err(e500)?
            .map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
        let c = a.db.lock().unwrap();
        for it in items {
            if let Some(id) = it["id"].as_str().map(String::from) {
                c.execute("INSERT OR REPLACE INTO yt_video VALUES(?1,?2,?3)", params![id, it.to_string(), now()]).map_err(e500)?;
                out.insert(id, it);
            }
        }
        for id in missing {
            out.entry(id).or_insert(Value::Null);
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
struct ChanQ {
    channel: String,
}
async fn yt_uploads(State(a): State<S>, Extension(who): Extension<Caller>, Query(q): Query<ChanQ>) -> R {
    let ch = q.channel;
    if !(ch.len() == 24 && ch.starts_with("UC") && ch.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')) {
        return Err(bad("channel must be a YouTube channel id (UC…)"));
    }
    let cached: Option<(String, i64)> = a
        .db
        .lock()
        .unwrap()
        .query_row("SELECT ids,at FROM yt_uploads WHERE channel=?1", [&ch], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(e500)?;
    if let Some((ids, at)) = cached {
        if now() - at < UPLOADS_TTL {
            return Ok(Json(json!({"ids": serde_json::from_str::<Value>(&ids).unwrap_or(json!([]))})));
        }
    }
    if a.yt.key.is_none() {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "YouTube API key is not configured on the hub".into()));
    }
    a.yt_budget(&who, 2)?;
    let (cfg, ch2) = (a.yt.clone(), ch.clone());
    let ids = tokio::task::spawn_blocking(move || youtube::fetch_uploads(&cfg, &ch2))
        .await
        .map_err(e500)?
        .map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
    a.db.lock().unwrap().execute("INSERT OR REPLACE INTO yt_uploads VALUES(?1,?2,?3)", params![ch, json!(ids).to_string(), now()]).map_err(e500)?;
    Ok(Json(json!({"ids": ids})))
}

const SEARCH_TTL: i64 = 3600;
#[derive(Deserialize)]
struct SearchQ {
    q: String,
}
/// Search is only a source of candidate ids: every result still goes through the policy (`/v1/decide`
/// or the player's own check), so a hit is never trusted just because YouTube returned it.
async fn yt_search(State(a): State<S>, Extension(who): Extension<Caller>, Query(q): Query<SearchQ>) -> R {
    let term: String = q.q.split_whitespace().collect::<Vec<_>>().join(" ");
    if term.chars().count() < 2 || term.chars().count() > 100 {
        return Err(bad("q: 2-100 characters"));
    }
    let key = fs_core::media::fold_text(&term);
    let cached: Option<(String, i64)> = a
        .db
        .lock()
        .unwrap()
        .query_row("SELECT ids,at FROM yt_search WHERE q=?1", [&key], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(e500)?;
    if let Some((ids, at)) = cached {
        if now() - at < SEARCH_TTL {
            return Ok(Json(json!({"ids": serde_json::from_str::<Value>(&ids).unwrap_or(json!([])), "cached": true})));
        }
    }
    if a.yt.key.is_none() {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "YouTube API key is not configured on the hub".into()));
    }
    a.search_budget(&who)?;
    let (cfg, t2) = (a.yt.clone(), term.clone());
    let ids = tokio::task::spawn_blocking(move || youtube::fetch_search(&cfg, &t2))
        .await
        .map_err(e500)?
        .map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
    a.db.lock().unwrap().execute("INSERT OR REPLACE INTO yt_search VALUES(?1,?2,?3)", params![key, json!(ids).to_string(), now()]).map_err(e500)?;
    Ok(Json(json!({"ids": ids, "cached": false})))
}

const CATALOG_TTL: i64 = 3600;
/// Most popular videos: candidates for the home page. Like search results they only enter the player
/// after the policy has decided about every single video.
async fn yt_popular(State(a): State<S>, Extension(who): Extension<Caller>) -> R {
    let cached: Option<(String, i64)> = a
        .db
        .lock()
        .unwrap()
        .query_row("SELECT ids,at FROM yt_popular WHERE k='CZ'", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(e500)?;
    if let Some((ids, at)) = cached {
        if now() - at < CATALOG_TTL {
            return Ok(Json(json!({"ids": serde_json::from_str::<Value>(&ids).unwrap_or(json!([]))})));
        }
    }
    if a.yt.key.is_none() {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "YouTube API key is not configured on the hub".into()));
    }
    a.yt_budget(&who, 1)?;
    let cfg = a.yt.clone();
    let ids = tokio::task::spawn_blocking(move || youtube::fetch_popular(&cfg)).await.map_err(e500)?.map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
    a.db.lock().unwrap().execute("INSERT OR REPLACE INTO yt_popular VALUES('CZ',?1,?2)", params![json!(ids).to_string(), now()]).map_err(e500)?;
    Ok(Json(json!({"ids": ids})))
}

/// Channel page data: name, picture, description and the latest uploads (ids; the player runs the policy on each).
async fn yt_channel(State(a): State<S>, Extension(who): Extension<Caller>, Query(q): Query<ChanQ2>) -> R {
    let ch = q.id;
    if !(ch.len() == 24 && ch.starts_with("UC") && ch.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')) {
        return Err(bad("id must be a YouTube channel id (UC…)"));
    }
    let cached: Option<(String, i64)> = a
        .db
        .lock()
        .unwrap()
        .query_row("SELECT json,at FROM yt_channel WHERE id=?1", [&ch], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(e500)?;
    let info = match cached {
        Some((j, at)) if now() - at < VIDEO_TTL => serde_json::from_str::<Value>(&j).unwrap_or(Value::Null),
        _ => {
            if a.yt.key.is_none() {
                return Err((StatusCode::SERVICE_UNAVAILABLE, "YouTube API key is not configured on the hub".into()));
            }
            a.yt_budget(&who, 1)?;
            let (cfg, c2) = (a.yt.clone(), ch.clone());
            let info = tokio::task::spawn_blocking(move || youtube::fetch_channel(&cfg, &c2)).await.map_err(e500)?.map_err(|e| (StatusCode::BAD_GATEWAY, e))?;
            let Some(info) = info else { return Err((StatusCode::NOT_FOUND, "channel not found".into())) };
            a.db.lock().unwrap().execute("INSERT OR REPLACE INTO yt_channel VALUES(?1,?2,?3)", params![ch, info.to_string(), now()]).map_err(e500)?;
            info
        }
    };
    if q.info.is_some() {
        return Ok(Json(json!({"channel": info, "ids": []})));
    }
    let Json(up) = yt_uploads(State(a), Extension(who), Query(ChanQ { channel: ch })).await?;
    Ok(Json(json!({"channel": info, "ids": up["ids"]})))
}
#[derive(Deserialize)]
struct ChanQ2 {
    id: String,
    /// `info=1`: only name/picture/description (no uploads), for channel lists.
    info: Option<String>,
}
