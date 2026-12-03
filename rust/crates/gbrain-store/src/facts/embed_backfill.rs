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
use super::{FactRecord, fact_key, source_rows, write_fact};
use crate::Store;
use crate::config::read_config;
use crate::error::{Result, StoreError};
use crate::kv::KvRead;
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
        let mut rows = source_rows(read, &source.id)?;
        rows.retain(|row| row.id > after && row.id <= last);
        rows.sort_by_key(|row| row.id);
        for row in rows {
            if embeddable_staleness(read, &row, &q.model, dims, now)? == Some(true) && !f(&row) {
                break;
            }
        }
        Ok(())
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
                let Some(old) = super::read_fact(&*tx, id)? else {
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
