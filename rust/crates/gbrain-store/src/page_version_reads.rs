//! Two page reads of the trust page handlers (`src/core/trust/page-handlers.ts`), as the members of
//! `src/core/engine-sql/part7b-72.ts` run them.
//!
//! - `readPageVersion(versionId, pageId)`: `SELECT * FROM page_versions WHERE id = $1 AND page_id = $2`.
//! - `readProposalTargetRevision(proposalId)`: `SELECT p.knowledge_revision::text FROM trust_proposals t
//!   JOIN pages p ON p.id = t.target_id WHERE t.id = $1 AND t.target_table = 'pages'`.
//!
//! Each reads records the page, version and proposal families already keep; nothing here writes.

use crate::env::iso;
use crate::error::Result;
use crate::pages::{VersionRecord, read_page_by_id};
use crate::trust::TrustTier;
use crate::{Store, get_json, keys};
use serde_json::{Value, json};

impl VersionRecord {
    /// The row `SELECT *` reads from `page_versions`, every column in the table's order. A column
    /// the record does not set reads as the table leaves it: `body_storage` `inline`, `trust_tier`
    /// `unknown`, `content_hash` NULL on an inline snapshot, `successor_pruned` NULL until a prune marks it.
    fn to_select_star_row(&self) -> Value {
        let written = self.receipt.written.clone();
        let archived = self.receipt.archived.clone();
        json!({
            "id": self.id,
            "page_id": self.page_id,
            "compiled_truth": self.compiled_truth,
            "frontmatter": crate::jsonb::order_map((*self.frontmatter).clone()),
            "snapshot_at": iso(self.snapshot_at_us),
            "knowledge_revision": self.knowledge_revision,
            "timeline": self.timeline,
            "title": self.title,
            "type": self.page_type,
            "tags": self.tags,
            "is_deleted": self.is_deleted,
            "source_path": self.source_path,
            "write_request_id": written.request_id,
            "write_principal_kind": written.principal_kind,
            "write_principal_id": written.principal_id,
            "archived_write_request_id": archived.request_id,
            "archived_principal_kind": archived.principal_kind,
            "archived_principal_id": archived.principal_id,
            "trust_tier": TrustTier::stored(self.trust_tier.as_deref()).as_str(),
            "write_origin": self.write_origin.clone().map(crate::jsonb::order),
            "body_storage": self.body_storage.as_deref().unwrap_or("inline"),
            "body_generation": self.body_generation,
            "body_bytes": self.body_bytes,
            // Only a segmented snapshot copies the page's hash; an inline one leaves the column NULL.
            "content_hash": self
                .body_storage
                .as_deref()
                .filter(|storage| *storage == "segmented")
                .and(self.content_hash.as_ref()),
            "change_reason": self.change_reason,
            "successor_pruned": self.successor_pruned.then_some(true),
        })
    }
}

impl Store {
    /// `readPageVersion(versionId, pageId)`: the version row when it belongs to the page, none
    /// otherwise. A negative id matches nothing.
    pub fn read_page_version(&self, version_id: i64, page_id: i64) -> Result<Option<Value>> {
        let (Ok(version), Ok(page)) = (u64::try_from(version_id), u64::try_from(page_id)) else {
            return Ok(None);
        };
        let row: Option<VersionRecord> = get_json(&*self.read()?, &keys::version(page, version))?;
        Ok(row
            .filter(|v| v.id == version && v.page_id == page)
            .map(|v| v.to_select_star_row()))
    }

    /// `readProposalTargetRevision(proposalId)`: the `knowledge_revision` of the page a proposal
    /// targets (a soft-deleted page too); none when the proposal is missing, targets another
    /// table, or its page is gone.
    pub fn read_proposal_target_revision(&self, proposal_id: i64) -> Result<Option<String>> {
        let read = self.read()?;
        let Some((table, target)) = crate::trust::proposals::target_of(&*read, proposal_id)? else {
            return Ok(None);
        };
        if table != "pages" {
            return Ok(None);
        }
        let Ok(page_id) = u64::try_from(target) else {
            return Ok(None);
        };
        Ok(read_page_by_id(&*read, page_id)?.map(|page| page.knowledge_revision))
    }
}
