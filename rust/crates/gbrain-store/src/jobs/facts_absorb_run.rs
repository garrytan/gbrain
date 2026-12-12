//! `readFactsAbsorbRun(key)` (`src/core/engine-sql/part7b-7375-r.ts`, master 509054b0be `repair/failed-writes.ts`
//! factsRecovery): the newest `facts-absorb` job under an idempotency key.

use super::*;

impl Store {
    /// `{ status, data }` of the highest-id job named `facts-absorb` whose idempotency key is `key`, or null.
    pub fn read_facts_absorb_run(&self, key: &str) -> Result<Value> {
        crate::pg_input::no_nul_pg(&[key])?;
        let read = self.read()?;
        let newest = all_rows(&*read)?
            .into_iter()
            .filter(|r| r.name == "facts-absorb" && r.idempotency_key.as_deref() == Some(key))
            .max_by_key(|r| r.id);
        Ok(newest.map_or(
            Value::Null,
            |r| json!({ "status": r.status, "data": r.data }),
        ))
    }
}
