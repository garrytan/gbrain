//! The segment storage of a page purge's delete (`deletePageWithSegments`, SQL in src/core/engine-sql/page-purge-sweep.ts):
//! the shas the page's manifest and stagings name, the manifest count, the delete of the page's stagings, the delete of the
//! texts they leave unreferenced, and the claim sweep over the source's other unreferenced texts.
//!
//! A text is needed while a manifest row of any page names it (the manifest's text foreign key) or a live staging recorded it
//! (`stagingNeedsTextSql`): a staging in a live state, or one an outstanding request names in `intent.body_ref.staging_id`
//! (`live_staging_ids`). A staging that no longer exists protects nothing. The claim sweep reads each text as the SQL does,
//! `lower(convert_from(body, 'UTF8'))` (a text that is not UTF-8 refuses), and tests it against the lowered claim forms.
//! Members: `listPageSegmentShas`, `countPageManifestRows`, `deletePageStagings`, `deletePageSegmentTexts`,
//! `sweepPageTextsForClaims`.

use super::{
    MANIFEST, ManifestRow, STAGING, StagingRecord, TEXT, TextRecord, collect, delete_staging,
    from_hex, kind_key, live_staging_ids, manifest_rows, staging_text_prefix, text_key, to_hex,
};
use crate::cli_reads::pg_text::pg_lower;
use crate::journal::request_held_staging_ids;
use crate::kv::{KvRead, prefix_end};
use crate::links::no_nul;
use crate::{Result, Store, StoreError};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashSet};

/// `ORDER BY t.sha256 LIMIT 4096` of one claim-sweep statement.
const CLAIM_SWEEP_ROWS: usize = 4096;

/// The page id of a SQL `integer` argument: a negative id names no page.
fn page_u64(page_id: i64) -> Option<u64> {
    u64::try_from(page_id).ok()
}

/// The stagings of the source filed under `slug` or `page_id`.
fn page_stagings(
    read: &dyn KvRead,
    source_id: &str,
    slug: &str,
    page_id: i64,
) -> Result<Vec<StagingRecord>> {
    let page = page_u64(page_id);
    Ok(collect::<StagingRecord>(read, &kind_key(STAGING))?
        .into_iter()
        .map(|(_, s)| s)
        .filter(|s| {
            s.source_id == source_id && (s.slug == slug || (page.is_some() && s.page_id == page))
        })
        .collect())
}

/// `(source_id, sha256 hex)` of every text a manifest row names, on any page.
pub(super) fn named_texts(read: &dyn KvRead) -> Result<HashSet<(String, String)>> {
    Ok(collect::<ManifestRow>(read, &kind_key(MANIFEST))?
        .into_iter()
        .map(|(_, row)| (row.source_id, row.sha256.to_lowercase()))
        .collect())
}

/// `(source_id, sha256 hex)` of every text a live staging recorded.
pub(super) fn recorded_by_live(read: &dyn KvRead) -> Result<HashSet<(String, String)>> {
    let live = live_staging_ids(read, &request_held_staging_ids(read)?)?;
    let mut out = HashSet::new();
    for (_, staging) in collect::<StagingRecord>(read, &kind_key(STAGING))? {
        if !live.contains(&staging.id) {
            continue;
        }
        let prefix = staging_text_prefix(&staging.id);
        for (key, text_source) in collect::<String>(read, &prefix)? {
            out.insert((text_source, to_hex(&key[prefix.len()..])));
        }
    }
    Ok(out)
}

/// One claim-sweep chunk: the source's texts that no manifest row names, after `after` in sha order, at most
/// `CLAIM_SWEEP_ROWS` of them, ending before the first text at or past `chunk_bytes` bytes of the texts before it. The scan
/// starts at the first key after the cursor and stops at the chunk's end, so it reads the chunk's rows and no record of the
/// rest of the source (`ORDER BY t.sha256 LIMIT 4096` over `sha256 > cursor`). A record is read when the scan reaches it.
fn claim_chunk(
    read: &dyn KvRead,
    source_id: &str,
    prefix: &[u8],
    after: &[u8],
    named: &HashSet<(String, String)>,
    chunk_bytes: i64,
) -> Result<Vec<(Vec<u8>, String, TextRecord)>> {
    // The smallest sha above the cursor is the cursor with a zero byte appended.
    let mut from = prefix.to_vec();
    from.extend_from_slice(after);
    from.push(0);
    let end = prefix_end(prefix).unwrap_or_else(|| vec![0xFF; 64]);
    let mut chunk = Vec::new();
    let mut running = 0i64;
    let mut failure = None;
    read.scan(&from, &end, false, &mut |key, value| {
        let sha = &key[prefix.len()..];
        let hex = to_hex(sha);
        if named.contains(&(source_id.to_string(), hex.clone())) {
            return true;
        }
        if chunk.len() == CLAIM_SWEEP_ROWS {
            return false;
        }
        #[cfg(test)]
        probe::note_text_read();
        let text = match serde_json::from_slice::<TextRecord>(value) {
            Ok(text) => text,
            Err(e) => {
                failure = Some(StoreError::from(e));
                return false;
            }
        };
        // `sum(byte_len) OVER (ORDER BY sha256) - byte_len`: the bytes before this text. The sum only grows, so the
        // first text at or past `chunk_bytes` ends the chunk.
        let before = running;
        running += text.byte_len;
        if before >= chunk_bytes {
            return false;
        }
        chunk.push((key.to_vec(), hex, text));
        true
    })?;
    failure.map_or(Ok(chunk), Err)
}

/// What the claim sweep read, for the test that bounds it.
#[cfg(test)]
mod probe {
    use std::cell::Cell;

    thread_local! {
        /// The text records the claim sweep deserialized on this thread.
        pub(super) static TEXTS_READ: Cell<usize> = const { Cell::new(0) };
    }

    pub(super) fn note_text_read() {
        TEXTS_READ.with(|n| n.set(n.get() + 1));
    }
}

impl Store {
    /// `listPageSegmentShas`: the sha256 (hex) of every text a manifest row of the page names or a staging of the source under the
    /// slug or the page recorded for the source, once each, in byte order.
    pub fn list_page_segment_shas(
        &self,
        source_id: &str,
        slug: &str,
        page_id: i64,
    ) -> Result<Vec<String>> {
        no_nul(
            "listPageSegmentShas",
            &[("sourceId", source_id), ("slug", slug)],
        )?;
        let read = self.read()?;
        let mut shas = BTreeSet::new();
        if let Some(page) = page_u64(page_id) {
            for (_, row) in manifest_rows(&*read, page)? {
                shas.insert(row.sha256.to_lowercase());
            }
        }
        for staging in page_stagings(&*read, source_id, slug, page_id)? {
            let prefix = staging_text_prefix(&staging.id);
            for (key, text_source) in collect::<String>(&*read, &prefix)? {
                if text_source == source_id {
                    shas.insert(to_hex(&key[prefix.len()..]));
                }
            }
        }
        Ok(shas.into_iter().collect())
    }

    /// `countPageManifestRows`: how many manifest rows the page has, staged rows included.
    pub fn count_page_manifest_rows(&self, page_id: i64) -> Result<u64> {
        let read = self.read()?;
        Ok(match page_u64(page_id) {
            Some(page) => manifest_rows(&*read, page)?.len() as u64,
            None => 0,
        })
    }

    /// `deletePageStagings`: deletes the source's stagings under the slug or the page with their client keys, recorded texts and
    /// page index entries; how many.
    pub fn delete_page_stagings(&self, source_id: &str, slug: &str, page_id: i64) -> Result<u64> {
        no_nul(
            "deletePageStagings",
            &[("sourceId", source_id), ("slug", slug)],
        )?;
        self.write(|tx| {
            let doomed = page_stagings(&*tx, source_id, slug, page_id)?;
            for staging in &doomed {
                delete_staging(tx, staging)?;
            }
            Ok(doomed.len() as u64)
        })
    }

    /// `deletePageSegmentTexts`: deletes the source's texts among `shas` (hex) that no manifest row names and no live staging
    /// recorded; how many.
    pub fn delete_page_segment_texts(&self, source_id: &str, shas: &[String]) -> Result<u64> {
        no_nul("deletePageSegmentTexts", &[("sourceId", source_id)])?;
        let mut wanted = BTreeSet::new();
        for sha in shas {
            wanted.insert(from_hex(sha, "deletePageSegmentTexts sha256")?);
        }
        self.write(|tx| {
            let named = named_texts(&*tx)?;
            let recorded = recorded_by_live(&*tx)?;
            let mut deleted = 0;
            for sha in &wanted {
                let id = (source_id.to_string(), to_hex(sha));
                if named.contains(&id) || recorded.contains(&id) {
                    continue;
                }
                let key = text_key(source_id, sha);
                if tx.get(&key)?.is_some() {
                    tx.delete(&key)?;
                    deleted += 1;
                }
            }
            Ok(deleted)
        })
    }

    /// `sweepPageTextsForClaims`: one statement of the claim sweep. Reads the source's texts no manifest row names, after
    /// `cursor` (a sha256 as hex, empty for the start) in sha order, 4096 at most, keeps those whose preceding bytes are under
    /// `chunk_bytes`, and deletes the ones holding one of `forms` that no live staging recorded. `{ last, deleted }`: the
    /// greatest sha (hex) of the chunk, null for an empty one, and the deleted shas in byte order.
    pub fn sweep_page_texts_for_claims(
        &self,
        source_id: &str,
        cursor: &str,
        forms: &[String],
        chunk_bytes: i64,
    ) -> Result<Value> {
        let op = "sweepPageTextsForClaims";
        no_nul(op, &[("sourceId", source_id)])?;
        for form in forms {
            no_nul(op, &[("forms", form)])?;
        }
        let after = from_hex(cursor, "sweepPageTextsForClaims cursor")?;
        self.write(|tx| {
            let named = named_texts(&*tx)?;
            let mut prefix = kind_key(TEXT);
            prefix.extend_from_slice(source_id.as_bytes());
            prefix.push(0);
            let chunk = claim_chunk(&*tx, source_id, &prefix, &after, &named, chunk_bytes)?;
            let last = chunk.last().map(|(_, hex, _)| hex.clone());
            let recorded = recorded_by_live(&*tx)?;
            let mut deleted = Vec::new();
            for (key, hex, text) in &chunk {
                let bytes = from_hex(&text.body, "segment body")?;
                let decoded = String::from_utf8(bytes).map_err(|_| {
                    StoreError::invalid("invalid byte sequence for encoding \"UTF8\"".to_string())
                })?;
                let lowered = pg_lower(&decoded);
                if forms.iter().any(|form| lowered.contains(form.as_str()))
                    && !recorded.contains(&(source_id.to_string(), hex.clone()))
                {
                    deleted.push((key.clone(), hex.clone()));
                }
            }
            for (key, _) in &deleted {
                tx.delete(key)?;
            }
            let mut shas: Vec<String> = deleted.into_iter().map(|(_, hex)| hex).collect();
            shas.sort();
            Ok(json!({ "last": last, "deleted": shas }))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    /// The texts `claim 00000 even` ... of varying lengths, staged in the default source; `(sha bytes, body)` in sha order.
    fn staged(store: &Store, count: usize) -> Vec<(Vec<u8>, String)> {
        let mut bodies = Vec::new();
        let mut inputs = Vec::new();
        for i in 0..count {
            let kind = if i % 2 == 0 { "even" } else { "odd" };
            let body = format!("claim {i:05} {kind}{}\n", "x".repeat(i % 7));
            inputs.push(crate::page_body::SegmentTextInput {
                sha256: to_hex(&Sha256::digest(body.as_bytes())),
                body: to_hex(body.as_bytes()),
                line_count: 1,
            });
            bodies.push((Sha256::digest(body.as_bytes()).to_vec(), body));
        }
        store
            .stage_segment_texts("default", &inputs, &Default::default())
            .unwrap();
        bodies.sort();
        bodies
    }

    /// The statement as the SQL reads it, over every text in sha order: `sha256 > cursor`, `LIMIT 4096`, the bytes before a
    /// text under `chunk_bytes`. `(last sha hex, the chunk's bodies)`.
    fn expected(
        texts: &[(Vec<u8>, String)],
        after: &[u8],
        chunk_bytes: i64,
    ) -> (Option<String>, Vec<String>) {
        let mut chunk: Vec<&(Vec<u8>, String)> = Vec::new();
        let mut running = 0i64;
        for text in texts.iter().filter(|(sha, _)| sha.as_slice() > after) {
            if chunk.len() == CLAIM_SWEEP_ROWS {
                break;
            }
            let before = running;
            running += text.1.len() as i64;
            if before >= chunk_bytes {
                break;
            }
            chunk.push(text);
        }
        (
            chunk.last().map(|(sha, _)| to_hex(sha)),
            chunk.iter().map(|(_, body)| body.clone()).collect(),
        )
    }

    fn read_count() -> usize {
        probe::TEXTS_READ.with(|n| n.get())
    }

    fn sweep(store: &Store, cursor: &str, forms: &[&str], chunk_bytes: i64) -> (Value, usize) {
        probe::TEXTS_READ.with(|n| n.set(0));
        let forms: Vec<String> = forms.iter().map(|f| f.to_string()).collect();
        let out = store
            .sweep_page_texts_for_claims("default", cursor, &forms, chunk_bytes)
            .unwrap();
        (out, read_count())
    }

    #[test]
    fn a_claim_sweep_chunk_reads_its_rows_not_the_whole_source() {
        let store = crate::test_support::store();
        let texts = staged(&store, 600);
        // A 100-byte budget takes a handful of texts (20 to 26 bytes each) and stops at the first one at or past it.
        let (first, read) = sweep(&store, "", &["no such claim"], 100);
        let (last, bodies) = expected(&texts, &[], 100);
        assert_eq!(first, json!({ "last": last, "deleted": [] }));
        assert!((4..=6).contains(&bodies.len()), "{} rows", bodies.len());
        assert!(
            read <= bodies.len() + 1,
            "a chunk of {} rows read {read} of 600 texts",
            bodies.len()
        );
        // From a cursor deep in the source it reads from there: the texts before the cursor are not read.
        let cursor = to_hex(&texts[500].0);
        let (next, read) = sweep(&store, &cursor, &["no such claim"], 100);
        let (last, bodies) = expected(&texts, &texts[500].0, 100);
        assert_eq!(next, json!({ "last": last, "deleted": [] }));
        assert!(
            read <= bodies.len() + 1,
            "a chunk of {} rows after the cursor read {read} of 600 texts",
            bodies.len()
        );
        // A chunk at the row limit reads one text more than the limit and no further.
        let (_, read) = sweep(&store, "", &["no such claim"], i64::MAX);
        assert_eq!(read, 600, "a budget that fits the source reads all of it");
    }

    #[test]
    fn a_claim_sweep_chunk_has_the_rows_order_and_cursor_of_the_whole_source_read() {
        let store = crate::test_support::store();
        let count = CLAIM_SWEEP_ROWS + 120;
        let texts = staged(&store, count);
        let forms = ["no such claim"];
        let cursors: Vec<Vec<u8>> = vec![
            vec![],
            vec![0x80],
            vec![0x80, 0x01],
            texts[0].0.clone(),
            texts[1000].0.clone(),
            // A cursor that is no sha: the first key after it, not the one at it.
            {
                let mut c = texts[2000].0.clone();
                c[31] = c[31].wrapping_sub(1);
                if c.as_slice() > texts[2000].0.as_slice() {
                    texts[1999].0.clone()
                } else {
                    c
                }
            },
            texts[count - 1].0.clone(),
            vec![0xff; 32],
        ];
        for after in &cursors {
            for chunk_bytes in [0, 1, 25, 100, 5_000, 40_000, i64::MAX] {
                let (got, read) = sweep(&store, &to_hex(after), &forms, chunk_bytes);
                let (last, bodies) = expected(&texts, after, chunk_bytes);
                assert_eq!(
                    got,
                    json!({ "last": last, "deleted": [] }),
                    "after {} for {chunk_bytes} bytes",
                    to_hex(after)
                );
                assert!(
                    read <= bodies.len() + 1,
                    "{read} read for {} rows",
                    bodies.len()
                );
            }
        }
        // The full chunk is the 4096 limit, with the 4097th text left for the next statement.
        let (full, _) = sweep(&store, "", &forms, i64::MAX);
        assert_eq!(full["last"], json!(to_hex(&texts[CLAIM_SWEEP_ROWS - 1].0)));
        // What it deletes: the texts of the chunk holding a form, in sha order, and no others.
        let cursor = to_hex(&texts[3990].0);
        let (swept, _) = sweep(&store, &cursor, &["even"], i64::MAX);
        let (last, bodies) = expected(&texts, &texts[3990].0, i64::MAX);
        let want: Vec<String> = texts
            .iter()
            .filter(|(_, body)| bodies.contains(body) && body.contains("even"))
            .map(|(sha, _)| to_hex(sha))
            .collect();
        assert_eq!(swept, json!({ "last": last, "deleted": want }));
        let left = store
            .read_segment_texts(
                "default",
                &texts.iter().map(|(s, _)| to_hex(s)).collect::<Vec<_>>(),
            )
            .unwrap();
        assert_eq!(left.len(), count - want.len());
    }
}
