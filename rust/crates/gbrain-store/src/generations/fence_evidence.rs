//! The ledger and version reads of `src/core/generations/fence-evidence.ts` (#8819: whether a
//! page's `## Facts` fence ever held a fact row) over the rows of the parent module and the page
//! version records (`pages.rs`).
//!
//! Members: listRecordedFenceItemKeys, hasBodylessPageVersion and listFenceVersionBodies (the
//! read statements of `engine-sql/generation-fence-evidence.ts`). The fact row move of the same
//! file is `facts/kept_rows.rs`. These are internal evidence reads of one page, not caller page
//! reads, so they take no page read policy. They add no keys.
//!
//! The version reads find the page by its exact `(source_id, slug)` key, deleted or not, as the
//! SQL join on `pages` does, and read its `V page_id version` records.

use super::{GenerationKey, GenerationRecord, ItemRecord, RECORD, check_key, int8, item_key};
use crate::error::{INVALID_ARGUMENT, Result, StoreError};
use crate::kv::{KvRead, scan_prefix};
use crate::links::no_nul;
use crate::pages::{VersionRecord, read_page};
use crate::pg_input::no_nul_pg;
use crate::{Store, keys};
use serde_json::{Value, json};
use std::collections::BTreeSet;

/// The facts fence marker the version batch read looks for (`strpos(..., 'gbrain:facts:') > 0`).
const FACTS_MARKER: &str = "gbrain:facts:";

/// The version records of page `slug` of `source_id`, in id order; none when no page has the key.
pub(super) fn page_versions(
    read: &dyn KvRead,
    source_id: &str,
    slug: &str,
) -> Result<Vec<VersionRecord>> {
    let Some(page) = read_page(read, source_id, slug)? else {
        return Ok(Vec::new());
    };
    let mut rows = Vec::new();
    let mut failure = None;
    scan_prefix(read, &keys::version_prefix(page.id), false, &mut |_, v| {
        match serde_json::from_slice::<VersionRecord>(v) {
            Ok(row) => rows.push(row),
            Err(e) => failure = Some(StoreError::from(e)),
        }
        failure.is_none()
    })?;
    failure.map_or(Ok(rows), Err)
}

impl Store {
    /// `listRecordedFenceItemKeys(key, itemKeys)`: the keys of `item_keys` that an item of a
    /// generation of `key` in any state but `held` records with an action other than `retired`,
    /// as `{ item_key }`, each once, in key order (Postgres's `DISTINCT` gives no order).
    pub fn list_recorded_fence_item_keys(
        &self,
        key: &GenerationKey,
        item_keys: &[String],
    ) -> Result<Vec<Value>> {
        const OP: &str = "listRecordedFenceItemKeys";
        check_key(OP, key)?;
        for text in item_keys {
            no_nul(OP, &[("itemKeys", text.as_str())])?;
        }
        let wanted: BTreeSet<&str> = item_keys.iter().map(String::as_str).collect();
        let read = self.read()?;
        let mut generations = Vec::new();
        let mut failure = None;
        scan_prefix(
            &*read,
            &[keys::DERIVED_GENERATION, RECORD],
            false,
            &mut |_, v| {
                match serde_json::from_slice::<GenerationRecord>(v) {
                    Ok(record)
                        if record.source_id == key.source_id
                            && record.kind == key.kind
                            && record.owner_key == key.owner_key
                            && record.state != "held" =>
                    {
                        generations.push(record.id);
                    }
                    Ok(_) => {}
                    Err(e) => failure = Some(StoreError::from(e)),
                }
                failure.is_none()
            },
        )?;
        if let Some(e) = failure {
            return Err(e);
        }
        let mut found = BTreeSet::new();
        for id in generations {
            for wanted_key in &wanted {
                if let Some(bytes) = read.get(&item_key(id, wanted_key))? {
                    let record: ItemRecord = serde_json::from_slice(&bytes)?;
                    if record.action != "retired" {
                        found.insert(*wanted_key);
                    }
                }
            }
        }
        Ok(found
            .into_iter()
            .map(|found_key| json!({ "item_key": found_key }))
            .collect())
    }

    /// `hasBodylessPageVersion(sourceId, slug)`: whether a stored version of the page has a NULL
    /// `compiled_truth` (a segmented page's snapshot).
    pub fn has_bodyless_page_version(&self, source_id: &str, slug: &str) -> Result<bool> {
        no_nul(
            "hasBodylessPageVersion",
            &[("sourceId", source_id), ("slug", slug)],
        )?;
        let read = self.read()?;
        Ok(page_versions(&*read, source_id, slug)?
            .iter()
            .any(|row| row.compiled_truth.is_null()))
    }

    /// `readFenceOriginGone(sourceId, slug)`: whether the page at exactly that source and slug is deleted or does not
    /// exist (the SQL reads `pages` by `source_id = $1 AND slug = $2`, so no slug is folded and an empty source names
    /// no page).
    pub fn read_fence_origin_gone(&self, source_id: &str, slug: &str) -> Result<bool> {
        no_nul_pg(&[source_id, slug])?;
        let read = self.read()?;
        Ok(read_page(&*read, source_id, slug)?.is_none_or(|p| p.deleted_at_us.is_some()))
    }

    /// `readFenceHoldFiles(sourceIds, slugs)`: for each live page whose source is among `source_ids` and slug among
    /// `slugs`, `{ source_id, slug, database_only }`, `database_only` being a source path that is empty after the
    /// spaces around it are cut (`NULLIF(btrim(source_path), '') IS NULL`). One snapshot answers the whole list;
    /// the pages are looked up by exact key, in sorted source then slug order.
    pub fn read_fence_hold_files(&self, source_ids: &[String], slugs: &[String]) -> Result<Value> {
        no_nul_pg(
            &source_ids
                .iter()
                .chain(slugs)
                .map(String::as_str)
                .collect::<Vec<_>>(),
        )?;
        let read = self.read()?;
        let mut rows = Vec::new();
        for source_id in source_ids.iter().collect::<BTreeSet<_>>() {
            for slug in slugs.iter().collect::<BTreeSet<_>>() {
                let Some(page) = read_page(&*read, source_id, slug)? else {
                    continue;
                };
                if page.deleted_at_us.is_some() {
                    continue;
                }
                let database_only = page
                    .source_path
                    .as_deref()
                    .is_none_or(|path| path.trim_matches(' ').is_empty());
                rows.push(json!({
                    "source_id": source_id, "slug": slug, "database_only": database_only,
                }));
            }
        }
        Ok(Value::Array(rows))
    }

    /// `listFenceVersionBodies(sourceId, slug, before, limit)`: up to `limit` stored versions of
    /// the page with a body, below id `before` when given, whose body or timeline holds a facts
    /// fence marker, as `{ id, compiled_truth, timeline }`, newest first.
    pub fn list_fence_version_bodies(
        &self,
        source_id: &str,
        slug: &str,
        before: Option<f64>,
        limit: f64,
    ) -> Result<Vec<Value>> {
        const OP: &str = "listFenceVersionBodies";
        no_nul(OP, &[("sourceId", source_id), ("slug", slug)])?;
        let before = before.map(|id| int8(OP, "before", id)).transpose()?;
        let limit = int8(OP, "limit", limit)?;
        if limit < 0 {
            return Err(StoreError::new(
                INVALID_ARGUMENT,
                format!("{OP}: LIMIT must not be negative"),
            ));
        }
        let read = self.read()?;
        let mut rows: Vec<VersionRecord> = page_versions(&*read, source_id, slug)?
            .into_iter()
            .filter(|row| {
                let Some(body) = row.compiled_truth.as_deref() else {
                    return false;
                };
                before.is_none_or(|before| i64::try_from(row.id).is_ok_and(|id| id < before))
                    && (body.contains(FACTS_MARKER)
                        || row
                            .timeline
                            .as_deref()
                            .is_some_and(|timeline| timeline.contains(FACTS_MARKER)))
            })
            .collect();
        rows.sort_by_key(|row| std::cmp::Reverse(row.id));
        rows.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
        Ok(rows
            .iter()
            .map(|row| {
                json!({
                    "id": row.id,
                    "compiled_truth": row.compiled_truth.as_deref(),
                    "timeline": row.timeline.as_deref(),
                })
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generations::{ActivationInput, HeldInput, LedgerItemInput};
    use crate::test_support::store;

    fn key(owner: &str) -> GenerationKey {
        GenerationKey {
            source_id: "default".into(),
            kind: "fact_fence".into(),
            owner_key: owner.into(),
        }
    }

    fn item(item_key: &str, action: &str) -> LedgerItemInput {
        LedgerItemInput {
            item_key: item_key.into(),
            identity_hash: "id".into(),
            action: action.into(),
            preimage: None,
            preimage_bytes: None,
            pending: false,
        }
    }

    fn activate(store: &Store, owner: &str, live: Option<f64>, items: &[LedgerItemInput]) -> f64 {
        store
            .activate_generation_rows(
                &key(owner),
                live,
                &ActivationInput {
                    generation: if live.is_some() { 2.0 } else { 1.0 },
                    run_id: None,
                    operation_id: format!("op-{owner}-{live:?}"),
                    input_pin: None,
                    input_size: None,
                    completeness: "{}".into(),
                    set_hash: "h".into(),
                    restore_of: None,
                    activation_id: None,
                    locator: None,
                },
                items,
            )
            .unwrap() as f64
    }

    #[test]
    fn recorded_keys_skip_held_rows_retired_items_and_other_keys() {
        let store = store();
        let first = activate(
            &store,
            "page:a",
            None,
            &[item("r1", "published"), item("r2", "published")],
        );
        activate(
            &store,
            "page:a",
            Some(first),
            &[item("r2", "retired"), item("r3", "kept")],
        );
        activate(&store, "page:b", None, &[item("r4", "published")]);
        store
            .record_held_generation_row(
                &key("page:a"),
                &HeldInput {
                    hold_id: "hold".into(),
                    run_id: None,
                    input_pin: None,
                    input_size: None,
                    set_hash: "h".into(),
                    reason: "shrunk".into(),
                    context: "{}".into(),
                    proposal: None,
                    proposal_bytes: 0.0,
                },
            )
            .unwrap();
        let wanted: Vec<String> = ["r3", "r2", "r1", "r4", "r9"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let rows = store
            .list_recorded_fence_item_keys(&key("page:a"), &wanted)
            .unwrap();
        // r2 is retired by the live generation but published by the superseded one.
        assert_eq!(
            rows,
            vec![
                json!({ "item_key": "r1" }),
                json!({ "item_key": "r2" }),
                json!({ "item_key": "r3" }),
            ]
        );
    }

    #[test]
    fn version_reads_of_a_missing_page_are_empty_and_a_negative_limit_refuses() {
        let store = store();
        assert!(!store.has_bodyless_page_version("default", "nope").unwrap());
        assert!(
            store
                .list_fence_version_bodies("default", "nope", None, 50.0)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store
                .list_fence_version_bodies("default", "nope", None, -1.0)
                .unwrap_err()
                .code,
            INVALID_ARGUMENT
        );
    }

    fn put(store: &Store, slug: &str, source_path: Option<&str>) {
        let input = crate::pages::PageInput {
            page_type: "note".into(),
            title: slug.into(),
            compiled_truth: format!("body of {slug}"),
            source_path: source_path.map(str::to_string),
            ..crate::pages::PageInput::default()
        };
        store
            .put_page(slug, &input, &crate::pages::PutPageOptions::default())
            .unwrap();
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn origin_gone_reads_the_exact_page_and_hold_files_the_live_pages_by_exact_key() {
        let store = store();
        put(&store, "people/alice", Some("people/alice.md"));
        put(&store, "people/blank", Some(" \t "));
        put(&store, "people/spaced", Some("   "));
        put(&store, "people/none", None);
        put(&store, "people/gone", None);
        store.soft_delete_page("people/gone", None).unwrap();
        // A page, deleted or missing, is gone; a live page is not, whatever its origin; a slug is not folded.
        for (source, slug, gone) in [
            ("default", "people/alice", false),
            ("default", "people/gone", true),
            ("default", "People/Alice", true),
            ("default", "people/missing", true),
            ("", "people/alice", true),
            ("other", "people/alice", true),
        ] {
            assert_eq!(
                store.read_fence_origin_gone(source, slug).unwrap(),
                gone,
                "{source:?} {slug:?}"
            );
        }
        let rows = store
            .read_fence_hold_files(
                &strings(&["default", "", "other", "default"]),
                &strings(&[
                    "people/spaced",
                    "people/alice",
                    "People/Alice",
                    "people/blank",
                    "people/none",
                    "people/gone",
                    "people/alice",
                ]),
            )
            .unwrap();
        // Each live page once; `btrim` cuts spaces only, so a tab keeps `people/blank` file-backed.
        assert_eq!(
            rows,
            json!([
                { "source_id": "default", "slug": "people/alice", "database_only": false },
                { "source_id": "default", "slug": "people/blank", "database_only": false },
                { "source_id": "default", "slug": "people/none", "database_only": true },
                { "source_id": "default", "slug": "people/spaced", "database_only": true },
            ])
        );
        assert_eq!(
            store
                .read_fence_hold_files(&[], &strings(&["people/alice"]))
                .unwrap(),
            json!([])
        );
    }

    #[test]
    fn a_nul_byte_is_refused_as_postgres_refuses_it_even_with_nothing_to_match() {
        let store = store();
        let nul = "invalid byte sequence for encoding \"UTF8\": 0x00";
        for err in [
            store.read_fence_origin_gone("default", "a\0b").unwrap_err(),
            store.read_fence_origin_gone("de\0fault", "a").unwrap_err(),
            store
                .read_fence_hold_files(&strings(&["de\0fault"]), &[])
                .unwrap_err(),
            store
                .read_fence_hold_files(&[], &strings(&["a\0b"]))
                .unwrap_err(),
        ] {
            assert_eq!(
                (err.code, err.message.as_str()),
                ("invalid_byte_sequence", nul)
            );
        }
    }
}
