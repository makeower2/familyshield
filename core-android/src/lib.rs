//! JNI bridge. Kotlin class: `cz.familyshield.agent.Native`.
//! Engine handle = leaked Box pointer owned by Kotlin until `nativeFree`.
//! Result of `nativeHandle`: [tag u8][domain_len u16 BE][domain utf8][payload]
//!   tag 0 = drop, 1 = blocked (payload = full IPv4/UDP reply packet for the TUN),
//!   tag 2 = forward (payload = DNS query for the upstream resolver).
use fs_core::dns::BlockMode;
use fs_core::lists;
use fs_core::policy::Engine;
use fs_core::tun::{handle_packet, wrap_reply, Action};
use jni::objects::{JByteArray, JClass, JString};
use jni::sys::{jboolean, jbyteArray, jlong};
use jni::JNIEnv;

/// Pure (testable on the host) part of `nativeHandle`.
pub fn handle(engine: &Engine, pkt: &[u8], vpn_dns: [u8; 4]) -> Vec<u8> {
    let enc = |tag: u8, domain: &str, payload: &[u8]| {
        let d = &domain.as_bytes()[..domain.len().min(253)];
        let mut v = vec![tag];
        v.extend_from_slice(&(d.len() as u16).to_be_bytes());
        v.extend_from_slice(d);
        v.extend_from_slice(payload);
        v
    };
    match handle_packet(engine, pkt, vpn_dns, BlockMode::Sinkhole) {
        Action::Drop => vec![0, 0, 0],
        Action::Blocked { packet, domain } => enc(1, &domain, &packet),
        Action::Forward { dns, domain } => enc(2, &domain, &dns),
    }
}

/// Builds an engine from newline-separated lists (hosts/domains/adblock syntax, parsed by fs-core).
pub fn build_engine(blocklist: &str, allow: &str, block: &str, strict: bool) -> Engine {
    let words = |s: &str| s.split_whitespace().map(String::from).collect::<Vec<_>>();
    let p = lists::parse(blocklist);
    Engine::builder().allow(words(allow)).block(words(block)).blocklist("bundled", "ads", p.block).list_exceptions(p.allow).strict(strict).build()
}

fn jstr(env: &mut JNIEnv, s: &JString) -> String {
    env.get_string(s).map(|j| j.into()).unwrap_or_default()
}

#[no_mangle]
pub extern "system" fn Java_cz_familyshield_agent_Native_nativeCreate(mut env: JNIEnv, _c: JClass, blocklist: JString, allow: JString, block: JString, strict: jboolean) -> jlong {
    let (b, a, k) = (jstr(&mut env, &blocklist), jstr(&mut env, &allow), jstr(&mut env, &block));
    Box::into_raw(Box::new(build_engine(&b, &a, &k, strict != 0))) as jlong
}

#[no_mangle]
pub extern "system" fn Java_cz_familyshield_agent_Native_nativeFree(_env: JNIEnv, _c: JClass, h: jlong) {
    if h != 0 {
        drop(unsafe { Box::from_raw(h as *mut Engine) });
    }
}

#[no_mangle]
pub extern "system" fn Java_cz_familyshield_agent_Native_nativeHandle(env: JNIEnv, _c: JClass, h: jlong, pkt: JByteArray, len: i32, dns_ip: i32) -> jbyteArray {
    let out = (|| {
        if h == 0 {
            return Some(vec![0, 0, 0]);
        }
        let mut buf = env.convert_byte_array(&pkt).ok()?;
        buf.truncate(len.max(0) as usize);
        let engine = unsafe { &*(h as *const Engine) };
        Some(handle(engine, &buf, dns_ip.to_be_bytes()))
    })()
    .unwrap_or_else(|| vec![0, 0, 0]);
    env.byte_array_from_slice(&out).map(|a| a.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_cz_familyshield_agent_Native_nativeWrap(env: JNIEnv, _c: JClass, orig: JByteArray, orig_len: i32, answer: JByteArray, ans_len: i32) -> jbyteArray {
    let r = (|| {
        let mut o = env.convert_byte_array(&orig).ok()?;
        o.truncate(orig_len.max(0) as usize);
        let mut a = env.convert_byte_array(&answer).ok()?;
        a.truncate(ans_len.max(0) as usize);
        wrap_reply(&o, &a)
    })()
    .unwrap_or_default();
    env.byte_array_from_slice(&r).map(|a| a.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn engine_from_lists_and_encoding() {
        let e = build_engine("0.0.0.0 ads.example.com\n", "", "", false);
        // IPv4/UDP query for ads.example.com from 10.111.0.2 -> 10.111.0.1:53
        let mut q = vec![0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0];
        for l in "ads.example.com".split('.') { q.push(l.len() as u8); q.extend_from_slice(l.as_bytes()); }
        q.extend_from_slice(&[0, 0, 1, 0, 1]);
        let total = 28 + q.len();
        let mut p = vec![0x45, 0, (total >> 8) as u8, total as u8, 0, 0, 0x40, 0, 64, 17, 0, 0, 10, 111, 0, 2, 10, 111, 0, 1];
        p.extend_from_slice(&[0x9C, 0x40, 0, 53, ((8 + q.len()) >> 8) as u8, (8 + q.len()) as u8, 0, 0]);
        p.extend_from_slice(&q);
        let r = handle(&e, &p, [10, 111, 0, 1]);
        assert_eq!(r[0], 1);
        let dl = u16::from_be_bytes([r[1], r[2]]) as usize;
        assert_eq!(&r[3..3 + dl], b"ads.example.com");
        assert_eq!(r[3 + dl] >> 4, 4, "IPv4 reply packet follows");
        // same query, but domain allowed by custom rule -> forward
        let e = build_engine("0.0.0.0 ads.example.com\n", "ads.example.com", "", false);
        assert_eq!(handle(&e, &p, [10, 111, 0, 1])[0], 2);
        assert_eq!(handle(&e, &p[..10], [10, 111, 0, 1]), vec![0, 0, 0]);
    }

    fn query_tag(e: &Engine, name: &str) -> u8 {
        let mut q = vec![0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0];
        for l in name.split('.') { q.push(l.len() as u8); q.extend_from_slice(l.as_bytes()); }
        q.extend_from_slice(&[0, 0, 1, 0, 1]);
        let total = 28 + q.len();
        let mut p = vec![0x45, 0, (total >> 8) as u8, total as u8, 0, 0, 0x40, 0, 64, 17, 0, 0, 10, 111, 0, 2, 10, 111, 0, 1];
        p.extend_from_slice(&[0x9C, 0x40, 0, 53, ((8 + q.len()) >> 8) as u8, (8 + q.len()) as u8, 0, 0]);
        p.extend_from_slice(&q);
        handle(e, &p, [10, 111, 0, 1])[0]
    }

    /// The bundled Android list: real size, builds fast enough, blocks game ad networks, never touches what the app needs.
    #[test]
    fn bundled_blocklist_blocks_game_ads_but_not_the_app() {
        let list = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../android/app/src/main/assets/blocklist.txt")).unwrap();
        let t0 = std::time::Instant::now();
        let e = build_engine(&list, "", "", false);
        eprintln!("built engine from {} bytes in {:?}", list.len(), t0.elapsed());
        for d in ["ads.applovin.com", "rt.applovin.com", "x.vungle.com", "init.supersonicads.com", "outcome-ssp.supersonicads.com", "a.adcolony.com", "live.chartboost.com", "unityads.unity3d.com", "sdk.mbridge.com", "ads.inmobi.com", "pagead2.googlesyndication.com", "doubleclick.net", "ads.mopub.com"] {
            assert_eq!(query_tag(&e, d), 1, "{d} should be blocked");
        }
        for d in ["www.youtube.com", "i.ytimg.com", "s.ytimg.com", "www.googleapis.com", "www.gstatic.com", "appassets.androidplatform.net", "mtalk.google.com", "www.google.com", "play.googleapis.com", "github.com", "unity3d.com", "cdn.unity3d.com", "rr1---sn-aaa.googlevideo.com", "yt3.ggpht.com"] {
            assert_eq!(query_tag(&e, d), 2, "{d} must NOT be blocked");
        }
    }
}
