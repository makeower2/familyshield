//! YouTube Data API v3 access from the Hub only (the API key never reaches devices).
//! Official API only. Results are cached by the caller for a few hours (API terms limit retention).
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Clone)]
pub struct YtCfg {
    pub key: Option<String>,
    pub base: String,
}

impl YtCfg {
    /// `FS_YOUTUBE_API_KEY`, optional `FS_YOUTUBE_BASE` (for tests / proxies).
    pub fn from_env() -> Self {
        YtCfg {
            key: std::env::var("FS_YOUTUBE_API_KEY").ok().filter(|k| !k.trim().is_empty()),
            base: std::env::var("FS_YOUTUBE_BASE").unwrap_or_else(|_| "https://www.googleapis.com/youtube/v3".into()),
        }
    }
}

pub fn iso_seconds(d: &str) -> Option<u64> {
    let rest = d.strip_prefix("PT")?;
    let (mut total, mut num) = (0u64, String::new());
    for c in rest.chars() {
        if c.is_ascii_digit() {
            num.push(c);
        } else {
            let n: u64 = num.parse().ok()?;
            num.clear();
            total += n * match c {
                'H' => 3600,
                'M' => 60,
                'S' => 1,
                _ => return None,
            };
        }
    }
    num.is_empty().then_some(total)
}

/// Normalised metadata. `is_short` is a heuristic: the API has no official flag.
pub fn normalize_item(it: &Value) -> Option<Value> {
    let id = it["id"].as_str()?;
    let sn = &it["snippet"];
    let secs = it["contentDetails"]["duration"].as_str().and_then(iso_seconds);
    let text = format!("{} {}", sn["title"].as_str().unwrap_or(""), sn["description"].as_str().unwrap_or("")).to_lowercase();
    let short = matches!(secs, Some(s) if s <= 60 || (s <= 180 && text.contains("#shorts")));
    Some(json!({
        "id": id,
        "title": sn["title"],
        "channel_id": sn["channelId"],
        "channel_title": sn["channelTitle"],
        "thumb": sn["thumbnails"]["medium"]["url"],
        "is_short": short,
        // used only by the parent's "similar videos" rules; capped to keep cache rows small
        "tags": it["snippet"]["tags"].as_array().map(|a| a.iter().filter_map(|t| t.as_str()).take(30).collect::<Vec<_>>()).unwrap_or_default(),
        "category_id": sn["categoryId"],
        "seconds": secs,
        // informational only; never evidence of safety
        "made_for_kids": it["status"]["madeForKids"].as_bool().unwrap_or(false),
    }))
}

fn get(cfg: &YtCfg, path: &str, params: &[(&str, &str)]) -> Result<Value, String> {
    let key = cfg.key.as_deref().ok_or("YouTube API key is not configured on the hub")?;
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(8)).build();
    let mut req = agent.get(&format!("{}/{}", cfg.base.trim_end_matches('/'), path)).query("key", key);
    for (k, v) in params {
        req = req.query(k, v);
    }
    // Error strings deliberately never include the request URL (it carries the key).
    match req.call() {
        Ok(r) => r.into_json::<Value>().map_err(|_| "upstream returned invalid JSON".to_string()),
        Err(ureq::Error::Status(code, _)) => Err(format!("upstream HTTP {code}")),
        Err(_) => Err("upstream unreachable".to_string()),
    }
}

/// Blocking. At most 50 ids per call.
pub fn fetch_videos(cfg: &YtCfg, ids: &[String]) -> Result<Vec<Value>, String> {
    let j = get(cfg, "videos", &[("part", "snippet,contentDetails,status"), ("id", &ids.join(","))])?;
    Ok(j["items"].as_array().map(|a| a.iter().filter_map(normalize_item).collect()).unwrap_or_default())
}

/// Blocking. Latest uploads (up to 24) of a channel.
pub fn fetch_uploads(cfg: &YtCfg, channel: &str) -> Result<Vec<String>, String> {
    let items = |pl: &str| get(cfg, "playlistItems", &[("part", "contentDetails"), ("playlistId", pl), ("maxResults", "24")]);
    // A channel's uploads playlist id is the channel id with the "UC" prefix replaced by "UU": one call instead of two.
    let derived = format!("UU{}", &channel[2..]);
    let j = match items(&derived) {
        Ok(j) => j,
        Err(_) => {
            let j = get(cfg, "channels", &[("part", "contentDetails"), ("id", channel)])?;
            let Some(pl) = j["items"][0]["contentDetails"]["relatedPlaylists"]["uploads"].as_str() else { return Ok(vec![]) };
            items(pl)?
        }
    };
    Ok(j["items"].as_array().map(|a| a.iter().filter_map(|i| i["contentDetails"]["videoId"].as_str().map(String::from)).collect()).unwrap_or_default())
}

/// Blocking. Up to 20 embeddable videos for a query, YouTube's strict safe-search on. Costs 100 quota units.
pub fn fetch_search(cfg: &YtCfg, q: &str) -> Result<Vec<String>, String> {
    let j = get(
        cfg,
        "search",
        &[("part", "id"), ("type", "video"), ("q", q), ("maxResults", "20"), ("safeSearch", "strict"), ("videoEmbeddable", "true"), ("regionCode", "CZ"), ("relevanceLanguage", "cs")],
    )?;
    Ok(j["items"].as_array().map(|a| a.iter().filter_map(|i| i["id"]["videoId"].as_str().map(String::from)).collect()).unwrap_or_default())
}

/// Blocking. Most popular videos in the Czech region (1 quota unit).
pub fn fetch_popular(cfg: &YtCfg) -> Result<Vec<String>, String> {
    let j = get(cfg, "videos", &[("part", "id"), ("chart", "mostPopular"), ("regionCode", "CZ"), ("maxResults", "30")])?;
    Ok(j["items"].as_array().map(|a| a.iter().filter_map(|i| i["id"].as_str().map(String::from)).collect()).unwrap_or_default())
}

/// Blocking. Channel title, thumbnail and description (1 quota unit).
pub fn fetch_channel(cfg: &YtCfg, id: &str) -> Result<Option<Value>, String> {
    let j = get(cfg, "channels", &[("part", "snippet"), ("id", id)])?;
    let Some(it) = j["items"].as_array().and_then(|a| a.first()) else { return Ok(None) };
    let sn = &it["snippet"];
    let desc: String = sn["description"].as_str().unwrap_or("").chars().take(300).collect();
    Ok(Some(json!({"id": id, "title": sn["title"], "thumb": sn["thumbnails"]["default"]["url"], "description": desc})))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn durations() {
        assert_eq!(iso_seconds("PT8M"), Some(480));
        assert_eq!(iso_seconds("PT1H2M3S"), Some(3723));
        assert_eq!(iso_seconds("PT30S"), Some(30));
        assert_eq!(iso_seconds("P1D"), None);
        assert_eq!(iso_seconds("PT5"), None);
    }
    #[test]
    fn short_heuristic() {
        let mk = |d: &str, t: &str| json!({"id":"x","snippet":{"title":t,"description":"","channelId":"UC","channelTitle":"c"},"contentDetails":{"duration":d},"status":{}});
        assert_eq!(normalize_item(&mk("PT45S", "a")).unwrap()["is_short"], true);
        assert_eq!(normalize_item(&mk("PT2M", "a #Shorts")).unwrap()["is_short"], true);
        assert_eq!(normalize_item(&mk("PT2M", "a")).unwrap()["is_short"], false);
        assert_eq!(normalize_item(&mk("PT8M", "a #shorts")).unwrap()["is_short"], false);
    }
}
