//! The fact fingerprints of a store: the digest the `gbrain_fact_fingerprint` SQL function gives a
//! claim, and the one its first version gave, both in the store's fold.

use crate::trust::fingerprint::WithdrawalMatcher;
use serde::Serialize;

/// The two fingerprints of one claim.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FactFingerprints {
    /// `gbrain_fact_fingerprint(claim)`: the sha256 hex of the normalized claim.
    pub fingerprint: String,
    /// `gbrain_fact_fingerprint_v1(claim)`: the sha256 hex of
    /// `regexp_replace(lower(btrim(claim)), '[[:space:]]+', ' ', 'g')`.
    pub fingerprint_v1: String,
}

impl crate::Store {
    /// The fingerprints of each text, in order, in this store's fold.
    pub fn fact_fingerprints(&self, texts: &[String]) -> crate::Result<Vec<FactFingerprints>> {
        let matcher = WithdrawalMatcher::load(&*self.read()?)?;
        Ok(texts
            .iter()
            .map(|text| FactFingerprints {
                fingerprint: matcher.current(text),
                fingerprint_v1: matcher.legacy(text),
            })
            .collect())
    }
}
