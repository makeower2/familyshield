//! Minimal, allocation-light DNS query parser and blocked-response builder.
//! Hardened: bounds-checked, rejects compression in questions, never panics on input.
use crate::domain::normalize;

pub const TYPE_A: u16 = 1;
pub const TYPE_AAAA: u16 = 28;

#[derive(Debug, PartialEq, Eq)]
pub enum DnsError {
    Truncated,
    NotAQuery,
    Unsupported,
    BadName,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Query {
    pub id: u16,
    pub rd: bool,
    pub qname: String,
    pub qtype: u16,
    pub qclass: u16,
    /// Offset just past the question section.
    pub question_end: usize,
}

pub fn parse_query(p: &[u8]) -> Result<Query, DnsError> {
    if p.len() < 12 {
        return Err(DnsError::Truncated);
    }
    let id = u16::from_be_bytes([p[0], p[1]]);
    let flags = u16::from_be_bytes([p[2], p[3]]);
    if flags & 0x8000 != 0 {
        return Err(DnsError::NotAQuery);
    }
    if (flags >> 11) & 0xF != 0 {
        return Err(DnsError::Unsupported); // only standard queries
    }
    if u16::from_be_bytes([p[4], p[5]]) != 1 {
        return Err(DnsError::Unsupported);
    }
    let mut i = 12;
    let mut name = String::new();
    loop {
        let len = *p.get(i).ok_or(DnsError::Truncated)? as usize;
        i += 1;
        if len == 0 {
            break;
        }
        if len & 0xC0 != 0 {
            return Err(DnsError::BadName); // compression / extended labels not valid in queries
        }
        let label = p.get(i..i + len).ok_or(DnsError::Truncated)?;
        i += len;
        if !name.is_empty() {
            name.push('.');
        }
        name.push_str(std::str::from_utf8(label).map_err(|_| DnsError::BadName)?);
        if name.len() > 253 {
            return Err(DnsError::BadName);
        }
    }
    let tail = p.get(i..i + 4).ok_or(DnsError::Truncated)?;
    let qname = normalize(&name).ok_or(DnsError::BadName)?;
    Ok(Query {
        id,
        rd: flags & 0x0100 != 0,
        qname,
        qtype: u16::from_be_bytes([tail[0], tail[1]]),
        qclass: u16::from_be_bytes([tail[2], tail[3]]),
        question_end: i + 4,
    })
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BlockMode {
    /// A/AAAA answered with 0.0.0.0 / ::, other types NODATA.
    Sinkhole,
    /// RCODE 3 for everything.
    Nxdomain,
}

/// Builds a response for a previously parsed `packet`. Additional records (EDNS) are dropped.
pub fn blocked_response(packet: &[u8], q: &Query, mode: BlockMode) -> Vec<u8> {
    let mut r = Vec::with_capacity(q.question_end + 16);
    r.extend_from_slice(&q.id.to_be_bytes());
    let mut flags: u16 = 0x8000 | 0x0080; // QR, RA
    if q.rd {
        flags |= 0x0100;
    }
    let sink = mode == BlockMode::Sinkhole && (q.qtype == TYPE_A || q.qtype == TYPE_AAAA);
    if mode == BlockMode::Nxdomain {
        flags |= 3;
    }
    r.extend_from_slice(&flags.to_be_bytes());
    r.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT
    r.extend_from_slice(&(sink as u16).to_be_bytes()); // ANCOUNT
    r.extend_from_slice(&[0, 0, 0, 0]); // NSCOUNT, ARCOUNT
    r.extend_from_slice(&packet[12..q.question_end]);
    if sink {
        r.extend_from_slice(&[0xC0, 0x0C]); // pointer to qname
        r.extend_from_slice(&q.qtype.to_be_bytes());
        r.extend_from_slice(&1u16.to_be_bytes());
        r.extend_from_slice(&60u32.to_be_bytes());
        let rdlen: u16 = if q.qtype == TYPE_A { 4 } else { 16 };
        r.extend_from_slice(&rdlen.to_be_bytes());
        r.extend(std::iter::repeat_n(0u8, rdlen as usize));
    }
    r
}

#[cfg(test)]
pub(crate) fn build_query(id: u16, name: &str, qtype: u16) -> Vec<u8> {
    let mut p = vec![(id >> 8) as u8, id as u8, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
    for l in name.split('.') {
        p.push(l.len() as u8);
        p.extend_from_slice(l.as_bytes());
    }
    p.push(0);
    p.extend_from_slice(&qtype.to_be_bytes());
    p.extend_from_slice(&1u16.to_be_bytes());
    p
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_and_blocks() {
        let pkt = build_query(0xBEEF, "Ads.Example.com", TYPE_A);
        let q = parse_query(&pkt).unwrap();
        assert_eq!((q.id, q.qname.as_str(), q.qtype, q.rd), (0xBEEF, "ads.example.com", TYPE_A, true));
        let r = blocked_response(&pkt, &q, BlockMode::Sinkhole);
        assert_eq!(&r[0..2], &[0xBE, 0xEF]);
        assert_eq!(r[2] & 0x80, 0x80); // QR
        assert_eq!(&r[6..8], &[0, 1]); // ANCOUNT 1
        assert_eq!(&r[r.len() - 4..], &[0, 0, 0, 0]); // 0.0.0.0
        // Response must itself be well-formed for a parser that ignores the QR check.
        assert_eq!(r.len(), q.question_end + 2 + 2 + 2 + 4 + 2 + 4);
    }
    #[test]
    fn aaaa_and_other_types() {
        let pkt = build_query(1, "x.com", TYPE_AAAA);
        let q = parse_query(&pkt).unwrap();
        assert_eq!(blocked_response(&pkt, &q, BlockMode::Sinkhole).len(), q.question_end + 12 + 16);
        let pkt = build_query(1, "x.com", 65); // HTTPS
        let q = parse_query(&pkt).unwrap();
        let r = blocked_response(&pkt, &q, BlockMode::Sinkhole);
        assert_eq!(&r[6..8], &[0, 0]);
        assert_eq!(r[3] & 0xF, 0);
    }
    #[test]
    fn nxdomain_mode() {
        let pkt = build_query(1, "x.com", TYPE_A);
        let q = parse_query(&pkt).unwrap();
        let r = blocked_response(&pkt, &q, BlockMode::Nxdomain);
        assert_eq!(r[3] & 0xF, 3);
        assert_eq!(&r[6..8], &[0, 0]);
    }
    #[test]
    fn rejects_bad_input() {
        assert_eq!(parse_query(&[0; 5]), Err(DnsError::Truncated));
        let mut p = build_query(1, "a.com", 1);
        p[2] |= 0x80;
        assert_eq!(parse_query(&p), Err(DnsError::NotAQuery));
        let mut p = build_query(1, "a.com", 1);
        p[12] = 0xC0; // compression pointer in question
        assert_eq!(parse_query(&p), Err(DnsError::BadName));
        let p = build_query(1, "a.com", 1);
        assert_eq!(parse_query(&p[..p.len() - 1]), Err(DnsError::Truncated));
    }
    #[test]
    fn never_panics_on_garbage() {
        let mut s: u64 = 0x1234_5678_9abc_def0;
        for _ in 0..50_000 {
            s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let len = (s >> 33) as usize % 80;
            let buf: Vec<u8> = (0..len)
                .map(|i| {
                    s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407 + i as u64);
                    (s >> 40) as u8
                })
                .collect();
            if let Ok(q) = parse_query(&buf) {
                let _ = blocked_response(&buf, &q, BlockMode::Sinkhole);
            }
        }
    }
}
