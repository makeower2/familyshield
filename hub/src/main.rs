use std::env;

#[tokio::main]
async fn main() {
    let mut db = "familyshield.db".to_string();
    let mut addr = "127.0.0.1:8787".to_string();
    let mut cors: Option<String> = None;
    let mut it = env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--db" => db = it.next().expect("--db PATH"),
            "--addr" => addr = it.next().expect("--addr HOST:PORT"),
            "--cors-origin" => cors = Some(it.next().expect("--cors-origin ORIGIN")),
            _ => {
                eprintln!("usage: fs-hub [--db PATH] [--addr HOST:PORT] [--cors-origin ORIGIN]");
                std::process::exit(2);
            }
        }
    }
    let (app, first) = fs_hub::open(&db).expect("open database");
    if let Some(t) = first {
        println!("PARENT TOKEN (shown once, store it safely): {t}");
    }
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind");
    println!("fs-hub listening on http://{addr} (no TLS: keep it on localhost or behind a TLS proxy/VPN)");
    let router = match cors {
        Some(o) => fs_hub::router_cors(app, &o),
        None => fs_hub::router(app),
    };
    axum::serve(listener, router).await.unwrap();
}
