//! The config table: string keys to string values. Mirrors `getConfig`, `setConfig`,
//! `unsetConfig`, `listConfigKeys` and `getAllConfig` of the PGLite engine.

use crate::error::{Result, StoreError};
use crate::kv::{KvRead, scan_prefix};
use crate::{Store, keys};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// Bulk config reads (`getAllConfig`) exclude conversation archive ledger rows, matching the
/// SQL engines' `WHERE key NOT LIKE 'transcripts.archive.ledger.%'`. Single-key `get_config`,
/// `list_config_keys`, and `get_config_values` remain unfiltered.
pub const BULK_EXCLUDED_CONFIG_PREFIX: &str = "transcripts.archive.ledger.";

/// One row of `getConfigValues`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConfigValueRow {
    pub key: String,
    pub value: String,
}

pub(crate) fn config_key(key: &str) -> Result<Vec<u8>> {
    if key.contains('\0') {
        return Err(StoreError::invalid("a config key cannot contain NUL"));
    }
    Ok(keys::text(keys::CONFIG, &[key]))
}

pub(crate) fn read_config(read: &dyn KvRead, key: &str) -> Result<Option<String>> {
    match read.get(&config_key(key)?)? {
        Some(bytes) => Ok(Some(String::from_utf8(bytes).map_err(|_| {
            StoreError::new(crate::error::STORE_CORRUPT, "a config value is not UTF-8")
        })?)),
        None => Ok(None),
    }
}

fn scan_config(
    read: &dyn KvRead,
    prefix: &str,
    exclude_prefix: Option<&str>,
) -> Result<Vec<(String, String)>> {
    let mut out = Vec::new();
    let mut bad = false;
    scan_prefix(
        read,
        &keys::text(keys::CONFIG, &[prefix]),
        false,
        &mut |k, v| {
            match std::str::from_utf8(&k[1..]) {
                Ok(key) => {
                    if exclude_prefix.is_some_and(|ex| key.starts_with(ex)) {
                        return true;
                    }
                    match std::str::from_utf8(v) {
                        Ok(value) => out.push((key.to_string(), value.to_string())),
                        Err(_) => bad = true,
                    }
                }
                Err(_) => bad = true,
            }
            true
        },
    )?;
    if bad {
        return Err(StoreError::new(
            crate::error::STORE_CORRUPT,
            "a config record is not UTF-8",
        ));
    }
    Ok(out)
}

impl Store {
    /// The value of `key`, or `None`. Mirrors `getConfig`.
    pub fn get_config(&self, key: &str) -> Result<Option<String>> {
        let stored = read_config(&*self.read()?, key)?;
        Ok(crate::access_flag::assumed_config(
            self.flag_assumed,
            key,
            stored,
        ))
    }

    /// Sets `key`, replacing any value. Mirrors `setConfig`.
    pub fn set_config(&self, key: &str, value: &str) -> Result<()> {
        let key = config_key(key)?;
        self.write(|tx| tx.put(&key, value.as_bytes()))
    }

    /// Removes `key`; returns how many rows were removed (0 or 1). Mirrors `unsetConfig`.
    pub fn unset_config(&self, key: &str) -> Result<u32> {
        let key = config_key(key)?;
        self.write(|tx| {
            if tx.get(&key)?.is_none() {
                return Ok(0);
            }
            tx.delete(&key)?;
            Ok(1)
        })
    }

    /// Keys that start with `prefix` (literally: `%` and `_` are ordinary characters), sorted.
    /// Mirrors `listConfigKeys`.
    pub fn list_config_keys(&self, prefix: &str) -> Result<Vec<String>> {
        config_key(prefix)?;
        Ok(self
            .scan_config(&*self.read()?, prefix, None)?
            .into_iter()
            .map(|(key, _)| key)
            .collect())
    }

    /// Every config entry except bulk-excluded archive ledger rows. Mirrors `getAllConfig`.
    pub fn get_all_config(&self) -> Result<BTreeMap<String, String>> {
        Ok(self
            .scan_config(&*self.read()?, "", Some(BULK_EXCLUDED_CONFIG_PREFIX))?
            .into_iter()
            .collect())
    }

    /// `getConfigValues(keys)`: the stored `{key, value}` rows of the named keys, ordered by key,
    /// each key once; a key with no row (or one that cannot be a key) is left out. Mirrors
    /// `getConfigValues`.
    pub fn get_config_values(&self, keys: &[String]) -> Result<Vec<ConfigValueRow>> {
        let read = self.read()?;
        let wanted: BTreeSet<&str> = keys
            .iter()
            .map(String::as_str)
            .filter(|k| !k.contains('\0'))
            .collect();
        let mut out = Vec::new();
        for key in wanted {
            let stored = read_config(&*read, key)?;
            if let Some(value) = crate::access_flag::assumed_config(self.flag_assumed, key, stored)
            {
                out.push(ConfigValueRow {
                    key: key.to_string(),
                    value,
                });
            }
        }
        Ok(out)
    }

    /// `scan_config` with the member-access flag read as `'1'` when the open-time scan could not
    /// store it (`Store::flag_assumed`).
    fn scan_config(
        &self,
        read: &dyn KvRead,
        prefix: &str,
        exclude_prefix: Option<&str>,
    ) -> Result<Vec<(String, String)>> {
        let mut rows = scan_config(read, prefix, exclude_prefix)?;
        let flag = crate::access_flag::RESTRICTIONS_PRESENT_KEY;
        if self.flag_assumed && flag.starts_with(prefix) {
            rows.retain(|(key, _)| key != flag);
            rows.push((flag.to_string(), "1".to_string()));
            rows.sort();
        }
        Ok(rows)
    }
}
