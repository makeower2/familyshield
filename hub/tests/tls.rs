//! Starts the real binary with a generated self-signed certificate and checks it with curl
//! (skipped when curl is not installed).
use std::{path::PathBuf, process::{Command, Stdio}, thread::sleep, time::Duration};

fn curl_ok() -> bool {
    Command::new("curl").arg("--version").stdout(Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
}

#[test]
fn serves_https_with_pinned_certificate_and_rejects_untrusted_and_plain_http() {
    if !curl_ok() {
        eprintln!("curl not found, skipping");
        return;
    }
    let dir: PathBuf = std::env::temp_dir().join(format!("fs-tls-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("hub.db");
    let port = 18_000 + (std::process::id() % 1000) as u16;
    let mut child = Command::new(env!("CARGO_BIN_EXE_fs-hub"))
        .args(["--db", db.to_str().unwrap(), "--addr", &format!("127.0.0.1:{port}"), "--tls-self-signed"])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    sleep(Duration::from_millis(1500));
    let cert = format!("{}.cert.pem", db.display());
    let url = format!("https://localhost:{port}/healthz");
    let run = |args: &[&str]| Command::new("curl").args(["-sS", "--max-time", "5"]).args(args).output().unwrap();

    let trusted = run(&["--cacert", &cert, &url]);
    let trusted_out = String::from_utf8_lossy(&trusted.stdout).to_string();
    // without trusting the certificate the TLS handshake must fail (curl exit code 60)
    let untrusted = run(&[&url]);
    // plain HTTP against the TLS port must not return the health response
    let plain = run(&[&format!("http://localhost:{port}/healthz")]);
    let key_mode = {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(format!("{}.key.pem", db.display())).unwrap().permissions().mode() & 0o777
    };
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(trusted_out, "ok", "stderr: {}", String::from_utf8_lossy(&trusted.stderr));
    assert_eq!(untrusted.status.code(), Some(60), "untrusted cert must be rejected");
    assert_ne!(String::from_utf8_lossy(&plain.stdout), "ok");
    assert_eq!(key_mode, 0o600, "private key must be owner-only");
}
