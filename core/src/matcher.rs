//! Compact domain set: sorted blob of NUL-terminated names, binary searched.
//! Suffix semantics: adding `example.com` matches `example.com` and `*.example.com`.
use crate::domain::{normalize, suffixes};

#[derive(Default, Clone)]
pub struct DomainSet {
    blob: Vec<u8>,
    offsets: Vec<u32>,
}

impl DomainSet {
    /// Builds a set; invalid names are skipped. Returns (set, skipped).
    pub fn build<I, S>(names: I) -> (Self, usize)
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut skipped = 0;
        let mut v: Vec<String> = Vec::new();
        for n in names {
            match normalize(n.as_ref()) {
                Some(d) => v.push(d),
                None => skipped += 1,
            }
        }
        v.sort_unstable();
        v.dedup();
        // Drop entries already covered by a parent entry (keeps the set small).
        let mut kept: Vec<String> = Vec::with_capacity(v.len());
        let tmp_set = Self::from_sorted(&v);
        for d in v.iter() {
            let covered = suffixes(d).skip(1).any(|s| tmp_set.contains_exact(s));
            if !covered {
                kept.push(d.clone());
            }
        }
        (Self::from_sorted(&kept), skipped)
    }

    fn from_sorted(v: &[String]) -> Self {
        let mut blob = Vec::with_capacity(v.iter().map(|s| s.len() + 1).sum());
        let mut offsets = Vec::with_capacity(v.len());
        for s in v {
            offsets.push(blob.len() as u32);
            blob.extend_from_slice(s.as_bytes());
            blob.push(0);
        }
        Self { blob, offsets }
    }

    fn get(&self, i: usize) -> &[u8] {
        let start = self.offsets[i] as usize;
        let end = self.blob[start..].iter().position(|&b| b == 0).map_or(self.blob.len(), |p| start + p);
        &self.blob[start..end]
    }

    fn contains_exact(&self, name: &str) -> bool {
        let (mut lo, mut hi) = (0usize, self.offsets.len());
        while lo < hi {
            let mid = (lo + hi) / 2;
            match self.get(mid).cmp(name.as_bytes()) {
                std::cmp::Ordering::Equal => return true,
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
            }
        }
        false
    }

    /// `name` must already be normalised. Returns the matching entry (suffix) if any.
    pub fn matches<'a>(&self, name: &'a str) -> Option<&'a str> {
        suffixes(name).find(|s| self.contains_exact(s))
    }

    pub fn len(&self) -> usize {
        self.offsets.len()
    }
    pub fn is_empty(&self) -> bool {
        self.offsets.is_empty()
    }
    pub fn mem_bytes(&self) -> usize {
        self.blob.len() + self.offsets.len() * 4
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn suffix_match() {
        let (s, skipped) = DomainSet::build(["Ads.Example.com", "tracker.net", "bad name", "doubleclick.net"]);
        assert_eq!(skipped, 1);
        assert_eq!(s.matches("ads.example.com"), Some("ads.example.com"));
        assert_eq!(s.matches("x.y.ads.example.com"), Some("ads.example.com"));
        assert_eq!(s.matches("example.com"), None);
        assert_eq!(s.matches("notads.example.com"), None);
        assert_eq!(s.matches("xtracker.net"), None);
        assert_eq!(s.matches("a.tracker.net"), Some("tracker.net"));
    }
    #[test]
    fn dedups_children() {
        let (s, _) = DomainSet::build(["a.example.com", "example.com", "b.example.com"]);
        assert_eq!(s.len(), 1);
    }
    #[test]
    fn large_set_is_compact_and_correct() {
        let names: Vec<String> = (0..200_000).map(|i| format!("host{i}.ads{}.example.org", i % 977)).collect();
        let (s, _) = DomainSet::build(&names);
        assert!(s.matches("host123.ads123.example.org").is_some());
        assert!(s.matches("host123.ads999.example.org").is_none());
        // Roughly <= 60 bytes per entry including offset.
        assert!(s.mem_bytes() / s.len() < 60, "{}", s.mem_bytes() / s.len());
    }
}
