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

/// Folds text for matching: lowercase, Czech/Slovak/common Latin diacritics removed, every run of
/// non-alphanumerics becomes one space. "Pohádka o Kuřátku!" -> "pohadka o kuratku".
pub fn fold_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut gap = true;
    for c in s.chars().flat_map(|c| c.to_lowercase()) {
        let f = match c {
            'á' | 'ä' | 'à' | 'â' => 'a',
            'č' | 'ç' => 'c',
            'ď' => 'd',
            'é' | 'ě' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ľ' | 'ĺ' => 'l',
            'ň' | 'ñ' => 'n',
            'ó' | 'ö' | 'ô' | 'ò' | 'õ' => 'o',
            'ř' | 'ŕ' => 'r',
            'š' | 'ś' => 's',
            'ť' => 't',
            'ú' | 'ů' | 'ü' | 'ù' | 'û' => 'u',
            'ý' | 'ÿ' => 'y',
            'ž' | 'ź' | 'ż' => 'z',
            c => c,
        };
        if f.is_alphanumeric() {
            out.push(f);
            gap = false;
        } else if !gap {
            out.push(' ');
            gap = true;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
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
    /// Metadata used only by the parent's "similar videos" rules. Empty/None when unknown.
    pub title: Option<String>,
    pub tags: Vec<String>,
    pub category_id: Option<String>,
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
    // --- "similar videos" rules (heuristic, from YouTube metadata; all stored folded, see `fold_text`) ---
    /// One matching tag blocks the video.
    pub blocked_tags: HashSet<String>,
    /// Tags taken automatically from a blocked video: the video is blocked when at least `soft_min` of its tags are here.
    pub soft_tags: HashSet<String>,
    /// 0 disables the soft rule.
    pub soft_min: usize,
    /// Whole words/phrases in the title.
    pub blocked_keywords: HashSet<String>,
    pub blocked_categories: HashSet<String>,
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
            blocked_tags: HashSet::new(),
            soft_tags: HashSet::new(),
            soft_min: 3,
            blocked_keywords: HashSet::new(),
            blocked_categories: HashSet::new(),
        }
    }

    pub fn block_tag(&mut self, t: &str) {
        let f = fold_text(t);
        if !f.is_empty() {
            self.blocked_tags.insert(f);
        }
    }
    pub fn soft_tag(&mut self, t: &str) {
        let f = fold_text(t);
        if !f.is_empty() {
            self.soft_tags.insert(f);
        }
    }
    pub fn block_keyword(&mut self, k: &str) {
        let f = fold_text(k);
        if !f.is_empty() {
            self.blocked_keywords.insert(f);
        }
    }
    /// True when any rule needs video metadata; callers that cannot supply it must not auto-play.
    pub fn has_similarity_rules(&self) -> bool {
        !self.blocked_tags.is_empty()
            || !self.blocked_keywords.is_empty()
            || !self.blocked_categories.is_empty()
            || (self.soft_min > 0 && !self.soft_tags.is_empty())
    }

    fn similar_block(&self, v: &VideoInfo) -> Option<&'static str> {
        if v.category_id.as_ref().is_some_and(|c| self.blocked_categories.contains(c)) {
            return Some("category blocked by parent");
        }
        let tags: HashSet<String> = v.tags.iter().map(|t| fold_text(t)).filter(|t| !t.is_empty()).collect();
        if tags.iter().any(|t| self.blocked_tags.contains(t)) {
            return Some("tag blocked by parent");
        }
        if let Some(title) = &v.title {
            let padded = format!(" {} ", fold_text(title));
            if self.blocked_keywords.iter().any(|k| padded.contains(&format!(" {k} "))) {
                return Some("keyword blocked by parent");
            }
        }
        if self.soft_min > 0 && tags.iter().filter(|t| self.soft_tags.contains(*t)).count() >= self.soft_min {
            return Some("similar to videos blocked by parent");
        }
        None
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
        // Parent's similarity rules beat channel approval, but not an explicit approval of this very video (above).
        if let Some(reason) = self.similar_block(v) {
            return Decision::Block(reason);
        }
        // No external classifier verdict: fall back to the built-in text screen (title + tags).
        let verdict = v.verdict.unwrap_or_else(|| auto_verdict(v));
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

/// Whole words (folded) that make a video explicit: blocked automatically.
const EXPLICIT: &[&str] = &["porno", "porn", "xxx", "18+", "nsfw", "erotika", "erotic", "hardcore porn", "nahe", "nude", "sexualni"];
/// Whole words that make a video questionable: never auto-played, the parent decides.
const QUESTIONABLE: &[&str] = &[
    "horror", "hruza", "creepy", "gore", "scary", "vrazda", "vrazdy", "murder", "zabit", "krev", "blood", "drogy", "drugs", "alkohol",
    "alcohol", "kasino", "casino", "sazky", "gambling", "zbran", "gun", "kill", "killing", "sebevrazda", "suicide", "torture", "muceni",
];

/// Cheap, transparent text screen used when no classifier verdict is supplied. It is a first filter only:
/// it can miss things (then the video is merely `Unknown`, which still needs approval) and it can flag
/// innocent titles (then the parent decides). It never marks anything `Safe`.
pub fn auto_verdict(v: &VideoInfo) -> ContentVerdict {
    let mut text = v.title.clone().unwrap_or_default();
    for t in &v.tags {
        text.push(' ');
        text.push_str(t);
    }
    let padded = format!(" {} ", fold_text(&text));
    let hit = |list: &[&str]| list.iter().any(|w| padded.contains(&format!(" {w} ")));
    if hit(EXPLICIT) {
        ContentVerdict::Inappropriate
    } else if hit(QUESTIONABLE) {
        ContentVerdict::Suspicious
    } else {
        ContentVerdict::Unknown
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ContentVerdict::*;

    #[test]
    fn auto_verdict_screens_titles_and_tags() {
        let mk = |t: &str, tags: &[&str]| VideoInfo { id: "x".into(), channel_id: "c".into(), channel_title: None, is_short: false, verdict: None, title: Some(t.into()), tags: tags.iter().map(|s| s.to_string()).collect(), category_id: None };
        assert_eq!(auto_verdict(&mk("Pohádka o kuřátku", &["pohádka"])), Unknown);
        assert_eq!(auto_verdict(&mk("Scary HORROR hra!", &[])), Suspicious);
        assert_eq!(auto_verdict(&mk("Hra", &["XXX"])), Inappropriate);
        assert_eq!(auto_verdict(&mk("Pornografie? ne, grafika", &[])), Unknown); // whole words only
        let mut p = MediaPolicy::new(Mode::Filtered, ShortsPolicy::AllowFiltered);
        p.approved_channels.insert("c".into(), false);
        assert_eq!(p.decide(&mk("Horror pohádka", &[])), Decision::AskParent("suspicious"));
        assert_eq!(p.decide(&mk("xxx", &[])), Decision::Block("classified inappropriate"));
    }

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
        VideoInfo { id: id.into(), channel_id: ch.into(), is_short: short, channel_title: None, verdict: v, title: None, tags: vec![], category_id: None }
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
    fn folding() {
        assert_eq!(fold_text("Pohádka o Kuřátku!"), "pohadka o kuratku");
        assert_eq!(fold_text("  ŽLUŤOUČKÝ   kůň,  "), "zlutoucky kun");
        assert_eq!(fold_text("Minecraft: 100% fun"), "minecraft 100 fun");
        assert_eq!(fold_text("!!!"), "");
    }

    fn rich(id: &str, ch: &str, title: &str, tags: &[&str], cat: &str) -> VideoInfo {
        VideoInfo { title: Some(title.into()), tags: tags.iter().map(|t| t.to_string()).collect(), category_id: Some(cat.into()), ..vid(id, ch, false, Some(Safe)) }
    }

    #[test]
    fn similar_by_tag_keyword_category_and_soft() {
        let mut p = MediaPolicy::new(Mode::Filtered, ShortsPolicy::AllowFiltered);
        p.approved_channels.insert("ok".into(), false);
        assert_eq!(p.decide(&rich("1", "ok", "Hra", &["skibidi"], "20")), Decision::Play, "no rules -> unchanged");
        p.block_tag("Skibidi Toilet");
        p.block_keyword("Momo");
        p.blocked_categories.insert("99".into());
        // tag (folded, case/diacritics-insensitive), even on an APPROVED channel
        assert!(matches!(p.decide(&rich("2", "ok", "x", &["SKIBIDI toilet", "fun"], "1")), Decision::Block("tag blocked by parent")));
        // keyword = whole word in the title, not a substring
        assert!(matches!(p.decide(&rich("3", "ok", "Strašné MOMO výzva", &[], "1")), Decision::Block("keyword blocked by parent")));
        assert_eq!(p.decide(&rich("4", "ok", "Momoko cooking", &[], "1")), Decision::Play);
        assert!(matches!(p.decide(&rich("5", "ok", "x", &[], "99")), Decision::Block("category blocked by parent")));
        // explicit approval of this exact video wins over similarity (parent knows best)
        p.approved_videos.insert("2".into());
        assert_eq!(p.decide(&rich("2", "ok", "x", &["skibidi toilet"], "1")), Decision::Play);
        // soft tags: needs soft_min matches
        for t in ["a1", "b2", "c3", "d4"] { p.soft_tag(t); }
        assert_eq!(p.decide(&rich("6", "ok", "x", &["a1", "b2", "zz"], "1")), Decision::Play);
        assert!(matches!(p.decide(&rich("7", "ok", "x", &["a1", "B2", "c3"], "1")), Decision::Block("similar to videos blocked by parent")));
        p.soft_min = 0; // disabled
        assert_eq!(p.decide(&rich("8", "ok", "x", &["a1", "b2", "c3", "d4"], "1")), Decision::Play);
        // duplicate tags on the video count once
        p.soft_min = 3;
        assert_eq!(p.decide(&rich("9", "ok", "x", &["a1", "a1", "A1"], "1")), Decision::Play);
    }

    #[test]
    fn similarity_rules_flag_and_missing_metadata_is_not_a_block() {
        let mut p = MediaPolicy::new(Mode::Filtered, ShortsPolicy::AllowFiltered);
        assert!(!p.has_similarity_rules());
        p.block_keyword("x y");
        assert!(p.has_similarity_rules());
        // without metadata the core cannot know: it does NOT guess (callers decide, see Hub)
        assert_eq!(p.decide(&vid("1", "c", false, Some(Safe))), Decision::Play);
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
