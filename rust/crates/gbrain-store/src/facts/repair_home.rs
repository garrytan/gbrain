//! The reads behind the scan of `gbrain repair facts-home` and the approved-set digests of the maintenance repairs
//! (`src/core/engine-sql/facts-repair.ts`):
//!
//! - `listFactsHomeCandidates(sourceId)`: the active facts with no fence position (ontology rows too), with whether
//!   the entity has a live and a soft-deleted page, by entity (no entity first) then id;
//! - `listHeldHomeRows(sourceId, days)`: the fence rows held on a holding page of the source that name an entity
//!   which is not itself a holding slug, with whether the entity has a live page, the `created_at` second and whether
//!   the row is more than `days` days old, by entity then id;
//! - `listOrphanedFenceRows(sourceId)`: the active fence rows whose page is not live, by id;
//! - `readFactSnapshots(sourceId, ids)`: the 27 columns of each named fact as the `jsonb_build_object` the SQL builds.
//!
//! Text ordering is byte order, as for the other facts reads (the same for the lowercase slugs these columns hold).
//! `days` is the text the SQL casts as `(days || ' days')::interval`, read as Postgres reads it (`held_cutoff`): whole
//! 24-hour days from the store's clock (a UTC session), then the fraction as microseconds. The cast and the
//! subtraction run once a row is produced, as the SQL's per-row expression does: a source with no held rows answers
//! an empty list whatever the text.
//! Timestamps in a snapshot are the text a `timestamptz` gives `jsonb`: `2026-02-03T10:11:12.345678+00:00`, no
//! fraction zeros.

use super::privacy::holding_slug;
use super::purge::fence_columns;
use super::{FactRecord, real, source_rows};
use crate::Store;
use crate::cli_reads::pg_text::timestamptz_text;
use crate::env::iso;
use crate::error::{
    INTERVAL_FIELD_OVERFLOW, INTERVAL_OUT_OF_RANGE, INVALID_DATETIME_FORMAT, Result, StoreError,
    TIMESTAMP_OUT_OF_RANGE,
};
use crate::links::no_nul;
use crate::pages::read_page;
use serde::Deserialize;
use serde_json::{Map, Value, json};

const DAY_US: i128 = 86_400_000_000;
/// Postgres' first valid timestamp (4714-11-24 BC), inclusive, in Unix microseconds.
pub(crate) const MIN_TIMESTAMP_US: i128 = -211_813_488_000_000_000 + 946_684_800_000_000;
/// Postgres' first timestamp past the valid range (294277 AD), exclusive, in Unix microseconds (beyond `i64`).
pub(crate) const END_TIMESTAMP_US: i128 = 9_223_371_331_200_000_000 + 946_684_800_000_000;

/// `to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS')`: the instant to the second, whatever the digits of its year.
pub(crate) fn seconds_of(micros: i64) -> String {
    let full = iso(micros);
    full[..full.len() - 8].to_string()
}

/// `now() - (days || ' days')::interval` as Postgres (PGLite's 17 for the messages) reads it, in Unix microseconds.
///
/// `days` is the text JavaScript's `String(number)` gives. For those spellings the interval cast takes an optional `-`, the whole days (an `int4`) and an optional `.digits` fraction; any other
/// text fails with 22007 and a whole part outside `int4` with 22015, both naming the text. The fraction is
/// `strtod(".digits")` (negated after a `-`) times a day, truncated, then rounded off at more than half a
/// microsecond, ties toward zero (`AdjustFractMicroseconds`). The subtraction negates the day count (the most
/// negative one overflows: "interval out of range"), moves by whole days, then by the microseconds; a step that
/// leaves the timestamp range fails with "timestamp out of range" (all 22008).
pub(crate) fn held_cutoff(now_us: i64, days: &str) -> Result<i128> {
    let shown = format!("\"{days} days\"");
    let (negative, body) = match days.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, days),
    };
    let (whole, fraction) = match body.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (body, None),
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || fraction.is_some_and(|f| !digits(f)) {
        return Err(StoreError::new(
            INVALID_DATETIME_FORMAT,
            format!("invalid input syntax for type interval: {shown}"),
        ));
    }
    let overflow = || {
        StoreError::new(
            INTERVAL_FIELD_OVERFLOW,
            format!("interval field value out of range: {shown}"),
        )
    };
    let magnitude: i64 = whole.parse().map_err(|_| overflow())?;
    let day =
        i32::try_from(if negative { -magnitude } else { magnitude }).map_err(|_| overflow())?;
    let mut usec: i64 = 0;
    if let Some(fraction) = fraction {
        let mut frac: f64 = format!("0.{fraction}").parse().map_err(|_| overflow())?;
        if negative {
            frac = -frac;
        }
        let scaled = frac * 86_400_000_000.0;
        // `as` truncates toward zero, as C's `(int64)` does; the product is at most one day.
        usec = scaled as i64;
        let rest = scaled - usec as f64;
        if rest > 0.5 {
            usec += 1;
        } else if rest < -0.5 {
            usec -= 1;
        }
    }
    let negated = day
        .checked_neg()
        .ok_or_else(|| StoreError::new(INTERVAL_OUT_OF_RANGE, "interval out of range"))?;
    let in_range = |t: i128| {
        if (MIN_TIMESTAMP_US..END_TIMESTAMP_US).contains(&t) {
            Ok(t)
        } else {
            Err(StoreError::new(
                TIMESTAMP_OUT_OF_RANGE,
                "timestamp out of range",
            ))
        }
    };
    let by_days = in_range(i128::from(now_us) + i128::from(negated) * DAY_US)?;
    in_range(by_days - i128::from(usec))
}

/// `listFactsHomeCandidates(sourceId)` and `listOrphanedFenceRows(sourceId)`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct HomeSourceArgs {
    pub source_id: String,
}

/// `listHeldHomeRows(sourceId, days)`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct HeldHomeArgs {
    pub source_id: String,
    /// The `days` text the SQL concatenates with `' days'` (JavaScript's `String(days)`).
    pub days: String,
}

/// `readFactSnapshots(sourceId, ids)`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotArgs {
    pub source_id: String,
    pub ids: Vec<u64>,
}

/// The text `jsonb` shows a `timestamptz` (UTC session): `timestamptz::text` with a `T` and a `+00:00` offset.
fn jsonb_time(us: i64) -> String {
    format!("{}:00", timestamptz_text(us).replacen(' ', "T", 1))
}

/// The columns every row of the scan reads: `id`, `source_id`, `entity_slug`, `fact` and the fence columns.
fn base_row(r: &FactRecord) -> Map<String, Value> {
    let mut row = Map::new();
    row.insert("id".into(), json!(r.id));
    row.insert("source_id".into(), json!(r.source_id));
    row.insert("entity_slug".into(), json!(r.entity_slug));
    row.insert("fact".into(), json!(r.fact));
    fence_columns(&mut row, r);
    row
}

impl Store {
    /// `listFactsHomeCandidates`: by entity (a fact with no entity first), then id.
    pub fn list_facts_home_candidates(&self, a: &HomeSourceArgs) -> Result<Vec<Value>> {
        no_nul("listFactsHomeCandidates", &[("sourceId", &a.source_id)])?;
        let read = self.read()?;
        let mut rows: Vec<FactRecord> = source_rows(&*read, &a.source_id)?
            .into_iter()
            .filter(|r| r.row_num.is_none() && r.expired_at_us.is_none())
            .collect();
        rows.sort_by(|a, b| a.entity_slug.cmp(&b.entity_slug).then(a.id.cmp(&b.id)));
        let mut out = Vec::with_capacity(rows.len());
        for r in &rows {
            let page = match &r.entity_slug {
                Some(slug) => read_page(&*read, &r.source_id, slug)?,
                None => None,
            };
            let mut row = base_row(r);
            row.insert("dimension".into(), json!(r.dimension));
            row.insert(
                "page_exists".into(),
                json!(page.as_ref().is_some_and(|p| p.deleted_at_us.is_none())),
            );
            row.insert(
                "page_deleted".into(),
                json!(page.as_ref().is_some_and(|p| p.deleted_at_us.is_some())),
            );
            out.push(Value::Object(row));
        }
        Ok(out)
    }

    /// `listHeldHomeRows`: by entity, then id.
    pub fn list_held_home_rows(&self, a: &HeldHomeArgs) -> Result<Vec<Value>> {
        no_nul("listHeldHomeRows", &[("sourceId", &a.source_id)])?;
        let now = self.env.now_micros();
        let read = self.read()?;
        let mut rows = Vec::new();
        for r in source_rows(&*read, &a.source_id)? {
            let (Some(entity), Some(held_on)) = (&r.entity_slug, &r.source_markdown_slug) else {
                continue;
            };
            if r.row_num.is_none() || r.expired_at_us.is_some() || r.dimension.is_some() {
                continue;
            }
            if holding_slug(entity) || !holding_slug(held_on) {
                continue;
            }
            // The holding page itself may be live or soft-deleted: the SQL's subquery reads `pages` unfiltered.
            if read_page(&*read, &r.source_id, held_on)?.is_none() {
                continue;
            }
            rows.push(r);
        }
        rows.sort_by(|a, b| a.entity_slug.cmp(&b.entity_slug).then(a.id.cmp(&b.id)));
        let mut out = Vec::with_capacity(rows.len());
        let mut held_before = None;
        for r in &rows {
            let cutoff = match held_before {
                Some(cutoff) => cutoff,
                None => *held_before.insert(held_cutoff(now, &a.days)?),
            };
            let entity = r.entity_slug.as_deref().unwrap_or_default();
            let live =
                read_page(&*read, &r.source_id, entity)?.is_some_and(|p| p.deleted_at_us.is_none());
            let mut row = base_row(r);
            row.insert("page_exists".into(), json!(live));
            row.insert("from_slug".into(), json!(r.source_markdown_slug));
            row.insert(
                "held_since".into(),
                json!(format!("{}Z", &seconds_of(r.created_at_us))),
            );
            row.insert("old".into(), json!(i128::from(r.created_at_us) < cutoff));
            out.push(Value::Object(row));
        }
        Ok(out)
    }

    /// `listOrphanedFenceRows`: by id.
    pub fn list_orphaned_fence_rows(&self, a: &HomeSourceArgs) -> Result<Vec<Value>> {
        no_nul("listOrphanedFenceRows", &[("sourceId", &a.source_id)])?;
        let read = self.read()?;
        let mut rows: Vec<FactRecord> = source_rows(&*read, &a.source_id)?
            .into_iter()
            .filter(|r| r.row_num.is_some() && r.expired_at_us.is_none())
            .collect();
        rows.sort_by_key(|r| r.id);
        let mut out = Vec::new();
        for r in &rows {
            // `p.slug = f.source_markdown_slug` is never true for a NULL slug: such a row has no live page.
            let live = match &r.source_markdown_slug {
                Some(slug) => read_page(&*read, &r.source_id, slug)?
                    .is_some_and(|p| p.deleted_at_us.is_none()),
                None => false,
            };
            if !live {
                out.push(json!({ "id": r.id, "slug": r.source_markdown_slug }));
            }
        }
        Ok(out)
    }

    /// `readFactSnapshots`: by id; an id that names no fact of the source gives no row.
    pub fn read_fact_snapshots(&self, a: &SnapshotArgs) -> Result<Vec<Value>> {
        no_nul("readFactSnapshots", &[("sourceId", &a.source_id)])?;
        let mut rows: Vec<FactRecord> = source_rows(&*self.read()?, &a.source_id)?
            .into_iter()
            .filter(|r| a.ids.contains(&r.id))
            .collect();
        rows.sort_by_key(|r| r.id);
        let time = |us: Option<i64>| us.map(jsonb_time);
        Ok(rows
            .iter()
            .map(|r| {
                json!({ "id": r.id, "value": {
                    "source_id": r.source_id, "entity_slug": r.entity_slug, "source_markdown_slug": r.source_markdown_slug,
                    "row_num": r.row_num, "fact": r.fact, "kind": r.kind, "visibility": r.visibility,
                    "notability": r.notability, "context": r.context, "valid_from": r.valid_from().map(jsonb_time),
                    "valid_until": time(r.valid_until_us), "expired_at": time(r.expired_at_us),
                    "superseded_by": r.superseded_by, "consolidated_at": time(r.consolidated_at_us),
                    "consolidated_into": r.consolidated_into, "source": r.source, "source_session": r.source_session,
                    "confidence": real(r.confidence), "claim_metric": r.claim_metric, "claim_value": r.claim_value,
                    "claim_unit": r.claim_unit, "claim_period": r.claim_period, "event_type": r.event_type,
                    "dimension": r.dimension, "value": r.value, "dim_status": r.dim_status,
                    "attributed_to": r.attributed_to } })
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-12 00:00:00 UTC.
    const NOW: i64 = 1_797_033_600_000_000;
    const HOUR: i128 = 3_600_000_000;

    fn cutoff(days: &str) -> i128 {
        held_cutoff(NOW, days).unwrap()
    }

    fn refusal(days: &str) -> (&'static str, String) {
        let error = held_cutoff(NOW, days).unwrap_err();
        (error.code, error.message)
    }

    #[test]
    fn whole_and_fractional_days_move_the_cutoff_as_the_interval_cast_does() {
        let now = i128::from(NOW);
        assert_eq!(cutoff("0"), now);
        assert_eq!(cutoff("-0"), now);
        assert_eq!(cutoff("30"), now - 30 * DAY_US);
        assert_eq!(cutoff("0.5"), now - 12 * HOUR); // '12:00:00'
        assert_eq!(cutoff("1.5"), now - DAY_US - 12 * HOUR); // '1 day 12:00:00'
        assert_eq!(cutoff("-0.5"), now + 12 * HOUR); // '-12:00:00'
        assert_eq!(cutoff("13.5"), now - 13 * DAY_US - 12 * HOUR);
        assert_eq!(cutoff("1.9999999999999"), now - 2 * DAY_US); // '1 day 24:00:00': the fraction rounds up a microsecond
        assert_eq!(cutoff("0.30000000000000004"), now - 25_920_000_000); // '07:12:00'
        assert_eq!(cutoff("-100000000"), now + 100_000_000 * DAY_US); // year 275817 is in range
        assert_eq!(cutoff("2000000"), now - 2_000_000 * DAY_US); // 3450 BC is in range
    }

    #[test]
    fn a_text_the_cast_cannot_read_fails_with_the_cast_error() {
        // Every spelling JavaScript's `String(number)` gives that is not plain digits (each probed on Postgres 16 and PGLite).
        for days in ["NaN", "Infinity", "-Infinity", "1e+21", "1e-7", "-1e-7"] {
            assert_eq!(
                refusal(days),
                (
                    INVALID_DATETIME_FORMAT,
                    format!("invalid input syntax for type interval: \"{days} days\"")
                ),
                "{days:?}"
            );
        }
        for days in ["2147483648", "-2147483649", "100000000000000000000"] {
            assert_eq!(
                refusal(days),
                (
                    INTERVAL_FIELD_OVERFLOW,
                    format!("interval field value out of range: \"{days} days\"")
                ),
                "{days:?}"
            );
        }
    }

    #[test]
    fn a_cutoff_outside_the_timestamp_range_fails_as_postgres_does() {
        for days in ["2147483647", "2500000", "-2147483647"] {
            assert_eq!(
                refusal(days),
                (TIMESTAMP_OUT_OF_RANGE, "timestamp out of range".into()),
                "{days:?}"
            );
        }
        // The most negative day count does not negate (PGLite's Postgres 17 message; Postgres 16 says "timestamp").
        assert_eq!(
            refusal("-2147483648"),
            (INTERVAL_OUT_OF_RANGE, "interval out of range".into())
        );
    }
}
