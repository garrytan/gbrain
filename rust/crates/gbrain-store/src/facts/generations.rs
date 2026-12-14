//! `listUnwithdrawnFacts` over the derived generation ledger: the `derived_generations` and
//! `derived_generation_items` tables (src/core/generations).
//!
//! The ledger is the one `generations.rs` keeps (`h 0x01 id` for a row, `h 0x03 id item_key` for
//! its items) and its typed members write (`activateGenerationRows`, `recordHeldGenerationRow`, the
//! fence publish's `activateGeneration` and `recordHeld` in generations/publish.ts). This module
//! only reads it, through `generations::source_generation_views`.

use super::purge::withdrawal_covers;
use super::unwithdrawn_restore_write::pg_int;
use super::{FactRecord, read_fact, source_rows};
use crate::Store;
use crate::env::iso;
use crate::error::Result;
use crate::generations::{GenerationView, source_generation_views};
use crate::kv::KvRead;
use crate::links::no_nul;
use crate::pages::read_page;
use crate::timeline_queries::jsonb_field_text;
use crate::trust::fingerprint::WithdrawalMatcher;
use crate::trust::withdrawals::fact_withdrawal_keys;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// `listUnwithdrawnFacts({ sourceIds, slug, fenceKind })`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct UnwithdrawnArgs {
    pub source_ids: Vec<String>,
    pub slug: Option<String>,
    pub fence_kind: String,
}

/// `preimage ->> field` of an object preimage.
fn field(preimage: &Value, name: &str) -> Option<String> {
    preimage.get(name).and_then(jsonb_field_text)
}

/// A retired item the CTE keeps: the generation's source, the generation and the page slug.
struct Retired<'a> {
    source: &'a str,
    generation: &'a GenerationView,
    slug: &'a str,
    preimage: &'a Value,
}

impl Store {
    /// `listUnwithdrawnFacts` (engine-sql/facts-repair.ts). The retired fence rows of the `fenceKind`
    /// generations of the sources (not `held`, owner `page:<slug>`, `slug` when set) whose object
    /// preimage holds an `id`, a `row_num` and no `expired_at`; for each fact id the newest
    /// generation's item counts. A row lists when its fact, in the same source, is expired, holds no
    /// `row_num`, has the preimage's `fact` and `visibility` and is not a conversation extractor's.
    /// Rows go in (source, slug) byte order (the SQL pins `COLLATE "C"`), then fact id.
    pub fn list_unwithdrawn_facts(&self, a: &UnwithdrawnArgs) -> Result<Vec<Value>> {
        let op = "listUnwithdrawnFacts";
        no_nul(op, &[("fenceKind", &a.fence_kind)])?;
        for source in &a.source_ids {
            no_nul(op, &[("sourceIds", source)])?;
        }
        if let Some(slug) = &a.slug {
            no_nul(op, &[("slug", slug)])?;
        }
        let read = self.read()?;
        let matcher = WithdrawalMatcher::load(&*read)?;
        let sources: BTreeSet<&str> = a.source_ids.iter().map(String::as_str).collect();
        let mut generations = Vec::new();
        for source in sources {
            for g in source_generation_views(&*read, source, &a.fence_kind)? {
                generations.push((source, g));
            }
        }
        let mut retired: BTreeMap<i64, Retired> = BTreeMap::new();
        for (source, g) in &generations {
            let Some(slug) = g.owner_key.strip_prefix("page:") else {
                continue;
            };
            if g.state == "held" || a.slug.as_deref().is_some_and(|s| s != slug) {
                continue;
            }
            for item in &g.items {
                let Some(pre) = item.preimage.as_ref().filter(|p| p.is_object()) else {
                    continue;
                };
                if item.action != "retired"
                    || pre.get("id").is_none()
                    || field(pre, "expired_at").is_some()
                    || field(pre, "row_num").is_none()
                {
                    continue;
                }
                // A null id casts to NULL in SQL and joins no fact: skip it, as the SQL rows do.
                let Some(text) = field(pre, "id") else {
                    continue;
                };
                let fact_id = pg_int(&text, 64, "bigint")?;
                // DISTINCT ON (fact id) ORDER BY g.id DESC: the newest generation wins.
                if retired.get(&fact_id).is_none_or(|r| r.generation.id < g.id) {
                    retired.insert(
                        fact_id,
                        Retired {
                            source,
                            generation: g,
                            slug,
                            preimage: pre,
                        },
                    );
                }
            }
        }
        let now = self.env.now_micros();
        let mut withdrawals: BTreeMap<&str, BTreeSet<(String, String, String)>> = BTreeMap::new();
        let mut active: BTreeMap<&str, Vec<FactRecord>> = BTreeMap::new();
        let mut rows: Vec<(String, String, u64, Value)> = Vec::new();
        for (fact_id, r) in &retired {
            let source = r.source;
            let Some(f) = u64::try_from(*fact_id)
                .ok()
                .map(|id| read_fact(&*read, id))
                .transpose()?
                .flatten()
                .filter(|f| f.source_id == source)
            else {
                continue;
            };
            if f.expired_at_us.is_none()
                || f.row_num.is_some()
                || field(r.preimage, "fact").as_deref() != Some(f.fact.as_str())
                || field(r.preimage, "visibility").as_deref() != Some(f.visibility.as_str())
                || f.conversation_slot()
            {
                continue;
            }
            if !withdrawals.contains_key(source) {
                withdrawals.insert(source, withdrawal_keys(&*read, source)?);
            }
            // The ledger matches the current and v1 fingerprint under the store's validated fold.
            let fingerprint = matcher.current(&f.fact);
            let prints = matcher.hashes(&f.fact);
            let mut withdrawn = false;
            for (visibility, hash, subject) in &withdrawals[source] {
                if visibility == &f.visibility
                    && prints.contains(hash)
                    && covers_fact(&*read, &f, subject)?
                {
                    withdrawn = true;
                    break;
                }
            }
            if !active.contains_key(source) {
                let live = source_rows(&*read, source)?
                    .into_iter()
                    .filter(|x| x.active(now))
                    .collect();
                active.insert(source, live);
            }
            let active_duplicate = active[source].iter().any(|x| {
                x.source_markdown_slug.as_deref() == Some(r.slug)
                    && x.entity_slug == f.entity_slug
                    && (x.attributed_to.is_none()
                        || f.attributed_to.is_none()
                        || x.attributed_to == f.attributed_to)
                    && matcher.current(&x.fact) == fingerprint
            });
            let page = read_page(&*read, source, r.slug)?;
            rows.push((
                source.to_string(),
                r.slug.to_string(),
                f.id,
                json!({
                    "id": f.id,
                    "source_id": source,
                    "slug": r.slug,
                    "fact": f.fact,
                    "visibility": f.visibility,
                    "entity_slug": f.entity_slug,
                    "attributed_to": f.attributed_to,
                    "superseded": f.superseded_by.is_some(),
                    "generation_id": r.generation.id,
                    "generation": r.generation.generation,
                    "retired_at": iso(r.generation.created_at_us),
                    "expired_at": f.expired_at_us.map(iso),
                    "preimage": crate::jsonb::ordered(r.preimage),
                    "fingerprint": fingerprint,
                    "page_id": page.as_ref().map(|p| p.id),
                    // `p.deleted_at IS NOT NULL` over the LEFT JOIN: false with no page row.
                    "page_deleted": page.as_ref().is_some_and(|p| p.deleted_at_us.is_some()),
                    // `p.version_history_gap_at IS NOT NULL` over the LEFT JOIN: set by a version
                    // prune, a history gap a page write reports and a database import; false
                    // with no page row.
                    "history_gap": page.as_ref().is_some_and(|p| p.version_history_gap_at_us.is_some()),
                    "withdrawn": withdrawn,
                    "active_duplicate": active_duplicate,
                }),
            ));
        }
        rows.sort_by(|x, y| (&x.0, &x.1, x.2).cmp(&(&y.0, &y.1, y.2)));
        Ok(rows.into_iter().map(|(_, _, _, row)| row).collect())
    }
}

/// The source's withdrawal keys as (visibility, fact_hash, subject), read in `read`'s snapshot.
fn withdrawal_keys(read: &dyn KvRead, source: &str) -> Result<BTreeSet<(String, String, String)>> {
    Ok(fact_withdrawal_keys(read, source)?
        .into_iter()
        .map(|k| (k.visibility, k.fact_hash, k.subject))
        .collect())
}

/// `withdrawalCoversFactSql`: on a member page only that page's withdrawal covers the row;
/// otherwise the withdrawal's reach ([`withdrawal_covers`]).
pub(super) fn covers_fact(read: &dyn KvRead, f: &FactRecord, subject: &str) -> Result<bool> {
    let slug = f.source_markdown_slug.as_deref().unwrap_or("");
    if slug.starts_with(super::MEMBER_PAGE_PREFIX) {
        return Ok(subject == slug);
    }
    withdrawal_covers(read, f, subject)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::facts::{ExpireFactArgs, InsertFactsArgs};

    use crate::generations::{ActivationInput, GenerationKey, HeldInput, LedgerItemInput};

    fn retired(id_text: Value) -> LedgerItemInput {
        LedgerItemInput {
            item_key: "fact:1".into(),
            identity_hash: "i".into(),
            action: "retired".into(),
            preimage: Some(json!({ "id": id_text, "fact": "a retired claim",
                "visibility": "world", "row_num": 1, "expired_at": null })),
            preimage_bytes: None,
            pending: false,
        }
    }

    fn activation(operation: &str) -> ActivationInput {
        ActivationInput {
            generation: 1.0,
            run_id: None,
            operation_id: operation.into(),
            input_pin: None,
            input_size: None,
            completeness: r#"{"complete":true}"#.into(),
            set_hash: "set".into(),
            restore_of: None,
            activation_id: None,
            locator: None,
        }
    }

    #[test]
    fn a_retired_fact_id_reads_as_the_bigint_postgres_reads() {
        let store = crate::test_support::store();
        let insert: InsertFactsArgs = serde_json::from_value(json!({ "sourceId": "default",
            "rows": [{ "fact": "a retired claim", "visibility": "world", "source": "mcp:put_page",
                "valid_from": "2026-01-01T00:00:00.000Z" }] }))
        .unwrap();
        store.insert_facts(&insert).unwrap();
        let expire = ExpireFactArgs {
            id: 1.0,
            superseded_by: None,
            at: None,
            successor_from: None,
        };
        assert!(store.expire_fact(&expire).unwrap());
        let args = UnwithdrawnArgs {
            source_ids: vec!["default".into()],
            slug: None,
            fence_kind: "fact_fence".into(),
        };
        let key = |owner: &str| GenerationKey {
            source_id: "default".into(),
            kind: "fact_fence".into(),
            owner_key: owner.into(),
        };
        // `0x1`, ` 1_0 `-style spellings name fact 1 as `(preimage->>'id')::bigint` does.
        let first = store
            .activate_generation_rows(
                &key("page:notes/a"),
                None,
                &activation("a1"),
                &[retired(json!("0x1"))],
            )
            .unwrap();
        assert_eq!(store.list_unwithdrawn_facts(&args).unwrap().len(), 1);
        store
            .activate_generation_rows(
                &key("page:notes/a"),
                Some(first as f64),
                &activation("a2"),
                &[retired(json!("\u{b}1"))],
            )
            .unwrap();
        assert_eq!(store.list_unwithdrawn_facts(&args).unwrap().len(), 1);
        let held = store
            .activate_generation_rows(
                &key("page:notes/b"),
                None,
                &activation("b1"),
                &[retired(json!("9223372036854775808"))],
            )
            .unwrap();
        let err = store.list_unwithdrawn_facts(&args).unwrap_err();
        assert_eq!(
            err.message,
            "value \"9223372036854775808\" is out of range for type bigint"
        );
        let _ = held;
    }

    #[test]
    fn the_newest_retirement_of_an_expired_fact_lists_unless_it_is_held() {
        let store = crate::test_support::store();
        let insert: InsertFactsArgs = serde_json::from_value(json!({ "sourceId": "default",
            "rows": [{ "fact": "a retired claim", "visibility": "world", "source": "mcp:put_page",
                "valid_from": "2026-01-01T00:00:00.000Z" }] }))
        .unwrap();
        store.insert_facts(&insert).unwrap();
        let id = 1u64;
        let args = |slug: Option<&str>| UnwithdrawnArgs {
            source_ids: vec!["default".into()],
            slug: slug.map(str::to_string),
            fence_kind: "fact_fence".into(),
        };
        let key = |owner: &str| GenerationKey {
            source_id: "default".into(),
            kind: "fact_fence".into(),
            owner_key: owner.into(),
        };
        // The live row of notes/a supersedes the first; notes/b holds, which lists nothing.
        let first = store
            .activate_generation_rows(
                &key("page:notes/a"),
                None,
                &activation("a1"),
                &[retired(json!(id))],
            )
            .unwrap();
        let live = store
            .activate_generation_rows(
                &key("page:notes/a"),
                Some(first as f64),
                &activation("a2"),
                &[retired(json!(id.to_string()))],
            )
            .unwrap();
        let held = HeldInput {
            hold_id: "hold".into(),
            run_id: None,
            input_pin: None,
            input_size: None,
            set_hash: "set".into(),
            reason: "fence_absent".into(),
            context: "{}".into(),
            proposal: None,
            proposal_bytes: 0.0,
        };
        store
            .record_held_generation_row(&key("page:notes/b"), &held)
            .unwrap();
        // The fact is still active: nothing lists.
        assert!(
            store
                .list_unwithdrawn_facts(&args(None))
                .unwrap()
                .is_empty()
        );
        let expire = ExpireFactArgs {
            id: id as f64,
            superseded_by: None,
            at: None,
            successor_from: None,
        };
        assert!(store.expire_fact(&expire).unwrap());
        let rows = store.list_unwithdrawn_facts(&args(None)).unwrap();
        assert_eq!(rows.len(), 1);
        assert_ne!(first, live);
        assert_eq!(rows[0]["generation_id"], json!(live));
        assert_eq!(rows[0]["slug"], json!("notes/a"));
        assert_eq!(rows[0]["withdrawn"], json!(false));
        assert_eq!(rows[0]["page_id"], Value::Null);
        assert_eq!(rows[0]["page_deleted"], json!(false));
        assert!(
            store
                .list_unwithdrawn_facts(&args(Some("notes/b")))
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store
                .list_unwithdrawn_facts(&args(Some("notes/a")))
                .unwrap()
                .len(),
            1
        );
    }
}
