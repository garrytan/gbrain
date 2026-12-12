//! The restore write of `gbrain repair unwithdrawn-facts` (`src/core/engine-sql/part7b-74-d.ts`,
//! `restoreUnwithdrawnFact`): a fact a fence generation retired gets its recorded lifecycle back.
//!
//! The row is saved through [`write_fact`], so the trust stamp, the withdrawal guard, the purge guard and the unique
//! indexes run as they do for the `UPDATE`. It adds no keys. See rust/docs/store/facts.md.

use super::{FactRecord, bigint, page_rows, read_fact, write_fact};
use crate::Store;
use crate::env::iso;
use crate::error::{NUMERIC_VALUE_OUT_OF_RANGE, Result, StoreError};
use crate::links::no_nul;
use crate::persistence::projection_queue::parse_timestamptz;
use serde::Deserialize;

/// The fact as the ledger recorded it before the retirement: the columns the restore sets back.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UnwithdrawnPreimage {
    pub fact: String,
    pub row_num: Option<f64>,
    pub expired_at: Option<String>,
    pub valid_until: Option<String>,
    pub superseded_by: Option<f64>,
    pub consolidated_at: Option<String>,
    pub consolidated_into: Option<f64>,
}

/// `restoreUnwithdrawnFact({ sourceId, slug, id, retiredAt, preimage })`: `retiredAt` is the UTC instant the
/// retirement set, to the microsecond.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnwithdrawnRestoreArgs {
    pub source_id: String,
    pub slug: String,
    pub id: f64,
    pub retired_at: String,
    pub preimage: UnwithdrawnPreimage,
}

fn instant(what: &str, text: &Option<String>) -> Result<Option<i64>> {
    text.as_deref()
        .map(|t| parse_timestamptz(t, &format!("restoreUnwithdrawnFact {what}")))
        .transpose()
}

impl Store {
    /// `restoreUnwithdrawnFact(a)`: sets the named fact's lifecycle columns back to the preimage's while the fact
    /// is still as the retirement left it (same source, same text, no row number, not superseded, expired at
    /// `retiredAt`). The row number goes back when no other fact of the page holds it, else one past the highest of
    /// the page, expired rows counted. True when it changed the row.
    pub fn restore_unwithdrawn_fact(&self, a: &UnwithdrawnRestoreArgs) -> Result<bool> {
        const OP: &str = "restoreUnwithdrawnFact";
        no_nul(
            OP,
            &[
                ("sourceId", a.source_id.as_str()),
                ("slug", a.slug.as_str()),
                ("fact", a.preimage.fact.as_str()),
            ],
        )?;
        let p = &a.preimage;
        let id = u64::try_from(bigint(OP, "id", a.id)?)
            .ok()
            .filter(|id| *id >= 1);
        let wanted_row = p
            .row_num
            .map(|n| {
                i32::try_from(bigint(OP, "row_num", n)?).map_err(|_| {
                    StoreError::invalid(format!("{OP}: row_num is out of the integer range"))
                })
            })
            .transpose()?;
        let expired_at = instant("expired_at", &p.expired_at)?;
        let valid_until = instant("valid_until", &p.valid_until)?;
        let consolidated_at = instant("consolidated_at", &p.consolidated_at)?;
        let superseded_by = p
            .superseded_by
            .map(|n| {
                u64::try_from(bigint(OP, "superseded_by", n)?).map_err(|_| {
                    StoreError::invalid(format!("{OP}: superseded_by is not a fact id"))
                })
            })
            .transpose()?;
        let consolidated_into = p
            .consolidated_into
            .map(|n| bigint(OP, "consolidated_into", n))
            .transpose()?;
        let Some(id) = id else {
            return Ok(false);
        };
        let trust = &self.write_trust()?;
        self.write(|tx| {
            let Some(old) = read_fact(&*tx, id)? else {
                return Ok(false);
            };
            if old.source_id != a.source_id
                || old.fact != p.fact
                || old.row_num.is_some()
                || old.superseded_by.is_some()
                || old.expired_at_us.map(iso).as_deref() != Some(a.retired_at.as_str())
            {
                return Ok(false);
            }
            let others: Vec<FactRecord> = page_rows(&*tx, &a.source_id, &a.slug)?;
            let row_num = match wanted_row {
                None => None,
                Some(n)
                    if !others
                        .iter()
                        .any(|o| o.id != old.id && o.row_num == Some(n)) =>
                {
                    Some(n)
                }
                // SQL: `max(row_num) + 1` over an integer column, which raises 22003 past i32::MAX; a wrapped number
                // or a panic would be a different answer. Nothing has been built or written yet.
                Some(_) => Some(
                    others
                        .iter()
                        .filter(|o| o.id != old.id)
                        .filter_map(|o| o.row_num)
                        .max()
                        .unwrap_or(0)
                        .checked_add(1)
                        .ok_or_else(|| {
                            StoreError::new(
                                NUMERIC_VALUE_OUT_OF_RANGE,
                                format!("{OP}: integer out of range"),
                            )
                        })?,
                ),
            };
            let mut new = old.clone();
            new.expired_at_us = expired_at;
            new.valid_until_us = valid_until;
            new.superseded_by = superseded_by;
            new.consolidated_at_us = consolidated_at;
            new.consolidated_into = consolidated_into;
            new.row_num = row_num;
            write_fact(tx, trust, Some(&old), &new)?;
            Ok(true)
        })
    }
}
