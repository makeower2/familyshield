//! DNS-only VPN packet logic (platform independent, no unsafe). The Android agent routes ONLY the
//! virtual DNS server address into its TUN device; this module turns each IPv4/UDP DNS packet read
//! from the TUN into an action, and wraps upstream answers back into IPv4/UDP packets.
//! Everything else (IPv6, TCP/DoT/DoH, fragments, non-DNS) is dropped: DNS over TCP and encrypted DNS
//! are NOT handled here (a known limitation, see docs).
use crate::dns::{blocked_response, parse_query, BlockMode};
use crate::policy::Engine;

pub enum Action {
    /// Not ours or malformed: write nothing.
    Drop,
    /// Write `packet` back into the TUN. `domain` is the blocked name (for history/notifications).
    Blocked { packet: Vec<u8>, domain: String },
    /// Send `dns` to the upstream resolver, then call `wrap_reply(original_packet, answer)`.
    Forward { dns: Vec<u8>, domain: String },
}

struct Udp4<'a> {
    src: [u8; 4],
    dst: [u8; 4],
    sport: u16,
    dport: u16,
    payload: &'a [u8],
}

fn parse_udp4(p: &[u8]) -> Option<Udp4<'_>> {
    if p.len() < 28 || p[0] >> 4 != 4 {
        return None;
    }
    let ihl = (p[0] & 0x0F) as usize * 4;
    let total = u16::from_be_bytes([p[2], p[3]]) as usize;
    if ihl < 20 || total < ihl + 8 || total > p.len() || p[9] != 17 {
        return None;
    }
    if u16::from_be_bytes([p[6], p[7]]) & 0x3FFF != 0 {
        return None; // fragment (MF flag or offset)
    }
    let u = &p[ihl..total];
    let ulen = u16::from_be_bytes([u[4], u[5]]) as usize;
    if ulen < 8 || ulen > u.len() {
        return None;
    }
    Some(Udp4 {
        src: [p[12], p[13], p[14], p[15]],
        dst: [p[16], p[17], p[18], p[19]],
        sport: u16::from_be_bytes([u[0], u[1]]),
        dport: u16::from_be_bytes([u[2], u[3]]),
        payload: &u[8..ulen],
    })
}

fn csum(parts: &[&[u8]]) -> u16 {
    let mut sum: u32 = 0;
    let mut odd: Option<u8> = None;
    for part in parts {
        for &b in *part {
            match odd.take() {
                Some(hi) => sum += u16::from_be_bytes([hi, b]) as u32,
                None => odd = Some(b),
            }
        }
    }
    if let Some(hi) = odd {
        sum += (hi as u32) << 8;
    }
    while sum >> 16 != 0 {
        sum = (sum & 0xFFFF) + (sum >> 16);
    }
    !(sum as u16)
}

fn build_udp4(src: [u8; 4], dst: [u8; 4], sport: u16, dport: u16, payload: &[u8]) -> Option<Vec<u8>> {
    let total = 28 + payload.len();
    if total > 65_535 {
        return None;
    }
    let mut p = Vec::with_capacity(total);
    p.extend_from_slice(&[0x45, 0]);
    p.extend_from_slice(&(total as u16).to_be_bytes());
    p.extend_from_slice(&[0, 0, 0x40, 0, 64, 17, 0, 0]); // id 0, DF, TTL 64, UDP, checksum later
    p.extend_from_slice(&src);
    p.extend_from_slice(&dst);
    let hc = csum(&[&p[..20]]);
    p[10..12].copy_from_slice(&hc.to_be_bytes());
    let ulen = (8 + payload.len()) as u16;
    p.extend_from_slice(&sport.to_be_bytes());
    p.extend_from_slice(&dport.to_be_bytes());
    p.extend_from_slice(&ulen.to_be_bytes());
    p.extend_from_slice(&[0, 0]);
    p.extend_from_slice(payload);
    let mut pseudo = [0u8; 12];
    pseudo[..4].copy_from_slice(&src);
    pseudo[4..8].copy_from_slice(&dst);
    pseudo[9] = 17;
    pseudo[10..12].copy_from_slice(&ulen.to_be_bytes());
    let mut uc = csum(&[&pseudo, &p[20..]]);
    if uc == 0 {
        uc = 0xFFFF;
    }
    p[26..28].copy_from_slice(&uc.to_be_bytes());
    Some(p)
}

/// `vpn_dns` is the virtual DNS server address that the VPN advertises (e.g. 10.111.0.1).
pub fn handle_packet(engine: &Engine, pkt: &[u8], vpn_dns: [u8; 4], mode: BlockMode) -> Action {
    let Some(u) = parse_udp4(pkt) else { return Action::Drop };
    if u.dst != vpn_dns || u.dport != 53 {
        return Action::Drop;
    }
    let Ok(q) = parse_query(u.payload) else {
        return Action::Drop; // unparseable queries are not forwarded (fail closed)
    };
    if engine.decide(&q.qname).is_block() {
        let resp = blocked_response(u.payload, &q, mode);
        return match build_udp4(u.dst, u.src, u.dport, u.sport, &resp) {
            Some(packet) => Action::Blocked { packet, domain: q.qname },
            None => Action::Drop,
        };
    }
    Action::Forward { dns: u.payload.to_vec(), domain: q.qname }
}

/// Wraps an upstream DNS `answer` into the IPv4/UDP packet that replies to `original`.
pub fn wrap_reply(original: &[u8], answer: &[u8]) -> Option<Vec<u8>> {
    let u = parse_udp4(original)?;
    build_udp4(u.dst, u.src, u.dport, u.sport, answer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dns::{build_query, TYPE_A};

    const DNS: [u8; 4] = [10, 111, 0, 1];
    const ME: [u8; 4] = [10, 111, 0, 2];

    fn engine() -> Engine {
        Engine::builder().blocklist("t", "ads", ["ads.example.com"]).build()
    }
    fn valid(p: &[u8]) -> bool {
        csum(&[&p[..20]]) == 0 && {
            let mut ps = [0u8; 12];
            ps[..4].copy_from_slice(&p[12..16]);
            ps[4..8].copy_from_slice(&p[16..20]);
            ps[9] = 17;
            ps[10..12].copy_from_slice(&p[24..26]);
            csum(&[&ps, &p[20..]]) == 0
        }
    }

    #[test]
    fn blocked_query_gets_a_valid_reply_packet() {
        let q = build_udp4(ME, DNS, 40000, 53, &build_query(7, "ads.example.com", TYPE_A)).unwrap();
        let Action::Blocked { packet, domain } = handle_packet(&engine(), &q, DNS, BlockMode::Sinkhole) else { panic!() };
        assert_eq!(domain, "ads.example.com");
        assert!(valid(&packet), "checksums");
        assert_eq!(&packet[12..16], &DNS);
        assert_eq!(&packet[16..20], &ME);
        assert_eq!(u16::from_be_bytes([packet[20], packet[21]]), 53);
        assert_eq!(u16::from_be_bytes([packet[22], packet[23]]), 40000);
        assert_eq!(&packet[28..30], &[0, 7], "same DNS id");
        assert_eq!(packet[30] & 0x80, 0x80, "QR set");
    }

    #[test]
    fn allowed_query_is_forwarded_and_answer_wrapped() {
        let q = build_udp4(ME, DNS, 41000, 53, &build_query(9, "ok.example.org", TYPE_A)).unwrap();
        let Action::Forward { dns, domain } = handle_packet(&engine(), &q, DNS, BlockMode::Sinkhole) else { panic!() };
        assert_eq!(domain, "ok.example.org");
        assert_eq!(dns, build_query(9, "ok.example.org", TYPE_A));
        let r = wrap_reply(&q, b"\x00\x09answer").unwrap();
        assert!(valid(&r));
        assert_eq!(&r[16..20], &ME);
        assert_eq!(u16::from_be_bytes([r[22], r[23]]), 41000);
        assert_eq!(&r[28..], b"\x00\x09answer");
    }

    #[test]
    fn odd_length_payload_checksum() {
        let r = build_udp4(DNS, ME, 53, 1234, b"abc").unwrap();
        assert!(valid(&r));
    }

    #[test]
    fn everything_else_is_dropped_and_nothing_panics() {
        let e = engine();
        let good = build_udp4(ME, DNS, 40000, 53, &build_query(1, "ok.example.org", TYPE_A)).unwrap();
        let d = |p: &[u8]| matches!(handle_packet(&e, p, DNS, BlockMode::Sinkhole), Action::Drop);
        assert!(d(&[])); assert!(d(&good[..27])); assert!(d(&good[..good.len() - 1])); // truncated
        let mut p = good.clone(); p[16..20].copy_from_slice(&[8, 8, 8, 8]); assert!(d(&p)); // not our DNS
        let mut p = good.clone(); p[9] = 6; assert!(d(&p)); // TCP
        let mut p = good.clone(); p[0] = 0x65; assert!(d(&p)); // not IPv4
        let mut p = good.clone(); p[6] = 0x20; assert!(d(&p)); // fragment
        let mut p = good.clone(); p[22..24].copy_from_slice(&[0, 80]); assert!(d(&p)); // wrong port
        let mut p = good.clone(); p[28..].fill(0xFF); assert!(d(&p)); // garbage DNS: fail closed
        // exhaustive-ish fuzz of header bytes: must never panic
        for i in 0..good.len() { for v in [0u8, 1, 0x7F, 0xFF] { let mut p = good.clone(); p[i] = v; let _ = handle_packet(&e, &p, DNS, BlockMode::Nxdomain); } }
        assert!(wrap_reply(&good[..10], b"x").is_none());
    }
}
