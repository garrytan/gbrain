//! Ways to lose a save, or to let a private or purged text out, that somebody has found by looking for them.

use common::*;
use gbrain_git::{Base, Bytes, File, Save};
use gbrain_records::access::{Access, Caller};
use gbrain_records::beside::Held;
use gbrain_records::rows::{Change, Fact, Source, Withdrawal};
use gbrain_records::store::Error;
use gbrain_sources::{Move, Place, Push, State};
use serde_json::Value;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

mod common;

/// With the real reader.
fn start(name: &str) -> Test {
    let mut t = Test::new(name);
    t.b = None;
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    t
}
/// And a second source in a repository of its own, for one person alone if `private_to` says so.
fn with_other(name: &str, private_to: &str) -> Test {
    let mut t = start(name);
    let other = t.dir.at("other");
    repository(&other);
    t.places.push(place("o", &other));
    t.open();
    t.source("o", private_to);
    t
}
fn new(path: &str, text: &str) -> File {
    File {
        path: path.into(),
        bytes: Some(Bytes(text.into())),
        base: Base::Nothing,
        from: None,
    }
}
fn unread(t: &Test) -> Vec<(String, String)> {
    let v = t.engine().store.snapshot().unwrap();
    let all = v.unchecked().unread("s").unwrap().into_iter();
    all.map(|u| (u.path, u.why)).collect()
}
fn facts(t: &Test, source: &str, slug: &str) -> Vec<String> {
    let v = t.engine().store.snapshot().unwrap();
    let r = v.unchecked();
    let page = r.page_at(source, slug).unwrap().unwrap();
    let all = r.facts_of(page).unwrap().into_iter();
    all.map(|f| r.get::<Fact>(f, 0).unwrap().unwrap().text)
        .collect()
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
/// An earlier program, which couldn't read `title: @home`.
struct Before;
impl gbrain_records::files::Pages for Before {
    fn slug(&self, path: &str) -> Option<String> {
        gbrain_pages::Files.slug(path)
    }
    fn read(
        &self,
        source: &str,
        path: &str,
        bytes: &[u8],
    ) -> Result<Option<gbrain_records::files::Text>, String> {
        if bytes.starts_with(b"---\ntitle: @") {
            return Err("its fields can't be read at line 2".into());
        }
        gbrain_pages::Files.read(source, path, bytes)
    }
}
#[test]
fn a_newer_program_reads_what_the_one_before_could_not() {
    let mut t = start("harms-newer");
    t.options.engine.pages = Some(Arc::new(Before));
    t.open();
    t.by_hand("at.md", Some("---\ntitle: @home\n---\nhome tasks\n"));
    t.by_hand("torn.md", Some("---\ntitle: [a\n---\nhome tasks\n"));
    t.commits();
    assert_eq!((t.text("at"), unread(&t).len()), (None, 2));
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.open();
    t.commits();
    assert!(t.text("at").unwrap().contains("home tasks"));
    assert_eq!(unread(&t)[0].0, "torn.md");
    assert_eq!(unread(&t).len(), 1);
}
const SECRET: &str = "---\nvisibility: private\ntitle: Pay\n---\nsecret words\n";

#[test]
fn a_commit_of_another_machine_with_the_same_id_lands_nothing_here() {
    let foreign = "x\n\nGbrain-Save: daily 0123456789abcdef bob <bob@example.com>";
    for lost in [false, true] {
        let mut t = Test::new(&format!("harms-id-{lost}"));
        t.put("daily", "today.md", Some("only here\n"));
        git(&t.repo(), &["commit", "-q", "--allow-empty", "-m", foreign]);
        if lost {
            t.made_again();
        }
        t.commits();
        assert_eq!(t.in_git("today.md").unwrap(), "only here\n");
        assert!(matches!(t.state("daily"), State::InGit { .. }));
        // Nor does it change what is known of one that has landed.
        let was = t.state("daily");
        git(&t.repo(), &["commit", "-q", "--allow-empty", "-m", foreign]);
        t.commits();
        assert_eq!(t.state("daily"), was);
        assert_eq!(t.text("today").unwrap(), "only here\n");
    }
    // A purge too.
    let t = Test::new("harms-id-purge");
    let purge = t.newer("daily", "a.md", None);
    t.purge("s", purge, Value::Null, &|_| Ok(())).unwrap();
    git(&t.repo(), &["commit", "-q", "--allow-empty", "-m", foreign]);
    t.commits();
    assert_eq!(t.in_git("a.md"), None);
}

#[test]
fn a_file_that_says_its_private_stays_out_of_git_whatever_its_name_is() {
    let mut t = start("harms-names");
    let paths = [
        "Pay [draft].md",
        "README.md",
        "Pay.MD",
        "build/pay.md",
        "pay.txt",
        ".notes/pay.md",
    ];
    for path in paths {
        t.put(&format!("s-{}", path.len()), path, Some(SECRET));
        t.commits();
        assert_eq!(t.state(&format!("s-{}", path.len())), State::Private);
    }
    // What isn't sure is refused, and other files with a line across the page go as they are.
    let odd = t.newer(
        "o1",
        "x.txt",
        Some("---\nvisibility: Private\n---\nsecret words\n"),
    );
    assert!(refused(t.go(odd)).starts_with("unreadable"));
    let odd = t.newer(
        "o1",
        "x.txt",
        Some("---\nvisibility: private\nsecret words\n"),
    );
    assert!(refused(t.go(odd)).starts_with("unreadable"));
    for (id, path, text) in [
        ("w1", "ci.yml", "---\non: push\njobs: {}\n"),
        ("w2", "two.yml", "---\na: [1\n---\nb: 2\n"),
        (
            "w3",
            "plain.txt",
            "visibility: private is how one says it\n",
        ),
    ] {
        t.put(id, path, Some(text));
        t.commits();
        assert_eq!(t.in_git(path).unwrap(), text);
    }
    t.same_again();
    // It goes on being private until somebody opens it.
    let bare = t.newer("s2", "pay.txt", Some("secret words\n"));
    assert!(refused(t.go(bare)).starts_with("mark_missing"));
    t.put("s3", "pay.txt", None);
    let again = t.newer("s4", "pay.txt", Some("no secret\n"));
    assert!(refused(t.go(again)).starts_with("name_taken"));
    let open = "---\nvisibility: world\n---\nfor all\n";
    t.put("s5", "README.md", Some(open));
    t.commits();
    assert_eq!(t.in_git("README.md").unwrap(), open);
    assert!(!t.history().contains("secret words"));
}

#[test]
fn a_private_fact_gets_into_no_repository_that_others_have() {
    let mut t = start("harms-fact");
    let had = table(&[("Has a cat", "private"), ("Likes tea", "world")]);
    // A person has put one there himself. That one can stay, and be struck out.
    t.by_hand("alice.md", Some(&had));
    t.commits();
    let more = had.replace("| Likes tea |", "| Likes green tea |");
    t.put("s1", "alice.md", Some(&more));
    let struck = more.replace("| Has a cat |", "| ~~Has a cat~~ |");
    t.put("s2", "alice.md", Some(&struck));
    t.commits();
    assert_eq!(t.in_git("alice.md").unwrap(), struck);

    let secret = table(&[("Is ill", "private")]);
    let cut_short = secret.replace(" high |  |  | chat |  |", "");
    let no_end = secret.replace("<!--- gbrain:facts:end -->", "");
    let odd = secret.replace("| private |", "| secret |");
    for text in [&secret, &cut_short, &no_end, &odd] {
        for path in ["alice.md", "new.md"] {
            let s = t.newer("s3", path, Some(text));
            let why = refused(t.go(s));
            let is = text == &no_end && !why.starts_with("private_fact");
            assert!(why.starts_with("private_fact") || is, "{text} {why}");
        }
    }
    // On a page that is private it's fine, until that one is opened.
    let marked = format!("---\nvisibility: private\n---\n{secret}");
    t.put("s4", "diary.md", Some(&marked));
    let open = t.newer(
        "s5",
        "diary.md",
        Some(&marked.replace("private\n", "world\n")),
    );
    assert!(refused(t.go(open)).starts_with("private_fact"));
    t.commits();
    assert!(!t.history().contains("Is ill"));
    assert_eq!(facts(&t, "s", "diary"), ["Is ill"]);
    t.same_again();

    // A source that is for one person alone takes it.
    let t = with_other("harms-fact-own", "alice");
    let s = save("p1", "alice.md", Base::Nothing, Some(&secret));
    t.save("o", s, Value::Null, &|_| Ok(())).unwrap();
    t.round("o").unwrap();
    assert!(matches!(t.state("p1"), State::InGit { .. }));
}

#[test]
fn a_withdrawal_tells_no_repository_what_only_private_pages_say() {
    let mut t = start("harms-withdrawal");
    t.put(
        "s1",
        "secret/project.md",
        Some(&format!(
            "{SECRET}{}",
            table(&[("Starts in June", "world")])
        )),
    );
    let mut hidden = vec![
        // About a private page, and one that nobody knows the page of.
        Withdrawal::of(
            "s",
            "world",
            "secret/project",
            "Starts in May",
            "2026-01-01",
        ),
        Withdrawal::of("s", "private", "alice", "Earns a lot", "2026-01-01"),
        // Only a private page says so, though it's about everything.
        Withdrawal::of("s", "world", "*", "Starts in June", "2026-01-01"),
    ];
    // With an open page. That one goes to Git.
    for (n, w) in hidden.iter().enumerate() {
        let mut s = t.newer(&format!("w{n}"), &format!("open{n}.md"), Some("Hello.\n"));
        s.files.push(new(&w.path(), &w.text()));
        let known = t.go(s.clone()).unwrap();
        assert_eq!(known.state, State::Waiting(None));
        // Asked again, it's the same.
        t.go(s).unwrap();
    }
    // And alone.
    let alone = Withdrawal::of("s", "private", "alice", "Owes money", "2026-01-01");
    t.go(save(
        "w9",
        &alone.path(),
        Base::Nothing,
        Some(&alone.text()),
    ))
    .unwrap();
    hidden.push(alone);
    for made_again in [false, true] {
        if made_again {
            t.made_again();
        }
        t.commits();
        for n in 0..3 {
            assert_eq!(t.in_git(&format!("open{n}.md")).unwrap(), "Hello.\n");
        }
        assert_eq!(t.state("w0:private"), State::Private);
        assert_eq!(t.state("w9"), State::Private);
        let v = t.engine().store.snapshot().unwrap();
        for w in &hidden {
            assert!(!t.history().contains(&w.path()), "{w:?}");
            assert!(v.unchecked().is_withdrawn_in_file(w).unwrap());
        }
        assert!(facts(&t, "s", "secret/project").is_empty());
    }

    // Its page has another name by now, or is deleted.
    let page = t.file("s", "secret/project.md").unwrap().bytes.unwrap();
    let page = String::from_utf8(page).unwrap();
    let mut s = t.newer("m1", "secret/project.md", Some(&page));
    s.files[0].from = Some("secret/project.md".into());
    s.files[0].path = "secret/plan.md".into();
    t.go(s).unwrap();
    for (n, slug) in ["secret/project", "secret/plan"].into_iter().enumerate() {
        if n == 1 {
            t.put("m2", "secret/plan.md", None);
        }
        for made_again in [false, true] {
            if made_again {
                t.made_again();
            }
            let what = format!("Starts in {n} {made_again}");
            let w = Withdrawal::of("s", "world", slug, &what, "2026-01-01");
            let id = format!("gone-{n}-{made_again}");
            t.go(save(&id, &w.path(), Base::Nothing, Some(&w.text())))
                .unwrap();
            t.commits();
            assert_eq!(t.state(&id), State::Private);
            assert!(!t.history().contains(&w.path()), "{w:?}");
        }
    }

    // Git has the private fact already, from before. Then every copy has to hear that it's withdrawn.
    t.by_hand("bob.md", Some(&table(&[("Has a cat", "private")])));
    t.commits();
    let w = Withdrawal::of("s", "private", "bob", "Has a cat", "2026-01-01");
    let mut s = t.newer("b1", "bob.md", Some(&table(&[])));
    s.files.push(new(&w.path(), &w.text()));
    t.go(s).unwrap();
    t.commits();
    assert_eq!(t.in_git(&w.path()).unwrap(), w.text());
}

#[test]
fn a_page_that_leaves_a_private_source_open_leaves_its_private_withdrawals_behind() {
    let t = with_other("harms-left", "alice");
    let w = Withdrawal::of("o", "private", "plan", "Is ill", "2026-01-01");
    let mut s = save("s1", "plan.md", Base::Nothing, Some("For all.\n"));
    s.files.push(new(&w.path(), &w.text()));
    t.save("o", s, Value::Null, &|_| Ok(())).unwrap();
    t.round("o").unwrap();
    t.move_page(
        &to("o", "s", "plan.md", Caller::member("alice"), true),
        empty("m1"),
        Value::Null,
        &|_| Ok(()),
    )
    .unwrap();
    t.commits();
    assert_eq!(t.in_git("plan.md").unwrap(), "For all.\n");
    assert!(!t.history().contains(&w.path()));
    let v = t.engine().store.snapshot().unwrap();
    let there = Withdrawal {
        source: "s".into(),
        ..w
    };
    assert!(v.unchecked().is_withdrawn_in_file(&there).unwrap());
}
fn to(from: &str, to: &str, path: &str, by: Caller, opens: bool) -> Move {
    Move {
        by,
        from: from.into(),
        path: path.into(),
        to: to.into(),
        new_path: path.into(),
        opens,
        seen: None,
    }
}
fn empty(id: &str) -> Save {
    let mut s = save(id, "x", Base::Nothing, None);
    s.files.clear();
    s
}

#[test]
fn nobody_moves_a_page_that_he_may_not_read() {
    let t = with_other("harms-move", "bob");
    t.put("s1", "pay.md", Some(SECRET));
    let go = |who: &str, path: &str| {
        let m = to("s", "o", path, Caller::member(who), false);
        t.move_page(&m, empty("m1"), Value::Null, &|_| Ok(()))
    };
    let none = refused(go("bob", "none.md")).replace("none", "pay");
    assert_eq!(refused(go("bob", "pay.md")), none);
    assert!(none.starts_with("no_such_page"));
    assert!(t.sees("owner", "pay"));
    go("owner", "pay.md").unwrap();
}

#[test]
fn whoever_may_not_save_learns_nothing() {
    let t = with_other("harms-check", "bob");
    t.put("s1", "pay.md", Some(SECRET));
    let no = |_: &Access| Err(Error::Refused("may_not".into()));
    for path in ["pay.md", "none.md"] {
        let s = || save("x", path, Base::Nothing, Some(SECRET));
        assert_eq!(refused(t.save("s", s(), Value::Null, &no)), "may_not");
        assert_eq!(refused(t.purge("s", s(), Value::Null, &no)), "may_not");
        let m = to("s", "o", path, Caller::local(), false);
        assert_eq!(
            refused(t.move_page(&m, empty("m"), Value::Null, &no)),
            "may_not"
        );
    }
}

#[test]
fn a_private_source_in_a_repository_that_others_have_takes_nothing() {
    let mut t = start("harms-shared");
    let inner = t.repo().join("mine");
    std::fs::create_dir_all(&inner).unwrap();
    t.b = None;
    t.places.push(place("mine", &inner));
    t.open();
    // It's private only after the save.
    let s = |id: &str| {
        save(
            id,
            &format!("{id}.md"),
            Base::Nothing,
            Some("secret words\n"),
        )
    };
    t.save("mine", s("s1"), Value::Null, &|_| Ok(())).unwrap();
    t.source("mine", "alice");
    let no = t.save("mine", s("s2"), Value::Null, &|_| Ok(()));
    assert!(refused(no).starts_with("repository_shared"));
    t.round("mine").unwrap();
    assert!(
        matches!(t.state("s1"), State::Waiting(Some(why)) if why.starts_with("repository_shared"))
    );
    // The other one goes on.
    t.put("s3", "c.md", Some("c\n"));
    t.commits();
    assert!(t.in_git("c.md").is_some() && !t.history().contains("secret words"));
    // Two of the same person can share.
    t.commit(&Change::PutSource(Source {
        id: "s".into(),
        private_to: "alice".into(),
        ..Source::default()
    }));
    t.round("mine").unwrap();
    assert!(matches!(t.state("s1"), State::InGit { .. }));
}

#[test]
fn a_private_save_that_got_into_git_is_known_to_be_there_once_the_source_is_open() {
    let mut t = with_other("harms-opened", "alice");
    let dies = Arc::new(AtomicBool::new(true));
    let d = dies.clone();
    t.options.step = Arc::new(move |s| assert!(!(s == "the index is free" && d.load(SeqCst))));
    t.open();
    let s = save("s1", "pay.md", Base::Nothing, Some(SECRET));
    t.save("o", s, Value::Null, &|_| Ok(())).unwrap();
    assert!(catch_unwind(AssertUnwindSafe(|| t.round("o"))).is_err());
    dies.store(false, SeqCst);
    t.open();
    t.commit(&Change::OpenPrivateSource { source: "o".into() });
    t.round("o").unwrap();
    assert!(matches!(t.state("s1"), State::InGit { .. }));
}

#[test]
fn no_version_of_a_purged_page_comes_back() {
    for lost in [false, true] {
        let mut t = start(&format!("harms-versions-{lost}"));
        t.by_hand("old.md", Some("The very first words.\n"));
        t.by_hand(
            "old.md",
            Some("The very first words, and more of them in a second line.\n"),
        );
        git(&t.repo(), &["mv", "old.md", "p.md"]);
        t.by_hand(
            "p.md",
            Some("The very first words, and more of them in a second line.\n"),
        );
        t.by_hand("p.md", Some("The last words.\n"));
        let all = git(&t.repo(), &["log", "--format=%H", "--", "old.md", "p.md"]);
        let all: Vec<String> = all.lines().map(Into::into).collect();
        assert_eq!(all.len(), 4);
        t.commits();
        if lost {
            t.made_again();
        }
        t.purge("s", t.newer("p1", "p.md", None), Value::Null, &|_| Ok(()))
            .unwrap();
        t.commits();
        for made_again in [false, true] {
            if made_again {
                t.made_again();
            }
            for (commit, was) in all.iter().zip(["p.md", "p.md", "old.md", "old.md"]) {
                let text = git(&t.repo(), &["show", &format!("{commit}:{was}")]);
                for path in ["p.md", "old.md"] {
                    t.by_hand(path, Some(&text));
                    t.commits();
                    assert_eq!(
                        t.text(path.strip_suffix(".md").unwrap()),
                        None,
                        "{path} {text}"
                    );
                    // Somebody hears of it.
                    let why = unread(&t);
                    assert_eq!(why, [(path.to_string(), "its text was purged here".into())]);
                    t.by_hand(path, None);
                    t.commits();
                    assert!(unread(&t).is_empty());
                }
            }
        }
    }
}

/// One that no round has seen, and one from under a name that Git doesn't connect with the page, because the text was new too.
#[test]
fn a_version_that_the_store_never_had_stays_purged_too() {
    const FIRST: &str = "---\ntitle: Alice\n---\nThe very first words, of which nothing is left.\n";
    const NEXT: &str = "Something else altogether, in other words.\n";
    for how in ["not seen", "renamed", "renamed and deleted"] {
        let mut t = start(&format!("harms-unseen-{}", how.len()));
        t.put("s1", "Al Ice.md", Some(FIRST));
        t.commits();
        if how == "not seen" {
            t.by_hand("Al Ice.md", Some("In between.\n"));
            t.by_hand("Al Ice.md", Some(NEXT));
        } else {
            let mut s = t.newer("s2", "Al Ice.md", Some(NEXT));
            s.files[0].from = Some("Al Ice.md".into());
            s.files[0].path = "jones.md".into();
            t.go(s).unwrap();
            t.commits();
            t.made_again();
        }
        let path = if how == "not seen" {
            "Al Ice.md"
        } else {
            "jones.md"
        };
        let mut p = t.newer("p1", path, None);
        if how == "not seen" {
            p.files[0].base = Base::Bytes(Bytes(NEXT.into()));
        }
        if how == "renamed and deleted" {
            t.put("d1", path, None);
            t.commits();
            p = t.newer("p1", path, None);
        }
        t.purge("s", p, Value::Null, &|_| Ok(())).unwrap();
        t.commits();
        // Whoever has the name now keeps it.
        t.by_hand("other.md", Some("Another page.\n"));
        for text in [FIRST, "In between.\n", NEXT] {
            if text == "In between.\n" && how != "not seen" {
                continue;
            }
            for path in [path, "Al Ice.md"] {
                t.by_hand(path, Some(text));
                for made_again in [false, true] {
                    if made_again {
                        t.made_again();
                    }
                    t.commits();
                    let slug = gbrain_pages::slug(path);
                    assert_eq!(t.text(&slug), None, "{how} {path} {text}");
                    assert_eq!(unread(&t).len(), 1);
                }
                t.by_hand(path, None);
                t.commits();
            }
        }
        assert_eq!(t.text("other").as_deref(), Some("Another page."));
    }
}

#[test]
fn a_name_that_a_private_page_had_stays_private_after_it_left() {
    let mut t = with_other("harms-left-its-name", "owner");
    t.put("s1", "pay.md", Some(SECRET));
    let m = to("s", "o", "pay.md", Caller::local(), false);
    t.move_page(&m, empty("m1"), Value::Null, &|_| Ok(()))
        .unwrap();
    for _ in 0..2 {
        t.by_hand("pay.md", Some("secret words\n"));
        t.commits();
        assert!(!t.sees("bob", "pay"));
        t.by_hand("pay.md", None);
        t.commits();
        t.made_again();
    }
}

/// Whoever mends a table that couldn't be read says nothing that Git doesn't have.
#[test]
fn a_broken_table_with_a_private_fact_can_be_mended() {
    let t = start("harms-mended");
    let whole = table(&[("Has a cat", "private")]);
    t.by_hand(
        "alice.md",
        Some(&whole.replace(" high |  |  | chat |  |", "")),
    );
    t.commits();
    t.put("s1", "alice.md", Some(&whole));
    t.commits();
    assert_eq!(facts(&t, "s", "alice"), ["Has a cat"]);
}

#[test]
fn a_file_whose_name_another_page_had_is_a_page_once_that_one_is_gone() {
    for how in ["purge", "move", "delete"] {
        let t = with_other(&format!("harms-freed-{how}"), "owner");
        t.put(
            "s1",
            "Plan.md",
            Some(if how == "delete" { "Mine.\n" } else { SECRET }),
        );
        t.by_hand("plan.md", Some("Everybody's.\n"));
        t.commits();
        assert_eq!(unread(&t).len(), 1);
        match how {
            "purge" => t
                .purge(
                    "s",
                    t.newer("p1", "Plan.md", None),
                    Value::Null,
                    &|_| Ok(()),
                )
                .unwrap(),
            "move" => t
                .move_page(
                    &to("s", "o", "Plan.md", Caller::local(), false),
                    empty("m1"),
                    Value::Null,
                    &|_| Ok(()),
                )
                .unwrap(),
            _ => t.put("d1", "Plan.md", None),
        };
        t.commits();
        t.commits();
        assert_eq!(
            (t.text("plan").as_deref(), unread(&t).len()),
            (Some("Everybody's."), 0),
            "{how}"
        );
        assert!(t.sees("bob", "plan"), "{how}");
    }
}

#[test]
fn a_page_that_waits_keeps_its_name_when_the_store_is_made_again() {
    let mut t = start("harms-name");
    t.put("s1", "plan.md", Some(SECRET));
    t.by_hand("Plan.md", Some("His.\n"));
    t.commits();
    assert_eq!(unread(&t)[0].0, "Plan.md");
    t.same_again();
    assert!(t.sees("owner", "plan") && !t.sees("bob", "plan"));
    assert_eq!(unread(&t)[0].0, "Plan.md");
}

#[test]
fn names_that_arent_utf8_are_noted_and_stop_nothing() {
    use std::os::unix::ffi::OsStrExt;
    let mut t = start("harms-odd");
    let names = [b"caf\xe9.md", b"caf\xe8.md"];
    let odd = names.map(|b| t.repo().join(std::ffi::OsStr::from_bytes(b)));
    // A Mac's disk refuses such names. Git has them there too, from somebody else's commit.
    let on_disk = odd.each_ref().map(|at| std::fs::write(at, "old\n").is_ok());
    assert!(cfg!(target_os = "macos") || on_disk == [true, true]);
    std::fs::write(t.repo().join("old.md"), "old\n").unwrap();
    let blob = git(&t.repo(), &["hash-object", "-w", "old.md"]);
    std::fs::remove_file(t.repo().join("old.md")).unwrap();
    let mut add = std::process::Command::new("git")
        .current_dir(t.repo())
        .args(["update-index", "-z", "--index-info"])
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    for name in names {
        let line = [format!("100644 {}\t", blob.trim()).as_bytes(), name, b"\0"].concat();
        std::io::Write::write_all(add.stdin.as_mut().unwrap(), &line).unwrap();
    }
    assert!(add.wait().unwrap().success());
    git(&t.repo(), &["commit", "-qm", "old names"]);
    t.put("s1", "new.md", Some("new\n"));
    t.commits();
    for made_again in [false, true] {
        if made_again {
            t.made_again();
        }
        assert_eq!(t.in_git("new.md").unwrap(), "new\n");
        assert_eq!(unread(&t).len(), 1);
    }
    for at in odd.iter().filter(|_| on_disk[0]) {
        std::fs::remove_file(at).unwrap();
    }
    git(&t.repo(), &["commit", "-qam", "gone"]);
    t.commits();
    assert!(unread(&t).is_empty());
}

#[test]
fn a_mark_that_a_commit_drops_is_reported() {
    let t = start("harms-dropped");
    t.by_hand("p.md", Some(SECRET));
    t.commits();
    t.by_hand("p.md", Some("secret words\n"));
    t.commits();
    assert!(!t.sees("bob", "p"));
    assert!(
        unread(&t)[0].1.contains("stays private"),
        "{:?}",
        unread(&t)
    );
    t.by_hand("p.md", Some(SECRET));
    t.commits();
    assert!(unread(&t).is_empty());
}

#[test]
fn a_save_whose_commit_is_taken_out_of_the_branch_isnt_called_in_git() {
    let t = Test::new("harms-reset");
    t.put("s1", "a.md", Some("saved words\n"));
    t.commits();
    git(&t.repo(), &["reset", "-q", "--hard", "HEAD~1"]);
    t.commits();
    assert!(matches!(t.state("s1"), State::TakenOut { .. }));
    // Its commit is made anew, as `git commit --amend` and a rebase do.
    t.put("s2", "a.md", Some("other words\n"));
    t.commits();
    git(
        &t.repo(),
        &[
            "commit",
            "-q",
            "--amend",
            "--no-edit",
            "--date=2020-01-01T00:00:00Z",
        ],
    );
    t.commits();
    assert!(matches!(t.state("s2"), State::InGit { .. }));
}

#[test]
fn two_files_with_one_text_that_an_old_editor_puts_back_are_both_kept() {
    let t = Test::new("harms-both");
    for path in ["x.md", "y.md"] {
        t.by_hand(path, Some(&format!("old {path}\n\nend\n")));
    }
    t.commits();
    for path in ["x.md", "y.md"] {
        t.put(path, path, Some("same\n"));
    }
    t.commits();
    for path in ["x.md", "y.md"] {
        edit(&t.repo().join(path), &format!("old {path}\n\nend\n"));
    }
    git(&t.repo(), &["commit", "-qam", "both"]);
    t.commits();
    assert_eq!(t.held("s").len(), 2);
}

#[test]
fn a_withdrawn_claim_stays_away_from_a_page_with_a_new_name_in_every_copy() {
    let mut t = start("harms-renamed");
    let text = table(&[("Looks for a new job", "world")]);
    t.by_hand("alice.md", Some(&text));
    t.commits();
    let w = Withdrawal::of("s", "world", "alice", "Looks for a new job", "2026-01-01");
    t.put("w1", &w.path(), Some(&w.text()));
    let mut s = t.newer("s1", "alice.md", Some(&text));
    s.files[0].from = Some("alice.md".into());
    s.files[0].path = "people/alice.md".into();
    t.go(s).unwrap();
    t.commits();
    assert!(facts(&t, "s", "people/alice").is_empty());
    // One that has only what is in Git.
    t.b = None;
    std::fs::remove_dir_all(t.dir.at("brain")).unwrap();
    t.open();
    assert!(facts(&t, "s", "people/alice").is_empty());
}

/// Its folder is kept out of Git, and the file of a withdrawal names the page.
#[test]
fn git_does_not_hear_the_new_name_of_a_page_that_stays_here_from_a_withdrawal() {
    for git_has_it in [true, false] {
        let mut t = start(&format!("harms-renamed-here-{git_has_it}"));
        let text = table(&[("Looks for a new job", "world")]);
        let names = || edit(&t.repo().join("gbrain.yml"), "storage:\n  db_only:\n    - raw/\n");
        if git_has_it {
            t.by_hand("raw/alice.md", Some(&text));
            t.commits();
            names();
        } else {
            names();
            t.put("s0", "raw/alice.md", Some(&text));
        }
        let w = Withdrawal::of("s", "world", "raw/alice", "Looks for a new job", "2026-01-01");
        t.put("w1", &w.path(), Some(&w.text()));
        t.commits();
        t.go(renamed(&t, "s1", "raw/alice.md", "raw/hidden-name.md", &text)).unwrap();
        for _ in 0..2 {
            t.commits();
            assert!(facts(&t, "s", "raw/hidden-name").is_empty());
            let all = git(&t.repo(), &["log", "-p", "--all"]);
            assert!(!all.contains("hidden-name"), "{all}");
            t.made_again();
        }
    }
}

#[test]
fn a_push_that_is_on_sends_no_private_text() {
    let mut t = start("harms-push");
    let bare = t.dir.at("bare");
    git(
        &t.repo(),
        &["clone", "-q", "--bare", ".", bare.to_str().unwrap()],
    );
    git(
        &t.repo(),
        &["remote", "add", "origin", bare.to_str().unwrap()],
    );
    git(&t.repo(), &["push", "-q", "-u", "origin", "main"]);
    t.places = vec![Place {
        push: Push::Usual,
        ..place("s", &t.repo())
    }];
    t.open();
    t.put("s1", "Pay [draft].md", Some(SECRET));
    let w = Withdrawal::of("s", "private", "alice", "Is ill", "2026-01-01");
    let mut s = t.newer("s2", "open.md", Some("Hello.\n"));
    s.files.push(new(&w.path(), &w.text()));
    t.go(s).unwrap();
    t.commits();
    t.push("s").unwrap();
    let there = git(&bare, &["log", "-p", "--all"]);
    assert!(
        there.contains("Hello.") && !there.contains("secret words") && !there.contains(&w.path())
    );
}

/// `git rebase` reads where the branch is, then a save is committed, and then it puts the branch back to where it was.
fn is_put_back_by(name: &str, git_does: impl Fn(&Test, &str, &str)) {
    let mut t = start(name);
    t.by_hand("secret.md", Some("nobody may see this\n"));
    t.commits();
    let head = |t: &Test| git(&t.repo(), &["rev-parse", "main"]).trim().to_string();
    let before = head(&t);
    t.put("s1", "a.md", Some("text a\n\nmore\n\nend a\n"));
    t.put("s2", "new.md", Some("a new one\n"));
    t.put("s3", "b.md", None);
    let s = t.newer("p1", "secret.md", None);
    t.purge("s", s, Value::Null, &|_| Ok(())).unwrap();
    t.commits();
    let after = head(&t);
    git_does(&t, &before, &after);
    assert_eq!(head(&t), before);
    t.commits();
    for _ in 0..2 {
        let held = t.held("s");
        assert_eq!((held.len(), held[0].state.code()), (1, "undone"));
        let files = &held[0].save.as_ref().unwrap().files;
        let said = |path: &str| {
            let f = files.iter().find(|f| f.path == path).unwrap();
            f.bytes
                .as_ref()
                .map(|b| String::from_utf8_lossy(&b.0).into_owned())
        };
        assert_eq!(said("a.md").as_deref(), Some("text a\n\nmore\n\nend a\n"));
        assert_eq!(said("new.md").as_deref(), Some("a new one\n"));
        assert_eq!((said("b.md"), files.len()), (None, 3));
        assert!(t.text("secret").is_none() && t.in_git("secret.md").is_none());
        assert_eq!(t.text("a").as_deref(), Some("text a\n\nend a"));
        t.made_again();
        t.commits();
    }
}
#[test]
fn a_rebase_that_is_given_up_loses_no_save_from_after_it_began() {
    is_put_back_by("given-up", |t, before, after| {
        let repo = t.repo();
        let sets = |to: &str| git(&repo, &["update-ref", "refs/heads/main", to]);
        // He is there before the save.
        sets(before);
        git(&repo, &["reset", "-q", "--hard"]);
        git(&repo, &["switch", "-qc", "his", "HEAD~1"]);
        edit(&repo.join("secret.md"), "other\n");
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "his"]);
        git(&repo, &["switch", "-q", "main"]);
        let done = std::process::Command::new("git")
            .current_dir(&repo)
            .args([
                "-c",
                "user.name=p",
                "-c",
                "user.email=p@example.com",
                "rebase",
                "-q",
                "his",
            ])
            .output();
        assert!(!done.unwrap().status.success());
        sets(after);
        git(&repo, &["rebase", "--abort"]);
    });
}
#[test]
fn a_reset_to_where_the_branch_is_loses_no_save_that_it_did_not_see() {
    is_put_back_by("moved-to-head", |t, before, _| {
        let repo = t.repo();
        let why = "reset: moving to HEAD";
        git(&repo, &["update-ref", "-m", why, "refs/heads/main", before]);
        git(&repo, &["reset", "-q", "--hard"]);
    });
}

#[test]
fn a_held_save_stays_held_when_the_store_is_made_again() {
    let mut t = Test::new("held-again");
    let old = t.in_git("a.md").unwrap();
    let s = t.newer("s1", "a.md", Some("hers\n\nend a\n"));
    t.by_hand("a.md", Some("his\n\nend a\n"));
    t.go(s).unwrap();
    t.commits();
    assert_eq!(t.state("s1").code(), "conflict");
    // It would fit again by now, and nobody has settled it.
    t.by_hand("a.md", Some(&old));
    t.commits();
    for _ in 0..2 {
        assert_eq!(t.state("s1").code(), "conflict");
        assert_eq!(t.in_git("a.md").as_ref(), Some(&old));
        t.made_again();
        t.commits();
    }
}

#[test]
fn a_file_that_is_no_page_can_say_that_it_is_private() {
    let t = start("no-page");
    let odd = "---\nvisibility: private\ntitle: [\n---\nwhat he earns\n";
    t.by_hand("odd.md", Some(odd));
    t.commits();
    assert!(t.text("odd").is_none());
    let bare = t.newer("s1", "odd.md", Some("---\ntitle: O\n---\nwhat he earns\n"));
    assert!(refused(t.go(bare)).starts_with("mark_missing"));
}

/// His editor still had the text from before the save, and his `git commit --amend` keeps the save's line in the message.
#[test]
fn what_an_amended_commit_says_no_more_is_kept() {
    let t = Test::new("amended");
    let old = t.in_git("a.md").unwrap();
    t.put("s1", "a.md", Some("text a\n\nmore\n\nend a\n"));
    t.commits();
    edit(&t.repo().join("a.md"), &format!("{old}his\n"));
    git(&t.repo(), &["commit", "-qa", "--amend", "--no-edit"]);
    t.commits();
    let head = git(&t.repo(), &["rev-parse", "main"]).trim().to_string();
    assert!(matches!(t.state("s1"), State::InGit { commit, .. } if commit == head));
    let held = t.held("s");
    assert_eq!((held.len(), held[0].state.code()), (1, "undone"));
    let said = &held[0].save.as_ref().unwrap().files[0].bytes;
    assert_eq!(*said, Some(Bytes(b"text a\n\nmore\n\nend a\n".to_vec())));
}

/// A branch from before `git commit --amend` has the save too, in the commit that was replaced.
#[test]
fn a_save_that_two_commits_have_is_known_by_the_one_that_the_branch_has() {
    let t = Test::new("in-two");
    let repo = t.repo();
    t.put("s1", "a.md", Some("text a\n\nmore\n\nend a\n"));
    t.commits();
    git(&repo, &["branch", "first"]);
    git(
        &repo,
        &[
            "commit",
            "-q",
            "--amend",
            "--allow-empty",
            "-m",
            "x\n\nmore about it",
            "--trailer",
            &trailer(&repo),
        ],
    );
    t.commits();
    git(&repo, &["merge", "-q", "--no-edit", "first"]);
    t.commits();
    git(&repo, &["reset", "-q", "--hard", "HEAD^"]);
    t.commits();
    let head = git(&repo, &["rev-parse", "main"]).trim().to_string();
    assert!(matches!(t.state("s1"), State::InGit { commit, .. } if commit == head));
}
/// The line that says which save the last commit has.
fn trailer(repo: &std::path::Path) -> String {
    git(repo, &["log", "-1", "--format=%(trailers:only,unfold)"])
        .trim()
        .into()
}

#[test]
fn a_held_save_is_still_there_once_its_page_was_private_and_is_open_again() {
    let mut t = start("harms-held-opened");
    t.by_hand("a.md", Some("---\ntitle: A\n---\none\n"));
    t.commits();
    t.put("s1", "a.md", Some("---\ntitle: A\n---\nsaved\n"));
    t.by_hand("a.md", Some("---\ntitle: A\n---\nby hand\n"));
    t.commits();
    let is_held = |t: &Test| {
        assert_eq!(t.state("s1"), State::Held(Held::Conflict));
        let held = t.held("s");
        let said = held[0].save.as_ref().unwrap().files[0].bytes.as_ref();
        assert!(String::from_utf8_lossy(&said.unwrap().0).contains("saved"));
        assert_eq!(held.len(), 1);
    };
    is_held(&t);
    t.put(
        "s2",
        "a.md",
        Some("---\nvisibility: private\ntitle: A\n---\nmine\n"),
    );
    is_held(&t);
    t.made_again();
    is_held(&t);
    t.put(
        "s3",
        "a.md",
        Some("---\nvisibility: world\ntitle: A\n---\nopen\n"),
    );
    is_held(&t);
    // And nothing holds up what comes after it.
    t.commits();
    assert!(matches!(t.state("s3"), State::InGit { .. }));
    assert!(t.in_git("a.md").unwrap().contains("open"));
    t.made_again();
    is_held(&t);
    assert!(t.sees("bob", "a") && !t.history().contains("mine"));
}

/// Each time something else is put back, and each is kept.
#[test]
fn whoever_goes_to_the_same_commit_twice_stops_nothing() {
    let mut t = start("harms-to-and-fro");
    let text = |n: &str| format!("one\n\ntwo\n\n{n}\n");
    t.by_hand("a.md", Some(&text("three")));
    t.commits();
    t.put("s1", "a.md", Some(&text("saved")));
    t.commits();
    let saved = git(&t.repo(), &["rev-parse", "HEAD"]);
    t.by_hand("a.md", Some(&text("three")));
    let back = git(&t.repo(), &["rev-parse", "HEAD"]);
    t.commits();
    assert_eq!(t.held("s").len(), 1);
    git(&t.repo(), &["reset", "-q", "--hard", saved.trim()]);
    t.commits();
    t.by_hand("a.md", Some(&format!("{}by hand\n", text("saved"))));
    t.commits();
    git(&t.repo(), &["reset", "-q", "--hard", back.trim()]);
    t.commits();
    assert_eq!(t.now("s").unwrap().trouble, None);
    t.put("s2", "b.md", Some("goes on\n"));
    t.commits();
    assert!(matches!(t.state("s2"), State::InGit { .. }));
    assert_eq!(t.held("s").len(), 2);
    t.made_again();
    assert_eq!(t.held("s").len(), 2);
}

/// Two sources in folders of one repository, `x` and `y`, both with a `notes.md` that a save has changed. What people wrote there last is `saved x` and
/// `saved y`, and the repository was at the first commit before that.
fn two_in_one(name: &str) -> (Test, String, String) {
    let mut t = start(name);
    for source in ["x", "y"] {
        t.by_hand(
            &format!("{source}/notes.md"),
            Some(&format!("{source} was\n")),
        );
    }
    t.places = ["x", "y"].map(|s| place(s, &t.repo().join(s))).into();
    t.open();
    let head = |t: &Test| git(&t.repo(), &["rev-parse", "main"]).trim().to_string();
    for source in ["x", "y"] {
        t.source(source, "");
        t.round(source).unwrap();
    }
    let before = head(&t);
    for source in ["x", "y"] {
        let base = t.file(source, "notes.md").unwrap().base;
        let text = format!("saved {source}\n");
        let s = save(&format!("s-{source}"), "notes.md", base, Some(&text));
        t.save(source, s, Value::Null, &|_| Ok(())).unwrap();
        t.round(source).unwrap();
    }
    both(&t);
    let after = head(&t);
    (t, before, after)
}
fn both(t: &Test) {
    for source in ["x", "y"] {
        t.round(source).unwrap();
        assert_eq!(t.now(source).unwrap().trouble, None);
    }
}
fn kept(t: &Test, source: &str) -> Vec<String> {
    let all = t.held(source).into_iter();
    all.map(|k| {
        assert_eq!((k.state.code(), k.source.as_str()), ("undone", source));
        let f = &k.save.unwrap().files[0];
        String::from_utf8(f.bytes.clone().unwrap().0).unwrap()
    })
    .collect()
}
/// As `git rebase --abort` and `git stash` do it.
fn puts_back(t: &Test, to: &str) {
    let why = "reset: moving to HEAD";
    git(&t.repo(), &["update-ref", "-m", why, "refs/heads/main", to]);
    git(&t.repo(), &["reset", "-q", "--hard"]);
}
fn has_both(t: &mut Test) {
    for _ in 0..2 {
        both(t);
        for source in ["x", "y"] {
            assert_eq!(kept(t, source), [format!("saved {source}\n")]);
            let now = t.file(source, "notes.md").unwrap().bytes.unwrap();
            assert_eq!(now, format!("{source} was\n").into_bytes());
        }
        t.made_again();
    }
}
#[test]
fn two_sources_in_one_repository_both_keep_what_somebody_put_back() {
    let (mut t, _, _) = two_in_one("harms-two-by-hand");
    for source in ["x", "y"] {
        edit(
            &t.repo().join(source).join("notes.md"),
            &format!("{source} was\n"),
        );
    }
    git(&t.repo(), &["commit", "-qam", "by hand"]);
    has_both(&mut t);
}
#[test]
fn two_sources_in_one_repository_both_keep_what_git_took_out() {
    let (mut t, before, _) = two_in_one("harms-two-unseen");
    puts_back(&t, &before);
    has_both(&mut t);
}
#[test]
fn a_purge_that_git_took_out_is_done_again_in_both_sources() {
    let (t, before, _) = two_in_one("harms-two-purges");
    puts_back(&t, &before);
    both(&t);
    let before = git(&t.repo(), &["rev-parse", "main"]);
    for source in ["x", "y"] {
        let base = t.file(source, "notes.md").unwrap().base;
        let s = save(&format!("p-{source}"), "notes.md", base, None);
        t.purge(source, s, Value::Null, &|_| Ok(())).unwrap();
        t.round(source).unwrap();
    }
    both(&t);
    let after = git(&t.repo(), &["rev-parse", "main"]);
    for _ in 0..2 {
        puts_back(&t, before.trim());
        both(&t);
        both(&t);
        for source in ["x", "y"] {
            assert_eq!(t.in_git(&format!("{source}/notes.md")), None);
        }
        // The same way once more, now that the first one is done.
        git(&t.repo(), &["reset", "-q", "--hard", after.trim()]);
        both(&t);
    }
}
#[test]
fn what_git_takes_out_again_after_somebody_settled_it_is_kept_again() {
    let (mut t, before, after) = two_in_one("harms-two-again");
    puts_back(&t, &before);
    both(&t);
    for source in ["x", "y"] {
        let base = t.file(source, "notes.md").unwrap().base;
        let mut s = save(&format!("e-{source}"), "notes.md", base, Some("settled\n"));
        s.settles = t.held(source).into_iter().map(|k| k.id).collect();
        t.save(source, s, Value::Null, &|_| Ok(())).unwrap();
        t.round(source).unwrap();
        assert!(t.held(source).is_empty());
    }
    both(&t);
    git(&t.repo(), &["reset", "-q", "--hard", &after]);
    both(&t);
    puts_back(&t, &before);
    has_both(&mut t);
}
#[test]
fn whoever_puts_a_page_back_twice_to_nearly_the_same_stops_nothing() {
    let mut t = start("harms-nearly");
    let text = |n: &str| format!("one\n\ntwo\n\n{n}\n");
    let his = format!("{}\nfour\n\nfive\n", text("three"));
    t.by_hand("a.md", Some(&text("three")));
    t.commits();
    t.put("s1", "a.md", Some(&text("saved")));
    t.commits();
    let saved = git(&t.repo(), &["rev-parse", "HEAD"]);
    t.by_hand("a.md", Some(&his));
    let back = git(&t.repo(), &["rev-parse", "HEAD"]);
    t.commits();
    assert_eq!(t.held("s").len(), 1);
    // By now there is a text of a save's that's nearer to his.
    t.put("s2", "a.md", Some(&format!("{his}\nsix\n")));
    t.commits();
    t.put("s3", "a.md", Some("something else\n"));
    t.commits();
    git(&t.repo(), &["reset", "-q", "--hard", saved.trim()]);
    t.commits();
    git(&t.repo(), &["reset", "-q", "--hard", back.trim()]);
    t.commits();
    assert_eq!(t.now("s").unwrap().trouble, None);
    let held = t.held("s").len();
    t.put("s4", "b.md", Some("goes on\n"));
    t.commits();
    assert!(matches!(t.state("s4"), State::InGit { .. }));
    t.made_again();
    t.commits();
    assert_eq!(t.held("s").len(), held);
}
/// The copy answers to all that was asked for, also once a purge has taken a file out of it.
#[test]
fn what_a_purge_took_out_of_a_copy_is_kept_when_it_is_said_and_taken_out_again() {
    let mut t = start("harms-copy-cut");
    let head = |t: &Test| git(&t.repo(), &["rev-parse", "main"]).trim().to_string();
    let before = head(&t);
    t.put("s1", "a.md", Some("saved a\n"));
    t.put("s2", "b.md", Some("saved b\n"));
    t.commits();
    let after = head(&t);
    puts_back(&t, &before);
    t.commits();
    let p = t.newer("p1", "a.md", None);
    t.purge("s", p, Value::Null, &|_| Ok(())).unwrap();
    t.commits();
    t.put("s3", "a.md", Some("saved a\n"));
    t.commits();
    git(&t.repo(), &["reset", "-q", "--hard", &after]);
    t.commits();
    puts_back(&t, &before);
    for _ in 0..2 {
        t.commits();
        let held = t.held("s").into_iter();
        let files: Vec<_> = held.flat_map(|k| k.save.unwrap().files).collect();
        for text in ["saved a\n", "saved b\n"] {
            assert!(files.iter().any(|f| f.bytes == Some(Bytes(text.into()))));
        }
        t.made_again();
    }
}
/// Whoever may save in the one source can give his save any number, also the one that a purge in the other source gets.
#[test]
fn a_save_in_another_source_stops_no_purge() {
    let (t, before, _) = two_in_one("harms-his-number");
    puts_back(&t, &before);
    both(&t);
    let base = t.file("x", "notes.md").unwrap().base;
    let p = save("p1", "notes.md", base, None);
    t.purge("x", p, Value::Null, &|_| Ok(())).unwrap();
    both(&t);
    let after = git(&t.repo(), &["rev-parse", "main"]);
    let whose = gbrain_git::hash(b"x");
    let id = format!("purge-{}-{}-{}", &before[..16], &after[..16], &whose[..16]);
    puts_back(&t, &before);
    let his = save(&id, "notes.md", Base::Commit(before.clone()), None);
    t.save("y", his, Value::Null, &|_| Ok(())).unwrap();
    t.round("x").unwrap();
    t.round("x").unwrap();
    assert_eq!(t.in_git("x/notes.md"), None);
}

const NOTES: &str = "# Plan\n\nWhat the team does in May.\n\nWho takes part.\n";
const BARE: &str = "secret words\n";
/// The store is gone in a crash, so nothing beside it is as it would be after a stop.
fn crashes(t: &mut Test) {
    let there = beside(t);
    is_as(t, there);
}
type Files = Vec<(Vec<u8>, std::path::PathBuf)>;
/// All that the brain has beside its store.
fn beside(t: &Test) -> Files {
    let there = std::fs::read_dir(t.dir.at("brain")).unwrap();
    let there: Vec<_> = there.map(|f| f.unwrap().path()).collect();
    let there = there.into_iter().filter(|f| !f.ends_with("records.redb"));
    there.map(|f| (std::fs::read(&f).unwrap(), f)).collect()
}
/// The store is made again from these.
fn is_as(t: &mut Test, there: Files) {
    t.b = None;
    for (bytes, f) in there {
        std::fs::write(f, bytes).unwrap();
    }
    t.made_again();
}
/// Each step in the store as it is, in one that is made again before it, and in one that is made again before Git is followed.
fn each_way(name: &str, test: impl Fn(&mut Test, &dyn Fn(&mut Test))) {
    for how in ["live", "again", "at-once"] {
        let mut t = with_other(&format!("{name}-{how}"), "owner");
        test(&mut t, &|t| {
            if how != "at-once" {
                t.commits();
            }
            if how != "live" {
                crashes(t);
                t.commits();
            }
        });
    }
}
#[test]
fn a_new_page_under_the_name_of_a_private_one_that_is_gone_is_open() {
    each_way("harms-new-text", |t, goes_on| {
        t.by_hand("pay.md", Some(SECRET));
        goes_on(t);
        t.by_hand("pay.md", None);
        goes_on(t);
        t.by_hand("pay.md", Some(NOTES));
        goes_on(t);
        assert!(t.sees("bob", "pay") && unread(t).is_empty());
        // Whatever is put over it that the private one said is private, also in parts.
        t.by_hand("pay.md", Some(&format!("{BARE}\nmore\n")));
        goes_on(t);
        assert!(t.sees("owner", "pay") && !t.sees("bob", "pay"));
        t.by_hand("pay.md", None);
        goes_on(t);
        t.by_hand("pay.md", Some(BARE));
        goes_on(t);
        assert!(t.sees("owner", "pay") && !t.sees("bob", "pay"));
        // Until whoever owns it opens it.
        t.put(
            "w1",
            "pay.md",
            Some(&format!("---\nvisibility: world\n---\n{BARE}")),
        );
        goes_on(t);
        assert!(t.sees("bob", "pay"));
        t.by_hand("pay.md", Some(&format!("{BARE}by hand\n")));
        goes_on(t);
        assert!(t.sees("bob", "pay"));
    });
}
#[test]
fn an_older_text_of_a_private_page_stays_private() {
    each_way("harms-older", |t, goes_on| {
        t.by_hand("pay.md", Some(SECRET));
        goes_on(t);
        t.by_hand(
            "pay.md",
            Some("---\nvisibility: private\n---\nnothing of that\n"),
        );
        goes_on(t);
        t.by_hand("pay.md", None);
        goes_on(t);
        t.by_hand("pay.md", Some(BARE));
        goes_on(t);
        assert!(!t.sees("bob", "pay"));
    });
}
#[test]
fn a_new_page_beside_a_private_one_that_was_moved_is_open() {
    each_way("harms-beside", |t, goes_on| {
        t.by_hand("pay.md", Some(SECRET));
        goes_on(t);
        git(&t.repo(), &["mv", "pay.md", "new-pay.md"]);
        t.by_hand("pay.md", Some(NOTES));
        goes_on(t);
        assert!(t.sees("bob", "pay") && !t.sees("bob", "new-pay"));
        for name in ["pay", "new-pay"] {
            t.by_hand(&format!("{name}.md"), Some(BARE));
            goes_on(t);
            assert!(!t.sees("bob", name), "{name}");
        }
    });
}
#[test]
fn a_file_under_the_name_of_a_private_page_that_a_save_deleted_is_open() {
    each_way("harms-by-saves", |t, goes_on| {
        t.put("s1", "pay.md", Some(SECRET));
        goes_on(t);
        t.put("s2", "pay.md", None);
        goes_on(t);
        t.by_hand("pay.md", Some(NOTES));
        goes_on(t);
        assert!(t.sees("bob", "pay"));
        assert!(t.text("pay").unwrap().contains("in May"));
        t.put("s3", "pay.md", Some(&format!("{NOTES}\nAnd in June.\n")));
        goes_on(t);
        assert!(t.sees("bob", "pay"));
        assert!(t.in_git("pay.md").unwrap().contains("June"));
        t.by_hand("pay.md", Some(BARE));
        goes_on(t);
        assert!(!t.sees("bob", "pay"));
    });
}
#[test]
fn a_new_page_can_be_saved_under_the_name_of_a_private_one_that_is_gone() {
    each_way("harms-new-save", |t, goes_on| {
        t.by_hand("pay.md", Some(SECRET));
        goes_on(t);
        t.by_hand("pay.md", None);
        goes_on(t);
        let old = t.newer("s1", "pay.md", Some(BARE));
        assert!(refused(t.go(old)).starts_with("mark_missing"));
        t.put("s2", "pay.md", Some(NOTES));
        assert!(t.sees("bob", "pay"));
        goes_on(t);
        assert_eq!(t.in_git("pay.md").as_deref(), Some(NOTES));
        assert!(t.sees("bob", "pay"));
        let old = t.newer("s3", "pay.md", Some(BARE));
        assert!(refused(t.go(old)).starts_with("mark_missing"));
    });
}
#[test]
fn what_a_page_said_goes_with_it_into_another_source() {
    each_way("harms-goes-along", |t, goes_on| {
        t.source("o", "");
        t.put("s1", "pay.md", Some(SECRET));
        t.put(
            "s2",
            "pay.md",
            Some("---\nvisibility: private\n---\nnothing of that\n"),
        );
        goes_on(t);
        t.move_page(
            &to("s", "o", "pay.md", Caller::local(), false),
            empty("m1"),
            Value::Null,
            &|_| Ok(()),
        )
        .unwrap();
        goes_on(t);
        t.by_hand("pay.md", Some(NOTES));
        goes_on(t);
        assert!(t.sees("bob", "pay"));
        let base = t.file("o", "pay.md").unwrap().base;
        t.save("o", save("d1", "pay.md", base, None), Value::Null, &|_| {
            Ok(())
        })
        .unwrap();
        let other = t.dir.at("other");
        edit(&other.join("pay.md"), BARE);
        git(&other, &["add", "."]);
        git(&other, &["commit", "-qm", "by hand"]);
        t.round("o").unwrap();
        goes_on(t);
        let v = t.engine().store.snapshot().unwrap();
        let page = v.unchecked().page_at("o", "pay").unwrap().unwrap();
        assert!(v.read_page(&Caller::member("bob"), page).unwrap().is_none());
    });
}
#[test]
fn a_private_page_without_text_takes_no_name_for_good() {
    each_way("harms-no-text", |t, goes_on| {
        t.by_hand(
            "pay.md",
            Some("---\nvisibility: private\nsalary: 500\n---\n"),
        );
        goes_on(t);
        t.by_hand("pay.md", None);
        goes_on(t);
        t.by_hand("pay.md", Some(NOTES));
        goes_on(t);
        assert!(t.sees("bob", "pay"));
        t.by_hand("pay.md", Some("---\nsalary: 500\n---\n"));
        goes_on(t);
        assert!(!t.sees("bob", "pay"));
    });
}
#[test]
fn what_a_deleted_private_page_said_is_kept_when_git_has_another_of_its_name() {
    each_way("harms-kept-text", |t, goes_on| {
        t.put("s1", "pay.md", Some(SECRET));
        t.put("s2", "pay.md", None);
        goes_on(t);
        assert!(t.held("s").is_empty());
        t.by_hand("pay.md", Some(NOTES));
        goes_on(t);
        goes_on(t);
        let held = t.held("s");
        assert_eq!(held.len(), 1);
        let file = &held[0].save.as_ref().unwrap().files[0];
        assert_eq!(file.bytes.as_ref().unwrap().0, SECRET.as_bytes());
        assert!(!t.history().contains("secret words"));
        t.put("s3", "pay.md", None);
        goes_on(t);
        assert_eq!((t.text("pay"), t.in_git("pay.md")), (None, None));
    });
}
#[test]
fn a_private_page_that_saves_have_moved_stays_when_git_has_another_of_its_old_name() {
    each_way("harms-moved-on", |t, goes_on| {
        t.put("s1", "old.md", Some(SECRET));
        for (id, from, to) in [("s2", "old.md", "pay.md"), ("s3", "pay.md", "c.md")] {
            let mut s = t.newer(id, from, Some(SECRET));
            s.files[0].path = to.into();
            s.files[0].from = Some(from.into());
            t.go(s).unwrap();
        }
        goes_on(t);
        t.by_hand("pay.md", Some(NOTES));
        goes_on(t);
        goes_on(t);
        assert!(t.sees("bob", "pay") && t.sees("owner", "c") && !t.sees("bob", "c"));
        assert!(t.text("old").is_none() && t.held("s").is_empty());
        t.put("s4", "pay.md", Some(&format!("{NOTES}\nAnd in June.\n")));
        goes_on(t);
        assert!(t.in_git("pay.md").unwrap().contains("June"));
        assert!(!t.history().contains("secret words"));
        t.put("s5", "c.md", None);
        goes_on(t);
        assert!(t.text("c").is_none() && t.text("old").is_none());
    });
}
#[test]
fn what_an_open_page_said_before_it_was_private_is_private_too() {
    each_way("harms-before-mark", |t, goes_on| {
        t.by_hand("pay.md", Some(BARE));
        goes_on(t);
        t.put(
            "s1",
            "pay.md",
            Some("---\nvisibility: private\n---\nnothing of that\n"),
        );
        goes_on(t);
        t.put("s2", "pay.md", None);
        goes_on(t);
        goes_on(t);
        assert!(!t.sees("bob", "pay") && t.text("pay").is_none());
        t.by_hand("pay.md", Some(&format!("{BARE}and more\n")));
        goes_on(t);
        assert!(!t.sees("bob", "pay"));
        t.by_hand("pay.md", Some(NOTES));
        goes_on(t);
        assert!(t.sees("bob", "pay") && t.text("pay").unwrap().contains("in May"));
    });
}
fn renamed(t: &Test, id: &str, from: &str, to: &str, text: &str) -> Save {
    let mut s = t.newer(id, from, Some(text));
    (s.files[0].path, s.files[0].from) = (to.into(), Some(from.into()));
    s
}
const OTHER: &str = "---\nvisibility: private\n---\nnothing of that\n";

#[test]
fn a_new_page_that_a_purge_finds_first_takes_nothing_from_the_private_one() {
    for moved in [true, false] {
        let mut t = with_other(&format!("harms-found-first-{moved}"), "owner");
        t.put("s1", "pay.md", Some(SECRET));
        if moved {
            t.go(renamed(&t, "s2", "pay.md", "c.md", SECRET)).unwrap();
        } else {
            t.put("s2", "pay.md", None);
        }
        t.by_hand("other.md", Some("Something.\n"));
        t.commits();
        let gone = t.newer("p1", "other.md", None);
        t.by_hand("pay.md", Some(NOTES));
        t.purge("s", gone, Value::Null, &|_| Ok(())).unwrap();
        t.put("s3", "pay.md", Some(&format!("{NOTES}\nAnd in June.\n")));
        for _ in 0..2 {
            t.commits();
            assert!(t.in_git("pay.md").unwrap().contains("June") && t.sees("bob", "pay"));
            if moved {
                assert!(t.sees("owner", "c") && !t.sees("bob", "c"));
                assert_eq!(t.text("c").as_deref(), Some("secret words"));
            } else {
                assert_eq!(t.held("s").len(), 1);
            }
            t.made_again();
        }
    }
}
#[test]
fn a_private_text_that_is_put_back_over_a_page_that_a_save_opened_stays_private() {
    each_way("harms-over-opened", |t, goes_on| {
        t.by_hand("pay.md", Some(SECRET));
        goes_on(t);
        t.put(
            "w1",
            "pay.md",
            Some(&format!("---\nvisibility: world\n---\n{NOTES}")),
        );
        let before = beside(t);
        t.commits();
        assert!(t.sees("bob", "pay"));
        t.by_hand("pay.md", Some(BARE));
        goes_on(t);
        assert!(t.sees("owner", "pay") && !t.sees("bob", "pay"));
        // Also if what is beside the store is from before Git had that save.
        is_as(t, before);
        for _ in 0..2 {
            assert!(t.sees("owner", "pay") && !t.sees("bob", "pay"));
            t.commits();
        }
    });
}
#[test]
fn what_a_page_said_under_its_name_before_is_private_in_every_store() {
    each_way("harms-said-before", |t, goes_on| {
        t.put("s1", "old.md", Some(SECRET));
        t.go(renamed(t, "s2", "old.md", "pay.md", OTHER)).unwrap();
        t.put(
            "s3",
            "pay.md",
            Some(&format!("---\nvisibility: world\n---\n{NOTES}")),
        );
        goes_on(t);
        assert!(t.sees("bob", "pay"));
        t.by_hand("pay.md", Some(BARE));
        goes_on(t);
        assert!(!t.sees("bob", "pay"));
    });
}
#[test]
fn what_an_open_page_said_before_it_was_private_is_known_in_every_store() {
    each_way("harms-open-before", |t, goes_on| {
        t.by_hand("pay.md", Some(BARE));
        t.commits();
        t.put("s1", "pay.md", Some(OTHER));
        t.put("s2", "pay.md", None);
        t.by_hand("pay.md", Some(NOTES));
        goes_on(t);
        assert!(t.sees("bob", "pay"));
        t.by_hand("pay.md", Some(BARE));
        goes_on(t);
        assert!(!t.sees("bob", "pay"));
    });
}
#[test]
fn a_private_note_that_is_put_back_as_no_page_stays_out_of_git() {
    each_way("harms-note", |t, goes_on| {
        t.put("s1", "log.md", Some(SECRET));
        t.put("p1", "log.md", None);
        goes_on(t);
        t.by_hand("notes/log.md", Some(SECRET));
        goes_on(t);
        t.by_hand("notes/log.md", None);
        goes_on(t);
        // One that no mark can be added to can't be compared.
        for text in [BARE, &format!("---json\n{{}}\n---\n{BARE}")] {
            let old = t.newer("s2", "notes/log.md", Some(text));
            assert!(refused(t.go(old)).starts_with("mark_missing"));
        }
        t.put("s3", "notes/log.md", Some(NOTES));
        goes_on(t);
        assert_eq!(t.in_git("notes/log.md").as_deref(), Some(NOTES));
        t.by_hand(
            "notes/log.md",
            Some(&format!("---\ntitle: Log\n---\n{NOTES}")),
        );
        goes_on(t);
        assert!(t.sees("bob", "notes/log"));
        let odd = t.newer(
            "s4",
            "notes/log.md",
            Some(&format!("---json\n{{}}\n---\n{BARE}")),
        );
        assert!(refused(t.go(odd)).starts_with("mark_missing"));
    });
}
#[test]
fn no_page_takes_the_name_of_a_private_one_that_only_the_queue_has() {
    each_way("harms-queue-has", |t, goes_on| {
        t.by_hand("open.md", Some(NOTES));
        t.put("s1", "pay.md", Some(SECRET));
        t.put("s2", "pay.md", None);
        goes_on(t);
        let s = renamed(t, "s3", "open.md", "pay.md", NOTES);
        assert!(refused(t.go(s)).starts_with("name_taken"));
        goes_on(t);
        assert!(t.sees("bob", "open") && t.last("s", "pay.md").unwrap().is_some());
    });
}
#[test]
fn in_a_source_of_ones_own_both_texts_are_there_to_be_settled() {
    let t = with_other("harms-own", "owner");
    let other = t.dir.at("other");
    let by_hand = |text: &str| {
        edit(&other.join("pay.md"), text);
        git(&other, &["add", "."]);
        git(&other, &["commit", "-qm", "by hand"]);
    };
    by_hand(SECRET);
    t.round("o").unwrap();
    let base = t.file("o", "pay.md").unwrap().base;
    let gone = save("d1", "pay.md", base, None);
    t.save("o", gone, Value::Null, &|_| Ok(())).unwrap();
    by_hand(NOTES);
    t.round("o").unwrap();
    assert_eq!(t.state("d1"), State::Held(Held::Conflict));
}
#[test]
fn a_page_whose_old_name_another_has_in_git_leaves_that_one_there() {
    let mut t = with_other("harms-out-is-held", "");
    t.by_hand("pay.md", Some(SECRET));
    t.commits();
    let m = to("s", "o", "pay.md", Caller::local(), false);
    t.move_page(&m, empty("m1"), Value::Null, &|_| Ok(()))
        .unwrap();
    t.by_hand("pay.md", Some(NOTES));
    for _ in 0..2 {
        t.commits();
        assert_eq!(t.state("m1"), State::Private);
        assert_eq!(t.state("m1:out"), State::Held(Held::Conflict));
        assert!(t.text("pay").unwrap().contains("in May"));
        assert_eq!(facts(&t, "o", "pay"), Vec::<String>::new());
        t.made_again();
    }
}
#[test]
fn what_is_private_only_through_a_later_save_stays_out_of_git() {
    each_way("harms-later-mark", |t, goes_on| {
        t.put("s1", "early.md", Some(BARE));
        t.go(renamed(t, "s2", "early.md", "late.md", BARE)).unwrap();
        t.put("s3", "late.md", Some(OTHER));
        t.put("s4", "late.md", None);
        t.by_hand("late.md", Some(NOTES));
        for _ in 0..2 {
            goes_on(t);
            t.commits();
            assert!(t.sees("bob", "late") && !t.history().contains("secret words"));
        }
    });
}
#[test]
fn a_page_that_git_has_as_private_again_after_a_save_opened_it_is_known() {
    each_way("harms-private-again", |t, goes_on| {
        t.by_hand("pay.md", Some(OTHER));
        t.commits();
        let world = format!("---\nvisibility: world\n---\n{NOTES}");
        t.put("w1", "pay.md", Some(&world));
        let before = beside(t);
        t.commits();
        t.by_hand("pay.md", Some(SECRET));
        is_as(t, before);
        t.by_hand("pay.md", None);
        goes_on(t);
        t.by_hand("pay.md", Some(BARE));
        goes_on(t);
        assert!(!t.sees("bob", "pay"));
    });
}

/// Two notes from one template. One goes and the other comes in the same commit, and Git takes that for a new name.
#[test]
fn a_purge_leaves_another_page_that_git_takes_for_the_same() {
    let note = |day: &str| format!("Ann\nBen\nCleo\nDan\n\nThe plan for {day}.\n\nSame place, same time.\n");
    for by_hand in [false, true] {
        let mut t = start(&format!("harms-purge-template-{by_hand}"));
        t.put("s1", "monday.md", Some(&note("Monday")));
        t.commits();
        if by_hand {
            git(&t.repo(), &["rm", "-q", "monday.md"]);
            t.by_hand("tuesday.md", Some(&note("Tuesday")));
        } else {
            t.put("s2", "monday.md", None);
            t.put("s3", "tuesday.md", Some(&note("Tuesday")));
        }
        t.commits();
        let purge = t.newer("p1", "tuesday.md", None);
        t.purge("s", purge, Value::Null, &|_| Ok(())).unwrap();
        t.commits();
        t.by_hand("monday.md", Some(&note("Monday")));
        t.by_hand("tuesday.md", Some(&note("Tuesday")));
        t.commits();
        for _ in 0..2 {
            let monday = note("Monday");
            assert_eq!(t.text("monday").as_deref(), Some(monday.trim_end()));
            assert_eq!(t.text("tuesday"), None);
            t.made_again();
        }
    }
}

/// Here it is a new name, and what the page said under the one before is purged with it.
#[test]
fn a_purge_takes_what_the_page_said_under_the_name_before() {
    let text = "Ann\nBen\nCleo\nDan\n\nThe plan for Friday.\n\nSame place, same time.\n";
    for by_hand in [false, true] {
        for lost in [false, true] {
            let mut t = start(&format!("harms-purge-moved-{by_hand}-{lost}"));
            t.put("s1", "friday.md", Some(text));
            t.commits();
            if by_hand {
                git(&t.repo(), &["mv", "friday.md", "saturday.md"]);
                git(&t.repo(), &["commit", "-qm", "another day"]);
            } else {
                t.go(renamed(&t, "s2", "friday.md", "saturday.md", text)).unwrap();
            }
            t.commits();
            if lost {
                t.b = None;
                std::fs::remove_dir_all(t.dir.at("brain")).unwrap();
                t.open();
            }
            let purge = t.newer("p1", "saturday.md", None);
            t.purge("s", purge, Value::Null, &|_| Ok(())).unwrap();
            t.commits();
            t.by_hand("friday.md", Some(text));
            t.commits();
            assert_eq!((t.text("friday"), t.text("saturday")), (None, None));
        }
    }
}

/// Git has another text of the same name, which somebody made who couldn't know of the private page. It's his, and is there for everybody once that is gone.
#[test]
fn a_file_with_the_name_of_a_private_page_is_there_once_that_is_gone() {
    for how in ["purge", "delete"] {
        for made_again in [false, true] {
            let mut t = start(&format!("harms-same-name-{how}-{made_again}"));
            t.put("s1", "pay.md", Some(SECRET));
            t.commits();
            t.by_hand("pay.md", Some("Everybody's.\n"));
            t.commits();
            t.by_hand("pay.md", Some(NOTES));
            t.commits();
            assert!(!t.sees("bob", "pay"));
            assert_eq!(t.others_files("s", "pay.md").unwrap(), ["pay.md"]);
            let gone = t.newer("p1", "pay.md", None);
            if how == "purge" {
                t.purge("s", gone, Value::Null, &|_| Ok(())).unwrap();
            } else {
                t.go(gone).unwrap();
            }
            t.commits();
            if made_again {
                t.made_again();
            }
            t.commits();
            assert_eq!(t.in_git("pay.md").as_deref(), Some(NOTES), "{how}");
            assert!(t.sees("bob", "pay") && t.text("pay").unwrap().contains("in May"), "{how}");
            t.by_hand("pay.md", Some("Everybody's.\n"));
            t.commits();
            assert_eq!(t.text("pay").as_deref(), Some("Everybody's."), "{how}");
            // What the private one said stays away after a purge, and private after a delete.
            t.by_hand("pay.md", Some(BARE));
            t.commits();
            assert!(!t.sees("bob", "pay"), "{how}");
            assert_eq!(t.text("pay").is_none(), how == "purge");
        }
    }
}

/// Git still has what an open page said before it became private, and somebody goes on with that. A purge takes it as well.
#[test]
fn a_purge_takes_what_somebody_made_of_the_open_text() {
    for how in ["as it was", "changed"] {
        let mut t = start(&format!("harms-open-before-{}", how.len()));
        t.by_hand("pay.md", Some(NOTES));
        t.commits();
        t.put("s1", "pay.md", Some(SECRET));
        t.commits();
        if how == "changed" {
            t.by_hand("pay.md", Some(&format!("{NOTES}\nAnd in June.\n")));
            t.commits();
        }
        assert!(t.others_files("s", "pay.md").unwrap().is_empty());
        t.purge("s", t.newer("p1", "pay.md", None), Value::Null, &|_| Ok(()))
            .unwrap();
        for _ in 0..2 {
            t.commits();
            assert_eq!((t.in_git("pay.md"), t.text("pay")), (None, None), "{how}");
            t.made_again();
        }
    }
}

/// Somebody has put the private page's own text into Git by hand, as it was or changed a little. A purge takes that too, also from an older version.
#[test]
fn a_purge_takes_the_private_text_that_somebody_put_into_git() {
    let bare = "Alice earns 100.\nBob earns 90.\nEve earns 80.\nDan earns 70.\n";
    let private = format!("---\nvisibility: private\n---\n{bare}");
    let more = |text: &str| format!("{text}One more line.\n");
    let all = [bare.to_string(), more(bare), private.clone(), more(&private)];
    for (n, copy) in all.iter().enumerate() {
        for later in [false, true] {
            let mut t = start(&format!("harms-own-text-{n}-{later}"));
            t.put("s1", "pay.md", Some(&private));
            t.commits();
            t.by_hand("pay.md", Some(copy));
            t.commits();
            if later {
                t.by_hand("pay.md", Some(NOTES));
                t.commits();
            }
            assert!(!t.sees("bob", "pay"), "{n}");
            assert_eq!(t.others_files("s", "pay.md").unwrap().is_empty(), !later);
            t.purge("s", t.newer("p1", "pay.md", None), Value::Null, &|_| Ok(()))
                .unwrap();
            for _ in 0..2 {
                t.commits();
                let there = t.text("pay");
                assert_eq!((t.in_git("pay.md").is_some(), there.is_some()), (later, later), "{n}");
                assert!(!there.unwrap_or_default().contains("earns"), "{n}");
                t.made_again();
            }
            t.by_hand("pay.md", Some(copy));
            t.commits();
            assert!(!t.sees("bob", "pay") && t.text("pay").is_none(), "{n} {later}");
        }
    }
}

/// Its first text is on its way to Git while the page is made private and opened or deleted again.
#[test]
fn what_is_saved_while_the_first_text_goes_to_git_counts() {
    const FIRST: &str = "# Again\n\nA draft that was open once.\n";
    const LAST: &str = "# Agenda\n\nFor everybody.\n";
    let cases: [(&str, &[Option<&str>]); 3] = [
        ("opened", &[Some("---\nvisibility: world\n---\n# Agenda\n\nFor everybody.\n")]),
        ("deleted", &[None]),
        ("made-anew", &[Some("---\nvisibility: world\n---\nclosed\n"), None, Some(LAST)]),
    ];
    for (name, then) in cases {
        let mut t = start(&format!("harms-on-its-way-{name}"));
        t.commits();
        let (on, begun, over) = <(Arc<AtomicBool>, Arc<AtomicBool>, Arc<AtomicBool>)>::default();
        let (o, b, e) = (on.clone(), begun.clone(), over.clone());
        t.options.step = Arc::new(move |at| {
            if at == "commits made, on no branch" && o.swap(false, SeqCst) {
                b.store(true, SeqCst);
                // A save may wait for this.
                for _ in 0..100 {
                    if !e.load(SeqCst) {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                }
            }
        });
        t.open();
        t.put("n1", "n.md", Some(FIRST));
        on.store(true, SeqCst);
        std::thread::scope(|s| {
            s.spawn(|| t.round("s"));
            while !begun.load(SeqCst) {
                std::thread::yield_now();
            }
            t.put("n2", "n.md", Some(&format!("---\nvisibility: private\n---\n{FIRST}")));
            for (i, text) in then.iter().enumerate() {
                t.put(&format!("m{i}"), "n.md", *text);
            }
            over.store(true, SeqCst);
        });
        let is_last = |t: &Test| {
            assert!(t.held("s").is_empty(), "{name}: {:?}", t.held("s"));
            match then.last().unwrap() {
                Some(_) => assert!(t.sees("bob", "n") && t.text("n").unwrap().contains("For everybody."), "{name}"),
                None => assert_eq!(t.text("n"), None, "{name}"),
            }
        };
        t.commits();
        is_last(&t);
        t.commits();
        t.made_again();
        t.commits();
        is_last(&t);
        if then.last().unwrap().is_some() {
            assert!(t.in_git("n.md").unwrap().contains("For everybody."), "{name}");
        }
    }
}
