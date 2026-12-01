//! The `FORMAT` file: a small JSON record beside the record file that says which store format
//! the directory holds. It is read before the record file is opened, so a directory written by a
//! newer build is refused without being touched.

use crate::error::{FORMAT_UNKNOWN, Result, STORE_IO, StoreError};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::Path;

/// The store format this build reads and writes.
///
/// - 1: the chunk stats and the unfinished-request counters are one JSON record each.
/// - 2: each counter is its own record, so concurrent writers add to it without conflict
///   (`chunks::STATS_CHUNKS`, `journal::OUTSTANDING`). A format-1 brain is upgraded in one
///   write transaction when it opens (`Store::open_kv`); a build that reads only format 1
///   refuses a format-2 brain instead of missing its counts.
/// - 3: a page projection job is a compact binary record, not JSON
///   (`persistence::projection_queue::encode_job`), and the record file keeps its commit
///   sequence beside the id counters (`redb_kv::SEQ_KEY`). A format-2 brain is upgraded when it
///   opens; a build that reads only formats 1 and 2 refuses a format-3 brain instead of failing
///   on its jobs.
/// - 4: the store keeps keyword postings (`keyword/index.rs`) and every write keeps them in step.
///   The upgrade clears them and marks the index incomplete in the same transaction; a background
///   build fills them (`keyword/index_build.rs`). A build without the index refuses a format-4
///   brain, as its writes would leave the postings stale.
/// - 5: a take record carries its `trust_tier` and `write_origin` (`trust/row_trust.rs`), stamped
///   by every takes writer (`takes::store_take`). Nothing is rewritten: a take stored before reads
///   `unknown`, the column default. A build without the field refuses a format-5 brain, as a take it
///   rewrote would lose its tier.
/// - 6: the records are this build's shapes. The v0.60.766.0 Rust addon's shadow seed also wrote
///   format 5 but kept page purge tombstones, derived generations and oauth clients in other
///   shapes; the upgrade carries them over (`seed/format_5.rs`) or refuses the brain with
///   `shadow_reseed_required`. A build that writes the old shapes refuses a format-6 brain.
/// - 7: the loop mutes (`loop_suppressions`) are at `F 0x11`, no longer at `F 0x10` beside the take
///   purge tombstones, whose reads scanned them (`facts/key_split.rs`). The upgrade moves each mute
///   in the one transaction, or refuses a record under `F 0x10` it cannot classify with
///   `shadow_reseed_required`. A build that keeps both kinds at `F 0x10` refuses a format-7 brain.
/// - 21: the shadow follower keeps two key indexes beside its digest entries (`M shadow_ref/...` finds
///   the dependents of a page, `M shadow_uniq/...` the holders of a unique key; `seed/follow.rs`), so
///   a page delete and a key clash read the entries they concern, not the whole relation. A store
///   with no digest entry starts with a complete index; one that holds entries stays without it and
///   keeps scanning until it is seeded again (the `M shadow_index` marker). A build without the
///   indexes refuses a format-21 store, as its writes would leave them stale. Numbers 8 to 20 are
///   other branches' (see `docs/store/format.md`).
pub const FORMAT_VERSION: u32 = 21;
/// The format this branch started from, the last one before the follow index.
pub(crate) const FORMAT_BEFORE_FOLLOW_INDEX: u32 = 7;
/// Every format version this build can open. Addon exports list these as `formatVersions`.
pub const FORMAT_VERSIONS: &[u32] = &[1, 2, 3, 4, 5, 6, FORMAT_BEFORE_FOLLOW_INDEX, FORMAT_VERSION];

pub const FORMAT_FILE: &str = "FORMAT";
pub const RECORDS_FILE: &str = "records.redb";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FormatRecord {
    pub format_version: u32,
    pub engine_abi: u32,
    pub catalog_version: u32,
    /// The TypeScript `config.version` the records match.
    pub schema_version: u32,
    pub brain_id: String,
    pub created_by: String,
}

/// Checks a version number read from `FORMAT` or from the format record in the store.
pub fn check_version(version: u32) -> Result<()> {
    check_version_in(version, FORMAT_VERSIONS)
}

/// `check_version` for a build that opens only the formats in `known` (ascending). The store
/// passes `FORMAT_VERSIONS`; tests pass an older list to show what an older build does.
pub(crate) fn check_version_in(version: u32, known: &[u32]) -> Result<()> {
    if known.contains(&version) {
        return Ok(());
    }
    let newest = known.last().copied().unwrap_or(0);
    let why = if version > newest { "newer" } else { "older" };
    Err(StoreError::new(
        FORMAT_UNKNOWN,
        format!(
            "this brain has store format {version}, {why} than the formats this build opens ({known:?}); nothing was changed"
        ),
    ))
}

/// Reads `FORMAT`; `None` when the file does not exist.
pub fn read(dir: &Path) -> Result<Option<FormatRecord>> {
    read_in(dir, FORMAT_VERSIONS)
}

/// `read` for a build that opens only the formats in `known` (see `check_version_in`).
pub(crate) fn read_in(dir: &Path, known: &[u32]) -> Result<Option<FormatRecord>> {
    let path = dir.join(FORMAT_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(StoreError::new(STORE_IO, format!("reading FORMAT: {e}"))),
    };
    let value: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|e| StoreError::new(FORMAT_UNKNOWN, format!("FORMAT is not valid JSON: {e}")))?;
    // The version is judged before the rest of the record is parsed, so a future record with new
    // required fields still reads as "newer", not "malformed".
    let version = value
        .get("format_version")
        .and_then(|v| v.as_u64())
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| StoreError::new(FORMAT_UNKNOWN, "FORMAT has no format_version"))?;
    check_version_in(version, known)?;
    serde_json::from_value(value)
        .map(Some)
        .map_err(|e| StoreError::new(FORMAT_UNKNOWN, format!("FORMAT is malformed: {e}")))
}

/// Writes `FORMAT` by temporary file and atomic rename, so a reader sees the old or the new file.
pub fn write(dir: &Path, record: &FormatRecord) -> Result<()> {
    let io = |what: &str, e: std::io::Error| StoreError::new(STORE_IO, format!("{what}: {e}"));
    let temp = dir.join("FORMAT.tmp");
    let mut file = fs::File::create(&temp).map_err(|e| io("creating FORMAT.tmp", e))?;
    let mut body = serde_json::to_vec_pretty(record)?;
    body.push(b'\n');
    file.write_all(&body)
        .map_err(|e| io("writing FORMAT.tmp", e))?;
    file.sync_all().map_err(|e| io("syncing FORMAT.tmp", e))?;
    fs::rename(&temp, dir.join(FORMAT_FILE)).map_err(|e| io("renaming FORMAT", e))?;
    // Make the rename itself durable. A platform that cannot open a directory skips this.
    if let Ok(handle) = fs::File::open(dir) {
        let _ = handle.sync_all();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_that_lacks_format_21_refuses_it_as_newer_and_this_build_opens_it() {
        let older = &FORMAT_VERSIONS[..FORMAT_VERSIONS.len() - 1];
        let refused = check_version_in(21, older).unwrap_err();
        assert_eq!(refused.code, FORMAT_UNKNOWN);
        assert!(
            refused.message.contains("store format 21, newer than"),
            "{}",
            refused.message
        );
        assert!(check_version(21).is_ok());
        assert!(check_version(FORMAT_BEFORE_FOLLOW_INDEX).is_ok());
        assert!(
            check_version(8).is_err(),
            "formats 8 to 20 are not opened by this build"
        );
        assert!(
            check_version(20).is_err(),
            "format 20 is another branch's, and this build does not open it"
        );
    }
}
