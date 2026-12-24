//! Ways to lose a save, or to let a private or purged text out, that somebody has found by looking for them.

use common::*;
use gbrain_git::{Base, Bytes, File, Save};
use gbrain_records::access::{Access, Caller};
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
            (Some("Everybody's."), usize::from(how == "move")),
            "{how}"
        );
        // Its name was a private page's here, so whoever owns this one has to say that it's open.
        if how == "move" {
            assert!(!t.sees("bob", "plan"));
            t.put(
                "w1",
                "plan.md",
                Some("---\nvisibility: world\n---\nEverybody's.\n"),
            );
            assert!(t.sees("bob", "plan") && unread(&t).is_empty());
        }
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
    let odd = [b"caf\xe9.md", b"caf\xe8.md"].map(|b| t.repo().join(std::ffi::OsStr::from_bytes(b)));
    for at in &odd {
        std::fs::write(at, "old\n").unwrap();
    }
    git(&t.repo(), &["add", "-A"]);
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
    odd.iter().for_each(|at| std::fs::remove_file(at).unwrap());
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
