//! The reads `gbrain repair failed-writes` makes beyond its candidate list (`src/core/engine-sql/part7b-7375-r.ts`,
//! master 509054b0be `src/core/repair/failed-writes.ts`): the managed fact extractions, the refused caller writes and
//! the committed spans that settle them, the later-request counts and the first superseding request.
//!
//! Each method answers what its statement selects over the request journal. Where a statement groups or leaves its
//! rows unordered, the rows come back in a fixed order here (sequence, or the grouping keys).

use crate::Store;
use crate::cli_reads::doctor_terminal::{Journal, TerminalRules};
use crate::error::Result;
use crate::journal::RequestRecord;
use crate::pages::read_page;
use crate::persistence::{all_requests, extra_bool, uuid_param};
use crate::pg_input::{no_nul_pg, parse_timestamptz};
use crate::repair_failed_writes::{drift_refusal, guard_refusal, text_of};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// The supersession rule's constants (`supersessionSql`): the connector write kinds, the page removals and the lineage depth.
fn rules() -> TerminalRules {
    TerminalRules {
        sync_knock_on_origin: String::new(),
        legacy_cancel_messages: Vec::new(),
        legacy_cancel_patterns: Vec::new(),
        earlier_page_refusal: String::new(),
        sync_pass_superseded: String::new(),
        legacy_publication_prefix: String::new(),
        grandfather_retired: String::new(),
        fixed_knock_on: String::new(),
        fixed_fence_unrenderable: String::new(),
        connector_kinds: [
            "connector_v2_import",
            "connector_v2_delete",
            "connector_v2_checkpoint",
        ]
        .map(String::from)
        .to_vec(),
        page_removal_operations: ["delete_page", "purge_page"].map(String::from).to_vec(),
        connector_lineage_max_depth: 32,
    }
}

fn refused(r: &RequestRecord) -> bool {
    guard_refusal(r) || drift_refusal(r)
}

fn sorted(read: &dyn crate::kv::KvRead) -> Result<Vec<RequestRecord>> {
    let mut all = all_requests(read)?;
    all.sort_by_key(|r| r.sequence);
    Ok(all)
}

fn set(values: &[String]) -> BTreeSet<&str> {
    values.iter().map(String::as_str).collect()
}

/// Every text of the given lists, to check them for a NUL byte together.
fn texts_of<'a>(lists: &[&'a [String]]) -> Vec<&'a str> {
    lists
        .iter()
        .flat_map(|l| l.iter().map(String::as_str))
        .collect()
}

impl Store {
    /// `listFactExtractionRequests(sourceIds, digests)`: the uncompacted `extract_facts` requests of the sources whose
    /// intent is a managed fact entity with one of the input digests, by sequence, as `{ source_id, input_digest, slug,
    /// state, error_code, error_message, batch_key }`.
    pub fn list_fact_extraction_requests(
        &self,
        source_ids: &[String],
        digests: &[String],
    ) -> Result<Value> {
        no_nul_pg(&texts_of(&[source_ids, digests]))?;
        let (scope, digests) = (set(source_ids), set(digests));
        let read = self.read()?;
        Ok(Value::Array(
            sorted(&*read)?
                .iter()
                .filter(|r| {
                    r.operation == "extract_facts"
                        && scope.contains(r.source_id.as_str())
                        && !extra_bool(r, "compacted")
                        && !r.intent.is_null()
                        && text_of(Some(&r.intent), "kind").as_deref()
                            == Some("managed_facts_entity")
                        && text_of(Some(&r.intent), "inputDigest")
                            .is_some_and(|d| digests.contains(d.as_str()))
                })
                .map(|r| {
                    json!({
                        "source_id": r.source_id,
                        "input_digest": text_of(Some(&r.intent), "inputDigest"),
                        "slug": r.slug,
                        "state": r.state,
                        "error_code": r.error_code,
                        "error_message": r.error_message, "batch_key": text_of(Some(&r.intent), "batchKey"),
                    })
                })
                .collect(),
        ))
    }

    /// `listLostCallerWrites(sourceIds, replayable)`: the uncompacted caller writes of the sources a writer guard or a
    /// source drift refused, among the `replayable` operations (a `put_page` carrying an intent kind is the owner's, not
    /// the caller's), by sequence, as `{ id, request_id, source_id, slug, operation, digest, sequence, reason, unpinned,
    /// stale_revision }`.
    pub fn list_lost_caller_writes(
        &self,
        source_ids: &[String],
        replayable: &[String],
    ) -> Result<Value> {
        no_nul_pg(&texts_of(&[source_ids, replayable]))?;
        let (scope, replayable) = (set(source_ids), set(replayable));
        let read = self.read()?;
        let mut rows = Vec::new();
        for r in sorted(&*read)? {
            let owner_put = r.operation == "put_page"
                && r.intent.as_object().is_some_and(|o| o.contains_key("kind"));
            if !(scope.contains(r.source_id.as_str())
                && !extra_bool(&r, "compacted")
                && !r.intent.is_null()
                && refused(&r)
                && replayable.contains(r.operation.as_str())
                && !owner_put)
            {
                continue;
            }
            let unpinned = r.operation == "remember"
                && !r.intent.get("entity_slug").is_some_and(Value::is_string);
            // The SQL's three-valued `AND`: a put_page whose intent has no `expected_revision` key at all is
            // `NULL` while the page is live (`jsonb_typeof` of a missing key is NULL, and a missing value
            // differs from any revision), and false once the page is gone; a present non-string value is false.
            let stale_revision = if r.operation != "put_page" {
                json!(false)
            } else {
                let live = || -> Result<Option<String>> {
                    Ok(read_page(&*read, &r.source_id, &r.slug)?
                        .filter(|p| p.deleted_at_us.is_none())
                        .map(|p| p.knowledge_revision))
                };
                match r.intent.get("expected_revision") {
                    Some(Value::String(expected)) => {
                        json!(live()?.as_deref() != Some(expected.as_str()))
                    }
                    Some(_) => json!(false),
                    None => {
                        if live()?.is_some() {
                            Value::Null
                        } else {
                            json!(false)
                        }
                    }
                }
            };
            rows.push(json!({
                "id": r.id,
                "request_id": r.request_id,
                "source_id": r.source_id,
                "slug": r.slug,
                "operation": r.operation,
                "digest": r.digest,
                "sequence": r.sequence.to_string(),
                "reason": if r.state == "conflict" { "source_changed" } else { "writer_guard" },
                "unpinned": unpinned,
                "stale_revision": stale_revision,
            }));
        }
        Ok(Value::Array(rows))
    }

    /// `listCommittedSlugSpans(sourceIds, slugs, removals)`: per (source, slug) among `slugs`, the newest committed
    /// removal (an operation of `removals`) and the newest committed request, as sequence text, in (source, slug) order.
    pub fn list_committed_slug_spans(
        &self,
        source_ids: &[String],
        slugs: &[String],
        removals: &[String],
    ) -> Result<Value> {
        no_nul_pg(&texts_of(&[source_ids, slugs, removals]))?;
        let (scope, slugs, removals) = (set(source_ids), set(slugs), set(removals));
        let read = self.read()?;
        let mut spans: BTreeMap<(&str, &str), (Option<u64>, u64)> = BTreeMap::new();
        let all = all_requests(&*read)?;
        for r in all.iter().filter(|r| {
            r.state == "committed"
                && scope.contains(r.source_id.as_str())
                && slugs.contains(r.slug.as_str())
        }) {
            let span = spans.entry((&r.source_id, &r.slug)).or_insert((None, 0));
            if removals.contains(r.operation.as_str()) {
                span.0 = Some(span.0.map_or(r.sequence, |m| m.max(r.sequence)));
            }
            span.1 = span.1.max(r.sequence);
        }
        Ok(Value::Array(
            spans
                .into_iter()
                .map(|((source_id, slug), (removal, write))| {
                    json!({
                        "source_id": source_id,
                        "slug": slug,
                        "removal": removal.map(|n| n.to_string()),
                        "write": write.to_string(),
                    })
                })
                .collect(),
        ))
    }

    /// `listCommittedDigestSpans(sourceIds, slugs, digests)`: per (source, slug, digest) among `slugs` and `digests`,
    /// the newest committed request's sequence text, in key order.
    pub fn list_committed_digest_spans(
        &self,
        source_ids: &[String],
        slugs: &[String],
        digests: &[String],
    ) -> Result<Value> {
        no_nul_pg(&texts_of(&[source_ids, slugs, digests]))?;
        let (scope, slugs, digests) = (set(source_ids), set(slugs), set(digests));
        let read = self.read()?;
        let mut spans: BTreeMap<(&str, &str, &str), u64> = BTreeMap::new();
        let all = all_requests(&*read)?;
        for r in all.iter().filter(|r| {
            r.state == "committed"
                && scope.contains(r.source_id.as_str())
                && slugs.contains(r.slug.as_str())
                && digests.contains(r.digest.as_str())
        }) {
            let same = spans.entry((&r.source_id, &r.slug, &r.digest)).or_insert(0);
            *same = (*same).max(r.sequence);
        }
        Ok(Value::Array(
            spans
                .into_iter()
                .map(|((source_id, slug, digest), same)| {
                    json!({
                        "source_id": source_id,
                        "slug": slug,
                        "digest": digest,
                        "same": same.to_string(),
                    })
                })
                .collect(),
        ))
    }

    /// `listLaterRequestCounts(ids)`: per (source, slug) of the requests `ids` name, how many requests of that page came
    /// after the earliest of them, in (source, slug) order; a page nothing came after is left out.
    pub fn list_later_request_counts(&self, ids: &[String]) -> Result<Value> {
        no_nul_pg(&texts_of(&[ids]))?;
        let ids = ids
            .iter()
            .map(|id| uuid_param(id, "listLaterRequestCounts id"))
            .collect::<Result<BTreeSet<_>>>()?;
        let read = self.read()?;
        let all = all_requests(&*read)?;
        let mut earliest: BTreeMap<(&str, &str), u64> = BTreeMap::new();
        for r in all.iter().filter(|r| ids.contains(&r.id.to_lowercase())) {
            let at = earliest
                .entry((&r.source_id, &r.slug))
                .or_insert(r.sequence);
            *at = (*at).min(r.sequence);
        }
        Ok(Value::Array(
            earliest
                .into_iter()
                .filter_map(|((source_id, slug), sequence)| {
                    let later = all
                        .iter()
                        .filter(|c| {
                            c.source_id == source_id && c.slug == slug && c.sequence > sequence
                        })
                        .count();
                    (later > 0)
                        .then(|| json!({ "source_id": source_id, "slug": slug, "later": later }))
                })
                .collect(),
        ))
    }

    /// `readPageUpdatedAfter(sourceId, slug, at)`: `{ later }` whether the page (live or soft-deleted) was updated after
    /// `at`, or null when it does not exist. `at` is read as the `::timestamptz` cast reads it, to the microsecond.
    pub fn read_page_updated_after(&self, source_id: &str, slug: &str, at: &str) -> Result<Value> {
        no_nul_pg(&[source_id, slug, at])?;
        // The cast is read before the page is looked up, so a bad `at` is the error even for a missing page.
        let at = parse_timestamptz(at)?;
        let read = self.read()?;
        Ok(read_page(&*read, source_id, slug)?
            .map_or(Value::Null, |p| json!({ "later": p.updated_at_us > at })))
    }

    /// `listSupersedingRequests(ids)`: for each request `ids` name that a later request supersedes, `{ id, state,
    /// operation, same_intent }` of the first such request (the same digest committed first, then the same digest, then
    /// the lowest sequence), by the named request's sequence.
    pub fn list_superseding_requests(&self, ids: &[String]) -> Result<Value> {
        no_nul_pg(&texts_of(&[ids]))?;
        let ids = ids
            .iter()
            .map(|id| uuid_param(id, "listSupersedingRequests id"))
            .collect::<Result<BTreeSet<_>>>()?;
        let read = self.read()?;
        let all = sorted(&*read)?;
        let journal = Journal::new(&all);
        let rules = rules();
        let mut rows = Vec::new();
        for r in all.iter().filter(|r| ids.contains(&r.id.to_lowercase())) {
            let mut later = journal.superseding(r, &rules);
            later.sort_by_key(|c| {
                (
                    !(c.digest == r.digest && c.state == "committed"),
                    c.digest != r.digest,
                    c.sequence,
                )
            });
            if let Some(c) = later.first() {
                rows.push(json!({
                    "id": r.id,
                    "state": c.state,
                    "operation": c.operation,
                    "same_intent": c.digest == r.digest,
                }));
            }
        }
        Ok(Value::Array(rows))
    }
}
