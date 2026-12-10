//! The retire-only hold (`Store::hold_to_retire`): the exclusive open a reseed or a restart takes on the old shadow store
//! before it moves the store aside or deletes it. It runs no format upgrade, no seed or fingerprint-context check and no
//! repair, so a store that every normal open refuses (`shadow_reseed_required`) can still be retired under its own lock.
//! It admits no read or write: the handle only holds redb's file lock until it is dropped.
//!
//! redb's writable open recovers a record file that was not closed cleanly, which rewrites its housekeeping pages (no
//! record and no format number changes); that store is retired next, so nothing reads those bytes again.

use std::path::Path;

use crate::error::{Result, StoreError};
use crate::{StoredFormat, format, get_json, keys};

/// The open the reseed retires; dropping it releases the lock.
pub struct RetireHold {
    _kv: crate::redb_kv::RedbKv,
    seed_id: Option<String>,
}

impl RetireHold {
    /// The seed the store records (`M shadow_seed`), read without judging the rest of the record.
    pub fn seed_id(&self) -> Option<&str> {
        self.seed_id.as_deref()
    }
}

impl crate::Store {
    /// Opens the brain directory `dir` only to retire it. Errors: `store_locked` while another handle or process holds
    /// it, `store_missing` when it has no record file, `format_unknown` for a format this build does not read,
    /// `store_io`, and `store_corrupt` (also when FORMAT names another brain than the record file).
    pub fn hold_to_retire(dir: &Path) -> Result<RetireHold> {
        let on_disk = format::read(dir)?;
        let kv = crate::redb_kv::RedbKv::open_existing_path(&dir.join(format::RECORDS_FILE))?;
        let read = crate::kv::Kv::snapshot(&kv)?;
        if let Some(stored) = get_json::<StoredFormat>(&*read, &keys::meta("format"))? {
            format::check_version(stored.format_version)?;
            // As every normal open does: a record file that FORMAT says belongs to another brain is never retired as this
            // brain's store (a restore that rotated the brain id still names the id it rotated from).
            if let Some(on_disk) = &on_disk
                && on_disk.brain_id != stored.brain_id
                && stored.rotated_from.as_deref() != Some(on_disk.brain_id.as_str())
            {
                return Err(StoreError::new(
                    crate::error::STORE_CORRUPT,
                    "FORMAT names a different brain than the record file; nothing was changed",
                ));
            }
        }
        let manifest = get_json::<serde_json::Value>(&*read, &keys::meta(crate::seed::MANIFEST))?;
        let seed_id = match manifest {
            None => None,
            Some(m) => Some(
                m.get("seed_id")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| {
                        StoreError::new(
                            crate::error::STORE_CORRUPT,
                            "the seed record names no seed; nothing was changed",
                        )
                    })?
                    .to_string(),
            ),
        };
        drop(read);
        Ok(RetireHold { _kv: kv, seed_id })
    }
}
