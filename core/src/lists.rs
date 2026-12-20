//! Parsers for public blocklist formats. Only domain-level rules are extracted;
//! everything else (URL paths, cosmetic filters, regex) is counted as skipped.
use crate::domain::normalize;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Parsed {
    pub block: Vec<String>,
    pub allow: Vec<String>, // exceptions (@@||domain^)
    pub skipped: usize,
}

pub fn parse(text: &str) -> Parsed {
    let mut p = Parsed::default();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with('!') || line.starts_with('[') {
            continue;
        }
        let line = line.split(" #").next().unwrap().trim();
        // hosts format: "0.0.0.0 domain" / "127.0.0.1 domain"
        let mut it = line.split_whitespace();
        if let (Some(a), Some(b), None) = (it.next(), it.next(), it.next()) {
            if a == "0.0.0.0" || a == "127.0.0.1" || a == "::" || a == "::1" {
                match normalize(b) {
                    Some(d) if d != "localhost" && d != "local" => p.block.push(d),
                    _ => p.skipped += 1,
                }
                continue;
            }
        }
        // AdBlock style: ||domain^   or   @@||domain^
        let (is_allow, body) = match line.strip_prefix("@@") {
            Some(r) => (true, r),
            None => (false, line),
        };
        if let Some(rest) = body.strip_prefix("||") {
            if let Some(dom) = rest.strip_suffix('^') {
                if let Some(d) = normalize(dom) {
                    if is_allow { p.allow.push(d) } else { p.block.push(d) }
                    continue;
                }
            }
            p.skipped += 1;
            continue;
        }
        // plain domain per line
        if line.split_whitespace().count() == 1 {
            if let Some(d) = normalize(line) {
                if d.contains('.') {
                    p.block.push(d);
                    continue;
                }
            }
        }
        p.skipped += 1;
    }
    p
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_formats() {
        let t = "# c\n! c\n[Adblock Plus]\n0.0.0.0 ads.example.com\n127.0.0.1 localhost\n||tracker.net^\n@@||ok.tracker.net^\n||x.com^$third-party\n##.banner\nplain.example.org\n";
        let p = parse(t);
        assert_eq!(p.block, ["ads.example.com", "tracker.net", "plain.example.org"]);
        assert_eq!(p.allow, ["ok.tracker.net"]);
        assert_eq!(p.skipped, 2); // localhost, $third-party rule (cosmetic "##" lines are ignored like comments)
    }
}
