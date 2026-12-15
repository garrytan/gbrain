//! `searchKeyword(query, opts)` on the addon: the keyword arm's statement
//! ([`Store::search_keyword_arm`], `keyword/arm.rs`) with `query` as both the match and the rank
//! query, over the live keyword index.
//!
//! Until store format 14 this was a separate BM25 search over its own word postings (`T`), which
//! every chunk write kept in step. Production keyword search never read it (the TypeScript
//! member calls `searchKeywordArm` and the other keyword members), so format 14 stops writing
//! those postings and its upgrade deletes them (`legacy_postings.rs`). The addon method stays, with
//! the arm's options and rows.

use crate::Store;
use crate::error::Result;
use serde_json::Value;

/// The options of `searchKeyword`: those of the keyword arm (`keyword::KeywordOptions`).
pub type SearchOptions = crate::keyword::KeywordOptions;

/// Whether `slug` falls under the hard-exclude entry `prefix`: a plain slug prefix, except that
/// `atoms/_` also hides a retired underscore folder at any depth under `atoms/`
/// (`atoms/topic/_retired/x`), as the TypeScript hard-exclude clause does.
pub(crate) fn slug_matches_hard_exclude(slug: &str, prefix: &str) -> bool {
    !prefix.is_empty()
        && (slug.starts_with(prefix)
            || (prefix == "atoms/_" && slug.starts_with("atoms/") && slug.contains("/_")))
}

/// How a page's embedding-budget ledger row holds it, for the ledger arm of `budgetRowAppliesFilter`
/// (`link_queries::retrieval_coverage`). The ledger is this domain's (`page_embedding_budget.rs`).
pub(crate) enum BudgetHold {
    /// No ledger row, or an `open` one: the row holds nothing.
    None,
    /// A held or capped row whose reason applies at any page size.
    AnySize,
    /// A held or capped row that applies only when the page's body is over the inline limit.
    OverInlineLimit,
}

/// The page's [`BudgetHold`] from its ledger record (`state`, `reason`).
pub(crate) fn embedding_budget_hold(
    read: &dyn crate::kv::KvRead,
    page_id: u64,
) -> Result<BudgetHold> {
    let Some((state, reason)) = crate::page_embedding_budget::read_state_reason(read, page_id)?
    else {
        return Ok(BudgetHold::None);
    };
    if state == "open" {
        return Ok(BudgetHold::None);
    }
    if matches!(
        reason.as_deref(),
        Some("archive_backfill" | "archive_open_day" | "call_import")
    ) {
        return Ok(BudgetHold::AnySize);
    }
    Ok(BudgetHold::OverInlineLimit)
}

impl Store {
    /// `searchKeyword(query, opts)`: exactly what `searchKeywordArm(query, query, opts)` answers.
    pub fn search_keyword(&self, query: &str, options: &SearchOptions) -> Result<Vec<Value>> {
        self.search_keyword_arm(query, query, options)
    }
}
