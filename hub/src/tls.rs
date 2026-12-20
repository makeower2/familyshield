//! Self-signed certificate helper. A self-signed certificate protects against passive eavesdropping
//! and is verified by pinning its fingerprint / trusting the file; it is NOT trusted by browsers by default.
use sha2::{Digest, Sha256};

pub struct Generated {
    pub cert_pem: String,
    pub key_pem: String,
    pub fingerprint: String,
}

pub fn self_signed(sans: &[String]) -> Result<Generated, String> {
    let mut params = rcgen::CertificateParams::new(sans.to_vec()).map_err(|e| e.to_string())?;
    // ~13 months: keeps within limits that clients apply to long-lived certificates.
    params.not_before = time::OffsetDateTime::now_utc() - time::Duration::days(1);
    params.not_after = time::OffsetDateTime::now_utc() + time::Duration::days(397);
    params.distinguished_name.push(rcgen::DnType::CommonName, "FamilyShield Hub");
    let key = rcgen::KeyPair::generate().map_err(|e| e.to_string())?;
    let cert = params.self_signed(&key).map_err(|e| e.to_string())?;
    let fp = Sha256::digest(cert.der().as_ref()).iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":");
    Ok(Generated { cert_pem: cert.pem(), key_pem: key.serialize_pem(), fingerprint: fp })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn generates_pem_and_fingerprint() {
        let g = self_signed(&["localhost".into(), "127.0.0.1".into()]).unwrap();
        assert!(g.cert_pem.contains("BEGIN CERTIFICATE") && g.key_pem.contains("PRIVATE KEY"));
        assert_eq!(g.fingerprint.split(':').count(), 32);
    }
}
