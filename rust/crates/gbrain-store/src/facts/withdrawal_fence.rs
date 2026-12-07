//! The withdrawal check a prepared import runs on a malformed facts fence (src/core/engine-sql/withdrawal-fence.ts):
//! the one `hasWithdrawnFenceClaim` member `assertPreparedFactWithdrawals` (src/core/facts/withdrawal.ts) calls.
//!
//! The Postgres statement fingerprints each claim (`gbrain_fact_fingerprint`, `gbrain_fact_fingerprint_v2` and
//! `gbrain_fact_fingerprint_v1`) and joins the union of `fact_withdrawals` and `fact_purges` of the source on: hash
//! equal to any of them, the claim's visibility (any visibility when it has none), subject `*` or the given subject
//! (any subject when none). Both ledgers match all three fingerprints here, unlike `isFactWithdrawn`, whose purge half
//! reads the fingerprint only. The v2 fingerprint exists only for a claim that holds U+0085 (`fact_fingerprint_v2`);
//! a ledger row a shadow seed copied from a Postgres primary can carry it.
//! The store answers the same predicate from the withdrawal ledger (`t 0x01`, `trust::withdrawals`) and the purge
//! ledger (`F 0x0F`, `facts::purge_ledger`); it has no key range of its own.

use crate::Store;
use crate::error::Result;
use crate::facts::purge_ledger::purge_hash_under;
use crate::links::no_nul;
use crate::trust::fingerprint::{fact_fingerprint, fact_fingerprint_v1, fact_fingerprint_v2};
use crate::trust::withdrawals::withdrawal_hash_under;
use serde::Deserialize;

const OP: &str = "hasWithdrawnFenceClaim";

/// The two values of the ledgers' `visibility` CHECK.
const VISIBILITIES: [&str; 2] = ["private", "world"];

/// One claim of a malformed fence: its text and its visibility cell (`None` when the cell is not private or world).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FenceClaim {
    pub claim: String,
    #[serde(default)]
    pub visibility: Option<String>,
}

impl Store {
    /// `hasWithdrawnFenceClaim(sourceId, claims, subject)`: whether a withdrawal or a purge tombstone of the source
    /// has the fingerprint, the v2 fingerprint or the v1 fingerprint of a claim, at its visibility (either when
    /// `None`), under subject `*` or `subject` (any subject when `None`). False for no claims.
    pub fn has_withdrawn_fence_claim(
        &self,
        source_id: &str,
        claims: &[FenceClaim],
        subject: Option<&str>,
    ) -> Result<bool> {
        no_nul(
            OP,
            &[("sourceId", source_id), ("subject", subject.unwrap_or(""))],
        )?;
        for c in claims {
            no_nul(
                OP,
                &[
                    ("claim", &c.claim),
                    ("visibility", c.visibility.as_deref().unwrap_or("")),
                ],
            )?;
        }
        if claims.is_empty() {
            return Ok(false);
        }
        let read = self.read()?;
        for c in claims {
            let mut hashes = vec![fact_fingerprint(&c.claim), fact_fingerprint_v1(&c.claim)];
            hashes.extend(fact_fingerprint_v2(&c.claim));
            let visibilities: Vec<&str> = match c.visibility.as_deref() {
                Some(v) => vec![v],
                None => VISIBILITIES.to_vec(),
            };
            for visibility in visibilities {
                for hash in &hashes {
                    if withdrawal_hash_under(&*read, source_id, visibility, subject, hash)?
                        || purge_hash_under(&*read, source_id, visibility, subject, hash)?
                    {
                        return Ok(true);
                    }
                }
            }
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sources::SourceInput;
    use crate::test_support::store;
    use crate::trust::fingerprint::fact_fingerprint_v2;
    use crate::trust::withdrawals::seed_withdrawal;

    /// A withdrawal a shadow seed copied from a Postgres primary under the pre-v353 fingerprint of a claim that holds
    /// U+0085 matches the claim (the SQL statement matches `fingerprint_v2` beside the other two), at the claim's
    /// visibility, under subject `*` or the subject; a claim without U+0085 has no v2 fingerprint.
    #[test]
    fn a_withdrawal_under_the_v2_fingerprint_matches_the_claim() {
        let s = store();
        s.upsert_source(&SourceInput {
            id: "default".into(),
            ..SourceInput::default()
        })
        .unwrap();
        let claim = "Alpha\u{85}Beta.";
        let v2 = fact_fingerprint_v2(claim).unwrap();
        s.write(|tx| seed_withdrawal(tx, ["default", "world", "*", &v2], 0))
            .unwrap();
        s.write(|tx| seed_withdrawal(tx, ["default", "private", "people/a", &v2], 0))
            .unwrap();
        let has = |text: &str, visibility: Option<&str>, subject: Option<&str>| {
            let c = FenceClaim {
                claim: text.into(),
                visibility: visibility.map(str::to_string),
            };
            s.has_withdrawn_fence_claim("default", &[c], subject)
                .unwrap()
        };

        assert!(has(claim, Some("world"), Some("people/b")));
        assert!(has(claim, None, None));
        assert!(has(claim, Some("private"), Some("people/a")));
        assert!(!has(claim, Some("private"), Some("people/b")));
        assert!(!has("Alpha Beta.", Some("world"), Some("people/b")));
        assert!(!has("Alpha\u{85}Gamma.", Some("world"), Some("people/b")));
    }
}
