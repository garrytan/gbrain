//! The re-derive queue: the `needs_rederive` table of the PGLite engine (`src/core/facts/derivation-inputs.ts`).
//!
//! A purge that reaches a derived row through its recorded inputs (`derivation_inputs`, `derivation_inputs.rs`) hides
//! the row through its table's own inactive state and marks it here (`hideDerivedRows`). A marked row never surfaces on
//! a read that applies `rederiveHiddenSql` (`src/core/eligibility/sql.ts`): `projectionEligibleSql` for facts, takes and
//! timeline rows, `getVersions` and `pageAwaitsRederive` for pages. Those reads ask [`is_marked`].
//!
//! Member: `markNeedsRederive(table, ids, sourceId, requestId, reason, hiddenNow)` (`MARK_NEEDS_REDERIVE_SQL`).
//!
//! Keys, under `keys::DERIVED_GENERATION` (`h`) with the derivation inputs:
//! - `h 0x0C derived_table \0 derived_id -> RederiveRecord`, one row; the key is its primary key. No part may hold a
//!   NUL byte (Postgres `text` refuses one too).
//!
//! A source delete removes the rows whose `source_id` is the source (`ON DELETE CASCADE`); a row with no source stays.
//! A row filed under the deleted source for a row another source owns moves to that source instead, as
//! `deleteSourceRow` moves it before its delete (`rehomeNeedsRederiveSql`, `src/core/facts/purge-schema.ts`): releases
//! before #10924 filed a cross-source mark under the purged input's source.

use crate::env::is_uuid;
use crate::error::{CONSTRAINT_VIOLATION, Result, StoreError};
use crate::facts::FactRecord;
use crate::kv::{KvRead, KvWrite, collect_prefix};
use crate::links::no_nul;
use crate::pages::{read_page, read_page_by_id};
use crate::{Store, get_json, keys, put_json};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// The sub-byte of a `needs_rederive` row.
const REDERIVE: u8 = 0x0C;

/// One row of `needs_rederive`; the key holds `derived_table` and `derived_id`.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct RederiveRecord {
    #[serde(default)]
    source_id: Option<String>,
    #[serde(default)]
    request_id: Option<String>,
    reason: String,
    marked_at_us: i64,
}

/// `markNeedsRederive({ table, ids, sourceId, requestId, reason, hiddenNow })`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MarkRederiveArgs {
    pub table: String,
    pub ids: Vec<String>,
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    pub reason: String,
    pub hidden_now: Vec<String>,
}

fn row_key(table: &str, id: &str) -> Vec<u8> {
    let mut key = vec![keys::DERIVED_GENERATION, REDERIVE];
    key.extend_from_slice(table.as_bytes());
    key.push(0);
    key.extend_from_slice(id.as_bytes());
    key
}

/// `EXISTS (SELECT 1 FROM needs_rederive WHERE derived_table = table AND derived_id = id::text)`.
pub(crate) fn is_marked(read: &dyn KvRead, table: &str, id: u64) -> Result<bool> {
    Ok(read.get(&row_key(table, &id.to_string()))?.is_some())
}

pub(crate) fn page_marked(read: &dyn KvRead, page_id: u64) -> Result<bool> {
    is_marked(read, "pages", page_id)
}

pub(crate) fn fact_hidden_by_rederive(read: &dyn KvRead, row: &FactRecord) -> Result<bool> {
    if is_marked(read, "facts", row.id)? {
        return Ok(true);
    }
    for slug in [&row.source_markdown_slug, &row.entity_slug]
        .into_iter()
        .flatten()
    {
        if let Some(page) = read_page(read, &row.source_id, slug)?
            && page_marked(read, page.id)?
        {
            return Ok(true);
        }
    }
    for slug in crate::facts::privacy::fact_provenance_slugs(read, row)? {
        if let Some(page) = read_page(read, &row.source_id, &slug)?
            && page_marked(read, page.id)?
        {
            return Ok(true);
        }
    }
    for (table, input_id) in crate::generations::inputs_of(read, "facts", &row.id.to_string())? {
        if table == "pages"
            && !input_id.is_empty()
            && input_id.len() <= 18
            && input_id.bytes().all(|b| b.is_ascii_digit())
            && let Ok(page_id) = input_id.parse::<u64>()
            && page_marked(read, page_id)?
        {
            return Ok(true);
        }
    }
    for page in crate::facts::privacy::fact_derivation_input_pages(read, row.id)? {
        if page_marked(read, page.id)? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn take_hidden_by_rederive(
    read: &dyn KvRead,
    take_id: u64,
    page_id: u64,
) -> Result<bool> {
    Ok(is_marked(read, "takes", take_id)? || page_marked(read, page_id)?)
}

pub(crate) fn timeline_hidden_by_rederive(
    read: &dyn KvRead,
    entry_id: u64,
    page_id: u64,
    event_page_id: Option<u64>,
) -> Result<bool> {
    Ok(is_marked(read, "timeline_entries", entry_id)?
        || page_marked(read, page_id)?
        || match event_page_id {
            Some(id) => page_marked(read, id)?,
            None => false,
        })
}

/// `marked_at` of the `needs_rederive` row (`table`, `id`), in microseconds; `None` when the row is not there.
pub(crate) fn marked_at(read: &dyn KvRead, table: &str, id: u64) -> Result<Option<i64>> {
    Ok(get_json::<RederiveRecord>(read, &row_key(table, &id.to_string()))?.map(|r| r.marked_at_us))
}

/// `rederiveRowIdSql` (`src/core/facts/purge-schema.ts`): canonical non-negative signed 64-bit row id (`0..=i64::MAX`).
fn parse_row_id(id: &str) -> Option<u64> {
    id.parse::<i64>()
        .ok()
        .filter(|n| *n >= 0 && n.to_string() == id)
        .map(|n| n as u64)
}

/// `rederiveOwnerSql` (`src/core/facts/purge-schema.ts`): the source of the row a mark names. A page's and a fact's
/// is its own; a take's and a timeline row's is its page's. `None` when the row is gone, the table is another, or the
/// id is not a non-negative signed 64-bit row id.
fn owner_source(read: &dyn KvRead, table: &str, id: &str) -> Result<Option<String>> {
    let Some(row_id) = parse_row_id(id) else {
        return Ok(None);
    };
    let page_id = match table {
        "pages" => Some(row_id),
        "facts" => return Ok(crate::facts::read_fact(read, row_id)?.map(|f| f.source_id)),
        "takes" => crate::takes::read_take(read, row_id)?.map(|t| t.page_id),
        "timeline_entries" => crate::cli_reads::doctor_facts_trust::timeline_entries(read)?
            .into_iter()
            .find(|e| e.id == row_id)
            .map(|e| e.page_id),
        _ => None,
    };
    match page_id {
        Some(page_id) => Ok(read_page_by_id(read, page_id)?.map(|p| p.source_id)),
        None => Ok(None),
    }
}

/// `readMigrationRederiveState().marks`: every mark with the identity of the row it names (`copyMigrationNeedsRederive`).
/// Page, timeline and take ids are reassigned by a copy, so those marks carry the row's page, date and text, or the
/// take's page and `row_num`; a mark files under its row's own source (`COALESCE(owner_source_id, source_id)`).
pub(crate) fn migration_marks(read: &dyn KvRead) -> Result<Vec<serde_json::Value>> {
    use serde_json::{Value, json};
    let prefix = [keys::DERIVED_GENERATION, REDERIVE];
    let timeline = crate::cli_reads::doctor_facts_trust::timeline_entries(read)?;
    let mut out = Vec::new();
    for (key, value) in collect_prefix(read, &prefix, false, usize::MAX)? {
        let row: RederiveRecord = serde_json::from_slice(&value)?;
        let mut parts = key[prefix.len()..].splitn(2, |b| *b == 0);
        let (Some(Ok(table)), Some(Ok(id))) = (
            parts.next().map(std::str::from_utf8),
            parts.next().map(std::str::from_utf8),
        ) else {
            continue;
        };
        let row_id = parse_row_id(id);
        let owner = owner_source(read, table, id)?;
        let mut mark = json!({
            "derived_table": table, "derived_id": id,
            "source_id": owner.or(row.source_id.clone()),
            "request_id": row.request_id, "reason": row.reason,
            "marked_at": crate::telemetry::pg_timestamptz_text(row.marked_at_us),
            "page_slug": Value::Null, "page_source_id": Value::Null,
            "tl_page_slug": Value::Null, "tl_page_source_id": Value::Null,
            "tl_date": Value::Null, "tl_summary": Value::Null, "tl_source": Value::Null, "tl_detail": Value::Null,
            "take_page_slug": Value::Null, "take_page_source_id": Value::Null, "take_row_num": Value::Null,
            "take_claim": Value::Null, "take_kind": Value::Null, "take_holder": Value::Null,
            "take_weight": Value::Null, "take_since_date": Value::Null, "take_until_date": Value::Null,
            "take_source": Value::Null, "take_active": Value::Null,
        });
        let fields = mark.as_object_mut().expect("an object");
        match (table, row_id) {
            ("pages", Some(page_id)) => {
                if let Some(page) = read_page_by_id(read, page_id)? {
                    fields.insert("page_slug".into(), json!(page.slug));
                    fields.insert("page_source_id".into(), json!(page.source_id));
                }
            }
            ("timeline_entries", Some(entry_id)) => {
                if let Some(entry) = timeline.iter().find(|e| e.id == entry_id) {
                    if let Some(page) = read_page_by_id(read, entry.page_id)? {
                        fields.insert("tl_page_slug".into(), json!(page.slug));
                        fields.insert("tl_page_source_id".into(), json!(page.source_id));
                    }
                    fields.insert("tl_date".into(), json!(entry.date));
                    fields.insert("tl_summary".into(), json!(entry.summary));
                    fields.insert("tl_source".into(), json!(entry.source));
                    fields.insert("tl_detail".into(), json!(entry.detail));
                }
            }
            ("takes", Some(take_id)) => {
                if let Some(take) = crate::takes::read_take(read, take_id)? {
                    // `LEFT JOIN pages tp ON tp.id = t.page_id AND tp.deleted_at IS NULL`.
                    if let Some(page) = read_page_by_id(read, take.page_id)?
                        && page.deleted_at_us.is_none()
                    {
                        fields.insert("take_page_slug".into(), json!(page.slug));
                        fields.insert("take_page_source_id".into(), json!(page.source_id));
                    }
                    fields.insert("take_row_num".into(), json!(take.row_num));
                    fields.insert("take_claim".into(), json!(take.claim));
                    fields.insert("take_kind".into(), json!(take.kind));
                    fields.insert("take_holder".into(), json!(take.holder));
                    let weight = take.weight.to_string().parse::<f64>().unwrap_or(0.5);
                    fields.insert("take_weight".into(), json!(weight));
                    fields.insert("take_since_date".into(), json!(take.since_date));
                    fields.insert("take_until_date".into(), json!(take.until_date));
                    fields.insert("take_source".into(), json!(take.source));
                    fields.insert("take_active".into(), json!(take.active));
                }
            }
            _ => {}
        }
        out.push(mark);
    }
    Ok(out)
}

/// Removes the rows of a deleted source (`needs_rederive.source_id -> sources ON DELETE CASCADE`). A row whose
/// derived row belongs to another source moves to that source first (`rehomeNeedsRederiveSql`), so it stays.
pub(crate) fn remove_source_rows(tx: &mut dyn KvWrite, source_id: &str) -> Result<()> {
    let prefix = [keys::DERIVED_GENERATION, REDERIVE];
    for (key, value) in collect_prefix(&*tx, &prefix, false, usize::MAX)? {
        let mut row: RederiveRecord = serde_json::from_slice(&value)?;
        if row.source_id.as_deref() != Some(source_id) {
            continue;
        }
        let mut parts = key[prefix.len()..].splitn(2, |b| *b == 0);
        let owner = match (
            parts.next().map(std::str::from_utf8),
            parts.next().map(std::str::from_utf8),
        ) {
            (Some(Ok(table)), Some(Ok(id))) => owner_source(&*tx, table, id)?,
            _ => None,
        };
        match owner {
            Some(owner)
                if owner != source_id && crate::sources::read_source(&*tx, &owner)?.is_some() =>
            {
                row.source_id = Some(owner);
                put_json(tx, &key, &row)?;
            }
            _ => tx.delete(&key)?,
        }
    }
    Ok(())
}

/// `(SELECT p.deleted_at FROM pages p WHERE p.id::text = id)`: the page whose id reads as `id`, if any.
fn page_deleted_at(read: &dyn KvRead, id: &str) -> Result<Option<Option<i64>>> {
    let Ok(page_id) = id.parse::<u64>() else {
        return Ok(None);
    };
    if page_id.to_string() != id {
        return Ok(None);
    }
    Ok(read_page_by_id(read, page_id)?.map(|p| p.deleted_at_us))
}

impl Store {
    /// `pageAwaitsRederive(pageId)`: a page with this id exists and a purge marked it in `needs_rederive`.
    pub fn page_awaits_rederive(&self, page_id: i64) -> Result<bool> {
        let Ok(id) = u64::try_from(page_id) else {
            return Ok(false);
        };
        let read = self.read()?;
        Ok(read_page_by_id(&*read, id)?.is_some() && page_marked(&*read, id)?)
    }

    /// `markNeedsRederive`: `MARK_NEEDS_REDERIVE_SQL`. Each id is marked with the reason and request, under its row's own
    /// source (`COALESCE(rederiveOwnerSql, $3)`: the `sourceId` argument files only a row that is gone); a new mark's
    /// `marked_at` is the `deleted_at` of the page with that id when the id is in `hiddenNow` (the pages this transaction
    /// just hid), else now. On a row already marked, an id in `hiddenNow` takes the new moment; any other keeps a page's
    /// moment while the page is still deleted at it (`KEEP_HIDDEN_AT`), else is stamped now. An empty list writes
    /// nothing; an id named twice fails as `ON CONFLICT DO UPDATE` does.
    pub fn mark_needs_rederive(&self, a: &MarkRederiveArgs) -> Result<()> {
        const OP: &str = "markNeedsRederive";
        if a.ids.is_empty() {
            return Ok(());
        }
        no_nul(
            OP,
            &[("table", a.table.as_str()), ("reason", a.reason.as_str())],
        )?;
        for id in a.ids.iter().chain(&a.hidden_now) {
            no_nul(OP, &[("id", id.as_str())])?;
        }
        let request_id = match a.request_id.as_deref() {
            None => None,
            Some(text) if is_uuid(text) => Some(text.to_lowercase()),
            Some(text) => {
                return Err(StoreError::invalid(format!(
                    "{OP}: invalid input syntax for type uuid: \"{text}\""
                )));
            }
        };
        let mut seen = BTreeSet::new();
        if a.ids.iter().any(|id| !seen.insert(id.as_str())) {
            return Err(StoreError::new(
                CONSTRAINT_VIOLATION,
                "ON CONFLICT DO UPDATE command cannot affect row a second time",
            ));
        }
        let hidden: BTreeSet<&str> = a.hidden_now.iter().map(String::as_str).collect();
        let now = self.env.now_micros();
        self.write(|tx| {
            if let Some(source) = &a.source_id {
                no_nul(OP, &[("sourceId", source.as_str())])?;
            }
            for id in &a.ids {
                let fresh = if hidden.contains(id.as_str()) {
                    page_deleted_at(&*tx, id)?.flatten().unwrap_or(now)
                } else {
                    now
                };
                let key = row_key(&a.table, id);
                let old = get_json::<RederiveRecord>(&*tx, &key)?;
                let marked_at_us = match &old {
                    None => fresh,
                    Some(_) if hidden.contains(id.as_str()) => fresh,
                    Some(old) => {
                        let kept = a.table == "pages"
                            && page_deleted_at(&*tx, id)?.flatten() == Some(old.marked_at_us);
                        if kept { old.marked_at_us } else { now }
                    }
                };
                // `COALESCE(rederiveOwnerSql, $3)`: a row that exists is filed under its own source (#10924); the
                // argument only files a row that is gone or whose id is not a row id.
                let source_id = match owner_source(&*tx, &a.table, id)? {
                    Some(owner) => Some(owner),
                    None => a.source_id.clone(),
                };
                // The foreign key is checked on a row the statement inserts and on one whose source it changes.
                if source_id.is_some()
                    && old.as_ref().is_none_or(|o| o.source_id != source_id)
                    && let Some(source) = &source_id
                    && crate::sources::read_source(&*tx, source)?.is_none()
                {
                    return Err(StoreError::new(
                        CONSTRAINT_VIOLATION,
                        "insert or update on table \"needs_rederive\" violates foreign key constraint \"needs_rederive_source_id_fkey\"",
                    ));
                }
                // `ON CONFLICT ... DO UPDATE SET source_id, reason, request_id, marked_at`.
                let row = RederiveRecord {
                    source_id,
                    request_id: request_id.clone(),
                    reason: a.reason.clone(),
                    marked_at_us,
                };
                put_json(tx, &key, &row)?;
                if a.table == "takes"
                    && let Some(take_id) = parse_row_id(id)
                    && let Some(take) = crate::takes::read_take(&*tx, take_id)?
                {
                    crate::salience::clear_emotional_weight(tx, take.page_id)?;
                }
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::de::DeserializeOwned;
    use serde_json::{Value, json};

    fn input<T: DeserializeOwned>(value: Value) -> T {
        serde_json::from_value(value).unwrap()
    }

    fn page(store: &Store, slug: &str, source: &str) -> u64 {
        store
            .put_page(
                slug,
                &input(json!({"type": "note", "title": slug, "compiled_truth": "cedar drawers"})),
                &input(json!({"sourceId": source})),
            )
            .unwrap()["id"]
            .as_u64()
            .unwrap()
    }

    fn mark_row(store: &Store, table: &str, id: u64) {
        store
            .mark_needs_rederive(&MarkRederiveArgs {
                table: table.into(),
                ids: vec![id.to_string()],
                source_id: Some("default".into()),
                request_id: None,
                reason: "purged".into(),
                hidden_now: vec![],
            })
            .unwrap();
    }

    #[test]
    fn marked_page_is_absent_from_search_listing_links_and_chunks() {
        let store = crate::test_support::store();
        let marked = "notes/a";
        let visible = "notes/b";
        let id = page(&store, marked, "default");
        page(&store, visible, "default");
        store.set_config("embedding_dimensions", "2").unwrap();
        for (slug, vector) in [(marked, [1., 0.]), (visible, [0., 1.])] {
            store.upsert_chunks(slug, &[input(json!({
                "chunk_index": 0, "chunk_text": "cedar drawers", "chunk_source": "compiled_truth",
                "embedding": vector, "model": "example-model",
            }))], &input(json!({"seal": true}))).unwrap();
        }
        store
            .add_link(marked, visible, &Default::default())
            .unwrap();
        assert_eq!(
            store.get_links(marked, &Default::default()).unwrap().len(),
            1
        );
        let snapshot = store.read().unwrap();
        assert!(!page_marked(&*snapshot, id).unwrap());
        mark_row(&store, "pages", id);
        assert!(!page_marked(&*snapshot, id).unwrap());
        assert!(store.page_awaits_rederive(id as i64).unwrap());
        let keyword = input(json!({"limit": 1}));
        for rows in [
            store
                .search_keyword_pages("cedar drawers", &keyword)
                .unwrap(),
            store
                .search_keyword_chunks("cedar drawers", &keyword)
                .unwrap(),
            store
                .search_vector(&[1., 0.], &input(json!({"limit": 1})))
                .unwrap(),
            store.list_pages(&Default::default()).unwrap(),
            store
                .list_pages(&input(json!({"sort": "slug", "limit": 1})))
                .unwrap(),
        ] {
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["slug"], visible);
        }
        let found = store
            .find_pages(&input(
                json!({"pattern": {"kind": "prefix", "like": "notes/%"}, "limit": 1}),
            ))
            .unwrap();
        assert_eq!(found["total"], 1);
        assert_eq!(found["rows"][0]["slug"], visible);
        assert!(
            store
                .get_links(marked, &Default::default())
                .unwrap()
                .is_empty()
        );
        assert!(
            store
                .get_backlinks(visible, &Default::default())
                .unwrap()
                .is_empty()
        );
        // The engine migration's copy asks for the marked page's links anyway (`includeRederiveHidden`): the mark travels with it.
        let copy = input(json!({"sourceId": "default", "includeRederiveHidden": true}));
        let copied = store.get_links(marked, &copy).unwrap();
        assert_eq!(copied.len(), 1);
        assert_eq!(copied[0]["to_slug"], visible);
        assert!(
            store.get_backlinks(visible, &copy).unwrap().is_empty(),
            "the option reaches getLinks only"
        );
        let marked_page = store
            .get_chunk_page(marked, &input(json!({"fromIndex": 0, "limit": 10})))
            .unwrap();
        assert!(marked_page["chunks"].as_array().unwrap().is_empty());
        assert_eq!(marked_page["total_chunks"], 0);
        let visible_page = store
            .get_chunk_page(visible, &input(json!({"fromIndex": 0, "limit": 10})))
            .unwrap();
        assert_eq!(visible_page["chunks"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn fact_reads_hide_direct_marks_and_either_parent_in_the_facts_own_source() {
        let store = crate::test_support::store();
        let slug = "notes/marked";
        store
            .upsert_source(&input(json!({"id":"fixture-a","config":{}})))
            .unwrap();
        let id = page(&store, slug, "default");
        page(&store, slug, "fixture-a");
        let inserted = store
            .insert_facts(&input(json!({"sourceId":"default","rows":[
                {"fact":"visible", "source":"fixture"},
                {"fact":"entity", "source":"fixture","entity_slug":slug},
                {"fact":"provenance", "source":"fixture","source_markdown_slug":slug,
                 "entity_slug":"notes/subject","dimension":"status","value":"withheld"},
                {"fact":"direct", "source":"fixture"}
            ]})))
            .unwrap();
        store.insert_facts(&input(json!({"sourceId":"fixture-a","rows":[
            {"fact":"other source","source":"fixture","entity_slug":slug,"source_markdown_slug":slug}
        ]}))).unwrap();
        mark_row(&store, "pages", id);
        mark_row(&store, "facts", inserted["ids"][3].as_u64().unwrap());
        for (source, expected) in [("default", "visible"), ("fixture-a", "other source")] {
            let rows = store
                .list_facts_by_entity(&input(json!({"sourceId":source,"limit":1})))
                .unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["fact"], expected);
        }
        let query = input(json!({"entitySlug":"notes/subject","sourceIds":["default"]}));
        assert!(store.get_ontology(&query).unwrap().is_empty());
        assert!(
            store
                .discover_ontology_dimensions(&query)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn take_lists_hide_direct_and_parent_marks_without_read_eligibility() {
        let store = crate::test_support::store();
        let visible = page(&store, "notes/visible", "default");
        let marked = page(&store, "notes/marked", "default");
        for (page_id, row_num, claim) in [
            (visible, 1, "cedar visible"),
            (visible, 2, "cedar direct"),
            (marked, 1, "cedar parent"),
        ] {
            store
                .add_takes_batch(&[input(json!({
                    "page_id": page_id, "row_num": row_num, "claim": claim,
                    "kind": "take", "holder":"world", "weight":0.5, "active":true,
                }))])
                .unwrap();
        }
        let direct = store.find_take_id(visible as i64, 2).unwrap().unwrap();
        mark_row(&store, "pages", marked);
        mark_row(&store, "takes", direct);
        for rows in [
            store.list_takes(&input(json!({"limit":1}))).unwrap(),
            store
                .search_takes(&input(json!({"query":"cedar"})))
                .unwrap(),
            store
                .list_active_takes_for_pages(&input(json!({"page_ids":[visible, marked]})))
                .unwrap(),
        ] {
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["claim"], "cedar visible");
        }
    }

    #[test]
    fn timeline_hides_direct_depth_and_event_marks_on_all_three_reads() {
        let store = crate::test_support::store();
        let visible = "notes/visible";
        let marked = "notes/marked";
        page(&store, visible, "default");
        let id = page(&store, marked, "default");
        let date = "2026-01-01";
        for (slug, summary) in [(visible, "direct"), (marked, "depth"), (visible, "visible")] {
            store
                .add_timeline_entry(
                    slug,
                    &input(json!({"date":date,"summary":summary})),
                    &Default::default(),
                )
                .unwrap();
        }
        store
            .upsert_event_projection(&input(
                json!({"depthSlug":visible,"eventSlug":marked,"date":date,"summary":"event"}),
            ))
            .unwrap();
        let direct = store
            .read_newest_timeline_entry_id("default", visible, date, "direct")
            .unwrap()
            .unwrap();
        mark_row(&store, "pages", id);
        mark_row(&store, "timeline_entries", direct);
        for rows in [
            store.get_timeline(visible, &Default::default()).unwrap(),
            store.get_since(date, &input(json!({"limit":1}))).unwrap(),
            store
                .get_timeline_for_date(date, &Default::default())
                .unwrap(),
        ] {
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["summary"], "visible");
        }
        assert!(
            store
                .get_timeline(marked, &Default::default())
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn raw_data_of_a_marked_page_reads_only_with_include_deleted() {
        let store = crate::test_support::store();
        let slug = "notes/marked";
        let id = page(&store, slug, "default");
        store
            .put_raw_data(
                slug,
                Some("provider-example"),
                Some(r#"{"payload":"cedar"}"#),
                None,
            )
            .unwrap();
        let live = crate::raw_files::RawDataScope::default();
        assert_eq!(store.get_raw_data(slug, None, &live).unwrap().len(), 1);
        mark_row(&store, "pages", id);
        assert!(store.get_raw_data(slug, None, &live).unwrap().is_empty());
        let copied = store
            .get_raw_data(slug, None, &input(json!({"includeDeleted": true})))
            .unwrap();
        assert_eq!(copied.len(), 1);
        assert_eq!(copied[0]["source"], "provider-example");
    }

    #[test]
    fn a_directly_marked_take_adds_nothing_to_salience() {
        let store = crate::test_support::store();
        let slug = "notes/visible";
        let id = page(&store, slug, "default");
        for (row_num, weight) in [(1, 0.5), (2, 0.25)] {
            store
                .add_takes_batch(&[input(json!({
                    "page_id": id, "row_num": row_num, "claim": format!("cedar claim {row_num}"),
                    "kind": "take", "holder": "world", "weight": weight, "active": true,
                }))])
                .unwrap();
        }
        let recent = || {
            store
                .get_recent_salience(&input(json!({
                    "boundary_ms": 0.0, "limit": 5,
                    "recency": {"fallback_halflife_days": 1, "fallback_coefficient": 1},
                })))
                .unwrap()
                .remove(0)
        };
        let score = || {
            store
                .get_salience_scores(&input(
                    json!({"refs": [{"slug": slug, "source_id": "default"}]}),
                ))
                .unwrap()[0]["score"]
                .as_f64()
                .unwrap()
        };
        store
            .set_emotional_weight_batch(&[input(json!({
                "slug": slug, "source_id": "default", "weight": 0.18,
            }))])
            .unwrap();
        assert_eq!(recent()["take_count"], 2);
        assert_eq!(
            store
                .batch_load_emotional_inputs(Some(&[slug.to_string()]))
                .unwrap()[0]["takes"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        mark_row(
            &store,
            "takes",
            store.find_take_id(id as i64, 2).unwrap().unwrap(),
        );
        // Marking a take immediately clears cached emotional_weight and excludes it from recomputation inputs.
        assert_eq!(recent()["emotional_weight"], 0.0);
        assert_eq!(recent()["take_count"], 1);
        assert_eq!(recent()["take_avg_weight"], 0.5);
        assert!((score() - 2f64.ln()).abs() < 1e-9);
        assert_eq!(
            store
                .batch_load_emotional_inputs(Some(&[slug.to_string()]))
                .unwrap()[0]["takes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        mark_row(
            &store,
            "takes",
            store.find_take_id(id as i64, 1).unwrap().unwrap(),
        );
        assert_eq!(recent()["emotional_weight"], 0.0);
        assert_eq!(recent()["take_count"], 0);
        assert_eq!(recent()["take_avg_weight"], 0.0);
        assert_eq!(score(), 0.0);
        // Even if an in-flight recomputation writes stale weight back after the mark commits, reads stay 0.
        store
            .set_emotional_weight_batch(&[input(json!({
                "slug": slug, "source_id": "default", "weight": 0.18,
            }))])
            .unwrap();
        assert_eq!(recent()["emotional_weight"], 0.0);
        assert_eq!(score(), 0.0);
        let read = store.read().unwrap();
        let page_view = crate::pages::read_page(&*read, "default", slug)
            .unwrap()
            .unwrap()
            .to_page_with_columns(&*read)
            .unwrap();
        assert!(page_view.get("emotional_weight").is_none());
        assert!(page_view.get("salience_touched_at").is_none());
        assert!(
            store
                .batch_load_emotional_inputs(Some(&[slug.to_string()]))
                .unwrap()[0]["takes"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn a_source_delete_rehomes_a_mark_filed_under_it_for_another_sources_row() {
        let store = crate::test_support::store();
        store
            .upsert_source(&input(json!({"id": "fixture-a", "config": {}})))
            .unwrap();
        let slug = "synthesis/derived";
        let derived = page(&store, slug, "default");
        let own = page(&store, "notes/input", "fixture-a");
        store
            .add_takes_batch(&[input(json!({
                "page_id": derived, "row_num": 1, "claim": "cedar take",
                "kind": "take", "holder": "world", "weight": 0.5, "active": true,
            }))])
            .unwrap();
        let take = store.find_take_id(derived as i64, 1).unwrap().unwrap();
        store
            .add_timeline_entry(
                slug,
                &input(json!({"date": "2026-01-01", "summary": "cedar row"})),
                &Default::default(),
            )
            .unwrap();
        let entry = store
            .read_newest_timeline_entry_id("default", slug, "2026-01-01", "cedar row")
            .unwrap()
            .unwrap();
        let fact = store
            .insert_facts(&input(json!({"sourceId": "default", "rows": [
                {"fact": "cedar fact", "source": "fixture"}
            ]})))
            .unwrap()["ids"][0]
            .as_u64()
            .unwrap();
        let kept = [
            ("pages", derived.to_string()),
            ("takes", take.to_string()),
            ("timeline_entries", entry.to_string()),
            ("facts", fact.to_string()),
        ];
        assert_eq!(parse_row_id("0"), Some(0));
        assert_eq!(
            parse_row_id("1000000000000000000"),
            Some(1_000_000_000_000_000_000)
        );
        assert_eq!(parse_row_id("9223372036854775807"), Some(i64::MAX as u64));
        assert_eq!(parse_row_id("9223372036854775808"), None);
        assert_eq!(parse_row_id("007"), None);
        assert_eq!(parse_row_id("+1"), None);
        assert_eq!(parse_row_id("-1"), None);
        let removed = [
            ("pages", own.to_string()),
            ("pages", "not-a-row-id".to_string()),
            ("facts", "9223372036854775808".to_string()),
        ];
        // Every mark is filed under fixture-a, as releases before #10924 filed a cross-source mark. The mark member now
        // files a row that exists under its own source, so the legacy rows are written as stored.
        store
            .write(|tx| {
                for (table, id) in kept.iter().chain(&removed) {
                    let row = RederiveRecord {
                        source_id: Some("fixture-a".into()),
                        request_id: None,
                        reason: "purged".into(),
                        marked_at_us: 1,
                    };
                    put_json(tx, &row_key(table, id), &row)?;
                }
                Ok(())
            })
            .unwrap();
        store
            .write(|tx| crate::cascade::remove_source_rows(tx, "fixture-a"))
            .unwrap();
        let read = store.read().unwrap();
        let source_of = |table: &str, id: &str| {
            get_json::<RederiveRecord>(&*read, &row_key(table, id))
                .unwrap()
                .map(|row| row.source_id)
        };
        for (table, id) in &kept {
            assert_eq!(
                source_of(table, id),
                Some(Some("default".to_string())),
                "{table}"
            );
        }
        for (table, id) in &removed {
            assert_eq!(source_of(table, id), None, "{table} {id}");
        }
        assert!(store.page_awaits_rederive(derived as i64).unwrap());
    }

    fn mark(store: &Store, source: Option<&str>, ids: &[&str], hidden: &[&str]) -> Result<()> {
        let args: MarkRederiveArgs = serde_json::from_value(json!({
            "table": "facts", "ids": ids, "sourceId": source, "requestId": null, "reason": "purged", "hiddenNow": hidden,
        }))
        .unwrap();
        store.mark_needs_rederive(&args)
    }

    #[test]
    fn a_mark_names_each_row_once_and_a_source_delete_removes_its_rows() {
        let store = crate::test_support::store();
        let source: crate::sources::SourceInput =
            serde_json::from_value(json!({ "id": "side", "config": {} })).unwrap();
        store.upsert_source(&source).unwrap();
        mark(&store, Some("default"), &["1", "2"], &[]).unwrap();
        mark(&store, Some("side"), &["3"], &[]).unwrap();
        mark(&store, None, &[], &[]).unwrap();
        let marked = |id: u64| is_marked(&*store.read().unwrap(), "facts", id).unwrap();
        assert!(marked(1) && marked(2) && marked(3) && !marked(4));
        let twice = mark(&store, Some("default"), &["5", "5"], &[]).unwrap_err();
        assert!(
            twice
                .to_string()
                .contains("cannot affect row a second time"),
            "{twice}"
        );
        assert!(!marked(5), "a refused mark writes nothing");
        let unknown = mark(&store, Some("no-such-source"), &["6"], &[]).unwrap_err();
        assert!(
            unknown
                .to_string()
                .contains("needs_rederive_source_id_fkey"),
            "{unknown}"
        );
        // A row already queued moves to the source the mark names (`DO UPDATE SET source_id`), so an unknown one is refused
        // and the row stays where it was; a mark that keeps its source reads no source.
        let moved = mark(&store, Some("no-such-source"), &["1"], &[]).unwrap_err();
        assert!(
            moved.to_string().contains("needs_rederive_source_id_fkey"),
            "{moved}"
        );
        mark(&store, Some("default"), &["1"], &[]).unwrap();
        store
            .write(|tx| crate::cascade::remove_source_rows(tx, "side"))
            .unwrap();
        assert!(marked(1) && !marked(3));
    }
}
