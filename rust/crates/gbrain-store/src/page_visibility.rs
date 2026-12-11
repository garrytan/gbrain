//! Page visibility guards: the reads a remote page write runs to learn whether the caller may see
//! the page it names and which of a list of pages the caller reads (the TypeScript
//! `engine-sql/page-visibility.ts`).
//!
//! Members: readPageHiddenFromCaller, readAnyPageHiddenFromCaller, readCallerPageAccess, readWriteVisibilityProbe, readPagePrivacyHidden,
//! readPrivateOnlySlugs (get_page's fuzzy candidates). The TypeScript member turns the
//! caller's rendered page policy into a [`PrivacyPolicy`] (or refuses), so both reads judge a page
//! with `page_hidden` (facts/privacy.rs): `entity_privacy` false is the member-access part alone.
//! A soft-deleted page still has its row, so `readPageHiddenFromCaller` judges it too, and
//! `readCallerPageAccess` names it with `readable` false.
//!
//! `readWriteVisibilityProbe` is the one read a remote page write opens its visibility check with:
//! whether any access member row holds the labelled-only grant (`access_members.rs` `any_labelled_only`: a
//! disabled or removed member counts, as in the statement),
//! whether a reader identity could open the page the empty-identity policy hides (none when no row
//! is hidden; else whether the row names readers or a folder rule is stamped on it), and whether
//! the page's source or any source is owner-only (`config ->> 'kind'` is `imessage`, or
//! `config ->> 'owner_only'` is `true`).
//!
//! Every page policy PGLite renders for a caller that is not the owner ends with the owner-only test
//! (`ownerOnlyAllowedSql`); `page_hidden` applies it in the form the policy names (owner_only.rs):
//! `fn` hides a page whose source or concept-provenance input is owner-only, `closed` hides every
//! page while any source is owner-only.
//!
//! Keys: this family adds none. It reads page records through `pages.rs` and source records
//! through `sources.rs`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

use crate::access_members::any_labelled_only;
use crate::error::StoreError;
use crate::facts::{
    OwnerOnlySources, PrivacyPolicy, page_hidden, page_hidden_with, privacy_allows, stamped_rules,
};
use crate::keys;
use crate::kv::{KvRead, for_each_prefix_paged};
use crate::owner_only::{any_owner_only, source_owner_only};
use crate::owner_only_marks::any_marked;
use crate::pages::{PageRecord, read_page, scope_sources};
use crate::{Result, Store};

/// One (source, slug) a caller asks about.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRef {
    pub source_id: String,
    pub slug: String,
}

/// One pair that names a page row, and whether its live row passes the policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CallerPageAccessRow {
    pub source_id: String,
    pub slug: String,
    pub readable: bool,
}

/// The answer of `readWriteVisibilityProbe`, in the SQL's column names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WriteVisibilityProbe {
    pub any_labelled: bool,
    pub identity_may_open: Option<bool>,
    pub owner_only_source: bool,
    pub owner_only_any: bool,
}

impl Store {
    /// `readWriteVisibilityProbe(sourceId, slug, { policy })`: the opening read of a remote page
    /// write's visibility check, where `policy` is the empty-identity page policy with privacy.
    pub fn read_write_visibility_probe(
        &self,
        source_id: &str,
        slug: &str,
        policy: &PrivacyPolicy,
    ) -> Result<WriteVisibilityProbe> {
        let read = self.read()?;
        // `gbrain_owner_only_lineage()` (v322): an owner-only source, or the one-way held flag a first mark sets.
        let owner_only_any = any_owner_only(&*read)? || any_marked(&*read)?;
        let identity_may_open = match read_page(&*read, source_id, slug)? {
            // `page_readers IS NOT NULL OR folder_rule_ids IS NOT NULL`.
            Some(page) if page_hidden(&*read, &page, policy)? => Some(
                page.frontmatter.contains_key("readable_by")
                    || !stamped_rules(&*read, &page)?.is_empty(),
            ),
            _ => None,
        };
        let owner_only_source = source_owner_only(&*read, source_id)?;
        Ok(WriteVisibilityProbe {
            any_labelled: any_labelled_only(&*read)?,
            identity_may_open,
            owner_only_source,
            owner_only_any,
        })
    }

    /// `readPageHiddenFromCaller(sourceId, slug, { policy })`: whether the page row (live or
    /// soft-deleted) fails `policy`. A missing page is not hidden.
    pub fn read_page_hidden_from_caller(
        &self,
        source_id: &str,
        slug: &str,
        policy: &PrivacyPolicy,
    ) -> Result<bool> {
        let read = self.read()?;
        match read_page(&*read, source_id, slug)? {
            Some(page) => page_hidden(&*read, &page, policy),
            None => Ok(false),
        }
    }

    /// `readAnyPageHiddenFromCaller(sourceId, { policy })`: whether any page row of the source
    /// (live or soft-deleted) fails `policy`, the predicate of `read_page_hidden_from_caller`.
    pub fn read_any_page_hidden_from_caller(
        &self,
        source_id: &str,
        policy: &PrivacyPolicy,
    ) -> Result<bool> {
        let read = self.read()?;
        any_page_hidden(&*read, source_id, policy)
    }

    /// `readPagePrivacyHidden(sourceId, slug, honorAliases)`: whether the live page fails the privacy part alone
    /// (`privacy_allows`); `None` when it has no live row.
    pub fn read_page_privacy_hidden(
        &self,
        source_id: &str,
        slug: &str,
        honor_aliases: bool,
    ) -> Result<Option<bool>> {
        let read = self.read()?;
        let live = read_page(&*read, source_id, slug)?.filter(|p| p.deleted_at_us.is_none());
        live.map(|page| privacy_allows(&*read, &page, honor_aliases).map(|ok| !ok))
            .transpose()
    }

    /// `readCallerPageAccess(pages, { policy })`: one row per distinct pair that names a page
    /// row, `readable` when the row is live and passes `policy`. Rows come in pair order
    /// (source, then slug, bytewise); PGLite sets no order.
    pub fn read_caller_page_access(
        &self,
        pages: &[PageRef],
        policy: &PrivacyPolicy,
    ) -> Result<Vec<CallerPageAccessRow>> {
        let read = self.read()?;
        let pairs: BTreeSet<(&str, &str)> = pages
            .iter()
            .map(|p| (p.source_id.as_str(), p.slug.as_str()))
            .collect();
        let mut rows = Vec::new();
        for (source_id, slug) in pairs {
            let Some(page) = read_page(&*read, source_id, slug)? else {
                continue;
            };
            let readable = page.deleted_at_us.is_none() && !page_hidden(&*read, &page, policy)?;
            rows.push(CallerPageAccessRow {
                source_id: source_id.to_owned(),
                slug: slug.to_owned(),
                readable,
            });
        }
        Ok(rows)
    }

    /// `readPrivateOnlySlugs(slugs, scope, { includeDeleted })`: each distinct slug among `slugs`
    /// that has at least one page row in the scope (live rows only unless `include_deleted`) and
    /// whose every such row fails `policy` (`page_hidden`), in byte order of the slug. The scope
    /// is the SQL's: `source_ids` when not empty, else `source_id` when not empty, else every
    /// source ([`scope_sources`]). PGLite sets no order.
    pub fn read_private_only_slugs(
        &self,
        slugs: &[String],
        source_id: Option<String>,
        source_ids: Option<Vec<String>>,
        include_deleted: bool,
        policy: &PrivacyPolicy,
    ) -> Result<Vec<String>> {
        let read = self.read()?;
        let mut sources = scope_sources(&*read, &source_id, &source_ids)?;
        sources.sort();
        sources.dedup();
        let wanted: BTreeSet<&str> = slugs.iter().map(String::as_str).collect();
        let mut out = Vec::new();
        for slug in wanted {
            let mut seen = false;
            let mut all_hidden = true;
            for source in &sources {
                let Some(page) = read_page(&*read, source, slug)? else {
                    continue;
                };
                if !include_deleted && page.deleted_at_us.is_some() {
                    continue;
                }
                seen = true;
                if !page_hidden(&*read, &page, policy)? {
                    all_hidden = false;
                    break;
                }
            }
            if seen && all_hidden {
                out.push(slug.to_owned());
            }
        }
        Ok(out)
    }
}

/// Page records [`any_page_hidden`] reads per scan; `page_hidden_with` reads the store between scans.
const ANY_HIDDEN_SCAN_PAGE: usize = 256;

/// The most page rows `readAnyPageHiddenFromCaller` judges (`ANY_HIDDEN_MAX_PAGES` of engine-sql/page-visibility.ts): a
/// source with more answers true without reading on, so the read is bounded and the caller runs its full check.
pub const ANY_HIDDEN_MAX_PAGES: usize = 1_000;

/// `readAnyPageHiddenFromCaller`: true when the source holds more than [`ANY_HIDDEN_MAX_PAGES`] page rows (live or
/// soft-deleted), else whether any of them fails `policy`. Walks the page records in key order, stops at the first hidden
/// one or at row `ANY_HIDDEN_MAX_PAGES + 1`, and reads the owner-only sources once: at most that many records are read
/// and decoded, whatever the source's size. No index names hideable pages, so a bound below the source's size answers
/// true rather than walk on.
pub(crate) fn any_page_hidden(
    read: &dyn KvRead,
    source_id: &str,
    policy: &PrivacyPolicy,
) -> Result<bool> {
    let owner_only = OwnerOnlySources::read(read)?;
    let mut prefix = keys::text(keys::PAGE, &[source_id]);
    prefix.push(0);
    let (mut seen, mut hidden) = (0usize, false);
    for_each_prefix_paged(read, &prefix, ANY_HIDDEN_SCAN_PAGE, &mut |_, value| {
        let page: PageRecord = serde_json::from_slice(value).map_err(StoreError::from)?;
        if page.source_id != source_id {
            return Ok(true);
        }
        seen += 1;
        hidden = seen > ANY_HIDDEN_MAX_PAGES || page_hidden_with(read, &page, policy, &owner_only)?;
        Ok(!hidden)
    })?;
    Ok(hidden)
}

#[cfg(test)]
#[path = "page_visibility_cost_tests.rs"]
mod cost_tests;
