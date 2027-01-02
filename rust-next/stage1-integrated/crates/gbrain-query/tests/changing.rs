//! Hidden pages are saved, edited and purged while a caller asks. A test that changes them only between two questions misses what a search
//! picks up halfway.

use common::*;
use gbrain_query::Mode;
use gbrain_records::rows::Change;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

mod common;

const MODES: [Mode; 3] = [Mode::Vector, Mode::Keyword, Mode::Hybrid];
/// More passages than one search of the indexes returns.
const OWN: usize = 400;

/// The caller's pages: `notes/best` beats every other one by far, by its words and by its embedding.
fn own(b: &Brain) {
    for i in 0..OWN {
        let share = 0.3 + i as f32 / 4000.0;
        b.put(
            New::page(
                &format!("notes/{i}"),
                "Note",
                &[&format!("A robot, seen {}.", "again ".repeat(i % 40))],
            )
            .near(&[toward(share, 1 + i % 4)]),
        );
    }
    edit_best(b, 0);
}

fn edit_best(b: &Brain, round: usize) {
    let text = format!("Robot arm robot arm, round {round}.");
    b.put(New::page("notes/best", "Robot arm", &[&text]).near(&[toward(0.95, 5 + round % 2)]));
}

/// Hidden pages come and go: better than anything of the caller's, or worse, in words and in embeddings. No text comes twice: a purged one is refused.
fn hidden(b: &Brain, round: usize) {
    for share in [1.0, -1.0] {
        let slug = format!("round/{round}{share}");
        let new = |text: String| {
            b.put(New::page(&slug, "Robot arm", &[&text]).near(&[toward(share, 1)]))
        };
        new(format!("Robot {slug}"));
        let page = new(format!("{slug} {}", "robot arm ".repeat(1 + round % 30)));
        if !round.is_multiple_of(20) {
            b.commit(Change::PurgePage { page: page.into() });
            b.indexes.purge(&[page]).unwrap();
        }
    }
    b.indexes.flush().unwrap();
}

/// Runs `write` again and again while bob asks in every mode, until each reader has asked often enough and enough was written. Alice may read the hidden
/// pages.
fn while_asking(
    b: &Brain,
    write: impl Fn(usize),
    check: impl Fn(Mode, &gbrain_query::Answer) + Sync,
) {
    const ASKED: usize = 150;
    const ROUNDS: usize = 20;
    let (left, failed) = (AtomicUsize::new(MODES.len()), AtomicBool::new(false));
    let round = AtomicUsize::new(1);
    std::thread::scope(|s| {
        for mode in MODES {
            let (left, failed, check, round) = (&left, &failed, &check, &round);
            s.spawn(move || {
                let stop = Stop(left, failed);
                let mut asked = 0;
                while asked < ASKED || round.load(SeqCst) <= ROUNDS && !failed.load(SeqCst) {
                    check(mode, &b.ask("bob", "robot arm", mode));
                    asked += 1;
                }
                drop(stop);
            });
        }
        let _wrote = Written(&round);
        while left.load(SeqCst) > 0 {
            write(round.load(SeqCst));
            round.fetch_add(1, SeqCst);
        }
    });
}

/// How many rounds were written. Nobody waits for more of them once the writer has failed.
struct Written<'a>(&'a AtomicUsize);
impl Drop for Written<'_> {
    fn drop(&mut self) {
        self.0.store(usize::MAX, SeqCst);
    }
}

/// Counts a reader out, also when its check fails.
struct Stop<'a>(&'a AtomicUsize, &'a AtomicBool);
impl Drop for Stop<'_> {
    fn drop(&mut self) {
        self.1.fetch_or(std::thread::panicking(), SeqCst);
        self.0.fetch_sub(1, SeqCst);
    }
}

#[test]
fn hidden_pages_changing_during_a_question_change_nothing_in_its_answer() {
    let b = Brain::new();
    own(&b);
    b.hide("round/");
    let seen = |a: &gbrain_query::Answer| serde_json::to_string_pretty(a).unwrap();
    let alone = MODES.map(|mode| b.ask("bob", "robot arm", mode));
    assert!(alone.iter().all(|a| a.finished && a.results.len() == 10));
    let alone = MODES.map(|mode| (mode, seen(&b.ask("bob", "robot arm", mode))));
    // The hidden pages do matter to a caller who may read them.
    hidden(&b, 1_000_000);
    let hers = b.ask("alice", "robot arm", Mode::Vector);
    assert!(slugs(&hers)[0].starts_with("round/"), "{:?}", slugs(&hers));
    while_asking(
        &b,
        |round| hidden(&b, round),
        |mode, a| {
            let (_, alone) = alone.iter().find(|(m, _)| *m == mode).unwrap();
            assert_eq!(&seen(a), alone, "{mode:?}");
        },
    );
}

/// An edit gives up the page's old places in the indexes, and hidden pages take them.
#[test]
fn a_hidden_page_never_costs_an_edited_page_its_rank() {
    let b = Brain::new();
    own(&b);
    b.hide("round/");
    let (whole, edited_at) = (AtomicUsize::new(0), AtomicUsize::new(usize::MAX));
    while_asking(
        &b,
        |round| {
            // The next edit waits for a whole answer. On a slow machine every question would otherwise meet one, and none would be whole.
            let now = whole.load(SeqCst);
            if edited_at.swap(now, SeqCst) != now {
                edit_best(&b, round);
                b.indexes.flush().unwrap();
            }
            hidden(&b, round);
        },
        |mode, a| {
            assert!(slugs(a).iter().all(|s| s.starts_with("notes/")));
            // Between a save and its entry in the indexes, an answer says that it may lack something.
            if a.finished && a.degraded.is_empty() {
                whole.fetch_add(1, SeqCst);
                assert_eq!(slugs(a)[0], "notes/best", "{mode:?}");
            }
        },
    );
    assert!(whole.load(SeqCst) > 50, "{whole:?}");
}
