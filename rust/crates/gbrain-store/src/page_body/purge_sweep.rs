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
    LIVE_STAGING_STATES, STAGING, StagingRecord, TEXT, TextRecord, collect, delete_staging,
    from_hex, kind_key, manifest_rows, staging_key, staging_text_prefix, text_key, to_hex,
};
use crate::cli_reads::pg_text::pg_lower;
use crate::journal::request_held_staging_ids;
use crate::kv::{KvRead, prefix_end};
use crate::links::no_nul;
use crate::{Result, Store, StoreError, get_json};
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

/// The two reference checks of a segment text the purge's deletes and probes make, one text at a time through the keyed
/// lookups (`keyed_index::segment_text_named`, `keyed_index::segment_text_stagings`): whether a manifest row of any page
/// names it, and whether a live staging recorded it (`stagingNeedsTextSql`: a staging in a live state, or one an
/// unfinished request names in `intent.body_ref.staging_id`). Each check reads the records of that text only, never
/// every manifest row or staging of the store. The request journal is read once, and only when a text was recorded by
/// a staging that is not in a live state.
pub(super) struct TextRefs {
    /// The staging ids an unfinished request holds, read on the first staging that is not live by state.
    held: Option<HashSet<String>>,
}

impl TextRefs {
    pub(super) fn new() -> Self {
        TextRefs { held: None }
    }

    /// Whether a manifest row of any page names text `sha` of `source_id`.
    pub(super) fn named(&self, read: &dyn KvRead, source_id: &str, sha: &[u8]) -> Result<bool> {
        crate::keyed_index::segment_text_named(read, source_id, sha)
    }

    /// Whether a live staging recorded text `sha` of `source_id`. The stagings are walked a page at a time and the walk
    /// ends at the first live one.
    pub(super) fn recorded_by_live(
        &mut self,
        read: &dyn KvRead,
        source_id: &str,
        sha: &[u8],
    ) -> Result<bool> {
        let mut live = false;
        crate::keyed_index::for_each_segment_text_staging(read, source_id, sha, &mut |id| {
            let Some(staging) = get_json::<StagingRecord>(read, &staging_key(&id))? else {
                return Ok(true);
            };
            if LIVE_STAGING_STATES.contains(&staging.state.as_str()) {
                live = true;
                return Ok(false);
            }
            if self.held.is_none() {
                self.held = Some(request_held_staging_ids(read)?);
            }
            live = self
                .held
                .as_ref()
                .is_some_and(|held| held.contains(&staging.id));
            Ok(!live)
        })?;
        Ok(live)
    }

    /// Either check: a manifest row names the text or a live staging needs it.
    pub(super) fn needed(
        &mut self,
        read: &dyn KvRead,
        source_id: &str,
        sha: &[u8],
    ) -> Result<bool> {
        Ok(self.named(read, source_id, sha)? || self.recorded_by_live(read, source_id, sha)?)
    }
}

/// How many keys one scan of [`for_each_key_paged`] hands out before the walk leaves the scan.
const KEY_PAGE: usize = 256;

/// Calls `f` with each key in `[from, end)` in key order, until it returns false or fails. Keys only: the walk reads the
/// keys `KEY_PAGE` at a time, each page by its own scan, so `f` runs between scans and may read the store (a write
/// transaction holds one open table at a time), and no value is held.
pub(super) fn for_each_key_paged(
    read: &dyn KvRead,
    from: &[u8],
    end: &[u8],
    f: &mut dyn FnMut(&[u8]) -> Result<bool>,
) -> Result<()> {
    let mut start = from.to_vec();
    loop {
        let mut keys: Vec<Vec<u8>> = Vec::with_capacity(KEY_PAGE);
        read.scan_keys(&start, end, false, &mut |k| {
            keys.push(k.to_vec());
            keys.len() < KEY_PAGE
        })?;
        let full = keys.len() == KEY_PAGE;
        for key in &keys {
            if !f(key)? {
                return Ok(());
            }
        }
        match keys.pop() {
            Some(mut last) if full => {
                // The smallest key after the last one read.
                last.push(0);
                start = last;
            }
            _ => return Ok(()),
        }
    }
}

/// One claim-sweep chunk: the source's texts that no manifest row names, after `after` in sha order, at most
/// `CLAIM_SWEEP_ROWS` of them, ending before the first text at or past `chunk_bytes` bytes of the texts before it. The walk
/// starts at the first key after the cursor and stops at the chunk's end, so it reads the chunk's rows and no record of the
/// rest of the source (`ORDER BY t.sha256 LIMIT 4096` over `sha256 > cursor`). Whether a manifest row names a text is
/// looked up for that text alone (`TextRefs::named`), and a text's record is read only once that lookup says no.
fn claim_chunk(
    read: &dyn KvRead,
    source_id: &str,
    prefix: &[u8],
    after: &[u8],
    refs: &TextRefs,
    chunk_bytes: i64,
) -> Result<Vec<(Vec<u8>, String, TextRecord)>> {
    // The smallest sha above the cursor is the cursor with a zero byte appended.
    let mut from = prefix.to_vec();
    from.extend_from_slice(after);
    from.push(0);
    let end = prefix_end(prefix).unwrap_or_else(|| vec![0xFF; 64]);
    let mut chunk = Vec::new();
    let mut running = 0i64;
    for_each_key_paged(read, &from, &end, &mut |key| {
        let sha = &key[prefix.len()..];
        if refs.named(read, source_id, sha)? {
            return Ok(true);
        }
        if chunk.len() == CLAIM_SWEEP_ROWS {
            return Ok(false);
        }
        let Some(value) = read.get(key)? else {
            return Ok(true);
        };
        #[cfg(test)]
        probe::note_text_read();
        let text = serde_json::from_slice::<TextRecord>(&value).map_err(StoreError::from)?;
        // `sum(byte_len) OVER (ORDER BY sha256) - byte_len`: the bytes before this text. The sum only grows, so the
        // first text at or past `chunk_bytes` ends the chunk.
        let before = running;
        running += text.byte_len;
        if before >= chunk_bytes {
            return Ok(false);
        }
        chunk.push((key.to_vec(), to_hex(sha), text));
        Ok(true)
    })?;
    Ok(chunk)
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
            let mut refs = TextRefs::new();
            let mut deleted = 0;
            for sha in &wanted {
                if refs.needed(&*tx, source_id, sha)? {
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
            let mut refs = TextRefs::new();
            let mut prefix = kind_key(TEXT);
            prefix.extend_from_slice(source_id.as_bytes());
            prefix.push(0);
            let chunk = claim_chunk(&*tx, source_id, &prefix, &after, &refs, chunk_bytes)?;
            let last = chunk.last().map(|(_, hex, _)| hex.clone());
            let mut deleted = Vec::new();
            for (key, hex, text) in &chunk {
                let bytes = from_hex(&text.body, "segment body")?;
                let decoded = String::from_utf8(bytes).map_err(|_| {
                    StoreError::invalid("invalid byte sequence for encoding \"UTF8\"".to_string())
                })?;
                let lowered = pg_lower(&decoded);
                if forms.iter().any(|form| lowered.contains(form.as_str()))
                    && !refs.recorded_by_live(&*tx, source_id, &key[prefix.len()..])?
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

    mod upgrade;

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

    /// Issue 11110 item 3: inside an explicit transaction, the claim sweep's walk over the text keys copies keys, not the
    /// text values it walks past. Each text the sweep keeps is read once, by its own lookup.
    #[test]
    fn a_claim_sweep_in_a_transaction_walks_the_keys_without_copying_text_values() {
        const TEXTS: usize = 64;
        let store = crate::test_support::store();
        let inputs: Vec<crate::page_body::SegmentTextInput> = (0..TEXTS)
            .map(|i| {
                let body = format!("text {i:03} {}\n", "x".repeat(32 * 1024));
                crate::page_body::SegmentTextInput {
                    sha256: to_hex(&Sha256::digest(body.as_bytes())),
                    body: to_hex(body.as_bytes()),
                    line_count: 1,
                }
            })
            .collect();
        let stored_bytes: usize = inputs.iter().map(|t| t.body.len()).sum();
        store
            .stage_segment_texts("default", &inputs, &Default::default())
            .unwrap();
        let tx = store.begin_transaction(false).unwrap();
        crate::transactions::SCAN_VALUE_BYTES.with(|n| n.set(0));
        probe::TEXTS_READ.with(|n| n.set(0));
        let out = tx
            .sweep_page_texts_for_claims("default", "", &["no such claim".to_string()], i64::MAX)
            .unwrap();
        let copied = crate::transactions::SCAN_VALUE_BYTES.with(|n| n.get());
        tx.rollback_transaction().unwrap();
        assert_eq!(out["deleted"], json!([]));
        assert_eq!(
            read_count(),
            TEXTS,
            "the sweep reads each of the {TEXTS} texts once"
        );
        assert!(
            copied < 32 * 1024,
            "the key walk copied {copied} value bytes; the {TEXTS} texts hold {stored_bytes}"
        );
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

    /// A source with many manifest rows: `PAGES` segmented pages, each with a live staging that recorded its
    /// `TEXTS_PER_PAGE` texts and `ROWS_PER_PAGE` staged manifest rows naming them (each text several times), plus
    /// `LOOSE` texts no row names. Returns the store, the counter of reads under `prefix`, the loose texts' shas and
    /// every text's sha (hex).
    const PAGES: usize = 30;
    const TEXTS_PER_PAGE: usize = 4;
    const ROWS_PER_PAGE: usize = 40;
    const LOOSE: usize = 60;

    fn text_input(body: &str) -> crate::page_body::SegmentTextInput {
        crate::page_body::SegmentTextInput {
            sha256: to_hex(&Sha256::digest(body.as_bytes())),
            body: to_hex(body.as_bytes()),
            line_count: 1,
        }
    }

    /// Segmented page `notes/p{p}` in the default source, with a live staging that recorded `bodies` and
    /// `ROWS_PER_PAGE` staged manifest rows naming them in turn.
    pub(super) fn add_page(store: &Store, p: usize, bodies: &[String]) {
        let slug = format!("notes/p{p}");
        let id = store
            .create_segmented_page_shell(
                &slug,
                &serde_json::from_value(json!({"type": "note", "title": slug})).unwrap(),
                &crate::page_body::ShellOptions {
                    source_id: Some("default".into()),
                },
            )
            .unwrap()["id"]
            .as_i64()
            .unwrap();
        let staging = format!("{p:08x}-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        store
            .open_body_staging(
                &serde_json::from_value(json!({
                    "id": staging, "kind": "put", "principalKind": "local", "principalId": "cli",
                    "clientRequestId": format!("{p:08x}-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), "sourceId": "default",
                    "sourceIncarnation": "33333333-3333-4333-8333-333333333333", "slug": slug,
                    "pageId": id, "mode": "replace", "declaredBytes": 1, "reservedBytes": 1,
                    "idleExpiresAt": "2099-01-01T00:00:00Z", "hardExpiresAt": "2099-01-02T00:00:00Z",
                }))
                .unwrap(),
            )
            .unwrap();
        store
            .stage_segment_texts(
                "default",
                &bodies.iter().map(|b| text_input(b)).collect::<Vec<_>>(),
                &crate::page_body::StageTextsOptions {
                    staging_id: Some(staging.clone()),
                },
            )
            .unwrap();
        let rows: Vec<crate::page_body::ManifestRow> = (0..ROWS_PER_PAGE)
            .map(|r| {
                let body = &bodies[r % bodies.len()];
                serde_json::from_value(json!({
                    "pageId": id, "occurrenceId": r + 1, "genFrom": 1, "seq": r, "region": "truth",
                    "sourceId": "default", "sha256": to_hex(&Sha256::digest(body.as_bytes())),
                    "byteStart": 0, "byteLen": body.len(), "lineStart": 0, "lineCount": 1, "cutKind": "heading",
                    "entryState": {"depth": 0}, "protectedRegions": [], "factsSlots": [], "outline": [],
                    "staticProjBytes": body.len(), "staticProjLines": 1,
                    "hashState": to_hex(&Sha256::digest(b"state")), "stagingId": staging,
                }))
                .unwrap()
            })
            .collect();
        store.stage_manifest_rows(&rows).unwrap();
    }

    pub(super) fn many_rows(
        prefix: &[u8],
    ) -> (
        Store,
        std::sync::Arc<crate::test_support::CountingKv>,
        Vec<String>,
        Vec<String>,
    ) {
        let mut all = Vec::new();
        let (store, kv) = crate::test_support::counting_store(prefix);
        for p in 0..PAGES {
            let bodies: Vec<String> = (0..TEXTS_PER_PAGE)
                .map(|t| format!("page {p} text {t}\n"))
                .collect();
            all.extend(bodies.iter().map(|b| to_hex(&Sha256::digest(b.as_bytes()))));
            add_page(&store, p, &bodies);
        }
        let loose: Vec<String> = (0..LOOSE)
            .map(|i| format!("loose {i:03} claim\n"))
            .collect();
        store
            .stage_segment_texts(
                "default",
                &loose.iter().map(|b| text_input(b)).collect::<Vec<_>>(),
                &Default::default(),
            )
            .unwrap();
        kv.take();
        let shas: Vec<String> = loose
            .iter()
            .map(|b| to_hex(&Sha256::digest(b.as_bytes())))
            .collect();
        all.extend(shas.iter().cloned());
        (store, kv, shas, all)
    }

    /// MF-2: a claim-sweep statement, a segment-text delete and the receipt's text probes look up only the texts they
    /// test. They read no manifest row and no staging's recorded texts beyond those texts' own, however many rows the
    /// source holds; a purge on a large source used to read and hold every manifest row of every page (and every live
    /// staging's recorded texts) once per 4096-row chunk.
    #[test]
    fn a_sweep_chunk_reads_manifest_and_staging_records_only_for_its_own_texts() {
        let rows = PAGES * ROWS_PER_PAGE;
        let recorded = PAGES * TEXTS_PER_PAGE;
        for (family, prefix, total) in [
            (
                "manifest rows",
                crate::page_body::kind_key(crate::page_body::MANIFEST),
                rows,
            ),
            (
                "staging text records",
                crate::page_body::kind_key(crate::page_body::STAGING_TEXT),
                recorded,
            ),
        ] {
            let (store, kv, loose, all) = many_rows(&prefix);
            // A budget that takes a handful of the 60 loose texts.
            let out = store
                .sweep_page_texts_for_claims("default", "", &["no such claim".to_string()], 100)
                .unwrap();
            let chunk = out["last"]
                .as_str()
                .map(|last| loose.iter().filter(|s| s.as_str() <= last).count())
                .unwrap();
            assert!((1..LOOSE).contains(&chunk), "{chunk} texts in the chunk");
            // The walk reaches the texts up to the chunk's last (named ones included) and the one after it: at most one
            // record of `family` per text it reaches.
            let last = out["last"].as_str().unwrap();
            let walked = all.iter().filter(|s| s.as_str() <= last).count() + 1;
            assert!(walked < all.len() / 4, "{walked} texts walked");
            let read = kv.take();
            assert!(
                read <= walked,
                "a sweep chunk of {chunk} texts ({walked} walked) read {read} of {total} {family}"
            );
            // Deleting one text looks up that text only.
            assert_eq!(
                store
                    .delete_page_segment_texts("default", &loose[..1])
                    .unwrap(),
                1
            );
            let read = kv.take();
            assert!(
                read <= 1,
                "a delete of one text read {read} of {total} {family}"
            );
            // The receipt's probes walk every text of the source (named ones included): at most one record of `family`
            // per text, not every row once per call.
            let texts = recorded + LOOSE - 1;
            let snapshot = store.read().unwrap();
            super::super::purge_probe::count_page_texts(
                &*snapshot,
                "default",
                &[],
                &["no such claim".to_string()],
                10_000,
            )
            .unwrap();
            let read = kv.take();
            assert!(
                read <= texts.min(total),
                "the page text probe read {read} of {total} {family}"
            );
            super::super::purge_probe::count_texts_holding(
                &*snapshot,
                "default",
                &["claim".to_string()],
                false,
                10_000,
            )
            .unwrap();
            let read = kv.take();
            assert!(
                read <= texts.min(total),
                "the text probe read {read} of {total} {family}"
            );
        }
    }

    /// MF-2 (the retention purge, `delete_purged_texts`): purging one soft-deleted segmented page reads that page's
    /// manifest rows and the records of its own texts, not every manifest row and recorded text of the store.
    #[test]
    fn a_retention_purge_reads_only_the_purged_pages_text_records() {
        let rows = PAGES * ROWS_PER_PAGE;
        let recorded = PAGES * TEXTS_PER_PAGE;
        for (family, prefix, total, bound) in [
            (
                "manifest rows",
                crate::page_body::kind_key(crate::page_body::MANIFEST),
                rows,
                // The removal reads the page's own rows a few times (its texts, its body columns, the delete), plus
                // one lookup per text: a bound by the page, far under the store's rows.
                8 * ROWS_PER_PAGE + TEXTS_PER_PAGE,
            ),
            (
                "staging text records",
                crate::page_body::kind_key(crate::page_body::STAGING_TEXT),
                recorded,
                // The page's staging's own texts: listed by its delete and looked up once per text.
                4 * TEXTS_PER_PAGE,
            ),
        ] {
            let (store, kv, _, _) = many_rows(&prefix);
            store.soft_delete_page("notes/p0", Some("default")).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(2));
            kv.take();
            let out = store
                .purge_deleted_pages(0.0, &crate::page_ops::PurgeOptions::default())
                .unwrap();
            assert_eq!(out["count"], json!(1), "{out}");
            let read = kv.take();
            assert!(
                read <= bound,
                "a retention purge of one page read {read} of {total} {family}"
            );
        }
    }

    /// A staging that recorded `body`, is closed (aborted: not live by its state), and, when `held`, is named by a write
    /// request that has not finished (`intent.body_ref.staging_id`): `stagingNeedsTextSql` keeps its texts. Returns the
    /// text's sha256 (hex).
    fn closed_staging(store: &Store, slug: &str, body: &str, held: bool) -> String {
        let staging = "99999999-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        store
            .open_body_staging(
                &serde_json::from_value(json!({
                    "id": staging, "kind": "put", "principalKind": "local", "principalId": "cli",
                    "clientRequestId": "99999999-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "sourceId": "default",
                    "sourceIncarnation": "33333333-3333-4333-8333-333333333333", "slug": slug,
                    "mode": "replace", "declaredBytes": 1, "reservedBytes": 1,
                    "idleExpiresAt": "2099-01-01T00:00:00Z", "hardExpiresAt": "2099-01-02T00:00:00Z",
                }))
                .unwrap(),
            )
            .unwrap();
        store
            .stage_segment_texts(
                "default",
                &[text_input(body)],
                &crate::page_body::StageTextsOptions {
                    staging_id: Some(staging.to_string()),
                },
            )
            .unwrap();
        store
            .set_body_staging_state(
                staging,
                "aborted",
                &crate::page_body::StagingStateOptions::default(),
            )
            .unwrap();
        if held {
            let admission: crate::journal::WriteAdmission = serde_json::from_value(json!({
                "principal": {"kind": "local_cli", "id": "cli"}, "operation": "put_page",
                "sourceId": "default", "slug": slug,
                "requestId": "66666666-6666-4666-8666-666666666666",
                "callerIntent": {"slug": slug},
                "intent": {"body_ref": {"staging_id": staging}},
            }))
            .unwrap();
            store.admit_write(&admission, None).unwrap();
        }
        to_hex(&Sha256::digest(body.as_bytes()))
    }

    /// MF-2: the request journal is read only for a text a closed staging recorded. A text such a staging recorded and a
    /// request that has not finished names is kept by the claim sweep and the segment-text delete, and goes when no
    /// request names the staging (the control).
    #[test]
    fn a_closed_staging_a_queued_request_holds_keeps_its_text_from_the_sweep_and_the_delete() {
        let body = "held claim text\n";
        for held in [true, false] {
            let store = crate::test_support::store();
            let sha = closed_staging(&store, "notes/held", body, held);
            let swept = store
                .sweep_page_texts_for_claims("default", "", &["held claim".to_string()], i64::MAX)
                .unwrap();
            let want: Vec<String> = if held { vec![] } else { vec![sha.clone()] };
            assert_eq!(swept["deleted"], json!(want), "sweep, held={held}");
            let left = store
                .read_segment_texts("default", std::slice::from_ref(&sha))
                .unwrap();
            assert_eq!(left.len(), usize::from(held), "sweep, held={held}");

            let store = crate::test_support::store();
            let sha = closed_staging(&store, "notes/held", body, held);
            let deleted = store
                .delete_page_segment_texts("default", std::slice::from_ref(&sha))
                .unwrap();
            assert_eq!(deleted, u64::from(!held), "delete, held={held}");
            let left = store.read_segment_texts("default", &[sha]).unwrap();
            assert_eq!(left.len(), usize::from(held), "delete, held={held}");
        }
    }

    /// MF-2: the retention purge keeps a text a closed staging of another page recorded while a request that has not
    /// finished names that staging (as `purgeDeletedPages`' `NOT stagingNeedsTextSql` does), and deletes it otherwise.
    #[test]
    fn a_retention_purge_keeps_a_text_a_queued_request_still_holds() {
        let body = "held claim text\n";
        for held in [true, false] {
            let store = crate::test_support::store();
            add_page(&store, 0, &[body.to_string()]);
            let sha = closed_staging(&store, "notes/other", body, held);
            store.soft_delete_page("notes/p0", Some("default")).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(2));
            let out = store
                .purge_deleted_pages(0.0, &crate::page_ops::PurgeOptions::default())
                .unwrap();
            assert_eq!(out["count"], json!(1), "{out}");
            let left = store.read_segment_texts("default", &[sha]).unwrap();
            assert_eq!(left.len(), usize::from(held), "held={held}");
        }
    }
}
