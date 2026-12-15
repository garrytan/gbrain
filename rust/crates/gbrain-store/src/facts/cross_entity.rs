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

use super::forget::fact_number;
use super::generations::covers_fact;
use super::{
    FactRecord, OwnerOnlyCache, PrivacyPolicy, hidden_by_deleted_page, hidden_by_policy,
    hidden_by_quarantine, hidden_by_rederive, page_rows, read_fact, source_rows,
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

/// `EXACT_CANDIDATE_LIMIT` (src/core/facts/cross-entity-duplicate.ts).
const EXACT_CANDIDATE_LIMIT: usize = 50;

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
}

impl CrossEntityExactArgs {
    fn check(&self, op: &str) -> Result<()> {
        let mut texts = vec![
            ("sourceId", self.source_id.as_str()),
            ("fact", self.fact.as_str()),
        ];
        texts.extend(self.entity_slug.as_deref().map(|t| ("entitySlug", t)));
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
        const OP: &str = "findCrossEntityExactCandidates";
        a.check(OP)?;
        let trust = TrustPolicy::parse(a.min_trust.as_deref(), a.suppress_flagged)?;
        let Some(saved_id) = fact_number(OP, a.saved_id)? else {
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
                || matcher.current(&row.fact) != print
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
        kept.sort_by_key(|r| std::cmp::Reverse(r.id));
        kept.truncate(EXACT_CANDIDATE_LIMIT);
        let saved_subject = withdrawal_subject(&*read, &saved)?;
        let mut out = Vec::with_capacity(kept.len());
        for r in kept {
            let subject = withdrawal_subject(&*read, &r)?;
            let covers = subject == "*" || saved_subject == "*" || saved_subject == subject;
            out.push(json!({ "id": r.id, "entity_slug": r.entity_slug,
                "source_markdown_slug": r.source_markdown_slug, "fact": r.fact, "dimension": r.dimension,
                "valid_until": r.valid_until_us.map(iso), "withdrawal_covers_survivor": covers }));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use serde::de::DeserializeOwned;
    use serde_json::{Value, json};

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
}
