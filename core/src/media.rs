//! Media (YouTube) link parsing and per-profile playback policy.
//! No network access here: metadata/verdicts are supplied by the Hub.
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkKind {
    Watch,
    Shorts,
    Embed,
    Live,
    ShortLink,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoRef {
    pub id: String,
    pub kind: LinkKind,
}

fn valid_id(s: &str) -> bool {
    s.len() == 11 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then_some(v)
    })
}

/// Extracts the video ID from a YouTube URL. Playlist/mix/radio parameters are ignored on purpose
/// (they drive YouTube's own recommendations, which the player never follows).
pub fn parse_youtube_url(url: &str) -> Option<VideoRef> {
    let rest = url.trim().strip_prefix("https://").or_else(|| url.trim().strip_prefix("http://"))?;
    let rest = rest.split('#').next()?;
    let (host_path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (host, path) = host_path.split_once('/').unwrap_or((host_path, ""));
    let host = host.to_ascii_lowercase();
    let host = host.strip_prefix("www.").or_else(|| host.strip_prefix("m.")).or_else(|| host.strip_prefix("music.")).unwrap_or(&host).to_string();
    let seg: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let mk = |id: &str, kind| valid_id(id).then(|| VideoRef { id: id.to_string(), kind });
    match host.as_str() {
        "youtu.be" => mk(seg.first()?, LinkKind::ShortLink),
        "youtube.com" | "youtube-nocookie.com" => match seg.as_slice() {
            ["watch"] => mk(query_param(query, "v")?, LinkKind::Watch),
            ["shorts", id] => mk(id, LinkKind::Shorts),
            ["embed", id] => mk(id, LinkKind::Embed),
            ["live", id] => mk(id, LinkKind::Live),
            _ => None,
        },
        _ => None,
    }
}

/// Lowercase alphanumerics only, so "Chris Kids  Show" == "chriskidsshow".
pub fn normalize_channel_name(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ContentVerdict {
    Safe,
    Unknown,
    Suspicious,
    Inappropriate,
    HighRisk,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortsPolicy {
    Block,
    /// Only Shorts of channels approved with `shorts: true`.
    ApprovedOnly,
    /// Shorts are treated like other videos (verdict gate still applies).
    AllowFiltered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Only approved channels/videos play; everything else asks the parent.
    AllowlistOnly,
    /// Verdict gate decides: Safe plays, Unknown/Suspicious asks, Inappropriate/HighRisk blocked.
    Filtered,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Play,
    AskParent(&'static str),
    Block(&'static str),
}

/// Deliberately has NO `made_for_kids` field: the uploader-set kids label is not evidence of safety
/// (see docs, Dodatek C). Only the verdict and parent-managed lists may influence playback.
#[derive(Debug, Clone)]
pub struct VideoInfo {
    pub id: String,
    pub channel_id: String,
    pub is_short: bool,
    pub channel_title: Option<String>,
    /// `None` = not classified yet.
    pub verdict: Option<ContentVerdict>,
}

#[derive(Debug, Clone)]
pub struct MediaPolicy {
    pub mode: Mode,
    pub shorts: ShortsPolicy,
    /// channel id -> may its Shorts play?
    pub approved_channels: HashMap<String, bool>,
    pub blocked_channels: HashSet<String>,
    pub approved_videos: HashSet<String>,
    pub blocked_videos: HashSet<String>,
    /// Normalised channel titles (see `normalize_channel_name`). Weak fallback until the channel ID is resolved.
    pub blocked_channel_names: HashSet<String>,
}

impl MediaPolicy {
    pub fn new(mode: Mode, shorts: ShortsPolicy) -> Self {
        Self {
            mode,
            shorts,
            approved_channels: HashMap::new(),
            blocked_channels: HashSet::new(),
            approved_videos: HashSet::new(),
            blocked_videos: HashSet::new(),
            blocked_channel_names: HashSet::new(),
        }
    }

    pub fn decide(&self, v: &VideoInfo) -> Decision {
        if self.blocked_videos.contains(&v.id) {
            return Decision::Block("video blocked by parent");
        }
        if self.blocked_channels.contains(&v.channel_id) {
            return Decision::Block("channel blocked by parent");
        }
        if let Some(title) = &v.channel_title {
            if self.blocked_channel_names.contains(&normalize_channel_name(title))
                && !self.approved_channels.contains_key(&v.channel_id)
            {
                return Decision::Block("channel name on parent's block list");
            }
        }
        if self.approved_videos.contains(&v.id) {
            return Decision::Play; // explicit parent approval overrides classification
        }
        let verdict = v.verdict.unwrap_or(ContentVerdict::Unknown);
        if verdict >= ContentVerdict::Inappropriate {
            return Decision::Block("classified inappropriate");
        }
        if v.is_short {
            match self.shorts {
                ShortsPolicy::Block => return Decision::Block("shorts disabled"),
                ShortsPolicy::ApprovedOnly => {
                    if self.approved_channels.get(&v.channel_id) != Some(&true) {
                        return Decision::Block("shorts only from channels approved for shorts");
                    }
                }
                ShortsPolicy::AllowFiltered => {}
            }
        }
        let channel_ok = self.approved_channels.contains_key(&v.channel_id);
        match self.mode {
            Mode::AllowlistOnly => {
                if !channel_ok {
                    return Decision::AskParent("channel not approved");
                }
                if verdict == ContentVerdict::Suspicious {
                    return Decision::AskParent("suspicious video from approved channel");
                }
                Decision::Play
            }
            Mode::Filtered => match verdict {
                ContentVerdict::Safe => Decision::Play,
                ContentVerdict::Unknown if channel_ok => Decision::Play,
                ContentVerdict::Unknown => Decision::AskParent("not classified"),
                _ => Decision::AskParent("suspicious"),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ContentVerdict::*;

    #[test]
    fn parses_urls_including_owner_seeds() {
        let cases = [
            ("https://www.youtube.com/watch?v=ybLEIWIoNn0", "ybLEIWIoNn0", LinkKind::Watch),
            ("https://www.youtube.com/watch?v=68pnAMQSj4Y&list=RD68pnAMQSj4Y&start_radio=1", "68pnAMQSj4Y", LinkKind::Watch),
            ("https://www.youtube.com/watch?v=Sad3bNF237k", "Sad3bNF237k", LinkKind::Watch),
            ("https://www.youtube.com/shorts/awhXv6yKBJQ", "awhXv6yKBJQ", LinkKind::Shorts),
            ("https://youtu.be/Sad3bNF237k?t=10", "Sad3bNF237k", LinkKind::ShortLink),
            ("https://m.youtube.com/watch?feature=share&v=Sad3bNF237k", "Sad3bNF237k", LinkKind::Watch),
            ("https://www.youtube-nocookie.com/embed/Sad3bNF237k", "Sad3bNF237k", LinkKind::Embed),
        ];
        for (u, id, k) in cases {
            assert_eq!(parse_youtube_url(u), Some(VideoRef { id: id.into(), kind: k }), "{u}");
        }
    }
    #[test]
    fn rejects_non_youtube_or_malformed() {
        for u in ["https://evil.com/watch?v=Sad3bNF237k", "https://www.youtube.com/watch?v=short", "https://youtube.com/", "ftp://youtu.be/Sad3bNF237k", "https://notyoutube.com/shorts/awhXv6yKBJQ", "garbage"] {
            assert_eq!(parse_youtube_url(u), None, "{u}");
        }
    }

    fn vid(id: &str, ch: &str, short: bool, v: Option<ContentVerdict>) -> VideoInfo {
        VideoInfo { id: id.into(), channel_id: ch.into(), is_short: short, channel_title: None, verdict: v }
    }

    #[test]
    fn blocked_beats_everything() {
        let mut p = MediaPolicy::new(Mode::Filtered, ShortsPolicy::AllowFiltered);
        p.approved_videos.insert("a".into());
        p.blocked_videos.insert("a".into());
        assert!(matches!(p.decide(&vid("a", "c", false, Some(Safe))), Decision::Block(_)));
        p.blocked_channels.insert("c2".into());
        assert!(matches!(p.decide(&vid("b", "c2", false, Some(Safe))), Decision::Block(_)));
    }
    #[test]
    fn allowlist_mode() {
        let mut p = MediaPolicy::new(Mode::AllowlistOnly, ShortsPolicy::Block);
        p.approved_channels.insert("good".into(), false);
        assert_eq!(p.decide(&vid("1", "good", false, None)), Decision::Play);
        assert!(matches!(p.decide(&vid("2", "other", false, Some(Safe))), Decision::AskParent(_)));
        assert!(matches!(p.decide(&vid("3", "good", true, None)), Decision::Block(_))); // shorts disabled
        assert!(matches!(p.decide(&vid("4", "good", false, Some(HighRisk))), Decision::Block(_)));
        assert!(matches!(p.decide(&vid("5", "good", false, Some(Suspicious))), Decision::AskParent(_)));
    }
    #[test]
    fn shorts_approved_only() {
        let mut p = MediaPolicy::new(Mode::AllowlistOnly, ShortsPolicy::ApprovedOnly);
        p.approved_channels.insert("a".into(), true);
        p.approved_channels.insert("b".into(), false);
        assert_eq!(p.decide(&vid("1", "a", true, None)), Decision::Play);
        assert!(matches!(p.decide(&vid("2", "b", true, None)), Decision::Block(_)));
        assert_eq!(p.decide(&vid("3", "b", false, None)), Decision::Play);
    }
    #[test]
    fn explicit_video_approval_overrides_shorts_and_verdict_but_not_block() {
        let mut p = MediaPolicy::new(Mode::AllowlistOnly, ShortsPolicy::Block);
        p.approved_videos.insert("x".into());
        assert_eq!(p.decide(&vid("x", "c", true, Some(Suspicious))), Decision::Play);
    }
    #[test]
    fn filtered_mode_unknown_asks() {
        let p = MediaPolicy::new(Mode::Filtered, ShortsPolicy::AllowFiltered);
        assert_eq!(p.decide(&vid("1", "c", false, Some(Safe))), Decision::Play);
        assert!(matches!(p.decide(&vid("2", "c", false, None)), Decision::AskParent(_)));
        assert!(matches!(p.decide(&vid("3", "c", false, Some(Inappropriate))), Decision::Block(_)));
    }

    #[test]
    fn channel_name_block_list() {
        let mut p = MediaPolicy::new(Mode::Filtered, ShortsPolicy::AllowFiltered);
        for n in ["vanimani", "mobyrhimes", "chris Kids Show", "SquareWheels TV"] {
            p.blocked_channel_names.insert(normalize_channel_name(n));
        }
        let mut v = vid("1", "UCx", false, Some(Safe));
        v.channel_title = Some("Chris  KIDS show".into());
        assert!(matches!(p.decide(&v), Decision::Block(_)));
        v.channel_title = Some("Square Wheels TV".into());
        assert!(matches!(p.decide(&v), Decision::Block(_)));
        v.channel_title = Some("Krteček".into());
        assert_eq!(p.decide(&v), Decision::Play);
        // A channel the parent explicitly approved by ID is never blocked by name alone.
        v.channel_title = Some("vanimani".into());
        p.approved_channels.insert("UCx".into(), false);
        assert_eq!(p.decide(&v), Decision::Play);
    }
}
