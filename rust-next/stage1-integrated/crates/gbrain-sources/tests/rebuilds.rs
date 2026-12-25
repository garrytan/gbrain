//! What the store knows and Git doesn't outlives the store: what stays private, what was purged from which page, and what a page was called before.

use common::*;
use gbrain_records::access::Caller;
use gbrain_records::rows::{Change, Fact, Link, Withdrawal};
use gbrain_sources::State;
use serde_json::Value;
use std::sync::Arc;
mod common;

const OPEN: &str = "---\ntitle: P\n---\nwhat he earns\n";
const PRIVATE: &str = "---\nvisibility: private\ntitle: P\n---\nwhat he earns\n";
const WORLD: &str = "---\nvisibility: world\ntitle: P\n---\nwhat he earns\n";
const CLAIM: &str = "Looks for a new job";

/// Its files are read as GBrain does.
fn real(name: &str) -> Test {
    let mut t = Test::new(&format!("rebuilds-{name}"));
    t.b = None;
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    t
}
fn table(visibility: &str) -> String {
    format!(
        "A page.\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | {CLAIM} | fact | 0.8 | {visibility} | high |  |  | chat |  |\n<!--- gbrain:facts:end -->\n"
    )
}
fn facts(t: &Test, slug: &str) -> Vec<(String, String)> {
    let v = t.engine().store.snapshot().unwrap();
    let r = v.unchecked();
    let page = r.page_at("s", slug).unwrap().unwrap();
    let all = r.facts_of(page).unwrap().into_iter();
    all.map(|f| r.get::<Fact>(f, 0).unwrap().unwrap())
        .map(|f| (f.text, f.visibility))
        .collect()
}
fn unread(t: &Test) -> usize {
    let v = t.engine().store.snapshot().unwrap();
    v.unchecked().unread("s").unwrap().len()
}
fn move_by_hand(t: &Test, from: &str, to: &str) {
    git(&t.repo(), &["mv", from, to]);
    git(&t.repo(), &["commit", "-qm", "moved"]);
}
fn purge(t: &Test, id: &str, path: &str) {
    t.purge("s", t.newer(id, path, None), Value::Null, &|_| Ok(()))
        .unwrap();
}

/// Somebody still has the page open from before it was marked, and commits that.
#[test]
fn what_a_commit_leaves_private_is_private_in_a_new_store() {
    let mut t = real("mark");
    for text in [OPEN, PRIVATE, &format!("{OPEN}and more, written since\n")] {
        t.by_hand("p.md", Some(text));
        t.commits();
    }
    for visibility in ["private", "world"] {
        t.by_hand("alice.md", Some(&table(visibility)));
        t.commits();
    }
    for _ in 0..2 {
        assert!(t.sees("owner", "p") && !t.sees("bob", "p"));
        assert_eq!(facts(&t, "alice"), [(CLAIM.into(), "private".into())]);
        t.made_again();
    }
    // Deleted, and somebody puts the old text back later.
    t.by_hand("p.md", None);
    t.commits();
    t.made_again();
    t.by_hand("p.md", Some(OPEN));
    t.commits();
    assert!(t.sees("owner", "p") && !t.sees("bob", "p"));
}

/// The fact is on a page that others read. They get neither its line nor what it links to, wherever they look.
#[test]
fn a_fact_that_stays_private_is_in_nothing_that_others_get_of_its_page() {
    const SECRET: &str = "Looks for a job at [[companies/acme-example]]";
    let page = |visibility: &str, more: &str| {
        let table = table(visibility).replace(CLAIM, SECRET);
        format!(
            "---\ntitle: Alice\n---\n{table}\n{more}\n\n## Timeline\n\n- 2024-05-01: met [[bob-example]]\n"
        )
    };
    let hidden = |t: &Test, when: &str| {
        let v = t.engine().store.snapshot().unwrap();
        let p = v.unchecked().page_at("s", "alice").unwrap().unwrap();
        let all = |who: &str| {
            let c = Caller::member(who);
            let body = v.read_body(&c, p).unwrap().unwrap();
            let links = v.unchecked().children::<Link>(p).unwrap();
            let links: Vec<_> = links.into_iter().map(|l| l.1.to_slug).collect();
            let chunks = v.read_chunks(&c, p).unwrap();
            (body, format!("{chunks:?} {links:?}"))
        };
        let (body, found) = all("bob");
        for text in [&body.truth, &body.timeline, &found] {
            assert!(!text.contains("acme-example"), "{when}: {text}");
        }
        assert!(body.truth.contains("A page.") && body.truth.contains("gbrain:facts:end"));
        assert!(body.timeline.contains("met [[bob-example]]"), "{when}");
        assert!(
            found.contains("A page.") && found.contains("bob-example"),
            "{when}"
        );
        assert!(all("owner").0.truth.contains(SECRET), "{when}");
        assert_eq!(facts(t, "alice"), [(SECRET.into(), "private".into())]);
        assert!(
            v.read_facts(&Caller::member("bob"), p, 9)
                .unwrap()
                .items
                .is_empty()
        );
    };

    let mut t = real("hidden-fact");
    t.by_hand("alice.md", Some(&page("private", "")));
    t.commits();
    hidden(&t, "as the file says");
    t.by_hand("alice.md", Some(&page("world", "")));
    t.commits();
    hidden(&t, "opened by hand");
    t.by_hand("alice.md", Some(&page("world", "and more")));
    t.commits();
    hidden(&t, "with more text");
    t.put("s1", "alice.md", Some(&page("world", "and still more")));
    hidden(&t, "saved");
    t.commits();
    t.made_again();
    hidden(&t, "in a new store");
    let v = t.engine().store.snapshot().unwrap();
    let p = v.unchecked().page_at("s", "alice").unwrap().unwrap();
    let old = v.read_versions(&Caller::member("bob"), p).unwrap();
    assert!(old.iter().all(|o| !o.1.truth.contains("acme-example")));
    drop(v);

    // Marked by hand while a save waits.
    let mut t = real("hidden-waits");
    t.by_hand("alice.md", Some(&page("world", "")));
    t.commits();
    t.put("s1", "alice.md", Some(&page("world", "and more")));
    t.by_hand("alice.md", Some(&page("private", "")));
    git(&t.repo(), &["switch", "-q", "-c", "elsewhere"]);
    t.commits();
    assert!(matches!(t.state("s1"), State::Waiting(_)));
    hidden(&t, "marked by hand");
    t.made_again();
    hidden(&t, "marked by hand, in a new store");
}

/// Git takes a short file without the line for another one.
#[test]
fn a_commit_that_moves_a_page_and_drops_its_mark_opens_nothing() {
    let mut t = real("moved-mark");
    t.by_hand("p.md", Some(PRIVATE));
    t.commits();
    git(&t.repo(), &["mv", "p.md", "q.md"]);
    t.by_hand("q.md", Some(OPEN));
    t.commits();
    for _ in 0..2 {
        assert!(t.sees("owner", "q") && !t.sees("bob", "q"));
        assert!(!t.sees("owner", "p"));
        t.made_again();
    }
}

#[test]
fn a_mark_in_git_counts_while_a_save_waits() {
    let t = real("waits");
    t.by_hand("p.md", Some(OPEN));
    t.by_hand("alice.md", Some(&table("world")));
    t.commits();
    t.put("s1", "p.md", Some(&format!("{OPEN}\n\na saved line\n")));
    let more = format!("{}\n\na saved line\n", table("world"));
    t.put("s2", "alice.md", Some(&more));
    t.by_hand("p.md", Some(PRIVATE));
    t.by_hand("alice.md", Some(&table("private")));
    // Nothing goes to a branch that isn't checked out.
    git(&t.repo(), &["switch", "-q", "-c", "elsewhere"]);
    t.commits();
    assert!(matches!(t.state("s1"), State::Waiting(_)));
    assert!(t.text("p").unwrap().contains("a saved line"));
    assert!(t.sees("owner", "p") && !t.sees("bob", "p"));
    assert_eq!(facts(&t, "alice"), [(CLAIM.into(), "private".into())]);
}

/// Only its owner opens a page, and then Git's file, which still has the mark, doesn't close it again.
#[test]
fn a_page_that_was_opened_stays_open() {
    let mut t = real("opened");
    t.by_hand("p.md", Some(PRIVATE));
    t.commits();
    t.put("s1", "p.md", Some(WORLD));
    assert!(t.sees("bob", "p"));
    t.by_hand("p.md", Some(&format!("{PRIVATE}\n\nhis line\n")));
    git(&t.repo(), &["switch", "-q", "-c", "elsewhere"]);
    t.commits();
    assert!(matches!(t.state("s1"), State::Waiting(_)));
    assert!(t.sees("bob", "p"), "while it waits");
    t.made_again();
    assert!(t.sees("bob", "p"), "in a new store, while it waits");
    git(&t.repo(), &["switch", "-q", "main"]);
    t.commits();
    assert!(matches!(t.state("s1"), State::InGit { .. }));
    for _ in 0..2 {
        assert!(t.sees("bob", "p"), "in Git");
        t.made_again();
    }
}

/// A copy, a page from the same template, and one that says again what it said before.
#[test]
fn a_purge_leaves_other_pages_with_the_same_text() {
    let mut t = real("same-text");
    t.by_hand("p.md", Some(OPEN));
    t.by_hand("copy.md", Some(OPEN));
    t.commits();
    purge(&t, "p1", "copy.md");
    t.commits();
    t.by_hand("p.md", Some("---\ntitle: P\n---\na wrong text\n"));
    t.commits();
    git(&t.repo(), &["revert", "--no-edit", "HEAD"]);
    t.commits();
    t.by_hand("another.md", Some(OPEN));
    t.commits();
    for _ in 0..2 {
        for page in ["p", "another"] {
            assert_eq!(t.text(page).as_deref(), Some("what he earns"), "{page}");
        }
        assert_eq!((t.text("copy"), unread(&t)), (None, 0));
        t.made_again();
    }
}

/// Under none of the names that the page had, and somebody hears that there is a file which isn't a page.
#[test]
fn a_purged_page_stays_away_under_its_earlier_names() {
    let mut t = real("earlier-name");
    t.by_hand("p.md", Some(OPEN));
    t.commits();
    move_by_hand(&t, "p.md", "q.md");
    t.commits();
    t.made_again();
    purge(&t, "p1", "q.md");
    t.commits();
    for path in ["p.md", "q.md"] {
        t.by_hand(path, Some(OPEN));
    }
    t.commits();
    for _ in 0..2 {
        assert_eq!((t.text("p"), t.text("q"), unread(&t)), (None, None, 2));
        t.made_again();
    }
    // Saved on purpose, it's there again.
    t.put("s1", "q.md", Some(&format!("{OPEN}and more\n")));
    assert_eq!((t.text("p"), unread(&t)), (None, 1));
    assert!(t.sees("bob", "q"));
}

/// The withdrawal says the name that the page had then, and so does what is noted of a purge.
#[test]
fn a_withdrawn_claim_stays_away_once_its_page_has_another_name() {
    for (by_hand, purged) in [(true, false), (false, false), (true, true)] {
        let mut t = real(&format!("withdrawn-{by_hand}-{purged}"));
        t.by_hand("people/alice.md", Some(&table("world")));
        t.by_hand("diary.md", Some("I met [[people/alice]].\n"));
        t.commits();
        if purged {
            t.commit(&Change::PurgeFact {
                source: "s".into(),
                subject: "people/alice".into(),
                text: CLAIM.into(),
            });
        } else {
            let w = Withdrawal::of("s", "world", "people/alice", CLAIM, "2026-12-24");
            t.put("w1", &w.path(), Some(&w.text()));
        }
        t.commits();
        let (from, to) = ("people/alice.md", "people/alice-example.md");
        if by_hand {
            move_by_hand(&t, from, to);
        } else {
            let mut s = t.newer("m1", from, Some(&table("world")));
            s.files[0].path = to.into();
            s.files[0].from = Some(from.into());
            t.go(s).unwrap();
        }
        t.commits();
        let links = |t: &Test| {
            let v = t.engine().store.snapshot().unwrap();
            let page = v.unchecked().page_at("s", "people/alice-example").unwrap();
            v.unchecked().backlinks(page.unwrap()).unwrap().len()
        };
        for _ in 0..3 {
            assert_eq!(facts(&t, "people/alice-example"), []);
            assert_eq!(links(&t), 1);
            t.made_again();
        }
    }
}

/// The page is for everybody and a line in it isn't. Whoever doesn't own the page gets it without that, in its older texts too.
#[test]
fn a_private_fact_is_in_no_text_for_others() {
    let t = real("private-line");
    t.by_hand("alice.md", Some(&table("private")));
    t.commits();
    t.by_hand("alice.md", Some(&format!("{}\nMore.\n", table("private"))));
    t.commits();
    let v = t.engine().store.snapshot().unwrap();
    let page = v.unchecked().page_at("s", "alice").unwrap().unwrap();
    for (who, all) in [("owner", true), ("bob", false)] {
        let who = Caller::member(who);
        let body = v.read_body(&who, page).unwrap().unwrap();
        assert_eq!(body.truth.contains(CLAIM), all);
        assert!(body.truth.contains("A page.") && body.truth.contains("More."));
        assert_eq!(body.open, None);
        let old = v.read_versions(&who, page).unwrap();
        assert_eq!((old.len(), old[0].1.truth.contains(CLAIM)), (1, all));
        assert_eq!(old[0].1.open, None);
    }
}
