//! The stale-fact backfill (`gbrain embed --stale --facts`, src/core/embed-facts.ts): its census,
//! its batch read and its guarded vector install. All three read the embeddable-fact scan of
//! `countStaleFactEmbeddings` (`embeddable_staleness`) over one source. As `eligibleFactEmbedding`
//! does on Postgres, all three skip the facts of a source that is gone or archived.
//!
//! A batch row carries a `version`: an opaque monotonic fact-write token. The install writes a vector only while the row still has that version and is still
//! embeddable and stale, so a fact that changed while its batch was at the provider keeps its row.
//! Postgres and PGLite answer `xmin::text` instead; a token is compared only within one engine.

use serde::Deserialize;
use serde_json::{Value, json};

use super::embedding::{md5_hex, parse_vector, to_halfvec};
use super::purge::{earliest_covering, unbacked};
use super::{
    AUDIT_ROW_SOURCES, BY_SOURCE, FactRecord, fact_write_token, read_fact, text_key, with_id,
    write_fact,
};
use crate::Store;
use crate::config::read_config;
use crate::error::{Result, StoreError};
use crate::keys::be8;
use crate::kv::KvRead;
use crate::kv::for_each_prefix_paged_from;
use crate::links::no_nul;
use crate::pages::read_page;
use crate::sources::read_source;
use crate::trust::fingerprint::WithdrawalMatcher;
use crate::trust::withdrawals::{LedgerCache, withdrawal_time};

/// `readStaleFactEmbeddingCensus(opts)` and the scan fields of the other two members.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct StaleFactQuery {
    pub source_id: String,
    pub model: String,
    pub dims: f64,
    /// `listStaleFactEmbeddingBatch`: ids after this one, up to `last_id`, at most `limit`.
    pub after_id: String,
    pub last_id: String,
    pub limit: f64,
}

/// One row `installFactEmbeddings` writes: the fact id, the version its batch read, the vector literal.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct InstallRow {
    pub id: String,
    pub version: String,
    pub embedding: String,
}

/// The configuration the run started under (the `config` values as text).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ExpectedConfig {
    pub model: String,
    pub dims: String,
}

/// `installFactEmbeddings(opts)`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallQuery {
    pub source_id: String,
    /// The active source incarnation the caller locked before invoking the embedding provider.
    pub incarnation: String,
    pub model: String,
    pub dims: f64,
    pub column_type: String,
    pub expect: ExpectedConfig,
    pub rows: Vec<InstallRow>,
}

/// A fact id as Postgres reads `$n::bigint`; a negative id names no row.
fn fact_id(op: &str, text: &str) -> Result<Option<u64>> {
    let value: i64 = text.trim().parse().map_err(|_| {
        StoreError::invalid(format!(
            "{op}: invalid input syntax for type bigint: \"{text}\""
        ))
    })?;
    Ok(u64::try_from(value).ok())
}

fn embedding_dims(op: &str, dims: f64) -> Result<i64> {
    if !dims.is_finite() || dims.fract() != 0.0 || dims.abs() > f64::from(i32::MAX) {
        return Err(StoreError::invalid(format!(
            "{op}: invalid input syntax for type integer: \"{dims}\" (dims)"
        )));
    }
    Ok(dims as i64)
}

/// The current base's `eligibleFactEmbeddingBase AND staleFactEmbedding` (master's batch
/// `candidate`, which does not look at withdrawals): `None` when the fact is not embeddable,
/// else whether its vector is stale. The CAS rechecks it under the write statement.
fn stale_candidate(
    read: &dyn KvRead,
    row: &FactRecord,
    model: &str,
    dims: i64,
    now: i64,
) -> Result<Option<bool>> {
    if row.expired_at_us.is_some()
        || row.superseded_by.is_some()
        || row.valid_until_us.is_some_and(|until| until <= now)
        || AUDIT_ROW_SOURCES.contains(&row.source.as_str())
    {
        return Ok(None);
    }
    if let Some(slug) = row.source_markdown_slug.as_deref()
        && read_page(read, &row.source_id, slug)?.is_some_and(|page| page.deleted_at_us.is_some())
    {
        return Ok(None);
    }
    Ok(Some(
        row.embedding.is_none()
            || row.embedding_model.as_deref() != Some(model)
            || row.embedded_text_hash.as_deref() != Some(md5_hex(&row.fact).as_str())
            || row.embedding.as_ref().map(|v| v.len() as i64) != Some(dims),
    ))
}

/// `notWithdrawnEmbeddingFactSql`, negated: whether a withdrawal covers the fact by forget's one rule,
/// [`earliest_covering`] (`withdrawalCoversRowSql`): a member-page fact by its page alone, any other fact by `*`,
/// its entity, the owned memory page it sits on (the scope page), or, on an unbacked name key, any subject but an
/// owned memory page. The ledger is the withdrawals of the fact's source and visibility with one of the claim's
/// current and v1 fingerprints ([`WithdrawalMatcher::hashes`], the hashes `withdrawals_of` reads too). The keyed
/// subjects are read by direct key lookups. A fact on an unbacked name key can match any subject, so it takes its
/// claim's rows from `ledgers`, which reads each source and visibility's ledger once per call, not once per fact.
pub(super) fn embedding_withdrawn(
    read: &dyn KvRead,
    row: &FactRecord,
    ledgers: &mut LedgerCache,
) -> Result<bool> {
    let slug = row.source_markdown_slug.as_deref();
    let member = slug.is_some_and(|slug| slug.starts_with("memory/members/"));
    let ledger = if !member && unbacked(read, row)? {
        ledgers.withdrawals_of(read, &row.source_id, &row.visibility, &row.fact)?
    } else {
        let hashes = WithdrawalMatcher::load(read)?.hashes(&row.fact);
        let mut subjects = vec!["*", row.entity_slug.as_deref().unwrap_or("*")];
        subjects.extend(slug);
        subjects.dedup();
        let mut ledger = Vec::new();
        for subject in subjects {
            for hash in &hashes {
                if let Some(at) =
                    withdrawal_time(read, &row.source_id, &row.visibility, subject, hash)?
                {
                    ledger.push((subject.to_string(), at));
                }
            }
        }
        ledger
    };
    Ok(earliest_covering(read, row, &ledger)?.is_some())
}

/// The current base's `eligibleFactEmbedding AND staleFactEmbedding`: a stale candidate that no
/// withdrawal covers (the census and the install recheck).
fn embeddable_staleness(
    read: &dyn KvRead,
    row: &FactRecord,
    model: &str,
    dims: i64,
    now: i64,
    ledgers: &mut LedgerCache,
) -> Result<Option<bool>> {
    match stale_candidate(read, row, model, dims, now)? {
        Some(stale) if !embedding_withdrawn(read, row, ledgers)? => Ok(Some(stale)),
        _ => Ok(None),
    }
}

impl Store {
    /// The stale candidate facts of `q.source_id` with `after < id <= last`, in id order (none for
    /// a source that does not exist or is archived), each with whether no withdrawal covers it.
    /// Staleness is judged only inside that window.
    fn stale_source_facts(
        &self,
        op: &str,
        q: &StaleFactQuery,
        read: &dyn KvRead,
        (after, last): (u64, u64),
        f: &mut dyn FnMut(&FactRecord, bool) -> bool,
    ) -> Result<()> {
        no_nul(
            op,
            &[
                ("sourceId", q.source_id.as_str()),
                ("model", q.model.as_str()),
            ],
        )?;
        let dims = embedding_dims(op, q.dims)?;
        let now = self.env.now_micros();
        let Some(source) = read_source(read, &q.source_id)? else {
            return Ok(());
        };
        if source.archived {
            return Ok(());
        }
        // The source index is keyed by big-endian id, so the walk starts at the first id after
        // `after`, reads each fact in id order, and stops past `last`.
        let Some(first) = after.checked_add(1) else {
            return Ok(());
        };
        let prefix = text_key(BY_SOURCE, &[&source.id]);
        let from = with_id(prefix.clone(), first);
        let mut ledgers = LedgerCache::default();
        for_each_prefix_paged_from(read, &prefix, &from, 64, &mut |k, _| {
            let Some(id) = k.get(prefix.len()..).and_then(be8) else {
                return Ok(true);
            };
            if id > last {
                return Ok(false);
            }
            let Some(row) = read_fact(read, id)? else {
                return Ok(true);
            };
            if stale_candidate(read, &row, &q.model, dims, now)? != Some(true) {
                return Ok(true);
            }
            Ok(f(&row, !embedding_withdrawn(read, &row, &mut ledgers)?))
        })
    }

    /// `readStaleFactEmbeddingCensus({ sourceId, model, dims })`: `{ count, lastId }`, the number
    /// of stale embeddable facts of the source and the largest of their ids (`'0'` when none).
    pub fn read_stale_fact_embedding_census(&self, q: &StaleFactQuery) -> Result<Value> {
        let read = self.read()?;
        let (mut count, mut last) = (0u64, 0u64);
        self.stale_source_facts(
            "readStaleFactEmbeddingCensus",
            q,
            &*read,
            (0, u64::MAX),
            &mut |row, not_withdrawn| {
                if not_withdrawn {
                    count += 1;
                    last = last.max(row.id);
                }
                true
            },
        )?;
        Ok(json!({ "count": count, "lastId": last.to_string() }))
    }

    /// `listStaleFactEmbeddingBatch({ sourceId, model, dims, afterId, lastId, limit })`: the stale
    /// candidate facts of the source with `afterId < id <= lastId`, by id, at most `limit`, each
    /// as `{ id, fact, version, not_withdrawn }`. As master's batch SQL, the window and the limit
    /// count withdrawn candidates too: a withdrawn fact comes back with `not_withdrawn: false`
    /// (the caller drops it), never silently left out.
    pub fn list_stale_fact_embedding_batch(&self, q: &StaleFactQuery) -> Result<Vec<Value>> {
        const OP: &str = "listStaleFactEmbeddingBatch";
        let after = fact_id(OP, &q.after_id)?.unwrap_or(0);
        let last = fact_id(OP, &q.last_id)?;
        if !q.limit.is_finite() || q.limit.fract() != 0.0 || q.limit < 0.0 {
            return Err(StoreError::invalid(format!(
                "{OP}: LIMIT must be a non-negative integer, not {}",
                q.limit
            )));
        }
        let limit = q.limit as usize;
        let read = self.read()?;
        let mut out = Vec::new();
        let Some(last) = last else { return Ok(out) };
        let mut failure = None;
        self.stale_source_facts(OP, q, &*read, (after, last), &mut |row, not_withdrawn| {
            if out.len() >= limit {
                return false;
            }
            match fact_write_token(&*read, row.id) {
                Ok(Some(version)) => out.push(
                    json!({ "id": row.id.to_string(), "fact": row.fact, "version": version, "not_withdrawn": not_withdrawn }),
                ),
                Ok(None) => {}
                Err(error) => {
                    failure = Some(error);
                    return false;
                }
            }
            // A full batch stops here, as `LIMIT` does, instead of reading the fresh tail.
            out.len() < limit
        })?;
        failure.map_or(Ok(out), Err)
    }

    /// `installFactEmbeddings(opts)`: in one write, when the configuration still records
    /// `expect.model` and `expect.dims` and embeddings are not turned off (`embedding_disabled`
    /// unset or `'false'`), writes each row's vector (cast to `halfvec(dims)`), `embedding_model`,
    /// `embedded_text_hash = md5(fact)` and `embedded_at` onto the fact while it is in the
    /// source, still has the version its batch read, and is still embeddable and stale. A source
    /// identity or configuration change is an error, matching the caller's reviewed-run contract;
    /// it is never silently converted into a donor-style `config_changed` status. The returned
    /// `installed` count is the number of version-token CAS wins.
    pub fn install_fact_embeddings(&self, q: &InstallQuery) -> Result<Value> {
        const OP: &str = "installFactEmbeddings";
        no_nul(
            OP,
            &[
                ("sourceId", q.source_id.as_str()),
                ("incarnation", q.incarnation.as_str()),
                ("model", q.model.as_str()),
            ],
        )?;
        if q.column_type != "halfvec" {
            return Err(StoreError::invalid(format!(
                "{OP}: the facts vector column is halfvec, not {}",
                q.column_type
            )));
        }
        let dims = embedding_dims(OP, q.dims)?;
        let width = usize::try_from(dims)
            .map_err(|_| StoreError::invalid(format!("{OP}: dimensions must be positive")))?;
        let mut rows = Vec::with_capacity(q.rows.len());
        for row in &q.rows {
            rows.push((fact_id(OP, &row.id)?, row));
        }
        let trust = self.write_trust()?;
        let now = self.env.now_micros();
        self.write(|tx| {
            let model = read_config(&*tx, "embedding_model")?;
            let dims_text = read_config(&*tx, "embedding_dimensions")?;
            let disabled = read_config(&*tx, "embedding_disabled")?;
            // The scan's model and width must be the ones `expect` pins, so a row is never
            // stamped with a model the check did not see.
            if q.model != q.expect.model
                || q.expect.dims.trim().parse::<f64>().ok() != Some(q.dims)
                || model.as_deref() != Some(q.expect.model.as_str())
                || dims_text.as_deref() != Some(q.expect.dims.as_str())
                || disabled.as_deref().is_some_and(|d| d != "false")
            {
                return Err(StoreError::invalid(
                    "Embedding model changed during fact backfill; rerun the scoped preview",
                ));
            }
            let source_is_current = read_source(&*tx, &q.source_id)?
                .is_some_and(|source| !source.archived && source.incarnation == q.incarnation);
            if !source_is_current {
                return Err(StoreError::invalid(
                    "Source identity changed during fact backfill; rerun the scoped preview",
                ));
            }
            let mut installed = 0u64;
            // The install writes facts only, so the withdrawal ledgers read here hold for the whole write.
            let mut ledgers = LedgerCache::default();
            for (id, row) in &rows {
                let Some(id) = *id else { continue };
                if fact_write_token(&*tx, id)?.as_deref() != Some(row.version.as_str()) {
                    continue;
                }
                let Some(old) = read_fact(&*tx, id)? else {
                    continue;
                };
                if old.source_id != q.source_id
                    || embeddable_staleness(&*tx, &old, &q.model, dims, now, &mut ledgers)?
                        != Some(true)
                {
                    continue;
                }
                let mut new = old.clone();
                new.embedding = Some(to_halfvec(&parse_vector(&row.embedding)?, Some(width))?);
                new.embedding_model = Some(q.model.clone());
                new.embedded_text_hash = Some(md5_hex(&old.fact));
                new.embedded_at_us = Some(now);
                write_fact(tx, &trust, Some(&old), &new)?;
                installed += 1;
            }
            Ok(json!({ "installed": installed }))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::facts::InsertFactArgs;
    use crate::sources::SourceInput;
    use crate::test_support::store;

    #[test]
    fn install_rechecks_source_and_config_and_counts_only_version_token_cas_wins() {
        let s = store();
        let source = s
            .upsert_source(&SourceInput {
                id: "default".into(),
                ..SourceInput::default()
            })
            .unwrap();
        s.set_config("embedding_model", "m1").unwrap();
        s.set_config("embedding_dimensions", "2").unwrap();
        let id = s
            .insert_fact(
                &serde_json::from_value::<InsertFactArgs>(json!({
                    "input": { "fact": "a current fact", "visibility": "world", "source": "chat" },
                    "sourceId": "default",
                }))
                .unwrap(),
            )
            .unwrap()["id"]
            .as_u64()
            .unwrap();
        let scan = StaleFactQuery {
            source_id: "default".into(),
            model: "m1".into(),
            dims: 2.0,
            after_id: "0".into(),
            last_id: id.to_string(),
            limit: 1.0,
        };
        let row = s
            .list_stale_fact_embedding_batch(&scan)
            .unwrap()
            .pop()
            .unwrap();
        let install = |version: String| InstallQuery {
            source_id: "default".into(),
            incarnation: source.incarnation.clone(),
            model: "m1".into(),
            dims: 2.0,
            column_type: "halfvec".into(),
            expect: ExpectedConfig {
                model: "m1".into(),
                dims: "2".into(),
            },
            rows: vec![InstallRow {
                id: id.to_string(),
                version,
                embedding: "[1,2]".into(),
            }],
        };
        assert_eq!(
            s.install_fact_embeddings(&install(row["version"].as_str().unwrap().into()))
                .unwrap(),
            json!({ "installed": 1 })
        );
        // The completed row is no longer stale, so replaying its old token is a zero-winner CAS.
        assert_eq!(
            s.install_fact_embeddings(&install(row["version"].as_str().unwrap().into()))
                .unwrap(),
            json!({ "installed": 0 })
        );
        let mut wrong_source = install(row["version"].as_str().unwrap().into());
        wrong_source.incarnation = "different-incarnation".into();
        assert!(
            s.install_fact_embeddings(&wrong_source)
                .unwrap_err()
                .to_string()
                .contains("Source identity changed during fact backfill")
        );
        s.set_config("embedding_model", "m2").unwrap();
        assert!(
            s.install_fact_embeddings(&install(row["version"].as_str().unwrap().into()))
                .unwrap_err()
                .to_string()
                .contains("Embedding model changed during fact backfill")
        );
    }

    #[test]
    fn batch_returns_a_withdrawn_candidate_flagged_and_counts_it_toward_the_limit() {
        let s = store();
        s.upsert_source(&SourceInput {
            id: "default".into(),
            ..SourceInput::default()
        })
        .unwrap();
        s.set_config("embedding_model", "m1").unwrap();
        s.set_config("embedding_dimensions", "2").unwrap();
        let insert = |fact: &str| {
            s.insert_fact(
                &serde_json::from_value::<InsertFactArgs>(json!({
                    "input": { "fact": fact, "visibility": "private", "source": "chat" },
                    "sourceId": "default",
                }))
                .unwrap(),
            )
            .unwrap()["id"]
                .as_u64()
                .unwrap()
        };
        let withdrawn = insert("a withdrawn fact");
        let control = insert("a control fact");
        assert!(
            s.insert_fact_withdrawal("default", "private", "a withdrawn fact", "*", None)
                .unwrap()
        );
        let scan = |limit: f64| StaleFactQuery {
            source_id: "default".into(),
            model: "m1".into(),
            dims: 2.0,
            after_id: "0".into(),
            last_id: control.to_string(),
            limit,
        };
        // Master's census filters withdrawals; its batch does not and flags them instead.
        assert_eq!(
            s.read_stale_fact_embedding_census(&scan(10.0)).unwrap(),
            json!({ "count": 1, "lastId": control.to_string() })
        );
        let flags = |limit: f64| {
            s.list_stale_fact_embedding_batch(&scan(limit))
                .unwrap()
                .iter()
                .map(|row| {
                    (
                        row["id"].as_str().unwrap().to_string(),
                        row["not_withdrawn"].clone(),
                    )
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            flags(10.0),
            vec![
                (withdrawn.to_string(), json!(false)),
                (control.to_string(), json!(true))
            ]
        );
        assert_eq!(flags(1.0), vec![(withdrawn.to_string(), json!(false))]);
    }

    /// A full batch ends its scan at its last row, as master's `LIMIT` does: a fresh tail after
    /// that row is never read (review finding outside-voice#15).
    #[test]
    fn a_full_batch_reads_no_fact_past_its_last_row() {
        let (s, kv) = crate::test_support::counting_store(&[crate::keys::FACT, super::super::ROW]);
        s.set_config("embedding_model", "m1").unwrap();
        s.set_config("embedding_dimensions", "2").unwrap();
        let source = s
            .upsert_source(&SourceInput {
                id: "default".into(),
                ..SourceInput::default()
            })
            .unwrap();
        let insert = |fact: &str| {
            s.insert_fact(
                &serde_json::from_value::<InsertFactArgs>(json!({
                    "input": { "fact": fact, "visibility": "world", "source": "chat" },
                    "sourceId": "default",
                }))
                .unwrap(),
            )
            .unwrap()["id"]
                .as_u64()
                .unwrap()
        };
        let stale = insert("the one stale fact");
        let tail: Vec<u64> = (0..20)
            .map(|n| insert(&format!("fresh fact {n}")))
            .collect();
        let last = *tail.last().unwrap();
        let scan = |after: u64, limit: f64| StaleFactQuery {
            source_id: "default".into(),
            model: "m1".into(),
            dims: 2.0,
            after_id: after.to_string(),
            last_id: last.to_string(),
            limit,
        };
        let rows = s
            .list_stale_fact_embedding_batch(&scan(stale, 100.0))
            .unwrap()
            .iter()
            .map(|row| InstallRow {
                id: row["id"].as_str().unwrap().into(),
                version: row["version"].as_str().unwrap().into(),
                embedding: "[1,2]".into(),
            })
            .collect::<Vec<_>>();
        assert_eq!(rows.len(), 20);
        let installed = s
            .install_fact_embeddings(&InstallQuery {
                source_id: "default".into(),
                incarnation: source.incarnation.clone(),
                model: "m1".into(),
                dims: 2.0,
                column_type: "halfvec".into(),
                expect: ExpectedConfig {
                    model: "m1".into(),
                    dims: "2".into(),
                },
                rows,
            })
            .unwrap();
        assert_eq!(installed, json!({ "installed": 20 }));

        kv.take();
        let batch = s.list_stale_fact_embedding_batch(&scan(0, 1.0)).unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0]["id"], json!(stale.to_string()));
        // The one row is read twice (its record, then its write token); no tail row is read.
        assert_eq!(kv.take(), 2);
    }

    /// GST-2346: a fact on a member page is covered by its page's own withdrawals alone, so a `*`
    /// withdrawal of the same claim leaves it embeddable (`w.subject = ANY(ARRAY[source_markdown_slug])`).
    #[test]
    fn a_member_page_fact_is_withdrawn_only_by_its_own_page() {
        let s = store();
        s.upsert_source(&SourceInput {
            id: "default".into(),
            ..SourceInput::default()
        })
        .unwrap();
        s.set_config("embedding_model", "m1").unwrap();
        s.set_config("embedding_dimensions", "2").unwrap();
        let page = "memory/members/alice-example";
        // `insertFacts` writes `source_markdown_slug` (`insertFact` does not).
        let id = s
            .insert_facts(
                &serde_json::from_value::<crate::facts::InsertFactsArgs>(json!({
                    "sourceId": "default",
                    "rows": [{ "fact": "a member fact", "visibility": "private", "source": "chat",
                        "source_markdown_slug": page }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_u64()
            .unwrap();
        let scan = StaleFactQuery {
            source_id: "default".into(),
            model: "m1".into(),
            dims: 2.0,
            after_id: "0".into(),
            last_id: id.to_string(),
            limit: 10.0,
        };
        let not_withdrawn =
            || s.list_stale_fact_embedding_batch(&scan).unwrap()[0]["not_withdrawn"].clone();
        assert!(
            s.insert_fact_withdrawal("default", "private", "a member fact", "*", None)
                .unwrap()
        );
        assert_eq!(not_withdrawn(), json!(true));
        assert_eq!(
            s.read_stale_fact_embedding_census(&scan).unwrap()["count"],
            json!(1)
        );
        assert!(
            s.insert_fact_withdrawal("default", "private", "a member fact", page, None)
                .unwrap()
        );
        assert_eq!(not_withdrawn(), json!(false));
        assert_eq!(
            s.read_stale_fact_embedding_census(&scan).unwrap()["count"],
            json!(0)
        );
    }

    #[test]
    fn stale_embedding_token_rejects_an_aba_metadata_restore() {
        let s = store();
        s.upsert_source(&SourceInput {
            id: "default".into(),
            ..SourceInput::default()
        })
        .unwrap();
        s.set_config("embedding_model", "m1").unwrap();
        s.set_config("embedding_dimensions", "2").unwrap();
        let id = s.insert_fact(&serde_json::from_value::<InsertFactArgs>(json!({
            "input": { "fact": "same text", "visibility": "world", "source": "chat", "context": "before" },
            "sourceId": "default",
        })).unwrap()).unwrap()["id"].as_u64().unwrap();
        let query = StaleFactQuery {
            source_id: "default".into(),
            model: "m1".into(),
            dims: 2.0,
            after_id: "0".into(),
            last_id: id.to_string(),
            limit: 1.0,
        };
        let stale = s
            .list_stale_fact_embedding_batch(&query)
            .unwrap()
            .pop()
            .unwrap();
        let stale_version = stale["version"].as_str().unwrap().to_string();
        let trust = s.write_trust().unwrap();
        s.write(|tx| {
            let old = read_fact(&*tx, id)?.unwrap();
            let mut changed = old.clone();
            changed.context = Some("changed".into());
            write_fact(tx, &trust, Some(&old), &changed)?;
            let current = read_fact(&*tx, id)?.unwrap();
            write_fact(tx, &trust, Some(&current), &old)
        })
        .unwrap();
        let now = s
            .list_stale_fact_embedding_batch(&query)
            .unwrap()
            .pop()
            .unwrap();
        assert_ne!(
            now["version"], stale_version,
            "the ABA restore must receive a new opaque token"
        );
        let source = read_source(&*s.read().unwrap(), "default")
            .unwrap()
            .unwrap();
        let result = s
            .install_fact_embeddings(&InstallQuery {
                source_id: "default".into(),
                incarnation: source.incarnation,
                model: "m1".into(),
                dims: 2.0,
                column_type: "halfvec".into(),
                expect: ExpectedConfig {
                    model: "m1".into(),
                    dims: "2".into(),
                },
                rows: vec![InstallRow {
                    id: id.to_string(),
                    version: stale_version,
                    embedding: "[1,2]".into(),
                }],
            })
            .unwrap();
        assert_eq!(result, json!({ "installed": 0 }));
        assert!(
            read_fact(&*s.read().unwrap(), id)
                .unwrap()
                .unwrap()
                .embedding
                .is_none()
        );
    }

    #[test]
    fn legacy_embedding_token_is_replaced_on_first_fact_write_and_cannot_win_an_aba_install() {
        let s = store();
        s.upsert_source(&SourceInput {
            id: "default".into(),
            ..SourceInput::default()
        })
        .unwrap();
        s.set_config("embedding_model", "m1").unwrap();
        s.set_config("embedding_dimensions", "2").unwrap();
        let id = s.insert_fact(&serde_json::from_value::<InsertFactArgs>(json!({
            "input": { "fact": "legacy text", "visibility": "world", "source": "chat", "context": "before" },
            "sourceId": "default",
        })).unwrap()).unwrap()["id"].as_u64().unwrap();
        // This is the only direct fact-key write path besides facts.rs, and it is test-only
        // fixture setup. Removing the token models an old persisted row, not a production bypass.
        s.write(|tx| tx.delete(&super::super::fact_write_token_key(id)))
            .unwrap();
        let query = StaleFactQuery {
            source_id: "default".into(),
            model: "m1".into(),
            dims: 2.0,
            after_id: "0".into(),
            last_id: id.to_string(),
            limit: 1.0,
        };
        let stale = s
            .list_stale_fact_embedding_batch(&query)
            .unwrap()
            .pop()
            .unwrap();
        let stale_version = stale["version"].as_str().unwrap().to_string();
        assert!(stale_version.starts_with("legacy:"));
        let trust = s.write_trust().unwrap();
        s.write(|tx| {
            let old = read_fact(&*tx, id)?.unwrap();
            let mut changed = old.clone();
            changed.context = Some("changed".into());
            write_fact(tx, &trust, Some(&old), &changed)?;
            let current = read_fact(&*tx, id)?.unwrap();
            write_fact(tx, &trust, Some(&current), &old)
        })
        .unwrap();
        let source = read_source(&*s.read().unwrap(), "default")
            .unwrap()
            .unwrap();
        let result = s
            .install_fact_embeddings(&InstallQuery {
                source_id: "default".into(),
                incarnation: source.incarnation,
                model: "m1".into(),
                dims: 2.0,
                column_type: "halfvec".into(),
                expect: ExpectedConfig {
                    model: "m1".into(),
                    dims: "2".into(),
                },
                rows: vec![InstallRow {
                    id: id.to_string(),
                    version: stale_version,
                    embedding: "[1,2]".into(),
                }],
            })
            .unwrap();
        assert_eq!(result, json!({ "installed": 0 }));
        assert!(
            read_fact(&*s.read().unwrap(), id)
                .unwrap()
                .unwrap()
                .embedding
                .is_none()
        );
    }

    /// One fact saved by `insertFacts` (`row`), then the withdrawals `(claim subject)` recorded after it, read as
    /// the census count, the batch's `not_withdrawn` flag and the install recheck's `installed` count.
    fn embedding_scan_after_withdrawals(row: Value, withdrawals: &[&str]) -> (Value, Value, Value) {
        let s = store();
        let source = s
            .upsert_source(&SourceInput {
                id: "default".into(),
                ..SourceInput::default()
            })
            .unwrap();
        s.set_config("embedding_model", "m1").unwrap();
        s.set_config("embedding_dimensions", "2").unwrap();
        let fact = row["fact"].as_str().unwrap().to_string();
        let id = s
            .insert_facts(
                &serde_json::from_value::<crate::facts::InsertFactsArgs>(
                    json!({ "sourceId": "default", "rows": [row] }),
                )
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_u64()
            .unwrap();
        let scan = StaleFactQuery {
            source_id: "default".into(),
            model: "m1".into(),
            dims: 2.0,
            after_id: "0".into(),
            last_id: id.to_string(),
            limit: 10.0,
        };
        let version = s.list_stale_fact_embedding_batch(&scan).unwrap()[0]["version"]
            .as_str()
            .unwrap()
            .to_string();
        for subject in withdrawals {
            assert!(
                s.insert_fact_withdrawal("default", "private", &fact, subject, None)
                    .unwrap()
            );
        }
        let census = s.read_stale_fact_embedding_census(&scan).unwrap()["count"].clone();
        let flag = s.list_stale_fact_embedding_batch(&scan).unwrap()[0]["not_withdrawn"].clone();
        let installed = s
            .install_fact_embeddings(&InstallQuery {
                source_id: "default".into(),
                incarnation: source.incarnation.clone(),
                model: "m1".into(),
                dims: 2.0,
                column_type: "halfvec".into(),
                expect: ExpectedConfig {
                    model: "m1".into(),
                    dims: "2".into(),
                },
                rows: vec![InstallRow {
                    id: id.to_string(),
                    version,
                    embedding: "[1,2]".into(),
                }],
            })
            .unwrap()["installed"]
            .clone();
        (census, flag, installed)
    }

    /// Forget's one rule (`withdrawalCoversRowSql`): the scope page's own withdrawal covers a fact on the scope
    /// page, so the census leaves it out, the batch flags it and the install recheck writes no vector.
    #[test]
    fn a_scope_page_withdrawal_keeps_its_fact_out_of_census_batch_and_install() {
        let scope = json!({ "fact": "a scope fact", "visibility": "private", "source": "chat",
            "source_markdown_slug": "memory/scope" });
        assert_eq!(
            embedding_scan_after_withdrawals(scope.clone(), &["people/bob-example"]),
            (json!(1), json!(true), json!(1))
        );
        assert_eq!(
            embedding_scan_after_withdrawals(scope, &["memory/scope"]),
            (json!(0), json!(false), json!(0))
        );
    }

    /// Forget's one rule on an unbacked name key (an entity with no `/` and no live page): a withdrawal under any
    /// subject but an owned memory page covers the fact; a member page's withdrawal does not.
    #[test]
    fn an_unbacked_name_withdrawal_under_another_subject_keeps_its_fact_out_of_census_batch_and_install()
     {
        let unbacked = json!({ "fact": "an unbacked fact", "visibility": "private", "source": "chat",
            "entity_slug": "bob-example" });
        assert_eq!(
            embedding_scan_after_withdrawals(
                unbacked.clone(),
                &["memory/members/alice-example", "memory/scope"]
            ),
            (json!(1), json!(true), json!(1))
        );
        assert_eq!(
            embedding_scan_after_withdrawals(unbacked, &["people/carol-example"]),
            (json!(0), json!(false), json!(0))
        );
    }

    /// A [`KvRead`] that counts the entries its scans visit.
    struct CountingRead<'a> {
        inner: &'a dyn KvRead,
        visited: std::cell::Cell<usize>,
    }

    impl KvRead for CountingRead<'_> {
        fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
            self.inner.get(key)
        }
        fn scan(
            &self,
            start: &[u8],
            end: &[u8],
            reverse: bool,
            f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
        ) -> Result<()> {
            self.inner.scan(start, end, reverse, &mut |k, v| {
                self.visited.set(self.visited.get() + 1);
                f(k, v)
            })
        }
    }

    /// N stale facts on an unbacked name key beside W withdrawals of other claims: one scan call reads the ledger
    /// once (about W entries visited, not N x W), and each fact gets the answer the per-fact ledger read gives.
    #[test]
    fn unbacked_facts_read_the_withdrawal_ledger_once_per_scan_not_once_per_fact() {
        const N: usize = 40;
        const W: usize = 150;
        let s = store();
        s.upsert_source(&SourceInput {
            id: "default".into(),
            ..SourceInput::default()
        })
        .unwrap();
        let rows: Vec<Value> = (0..N)
            .map(|i| {
                json!({ "fact": format!("unbacked claim {i}"), "visibility": "private",
                "source": "chat", "entity_slug": "bob-example" })
            })
            .collect();
        let ids: Vec<u64> = s
            .insert_facts(
                &serde_json::from_value::<crate::facts::InsertFactsArgs>(
                    json!({ "sourceId": "default", "rows": rows }),
                )
                .unwrap(),
            )
            .unwrap()["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| id.as_u64().unwrap())
            .collect();
        for i in 0..W {
            let claim = format!("another claim {i}");
            assert!(
                s.insert_fact_withdrawal("default", "private", &claim, "people/x-example", None)
                    .unwrap()
            );
        }
        // Claim 0 is withdrawn under another subject (covers), claim 1 only on the scope page (does not).
        assert!(
            s.insert_fact_withdrawal(
                "default",
                "private",
                "unbacked claim 0",
                "people/carol-example",
                None
            )
            .unwrap()
        );
        assert!(
            s.insert_fact_withdrawal(
                "default",
                "private",
                "unbacked claim 1",
                "memory/scope",
                None
            )
            .unwrap()
        );
        let read = s.read().unwrap();
        let facts: Vec<FactRecord> = ids
            .iter()
            .map(|id| read_fact(&*read, *id).unwrap().unwrap())
            .collect();
        let per_fact = CountingRead {
            inner: &*read,
            visited: 0.into(),
        };
        let expected: Vec<bool> = facts
            .iter()
            .map(|row| {
                let ledger = crate::trust::withdrawals::withdrawals_of(
                    &per_fact,
                    &row.source_id,
                    &row.visibility,
                    &row.fact,
                )
                .unwrap();
                earliest_covering(&per_fact, row, &ledger)
                    .unwrap()
                    .is_some()
            })
            .collect();
        let counted = CountingRead {
            inner: &*read,
            visited: 0.into(),
        };
        let mut ledgers = LedgerCache::default();
        let got: Vec<bool> = facts
            .iter()
            .map(|row| embedding_withdrawn(&counted, row, &mut ledgers).unwrap())
            .collect();
        assert_eq!(got, expected);
        assert_eq!(got.iter().filter(|w| **w).count(), 1);
        assert!(got[0] && !got[1]);
        // The per-fact read visits the whole ledger for every fact; the cached read visits it once.
        assert!(
            per_fact.visited.get() >= N * W,
            "per-fact visited {}",
            per_fact.visited.get()
        );
        assert!(
            counted.visited.get() <= W + 2,
            "cached visited {}",
            counted.visited.get()
        );
    }
}
