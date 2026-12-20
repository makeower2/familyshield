//! DNS decision engine. Precedence (most specific entry wins between custom allow/block;
//! equal specificity => allow):
//!   custom allow/block  >  strict allowlist-only mode  >  list exceptions  >  blocklists
use crate::domain::normalize;
use crate::matcher::DomainSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reason {
    CustomAllow(String),
    CustomBlock(String),
    StrictNotAllowed,
    Blocklist { category: String, list: String, entry: String },
    InvalidName,
    Default,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Allow(Reason),
    Block(Reason),
}

impl Verdict {
    pub fn is_block(&self) -> bool {
        matches!(self, Verdict::Block(_))
    }
}

struct List {
    name: String,
    category: String,
    enabled: bool,
    set: DomainSet,
}

#[derive(Default)]
pub struct EngineBuilder {
    allow: Vec<String>,
    block: Vec<String>,
    exceptions: Vec<String>,
    lists: Vec<List>,
    strict: bool,
}

impl EngineBuilder {
    pub fn allow<I: IntoIterator<Item = S>, S: AsRef<str>>(mut self, d: I) -> Self {
        self.allow.extend(d.into_iter().map(|s| s.as_ref().to_string()));
        self
    }
    pub fn block<I: IntoIterator<Item = S>, S: AsRef<str>>(mut self, d: I) -> Self {
        self.block.extend(d.into_iter().map(|s| s.as_ref().to_string()));
        self
    }
    pub fn list_exceptions<I: IntoIterator<Item = S>, S: AsRef<str>>(mut self, d: I) -> Self {
        self.exceptions.extend(d.into_iter().map(|s| s.as_ref().to_string()));
        self
    }
    pub fn blocklist<I: IntoIterator<Item = S>, S: AsRef<str>>(mut self, name: &str, category: &str, d: I) -> Self {
        let (set, _) = DomainSet::build(d);
        self.lists.push(List { name: name.into(), category: category.into(), enabled: true, set });
        self
    }
    pub fn strict(mut self, on: bool) -> Self {
        self.strict = on;
        self
    }
    pub fn build(self) -> Engine {
        Engine {
            allow: DomainSet::build(&self.allow).0,
            block: DomainSet::build(&self.block).0,
            exceptions: DomainSet::build(&self.exceptions).0,
            lists: self.lists,
            strict: self.strict,
        }
    }
}

pub struct Engine {
    allow: DomainSet,
    block: DomainSet,
    exceptions: DomainSet,
    lists: Vec<List>,
    strict: bool,
}

impl Engine {
    pub fn builder() -> EngineBuilder {
        EngineBuilder::default()
    }

    pub fn set_category_enabled(&mut self, category: &str, enabled: bool) {
        for l in self.lists.iter_mut().filter(|l| l.category == category) {
            l.enabled = enabled;
        }
    }

    pub fn decide(&self, qname: &str) -> Verdict {
        let Some(name) = normalize(qname) else {
            return Verdict::Block(Reason::InvalidName);
        };
        let a = self.allow.matches(&name);
        let b = self.block.matches(&name);
        match (a, b) {
            (Some(a), Some(b)) if b.len() > a.len() => return Verdict::Block(Reason::CustomBlock(b.into())),
            (Some(a), _) => return Verdict::Allow(Reason::CustomAllow(a.into())),
            (None, Some(b)) => return Verdict::Block(Reason::CustomBlock(b.into())),
            (None, None) => {}
        }
        if self.strict {
            return Verdict::Block(Reason::StrictNotAllowed);
        }
        if self.exceptions.matches(&name).is_some() {
            return Verdict::Allow(Reason::Default);
        }
        for l in self.lists.iter().filter(|l| l.enabled) {
            if let Some(e) = l.set.matches(&name) {
                return Verdict::Block(Reason::Blocklist {
                    category: l.category.clone(),
                    list: l.name.clone(),
                    entry: e.into(),
                });
            }
        }
        Verdict::Allow(Reason::Default)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn eng() -> Engine {
        Engine::builder()
            .blocklist("hagezi", "ads", ["ads.example.com", "tracker.net"])
            .blocklist("adult", "adult", ["bad.example"])
            .allow(["tracker.net", "school.example"])
            .block(["games.school.example", "evil.org"])
            .list_exceptions(["ok.ads.example.com"])
            .build()
    }
    #[test]
    fn blocklist_and_exception() {
        let e = eng();
        assert!(matches!(e.decide("x.ads.example.com"), Verdict::Block(Reason::Blocklist { .. })));
        assert_eq!(e.decide("ok.ads.example.com"), Verdict::Allow(Reason::Default));
        assert_eq!(e.decide("example.com"), Verdict::Allow(Reason::Default));
    }
    #[test]
    fn custom_allow_beats_list_and_specific_block_beats_allow() {
        let e = eng();
        assert_eq!(e.decide("tracker.net"), Verdict::Allow(Reason::CustomAllow("tracker.net".into())));
        assert!(!e.decide("www.school.example").is_block());
        assert_eq!(e.decide("a.games.school.example"), Verdict::Block(Reason::CustomBlock("games.school.example".into())));
    }
    #[test]
    fn categories_toggle() {
        let mut e = eng();
        assert!(e.decide("bad.example").is_block());
        e.set_category_enabled("adult", false);
        assert!(!e.decide("bad.example").is_block());
    }
    #[test]
    fn strict_mode_allowlist_only() {
        let e = Engine::builder().allow(["school.example"]).strict(true).build();
        assert!(!e.decide("a.school.example").is_block());
        assert_eq!(e.decide("random.com"), Verdict::Block(Reason::StrictNotAllowed));
    }
    #[test]
    fn invalid_names_blocked() {
        assert_eq!(eng().decide("a..b"), Verdict::Block(Reason::InvalidName));
    }
}
