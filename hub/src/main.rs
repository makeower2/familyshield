use std::{env, fs, net::SocketAddr, path::Path};

fn usage() -> ! {
    eprintln!(
        "usage: fs-hub [--db PATH] [--addr HOST:PORT] [--cors-origin ORIGIN]\n\
         \x20             [--tls-self-signed [--tls-san NAME]...] | [--tls-cert FILE --tls-key FILE]\n\
         env: FS_YOUTUBE_API_KEY (YouTube Data API v3 key, stays on the hub)\n\
         \x20     FS_LIMIT_REQ_PER_MIN (120), FS_LIMIT_YT_PER_TOKEN_HOUR (300), FS_LIMIT_YT_GLOBAL_DAY (3000),\n         \x20     FS_LIMIT_SEARCH_PER_TOKEN_HOUR (20), FS_LIMIT_SEARCH_GLOBAL_DAY (90; one search = 100 quota units)"
    );
    std::process::exit(2)
}

#[tokio::main]
async fn main() {
    // Two rustls backends are linked (ureq: ring, axum-server: aws-lc-rs; aws-lc-rs also supports post-quantum key exchange); pick one explicitly.
    rustls::crypto::aws_lc_rs::default_provider().install_default().expect("install rustls crypto provider");
    let mut db = "familyshield.db".to_string();
    let mut addr = "127.0.0.1:8787".to_string();
    let mut cors: Option<String> = None;
    let (mut self_signed, mut sans) = (false, Vec::<String>::new());
    let (mut cert, mut key) = (None::<String>, None::<String>);
    let mut it = env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--db" => db = it.next().unwrap_or_else(|| usage()),
            "--addr" => addr = it.next().unwrap_or_else(|| usage()),
            "--cors-origin" => cors = Some(it.next().unwrap_or_else(|| usage())),
            "--tls-self-signed" => self_signed = true,
            "--tls-san" => sans.push(it.next().unwrap_or_else(|| usage())),
            "--tls-cert" => cert = it.next(),
            "--tls-key" => key = it.next(),
            _ => usage(),
        }
    }
    let (app, first) = fs_hub::open(&db).expect("open database");
    if let Some(t) = first {
        println!("PARENT TOKEN (shown once, store it safely): {t}");
    }
    let router = match cors {
        Some(o) => fs_hub::router_cors(app, &o),
        None => fs_hub::router(app),
    };
    let sock: SocketAddr = addr.parse().expect("--addr must be IP:PORT");

    let tls = match (self_signed, cert, key) {
        (false, None, None) => None,
        (false, Some(c), Some(k)) => Some((c, k)),
        (true, None, None) => {
            let (c, k) = (format!("{db}.cert.pem"), format!("{db}.key.pem"));
            if !Path::new(&c).exists() || !Path::new(&k).exists() {
                if sans.is_empty() {
                    sans = vec!["localhost".into(), "127.0.0.1".into()];
                }
                let g = fs_hub::tls::self_signed(&sans).expect("generate certificate");
                fs::write(&c, &g.cert_pem).expect("write cert");
                fs::write(&k, &g.key_pem).expect("write key");
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&k, fs::Permissions::from_mode(0o600)).expect("chmod key");
                }
                fs::write(format!("{db}.cert.sha256"), &g.fingerprint).expect("write fingerprint");
                println!("generated self-signed certificate for {sans:?}: {c}");
            }
            Some((c, k))
        }
        _ => usage(),
    };

    match tls {
        None => {
            println!("fs-hub listening on http://{addr} (NO TLS: keep it on localhost or behind a TLS proxy/VPN)");
            let listener = tokio::net::TcpListener::bind(sock).await.expect("bind");
            axum::serve(listener, router).await.unwrap();
        }
        Some((c, k)) => {
            println!("certificate file: {c}");
            if let Ok(fp) = fs::read_to_string(format!("{db}.cert.sha256")) {
                println!("certificate SHA-256 fingerprint (compare on first connection): {fp}");
            }
            let cfg = axum_server::tls_rustls::RustlsConfig::from_pem_file(&c, &k).await.expect("load TLS certificate/key");
            println!("fs-hub listening on https://{addr}");
            axum_server::bind_rustls(sock, cfg).serve(router.into_make_service()).await.unwrap();
        }
    }
}
