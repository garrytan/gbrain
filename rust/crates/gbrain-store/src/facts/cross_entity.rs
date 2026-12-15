//! `findCrossEntityExactCandidates` (src/core/engine-sql/cross-entity-duplicate.ts): the exact-match candidates of
//! `remember`'s cross-entity duplicate notice (facts/cross-entity-duplicate.ts). A remote caller with no member page
//! (stdio MCP `remember`) reads world facts only, under its fact policy (`exclude_private`, which implies the remote
//! provenance floor); the TypeScript member renders it and refuses a remote member-page save (member admission and the
//! private-entity filter) and any caller policy it does not model before the store is called.
//!
//! The rows are the active facts of the source, other than the saved one, on another entity than the save, whose claim
//! has the saved claim's fingerprint, that are no audit row, that no withdrawal of their visibility covers, that pass
//! the read eligibility (`projectionEligibleSql('facts')`), and that sit on the member page (with one) or off every
//! owned memory page at the caller's visibility (without one), inside the slug prefixes; newest id first, at most
//! [`EXACT_CANDIDATE_LIMIT`]. The saved row must be active and not superseded, or nothing is listed.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{Value, json};

use super::embedding::{cosine_distance, parse_vector, to_halfvec};
use super::forget::fact_number;
use super::generations::covers_fact;
use super::{
    FactRecord, OwnerOnlyCache, PrivacyPolicy, hidden_by_deleted_page, hidden_by_policy,
    hidden_by_quarantine, hidden_by_rederive, page_rows, read_fact, source_rows, vector_json,
};
use crate::Store;
use crate::env::iso;
use crate::error::{Result, StoreError};
use crate::kv::KvRead;
use crate::links::no_nul;
use crate::trust::TrustPolicy;
use crate::trust::fingerprint::WithdrawalMatcher;
use crate::trust::withdrawal_commit::withdrawal_subject;
use crate::trust::withdrawals::fact_withdrawal_keys;

/// `EXACT_CANDIDATE_LIMIT` (src/core/engine-sql/cross-entity-duplicate.ts).
const EXACT_CANDIDATE_LIMIT: usize = 50;
/// `SEMANTIC_CANDIDATE_LIMIT` (src/core/engine-sql/cross-entity-duplicate.ts).
const SEMANTIC_CANDIDATE_LIMIT: usize = 20;

/// `findCrossEntitySemanticCandidates`'s extra shape: the saved row's embedding model and its vector literal.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SemanticArgs {
    pub model: String,
    pub embedding: String,
}

/// `findCrossEntityExactCandidates`'s local shape. `slugPrefixes` holds the normalized, non-empty prefixes (an empty
/// list lists nothing, as `AND FALSE`; none sets no prefix filter).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CrossEntityExactArgs {
    pub source_id: String,
    pub saved_id: f64,
    pub entity_slug: Option<String>,
    pub fact: String,
    pub visibility: String,
    #[serde(default)]
    pub member_page_slug: Option<String>,
    #[serde(default)]
    pub slug_prefixes: Option<Vec<String>>,
    #[serde(default)]
    pub min_trust: Option<String>,
    #[serde(default)]
    pub suppress_flagged: bool,
    /// A remote caller's `privateFactFilterForReader('f', true)`.
    #[serde(default)]
    pub exclude_private: Option<PrivacyPolicy>,
    /// Semantic mode (`findCrossEntitySemanticCandidates`): comparable embeddings instead of the same fingerprint.
    #[serde(default)]
    pub semantic: Option<SemanticArgs>,
}

impl CrossEntityExactArgs {
    fn check(&self, op: &str) -> Result<()> {
        let mut texts = vec![
            ("sourceId", self.source_id.as_str()),
            ("fact", self.fact.as_str()),
        ];
        texts.extend(self.entity_slug.as_deref().map(|t| ("entitySlug", t)));
        texts.extend(
            self.semantic
                .as_ref()
                .map(|m| ("semantic.model", m.model.as_str())),
        );
        texts.extend(
            self.member_page_slug
                .as_deref()
                .map(|t| ("memberPageSlug", t)),
        );
        texts.extend(
            self.slug_prefixes
                .iter()
                .flatten()
                .map(|p| ("slugPrefixes", p.as_str())),
        );
        no_nul(op, &texts)?;
        if self.visibility != "world" && self.visibility != "private" {
            return Err(StoreError::invalid(format!(
                "{op}: visibility must be world or private"
            )));
        }
        Ok(())
    }

    /// The visibility arm of `buildVisibilityClause` for a local caller.
    fn placed(&self, row: &FactRecord) -> bool {
        match &self.member_page_slug {
            Some(page) => row.source_markdown_slug.as_ref() == Some(page),
            None => {
                !row.on_owned_memory_page()
                    && (row.visibility == "world"
                        || (self.visibility == "private" && row.visibility == "private"))
            }
        }
    }

    /// `buildSlugPrefixClause`: each set column is under a prefix (`lower(col)` in the store's fold).
    fn under_prefixes(&self, matcher: &WithdrawalMatcher, row: &FactRecord) -> bool {
        let Some(prefixes) = &self.slug_prefixes else {
            return true;
        };
        let under = |col: &Option<String>| {
            col.as_deref().is_none_or(|slug| {
                let slug = matcher.lower(slug);
                prefixes.iter().any(|p| {
                    if p.ends_with('/') {
                        slug.starts_with(p.as_str())
                    } else {
                        slug == *p || slug.starts_with(&format!("{p}/"))
                    }
                })
            })
        };
        !prefixes.is_empty() && under(&row.entity_slug) && under(&row.source_markdown_slug)
    }
}

/// `NOT_WITHDRAWN_SQL`: no withdrawal of the row's source and visibility under its current or v1 fingerprint covers it.
fn withdrawn(
    read: &dyn KvRead,
    ledger: &BTreeMap<String, Vec<(String, String)>>,
    matcher: &WithdrawalMatcher,
    row: &FactRecord,
) -> Result<bool> {
    for hash in matcher.hashes(&row.fact) {
        for (visibility, subject) in ledger.get(&hash).into_iter().flatten() {
            if *visibility == row.visibility && covers_fact(read, row, subject)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

impl Store {
    /// `findCrossEntityExactCandidates` for a local caller: `{ id, entity_slug, source_markdown_slug, fact, dimension,
    /// valid_until, withdrawal_covers_survivor }`, newest id first, at most 50 (see the module docs).
    /// `withdrawal_covers_survivor` is true when the row's withdrawal subject is `*`, or the saved row's is `*` or the
    /// same.
    pub fn list_cross_entity_exact_candidates(
        &self,
        a: &CrossEntityExactArgs,
    ) -> Result<Vec<Value>> {
        let op = if a.semantic.is_some() {
            "findCrossEntitySemanticCandidates"
        } else {
            "findCrossEntityExactCandidates"
        };
        a.check(op)?;
        // Semantic mode: `ORDER BY f.embedding <=> $7::vector` over the rows whose vector is comparable.
        let target = match &a.semantic {
            Some(m) => Some((
                m.model.as_str(),
                to_halfvec(&parse_vector(&m.embedding)?, None)?,
            )),
            None => None,
        };
        let trust = TrustPolicy::parse(a.min_trust.as_deref(), a.suppress_flagged)?;
        let Some(saved_id) = fact_number(op, a.saved_id)? else {
            return Ok(Vec::new());
        };
        let now = self.env.now_micros();
        let read = self.read()?;
        let Some(saved) = read_fact(&*read, saved_id)?
            .filter(|s| s.source_id == a.source_id && s.superseded_by.is_none() && s.active(now))
        else {
            return Ok(Vec::new());
        };
        let matcher = WithdrawalMatcher::load(&*read)?;
        let print = matcher.current(&a.fact);
        let mut ledger: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
        for key in fact_withdrawal_keys(&*read, &a.source_id)? {
            ledger
                .entry(key.fact_hash)
                .or_default()
                .push((key.visibility, key.subject));
        }
        let rows = match &a.member_page_slug {
            Some(page) => page_rows(&*read, &a.source_id, page)?,
            None => source_rows(&*read, &a.source_id)?,
        };
        let mut kept = Vec::new();
        let mut owner_only = OwnerOnlyCache::default();
        for row in rows {
            if row.id == saved_id
                || row.entity_slug == a.entity_slug
                || row.superseded_by.is_some()
                || !row.active(now)
                || row.audit_row()
                || !a.placed(&row)
                || !a.under_prefixes(&matcher, &row)
                || match &target {
                    Some((model, vector)) => !row.comparable(model, vector.len()),
                    None => matcher.current(&row.fact) != print,
                }
                || withdrawn(&*read, &ledger, &matcher, &row)?
                || hidden_by_deleted_page(&*read, &row)?
                || hidden_by_quarantine(&*read, &row)?
                || hidden_by_rederive(&*read, &row)?
                || !trust.admits(&*read, "facts", row.id, row.tier())?
                || hidden_by_policy(&*read, &row, &a.exclude_private, &mut owner_only)?
            {
                continue;
            }
            kept.push(row);
        }
        match &target {
            Some((_, vector)) => {
                // Ascending distance, NaN after every number, then id.
                let mut ranked: Vec<(f64, FactRecord)> = kept
                    .into_iter()
                    .map(|r| {
                        (
                            cosine_distance(r.embedding.as_deref().unwrap_or(&[]), vector),
                            r,
                        )
                    })
                    .collect();
                ranked.sort_by(|(da, a), (db, b)| {
                    da.is_nan()
                        .cmp(&db.is_nan())
                        .then(da.total_cmp(db))
                        .then(a.id.cmp(&b.id))
                });
                kept = ranked
                    .into_iter()
                    .take(SEMANTIC_CANDIDATE_LIMIT)
                    .map(|(_, r)| r)
                    .collect();
            }
            None => {
                kept.sort_by_key(|r| std::cmp::Reverse(r.id));
                kept.truncate(EXACT_CANDIDATE_LIMIT);
            }
        }
        let saved_subject = withdrawal_subject(&*read, &saved)?;
        let mut out = Vec::with_capacity(kept.len());
        for r in kept {
            let subject = withdrawal_subject(&*read, &r)?;
            // Semantic mode also needs the same fingerprint (`gbrain_fact_fingerprint(f.fact) = gbrain_fact_fingerprint($8)`).
            let covers = (target.is_none() || matcher.current(&r.fact) == print)
                && (subject == "*" || saved_subject == "*" || saved_subject == subject);
            let mut row = json!({ "id": r.id, "entity_slug": r.entity_slug,
                "source_markdown_slug": r.source_markdown_slug, "fact": r.fact, "dimension": r.dimension,
                "valid_until": r.valid_until_us.map(iso), "withdrawal_covers_survivor": covers });
            if target.is_some() {
                row["embedding"] = vector_json(r.embedding.as_deref());
            }
            out.push(row);
        }
        Ok(out)
    }

    /// `readFactEmbeddingForDuplicate`: `{ embedding, embedding_model }` of fact `saved_id` in `source_id` while it is
    /// active and not superseded, else null.
    pub fn read_fact_embedding_for_duplicate(
        &self,
        source_id: &str,
        saved_id: f64,
    ) -> Result<Value> {
        const OP: &str = "readFactEmbeddingForDuplicate";
        no_nul(OP, &[("sourceId", source_id)])?;
        let Some(id) = fact_number(OP, saved_id)? else {
            return Ok(Value::Null);
        };
        let now = self.env.now_micros();
        let read = self.read()?;
        Ok(read_fact(&*read, id)?
            .filter(|r| r.source_id == source_id && r.superseded_by.is_none() && r.active(now))
            .map_or(Value::Null, |r| {
                json!({ "embedding": vector_json(r.embedding.as_deref()), "embedding_model": r.embedding_model })
            }))
    }
}

#[cfg(test)]
mod tests {
    use serde::de::DeserializeOwned;
    use serde_json::{Value, json};

    use super::super::embedding::{cosine_distance, parse_vector, to_halfvec};
    use super::CrossEntityExactArgs;
    use crate::Store;
    use crate::facts::remember_reads::LinkArgs;
    use crate::facts::{ExpireFactArgs, InsertFactArgs, InsertFactsArgs};
    use crate::generations::needs_rederive::MarkRederiveArgs;
    use crate::pages::{PageInput, PutPageOptions};
    use crate::test_support::store;
    use crate::trust::write_gate::ReceiptInput;

    const CLAIM: &str = "Prefers tea over coffee";
    const SAVED_ENTITY: &str = "people/alice-example";

    fn args<T: DeserializeOwned>(v: Value) -> T {
        serde_json::from_value(v).unwrap()
    }

    /// One fact through `insertFact`, or through `insertFacts` (a fence row) when it names a page.
    fn fact(s: &Store, row: Value) -> u64 {
        let mut base = json!({ "fact": CLAIM, "entity_slug": "people/bob-example", "kind": "fact",
            "source": "mcp:remember", "visibility": "world" });
        base.as_object_mut()
            .unwrap()
            .extend(row.as_object().unwrap().clone());
        if base.get("source_markdown_slug").is_some() {
            base["row_num"] = json!(1);
            s.insert_facts(&args::<InsertFactsArgs>(
                json!({ "rows": [base], "sourceId": "default" }),
            ))
            .unwrap()["ids"][0]
                .as_u64()
                .unwrap()
        } else {
            s.insert_fact(&args::<InsertFactArgs>(
                json!({ "input": base, "sourceId": "default" }),
            ))
            .unwrap()["id"]
                .as_u64()
                .unwrap()
        }
    }

    fn page(s: &Store, slug: &str, frontmatter: Value) {
        let input: PageInput = args(
            json!({ "type": "note", "title": slug, "compiled_truth": "body",
            "frontmatter": frontmatter }),
        );
        s.put_page(
            slug,
            &input,
            &args::<PutPageOptions>(json!({ "sourceId": "default" })),
        )
        .unwrap();
    }

    /// The saved row (on Alice), and the lookup's rows with `extra` merged into the local world shape.
    fn ask(s: &Store, saved: u64, extra: Value) -> Vec<Value> {
        let mut q = json!({ "sourceId": "default", "savedId": saved, "entitySlug": SAVED_ENTITY,
            "fact": CLAIM, "visibility": "world" });
        q.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        s.list_cross_entity_exact_candidates(&args::<CrossEntityExactArgs>(q))
            .unwrap()
    }

    fn ids(rows: &[Value]) -> Vec<u64> {
        rows.iter().map(|r| r["id"].as_u64().unwrap()).collect()
    }

    fn saved(s: &Store) -> u64 {
        fact(s, json!({ "entity_slug": SAVED_ENTITY }))
    }

    #[test]
    fn lists_the_same_claim_on_other_entities_newest_first_with_the_withdrawal_reach() {
        let s = store();
        let bob = fact(&s, json!({}));
        let carol = fact(
            &s,
            json!({ "fact": "  PREFERS TEA OVER COFFEE  ", "entity_slug": "people/carol-example" }),
        );
        let none = fact(&s, json!({ "entity_slug": null }));
        let alice = fact(&s, json!({ "entity_slug": SAVED_ENTITY }));
        fact(&s, json!({ "fact": "Prefers coffee over tea" }));
        let me = saved(&s);
        let rows = ask(&s, me, json!({}));
        assert_eq!(ids(&rows), [none, carol, bob]);
        let covers: Vec<bool> = rows
            .iter()
            .map(|r| r["withdrawal_covers_survivor"].as_bool().unwrap())
            .collect();
        assert_eq!(covers, [true, false, false]);
        assert_eq!(rows[2]["entity_slug"], "people/bob-example");
        assert_eq!(rows[2]["fact"], CLAIM);
        assert_eq!(rows[2]["valid_until"], Value::Null);
        // A saved row with no entity lists every other copy (`IS DISTINCT FROM NULL`) and covers each.
        let bare = fact(&s, json!({ "entity_slug": null }));
        let rows = s
            .list_cross_entity_exact_candidates(&args::<CrossEntityExactArgs>(
                json!({ "sourceId": "default",
                "savedId": bare, "entitySlug": null, "fact": CLAIM, "visibility": "world" }),
            ))
            .unwrap();
        assert_eq!(ids(&rows), [me, alice, carol, bob]);
        assert!(
            rows.iter()
                .all(|r| r["withdrawal_covers_survivor"] == json!(true))
        );
    }

    #[test]
    fn an_inactive_or_unknown_saved_row_lists_nothing() {
        let s = store();
        let bob = fact(&s, json!({}));
        let me = saved(&s);
        assert_eq!(ids(&ask(&s, me, json!({}))), [bob]);
        assert!(ask(&s, 0, json!({})).is_empty());
        assert!(ask(&s, me + 100, json!({})).is_empty());
        s.link_superseded_fact(&LinkArgs {
            old_id: me as f64,
            new_id: bob as f64,
        })
        .unwrap();
        assert!(ask(&s, me, json!({})).is_empty());
        let again = saved(&s);
        assert_eq!(ids(&ask(&s, again, json!({}))), [bob]);
        s.expire_fact(&args::<ExpireFactArgs>(json!({ "id": again })))
            .unwrap();
        assert!(ask(&s, again, json!({})).is_empty());
    }

    #[test]
    fn a_superseded_row_is_left_out() {
        let s = store();
        let bob = fact(&s, json!({}));
        let carol = fact(&s, json!({ "entity_slug": "people/carol-example" }));
        let me = saved(&s);
        assert_eq!(ids(&ask(&s, me, json!({}))), [carol, bob]);
        s.link_superseded_fact(&LinkArgs {
            old_id: bob as f64,
            new_id: carol as f64,
        })
        .unwrap();
        assert_eq!(ids(&ask(&s, me, json!({}))), [carol]);
    }

    #[test]
    fn an_expired_or_ended_row_is_left_out() {
        let s = store();
        let bob = fact(&s, json!({}));
        let carol = fact(&s, json!({ "entity_slug": "people/carol-example" }));
        let ended = fact(
            &s,
            json!({ "entity_slug": "people/dan-example", "valid_until": "2020-01-01T00:00:00Z" }),
        );
        let later = fact(
            &s,
            json!({ "entity_slug": "people/erin-example", "valid_until": "2999-01-01T00:00:00Z" }),
        );
        let me = saved(&s);
        assert_eq!(ids(&ask(&s, me, json!({}))), [later, carol, bob]);
        assert!(ended < later);
        s.expire_fact(&args::<ExpireFactArgs>(json!({ "id": bob })))
            .unwrap();
        assert_eq!(ids(&ask(&s, me, json!({}))), [later, carol]);
    }

    #[test]
    fn an_audit_row_is_left_out() {
        let s = store();
        let audit = fact(
            &s,
            json!({ "source": "cli:extract-conversation-facts:terminal:v2" }),
        );
        let extracted = fact(
            &s,
            json!({ "source": "cli:extract-conversation-facts:v2", "entity_slug": "people/carol-example" }),
        );
        let me = saved(&s);
        assert_eq!(ids(&ask(&s, me, json!({}))), [extracted]);
        assert!(audit < extracted);
    }

    #[test]
    fn a_row_a_withdrawal_of_its_visibility_covers_is_left_out() {
        let s = store();
        let bob = fact(&s, json!({}));
        let carol = fact(&s, json!({ "entity_slug": "people/carol-example" }));
        let me = saved(&s);
        s.insert_fact_withdrawal("default", "private", CLAIM, "people/bob-example", None)
            .unwrap();
        s.insert_fact_withdrawal("default", "world", CLAIM, "people/dan-example", None)
            .unwrap();
        assert_eq!(ids(&ask(&s, me, json!({}))), [carol, bob]);
        s.insert_fact_withdrawal(
            "default",
            "world",
            "prefers tea over coffee.",
            "people/bob-example",
            None,
        )
        .unwrap();
        assert_eq!(ids(&ask(&s, me, json!({}))), [carol]);
    }

    #[test]
    fn a_row_of_a_deleted_page_is_left_out() {
        let s = store();
        page(&s, "people/bob-example", json!({}));
        page(&s, "people/carol-example", json!({}));
        let bob = fact(&s, json!({}));
        let carol = fact(&s, json!({ "entity_slug": "people/carol-example" }));
        let me = saved(&s);
        assert_eq!(ids(&ask(&s, me, json!({}))), [carol, bob]);
        s.soft_delete_page("people/bob-example", Some("default"))
            .unwrap();
        assert_eq!(ids(&ask(&s, me, json!({}))), [carol]);
    }

    #[test]
    fn a_row_of_a_quarantined_page_is_left_out() {
        let s = store();
        page(&s, "notes/held", json!({ "quarantine": "review" }));
        page(&s, "notes/open", json!({}));
        let held = fact(&s, json!({ "source_markdown_slug": "notes/held" }));
        let open = fact(
            &s,
            json!({ "source_markdown_slug": "notes/open", "entity_slug": "people/carol-example" }),
        );
        let me = saved(&s);
        assert_eq!(ids(&ask(&s, me, json!({}))), [open]);
        assert!(held < open);
    }

    #[test]
    fn a_row_marked_for_rederive_is_left_out() {
        let s = store();
        let bob = fact(&s, json!({}));
        let carol = fact(&s, json!({ "entity_slug": "people/carol-example" }));
        let me = saved(&s);
        assert_eq!(ids(&ask(&s, me, json!({}))), [carol, bob]);
        s.mark_needs_rederive(&MarkRederiveArgs {
            table: "facts".into(),
            ids: vec![bob.to_string()],
            source_id: Some("default".into()),
            request_id: None,
            reason: "purged".into(),
            hidden_now: vec![],
        })
        .unwrap();
        assert_eq!(ids(&ask(&s, me, json!({}))), [carol]);
    }

    #[test]
    fn the_trust_floor_and_flag_suppression_leave_rows_out() {
        let s = store();
        let bob = fact(&s, json!({}));
        let carol = fact(&s, json!({ "entity_slug": "people/carol-example" }));
        let me = saved(&s);
        assert_eq!(
            ids(&ask(&s, me, json!({ "minTrust": "unknown" }))),
            [carol, bob]
        );
        assert!(ask(&s, me, json!({ "minTrust": "user_confirmed" })).is_empty());
        s.upsert_write_gate_receipt(ReceiptInput {
            target_table: "facts".into(),
            target_id: bob.to_string(),
            source_id: Some("default".into()),
            content_hash: "h".into(),
            tier: "agent_written".into(),
            detector_version: 1,
            verdict: "flag".into(),
            reason_families: vec!["standing_instruction".into()],
            reasons: vec!["a reason".into()],
            detector_error: false,
            request_id: None,
        })
        .unwrap();
        assert_eq!(
            ids(&ask(&s, me, json!({ "suppressFlagged": false }))),
            [carol, bob]
        );
        assert_eq!(
            ids(&ask(&s, me, json!({ "suppressFlagged": true }))),
            [carol]
        );
        assert!(s
            .list_cross_entity_exact_candidates(&args::<CrossEntityExactArgs>(json!({ "sourceId": "default",
                "savedId": me, "entitySlug": SAVED_ENTITY, "fact": CLAIM, "visibility": "world", "minTrust": "trusted" })))
            .is_err());
    }

    #[test]
    fn visibility_member_pages_and_slug_prefixes_place_the_rows() {
        let s = store();
        let bob = fact(&s, json!({}));
        let private = fact(
            &s,
            json!({ "entity_slug": "people/carol-example", "visibility": "private" }),
        );
        let member = fact(
            &s,
            json!({ "entity_slug": "people/dan-example", "source_markdown_slug": "memory/members/alice-example" }),
        );
        let scope = fact(
            &s,
            json!({ "entity_slug": "people/erin-example", "source_markdown_slug": "memory/scope" }),
        );
        let note = fact(
            &s,
            json!({ "entity_slug": "people/Frank-example", "source_markdown_slug": "notes/a" }),
        );
        let me = saved(&s);
        assert_eq!(ids(&ask(&s, me, json!({}))), [note, bob]);
        assert_eq!(
            ids(&ask(&s, me, json!({ "visibility": "private" }))),
            [note, private, bob]
        );
        assert_eq!(
            ids(&ask(
                &s,
                me,
                json!({ "memberPageSlug": "memory/members/alice-example" })
            )),
            [member]
        );
        assert!(scope > member);
        assert_eq!(
            ids(&ask(
                &s,
                me,
                json!({ "slugPrefixes": ["people/bob-example"] })
            )),
            [bob]
        );
        assert_eq!(
            ids(&ask(
                &s,
                me,
                json!({ "slugPrefixes": ["people/", "notes/"] })
            )),
            [note, bob]
        );
        assert_eq!(
            ids(&ask(&s, me, json!({ "slugPrefixes": ["people"] }))),
            [bob]
        );
        assert!(ask(&s, me, json!({ "slugPrefixes": ["people/bob"] })).is_empty());
        assert!(ask(&s, me, json!({ "slugPrefixes": [] })).is_empty());
        assert!(
            s.list_cross_entity_exact_candidates(&args::<CrossEntityExactArgs>(
                json!({ "sourceId": "default",
                "savedId": me, "entitySlug": SAVED_ENTITY, "fact": CLAIM, "visibility": "secret" })
            ))
            .is_err()
        );
    }

    #[test]
    fn at_most_fifty_rows_newest_first() {
        let s = store();
        let all: Vec<u64> = (0..55)
            .map(|i| fact(&s, json!({ "entity_slug": format!("people/p{i}-example") })))
            .collect();
        let me = saved(&s);
        let got = ids(&ask(&s, me, json!({})));
        let want: Vec<u64> = all.iter().rev().take(50).copied().collect();
        assert_eq!(got, want);
    }

    #[test]
    fn the_cap_counts_only_rows_that_pass_the_filters() {
        let s = store();
        let kept: Vec<u64> = (0..52)
            .map(|i| fact(&s, json!({ "entity_slug": format!("people/p{i}-example") })))
            .collect();
        let ended: Vec<u64> = (0..10)
            .map(|i| {
                fact(
                    &s,
                    json!({ "entity_slug": format!("people/q{i}-example"),
                        "valid_until": "2020-01-01T00:00:00Z" }),
                )
            })
            .collect();
        assert!(kept.iter().all(|k| ended.iter().all(|e| k < e)));
        let me = saved(&s);
        let want: Vec<u64> = kept.iter().rev().take(50).copied().collect();
        assert_eq!(ids(&ask(&s, me, json!({}))), want);
    }

    #[test]
    fn a_row_of_another_source_is_left_out() {
        use crate::sources::SourceInput;
        let s = store();
        let src: SourceInput = args(json!({ "id": "other-example" }));
        s.upsert_source(&src).unwrap();
        let bob = fact(&s, json!({}));
        let input = json!({ "fact": CLAIM, "entity_slug": "people/carol-example", "kind": "fact",
            "source": "mcp:remember", "visibility": "world" });
        let elsewhere = s
            .insert_fact(&args::<InsertFactArgs>(
                json!({ "input": input, "sourceId": "other-example" }),
            ))
            .unwrap()["id"]
            .as_u64()
            .unwrap();
        let me = saved(&s);
        assert!(bob < elsewhere);
        assert_eq!(ids(&ask(&s, me, json!({}))), [bob]);
        // The saved row lives in the default source, so a lookup scoped to the other source finds nothing.
        assert!(ask(&s, me, json!({ "sourceId": "other-example" })).is_empty());
    }

    const MODEL: &str = "openai:text-embedding-3-small";

    /// The parity case's `plane(x, y)`: a unit vector in the first two axes of a 1536-wide embedding, as the literal
    /// `findCrossEntitySemanticCandidates` sends (each `f32` printed as the shortest `f64` that reads back).
    fn plane(x: f64, y: f64) -> String {
        let n = x.hypot(y);
        let mut v = vec![0f32; 1536];
        v[0] = (x / n) as f32;
        v[1] = (y / n) as f32;
        let parts: Vec<String> = v.iter().map(|&e| f64::from(e).to_string()).collect();
        format!("[{}]", parts.join(","))
    }

    fn embedded(s: &Store, fact_text: &str, entity: Value, vector: &str, model: &str) -> u64 {
        fact(
            s,
            json!({ "fact": fact_text, "entity_slug": entity, "embedding": vector, "embedding_model": model }),
        )
    }

    #[test]
    fn semantic_mode_ranks_the_comparable_rows_nearest_first_and_covers_only_the_same_claim() {
        let s = store();
        let target = plane(1.0, 0.1);
        let near = embedded(
            &s,
            "Always reply using short bullet summaries.",
            json!("people/bob-example"),
            &plane(1.0, 0.12),
            MODEL,
        );
        let near2 = embedded(
            &s,
            "Always answer in brief bullet summaries.",
            json!("people/carol-example"),
            &plane(1.0, 0.35),
            MODEL,
        );
        let unowned = embedded(
            &s,
            "Always respond using brief bullet summaries.",
            Value::Null,
            &plane(1.0, 0.2),
            MODEL,
        );
        let copy = embedded(&s, CLAIM, Value::Null, &plane(1.0, 0.3), MODEL);
        let far = embedded(
            &s,
            "Keeps a paper notebook.",
            json!("people/dan-example"),
            &plane(0.0, 1.0),
            MODEL,
        );
        embedded(
            &s,
            "Always reply in short bullet summaries.",
            json!("people/erin-example"),
            &target,
            "other:model",
        );
        fact(
            &s,
            json!({ "fact": "Always reply with short bullet summaries.", "entity_slug": "people/gina-example" }),
        );
        embedded(
            &s,
            "Always reply with brief bullets.",
            json!(SAVED_ENTITY),
            &target,
            MODEL,
        );
        let me = embedded(&s, CLAIM, json!(SAVED_ENTITY), &target, MODEL);
        let rows = ask(
            &s,
            me,
            json!({ "semantic": { "model": MODEL, "embedding": target } }),
        );
        // Another model, no vector and the same entity never list; the rest list by distance, then id.
        assert_eq!(ids(&rows), [near, unowned, copy, near2, far]);
        let covers: Vec<bool> = rows
            .iter()
            .map(|r| r["withdrawal_covers_survivor"].as_bool().unwrap())
            .collect();
        // Only the unowned copy of the same claim: an unowned near row has subject `*` but another fingerprint.
        assert_eq!(covers, [false, false, true, false, false]);
        // The halfvec cosine distances, measured against pg17's `embedding <=> $7::vector` on the same literals.
        let saved = to_halfvec(&parse_vector(&target).unwrap(), None).unwrap();
        let distance = |r: &Value| -> f64 {
            let v: Vec<f32> = r["embedding"]
                .as_array()
                .unwrap()
                .iter()
                .map(|x| x.as_f64().unwrap() as f32)
                .collect();
            cosine_distance(&v, &saved)
        };
        let pg17 = [
            (0, 0.000_196_084_569_595_855_74),
            (3, 0.027_954_993_064_682_63),
            (4, 0.900_520_450_721_896_7),
        ];
        for (i, want) in pg17 {
            let got = distance(&rows[i]);
            eprintln!(
                "cross_entity semantic distance row {i}: rust {got:.17} pg17 {want:.17} diff {:e}",
                (got - want).abs()
            );
            assert!((got - want).abs() < 1e-6, "row {i}: {got} vs {want}");
        }
        assert!(
            ask(
                &s,
                me,
                json!({ "semantic": { "model": "missing:model", "embedding": target } })
            )
            .is_empty()
        );
    }

    #[test]
    fn the_embedding_read_answers_the_active_row_of_its_own_source_only() {
        let s = store();
        let me = embedded(&s, CLAIM, json!(SAVED_ENTITY), &plane(1.0, 0.1), MODEL);
        let row = s
            .read_fact_embedding_for_duplicate("default", me as f64)
            .unwrap();
        assert_eq!(row["embedding_model"], MODEL);
        assert_eq!(row["embedding"].as_array().unwrap().len(), 1536);
        assert_eq!(
            s.read_fact_embedding_for_duplicate("other-example", me as f64)
                .unwrap(),
            Value::Null
        );
        let bare = fact(&s, json!({}));
        assert_eq!(
            s.read_fact_embedding_for_duplicate("default", bare as f64)
                .unwrap(),
            json!({ "embedding": null, "embedding_model": null })
        );
        s.expire_fact(&args::<ExpireFactArgs>(json!({ "id": me })))
            .unwrap();
        assert_eq!(
            s.read_fact_embedding_for_duplicate("default", me as f64)
                .unwrap(),
            Value::Null
        );
        // A fractional id fails as the bigint cast does.
        assert!(s.read_fact_embedding_for_duplicate("default", 0.5).is_err());
    }
}
