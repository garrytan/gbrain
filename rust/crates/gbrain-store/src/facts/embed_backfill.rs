//! The stale-fact backfill (`gbrain embed --stale --facts`, src/core/embed-facts.ts): its census,
//! its batch read and its guarded vector install. All three read the embeddable-fact scan of
//! `countStaleFactEmbeddings` (`embeddable_staleness`) over one source. As `eligibleFactEmbedding`
//! does on Postgres, all three skip the facts of a source that is gone or archived.
//!
//! A batch row carries a `version`: an opaque token of the stored row (the MD5 of its record
//! bytes). The install writes a vector only while the row still has that version and is still
//! embeddable and stale, so a fact that changed while its batch was at the provider keeps its row.
//! Postgres and PGLite answer `xmin::text` instead; a token is compared only within one engine.

use serde::Deserialize;
use serde_json::{Value, json};

use super::doctor::{embeddable_staleness, embedding_dims};
use super::embedding::{md5_hex, parse_vector, to_halfvec};
use super::{BY_SOURCE, FactRecord, fact_key, read_fact, text_key, with_id, write_fact};
use crate::Store;
use crate::config::read_config;
use crate::error::{Result, StoreError};
use crate::keys::be8;
use crate::kv::KvRead;
use crate::kv::for_each_prefix_paged_from;
use crate::links::no_nul;
use crate::sources::read_source;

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

/// The version token of a stored fact: the MD5 of its record bytes.
fn row_version(read: &dyn KvRead, id: u64) -> Result<Option<String>> {
    Ok(read
        .get(&fact_key(id))?
        .map(|bytes| md5_hex(&String::from_utf8_lossy(&bytes))))
}

impl Store {
    /// The stale embeddable facts of `q.source_id` with `after < id <= last`, in id order (none for
    /// a source that does not exist or is archived). Staleness is judged only inside that window.
    fn stale_source_facts(
        &self,
        op: &str,
        q: &StaleFactQuery,
        read: &dyn KvRead,
        (after, last): (u64, u64),
        f: &mut dyn FnMut(&FactRecord) -> bool,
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
            Ok(embeddable_staleness(read, &row, &q.model, dims, now)? != Some(true) || f(&row))
        })
    }

    /// `readStaleFactEmbeddingCensus({ sourceId, model, dims })`: `{ count, lastId }`, the number
    /// of stale embeddable facts of the source and the largest of their ids (`'0'` when none).
    pub fn read_stale_fact_embedding_census(&self, q: &StaleFactQuery) -> Result<Value> {
        let _turn = self.statement_turn();
        let read = self.read()?;
        let (mut count, mut last) = (0u64, 0u64);
        self.stale_source_facts(
            "readStaleFactEmbeddingCensus",
            q,
            &*read,
            (0, u64::MAX),
            &mut |row| {
                count += 1;
                last = last.max(row.id);
                true
            },
        )?;
        Ok(json!({ "count": count, "lastId": last.to_string() }))
    }

    /// `listStaleFactEmbeddingBatch({ sourceId, model, dims, afterId, lastId, limit })`: the stale
    /// embeddable facts of the source with `afterId < id <= lastId`, by id, at most `limit`, each
    /// as `{ id, fact, version }`.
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
        // On a transaction's store shared across threads, a plain read is live, not a snapshot:
        // hold the statement turn so a fact's text and its version come from one state, never
        // old text paired with the version of a claim a sibling statement wrote in between.
        let _turn = self.statement_turn();
        let read = self.read()?;
        let mut out = Vec::new();
        let Some(last) = last else { return Ok(out) };
        let mut failure = None;
        self.stale_source_facts(OP, q, &*read, (after, last), &mut |row| {
            if out.len() >= limit {
                return false;
            }
            match row_version(&*read, row.id) {
                Ok(Some(version)) => out.push(
                    json!({ "id": row.id.to_string(), "fact": row.fact, "version": version }),
                ),
                Ok(None) => {}
                Err(error) => {
                    failure = Some(error);
                    return false;
                }
            }
            true
        })?;
        failure.map_or(Ok(out), Err)
    }

    /// `installFactEmbeddings(opts)`: in one write, when the configuration still records
    /// `expect.model` and `expect.dims` and embeddings are not turned off (`embedding_disabled`
    /// unset or `'false'`), writes each row's vector (cast to `halfvec(dims)`), `embedding_model`,
    /// `embedded_text_hash = md5(fact)` and `embedded_at` onto the fact while it is in the
    /// source, still has the version its batch read, and is still embeddable and stale.
    /// `{ status: 'installed', installed }` counts the rows written; `{ status: 'config_changed' }`
    /// writes nothing. The store holds the facts vector as `halfvec` only.
    pub fn install_fact_embeddings(&self, q: &InstallQuery) -> Result<Value> {
        const OP: &str = "installFactEmbeddings";
        no_nul(
            OP,
            &[
                ("sourceId", q.source_id.as_str()),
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
                return Ok(json!({ "status": "config_changed" }));
            }
            let archived = read_source(&*tx, &q.source_id)?.is_none_or(|s| s.archived);
            let mut installed = 0u64;
            for (id, row) in &rows {
                let Some(id) = *id else { continue };
                if archived || row_version(&*tx, id)?.as_deref() != Some(row.version.as_str()) {
                    continue;
                }
                let Some(old) = read_fact(&*tx, id)? else {
                    continue;
                };
                if old.source_id != q.source_id
                    || embeddable_staleness(&*tx, &old, &q.model, dims, now)? != Some(true)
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
            Ok(json!({ "status": "installed", "installed": installed }))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::facts::InsertFactArgs;
    use crate::sources::SourceInput;
    use crate::test_support::store;
    use crate::trust::fingerprint::fact_fingerprint_v2;
    use crate::trust::withdrawals::seed_withdrawal;

    /// `gbrain_fact_fingerprint_v2` on Postgres 16, `en_US.utf8`, and the claims it answers NULL for.
    #[test]
    fn the_v2_fingerprint_is_the_en_us_postgres_hash_where_it_differs() {
        assert_eq!(
            fact_fingerprint_v2("Alpha\u{85}Beta.").as_deref(),
            Some("aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec")
        );
        assert_eq!(fact_fingerprint_v2("alpha\u{1680}beta"), None);
        assert_eq!(fact_fingerprint_v2("plain claim"), None);
    }

    /// A fact withdrawn only under a v2 hash a shadow seed copied from Postgres stays out of the census and the batch,
    /// so its text never goes to the provider.
    #[test]
    fn a_v2_only_withdrawal_keeps_the_fact_out_of_the_backfill() {
        let s = store();
        s.upsert_source(&SourceInput {
            id: "default".into(),
            ..SourceInput::default()
        })
        .unwrap();
        s.set_config("embedding_model", "m1").unwrap();
        s.set_config("embedding_dimensions", "4").unwrap();
        let claim = "Alpha\u{85}Beta.";
        let args: InsertFactArgs = serde_json::from_value(json!({
            "input": { "fact": claim, "visibility": "world", "source": "chat" },
            "sourceId": "default",
        }))
        .unwrap();
        let id = s.insert_fact(&args).unwrap()["id"].as_u64().unwrap();
        let q: StaleFactQuery = serde_json::from_value(json!({
            "sourceId": "default", "model": "m1", "dims": 4.0,
            "afterId": "0", "lastId": i64::MAX.to_string(), "limit": 5.0,
        }))
        .unwrap();
        let census = |s: &Store| s.read_stale_fact_embedding_census(&q).unwrap();
        assert_eq!(census(&s), json!({ "count": 1, "lastId": id.to_string() }));
        let v2 = fact_fingerprint_v2(claim).unwrap();
        s.write(|tx| seed_withdrawal(tx, ["default", "world", "*", &v2], 0))
            .unwrap();
        assert_eq!(census(&s), json!({ "count": 0, "lastId": "0" }));
        assert!(s.list_stale_fact_embedding_batch(&q).unwrap().is_empty());
    }

    /// A batch read on a transaction's store that another thread shares waits for a sibling
    /// statement still running, so each row's text and version come from one state: a statement
    /// that removes the fact and then fails never shows the batch a half-made state, and the
    /// version the batch returns is the one `installFactEmbeddings` checks against.
    #[test]
    fn a_batch_on_a_shared_transaction_waits_for_a_running_statement() {
        use std::sync::Arc;
        let s = store();
        s.upsert_source(&SourceInput {
            id: "default".into(),
            ..SourceInput::default()
        })
        .unwrap();
        s.set_config("embedding_model", "m1").unwrap();
        s.set_config("embedding_dimensions", "4").unwrap();
        let args: InsertFactArgs = serde_json::from_value(json!({
            "input": { "fact": "plain claim", "visibility": "world", "source": "chat" },
            "sourceId": "default",
        }))
        .unwrap();
        let id = s.insert_fact(&args).unwrap()["id"].as_u64().unwrap();
        let q: StaleFactQuery = serde_json::from_value(json!({
            "sourceId": "default", "model": "m1", "dims": 4.0,
            "afterId": "0", "lastId": i64::MAX.to_string(), "limit": 5.0,
        }))
        .unwrap();
        let bound = Arc::new(s.begin_transaction(false).unwrap());
        let (waiting_tx, waiting) = std::sync::mpsc::channel::<()>();
        let (started_tx, started) = std::sync::mpsc::channel::<()>();
        let reader = {
            let bound = Arc::clone(&bound);
            let q = q.clone();
            std::thread::spawn(move || {
                started.recv().unwrap();
                crate::transactions::WAITING_FOR_STATEMENT.with(|seam| {
                    *seam.borrow_mut() = Some(Box::new(move || waiting_tx.send(()).unwrap()));
                });
                bound
                    .list_stale_fact_embedding_batch(&q)
                    .map_err(|e| e.code.to_string())
            })
        };
        let statement = bound.write(|w| {
            w.delete(&fact_key(id))?;
            started_tx.send(()).unwrap();
            // A bound, not a sleep: a batch that never waits fails here rather than hangs.
            waiting
                .recv_timeout(std::time::Duration::from_secs(10))
                .expect("the batch waits for the running statement");
            Err::<(), _>(StoreError::new(
                crate::error::INVALID_STATE,
                "the statement fails",
            ))
        });
        drop(started_tx);
        assert!(statement.is_err());
        let rows = reader.join().unwrap().unwrap();
        let version = row_version(&*bound.read().unwrap(), id).unwrap().unwrap();
        assert_eq!(
            rows,
            vec![json!({ "id": id.to_string(), "fact": "plain claim", "version": version })]
        );
        bound.rollback_transaction().unwrap();
    }
}
