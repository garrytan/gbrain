//! The config table: string keys to string values. Mirrors `getConfig`, `setConfig`,
//! `unsetConfig`, `listConfigKeys` and `getAllConfig` of the PGLite engine.

use crate::error::{Result, StoreError};
use crate::kv::{KvRead, prefix_end};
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

/// One row of `readJournalLimitRows`: a config row, or the last row (key `None`) with the largest
/// segmented page size as text (`None` when there is none).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct JournalLimitRow {
    pub key: Option<String>,
    pub value: Option<String>,
}

/// `config` keys `LIKE 'persistence.limits.%'`: the prefix, then anything.
const JOURNAL_LIMITS_PREFIX: &str = "persistence.limits.";
/// The page body keys the journal limits read beside its own (`PAGE_BODY_CONFIG_KEYS.segmentedStorage`,
/// `.maxBytes`).
const JOURNAL_PAGE_KEYS: [&str; 2] = ["pages.max_bytes", "pages.segmented_storage"];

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

fn scan_config_range(
    read: &dyn KvRead,
    start: &[u8],
    end: &[u8],
    out: &mut Vec<(String, String)>,
    bad: &mut bool,
) -> Result<()> {
    if start >= end {
        return Ok(());
    }
    read.scan(start, end, false, &mut |k, v| {
        match (std::str::from_utf8(&k[1..]), std::str::from_utf8(v)) {
            (Ok(key), Ok(value)) => out.push((key.to_string(), value.to_string())),
            _ => *bad = true,
        }
        true
    })
}

pub(crate) fn scan_config(
    read: &dyn KvRead,
    prefix: &str,
    exclude_prefix: Option<&str>,
) -> Result<Vec<(String, String)>> {
    let mut out = Vec::new();
    let mut bad = false;
    let start = keys::text(keys::CONFIG, &[prefix]);
    let end = prefix_end(&start).unwrap_or_else(|| vec![0xFF; 64]);
    if let Some(ex) = exclude_prefix {
        let ex_start = keys::text(keys::CONFIG, &[ex]);
        let ex_end = prefix_end(&ex_start).unwrap_or_else(|| vec![0xFF; 64]);
        let left_end = ex_start.as_slice().min(end.as_slice());
        scan_config_range(read, &start, left_end, &mut out, &mut bad)?;
        let right_start = ex_end.as_slice().max(start.as_slice());
        scan_config_range(read, right_start, &end, &mut out, &mut bad)?;
    } else {
        scan_config_range(read, &start, &end, &mut out, &mut bad)?;
    }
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

    /// Test probe (feature `test-probes`, never in the addon): sets `key` to `value` in one write
    /// statement, then panics inside that statement, as a bug in a member would. The binding's
    /// tests use it to show what a panic that reaches JavaScript as `internal_error` leaves behind.
    #[cfg(feature = "test-probes")]
    #[doc(hidden)]
    pub fn probe_panic_in_statement(&self, key: &str, value: &str) -> Result<()> {
        let key = config_key(key)?;
        self.write(|tx| -> Result<()> {
            tx.put(&key, value.as_bytes())?;
            panic!("probe_panic_in_statement panicked on purpose")
        })
    }

    /// Writes `key` = `value` in one statement that succeeds, then panics after it, as a bug in a
    /// member after its last statement would (a publication after an import). The binding's tests
    /// use it to show that such a panic still leaves the transaction rollback-only.
    #[cfg(feature = "test-probes")]
    #[doc(hidden)]
    pub fn probe_panic_after_statement(&self, key: &str, value: &str) -> Result<()> {
        let key = config_key(key)?;
        self.write(|tx| tx.put(&key, value.as_bytes()))?;
        panic!("probe_panic_after_statement panicked on purpose")
    }

    /// Sets `key` only when it has no value; returns true when it wrote. Mirrors `insertConfigIfAbsent`
    /// (`INSERT ... ON CONFLICT (key) DO NOTHING`).
    pub fn insert_config_if_absent(&self, key: &str, value: &str) -> Result<bool> {
        let key = config_key(key)?;
        self.write(|tx| {
            if tx.get(&key)?.is_some() {
                return Ok(false);
            }
            tx.put(&key, value.as_bytes())?;
            Ok(true)
        })
    }

    /// `lockContentDriftState(key, initial)`: stores `initial` under `key` when the key has no value, then returns the
    /// stored value (`INSERT ... ON CONFLICT (key) DO NOTHING`, then `SELECT value ... FOR UPDATE`). The store has one
    /// writer, so the write itself is the lock.
    pub fn ensure_config(&self, key: &str, initial: &str) -> Result<String> {
        let key = config_key(key)?;
        self.write(|tx| match tx.get(&key)? {
            Some(bytes) => String::from_utf8(bytes).map_err(|_| {
                StoreError::new(crate::error::STORE_CORRUPT, "a config value is not UTF-8")
            }),
            None => {
                tx.put(&key, initial.as_bytes())?;
                Ok(initial.to_owned())
            }
        })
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

    /// `readJournalLimitRows()`: the `persistence.limits.*` and page body limit config rows by key,
    /// then one row with key `None` whose value is the largest segmented page's `body_bytes` as text
    /// (`None` when no segmented page has one). Mirrors `JOURNAL_LIMITS_SQL`; the store has no
    /// size index that can be invalid, so its value is never `'unindexed'`.
    pub fn read_journal_limit_rows(&self) -> Result<Vec<JournalLimitRow>> {
        let read = self.read()?;
        let mut rows = self.scan_config(&*read, JOURNAL_LIMITS_PREFIX, None)?;
        for key in JOURNAL_PAGE_KEYS {
            let stored = read_config(&*read, key)?;
            if let Some(value) = crate::access_flag::assumed_config(self.flag_assumed, key, stored)
            {
                rows.push((key.to_string(), value));
            }
        }
        rows.sort();
        let largest = crate::page_body::max_segmented_body_bytes(&*read)?;
        let mut out: Vec<JournalLimitRow> = rows
            .into_iter()
            .map(|(key, value)| JournalLimitRow {
                key: Some(key),
                value: Some(value),
            })
            .collect();
        out.push(JournalLimitRow {
            key: None,
            value: largest.map(|bytes| bytes.to_string()),
        });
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct RecordingKv {
        rows: BTreeMap<Vec<u8>, Vec<u8>>,
        visited: RefCell<Vec<String>>,
    }

    impl KvRead for RecordingKv {
        fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
            Ok(self.rows.get(key).cloned())
        }

        fn scan(
            &self,
            start: &[u8],
            end: &[u8],
            reverse: bool,
            f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
        ) -> Result<()> {
            let iter: Vec<(&Vec<u8>, &Vec<u8>)> =
                self.rows.range(start.to_vec()..end.to_vec()).collect();
            if reverse {
                for (k, v) in iter.into_iter().rev() {
                    self.visited
                        .borrow_mut()
                        .push(String::from_utf8_lossy(&k[1..]).into_owned());
                    if !f(k, v) {
                        break;
                    }
                }
            } else {
                for (k, v) in iter {
                    self.visited
                        .borrow_mut()
                        .push(String::from_utf8_lossy(&k[1..]).into_owned());
                    if !f(k, v) {
                        break;
                    }
                }
            }
            Ok(())
        }
    }

    #[test]
    fn bulk_config_scan_skips_excluded_prefix_range_without_visiting_rows() {
        let mut rows = BTreeMap::new();
        for (k, v) in [
            ("search.mode", "balanced"),
            ("transcripts.archive.enabled", "true"),
            ("transcripts.archive.ledger", "exact-without-dot"),
            ("transcripts.archive.ledger.", "bare-prefix"),
            (
                "transcripts.archive.ledger.conversations.claude-code.abc.2026-12-01",
                "huge-blob-1",
            ),
            (
                "transcripts.archive.ledger.conversations.codex.def.2026-12-02",
                "huge-blob-2",
            ),
            ("transcripts.archive.ledger/", "right-after-dot"),
            ("transcripts.archive.source", "conversations"),
        ] {
            rows.insert(config_key(k).unwrap(), v.as_bytes().to_vec());
        }
        let kv = RecordingKv {
            rows,
            visited: RefCell::new(Vec::new()),
        };

        let result: BTreeMap<String, String> =
            scan_config(&kv, "", Some(BULK_EXCLUDED_CONFIG_PREFIX))
                .unwrap()
                .into_iter()
                .collect();
        let visited = kv.visited.borrow();

        assert!(
            visited
                .iter()
                .all(|k| !k.starts_with(BULK_EXCLUDED_CONFIG_PREFIX)),
            "expected KV scan to skip excluded ledger range completely, visited: {:?}",
            visited
        );
        assert_eq!(
            result.get("search.mode").map(String::as_str),
            Some("balanced")
        );
        assert_eq!(
            result
                .get("transcripts.archive.enabled")
                .map(String::as_str),
            Some("true")
        );
        assert_eq!(
            result.get("transcripts.archive.ledger").map(String::as_str),
            Some("exact-without-dot")
        );
        assert_eq!(
            result
                .get("transcripts.archive.ledger/")
                .map(String::as_str),
            Some("right-after-dot")
        );
        assert_eq!(
            result.get("transcripts.archive.source").map(String::as_str),
            Some("conversations")
        );
        assert!(!result.contains_key("transcripts.archive.ledger."));
        assert!(
            !result.contains_key(
                "transcripts.archive.ledger.conversations.claude-code.abc.2026-12-01"
            )
        );
    }
}
