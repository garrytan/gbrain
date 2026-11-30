//! Mention coverage keeps a page written between the count and the status write (red 34), Rust store.
//!
//! The same cases run on PGLite and Postgres (`test/mentions-coverage-count-gap.test.ts`,
//! `test/e2e/mentions-coverage-count-gap.test.ts`). A hand-set clock fixes every time, so no case
//! depends on how fast anything runs: the count is taken at `COUNT_AT`, a page is written inside the
//! gap, and the status is written `gap` later. Coverage is the saved count plus the due pages written
//! at or after the saved `counted_at`, exactly as the reader adds them.

mod common;

use common::TempDir;
use gbrain_store::Store;
use gbrain_store::cli_reads::entities::{
    MentionDueQuery, MentionDueSinceQuery, MentionIndexRecount, MentionIndexStatusQuery,
};
use gbrain_store::mention_state::MentionStatusPatch;
use gbrain_store::pages::{PageInput, PutPageOptions};
use serde_json::json;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

/// A clock the test sets by hand: every reading returns the time last set.
struct SetClock(AtomicI64, AtomicU64);

impl gbrain_store::env::Env for SetClock {
    fn now_micros(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
    fn new_uuid(&self) -> String {
        let n = self.1.fetch_add(1, Ordering::SeqCst);
        format!("00000000-0000-4000-8000-{n:012}")
    }
}

const T0: i64 = 1_800_000_000_000_000; // 2027-01-15T08:00:00Z
const COUNT_AT: i64 = T0 + 900;
const SECOND: i64 = 1_000_000;
/// A write transaction well inside the margin, and one beyond any margin the cases name.
const LONG_TX_WITHIN: i64 = 300 * SECOND;
const LONG_TX_BEYOND: i64 = 1_200 * SECOND;

struct Brain {
    _dir: TempDir,
    clock: Arc<SetClock>,
    store: Store,
}

fn brain(name: &str) -> Brain {
    let dir = TempDir::new(name);
    let clock = Arc::new(SetClock(AtomicI64::new(T0), AtomicU64::new(1)));
    let kv = gbrain_store::redb_kv::RedbKv::open_path(&dir.path().join("records.redb")).unwrap();
    let store = Store::open_kv(
        Arc::new(kv),
        clock.clone(),
        gbrain_store::OpenOptions::default(),
    )
    .unwrap();
    Brain {
        _dir: dir,
        clock,
        store,
    }
}

impl Brain {
    fn at(&self, micros: i64) {
        self.clock.0.store(micros, Ordering::SeqCst);
    }

    /// A note nothing has scanned, written at the clock's time.
    fn write_late_note(&self) {
        let input: PageInput = serde_json::from_value(json!({
            "type": "note", "title": "Late", "compiled_truth": "body", "frontmatter": {}
        }))
        .unwrap();
        let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": "default"})).unwrap();
        self.store.put_page("notes/late", &input, &opts).unwrap();
    }

    /// The pass's full count of due pages in the source.
    fn count_due(&self) -> i64 {
        self.store
            .count_pages_due_for_mentions(&MentionDueQuery {
                source_id: Some("default".into()),
                mention_version: 0,
                aliases: None,
                exclude_private: None,
            })
            .unwrap() as i64
    }

    fn write_status(&self, pending: i64) {
        let patch: MentionStatusPatch =
            serde_json::from_value(json!({"state": "pending", "pending": pending})).unwrap();
        self.store
            .write_mention_index_status("default", &patch)
            .unwrap();
    }

    /// The status row's `(pending, counted_at)`.
    fn status(&self) -> (i64, String) {
        let rows = self
            .store
            .read_mention_index_status(&MentionIndexStatusQuery {
                source_ids: vec!["default".into()],
            })
            .unwrap();
        (rows[0].pending, rows[0].counted_at.clone().unwrap())
    }

    /// What the coverage reader reports: the saved count plus the due pages written since `counted_at`.
    fn coverage_pending(&self) -> i64 {
        let (pending, counted_at) = self.status();
        let since = self
            .store
            .count_mention_due_since(&MentionDueSinceQuery {
                source_id: "default".into(),
                since: counted_at,
                mention_version: 0,
                exclude_private: None,
            })
            .unwrap() as i64;
        pending + since
    }
}

fn pass_gap(gap: i64) {
    {
        let b = brain("mention-gap-pass");
        b.at(COUNT_AT);
        let counted = b.count_due();
        b.at(COUNT_AT + gap / 2);
        b.write_late_note();
        b.at(COUNT_AT + gap);
        b.write_status(counted);
        assert_eq!(b.coverage_pending(), 1, "{gap} us gap: pending_pages");
    }
}

fn recount_gap(gap: i64) {
    {
        let b = brain("mention-gap-recount");
        // A row counted by another release: the reader recounts it and saves the recount.
        b.at(T0);
        let patch: MentionStatusPatch = serde_json::from_value(
            json!({"state": "complete", "pending": 0, "fingerprint": "hash;v0.0", "setFingerprint": true}),
        )
        .unwrap();
        b.store
            .write_mention_index_status("default", &patch)
            .unwrap();
        b.at(COUNT_AT);
        let counted = b.count_due();
        b.at(COUNT_AT + gap / 2);
        b.write_late_note();
        b.at(COUNT_AT + gap);
        b.store
            .recount_mention_index_status(&MentionIndexRecount {
                source_id: "default".into(),
                pending: counted,
                fingerprint: "hash;v1.1".into(),
                expected_fingerprint: Some("hash;v0.0".into()),
            })
            .unwrap();
        assert_eq!(b.coverage_pending(), 1, "{gap} us gap: pending_pages");
    }
}

/// One test per gap, so each reports its own result.
macro_rules! gap_tests {
    ($($name:ident: $gap:expr),*) => {$(
        #[test]
        fn $name() {
            pass_gap($gap);
        }
    )*};
}
macro_rules! recount_gap_tests {
    ($($name:ident: $gap:expr),*) => {$(
        #[test]
        fn $name() {
            recount_gap($gap);
        }
    )*};
}
gap_tests!(the_pass_counts_a_page_written_inside_a_0_9_ms_gap: 900, the_pass_counts_a_page_written_inside_a_1_5_ms_gap: 1_500, the_pass_counts_a_page_written_inside_a_20_ms_gap: 20_000);
recount_gap_tests!(the_recount_counts_a_page_written_inside_a_0_9_ms_gap: 900, the_recount_counts_a_page_written_inside_a_1_5_ms_gap: 1_500, the_recount_counts_a_page_written_inside_a_20_ms_gap: 20_000);

/// The page's write transaction began `began_before` before the count and committed after it, so its
/// `updated_at` is its start and the count never saw it.
fn long_write(b: &Brain, began_before: i64) {
    b.at(COUNT_AT);
    let counted = b.count_due();
    b.at(COUNT_AT - began_before);
    b.write_late_note();
    b.at(COUNT_AT + 900);
    b.write_status(counted);
}

#[test]
fn a_write_that_began_well_inside_the_margin_is_counted() {
    let b = brain("mention-gap-long-within");
    long_write(&b, LONG_TX_WITHIN);
    assert_eq!(b.coverage_pending(), 1, "pending_pages");
}

#[test]
fn a_write_that_began_beyond_the_margin_is_missed_until_a_later_count_finds_it() {
    let b = brain("mention-gap-long-beyond");
    long_write(&b, LONG_TX_BEYOND);
    assert_eq!(b.coverage_pending(), 0, "coverage misses it");
    // The next pass counts every due page, whatever its updated_at.
    b.at(COUNT_AT + 300 * SECOND);
    let counted = b.count_due();
    b.write_status(counted);
    assert_eq!(b.coverage_pending(), 1, "the later count finds it");
}
