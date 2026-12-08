//! `countLedgerCoveredAtomRetirements(sourceIds)` (`ATOM_RETIREMENTS_COVERED_SQL` in
//! `src/core/engine-sql/doctor-derived.ts`): how many restorable re-extraction retirements a live
//! atom generation's ledger also records. Docs in `rust/docs/store/cli-reads-doctor-derived.md`.
//!
//! A retirement is restorable by the rule of [`restorable_atoms`], the one `listRestorableAtomRetirements`
//! counts. It is covered when a `live` generation of kind `atom` in the page's source holds an item
//! with `action = 'retired'` whose key is the page's slug (the statement's `ledger_generation IS
//! NOT NULL`).

use std::collections::HashSet;

use crate::Store;
use crate::error::Result;
use crate::generations::source_live_lineage_views;
use crate::kv::KvRead;
use crate::page_ops::restorable_atoms;
use crate::pages::{PageRecord, all_pages};

/// The restorable retirements of `source_ids` that a live atom generation of their source retired by slug.
pub(crate) fn count_ledger_covered_atom_retirements_in(
    read: &dyn KvRead,
    source_ids: &[String],
) -> Result<i64> {
    let pages: Vec<PageRecord> = all_pages(read)?
        .into_iter()
        .filter(|p| source_ids.contains(&p.source_id))
        .collect();
    let restorable = restorable_atoms(read, &pages)?;
    let sources: HashSet<&str> = pages
        .iter()
        .filter(|p| restorable.contains(&p.id))
        .map(|p| p.source_id.as_str())
        .collect();
    let mut covered = 0_i64;
    for source in sources {
        let retired_by_live: HashSet<String> = source_live_lineage_views(read, source, "atom")?
            .into_iter()
            .filter(|generation| generation.state == "live")
            .flat_map(|generation| generation.items)
            .filter(|item| item.action == "retired")
            .map(|item| item.item_key)
            .collect();
        covered += i64::try_from(
            pages
                .iter()
                .filter(|p| p.source_id == source && restorable.contains(&p.id))
                .filter(|p| retired_by_live.contains(&p.slug))
                .count(),
        )
        .unwrap_or(i64::MAX);
    }
    Ok(covered)
}

impl Store {
    /// `countLedgerCoveredAtomRetirements(sourceIds)`.
    pub fn count_ledger_covered_atom_retirements(&self, source_ids: &[String]) -> Result<i64> {
        count_ledger_covered_atom_retirements_in(&*self.read()?, source_ids)
    }
}
