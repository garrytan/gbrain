//! Files that a person moves, and what the store knows and they don't say: that a page is private, that a claim was withdrawn, that a text was purged.
use common::*;
use gbrain_git::{Base, Bytes, File};
use gbrain_records::access::Caller;
use gbrain_records::beside::Held;
use gbrain_records::rows::{Fact, Withdrawal};
use gbrain_sources::{Move, State};
use serde_json::Value;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
mod common;

const PRIVATE: &str = "---\nvisibility: private\ntitle: P\n---\nwhat he earns\n";
const OPEN: &str = "---\ntitle: P\n---\nwhat he earns\n";
const JOB: &str = "Looks for a new job";

fn start(name: &str) -> Test {
    let mut t = Test::new(name);
    t.b = None;
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    t
}
fn with_mine(name: &str) -> Test {
    let mut t = start(name);
    let mine = t.dir.at("mine");
    repository(&mine);
    t.places.push(place("mine", &mine));
    t.open();
    t.source("mine", "bob");
    t
}
fn table(rows: &[(&str, &str)]) -> String {
    let mut out = String::from(
        "<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n",
    );
    for (n, (claim, who)) in rows.iter().enumerate() {
        out += &format!(
            "| {} | {claim} | fact | 0.8 | {who} | high |  |  | chat |  |\n",
            n + 1
        );
    }
    out + "<!--- gbrain:facts:end -->\n"
}
fn withdrawal(subject: &str) -> Withdrawal {
    Withdrawal::of("s", "world", subject, JOB, "2026-01-01")
}
fn unread(t: &Test) -> Vec<(String, String)> {
    let v = t.engine().store.snapshot().unwrap();
    let all = v.unchecked().unread("s").unwrap().into_iter();
    all.map(|u| (u.path, u.why)).collect()
}
/// All that a member gets of a page: its text, passages, facts, versions and timeline.
fn gets(t: &Test, who: &str, source: &str, slug: &str) -> String {
    let v = t.engine().store.snapshot().unwrap();
    let Some(p) = v.unchecked().page_at(source, slug).unwrap() else {
        return "no page".into();
    };
    let c = Caller::member(who);
    let facts = v.unchecked().facts_of(p).unwrap().into_iter();
    let facts: Vec<Fact> = facts.filter_map(|f| v.read_fact(&c, f).unwrap()).collect();
    format!(
        "{:?}\n{:?}\n{facts:?}\n{:?}\n{:?}",
        v.read_body(&c, p).unwrap(),
        v.read_chunks(&c, p).unwrap(),
        v.read_versions(&c, p).unwrap(),
        v.read_entries(&c, p).unwrap()
    )
}
fn has_fact(t: &Test, slug: &str, text: &str) -> bool {
    let v = t.engine().store.snapshot().unwrap();
    let r = v.unchecked();
    let page = r.page_at("s", slug).unwrap().unwrap();
    let mut all = r.facts_of(page).unwrap().into_iter();
    all.any(|f| r.get::<Fact>(f, 0).unwrap().unwrap().text == text)
}
fn moves(t: &Test, from: &str, to: &str, text: Option<&str>) {
    let to_at = t.repo().join(to);
    std::fs::create_dir_all(to_at.parent().unwrap()).unwrap();
    git(&t.repo(), &["mv", from, to]);
    if let Some(text) = text {
        edit(&to_at, text);
    }
    git(&t.repo(), &["commit", "-qam", "moved"]);
}
fn to_mine(t: &Test, path: &str) -> gbrain_records::store::Result<gbrain_sources::Known> {
    goes(t, path, "bob", "mine")
}
fn goes(
    t: &Test,
    path: &str,
    by: &str,
    to: &str,
) -> gbrain_records::store::Result<gbrain_sources::Known> {
    let m = Move {
        by: Caller::member(by),
        from: "s".into(),
        path: path.into(),
        to: to.into(),
        new_path: path.into(),
        opens: false,
        seen: None,
    };
    let mut s = save("m1", "x", Base::Nothing, None);
    s.files.clear();
    t.move_page(&m, s, Value::Null, &|_| Ok(()))
}

#[test]
fn whoever_may_not_read_all_of_a_page_does_not_take_it_along() {
    let t = with_mine("moved-lines");
    let rows = [("Is ill", "private"), ("Likes tea", "world")];
    t.by_hand("alice.md", Some(&format!("Hello.\n\n{}", table(&rows))));
    t.by_hand("tea.md", Some(&table(&rows[1..])));
    t.commits();
    assert!(refused(to_mine(&t, "alice.md")).starts_with("private_fact"));
    assert_eq!(gets(&t, "bob", "mine", "alice"), "no page");
    to_mine(&t, "tea.md").unwrap();
}

#[test]
fn a_fact_that_became_private_is_in_no_earlier_text_either() {
    let page = |who, more: &str| {
        let rows = [("Is ill", who), ("Likes tea", "world")];
        format!("Hello.\n\n{}\n\nend\n{more}", table(&rows))
    };
    for waits in [false, true] {
        let t = start(&format!("moved-was-open-{waits}"));
        t.by_hand("alice.md", Some(&page("world", "")));
        t.commits();
        if waits {
            t.put("s1", "alice.md", Some(&page("world", "saved\n")));
        }
        t.by_hand("alice.md", Some(&page("private", "")));
        if waits {
            git(&t.repo(), &["switch", "-q", "-c", "elsewhere"]);
        }
        t.commits();
        let bob = gets(&t, "bob", "s", "alice");
        assert!(
            !bob.contains("Is ill") && bob.contains("Likes tea"),
            "{bob}"
        );
        assert!(gets(&t, "owner", "s", "alice").contains("Is ill") || waits);
    }
}

/// Whatever else happens to its text and its history on the way.
#[test]
fn a_private_page_that_is_moved_without_its_mark_opens_nothing() {
    let more = format!("{OPEN}and more\n");
    type Happens<'a> = &'a dyn Fn(&Test);
    let cases: [(&str, Happens); 6] = [
        ("edited", &|t| moves(t, "p.md", "q.md", Some(&more))),
        ("after a save", &|t| {
            t.put("s1", "p.md", Some(&format!("{PRIVATE}a line of hers\n")));
            moves(t, "p.md", "q.md", Some(OPEN));
        }),
        ("after it was deleted", &|t| {
            t.put("s1", "p.md", None);
            t.commits();
            moves(t, "p.md", "q.md", Some(OPEN));
        }),
        ("after a save moved it", &|t| {
            let mut s = t.newer("s1", "p.md", Some(PRIVATE));
            (s.files[0].from, s.files[0].path) = (Some("p.md".into()), "r.md".into());
            t.go(s).unwrap();
            moves(t, "p.md", "q.md", Some(OPEN));
        }),
        ("amended", &|t| {
            t.by_hand("p.md", Some(OPEN));
            t.commits();
            git(&t.repo(), &["mv", "p.md", "q.md"]);
            git(&t.repo(), &["commit", "-q", "--amend", "-m", "moved"]);
        }),
        ("twice", &|t| {
            moves(t, "p.md", "q.md", Some(OPEN));
            t.commits();
            moves(t, "q.md", "other.md", None);
            t.commits();
            moves(t, "other.md", "q.md", None);
        }),
    ];
    for (n, (what, happens)) in cases.iter().enumerate() {
        let mut t = start(&format!("moved-unmarked-{n}"));
        t.by_hand("p.md", Some(PRIVATE));
        t.commits();
        happens(&t);
        t.commits();
        for _ in 0..2 {
            assert!(t.text("q").unwrap().contains("what he earns"), "{what}");
            assert!(!t.sees("bob", "q"), "{what}: {:?}", unread(&t));
            assert!(unread(&t).iter().any(|u| u.0 == "q.md"), "{what}");
            t.made_again();
        }
        if *what == "after a save" {
            assert!(t.text("p").unwrap().contains("a line of hers"));
        }
    }
}

/// A colleague's clone, and a remote that both use.
fn colleague(t: &Test) -> PathBuf {
    let (bare, his) = (t.dir.at("bare"), t.dir.at("his"));
    let at = |p: &PathBuf| p.to_str().unwrap().to_string();
    git(&t.repo(), &["clone", "-q", "--bare", ".", &at(&bare)]);
    git(&t.repo(), &["remote", "add", "origin", &at(&bare)]);
    git(&t.repo(), &["fetch", "-q", "origin"]);
    git(&t.repo(), &["branch", "-q", "-u", "origin/main"]);
    git(&t.repo(), &["clone", "-q", &at(&bare), &at(&his)]);
    his
}
#[test]
fn a_pull_brings_moved_files_with_all_that_is_known_of_their_pages() {
    for how in ["--no-rebase", "--rebase"] {
        let mut t = start(&format!("moved-pull{how}"));
        t.by_hand("p.md", Some(PRIVATE));
        t.by_hand("alice.md", Some(&table(&[(JOB, "world")])));
        t.commits();
        t.by_hand("p.md", Some(OPEN));
        let w = withdrawal("alice");
        t.put("w1", &w.path(), Some(&w.text()));
        t.commits();
        let his = colleague(&t);
        git(&his, &["mv", "p.md", "q.md"]);
        git(&his, &["mv", "alice.md", "alice-example.md"]);
        git(&his, &["commit", "-qm", "better names"]);
        git(&his, &["push", "-q"]);
        t.put("s1", "a.md", Some("saved meanwhile\n"));
        t.commits();
        git(&t.repo(), &["pull", "-q", how]);
        t.commits();
        for _ in 0..2 {
            assert!(t.text("q").is_some() && !t.sees("bob", "q"), "{how}");
            assert!(!has_fact(&t, "alice-example", JOB), "{how}");
            assert_eq!(t.text("a").unwrap(), "saved meanwhile");
            // Nobody put anything back.
            assert_eq!(t.held("s").len(), 0, "{how}");
            assert!(matches!(t.state("s1"), State::InGit { .. }), "{how}");
            t.made_again();
        }
    }
}

/// More than are looked at one by one.
#[test]
fn a_folder_with_very_many_files_can_have_another_name() {
    let mut t = start("moved-many");
    let old = t.repo().join("old");
    std::fs::create_dir_all(&old).unwrap();
    for n in 0..20_100 {
        std::fs::write(old.join(format!("n{n}.md")), format!("note {n}\n")).unwrap();
    }
    std::fs::write(old.join("p.md"), PRIVATE).unwrap();
    std::fs::write(old.join("was-alice.md"), table(&[(JOB, "world")])).unwrap();
    git(&t.repo(), &["add", "."]);
    git(&t.repo(), &["commit", "-qm", "many"]);
    t.commits();
    t.by_hand("old/p.md", Some(OPEN));
    // A name from before the folder had this one.
    let w = withdrawal("old/was-alice");
    t.put("w1", &w.path(), Some(&w.text()));
    t.commits();
    moves(&t, "old/was-alice.md", "old/alice.md", None);
    t.commits();
    assert!(!t.sees("bob", "old/p") && !has_fact(&t, "old/alice", JOB));
    moves(&t, "old", "new", None);
    t.commits();
    for _ in 0..2 {
        assert_eq!(t.text("new/n7").unwrap(), "note 7");
        assert!(t.text("old/n7").is_none() && t.sees("bob", "new/n7"));
        assert!(t.text("new/p").is_some() && !t.sees("bob", "new/p"));
        assert!(t.text("new/alice").is_some() && !has_fact(&t, "new/alice", JOB));
        t.made_again();
    }
}

#[test]
fn a_new_copy_finds_the_page_that_a_withdrawal_names_by_an_older_name() {
    let mut t = start("moved-new-copy");
    let text = table(&[(JOB, "world")]);
    t.by_hand("alice.md", Some(&text));
    t.by_hand("Bob Example.md", Some(&text));
    let w = withdrawal("alice");
    t.by_hand(&w.path(), Some(&w.text()));
    moves(&t, "alice.md", "people/alice.md", None);
    moves(&t, "people/alice.md", "alice-example.md", None);
    moves(&t, "Bob Example.md", "bob.md", None);
    t.b = None;
    std::fs::remove_dir_all(t.dir.at("brain")).unwrap();
    t.open();
    assert!(t.text("alice-example").is_some());
    assert!(!has_fact(&t, "alice-example", JOB));
    // Written in a copy that didn't know the new name yet.
    assert!(has_fact(&t, "bob", JOB));
    let slug = gbrain_records::files::Pages::slug(&gbrain_pages::Files, "Bob Example.md");
    let w = withdrawal(&slug.unwrap());
    t.by_hand(&w.path(), Some(&w.text()));
    t.commits();
    assert!(!has_fact(&t, "bob", JOB));
    t.made_again();
    assert!(!has_fact(&t, "bob", JOB) && !has_fact(&t, "alice-example", JOB));
}

#[test]
fn a_purge_leaves_the_page_that_the_purged_one_was_made_from() {
    let mut t = start("moved-template");
    let template = "---\ntitle: Inbox\n---\n## Agenda\n\n## Notes\n\n## Next steps\n\n- none yet\n";
    t.by_hand("inbox.md", Some(template));
    moves(&t, "inbox.md", "monday.md", None);
    t.by_hand(
        "monday.md",
        Some(&format!("{template}nobody may see this\n")),
    );
    t.by_hand("inbox.md", Some(template));
    t.commits();
    let s = t.newer("p1", "monday.md", None);
    t.purge("s", s, Value::Null, &|_| Ok(())).unwrap();
    t.commits();
    for _ in 0..2 {
        assert!(t.text("inbox").is_some() && t.text("monday").is_none());
        t.made_again();
    }
}

#[test]
fn a_purged_text_does_not_come_back_under_the_name_that_a_person_gives_it_meanwhile() {
    let mut t = start("moved-purged");
    t.by_hand("n.md", Some("nobody may see this\n"));
    t.commits();
    let s = t.newer("p1", "n.md", None);
    t.purge("s", s, Value::Null, &|_| Ok(())).unwrap();
    moves(&t, "n.md", "m.md", None);
    t.commits();
    for _ in 0..2 {
        assert!(t.text("m").is_none() && t.text("n").is_none());
        assert_eq!(unread(&t)[0].0, "m.md");
        t.made_again();
    }
}

#[test]
fn somebody_hears_that_git_has_another_text_than_a_private_page() {
    for how in ["new", "moved"] {
        let mut t = start(&format!("moved-two-{how}"));
        t.put("s1", "plan.md", Some(&format!("{PRIVATE}mine\n")));
        t.by_hand("other.md", Some("his words\n"));
        t.commits();
        assert!(t.now("s").unwrap().waits.is_empty());
        if how == "new" {
            t.by_hand("plan.md", Some("his words\n"));
        } else {
            moves(&t, "other.md", "plan.md", None);
        }
        t.commits();
        for _ in 0..2 {
            assert!(gets(&t, "owner", "s", "plan").contains("mine"));
            assert!(!t.sees("bob", "plan"));
            assert_eq!(t.text("other").is_some(), how == "new");
            assert!(t.now("s").unwrap().waits["s1"].starts_with("plan.md: Git has"));
            t.made_again();
            t.commits();
        }
        // Whoever puts both together has settled it.
        let both = format!("{PRIVATE}mine\nhis words\n");
        t.put("s2", "plan.md", Some(&both));
        t.by_hand("plan.md", None);
        t.commits();
        assert!(t.now("s").unwrap().waits.is_empty());
    }
}

/// There it goes to Git like all others.
#[test]
fn in_a_source_of_ones_own_git_counts_for_private_pages_too() {
    let t = with_mine("moved-mine");
    let mine = t.dir.at("mine");
    let go = |id: &str, base, text: &str| {
        let s = save(id, "p.md", base, Some(text));
        t.save("mine", s, Value::Null, &|_| Ok(())).unwrap();
    };
    go("s1", Base::Nothing, PRIVATE);
    t.round("mine").unwrap();
    let base = t.file("mine", "p.md").unwrap().base;
    go("s2", base, &format!("{PRIVATE}and more\n"));
    git(&mine, &["rm", "-q", "p.md"]);
    git(&mine, &["commit", "-qm", "gone"]);
    t.round("mine").unwrap();
    assert!(matches!(t.state("s2"), State::Held(_)));
    assert_eq!(gets(&t, "bob", "mine", "p"), "no page");
}

#[test]
fn very_many_files_go_to_git_at_once() {
    let t = Test::new("moved-many-saves");
    let long = "a-title-that-is-as-long-as-many-titles-of-notes-are-".repeat(4);
    for n in 0..11 {
        let mut s = save(&format!("s{n}"), "x", Base::Nothing, None);
        let one = |i| File {
            path: format!("notes/{long}{n}-{i}.md"),
            bytes: Some(Bytes(b"x\n".to_vec())),
            base: Base::Nothing,
            from: None,
        };
        s.files = (0..1000).map(one).collect();
        t.go(s).unwrap();
    }
    t.commits();
    assert!(matches!(t.state("s0"), State::InGit { .. }));
}

#[test]
fn a_page_whose_file_says_what_was_purged_goes_away() {
    let mut t = start("moved-purged-again");
    t.by_hand("n.md", Some("nobody may see this\n"));
    t.commits();
    let s = t.newer("p1", "n.md", None);
    t.purge("s", s, Value::Null, &|_| Ok(())).unwrap();
    t.commits();
    t.by_hand("n.md", Some("something else\n"));
    t.commits();
    assert!(t.text("n").is_some());
    t.by_hand("n.md", Some("nobody may see this\n"));
    t.commits();
    for _ in 0..2 {
        assert_eq!(t.text("n"), None);
        assert_eq!(unread(&t)[0].0, "n.md");
        t.made_again();
    }
}

#[test]
fn a_purged_text_that_comes_back_with_its_mark_opens_nothing_without_it() {
    let mut t = start("moved-purged-mark");
    t.by_hand("n.md", Some(PRIVATE));
    t.commits();
    let s = t.newer("p1", "n.md", None);
    t.purge("s", s, Value::Null, &|_| Ok(())).unwrap();
    t.commits();
    t.by_hand("n.md", Some(PRIVATE));
    t.commits();
    t.by_hand("n.md", Some(&format!("{OPEN}and more\n")));
    t.commits();
    for _ in 0..2 {
        assert!(!t.sees("bob", "n") && t.sees("owner", "n"));
        t.made_again();
    }
}

/// The claim is on a line of the page's timeline.
fn dated(who: &str) -> String {
    let rows = [("Is ill", who), ("Likes tea", "world")];
    format!(
        "Hello.\n\n## Timeline\n\n### 2024-05-01 — update\n\n{}",
        table(&rows)
    )
}
#[test]
fn a_fact_that_stays_private_is_in_no_timeline_entry() {
    let mut t = start("moved-dated");
    t.by_hand("alice.md", Some(&dated("private")));
    t.commits();
    t.by_hand("alice.md", Some(&dated("world")));
    t.commits();
    for _ in 0..2 {
        let bob = gets(&t, "bob", "s", "alice");
        assert!(!bob.contains("Is ill"), "{bob}");
        assert!(
            bob.contains("2024-05-01") && bob.contains("Likes tea"),
            "{bob}"
        );
        t.made_again();
    }
}

#[test]
fn a_fact_that_only_the_store_keeps_private_goes_to_no_other_open_source() {
    let mut t = with_mine("moved-fact");
    let other = t.dir.at("other");
    repository(&other);
    t.places.push(place("o", &other));
    t.open();
    t.source("o", "");
    t.by_hand("alice.md", Some(&dated("private")));
    t.by_hand("tea.md", Some(&table(&[("Likes tea", "world")])));
    t.commits();
    t.by_hand("alice.md", Some(&dated("world")));
    t.commits();
    let why = refused(goes(&t, "alice.md", "owner", "o"));
    assert!(why.starts_with("private_fact"), "{why}");
    assert_eq!(gets(&t, "owner", "o", "alice"), "no page");
    assert!(gets(&t, "owner", "s", "alice").contains("Is ill"));
    goes(&t, "tea.md", "owner", "o").unwrap();
}

#[test]
fn a_private_page_that_takes_the_place_of_an_open_one_opens_nothing() {
    let other = "---\ntitle: Tea\n---\nhow to make tea\n";
    // Known from the file, or by now only from the store.
    for mark in [true, false] {
        for edits in [false, true] {
            let mut t = start(&format!("moved-over-{mark}-{edits}"));
            t.by_hand("p.md", Some(PRIVATE));
            t.by_hand("tea.md", Some(other));
            t.commits();
            if !mark {
                t.by_hand("p.md", Some(OPEN));
                t.commits();
            }
            assert!(!t.sees("bob", "p") && t.sees("bob", "tea"));
            git(&t.repo(), &["mv", "-f", "p.md", "tea.md"]);
            if edits || mark {
                edit(&t.repo().join("tea.md"), &format!("{OPEN}and since when\n"));
            }
            git(&t.repo(), &["commit", "-qam", "moved"]);
            t.commits();
            for _ in 0..2 {
                let bob = gets(&t, "bob", "s", "tea");
                assert!(!bob.contains("what he earns"), "{mark} {edits} {bob}");
                assert!(t.text("tea").unwrap().contains("what he earns"));
                assert!(t.text("p").is_none());
                t.made_again();
            }
        }
    }
}

/// Some of the same words are in it, and it's still the page that everybody reads.
#[test]
fn an_open_page_that_is_edited_while_a_private_one_goes_stays_open() {
    let mut t = start("moved-not-over");
    let tea: String = (0..9).map(|n| format!("how to make tea {n}\n")).collect();
    t.by_hand("p.md", Some(PRIVATE));
    t.by_hand("tea.md", Some(&format!("{tea}what he earns\n")));
    t.commits();
    std::fs::remove_file(t.repo().join("p.md")).unwrap();
    edit(
        &t.repo().join("tea.md"),
        &format!("{tea}what he earns\nmore\n"),
    );
    git(&t.repo(), &["commit", "-qam", "gone"]);
    t.commits();
    for _ in 0..2 {
        assert!(t.sees("bob", "tea") && t.text("p").is_none());
        t.made_again();
    }
}

/// A search index asks by its number whether a page's text is another one.
#[test]
fn a_page_whose_older_name_makes_a_fact_private_has_a_new_text() {
    let t = start("moved-new-number");
    for who in ["private", "world"] {
        t.by_hand("alice.md", Some(&table(&[("Is ill", who)])));
        t.commits();
    }
    t.by_hand("alice.md", None);
    t.commits();
    t.by_hand("alice-example.md", Some(&table(&[("Is ill", "world")])));
    t.commits();
    let number = || {
        let v = t.engine().store.snapshot().unwrap();
        let r = v.unchecked();
        let page = r.page_at("s", "alice-example").unwrap().unwrap();
        r.get::<gbrain_records::rows::Page>(page, 0)
            .unwrap()
            .unwrap()
            .text_lsn
    };
    let before = number();
    assert!(gets(&t, "bob", "s", "alice-example").contains("Is ill"));
    let names = [("alice-example".to_string(), "alice".to_string())];
    t.engine().were_called("s", &names).unwrap();
    assert!(!gets(&t, "bob", "s", "alice-example").contains("Is ill"));
    assert!(number() > before);
}

/// Neither file is gone, so Git calls both of them edited or one of them new.
#[test]
fn a_private_page_whose_name_another_file_gets_at_once_opens_nothing() {
    let tea = "---\ntitle: Tea\n---\nhow to make tea\n";
    for swaps in [false, true] {
        let mut t = start(&format!("moved-swap-{swaps}"));
        t.by_hand("p.md", Some(PRIVATE));
        t.by_hand("tea.md", Some(tea));
        t.commits();
        t.by_hand("p.md", Some(OPEN));
        t.commits();
        let new = if swaps { "tea.md" } else { "older.md" };
        edit(&t.repo().join(new), OPEN);
        edit(
            &t.repo().join("p.md"),
            if swaps { tea } else { "another\n" },
        );
        git(&t.repo(), &["add", "."]);
        git(&t.repo(), &["commit", "-qm", "moved"]);
        t.commits();
        for _ in 0..2 {
            let slug = new.strip_suffix(".md").unwrap();
            assert!(!t.sees("bob", slug), "{swaps}");
            assert!(t.text(slug).unwrap().contains("what he earns"));
            assert!(!t.text("p").unwrap().contains("what he earns"));
            assert_eq!(t.sees("bob", "tea"), !swaps);
            t.made_again();
        }
    }
}

/// What Git has of it isn't what the store has: the newest text of a private page never goes there.
#[test]
fn a_private_page_with_a_newer_save_that_is_put_over_an_open_one_opens_nothing() {
    let mut t = start("moved-over-waits");
    t.by_hand("p.md", Some(OPEN));
    t.by_hand("tea.md", Some("how to make tea\n"));
    t.commits();
    t.put("s1", "p.md", Some(&format!("{PRIVATE}and a new job\n")));
    git(&t.repo(), &["mv", "-f", "p.md", "tea.md"]);
    git(&t.repo(), &["commit", "-qam", "moved"]);
    t.commits();
    for n in 0..2 {
        assert!(
            !t.sees("bob", "tea") && !t.sees("bob", "p"),
            "{n} {}",
            t.seen()
        );
        assert!(t.text("p").unwrap().contains("and a new job"));
        t.made_again();
    }
}

/// The open page has a save that Git doesn't have, or that the store hasn't seen there yet. What waits is held then, as after any other change in Git.
#[test]
fn a_private_page_that_is_put_over_one_that_was_just_saved_opens_nothing() {
    let saved = "---\ntitle: Tea\n---\nhow to make green tea\n";
    for how in ["waits", "is only a save", "isn't followed"] {
        for text in [OPEN, "---\ntitle: [\n---\nwhat he earns\n"] {
            let mut t = start("moved-over-saved");
            t.by_hand("p.md", Some(PRIVATE));
            if how != "is only a save" {
                t.by_hand("tea.md", Some("how to make tea\n"));
            }
            t.commits();
            t.by_hand("p.md", Some(OPEN));
            t.commits();
            let dies = Arc::new(AtomicBool::new(false));
            let d = dies.clone();
            t.options.step =
                Arc::new(move |s| assert!(!(s == "the index is free" && d.load(SeqCst))));
            t.open();
            t.put("s1", "tea.md", Some(saved));
            if how == "isn't followed" {
                dies.store(true, SeqCst);
                assert!(catch_unwind(AssertUnwindSafe(|| t.commits())).is_err());
                dies.store(false, SeqCst);
                t.b = None;
            }
            git(&t.repo(), &["mv", "-f", "p.md", "tea.md"]);
            git(&t.repo(), &["commit", "-qm", "moved"]);
            if text != OPEN {
                edit(&t.repo().join("tea.md"), text);
                git(&t.repo(), &["commit", "-qam", "broken"]);
            }
            if how == "isn't followed" {
                t.open();
            }
            t.commits();
            t.by_hand("tea.md", Some(&format!("{OPEN}since May\n")));
            t.commits();
            for _ in 0..2 {
                let bob = gets(&t, "bob", "s", "tea");
                assert!(!bob.contains("what he earns"), "{how} {text} {bob}");
                assert!(t.text("tea").unwrap().contains("since May"), "{how}");
                assert!(t.text("p").is_none(), "{how}");
                let kept = t.held("s").len() == 1 || t.history().contains("green tea");
                assert!(kept, "{how}");
                t.made_again();
            }
        }
    }
}

/// Its owner says so, and Git gets both saves at once.
#[test]
fn a_private_page_that_saves_open_and_move_is_open() {
    for dies_there in [false, true] {
        let mut t = start(&format!("moved-by-saves-{dies_there}"));
        t.by_hand("p.md", Some(PRIVATE));
        t.commits();
        let dies = Arc::new(AtomicBool::new(false));
        let d = dies.clone();
        t.options.step = Arc::new(move |s| assert!(!(s == "the index is free" && d.load(SeqCst))));
        t.open();
        let world = PRIVATE.replace("private", "world");
        t.put("s1", "p.md", Some(&world));
        let mut s = t.newer("s2", "p.md", Some(&world));
        s.files[0].path = "q.md".into();
        s.files[0].from = Some("p.md".into());
        t.go(s).unwrap();
        assert!(t.sees("bob", "q"));
        dies.store(dies_there, SeqCst);
        let done = catch_unwind(AssertUnwindSafe(|| t.commits()));
        assert_eq!(done.is_err(), dies_there);
        dies.store(false, SeqCst);
        t.open();
        t.commits();
        for _ in 0..2 {
            assert!(t.sees("bob", "q") && t.text("p").is_none());
            assert!(t.in_git("q.md").is_some() && t.in_git("p.md").is_none());
            t.made_again();
        }
    }
}

/// What only the store knows of an open page's facts goes along with its text, wherever a person puts that.
#[test]
fn a_page_that_a_person_puts_elsewhere_brings_back_no_fact() {
    let facts = |who| {
        let rows = [("Is ill", who), (JOB, "world"), ("Likes tea", "world")];
        format!("---\ntitle: A\n---\nHello.\n\n{}", table(&rows))
    };
    let tea = "how to make tea\n";
    let hows = [
        "over",
        "swapped",
        "it waits",
        "it is only a save",
        "changed",
        "alice moves",
        "alice goes",
        "alice has no facts",
        "broken",
        "over and broken",
    ];
    for stays in [true, false] {
        for how in hows {
            let mut t = start(&format!("moved-facts-{stays}-{how}"));
            t.by_hand("was-alice.md", Some(&facts("private")));
            if ["over", "swapped", "it waits", "over and broken"].contains(&how) {
                t.by_hand("tea.md", Some(tea));
            }
            t.commits();
            if stays {
                t.by_hand("was-alice.md", Some(&facts("world")));
            }
            let w = withdrawal("was-alice");
            t.put("w1", &w.path(), Some(&w.text()));
            t.commits();
            moves(&t, "was-alice.md", "alice.md", None);
            t.commits();
            assert!(!has_fact(&t, "alice", JOB));
            let more = if how == "changed" {
                more(200)
            } else {
                String::new()
            };
            let open = format!("{}{more}", facts("world"));
            match how {
                "it waits" | "it is only a save" => {
                    t.put("s1", "tea.md", Some("how to make green tea\n"));
                }
                "alice moves" => {
                    let mut s = t.newer("s1", "alice.md", Some(&facts("world")));
                    s.files[0].path = "other.md".into();
                    s.files[0].from = Some("alice.md".into());
                    if stays {
                        t.go(s).unwrap();
                    }
                }
                "alice goes" => drop(t.put("s1", "alice.md", None)),
                "alice has no facts" => drop(t.put("s1", "alice.md", Some("Hello.\n"))),
                _ => {}
            }
            git(&t.repo(), &["mv", "-f", "alice.md", "tea.md"]);
            let broken = how.contains("broken");
            let now = if broken {
                open.replace("title: A", "title: [")
            } else {
                open.clone()
            };
            edit(&t.repo().join("tea.md"), &now);
            if how == "swapped" {
                edit(&t.repo().join("alice.md"), tea);
            }
            git(&t.repo(), &["add", "."]);
            git(&t.repo(), &["commit", "-qm", "moved"]);
            t.commits();
            if broken {
                t.by_hand("tea.md", Some(&open));
                t.commits();
            }
            for _ in 0..2 {
                let bob = gets(&t, "bob", "s", "tea");
                assert!(!bob.contains("Is ill"), "{stays} {how} {bob}");
                assert!(bob.contains("Likes tea"), "{stays} {how} {bob}");
                assert!(!has_fact(&t, "tea", JOB), "{stays} {how}");
                t.made_again();
            }
        }
    }
}
fn more(lines: usize) -> String {
    (0..lines).map(|n| format!("more {n}\n")).collect()
}

/// Until Git has the save that opens it, Git's file has the text from before.
#[test]
fn a_private_page_that_a_save_opens_is_as_private_as_it_was_in_git() {
    let world = "---\nvisibility: world\ntitle: P\n---\nfor everybody\n";
    for how in ["edited", "moved", "over", "swapped", "saved again"] {
        for again in [false, true] {
            let mut t = start(&format!("moved-opened-{how}-{again}"));
            t.by_hand("p.md", Some(PRIVATE));
            t.by_hand("tea.md", Some("how to make tea\n"));
            t.commits();
            t.by_hand("p.md", Some(OPEN));
            t.commits();
            t.put("s1", "p.md", Some(world));
            assert!(gets(&t, "bob", "s", "p").contains("for everybody"));
            if again {
                // Another history of it isn't open either.
                t.made_again();
                let bob = gets(&t, "bob", "s", "p");
                assert!(bob.contains("for everybody") && !bob.contains("what he earns"));
            }
            let edited = format!("{OPEN}and a bonus\n");
            match how {
                "moved" => moves(&t, "p.md", "q.md", None),
                "over" => {
                    git(&t.repo(), &["mv", "-f", "p.md", "tea.md"]);
                    git(&t.repo(), &["commit", "-qam", "moved"]);
                }
                "swapped" => {
                    edit(&t.repo().join("tea.md"), OPEN);
                    edit(&t.repo().join("p.md"), "how to make tea\n");
                    git(&t.repo(), &["commit", "-qam", "swapped"]);
                }
                _ => t.by_hand("p.md", Some(&edited)),
            }
            t.commits();
            assert_eq!(t.state("s1"), State::Held(Held::Conflict), "{how}");
            if how == "saved again" {
                let mut s = t.newer("s2", "p.md", Some(world));
                s.settles = vec!["s1".into()];
                t.go(s).unwrap();
                t.commits();
                assert!(t.sees("bob", "p"));
            }
            for _ in 0..2 {
                for slug in ["p", "q", "tea"] {
                    let bob = gets(&t, "bob", "s", slug);
                    assert!(!bob.contains("what he earns"), "{how} {again} {slug} {bob}");
                }
                assert_eq!(t.sees("bob", "p"), how == "saved again", "{how}");
                t.made_again();
            }
        }
    }
}

/// The commit has the save, and nobody has written that down when the store is lost.
#[test]
fn a_private_page_that_a_save_opened_is_open_when_the_store_is_made_again() {
    let mut t = start("moved-opened-lost");
    t.by_hand("p.md", Some(PRIVATE));
    t.commits();
    t.by_hand("p.md", Some(OPEN));
    t.commits();
    let dies = Arc::new(AtomicBool::new(false));
    let d = dies.clone();
    t.options.step = Arc::new(move |s| assert!(!(s == "the index is free" && d.load(SeqCst))));
    t.open();
    t.put(
        "s1",
        "p.md",
        Some("---\nvisibility: world\ntitle: P\n---\nopen\n"),
    );
    dies.store(true, SeqCst);
    assert!(catch_unwind(AssertUnwindSafe(|| t.commits())).is_err());
    dies.store(false, SeqCst);
    let lost = t.dir.at("lost");
    t.b = None;
    copy(&t.dir.at("brain"), &lost);
    for _ in 0..2 {
        t.made_again();
        let bob = gets(&t, "bob", "s", "p");
        assert!(
            bob.contains("open") && !bob.contains("what he earns"),
            "{bob}"
        );
        assert!(matches!(t.state("s1"), State::InGit { .. }));
    }
    // Unless Git says by then that it's private again.
    t.by_hand("p.md", Some(PRIVATE));
    t.b = None;
    std::fs::remove_dir_all(t.dir.at("brain")).unwrap();
    copy(&lost, &t.dir.at("brain"));
    for _ in 0..2 {
        t.made_again();
        assert!(t.text("p").is_some() && !t.sees("bob", "p"));
    }
}

/// A file of the same path in another source is another one.
#[test]
fn what_a_save_opens_elsewhere_opens_nothing_here() {
    let mut t = start("moved-opened-elsewhere");
    let other = t.dir.at("other");
    repository(&other);
    edit(&other.join("p.md"), PRIVATE);
    git(&other, &["add", "."]);
    git(&other, &["commit", "-qm", "start"]);
    t.places.push(place("o", &other));
    t.open();
    t.source("o", "");
    t.round("o").unwrap();
    for text in [PRIVATE, OPEN] {
        t.by_hand("p.md", Some(text));
        t.commits();
    }
    let world = "---\nvisibility: world\ntitle: P\n---\nfor everybody\n";
    let base = Base::Bytes(Bytes(PRIVATE.into()));
    let s = save("o1", "p.md", base, Some(world));
    t.save("o", s, Value::Null, &|_| Ok(())).unwrap();
    t.put("s1", "p.md", Some(world));
    t.by_hand("p.md", Some(&format!("{OPEN}and a bonus\n")));
    t.round("s").unwrap();
    assert_eq!(t.state("s1"), State::Held(Held::Conflict));
    for _ in 0..2 {
        assert!(!t.sees("bob", "p"));
        assert!(gets(&t, "bob", "o", "p").contains("for everybody"));
        t.made_again();
    }
}

/// The whole save stays out of Git, so the open page in it does too.
#[test]
fn somebody_hears_that_git_has_another_text_than_an_open_page_saved_with_a_private_one() {
    let mut t = start("moved-saved-together");
    t.by_hand("tea.md", Some("how to make tea\n"));
    t.commits();
    let mut s = t.newer("s1", "p.md", Some(PRIVATE));
    let tea = t.newer("s1", "tea.md", Some("how to make green tea\n"));
    s.files.extend(tea.files);
    t.go(s).unwrap();
    t.commits();
    assert!(t.now("s").unwrap().waits.is_empty());
    t.by_hand("tea.md", Some("how to make black tea\n"));
    t.commits();
    for _ in 0..2 {
        assert!(t.text("tea").unwrap().contains("green"));
        assert!(t.now("s").unwrap().waits["s1"].starts_with("tea.md: "));
        t.made_again();
        t.commits();
    }
}

#[test]
fn a_page_that_got_the_name_of_one_that_moved_is_there_when_the_store_is_made_again() {
    let mut t = with_mine("moved-name-again");
    let mine = t.places[1].root.clone();
    edit(&mine.join("plan.md"), PRIVATE);
    git(&mine, &["add", "."]);
    git(&mine, &["commit", "-qm", "plan"]);
    t.round("mine").unwrap();
    let m = Move {
        by: Caller::member("bob"),
        from: "mine".into(),
        path: "plan.md".into(),
        to: "s".into(),
        new_path: "plan.md".into(),
        opens: false,
        seen: None,
    };
    let mut s = save("m1", "x", Base::Nothing, None);
    s.files.clear();
    t.move_page(&m, s, Value::Null, &|_| Ok(())).unwrap();
    t.round("mine").unwrap();
    let new = save("m2", "plan.md", Base::Nothing, Some("the next\n"));
    t.save("mine", new, Value::Null, &|_| Ok(())).unwrap();
    t.round("mine").unwrap();
    let has = |t: &Test| [("bob", "mine"), ("owner", "s")].map(|(who, s)| gets(t, who, s, "plan"));
    let was = has(&t);
    assert!(
        was[0].contains("the next") && was[1].contains("what he earns"),
        "{was:?}"
    );
    // It dies there, and its store is lost.
    copy(&t.dir.at("brain"), &t.dir.at("died"));
    t.b = None;
    std::fs::remove_dir_all(t.dir.at("brain")).unwrap();
    std::fs::rename(t.dir.at("died"), t.dir.at("brain")).unwrap();
    std::fs::remove_file(t.dir.at("brain/records.redb")).unwrap();
    t.open();
    for (now, was) in has(&t).iter().zip(&was) {
        assert_eq!(now.lines().next(), was.lines().next());
    }
}

#[test]
fn a_page_whose_mark_was_taken_out_by_hand_is_not_opened_by_a_move() {
    let t = with_mine("moved-lost-mark");
    t.by_hand("plan.md", Some(PRIVATE));
    t.commits();
    // The brain hears of this only as the page goes.
    t.by_hand("plan.md", Some(OPEN));
    let m = Move {
        by: Caller::member("owner"),
        from: "s".into(),
        path: "plan.md".into(),
        to: "mine".into(),
        new_path: "plan.md".into(),
        opens: true,
        seen: None,
    };
    let mut s = save("m1", "x", Base::Nothing, None);
    s.files.clear();
    let done = t.move_page(&m, s, Value::Null, &|_| Ok(()));
    assert_eq!(refused(done), "changed_meanwhile");
    assert_eq!(gets(&t, "bob", "mine", "plan"), "no page");
}
