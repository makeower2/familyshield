//! WASM bridge exposing fs-core media policy to the web player (PWA / Tizen / Android WebView).
//! No wasm-bindgen: tiny C-ABI, JSON in / JSON out, no BigInt (old TV browsers).
use fs_core::media::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
struct PolicyIn {
    mode: String,
    shorts: String,
    #[serde(default)]
    approved_channels: HashMap<String, bool>,
    #[serde(default)]
    blocked_channels: HashSet<String>,
    #[serde(default)]
    approved_videos: HashSet<String>,
    #[serde(default)]
    blocked_videos: HashSet<String>,
    #[serde(default)]
    blocked_channel_names: Vec<String>,
    #[serde(default)]
    blocked_tags: Vec<String>,
    #[serde(default)]
    soft_tags: Vec<String>,
    #[serde(default)]
    soft_min: Option<usize>,
    #[serde(default)]
    blocked_keywords: Vec<String>,
    #[serde(default)]
    blocked_categories: HashSet<String>,
}

#[derive(Deserialize)]
struct VideoIn {
    id: String,
    #[serde(default)]
    channel_id: String,
    #[serde(default)]
    channel_title: Option<String>,
    #[serde(default)]
    is_short: bool,
    #[serde(default)]
    verdict: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    category_id: Option<String>,
}

#[derive(Deserialize)]
struct DecideIn {
    policy: PolicyIn,
    video: VideoIn,
}

#[derive(Serialize)]
struct Out {
    #[serde(skip_serializing_if = "Option::is_none")]
    decision: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    normalized: Option<String>,
}

fn out() -> Out {
    Out { decision: None, reason: None, error: None, id: None, kind: None, normalized: None }
}
fn err(m: &str) -> Out {
    Out { error: Some(m.into()), ..out() }
}

fn verdict(s: &Option<String>) -> Result<Option<ContentVerdict>, String> {
    Ok(match s.as_deref() {
        None | Some("") => None,
        Some("safe") => Some(ContentVerdict::Safe),
        Some("unknown") => Some(ContentVerdict::Unknown),
        Some("suspicious") => Some(ContentVerdict::Suspicious),
        Some("inappropriate") => Some(ContentVerdict::Inappropriate),
        Some("high_risk") => Some(ContentVerdict::HighRisk),
        Some(o) => return Err(format!("bad verdict {o}")),
    })
}

pub fn decide_json(input: &str) -> String {
    let r: Out = (|| -> Result<Out, String> {
        let d: DecideIn = serde_json::from_str(input).map_err(|e| e.to_string())?;
        let mode = match d.policy.mode.as_str() {
            "allowlist" => Mode::AllowlistOnly,
            "filtered" => Mode::Filtered,
            o => return Err(format!("bad mode {o}")),
        };
        let shorts = match d.policy.shorts.as_str() {
            "block" => ShortsPolicy::Block,
            "approved_only" => ShortsPolicy::ApprovedOnly,
            "allow" => ShortsPolicy::AllowFiltered,
            o => return Err(format!("bad shorts {o}")),
        };
        let mut p = MediaPolicy::new(mode, shorts);
        p.approved_channels = d.policy.approved_channels;
        p.blocked_channels = d.policy.blocked_channels;
        p.approved_videos = d.policy.approved_videos;
        p.blocked_videos = d.policy.blocked_videos;
        p.blocked_channel_names = d.policy.blocked_channel_names.iter().map(|n| normalize_channel_name(n)).collect();
        d.policy.blocked_tags.iter().for_each(|t| p.block_tag(t));
        d.policy.soft_tags.iter().for_each(|t| p.soft_tag(t));
        if let Some(n) = d.policy.soft_min {
            p.soft_min = n;
        }
        d.policy.blocked_keywords.iter().for_each(|k| p.block_keyword(k));
        p.blocked_categories = d.policy.blocked_categories;
        let v = VideoInfo {
            title: d.video.title,
            tags: d.video.tags,
            category_id: d.video.category_id,
            id: d.video.id,
            channel_id: d.video.channel_id,
            is_short: d.video.is_short,
            channel_title: d.video.channel_title,
            verdict: verdict(&d.video.verdict)?,
        };
        Ok(match p.decide(&v) {
            Decision::Play => Out { decision: Some("play"), ..out() },
            Decision::AskParent(r) => Out { decision: Some("ask"), reason: Some(r.into()), ..out() },
            Decision::Block(r) => Out { decision: Some("block"), reason: Some(r.into()), ..out() },
        })
    })()
    .unwrap_or_else(|e| err(&e));
    serde_json::to_string(&r).unwrap()
}

pub fn parse_url_json(input: &str) -> String {
    #[derive(Deserialize)]
    struct In {
        url: String,
    }
    let r = match serde_json::from_str::<In>(input) {
        Err(e) => err(&e.to_string()),
        Ok(i) => match parse_youtube_url(&i.url) {
            None => err("invalid_url"),
            Some(v) => Out {
                id: Some(v.id),
                kind: Some(match v.kind {
                    LinkKind::Watch => "watch",
                    LinkKind::Shorts => "shorts",
                    LinkKind::Embed => "embed",
                    LinkKind::Live => "live",
                    LinkKind::ShortLink => "short_link",
                }),
                ..out()
            },
        },
    };
    serde_json::to_string(&r).unwrap()
}

pub fn normalize_name_json(input: &str) -> String {
    #[derive(Deserialize)]
    struct In {
        name: String,
    }
    let r = match serde_json::from_str::<In>(input) {
        Err(e) => err(&e.to_string()),
        Ok(i) => Out { normalized: Some(normalize_channel_name(&i.name)), ..out() },
    };
    serde_json::to_string(&r).unwrap()
}

static mut LAST_LEN: u32 = 0;

#[no_mangle]
pub extern "C" fn fs_alloc(len: u32) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len as usize);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `ptr`/`len` must come from `fs_alloc(len)` / `fs_call` and not be freed twice.
#[no_mangle]
pub unsafe extern "C" fn fs_free(ptr: *mut u8, len: u32) {
    drop(Vec::from_raw_parts(ptr, 0, len as usize));
}

#[no_mangle]
pub extern "C" fn fs_result_len() -> u32 {
    unsafe { LAST_LEN }
}

/// ops: 1 = parse_url, 2 = decide, 3 = normalize_channel_name.
/// # Safety
/// `ptr`/`len` must describe a valid buffer previously obtained from `fs_alloc`.
#[no_mangle]
pub unsafe extern "C" fn fs_call(op: u32, ptr: *const u8, len: u32) -> *mut u8 {
    let input = match std::str::from_utf8(std::slice::from_raw_parts(ptr, len as usize)) {
        Ok(s) => s,
        Err(_) => "",
    };
    let res = match op {
        1 => parse_url_json(input),
        2 => decide_json(input),
        3 => normalize_name_json(input),
        _ => r#"{"error":"bad_op"}"#.to_string(),
    };
    let mut b = res.into_bytes();
    b.shrink_to_fit();
    LAST_LEN = b.len() as u32;
    let p = b.as_mut_ptr();
    std::mem::forget(b);
    p
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn decide_roundtrip() {
        let j = r#"{"policy":{"mode":"allowlist","shorts":"block","blocked_channel_names":["SquareWheels TV"]},
            "video":{"id":"abc","channel_id":"UC1","channel_title":"Square wheels tv","verdict":"safe"}}"#;
        assert!(decide_json(j).contains(r#""decision":"block""#));
        let j2 = r#"{"policy":{"mode":"filtered","shorts":"allow"},"video":{"id":"abc","channel_id":"UC1","verdict":"safe"}}"#;
        assert_eq!(decide_json(j2), r#"{"decision":"play"}"#);
        assert!(decide_json("{").contains("error"));
    }
    #[test]
    fn similarity_roundtrip() {
        let j = r#"{"policy":{"mode":"filtered","shorts":"allow","blocked_tags":["Skibidi Toilet"],"soft_tags":["a","b"],"soft_min":2,"blocked_keywords":["momo"]},
            "video":{"id":"v","channel_id":"UC1","verdict":"safe","title":"Hra","tags":["skibidi TOILET"]}}"#;
        assert!(decide_json(j).contains("tag blocked by parent"));
        let k = j.replace(r#""tags":["skibidi TOILET"]"#, r#""tags":["A","b"]"#);
        assert!(decide_json(&k).contains("similar to videos blocked"));
        let m = j.replace(r#""title":"Hra""#, r#""title":"Výzva MOMO""#).replace("skibidi TOILET", "x");
        assert!(decide_json(&m).contains("keyword blocked"));
    }
    #[test]
    fn url() {
        assert!(parse_url_json(r#"{"url":"https://www.youtube.com/shorts/awhXv6yKBJQ"}"#).contains(r#""kind":"shorts""#));
        assert!(parse_url_json(r#"{"url":"https://evil.com"}"#).contains("invalid_url"));
    }
}
