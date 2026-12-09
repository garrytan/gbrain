//! People-promotion receipts, prefix `4`. A source delete cascades matching receipts; page and
//! purge deletion do not yet remove them.
use crate::cli_reads::pg_text::timestamptz_text;
use crate::error::{CONSTRAINT_VIOLATION, StoreError};
use crate::kv::{KvRead, scan_prefix};
use crate::{Result, Store, get_json, keys, put_json};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Record {
    row: Value,
    created: i64,
    updated: i64,
    lease_until: Option<i64>,
    lease_holder: Option<String>,
}
fn key(id: &str) -> Result<Vec<u8>> {
    if id.contains('\0') {
        return Err(StoreError::invalid("receipt id contains NUL"));
    }
    Ok(keys::text(keys::PEOPLE_PROMOTION_RECEIPT, &[id]))
}
fn rows(read: &dyn KvRead) -> Result<Vec<Record>> {
    let mut out = Vec::new();
    let mut bad = None;
    scan_prefix(
        read,
        &[keys::PEOPLE_PROMOTION_RECEIPT],
        false,
        &mut |_, value| {
            match serde_json::from_slice(value) {
                Ok(row) => out.push(row),
                Err(error) => {
                    bad = Some(StoreError::new(
                        crate::error::STORE_CORRUPT,
                        error.to_string(),
                    ))
                }
            }
            bad.is_none()
        },
    )?;
    if let Some(error) = bad {
        return Err(error);
    }
    Ok(out)
}
fn required<'a>(v: &'a Value, field: &str) -> Result<&'a str> {
    v[field]
        .as_str()
        .ok_or_else(|| StoreError::invalid(format!("receipt {field} must be text")))
}
fn matches(row: &Value, q: &Value) -> bool {
    [
        ("id", "id"),
        ("sourceId", "source_id"),
        ("candidateId", "candidate_id"),
        ("digest", "digest"),
    ]
    .iter()
    .all(|(a, b)| q[*a].is_null() || q[*a] == row[*b])
        && (q["pendingOnly"] != true || row["state"] == "pending")
        && (q["excludeInvalidated"] != true || row["state"] != "invalidated")
        && (q["activeOnly"] != true || row["state"] == "pending" || row["state"] == "committed")
}
fn output(mut r: Record) -> Value {
    r.row["created_at"] = json!(timestamptz_text(r.created));
    r.row["updated_at"] = json!(timestamptz_text(r.updated));
    if let Some(row) = r.row.as_object_mut() {
        row.remove("source_incarnation");
    }
    r.row
}
fn check_enum(v: &Value, field: &str, values: &[&str]) -> Result<()> {
    if !v[field].is_null() && !values.contains(&required(v, field)?) {
        return Err(StoreError::new(
            CONSTRAINT_VIOLATION,
            format!("invalid receipt {field}"),
        ));
    }
    Ok(())
}
impl Store {
    pub fn read_people_promotion_receipt(&self, q: &Value) -> Result<Value> {
        let read = self.read()?;
        let mut found = if let Some(id) = q["id"].as_str() {
            get_json::<Record>(&*read, &key(id)?)?.into_iter().collect()
        } else {
            rows(&*read)?
        };
        found.retain(|r| matches(&r.row, q));
        found.sort_by(|a, b| b.created.cmp(&a.created));
        Ok(found.into_iter().next().map(output).unwrap_or(Value::Null))
    }
    pub fn list_pending_people_promotions(&self, q: &Value) -> Result<Value> {
        let mut found = rows(&*self.read()?)?;
        found.retain(|r| {
            r.row["state"] == "pending"
                && (q["sourceIds"].is_null()
                    || q["sourceIds"]
                        .as_array()
                        .is_some_and(|ids| ids.contains(&r.row["source_id"])))
        });
        found.sort_by(|a, b| a.updated.cmp(&b.updated));
        Ok(Value::Array(
            found.into_iter().take(50).map(output).collect(),
        ))
    }
    pub fn insert_people_promotion_receipt(&self, input: &Value) -> Result<bool> {
        let id = required(input, "id")?;
        let source = required(input, "source_id")?;
        for field in [
            "source_incarnation",
            "candidate_id",
            "digest",
            "mode",
            "target_slug",
        ] {
            required(input, field)?;
        }
        if input.get("plan").is_none_or(Value::is_null) {
            return Err(StoreError::invalid("receipt plan is required"));
        }
        check_enum(input, "mode", &["create", "into"])?;
        let k = key(id)?;
        self.write(|tx| {
            if tx.get(&keys::text(keys::SOURCE, &[source]))?.is_none() {
                return Err(StoreError::new(
                    CONSTRAINT_VIOLATION,
                    "receipt source does not exist",
                ));
            }
            if tx.get(&k)?.is_some()
                || rows(&*tx)?.iter().any(|r| {
                    r.row["state"] == "pending"
                        && r.row["source_id"] == input["source_id"]
                        && r.row["candidate_id"] == input["candidate_id"]
                })
            {
                return Ok(false);
            }
            let mut row = input.clone();
            row["state"] = json!("pending");
            row["step"] = json!("page");
            for field in [
                "page_request_id",
                "move_request_id",
                "page_revision",
                "outcome",
                "invalidated_reason",
            ] {
                row[field] = Value::Null;
            }
            let now = self.env.now_micros();
            put_json(
                tx,
                &k,
                &Record {
                    row,
                    created: now,
                    updated: now,
                    lease_until: None,
                    lease_holder: None,
                },
            )?;
            Ok(true)
        })
    }
    pub fn patch_people_promotion_receipt(&self, p: &Value) -> Result<()> {
        let k = key(required(p, "id")?)?;
        check_enum(
            p,
            "state",
            &["pending", "committed", "undone", "invalidated"],
        )?;
        check_enum(p, "step", &["page", "moves", "done"])?;
        self.write(|tx| {
            let Some(mut r) = get_json::<Record>(&*tx, &k)? else {
                return Ok(());
            };
            if p["onlyValid"] == true && r.row["state"] == "invalidated" {
                return Ok(());
            }
            for field in [
                "state",
                "step",
                "outcome",
                "page_request_id",
                "move_request_id",
            ] {
                if !p[field].is_null() {
                    r.row[field] = p[field].clone();
                }
            }
            if let Some(v) = p.get("page_revision") {
                r.row["page_revision"] = v.clone();
            }
            if r.row["state"] == "pending"
                && rows(&*tx)?.iter().any(|other| {
                    other.row["id"] != r.row["id"]
                        && other.row["state"] == "pending"
                        && other.row["source_id"] == r.row["source_id"]
                        && other.row["candidate_id"] == r.row["candidate_id"]
                })
            {
                return Err(StoreError::new(
                    CONSTRAINT_VIOLATION,
                    "pending receipt already exists",
                ));
            }
            r.updated = self.env.now_micros();
            put_json(tx, &k, &r)
        })
    }
    pub fn acquire_people_promotion_lease(&self, q: &Value) -> Result<bool> {
        let k = key(required(q, "id")?)?;
        let holder = required(q, "holder")?;
        self.write(|tx| {
            let Some(mut r) = get_json::<Record>(&*tx, &k)? else {
                return Ok(false);
            };
            let now = self.env.now_micros();
            if r.lease_until.is_some_and(|until| until >= now) {
                return Ok(false);
            }
            r.lease_until = Some(now + 900_000_000);
            r.lease_holder = Some(holder.to_owned());
            put_json(tx, &k, &r)?;
            Ok(true)
        })
    }
    pub fn release_people_promotion_lease(&self, q: &Value) -> Result<()> {
        let k = key(required(q, "id")?)?;
        let holder = required(q, "holder")?;
        self.write(|tx| {
            if let Some(mut r) = get_json::<Record>(&*tx, &k)? {
                if r.lease_holder.as_deref() == Some(holder) {
                    r.lease_until = None;
                    r.lease_holder = None;
                    put_json(tx, &k, &r)?;
                }
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn existing_key_encodings_stay_byte_identical() {
        assert_eq!(keys::text(keys::PAGE, &["default", "a"]), b"Pdefault\0a");
        assert_eq!(keys::text(keys::FACT, &["a"]), b"Fa");
        assert_eq!(keys::text(keys::PERSISTENCE, &["a"]), b"da");
        assert_eq!(keys::text(keys::TRUST, &["a"]), b"ta");
        assert_eq!(keys::text(keys::TELEMETRY, &["a"]), b"aa");
        assert_eq!(
            keys::family_text(keys::GUEST_PROMOTION, &["a", "b"]),
            b"~pa\0b"
        );
        assert_eq!(keys::meta("a"), b"Ma");
        assert_eq!(key("abc").unwrap(), b"4abc");
    }
    #[test]
    fn malformed_receipt_storage_is_never_an_empty_success() {
        let store = crate::test_support::store();
        store
            .write(|tx| tx.put(&key("broken")?, b"bad json"))
            .unwrap();
        assert_eq!(
            store
                .list_pending_people_promotions(&json!({}))
                .unwrap_err()
                .code,
            crate::error::STORE_CORRUPT
        );
    }
    #[test]
    fn a_null_receipt_plan_is_refused() {
        let store = crate::test_support::store();
        let input = json!({"id":"null-plan", "source_id":"default", "source_incarnation":"inc", "candidate_id":"cand", "digest":"d", "mode":"create", "target_slug":"people/example", "plan":null});
        assert_eq!(
            store
                .insert_people_promotion_receipt(&input)
                .unwrap_err()
                .code,
            crate::error::INVALID_ARGUMENT
        );
    }
    #[test]
    fn receipts_enforce_unique_claims_and_holder_conditional_leases() {
        let store = crate::test_support::store();
        let input = json!({"id":"abc", "source_id":"default", "source_incarnation":"inc", "candidate_id":"cand", "digest":"d", "mode":"create", "target_slug":"people/example", "plan":{}});
        assert!(store.insert_people_promotion_receipt(&input).unwrap());
        assert!(!store.insert_people_promotion_receipt(&input).unwrap());
        assert!(
            store
                .acquire_people_promotion_lease(&json!({"id":"abc","holder":"one"}))
                .unwrap()
        );
        store
            .release_people_promotion_lease(&json!({"id":"abc","holder":"two"}))
            .unwrap();
        assert!(
            !store
                .acquire_people_promotion_lease(&json!({"id":"abc","holder":"two"}))
                .unwrap()
        );
        store
            .release_people_promotion_lease(&json!({"id":"abc","holder":"one"}))
            .unwrap();
        assert!(
            store
                .acquire_people_promotion_lease(&json!({"id":"abc","holder":"two"}))
                .unwrap()
        );
    }
    #[test]
    fn receipt_lease_expires_strictly_after_fifteen_minutes() {
        use std::sync::{
            Arc,
            atomic::{AtomicI64, Ordering},
        };
        struct Clock(AtomicI64);
        impl crate::Env for Clock {
            fn now_micros(&self) -> i64 {
                self.0.load(Ordering::SeqCst)
            }
            fn new_uuid(&self) -> String {
                "00000000-0000-4000-8000-000000000001".into()
            }
        }
        let clock = Arc::new(Clock(AtomicI64::new(1_000_000)));
        let store = crate::test_support::store_on(clock.clone());
        store.insert_people_promotion_receipt(&json!({"id":"exp", "source_id":"default", "source_incarnation":"inc", "candidate_id":"cand", "digest":"d", "mode":"create", "target_slug":"people/example", "plan":{}})).unwrap();
        let q = json!({"id":"exp", "holder":"one"});
        assert!(store.acquire_people_promotion_lease(&q).unwrap());
        clock.0.store(901_000_000, Ordering::SeqCst);
        assert!(!store.acquire_people_promotion_lease(&q).unwrap());
        clock.0.store(901_000_001, Ordering::SeqCst);
        assert!(store.acquire_people_promotion_lease(&q).unwrap());
    }
}
