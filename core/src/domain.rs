//! Normalisation and validation of DNS names (ASCII / punycode form only).

/// Returns the normalised name (lowercase, no trailing dot) or `None` if invalid.
pub fn normalize(name: &str) -> Option<String> {
    let n = name.trim().trim_end_matches('.').to_ascii_lowercase();
    if n.is_empty() || n.len() > 253 {
        return None;
    }
    for label in n.split('.') {
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        let b = label.as_bytes();
        if b[0] == b'-' || b[b.len() - 1] == b'-' {
            return None;
        }
        // '_' is allowed in practice (e.g. _dmarc); non-ASCII must arrive as punycode.
        if !b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-' || *c == b'_') {
            return None;
        }
    }
    Some(n)
}

/// Yields `a.b.c`, `b.c`, `c` for `a.b.c` (the name itself first).
pub fn suffixes(name: &str) -> impl Iterator<Item = &str> {
    let mut rest = Some(name);
    std::iter::from_fn(move || {
        let cur = rest?;
        rest = cur.find('.').map(|i| &cur[i + 1..]);
        Some(cur)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalizes() {
        assert_eq!(normalize("Ads.Example.COM.").as_deref(), Some("ads.example.com"));
        assert_eq!(normalize("xn--e1afmkfd.xn--p1ai").as_deref(), Some("xn--e1afmkfd.xn--p1ai"));
    }
    #[test]
    fn rejects_invalid() {
        for bad in ["", ".", "a..b", "-a.com", "a-.com", "příklad.cz", "a b.com", &"a".repeat(64)] {
            assert!(normalize(bad).is_none(), "{bad}");
        }
        assert!(normalize(&format!("{}.com", "a.".repeat(130))).is_none());
    }
    #[test]
    fn suffix_walk() {
        assert_eq!(suffixes("a.b.c").collect::<Vec<_>>(), ["a.b.c", "b.c", "c"]);
    }
}
