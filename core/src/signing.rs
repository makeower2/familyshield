//! Verification of signed update bundles (blocklists, models) with downgrade protection.
use ed25519_dalek::{Signature, Verifier, VerifyingKey};

#[derive(Debug, PartialEq, Eq)]
pub enum BundleError {
    BadKey,
    BadSignature,
    Rollback { installed: u64, offered: u64 },
}

/// Signed message = "FSB1" || version (u64 BE) || content.
pub fn signed_message(version: u64, content: &[u8]) -> Vec<u8> {
    let mut m = Vec::with_capacity(12 + content.len());
    m.extend_from_slice(b"FSB1");
    m.extend_from_slice(&version.to_be_bytes());
    m.extend_from_slice(content);
    m
}

pub fn verify_bundle(
    pubkey: &[u8; 32],
    version: u64,
    content: &[u8],
    sig: &[u8; 64],
    installed_version: u64,
) -> Result<(), BundleError> {
    let key = VerifyingKey::from_bytes(pubkey).map_err(|_| BundleError::BadKey)?;
    key.verify(&signed_message(version, content), &Signature::from_bytes(sig))
        .map_err(|_| BundleError::BadSignature)?;
    if version <= installed_version {
        return Err(BundleError::Rollback { installed: installed_version, offered: version });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    fn key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }
    #[test]
    fn accepts_valid_rejects_tamper_and_rollback() {
        let k = key();
        let pk = k.verifying_key().to_bytes();
        let sig = k.sign(&signed_message(5, b"0.0.0.0 ads.example.com\n")).to_bytes();
        assert_eq!(verify_bundle(&pk, 5, b"0.0.0.0 ads.example.com\n", &sig, 4), Ok(()));
        assert_eq!(verify_bundle(&pk, 5, b"0.0.0.0 evil.example.com\n", &sig, 4), Err(BundleError::BadSignature));
        assert_eq!(verify_bundle(&pk, 6, b"0.0.0.0 ads.example.com\n", &sig, 4), Err(BundleError::BadSignature)); // version is signed
        assert_eq!(verify_bundle(&pk, 5, b"0.0.0.0 ads.example.com\n", &sig, 5), Err(BundleError::Rollback { installed: 5, offered: 5 }));
        let other = SigningKey::from_bytes(&[9u8; 32]).verifying_key().to_bytes();
        assert_eq!(verify_bundle(&other, 5, b"0.0.0.0 ads.example.com\n", &sig, 4), Err(BundleError::BadSignature));
    }
}
