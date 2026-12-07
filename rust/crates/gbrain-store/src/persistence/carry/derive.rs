//! The sort key and row digest of a carried row, derived in Rust from the row itself. The byte contract is the one
//! `src/shadow/follow-digest.ts` defines (`sortKey`, `rowDigest`): the caller sends both, and the store refuses an entry
//! whose sort key or digest is not the one it derives from the row it was sent with, so a batch cannot pair one row with
//! another row's entry.

use super::rows::Spec;
use crate::error::{INVALID_ARGUMENT, Result, StoreError};
use crate::seed::SeedRow;
use sha2::{Digest as _, Sha256};

/// How a primary key column becomes sort key bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum KeyTy {
    /// `smallint`, `integer`, `bigint`: 8 bytes big-endian with the sign bit flipped.
    Int,
    /// `uuid`: its 16 bytes.
    Uuid,
    /// `text` (collation C): its UTF-8 bytes then `00 00`.
    Text,
}

use KeyTy::{Int, Text, Uuid};

/// The type of each key column of a relation, in `Spec::key` order (schema v354).
pub(super) fn key_types(relation: &str) -> Option<&'static [KeyTy]> {
    Some(match relation {
        "git_canonical_brain" | "persistence_brain" => &[Int],
        "op_checkpoints" => &[Text, Text],
        "op_checkpoint_paths" => &[Text, Text, Text],
        "persistence_counters" | "persistence_source_bindings" => &[Text],
        "persistence_effects" => &[Int],
        "persistence_host_bindings" | "persistence_writer_protocols" => &[Uuid, Uuid],
        "persistence_local_writers"
        | "persistence_requests"
        | "persistence_topology_changes"
        | "persistence_worktree_refreshes"
        | "persistence_worktrees" => &[Uuid],
        "sync_wanted_markers" => &[Text, Text],
        "persistence_consumers" => &[Uuid, Int, Text],
        _ => return None,
    })
}

fn mismatch(relation: &str, what: impl std::fmt::Display) -> StoreError {
    StoreError::new(
        INVALID_ARGUMENT,
        format!("carry_entry_mismatch: {relation}: {what}"),
    )
}

/// The sort key of `row`'s primary key columns.
pub(super) fn sort_key(spec: &Spec, row: &SeedRow) -> Result<Vec<u8>> {
    let types = key_types(spec.relation)
        .filter(|t| t.len() == spec.key.len())
        .ok_or_else(|| mismatch(spec.relation, "the relation has no sort key types"))?;
    let mut out = Vec::new();
    for (col, ty) in spec.key.iter().zip(types) {
        let text = row
            .get(*col)
            .and_then(|v| v.as_deref())
            .ok_or_else(|| mismatch(spec.relation, format!("key column {col} is NULL")))?;
        match ty {
            Int => {
                let digits = text.strip_prefix('-').unwrap_or(text);
                if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(mismatch(
                        spec.relation,
                        format!("key column {col} holds {text:?}, not an integer"),
                    ));
                }
                let n: i128 = text.parse().map_err(|_| {
                    mismatch(
                        spec.relation,
                        format!("key column {col} holds {text:?}, out of range"),
                    )
                })?;
                out.extend_from_slice(&((n as u64) ^ (1 << 63)).to_be_bytes());
            }
            Uuid => {
                let hex: String = text.chars().filter(|c| *c != '-').collect();
                if hex.len() != 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(mismatch(
                        spec.relation,
                        format!("key column {col} holds {text:?}, not a uuid"),
                    ));
                }
                for i in 0..16 {
                    out.push(u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap_or_default());
                }
            }
            Text => {
                out.extend_from_slice(text.as_bytes());
                out.extend_from_slice(&[0, 0]);
            }
        }
    }
    Ok(out)
}

/// The row digest: sha256 over the columns sorted by name (byte order; a `BTreeMap` iterates so), each as
/// `u32be(len name) name` then `00` for NULL or `01 u32be(len value) value`.
pub(super) fn row_digest(row: &SeedRow) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for (name, value) in row {
        hasher.update((name.len() as u32).to_be_bytes());
        hasher.update(name.as_bytes());
        match value {
            None => hasher.update([0u8]),
            Some(v) => {
                hasher.update([1u8]);
                hasher.update((v.len() as u32).to_be_bytes());
                hasher.update(v.as_bytes());
            }
        }
    }
    hasher.finalize().into()
}

/// Refuses a sent entry that is not the one `row` derives.
pub(super) fn check_entry(
    spec: &Spec,
    row: &SeedRow,
    sort: &[u8],
    digest: &[u8; 32],
) -> Result<Vec<u8>> {
    let derived = sort_key(spec, row)?;
    if derived != sort {
        return Err(mismatch(
            spec.relation,
            "the sort key sent is not the one the row's key columns derive",
        ));
    }
    if &row_digest(row) != digest {
        return Err(mismatch(
            spec.relation,
            "the digest sent is not the one the row derives",
        ));
    }
    Ok(derived)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persistence::carry::rows::{spec, specs};

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// A spec stand-in is not needed: `sort_key` reads only the relation, the key columns and the row.
    fn key(relation: &str, cols: &[(&str, &str)]) -> String {
        let row: SeedRow = cols
            .iter()
            .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
            .collect();
        hex(&sort_key(spec(relation).unwrap(), &row).unwrap())
    }

    /// Goldens from `src/shadow/follow-digest.ts` (`sortKey`, `rowDigest`) run on the same inputs.
    #[test]
    fn the_sort_key_and_digest_are_the_bytes_follow_digest_ts_makes() {
        assert_eq!(
            key("persistence_effects", &[("id", "-5")]),
            "7ffffffffffffffb"
        );
        assert_eq!(
            key("persistence_effects", &[("id", "18446744073709551617")]),
            "8000000000000001"
        );
        assert_eq!(
            key(
                "persistence_host_bindings",
                &[
                    ("worktree_id", "11111111-1111-4111-8111-111111111111"),
                    ("host_id", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA")
                ]
            ),
            "11111111111141118111111111111111aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
        );
        assert_eq!(
            key(
                "persistence_consumers",
                &[
                    ("host_id", "11111111-1111-4111-8111-111111111111"),
                    ("pid", "7"),
                    ("nonce", "héllo")
                ]
            ),
            "11111111111141118111111111111111800000000000000768c3a96c6c6f0000"
        );
        let row: SeedRow = [
            ("b", Some("x")),
            ("a", None),
            ("Z", Some("é")),
            ("aa", Some("")),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.map(str::to_owned)))
        .collect();
        assert_eq!(
            hex(&row_digest(&row)),
            "1a2415982c4acbeaa686f8287628b25915698c88959793ed6eb6513062fbdd3f"
        );
    }

    #[test]
    fn every_relation_types_each_of_its_key_columns() {
        for s in specs() {
            assert_eq!(
                key_types(s.relation).map(<[KeyTy]>::len),
                Some(s.key.len()),
                "{}",
                s.relation
            );
        }
    }

    #[test]
    fn a_key_column_that_is_not_its_type_has_no_sort_key() {
        let one = |c: &str, v: Option<&str>| -> SeedRow {
            [(c.to_owned(), v.map(str::to_owned))].into_iter().collect()
        };
        let s = spec("persistence_effects").unwrap();
        assert!(sort_key(s, &one("id", Some("1x"))).is_err());
        assert!(sort_key(s, &one("id", None)).is_err());
        let w = spec("persistence_worktrees").unwrap();
        assert!(sort_key(w, &one("id", Some("not-a-uuid"))).is_err());
    }
}
