//! Native-only members for the Track 2 purge and repair conversion.
//!
//! `deriveAccessReaders` deliberately has no stored reader-cache to update: the native page
//! representation derives readers from frontmatter whenever the policy reads a page. It therefore
//! verifies the same normalization but returns no changed row for an already represented page.
//! `rewriteTimelineRowById` is intentionally distinct from the existing page-scoped repair API;
//! its caller already locked and scoped the row before this id-only mutation.
//!
//! `insertImpactLogRow` owns the allocated telemetry sub-tags `0x12` (rows), `0x13` (the
//! sequence) and `0x14` (the job-id index, master's `migration_impact_log_attribution_idx`). Shared integration registers those tags in the key registry and restore classifier.

use crate::error::{CONSTRAINT_VIOLATION, INVALID_ARGUMENT, Result, StoreError};
use crate::facts::privacy::access_readers;
use crate::kv::scan_prefix;
use crate::links::no_nul;
use crate::telemetry::parse_timestamp;
use crate::timeline::{TimelineRecord, put_entry, read_entry};
use crate::{Store, keys, put_json};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The eleven fields of the master `migration_impact_log` INSERT.
///
/// This deliberately accepts structured JSON for `details`: the TypeScript SQL leaf retains the
/// master's one-time JSON encoding, while the native boundary receives the corresponding value.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImpactLogInsert {
    pub remediation_id: String,
    pub metric_name: String,
    pub metric_before: Option<f64>,
    pub metric_after: Option<f64>,
    pub job_id: Option<i64>,
    pub source_id: Option<String>,
    pub brain_id: Option<String>,
    pub started_at: String,
    pub idempotency_key: Option<String>,
    pub applied_by: Option<String>,
    pub details: Value,
}

/// One durable `migration_impact_log` row. Times are Unix microseconds so snapshot restores
/// retain both the supplied `started_at` and the native `applied_at` default.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ImpactLogRecord {
    id: u64,
    remediation_id: String,
    metric_name: String,
    metric_before: Option<f64>,
    metric_after: Option<f64>,
    job_id: Option<i64>,
    source_id: Option<String>,
    brain_id: Option<String>,
    started_at_us: i64,
    idempotency_key: Option<String>,
    applied_at_us: i64,
    applied_by: Option<String>,
    details: Value,
}

fn impact_key(id: u64) -> Vec<u8> {
    let mut key = vec![keys::TELEMETRY, keys::TELEMETRY_MIGRATION_IMPACT];
    key.extend_from_slice(&id.to_be_bytes());
    key
}

fn impact_sequence_key() -> [u8; 2] {
    [keys::TELEMETRY, keys::TELEMETRY_MIGRATION_IMPACT_SEQUENCE]
}

fn signed_key(id: i64) -> [u8; 8] {
    ((id as u64) ^ (1 << 63)).to_be_bytes()
}

/// `0x14 <job id> <row id>`: the row ids of one job, so a job delete reads only its own rows.
fn impact_by_job_prefix(job_id: i64) -> Vec<u8> {
    let mut key = vec![keys::TELEMETRY, keys::TELEMETRY_MIGRATION_IMPACT_BY_JOB];
    key.extend_from_slice(&signed_key(job_id));
    key
}

fn impact_by_job_key(job_id: i64, id: u64) -> Vec<u8> {
    let mut key = impact_by_job_prefix(job_id);
    key.extend_from_slice(&id.to_be_bytes());
    key
}

fn job_key(id: i64) -> Vec<u8> {
    let mut key = vec![keys::JOBS, 0x01];
    key.extend_from_slice(&signed_key(id));
    key
}

/// The native equivalent of `migration_impact_log.job_id REFERENCES minion_jobs ON DELETE SET NULL`.
/// Called by `jobs::delete_row` while it still holds that delete's write transaction.
///
/// A store written before the `0x14` index has impact rows with no index entry, so this reads every
/// `0x12` row once, as the code before the index did; the index walk only removes the job's index
/// keys. A `0x14` backfill joins the next format-changing bundle, and the scan can then go.
pub(crate) fn clear_impact_job_id_in(tx: &mut dyn crate::kv::KvWrite, job_id: i64) -> Result<()> {
    let prefix = impact_by_job_prefix(job_id);
    let mut index_keys = Vec::new();
    scan_prefix(tx, &prefix, false, &mut |key, _| {
        index_keys.push(key.to_vec());
        true
    })?;
    for key in index_keys {
        tx.delete(&key)?;
    }
    let mut rows = Vec::new();
    let mut failure = None;
    scan_prefix(
        tx,
        &[keys::TELEMETRY, keys::TELEMETRY_MIGRATION_IMPACT],
        false,
        &mut |key, value| match serde_json::from_slice::<ImpactLogRecord>(value) {
            Ok(record) => {
                if record.job_id == Some(job_id) {
                    rows.push((key.to_vec(), record));
                }
                true
            }
            Err(error) => {
                failure = Some(StoreError::from(error));
                false
            }
        },
    )?;
    if let Some(failure) = failure {
        return Err(failure);
    }
    for (key, mut record) in rows {
        record.job_id = None;
        put_json(tx, &key, &record)?;
    }
    Ok(())
}

/// The id-only four-value master timeline UPDATE.
#[derive(Debug, Clone, Deserialize)]
pub struct TimelineRowRewriteById {
    pub id: i64,
    pub source: String,
    pub summary: String,
    pub detail: String,
}

impl Store {
    /// `insertImpactLogRow(row)`: appends one durable migration impact row, as the master INSERT
    /// does. Its sequence and row live in one write transaction, so an aborted write leaves neither.
    pub fn insert_impact_log_row(&self, row: &ImpactLogInsert) -> Result<()> {
        let mut texts = vec![
            ("remediation_id", row.remediation_id.as_str()),
            ("metric_name", row.metric_name.as_str()),
            ("started_at", row.started_at.as_str()),
        ];
        for (name, value) in [
            ("source_id", row.source_id.as_deref()),
            ("brain_id", row.brain_id.as_deref()),
            ("idempotency_key", row.idempotency_key.as_deref()),
            ("applied_by", row.applied_by.as_deref()),
        ] {
            if let Some(value) = value {
                texts.push((name, value));
            }
        }
        no_nul("insertImpactLogRow", &texts)?;
        for (name, value) in [
            ("metric_before", row.metric_before),
            ("metric_after", row.metric_after),
        ] {
            if value.is_some_and(|value| !value.is_finite()) {
                return Err(StoreError::new(
                    INVALID_ARGUMENT,
                    format!("insertImpactLogRow: {name} must be finite"),
                ));
            }
        }
        let started_at_us = parse_timestamp("insertImpactLogRow", &row.started_at)?;
        self.write(|tx| {
            if let Some(job_id) = row.job_id
                && tx.get(&job_key(job_id))?.is_none()
            {
                return Err(StoreError::new(
                    CONSTRAINT_VIOLATION,
                    format!("migration_impact_log foreign key: job {job_id} does not exist"),
                ));
            }
            let id = tx.allocate(&impact_sequence_key(), 1)?;
            let record = ImpactLogRecord {
                id,
                remediation_id: row.remediation_id.clone(),
                metric_name: row.metric_name.clone(),
                metric_before: row.metric_before,
                metric_after: row.metric_after,
                job_id: row.job_id,
                source_id: row.source_id.clone(),
                brain_id: row.brain_id.clone(),
                started_at_us,
                idempotency_key: row.idempotency_key.clone(),
                applied_at_us: self.env.now_micros(),
                applied_by: row.applied_by.clone(),
                details: row.details.clone(),
            };
            if let Some(job_id) = row.job_id {
                tx.put(&impact_by_job_key(job_id, id), &[])?;
            }
            put_json(tx, &impact_key(id), &record)
        })
    }

    /// `deriveAccessReaders(pageId)`: validate the native live reader representation and report
    /// no changed row. Unlike SQL, native pages do not persist `page_readers`, so creating one
    /// merely to imitate a stale SQL cache would be an invalid representation change.
    pub fn derive_access_readers(&self, page_id: i64) -> Result<Vec<Value>> {
        let Ok(page_id) = u64::try_from(page_id) else {
            return Ok(Vec::new());
        };
        let read = self.read()?;
        if let Some(page) = crate::pages::read_page_by_id(&*read, page_id)? {
            // Evaluate the same normalizing derivation used by policy reads. There is no physical
            // `page_readers` column in the native representation to compare or rewrite.
            let _ = access_readers(&page.frontmatter);
        }
        Ok(Vec::new())
    }

    /// `rewriteTimelineRowById({ id, source, summary, detail })`: updates an entry by global id,
    /// including an event projection. The caller owns page scoping and locks; this preserves the
    /// master's id-only four-bind UPDATE rather than applying the older page-scoped API.
    pub fn rewrite_timeline_row_by_id(&self, row: &TimelineRowRewriteById) -> Result<()> {
        no_nul(
            "rewriteTimelineRowById",
            &[
                ("source", &row.source),
                ("summary", &row.summary),
                ("detail", &row.detail),
            ],
        )?;
        let Ok(id) = u64::try_from(row.id) else {
            return Ok(());
        };
        self.write(|tx| {
            let mut location = None;
            let mut failure = None;
            scan_prefix(
                &*tx,
                &[keys::TIMELINE],
                false,
                &mut |_, value| match serde_json::from_slice::<TimelineRecord>(value) {
                    Ok(entry) if entry.id == id => {
                        location = Some((entry.page_id, entry.date));
                        false
                    }
                    Ok(_) => true,
                    Err(error) => {
                        failure = Some(StoreError::from(error));
                        false
                    }
                },
            )?;
            if let Some(failure) = failure {
                return Err(failure);
            }
            let Some((page_id, date)) = location else {
                return Ok(());
            };
            let Some(entry) = read_entry(&*tx, page_id, &date, id)? else {
                return Ok(());
            };
            let replacement = TimelineRecord {
                source: row.source.clone(),
                summary: row.summary.clone(),
                detail: row.detail.clone(),
                ..entry.clone()
            };
            put_entry(tx, Some(&entry), &replacement)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::{AdmitSpec, CancelOpts};
    use crate::test_support::{FlakyFile, store_on_file};
    use serde_json::json;

    fn impact(job_id: Option<i64>) -> ImpactLogInsert {
        ImpactLogInsert {
            remediation_id: "repair33".into(),
            metric_name: "stale_count".into(),
            metric_before: Some(3.5),
            metric_after: None,
            job_id,
            source_id: Some("default".into()),
            brain_id: None,
            started_at: "2026-01-02T03:04:05.000Z".into(),
            idempotency_key: None,
            applied_by: None,
            details: json!({"durable": true}),
        }
    }

    fn admit_terminal_job(store: &Store) -> i64 {
        let spec: AdmitSpec = serde_json::from_value(json!({
            "maxSpawnDepth": 5,
            "insert": {
                "name": "impact-fixture", "queue": "default", "status": "waiting", "priority": 0, "data": {},
                "max_attempts": 3, "backoff_type": "exponential", "backoff_delay": 1000,
                "backoff_jitter": 0.2, "on_child_fail": "fail_parent", "remove_on_complete": false,
                "remove_on_fail": false, "submission_authority": {"version": 1, "kind": "application"},
            },
        })).unwrap();
        store.admit_job(&spec).unwrap().row["id"].as_i64().unwrap()
    }

    fn impacts(store: &Store) -> Vec<ImpactLogRecord> {
        let read = store.read().unwrap();
        let mut rows = Vec::new();
        scan_prefix(
            &*read,
            &[keys::TELEMETRY, keys::TELEMETRY_MIGRATION_IMPACT],
            false,
            &mut |_, value| {
                rows.push(serde_json::from_slice(value).unwrap());
                true
            },
        )
        .unwrap();
        rows
    }

    #[test]
    fn deleting_a_job_sets_null_on_its_durable_impact_rows_only() {
        let store = crate::test_support::store();
        let job = admit_terminal_job(&store);
        let control_job = admit_terminal_job(&store);
        store.insert_impact_log_row(&impact(Some(job))).unwrap();
        store
            .insert_impact_log_row(&impact(Some(control_job)))
            .unwrap();
        store.cancel_jobs(&[job], &CancelOpts::default()).unwrap();
        assert!(store.delete_terminal_job(job).unwrap());

        let rows = impacts(&store);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().filter(|row| row.job_id.is_none()).count(), 1);
        assert_eq!(
            rows.iter()
                .filter(|row| row.job_id == Some(control_job))
                .count(),
            1
        );
        assert!(
            rows.iter().all(
                |row| row.metric_before == Some(3.5) && row.details == json!({"durable": true})
            )
        );
    }

    /// A job deletion reads each stored impact row exactly once: one `0x12` scan, the cost before
    /// the `0x14` index, kept so rows written before the index still clear (review findings
    /// outside-voice#14 and 01M9GKF71QCCZZH3E622TQCPXF). It never reads a row a second time.
    #[test]
    fn deleting_a_job_reads_each_impact_row_once() {
        let (store, kv) = crate::test_support::counting_store(&[
            keys::TELEMETRY,
            keys::TELEMETRY_MIGRATION_IMPACT,
        ]);
        let job = admit_terminal_job(&store);
        let control_job = admit_terminal_job(&store);
        for _ in 0..30 {
            store
                .insert_impact_log_row(&impact(Some(control_job)))
                .unwrap();
            store.insert_impact_log_row(&impact(None)).unwrap();
        }
        store.insert_impact_log_row(&impact(Some(job))).unwrap();
        store.cancel_jobs(&[job], &CancelOpts::default()).unwrap();

        kv.take();
        assert!(store.delete_terminal_job(job).unwrap());
        assert_eq!(kv.take(), 61);

        let rows = impacts(&store);
        assert_eq!(rows.len(), 61);
        assert_eq!(rows.iter().filter(|row| row.job_id.is_none()).count(), 31);
        assert_eq!(
            rows.iter()
                .filter(|row| row.job_id == Some(control_job))
                .count(),
            30
        );
        // The control job's rows clear when it goes, and its index keys go with them.
        store
            .cancel_jobs(&[control_job], &CancelOpts::default())
            .unwrap();
        kv.take();
        assert!(store.delete_terminal_job(control_job).unwrap());
        assert_eq!(kv.take(), 61);
        assert!(impacts(&store).iter().all(|row| row.job_id.is_none()));
        let read = store.read().unwrap();
        let mut index_keys = 0;
        scan_prefix(
            &*read,
            &[keys::TELEMETRY, keys::TELEMETRY_MIGRATION_IMPACT_BY_JOB],
            false,
            &mut |_, _| {
                index_keys += 1;
                true
            },
        )
        .unwrap();
        assert_eq!(index_keys, 0);
    }

    /// A store written before the `0x14` job index holds impact rows with no index entry. Deleting
    /// their job must still set `job_id` to null on every such row, as master's
    /// `ON DELETE SET NULL` does (review finding 01M9GKF71QCCZZH3E622TQCPXF).
    #[test]
    fn deleting_a_job_clears_impact_rows_that_have_no_job_index_entry() {
        let store = crate::test_support::store();
        let job = admit_terminal_job(&store);
        let control_job = admit_terminal_job(&store);
        // The prior-build shape: `0x12` records only, no `0x14` key.
        store
            .write(|tx| {
                // Ids above the sequence, so this build's next row cannot collide with them.
                for (id, job_id) in [
                    (101, Some(job)),
                    (102, Some(control_job)),
                    (103, Some(job)),
                    (104, None),
                ] {
                    put_json(
                        tx,
                        &impact_key(id),
                        &ImpactLogRecord {
                            id,
                            remediation_id: "prior-build".into(),
                            metric_name: "stale_count".into(),
                            metric_before: Some(3.5),
                            metric_after: None,
                            job_id,
                            source_id: Some("default".into()),
                            brain_id: None,
                            started_at_us: 1,
                            idempotency_key: None,
                            applied_at_us: 2,
                            applied_by: None,
                            details: json!({"durable": true}),
                        },
                    )?;
                }
                Ok(())
            })
            .unwrap();
        // One row written by this build, which has an index entry.
        store.insert_impact_log_row(&impact(Some(job))).unwrap();
        store.cancel_jobs(&[job], &CancelOpts::default()).unwrap();
        assert!(store.delete_terminal_job(job).unwrap());

        let rows = impacts(&store);
        assert_eq!(rows.len(), 5);
        assert!(rows.iter().all(|row| row.job_id != Some(job)));
        assert_eq!(rows.iter().filter(|row| row.job_id.is_none()).count(), 4);
        assert_eq!(
            rows.iter()
                .filter(|row| row.job_id == Some(control_job))
                .map(|row| row.id)
                .collect::<Vec<_>>(),
            vec![102]
        );
        let read = store.read().unwrap();
        let mut index_keys = 0;
        scan_prefix(&*read, &impact_by_job_prefix(job), false, &mut |_, _| {
            index_keys += 1;
            true
        })
        .unwrap();
        assert_eq!(index_keys, 0);
    }

    #[test]
    fn impact_append_survives_reopen_and_a_rejected_write_leaves_no_partial_row() {
        let file = FlakyFile::default();
        let store = store_on_file(&file);
        store.insert_impact_log_row(&impact(None)).unwrap();
        let error = store
            .write(|tx| {
                put_json(
                    tx,
                    &impact_key(99),
                    &ImpactLogRecord {
                        id: 99,
                        remediation_id: "rolled-back".into(),
                        metric_name: "stale_count".into(),
                        metric_before: None,
                        metric_after: None,
                        job_id: None,
                        source_id: None,
                        brain_id: None,
                        started_at_us: 0,
                        idempotency_key: None,
                        applied_at_us: 0,
                        applied_by: None,
                        details: json!({}),
                    },
                )?;
                Err::<(), _>(StoreError::invalid("intentional rollback"))
            })
            .unwrap_err();
        assert!(error.to_string().contains("intentional rollback"));
        assert_eq!(impacts(&store).len(), 1);
        drop(store);

        let reopened = store_on_file(&file);
        let rows = impacts(&reopened);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].remediation_id, "repair33");
        assert_eq!(rows[0].metric_before, Some(3.5));
        assert_eq!(rows[0].details, json!({"durable": true}));
    }
}
