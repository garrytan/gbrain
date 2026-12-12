//! The page-write reads that belong to no other family: a source's state as a write reads it, the
//! path attach of `sources add` (`attachSourcePath`), and the pages whose readers name a member or
//! a group (`listPagesNamingReader`, the `access member remove` and `access group remove` previews).
//! PGLite and Postgres run the SQL in `src/core/engine-sql/write-misc.ts`; this answers the same
//! question from the store's records. The link endpoint read is `link_queries`.
//!
//! What the store does not keep, and what the TypeScript members answer for it, is in
//! rust/docs/store/write_misc.md (shared skillpacks, chronicle state, access members and memory
//! proposals have no records here).
//!
//! Keys: none of its own. It reads the source and page records, and the path attach rewrites one.

use crate::cli_reads::pg_text::fm_text;
use crate::error::{CONSTRAINT_VIOLATION, Result, StoreError};
use crate::facts::privacy::access_readers;
use crate::links::no_nul;
use crate::pages::all_pages;
use crate::sources::{all_sources, read_source, source_key};
use crate::{Store, put_json};
use serde::Serialize;
use serde_json::{Map, Value};

/// A source as a write reads it (`SourceStateRow` of `src/core/engine-sql/write-misc.ts`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourceStateRow {
    pub incarnation: String,
    pub archived: bool,
    pub local_path: Option<String>,
    pub config: Map<String, Value>,
}

/// Page admission's source row and its guest row (`AdmissionSourceRow` of
/// `src/core/engine-sql/write-misc.ts`): `kind` and `role` are `config->>'kind'` and
/// `config->>'role'`. The store has no row-level security, so `guest_sources_hidden` is false.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AdmissionSourceRow {
    pub incarnation: String,
    pub archived: bool,
    pub local_path: Option<String>,
    pub kind: Option<String>,
    pub role: Option<String>,
    pub guest_writers: Option<Vec<String>>,
    pub guest_trust_ceiling: Option<String>,
    pub guest_sources_hidden: bool,
}

/// A page by slug and source (`PageNamingReaderRow` of `src/core/engine-sql/access-control.ts`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PageNamingReaderRow {
    pub slug: String,
    pub source_id: String,
}

impl Store {
    /// The pages in every source whose normalized readers (`gbrain_access_readers`, the
    /// `page_readers` column) name exactly `principal`, by (source, slug), at most `limit`. A
    /// soft-deleted page counts, as in the SQL (`FROM pages` with no deleted filter); a page with
    /// no `readable_by` key or an invalid one (`!nobody`) names no member or group. `live_only` leaves
    /// the soft-deleted pages out (`deleted_at IS NULL`, the `member disable` check).
    pub fn list_pages_naming_reader(
        &self,
        principal: &str,
        limit: u32,
        live_only: bool,
    ) -> Result<Vec<PageNamingReaderRow>> {
        let read = self.read()?;
        let mut rows: Vec<PageNamingReaderRow> = all_pages(&*read)?
            .into_iter()
            .filter(|p| {
                (!live_only || p.deleted_at_us.is_none())
                    && access_readers(&p.frontmatter)
                        .is_some_and(|r| r.iter().any(|x| x == principal))
            })
            .map(|p| PageNamingReaderRow {
                slug: p.slug,
                source_id: p.source_id,
            })
            .collect();
        rows.sort_by(|a, b| (&a.source_id, &a.slug).cmp(&(&b.source_id, &b.slug)));
        rows.truncate(limit as usize);
        Ok(rows)
    }

    /// `hasSynopsisFrontmatterOverride()`: whether a live markdown page of the `default` source, which is not archived,
    /// carries `contextual_retrieval: per_chunk_synopsis` in its frontmatter. The store keeps no
    /// `trust_frontmatter_overrides` (it reads as false, as `sources.rs` says), so the SQL's other arm, a source that
    /// trusts its pages' overrides, never holds here. `frontmatter @> '{"contextual_retrieval":"per_chunk_synopsis"}'`
    /// is string equality on that key.
    pub fn has_synopsis_frontmatter_override(&self) -> Result<bool> {
        let read = self.read()?;
        if read_source(&*read, "default")?.is_some_and(|source| source.archived) {
            return Ok(false);
        }
        Ok(all_pages(&*read)?.iter().any(|p| {
            p.source_id == "default"
                && p.deleted_at_us.is_none()
                && p.page_kind == "markdown"
                && p.frontmatter
                    .get("contextual_retrieval")
                    .and_then(Value::as_str)
                    == Some("per_chunk_synopsis")
        }))
    }

    /// The source's incarnation, archived flag, local path and config, or `None` for an unknown id.
    /// The SQL engines can hold the row FOR SHARE; the store runs one write transaction at a time,
    /// so no lock is needed and the TypeScript member drops the option.
    pub fn read_source_state(&self, source_id: &str) -> Result<Option<SourceStateRow>> {
        let read = self.read()?;
        Ok(read_source(&*read, source_id)?.map(|r| SourceStateRow {
            incarnation: r.incarnation,
            archived: r.archived,
            local_path: r.local_path,
            config: r.config.into_inner(),
        }))
    }

    /// Page admission's source read (`readAdmissionSource`): the source row with, from the same
    /// snapshot, its guest row's writers and trust ceiling (null without a guest row, as the SQL's
    /// LEFT JOIN answers for a config-only guest). `None` for an unknown id.
    pub fn read_admission_source(&self, source_id: &str) -> Result<Option<AdmissionSourceRow>> {
        no_nul("readAdmissionSource", &[("sourceId", source_id)])?;
        let read = self.read()?;
        let Some(source) = read_source(&*read, source_id)? else {
            return Ok(None);
        };
        let guest = crate::guest_sources::read_guest_row(&*read, source_id)?;
        Ok(Some(AdmissionSourceRow {
            kind: fm_text(&source.config, "kind"),
            role: fm_text(&source.config, "role"),
            incarnation: source.incarnation,
            archived: source.archived,
            local_path: source.local_path,
            guest_trust_ceiling: guest.as_ref().map(|g| g.trust_ceiling.clone()),
            guest_writers: guest.map(|g| g.writers),
            guest_sources_hidden: false,
        }))
    }

    /// Attaches a working tree to an existing source (`sources add --path` on a path-less row):
    /// sets `local_path`, replaces the name when `name` is given, and sets `config.federated` when
    /// `federated` is given. Every other field and config key is kept. Returns whether the source
    /// exists; an unknown id changes nothing. A name another source has refuses `constraint_violation` and writes
    /// nothing, as the unique name index fails the SQL UPDATE. Mirrors `attachSourcePath`.
    pub fn attach_source_path(
        &self,
        source_id: &str,
        local_path: &str,
        name: Option<&str>,
        federated: Option<bool>,
    ) -> Result<bool> {
        self.write(|tx| {
            let Some(mut record) = read_source(&*tx, source_id)? else {
                return Ok(false);
            };
            crate::guest_sources::refuse_local_path_on_guest(&*tx, source_id)?;
            if let Some(name) = name {
                // The unique name index fails the SQL UPDATE when another source has the name, and the failure rolls
                // the whole statement back, the sources trigger's hold with it: refuse before anything is written.
                if all_sources(&*tx)?
                    .iter()
                    .any(|s| s.id != source_id && s.name.as_deref() == Some(name))
                {
                    return Err(StoreError::new(
                        CONSTRAINT_VIOLATION,
                        format!("a source named \"{name}\" already exists"),
                    ));
                }
                record.name = Some(name.to_owned());
            }
            record.local_path = Some(local_path.to_owned());
            if let Some(federated) = federated {
                record
                    .config
                    .insert("federated".into(), Value::Bool(federated));
            }
            // `attachSourcePath` names `config` in its SET list even with no federated flag, so the sources trigger
            // (`UPDATE OF config`) runs on every attach and holds when the config is owner-only.
            if crate::owner_only::owner_only_config(&record.config) {
                crate::owner_only_marks::hold(tx)?;
            }
            put_json(tx, &source_key(source_id), &record)?;
            Ok(true)
        })
    }
}
