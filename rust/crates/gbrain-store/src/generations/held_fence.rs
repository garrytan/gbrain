//! Whether a source holds a fence generation: the `EXISTS (SELECT 1 FROM derived_generations g WHERE
//! g.source_id=$1 AND g.kind IN ('fact_fence','take_fence') AND g.state='held')` probe of
//! `gbrain sync status` (`SYNC_STATUS_COMMITTED_SQL`, `src/core/persistence/sync-status-sql.ts`).
//!
//! A held generation keeps a pointer key `h 0x02 source \0 kind \0 owner_key \0 held` (the partial
//! unique index `derived_generations_one_hold`), so the probe reads the pointers of the source and
//! kind, not the whole ledger. It adds no keys.

use super::pointer_prefix;
use crate::error::Result;
use crate::kv::{KvRead, scan_prefix};

/// `state='held'` of any generation of `source_id` whose kind is one of `kinds`.
pub(crate) fn source_holds_generation(
    read: &dyn KvRead,
    source_id: &str,
    kinds: &[&str],
) -> Result<bool> {
    if source_id.contains('\0') {
        return Ok(false);
    }
    for kind in kinds {
        let prefix = pointer_prefix(&[source_id, kind]);
        let mut found = false;
        scan_prefix(read, &prefix, false, &mut |key, _| {
            found = key.ends_with(b"\0held");
            !found
        })?;
        if found {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generations::{SeedGeneration, seed_generation};
    use crate::test_support::store;

    fn seed(s: &crate::Store, id: u64, kind: &str, owner: &str, state: &str) {
        s.write(|tx| {
            seed_generation(
                tx,
                id,
                &SeedGeneration {
                    source_id: "default".into(),
                    kind: kind.into(),
                    owner_key: owner.into(),
                    generation: 1,
                    state: state.into(),
                    created_at_us: 1,
                },
            )
            .map(|_| ())
        })
        .unwrap();
    }

    fn holds(s: &crate::Store, source: &str) -> bool {
        source_holds_generation(&*s.read().unwrap(), source, &["fact_fence", "take_fence"]).unwrap()
    }

    #[test]
    fn only_a_held_fence_generation_of_the_source_counts() {
        let s = store();
        assert!(!holds(&s, "default"), "an empty ledger holds nothing");
        seed(&s, 1, "fact_fence", "page:a", "live");
        seed(&s, 2, "fact_fence", "page:b", "superseded");
        seed(&s, 3, "derive", "page:c", "held");
        assert!(
            !holds(&s, "default"),
            "live, retired and other kinds are not holds"
        );
        seed(&s, 4, "take_fence", "page:d", "held");
        assert!(holds(&s, "default"));
        assert!(!holds(&s, "other"), "another source's holds do not count");
    }

    #[test]
    fn a_held_fact_fence_counts_beside_a_live_one_of_its_owner() {
        let s = store();
        seed(&s, 1, "fact_fence", "page:a", "live");
        seed(&s, 2, "fact_fence", "page:a", "held");
        assert!(holds(&s, "default"));
    }
}
