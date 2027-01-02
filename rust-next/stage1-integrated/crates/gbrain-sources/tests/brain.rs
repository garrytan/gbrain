//! From a save to Git and back, with a real repository that a person works in too.

use common::*;
use gbrain_git::{Base, Bytes, Save};
use gbrain_records::beside::Held;
use gbrain_records::rows::Chunk;
use gbrain_records::rows::{Change, Member};
use gbrain_records::store::Error;
use gbrain_sources::{Brain, Place, Push, State};
use serde_json::{Value, json};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

mod common;

#[test]
fn a_save_is_read_at_once_and_is_in_git_under_the_name_of_who_made_it() {
    let mut t = Test::new("save");
    let s = t.newer("s1", "a.md", Some("new a\n- a fact\n"));
    let known = t
        .save("s", s.clone(), json!({ "slug": "a" }), &|_| Ok(()))
        .unwrap();
    assert_eq!(
        (known.state, known.answer),
        (State::Waiting(None), json!({ "slug": "a" }))
    );
    assert_eq!(t.text("a").unwrap(), "new a\n- a fact\n");
    assert_eq!(t.in_git("a.md").unwrap(), "text a\n\nend a\n");
    // Asked again, also once it's in Git, or for something else.
    assert_eq!(t.go(s.clone()).unwrap().answer, json!({ "slug": "a" }));
    let other = Save {
        files: t.newer("s1", "b.md", None).files,
        ..s.clone()
    };
    assert_eq!(refused(t.go(other.clone())), "idempotency_conflict");
    t.same_again();
    t.commits();
    let State::InGit {
        commit,
        pushed: false,
    } = t.state("s1")
    else {
        panic!("{:?}", t.state("s1"))
    };
    assert_eq!(
        git(&t.repo(), &["log", "-1", "--format=%H %an <%ae>"]),
        format!("{commit} alice <alice@example.com>\n")
    );
    assert_eq!(
        std::fs::read(t.repo().join("a.md")).unwrap(),
        b"new a\n- a fact\n"
    );
    assert_eq!(git(&t.repo(), &["status", "--porcelain"]), "");
    assert_eq!(t.go(s.clone()).unwrap().answer, json!({ "slug": "a" }));
    t.same_again();
    assert_eq!(
        t.go(s).unwrap().state,
        State::InGit {
            commit,
            pushed: false
        }
    );
    assert_eq!(refused(t.go(other)), "idempotency_conflict");
    assert!(t.known("never").unwrap().is_none());
}

#[test]
fn a_save_is_refused_if_the_file_or_the_rights_are_others_by_now() {
    let t = Test::new("refused");
    let old = t.newer("s1", "a.md", Some("one"));
    t.put("s2", "a.md", Some("two"));
    assert!(refused(t.go(old)).starts_with("changed_meanwhile"));
    // The same text is the same version, wherever it's from.
    t.go(save(
        "s3",
        "a.md",
        Base::Bytes(Bytes("two".into())),
        Some("three"),
    ))
    .unwrap();
    assert!(
        refused(t.go(save("s4", "a.md", Base::Nothing, Some("x"))))
            .starts_with("changed_meanwhile")
    );
    assert!(refused(t.go(save("s4", "c.md", Base::Nothing, Some("!x")))).starts_with("unreadable"));
    assert!(refused(t.go(save("s4", "../c.md", Base::Nothing, Some("x")))).starts_with("bad_path"));
    assert!(
        refused(t.save("t", t.newer("s4", "a.md", None), Value::Null, &|_| Ok(())))
            .starts_with("source_not_found")
    );
    let mut settles = t.newer("s4", "a.md", Some("x"));
    settles.settles.push("s3".into());
    assert_eq!(refused(t.go(settles)), "not_held: s3");
    // Bob is disabled while his save is on its way. It's asked again, with what is true then.
    let asked = std::cell::Cell::new(0);
    let done = t.save(
        "s",
        t.newer("s5", "a.md", Some("bob's")),
        Value::Null,
        &|a| {
            asked.set(asked.get() + 1);
            if a.members["bob"].disabled {
                return Err(Error::Refused("may_not".into()));
            }
            t.commit(&Change::PutMember(Member {
                id: "bob".into(),
                disabled: true,
                ..Member::default()
            }));
            Ok(())
        },
    );
    assert_eq!((refused(done), asked.get()), ("may_not".into(), 2));
    assert_eq!(t.text("a").unwrap(), "three");
    assert!(t.known("s5").unwrap().is_none());
}

#[test]
fn what_others_commit_comes_in_and_is_merged_or_held() {
    let mut t = Test::new("others");
    t.put("s1", "a.md", Some("text a\n\nsaved end\n"));
    t.by_hand("a.md", Some("their a\n\nend a\n"));
    t.by_hand("c.md", Some("c"));
    t.commits();
    assert_eq!(t.in_git("a.md").unwrap(), "their a\n\nsaved end\n");
    assert_eq!(
        (t.text("a"), t.text("c").unwrap()),
        (t.in_git("a.md"), "c".into())
    );
    // The same line.
    t.put("s2", "a.md", Some("my a\n\nsaved end\n"));
    t.by_hand("a.md", Some("their newer a\n\nsaved end\n"));
    t.commits();
    assert_eq!(t.state("s2"), State::Held(Held::Conflict));
    assert_eq!(t.text("a").unwrap(), "their newer a\n\nsaved end\n");
    assert_eq!(t.held("s").len(), 1);
    t.made_again();
    t.commits();
    assert_eq!(t.state("s2"), State::Held(Held::Conflict));
    // A later save goes on, and one that merges the two settles it.
    t.put("s3", "a.md", Some("their newer a\n\nsaved end\nand more\n"));
    t.commits();
    assert!(matches!(t.state("s3"), State::InGit { .. }));
    let mut both = t.newer("s4", "a.md", Some("their newer and my a\n"));
    both.settles.push("s2".into());
    t.go(both).unwrap();
    assert_eq!((t.state("s2"), t.held("s").len()), (State::Over, 0));
    t.commits();
    assert_eq!(t.in_git("a.md").unwrap(), "their newer and my a\n");
    t.same_again();
    // Files that only one reader knows, and one that somebody hasn't committed.
    t.put("s5", "pic.png", Some("!"));
    edit(&t.repo().join("b.md"), "at work");
    t.put("s6", "b.md", Some("saved b"));
    t.commits();
    assert!(matches!(t.state("s5"), State::InGit { .. }));
    assert_eq!(
        t.state("s6"),
        State::Waiting(Some("b.md: has an edit that isn't committed".into()))
    );
    git(&t.repo(), &["checkout", "b.md"]);
    t.commits();
    assert_eq!(t.in_git("b.md").unwrap(), "saved b");
}

/// Somebody has a page open while it's saved here, and saves his older text over it.
#[test]
fn what_an_old_editor_puts_back_is_noticed_and_the_save_is_kept() {
    let mut t = Test::new("undone");
    let old = t.in_git("a.md").unwrap();
    t.put("s1", "a.md", Some("text a\nadded\n\nend a\n"));
    t.commits();
    // He goes on from the newest text.
    let next = "text a\nadded\n\nend a\nhis\n";
    t.by_hand("a.md", Some(next));
    t.commits();
    assert!(t.held("s").is_empty());
    // Another save, and he still has the first text open and changes a line of that.
    t.put("s2", "a.md", Some(&format!("{next}more\n")));
    t.commits();
    let his = old.replace("end a", "his end a");
    t.by_hand("a.md", Some(&his));
    t.commits();
    let held = t.held("s");
    assert_eq!((held.len(), held[0].state.code()), (1, "undone"));
    let file = &held[0].save.as_ref().unwrap().files[0];
    assert_eq!(file.bytes, Some(Bytes(format!("{next}more\n").into())));
    assert_eq!(file.base, Base::Bytes(Bytes(old.clone().into())));
    // His text counts, and it isn't said twice.
    assert_eq!(
        (t.text("a").unwrap(), t.in_git("a.md").unwrap()),
        (his.clone(), his.clone())
    );
    t.same_again();
    t.by_hand("a.md", Some(&format!("{his}and on\n")));
    t.commits();
    assert_eq!(t.held("s").len(), 1);
    let mut both = t.newer("s3", "a.md", Some("all of it\n"));
    both.settles.push(held[0].id.clone());
    t.go(both).unwrap();
    t.commits();
    assert!(t.held("s").is_empty());
    // Who takes back our commit with Git means it.
    t.put("s4", "b.md", Some("text b\n- likes tea\nadded\n"));
    t.commits();
    git(&t.repo(), &["revert", "--no-edit", "HEAD"]);
    t.commits();
    assert_eq!(
        (t.held("s").len(), t.text("b").unwrap()),
        (0, "text b\n- likes tea\n".into())
    );
    // The process died after the commit, before the store knew of it, and then he came.
    t.put("s5", "b.md", Some("text b\n- likes tea\nadded again\n"));
    let (now, then) = (t.dir.at("brain"), t.dir.at("then"));
    copy(&now, &then);
    t.commits();
    t.b = None;
    std::fs::remove_dir_all(&now).unwrap();
    copy(&then, &now);
    t.by_hand("b.md", Some("text b\n- likes tea\n"));
    t.open();
    assert_eq!(t.state("s5"), State::Waiting(None));
    t.commits();
    assert!(matches!(t.state("s5"), State::InGit { .. }));
    assert_eq!(
        (t.held("s").len(), t.text("b").unwrap()),
        (1, "text b\n- likes tea\n".into())
    );
    t.same_again();
}

#[test]
fn nothing_of_a_private_page_goes_to_git_until_it_is_opened() {
    let mut t = Test::new("private");
    t.put("s0", "a.md", Some("not yet private: secret-0\n"));
    t.put("s1", "a.md", Some("private\nsecret-1\n"));
    t.put("s2", "a.md", Some("private\nsecret-2\n"));
    assert!(refused(t.go(t.newer("s", "a.md", Some("no mark")))).starts_with("mark_missing"));
    t.put("s3", "new.md", Some("private\nsecret-3\n"));
    t.commits();
    for id in ["s0", "s1", "s2", "s3"] {
        assert_eq!(t.state(id), State::Private, "{id}");
    }
    let hidden = |t: &Test, slug| assert!(t.sees("owner", slug) && !t.sees("bob", slug));
    hidden(&t, "a");
    hidden(&t, "new");
    t.same_again();
    hidden(&t, "a");
    // Moved, it's as private.
    let mut moved = t.newer("s4", "a.md", Some("private\nsecret-4\n"));
    (moved.files[0].from, moved.files[0].path) = (Some("a.md".into()), "z.md".into());
    t.go(moved).unwrap();
    t.commits();
    hidden(&t, "z");
    assert_eq!(
        (t.state("s4"), t.in_git("a.md")),
        (State::Private, Some("text a\n\nend a\n".into()))
    );
    t.same_again();
    // Deleted, it's as private, and can be read again.
    t.put("s5", "new.md", None);
    t.commits();
    assert_eq!(
        (t.state("s5"), t.last("s", "new.md").unwrap()),
        (State::Private, Some(b"private\nsecret-3\n".to_vec()))
    );
    // Its owner opens it: Git gets the new text and nothing from before.
    t.put("s6", "z.md", Some("world\nfor all\n"));
    assert!(t.sees("bob", "z"));
    assert_eq!((t.state("s4"), t.state("s0")), (State::Over, State::Over));
    t.same_again();
    t.commits();
    assert_eq!(
        (t.in_git("z.md").unwrap(), t.in_git("a.md")),
        ("world\nfor all\n".into(), None)
    );
    // The queue has the only copy of the deleted one, so nobody else gets its name until its owner purges it.
    let open = t.newer("s7", "new.md", Some("open\n"));
    assert!(refused(t.go(open.clone())).starts_with("name_taken"));
    let purge = t.newer("p1", "new.md", None);
    t.purge("s", purge, Value::Null, &|_| Ok(())).unwrap();
    t.go(open).unwrap();
    t.commits();
    assert_eq!(
        (t.in_git("new.md").unwrap(), t.sees("bob", "new")),
        ("open\n".into(), true)
    );
    assert!(!t.history().contains("secret"), "{}", t.history());
    assert!(t.engine().waiting("s").is_empty());
    t.same_again();
}

#[test]
fn a_page_in_a_folder_that_stays_out_is_read_by_all_and_never_in_git() {
    let mut t = Test::new("stays-out");
    t.places[0].stay_out = vec!["raw/".into()];
    t.open();
    let open = |t: &Test, id: &str, text: &str| {
        t.put(id, "raw/new.md", Some(text));
        t.commits();
        assert_eq!((t.state(id), t.in_git("raw/new.md")), (State::Private, None));
        assert!(t.sees("bob", "raw/new"));
        assert_eq!(t.text("raw/new").as_deref(), Some(text));
    };
    open(&t, "s1", "only here-1\n");
    open(&t, "s2", "only here-2\n");
    t.same_again();
    open(&t, "s3", "only here-3\n");
    // A person commits it himself, and it's in Git from then on.
    t.put("s4", "a.md", Some("goes there\n"));
    t.commits();
    assert_eq!(t.in_git("a.md").unwrap(), "goes there\n");
    assert!(!t.history().contains("only here"), "{}", t.history());
    t.same_again();
    assert!(t.sees("bob", "raw/new"));
}

#[test]
fn a_file_that_another_program_left_makes_way_for_its_page_and_an_edit_does_not() {
    for edited in [false, true] {
        let mut t = Test::new(if edited { "left-edited" } else { "left" });
        t.put("s1", "new.md", Some("private\nsecret\n"));
        let (at, left) = (t.repo().join("new.md"), "private\nas the other one writes it\n");
        edit(&at, left);
        t.places[0].left = [("new.md".to_string(), gbrain_git::hash(left.as_bytes()))].into();
        t.open();
        if edited {
            edit(&at, "private\nand somebody changed it\n");
        }
        t.put("s2", "new.md", Some("world\nfor all\n"));
        t.commits();
        let there = std::fs::read_to_string(&at).unwrap();
        if edited {
            assert!(matches!(t.state("s2"), State::Waiting(Some(_))));
            assert_eq!((t.in_git("new.md"), &*there), (None, "private\nand somebody changed it\n"));
        } else {
            assert_eq!((t.in_git("new.md").as_deref(), &*there), (Some("world\nfor all\n"), "world\nfor all\n"));
        }
        assert!(!t.history().contains("private"), "{}", t.history());
    }
}

#[test]
fn private_pages_go_to_git_in_a_source_that_is_for_them() {
    let mut t = Test::new("for-private");
    t.source("s", "owner");
    t.put("s0", "c.md", Some("no mark\n"));
    t.put("s1", "a.md", Some("private\none\n"));
    t.commits();
    assert!(matches!(t.state("s1"), State::InGit { .. }));
    assert_eq!(t.in_git("a.md").unwrap(), "private\none\n");
    let hidden = |t: &Test, slug| assert!(t.sees("owner", slug) && !t.sees("bob", slug));
    hidden(&t, "a");
    hidden(&t, "c");
    t.same_again();
    hidden(&t, "a");
    hidden(&t, "c");
    // Off again, and it stays as it is there. What is saved from now on waits, also if the store is lost.
    t.commit(&Change::OpenPrivateSource { source: "s".into() });
    assert!(t.sees("bob", "c"), "nobody marked it");
    t.put("s2", "a.md", Some("private\ntwo\n"));
    t.put("s3", "b.md", Some("private\nthree\n"));
    t.commits();
    assert_eq!(
        (t.state("s2"), t.state("s3")),
        (State::Private, State::Private)
    );
    assert_eq!(t.in_git("a.md").unwrap(), "private\none\n");
    t.same_again();
    t.source("s", "owner");
    t.commits();
    assert_eq!(
        (t.in_git("a.md").unwrap(), t.in_git("b.md").unwrap()),
        ("private\ntwo\n".into(), "private\nthree\n".into())
    );
    hidden(&t, "a");
    // The mark is off, and the source is still the owner's alone.
    t.put("s4", "b.md", Some("world\nfour\n"));
    t.commits();
    hidden(&t, "b");
    assert_eq!(t.in_git("b.md").unwrap(), "world\nfour\n");
}

#[test]
fn a_purge_takes_a_page_out_of_everything_but_gits_history() {
    let mut t = Test::new("purge");
    t.put("s1", "p.md", Some("words nobody may see\n"));
    t.commits();
    let mut moved = t.newer("s2", "p.md", Some("words nobody may see, newer\n"));
    (moved.files[0].from, moved.files[0].path) = (Some("p.md".into()), "q.md".into());
    t.go(moved).unwrap();
    let purge = t.newer("s3", "q.md", None);
    let go = |t: &Test| {
        t.purge("s", purge.clone(), json!("gone"), &|_| Ok(()))
            .unwrap()
    };
    assert_eq!(go(&t).answer, json!("gone"));
    assert_eq!(
        (t.text("q"), t.text("p"), t.state("s2")),
        (None, None, State::Over)
    );
    t.same_again();
    // Whatever somebody made of the file in between.
    t.by_hand("p.md", Some("words nobody may see, by hand\n"));
    t.commits();
    assert_eq!((t.in_git("p.md"), t.in_git("q.md")), (None, None));
    assert!(matches!(go(&t).state, State::InGit { .. }));
    assert_eq!((t.last("s", "q.md").unwrap(), t.text("p")), (None, None));
    // An old copy that somebody commits again doesn't come back.
    t.by_hand("q.md", Some("words nobody may see, newer\n"));
    t.commits();
    assert_eq!(t.text("q"), None);
    t.same_again();
    // One that was never in Git.
    t.put("s4", "r.md", Some("other words\n"));
    let done = t
        .purge("s", t.newer("s5", "r.md", None), Value::Null, &|_| Ok(()))
        .unwrap();
    assert_eq!((done.state, t.text("r")), (State::Over, None));
    t.commits();
    assert!(!t.history().contains("other words"));
    t.same_again();
}

#[test]
fn a_deleted_file_can_be_read_and_written_again() {
    let mut t = Test::new("last");
    t.put("s1", "a.md", Some("newest a\n"));
    t.put("s2", "a.md", None);
    assert_eq!(
        (t.text("a"), t.last("s", "a.md").unwrap().unwrap()),
        (None, b"newest a\n".to_vec())
    );
    t.commits();
    assert_eq!(
        (t.in_git("a.md"), t.last("s", "a.md").unwrap().unwrap()),
        (None, b"newest a\n".to_vec())
    );
    assert_eq!(t.file("s", "a.md").unwrap().bytes, None);
    assert_eq!(
        (
            t.last("s", "b.md").unwrap(),
            t.last("s", "never.md").unwrap()
        ),
        (None, None)
    );
    t.put("s3", "a.md", Some("newest a\n"));
    t.commits();
    assert_eq!(
        (t.text("a"), t.last("s", "a.md").unwrap()),
        (Some("newest a\n".into()), None)
    );
    t.same_again();
}

#[test]
fn a_source_whose_history_was_cut_or_that_is_new_is_read_whole() {
    let mut t = Test::new("anew");
    t.put("s1", "a.md", Some("saved\n"));
    t.commits();
    t.put("s2", "c.md", Some("waits\n"));
    git(&t.repo(), &["checkout", "-q", "--orphan", "other"]);
    git(&t.repo(), &["rm", "-q", "--cached", "a.md"]);
    std::fs::remove_file(t.repo().join("a.md")).unwrap();
    git(&t.repo(), &["commit", "-q", "-m", "all in one"]);
    git(&t.repo(), &["branch", "-q", "-M", "other", "main"]);
    assert_eq!(t.text("a").unwrap(), "saved\n");
    t.commits();
    assert_eq!(
        (t.text("a"), t.text("b").unwrap()),
        (None, "text b\n- likes tea\n".into())
    );
    assert_eq!(t.in_git("c.md").unwrap(), "waits\n");
    // Made again, the brain can't know that Git ever had the save. It's held, so somebody decides.
    t.made_again();
    t.commits();
    assert_eq!(
        (t.text("a"), t.state("s1")),
        (None, State::Held(Held::Conflict))
    );
    // A second source beside it, in a repository without a commit.
    let two = t.dir.at("two");
    repository(&two);
    t.places.push(place("two", &two));
    t.open();
    let one = save("t1", "a.md", Base::Nothing, Some("two's a"));
    t.save("two", one, Value::Null, &|_| Ok(())).unwrap();
    assert!(!t.round("s").unwrap() && t.round("two").unwrap());
    assert_eq!(git(&two, &["show", "main:a.md"]), "two's a");
    assert_eq!(t.text("a"), None);
}

#[test]
fn two_brains_with_one_remote_have_the_same_in_the_end() {
    let mut t = Test::new("push");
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
    let other = t.dir.at("other");
    git(
        &t.dir.0,
        &[
            "clone",
            "-q",
            bare.to_str().unwrap(),
            other.to_str().unwrap(),
        ],
    );
    // Not by itself.
    t.open();
    t.push("s").unwrap();
    assert!(!t.now("s").unwrap().pushes);
    let pushed = |root: &std::path::Path| Place {
        push: Push::Usual,
        ..place("s", root)
    };
    t.places = vec![pushed(&t.repo())];
    t.open();
    let two = Brain::open(&t.dir.at("brain two"), &[pushed(&other)], &quiet()).unwrap();
    assert!(t.now("s").unwrap().pushes);
    t.put("s1", "a.md", Some("one's a\n"));
    two.save(
        "s",
        save(
            "s2",
            "b.md",
            two.file("s", "b.md").unwrap().base,
            Some("two's b\n"),
        ),
        Value::Null,
        &|_| Ok(()),
    )
    .unwrap();
    for b in [&*t, &two] {
        b.round("s").unwrap();
        b.push("s").unwrap();
    }
    assert!(matches!(t.state("s1"), State::InGit { pushed: true, .. }));
    t.push("s").unwrap();
    t.commits();
    two.round("s").unwrap();
    let head = |b: &Brain| {
        b.engine()
            .store
            .snapshot()
            .unwrap()
            .unchecked()
            .followed("s")
            .unwrap()
    };
    assert_eq!(head(&t), head(&two));
    assert_eq!(t.text("b").unwrap(), "two's b\n");
    // It isn't reached.
    std::fs::rename(&bare, t.dir.at("away")).unwrap();
    t.put("s3", "a.md", Some("later\n"));
    t.commits();
    t.push("s").unwrap();
    assert!(t.now("s").unwrap().push.is_some());
    assert!(matches!(t.state("s3"), State::InGit { pushed: false, .. }));
    std::fs::rename(t.dir.at("away"), &bare).unwrap();
    t.push("s").unwrap();
    assert_eq!(t.now("s").unwrap().push, None);
    assert!(matches!(t.state("s3"), State::InGit { pushed: true, .. }));
}

#[test]
fn a_push_that_goes_nowhere_or_is_refused_says_so() {
    let mut t = Test::new("push refused");
    let usual = Place {
        push: Push::Usual,
        ..place("s", &t.repo())
    };
    let why = |t: &Test| t.now("s").unwrap().push.unwrap_or_default();
    t.places = vec![usual];
    t.open();
    assert!(why(&t).contains("has no remote"), "{}", why(&t));
    t.put("s1", "a.md", Some("a\n"));
    t.commits();
    let bare = t.dir.at("bare");
    git(&t.dir.0, &["init", "-q", "--bare", bare.to_str().unwrap()]);
    let there = || {
        git(
            &bare,
            &["for-each-ref", "--format=%(refname) %(objectname)"],
        )
    };
    let add = ["remote", "add", "origin", bare.to_str().unwrap()];
    git(&t.repo(), &add);
    t.push("s").unwrap();
    assert!(
        why(&t).contains("main has no upstream branch"),
        "{}",
        why(&t)
    );
    assert!(matches!(t.state("s1"), State::InGit { pushed: false, .. }));
    assert_eq!(there(), "");
    // Another name there.
    git(&t.repo(), &["config", "branch.main.remote", "origin"]);
    git(
        &t.repo(),
        &["config", "branch.main.merge", "refs/heads/notes"],
    );
    t.push("s").unwrap();
    assert_eq!(why(&t), "");
    assert!(matches!(t.state("s1"), State::InGit { pushed: true, .. }));
    assert!(there().starts_with("refs/heads/notes "), "{}", there());
    // The owner allows no more, and has a look at each commit.
    let was = there();
    let hook = |name: &str| {
        let at = t.repo().join(".git/hooks").join(name);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(
            &at,
            "#!/bin/sh\necho 'not from this machine [rejected]' >&2\nexit 1\n",
        )
        .unwrap();
        std::fs::set_permissions(&at, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    };
    hook("pre-push");
    hook("pre-commit");
    t.put("s2", "a.md", Some("a, later\n"));
    t.commits();
    t.push("s").unwrap();
    assert!(why(&t).contains("not from this machine"), "{}", why(&t));
    assert!(matches!(t.state("s2"), State::InGit { pushed: false, .. }));
    assert_eq!(there(), was);
    t.open();
    assert_eq!(t.now("s").unwrap().skipped_hooks, ["pre-commit"]);
    std::fs::remove_file(t.repo().join(".git/hooks/pre-push")).unwrap();
    t.push("s").unwrap();
    assert_eq!(why(&t), "");
    assert_ne!(there(), was);
}

#[test]
fn a_deleted_page_can_be_read_and_purged_by_its_name() {
    let mut t = Test::new("brain-deleted-purged");
    let base = || save("x", "x", Base::Nothing, None);
    for (n, lost) in [false, true].into_iter().enumerate() {
        let (path, text) = (format!("Old/Plan {n}.md"), format!("nobody may see {n}\n"));
        let slug = format!("old/plan {n}");
        t.by_hand(&path, Some(&text));
        t.commits();
        t.put(&format!("d{n}"), &path, None);
        t.commits();
        assert_eq!(t.path("s", &slug).unwrap(), path);
        assert_eq!(t.last("s", &path).unwrap().unwrap(), text.as_bytes());
        if lost {
            t.made_again();
        }
        let mut s = base();
        (s.id, s.files[0].path) = (format!("p{n}"), path.clone());
        t.purge("s", s, Value::Null, &|_| Ok(())).unwrap();
        for made_again in [false, true] {
            if made_again {
                t.made_again();
            }
            assert_eq!(t.last("s", &path).unwrap(), None);
            // Nor if somebody puts the file back.
            t.by_hand(&path, Some(&text));
            t.commits();
            assert_eq!(t.text(&slug), None);
            t.by_hand(&path, None);
            t.commits();
        }
    }
}

#[test]
fn a_purge_takes_only_what_was_seen() {
    let t = Test::new("brain-purge-seen");
    let purge = t.newer("p1", "a.md", None);
    t.put("s1", "a.md", Some("newer\n"));
    let done = t.purge("s", purge, Value::Null, &|_| Ok(()));
    assert_eq!(refused(done), "changed_meanwhile: a.md");
    assert_eq!(t.text("a").unwrap(), "newer\n");
}

#[test]
fn a_deleted_private_page_keeps_its_name() {
    let mut t = Test::new("brain-deleted-private");
    let secret = "private\nthe only copy\n";
    t.put("s1", "draft.md", Some(secret));
    t.put("s2", "draft.md", None);
    for made_again in [false, true] {
        if made_again {
            t.made_again();
        }
        for text in ["bob's\n", "world\nbob's\n"] {
            let s = t.newer("b1", "draft.md", Some(text));
            assert!(refused(t.go(s)).starts_with("name_taken"));
        }
        assert_eq!(t.last("s", "draft.md").unwrap().unwrap(), secret.as_bytes());
    }
    t.put("s3", "draft.md", Some(secret));
    assert!(t.sees("owner", "draft") && !t.sees("bob", "draft"));
}

#[test]
fn a_page_with_the_name_of_a_purged_one_is_there_in_a_new_store() {
    let mut t = Test::new("brain-purged-name");
    t.put("s1", "r.md", Some("never in git\n"));
    let purge = t.newer("p1", "r.md", None);
    t.purge("s", purge.clone(), Value::Null, &|_| Ok(()))
        .unwrap();
    t.put("s2", "r.md", Some("another one\n"));
    t.commits();
    t.same_again();
    assert_eq!(t.text("r").unwrap(), "another one\n");
    // Nothing in Git tells of that purge. Asked for again, it takes only the page it was about.
    let again = t.purge("s", purge, Value::Null, &|_| Ok(()));
    assert_eq!(refused(again), "changed_meanwhile: r.md");
    assert_eq!(t.text("r").unwrap(), "another one\n");
}

#[test]
fn a_persons_line_stays_when_a_page_is_opened_again() {
    for lost in [false, true] {
        let mut t = Test::new(&format!("brain-opened-{lost}"));
        t.put("s1", "a.md", Some("private\ntext a\n\nend a\nmine\n"));
        t.by_hand("a.md", Some("a person's line\ntext a\n\nend a\n"));
        t.commits();
        if lost {
            t.made_again();
        }
        t.put("s2", "a.md", Some("world\ntext a\n\nend a\nmine\n"));
        t.commits();
        // Both changed the line above the first.
        assert_eq!(t.state("s2"), State::Held(Held::Conflict));
        assert!(t.in_git("a.md").unwrap().starts_with("a person's line"));

        t.put("s3", "b.md", Some("private\ntext b\n- likes tea\n"));
        t.by_hand("b.md", Some("text b\n- likes tea\n\n\n\nhis\n"));
        t.commits();
        t.put("s4", "b.md", Some("world\ntext b\n- likes tea\n"));
        t.commits();
        assert_eq!(
            t.in_git("b.md").unwrap(),
            "world\ntext b\n- likes tea\n\n\n\nhis\n"
        );
    }
}

#[test]
fn a_commit_that_names_a_save_of_another_source_or_a_private_one_lands_nothing() {
    let mut t = Test::new("brain-named");
    t.b = None;
    repository(&t.dir.at("other"));
    t.places.push(Place {
        source: "o".into(),
        ..t.places[0].clone()
    });
    t.places[1].root = t.dir.at("other");
    t.open();
    t.source("o", "");
    t.put("p1", "secret.md", Some("private\nonly copy\n"));
    let new = save("o1", "x.md", Base::Nothing, Some("x\n"));
    t.save("o", new, Value::Null, &|_| Ok(())).unwrap();
    for lost in [false, true] {
        let names = "hello\n\nGbrain-Save: p1 00\nGbrain-Save: o1 00";
        git(&t.repo(), &["commit", "-q", "--allow-empty", "-m", names]);
        if lost {
            t.made_again();
        }
        t.commits();
        assert_eq!(t.state("p1"), State::Private);
        assert_eq!(t.state("o1"), State::Waiting(None));
        assert_eq!(t.text("secret").unwrap(), "private\nonly copy\n");
    }
    t.round("o").unwrap();
    assert!(matches!(t.state("o1"), State::InGit { .. }));
}

#[test]
fn a_save_that_a_person_committed_with_a_line_of_his_own_is_there_once() {
    for (n, at) in ["one\n", "NEW\n", "two\n"].into_iter().enumerate() {
        // He has it from a pass that was cut short, or has read it here.
        for (twice, cut) in [(false, true), (true, true), (false, false), (true, false)] {
            let mut t = Test::new(&format!("brain-once-{n}-{twice}-{cut}"));
            let dies = Arc::new(AtomicBool::new(false));
            let step = dies.clone();
            t.options.step = Arc::new(move |s| {
                assert!(!(s == "files written" && step.load(SeqCst)));
            });
            t.open();
            t.put("s0", "a.md", Some("one\ntwo\n"));
            t.commits();
            t.put("s1", "a.md", Some("one\nNEW\ntwo\n"));
            if twice {
                t.put("s2", "a.md", Some("one\nNEW\nMORE\ntwo\n"));
            }
            if cut {
                dies.store(true, SeqCst);
                assert!(catch_unwind(AssertUnwindSafe(|| t.commits())).is_err());
                dies.store(false, SeqCst);
                // The brain that died is gone.
                t.open();
            }
            let there = t.text("a").unwrap();
            let his = there.replacen(at, &format!("{at}HAND\n"), 1);
            t.by_hand("a.md", Some(&his));
            t.commits();
            for made_again in [false, true] {
                if made_again {
                    t.made_again();
                    t.commits();
                }
                assert_eq!(t.in_git("a.md").unwrap(), his);
                if at == "two\n" {
                    let state = t.state("s1");
                    assert!(
                        matches!(state, State::InGit { .. }),
                        "{made_again} {state:?}"
                    );
                    assert!(t.engine().waiting("s").is_empty());
                } else {
                    // Right beside the save's line, his can change what that one means, so somebody looks at both.
                    assert_eq!(t.state("s1"), State::Held(Held::Conflict));
                    assert_eq!(t.text("a").unwrap(), his);
                }
            }
        }
    }
}

#[test]
fn a_persons_commit_that_a_power_cut_damaged_can_be_taken_back() {
    let mut t = Test::new("brain-damaged");
    t.put("s1", "a.md", Some("one\n"));
    t.commits();
    let good = git(&t.repo(), &["rev-parse", "main"]);
    t.by_hand("his.md", Some("his\n"));
    t.commits();
    t.put("s2", "c.md", Some("two\n"));
    t.put("s3", "a.md", Some("one\nmore\n"));
    let his = git(&t.repo(), &["rev-parse", "main"]);
    let object = format!(".git/objects/{}/{}", &his[..2], his[2..].trim());
    let object = t.repo().join(object);
    std::fs::remove_file(&object).unwrap();
    std::fs::write(&object, "").unwrap();
    t.b = None;
    t.open();
    assert!(t.round("s").is_err());
    let now = t.now("s").unwrap();
    let why = now.trouble.unwrap();
    assert!(why.contains(his.trim()), "{why}");
    assert!(t.file("s", "d.md").is_err());
    assert_eq!(t.state("s2"), State::Waiting(None));
    assert_eq!(
        t.text("a").unwrap() + &t.text("c").unwrap(),
        "one\nmore\ntwo\n"
    );

    // He goes back to the commit before. His file is still in the checkout.
    git(
        &t.repo(),
        &["update-ref", "refs/heads/main", good.trim(), his.trim()],
    );
    t.commits();
    assert_eq!(t.in_git("c.md").unwrap(), "two\n");
    assert!(t.in_git("his.md").is_none() && t.repo().join("his.md").exists());
    // Nobody can say any more what this one was made from.
    assert_eq!(t.state("s3"), State::Held(Held::Conflict));
    assert_eq!(t.state("s1"), {
        let commit = good.trim().into();
        State::InGit {
            commit,
            pushed: false,
        }
    });
    t.made_again();
    t.commits();
    assert_eq!(t.state("s3"), State::Held(Held::Conflict));
    assert_eq!(t.text("a").unwrap(), "one\n");
}

/// It says so, instead of looking for the branch for ever.
#[test]
fn a_source_whose_branch_has_another_name_now_says_so() {
    let t = Test::new("branch-gone");
    t.commits();
    git(&t.repo(), &["branch", "-m", "main", "trunk"]);
    let s = t.newer("s1", "a.md", Some("saved\n"));
    let t = Arc::new(t);
    let (tell, done) = std::sync::mpsc::channel();
    let other = t.clone();
    std::thread::spawn(move || tell.send(refused(other.round("s"))));
    let why = done
        .recv_timeout(std::time::Duration::from_secs(20))
        .unwrap();
    assert!(why.starts_with("branch_missing"), "{why}");
    assert_eq!(t.now("s").unwrap().trouble.unwrap(), why);
    // What was confirmed is read, and goes there once the branch is back.
    t.go(s).unwrap();
    assert_eq!(t.text("a").unwrap(), "saved\n");
    git(&t.repo(), &["branch", "-m", "trunk", "main"]);
    t.commits();
    assert!(matches!(t.state("s1"), State::InGit { .. }));
}

/// Only Git waits for him.
#[test]
fn a_save_is_read_at_once_while_somebody_writes_the_message_of_a_commit() {
    let mut t = Test::new("writes-a-message");
    t.b = None;
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    t.commits();
    let (begun, go) = (t.dir.at("begun"), t.dir.at("go"));
    let (b, g) = (begun.display(), go.display());
    let editor = format!(
        "touch {b}; n=0; while [ $n -lt 1000 ] && [ ! -e {g} ]; do n=$((n+1)); sleep 0.02; done; echo his words > \"$1\"\n"
    );
    std::fs::write(t.dir.at("editor"), editor).unwrap();
    edit(&t.repo().join("b.md"), "by hand\n");
    git(&t.repo(), &["add", "b.md"]);
    // So that the commit before is older, also where files have the time only to some milliseconds.
    std::thread::sleep(std::time::Duration::from_millis(20));
    let editor = format!("core.editor=sh {}", t.dir.at("editor").display());
    let mut his = std::process::Command::new("git")
        .current_dir(t.repo())
        .args(["-c", "user.name=person", "-c", "user.email=p@example.com"])
        .args(["-c", &editor, "commit", "-q"])
        .spawn()
        .unwrap();
    while !begun.exists() {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let head = git(&t.repo(), &["rev-parse", "HEAD"]);
    t.put("s1", "a.md", Some("saved meanwhile\n"));
    for _ in 0..2 {
        assert_eq!(t.text("a").unwrap(), "saved meanwhile");
        assert!(t.sees("bob", "a"));
        t.commits();
    }
    let v = t.engine().store.snapshot().unwrap();
    let page = v.unchecked().page_at("s", "a").unwrap().unwrap();
    let parts = v.unchecked().children::<Chunk>(page).unwrap();
    assert!(
        parts
            .iter()
            .any(|(_, c)| c.text.contains("saved meanwhile"))
    );
    assert_eq!(git(&t.repo(), &["rev-parse", "HEAD"]), head);
    assert!(t.now("s").unwrap().waits["s1"].contains("writing the message"));
    std::fs::write(&go, "").unwrap();
    assert!(his.wait().unwrap().success());
    t.commits();
    assert!(matches!(t.state("s1"), State::InGit { .. }));
    assert_eq!(t.text("b").unwrap(), "by hand");
}

/// Somebody took a file out of the remote's history. The folder here still has it, and neither a push nor a merge brings it back.
#[test]
fn what_was_taken_out_of_the_remote_stays_out() {
    let cases = ["the last commit", "one in the middle", "pushed by hand", "noted before", "known from elsewhere", "the whole branch"];
    for (n, case) in cases.into_iter().enumerate() {
        let mut t = Test::new(&format!("replaced {n}"));
        let (bare, two) = (t.dir.at("bare"), t.dir.at("two"));
        t.places = vec![Place { push: Push::Usual, ..place("s", &t.repo()) }];
        git(&t.dir.0, &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()]);
        git(&t.repo(), &["remote", "add", "origin", bare.to_str().unwrap()]);
        for (name, value) in [("branch.main.remote", "origin"), ("branch.main.merge", "refs/heads/main")] {
            git(&t.repo(), &["config", name, value]);
        }
        t.open();
        t.put("s1", "a.md", Some("a\n"));
        t.commits();
        t.push("s").unwrap();
        let by_hand = case == "pushed by hand";
        if by_hand {
            t.b = None;
            edit(&t.repo().join("gone.md"), "taken out\n");
            git(&t.repo(), &["add", "gone.md"]);
            git(&t.repo(), &["commit", "-qm", "by hand"]);
            git(&t.repo(), &["push", "-q"]);
        } else {
            t.put("s2", "gone.md", Some("taken out\n"));
            t.commits();
            t.push("s").unwrap();
        }
        let taken_out = git(&bare, &["rev-parse", "main"]).trim().to_string();
        if case == "one in the middle" {
            t.put("s3", "b.md", Some("b\n"));
            t.commits();
            t.push("s").unwrap();
        }
        t.b = None;
        // What an earlier version kept, or another program.
        let forget = |name: &str| drop(git(&t.repo(), &["update-ref", "-d", name]));
        let own = "refs/worktree/gbrain";
        if ["noted before", "known from elsewhere"].contains(&case) {
            forget(&format!("{own}/had/origin/main"));
            forget("refs/remotes/origin/main");
            let _ = std::fs::remove_file(t.repo().join(".git/logs/refs/remotes/origin/main"));
        }
        if case == "known from elsewhere" {
            forget(&format!("{own}/remotes/origin/main"));
            t.places[0].remote_had = vec![taken_out.clone()];
        }
        git(&t.dir.0, &["clone", "-q", bare.to_str().unwrap(), "two"]);
        if case == "the whole branch" {
            git(&bare, &["update-ref", "-d", "refs/heads/main"]);
        } else {
            git(&two, &["reset", "-q", "--hard", &format!("{taken_out}~1")]);
            if n % 2 == 1 {
                edit(&two.join("theirs.md"), "theirs\n");
                git(&two, &["add", "-A"]);
                git(&two, &["commit", "-qm", "theirs"]);
            }
            git(&two, &["push", "-q", "--force"]);
        }
        let there = || git(&bare, &["for-each-ref"]);
        let was = there();
        t.open();
        for again in 0..3 {
            t.put(&format!("later-{again}"), &format!("later-{again}.md"), Some("later\n"));
            t.commits();
            let _ = t.push("s");
            assert_eq!(there(), was, "{case}");
            let why = t.now("s").unwrap().push.unwrap();
            assert!(why.starts_with("remote_replaced"), "{case}: {why}");
            t.sync("s", true).unwrap();
            assert_eq!(there(), was, "{case}");
            assert_eq!(t.text("gone").unwrap(), "taken out\n");
            assert!(!t.repo().join("theirs.md").exists());
            assert!(matches!(t.state(&format!("later-{again}")), State::InGit { pushed: false, .. }));
            if again == 1 {
                t.b = None;
                t.open();
                let at_once = t.now("s").unwrap().push.unwrap_or_default();
                assert!(case == "the whole branch" || at_once == why, "{case}: {at_once}");
            }
        }
        // Both ways out that it names.
        let why = t.now("s").unwrap().push.unwrap();
        let repo = t.repo();
        let run = |after: &str| {
            let all = why.split(after).nth(1).unwrap().split(". It keeps").next().unwrap();
            let all = &all[all.find("git ").unwrap()..];
            let all = all.replace("git ", "git -c user.name=a -c user.email=a@localhost ");
            let done = std::process::Command::new("sh").arg("-c").arg(all).current_dir(&repo).output().unwrap();
            assert!(done.status.success(), "{case}: {done:?}");
        };
        let back = by_hand || case == "the whole branch";
        // They name the branch: another one may be checked out.
        t.b = None;
        let before = git(&t.repo(), &["rev-parse", "main"]).trim().to_string();
        git(&t.repo(), &["switch", "-q", "-c", "other", "main~1"]);
        run(if case == "the whole branch" { "once in " } else if back { "again, run this in " } else { "run this in " });
        git(&t.repo(), &["switch", "-q", "main"]);
        assert_eq!(git(&t.repo(), &["rev-parse", "other"]), git(&t.repo(), &["rev-parse", &format!("{before}~1")]));
        t.open();
        t.commits();
        t.push("s").unwrap();
        assert_eq!(t.now("s").unwrap().push, None, "{case}");
        assert_eq!(git(&bare, &["rev-parse", "main"]), git(&t.repo(), &["rev-parse", "main"]));
        let has = git(&bare, &["log", "--all", "--format=%H", "--", "gone.md"]);
        assert_eq!(!has.is_empty(), back, "{case}");
        assert_eq!(t.text("gone").is_some(), back, "{case}");
        assert_eq!(git(&bare, &["show", "main:later-2.md"]), "later\n");
        assert_eq!(t.text("theirs").is_some(), n % 2 == 1 && !back, "{case}");
        assert_eq!(git(&t.repo(), &["status", "--porcelain"]), "");
    }
}

/// Nobody knows what the remote had, or only Git's own log of it does, or the folder here is behind it. It waits, however often it looks.
/// It was taken out there long after it came, and this repository was fetched a thousand times before and after.
#[test]
fn what_the_remote_had_long_ago_is_not_forgotten() {
    for is_gone in [false, true] {
        let mut t = Test::new(&format!("had long ago {is_gone}"));
        let bare = t.dir.at("bare");
        t.places = vec![Place { push: Push::Usual, ..place("s", &t.repo()) }];
        git(&t.dir.0, &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()]);
        git(&t.repo(), &["remote", "add", "origin", bare.to_str().unwrap()]);
        for (name, value) in [("branch.main.remote", "origin"), ("branch.main.merge", "refs/heads/main")] {
            git(&t.repo(), &["config", name, value]);
        }
        t.open();
        for name in ["a", "gone"] {
            t.put(name, &format!("{name}.md"), Some("text\n"));
            t.commits();
            t.push("s").unwrap();
        }
        t.b = None;
        let of = |name: &str| git(&bare, &["rev-parse", name]).trim().to_string();
        let (old, had) = (of("main~1"), of("main"));
        // Afterwards the remote had something that was never here, so only the log tells what else it had.
        let empty = git(&bare, &["hash-object", "-t", "tree", "-w", "/dev/null"]).trim().to_string();
        let other = git(&bare, &["-c", "user.name=a", "-c", "user.email=a@localhost", "commit-tree", "-m", "other", &empty]).trim().to_string();
        git(&t.repo(), &["fetch", "-q", bare.to_str().unwrap(), "main"]);
        git(&bare, &["update-ref", "refs/heads/other", &other]);
        git(&t.repo(), &["fetch", "-q", bare.to_str().unwrap(), "other"]);
        git(&bare, &["update-ref", "-d", "refs/heads/other"]);
        let now = if is_gone { &other } else { &old };
        for name in ["refs/remotes/origin/main", "refs/worktree/gbrain/had/origin/main", "refs/worktree/gbrain/remotes/origin/main"] {
            git(&t.repo(), &["update-ref", name, now]);
        }
        let line = |a: &str, b: &str| format!("{a} {b} a <a@localhost> 1700000000 +0000\tfetch\n");
        let log = [line(now, now).repeat(1200), line(now, &had), line(&had, now), line(now, now).repeat(1200)].concat();
        std::fs::write(t.repo().join(".git/logs/refs/remotes/origin/main"), log).unwrap();
        git(&bare, &["update-ref", "refs/heads/main", &old]);
        if is_gone {
            git(&bare, &["update-ref", "-d", "refs/heads/main"]);
        }
        let was = git(&bare, &["for-each-ref"]);
        t.open();
        t.put("later", "later.md", Some("later\n"));
        t.commits();
        let _ = t.push("s");
        assert_eq!(git(&bare, &["for-each-ref"]), was, "{is_gone}");
        let why = t.now("s").unwrap().push.unwrap();
        assert!(why.starts_with("remote_replaced"), "{is_gone}: {why}");
    }
}
#[test]
fn what_the_remote_had_is_not_forgotten() {
    let cases = ["other commits", "an older commit", "only in the log", "gone, and behind here"];
    for (n, case) in cases.into_iter().enumerate() {
        let mut t = Test::new(&format!("had {n}"));
        let bare = t.dir.at("bare");
        t.places = vec![Place { push: Push::Usual, ..place("s", &t.repo()) }];
        git(&t.dir.0, &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()]);
        if case == "only in the log" {
            git(&t.repo(), &["refs", "migrate", "--ref-format=reftable"]);
        }
        git(&t.repo(), &["remote", "add", "origin", bare.to_str().unwrap()]);
        for (name, value) in [("branch.main.remote", "origin"), ("branch.main.merge", "refs/heads/main")] {
            git(&t.repo(), &["config", name, value]);
        }
        t.open();
        for name in ["a", "b", "gone"] {
            if case == "only in the log" {
                edit(&t.repo().join(format!("{name}.md")), "text\n");
                git(&t.repo(), &["add", "-A"]);
                git(&t.repo(), &["commit", "-qm", name]);
                git(&t.repo(), &["push", "-q"]);
                continue;
            }
            t.put(name, &format!("{name}.md"), Some("text\n"));
            t.commits();
            t.push("s").unwrap();
            assert_eq!(t.now("s").unwrap().push, None, "{case} {name}");
        }
        t.b = None;
        let old = git(&bare, &["rev-parse", "main~1"]).trim().to_string();
        let forget = |name: &str| drop(git(&t.repo(), &["update-ref", "-d", name]));
        forget("refs/worktree/gbrain/remotes/origin/main");
        let no_log = || {
            forget("refs/remotes/origin/main");
            let _ = std::fs::remove_file(t.repo().join(".git/logs/refs/remotes/origin/main"));
        };
        if case == "gone, and behind here" {
            no_log();
            git(&t.repo(), &["reset", "-q", "--hard", "main~1"]);
            git(&bare, &["update-ref", "-d", "refs/heads/main"]);
        } else {
            forget("refs/worktree/gbrain/had/origin/main");
            if case == "only in the log" {
                // As a `git fetch` by hand leaves it.
                git(&bare, &["update-ref", "refs/heads/main", &old]);
                git(&t.repo(), &["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
            } else {
                no_log();
                git(&bare, &["update-ref", "refs/heads/main", &old]);
            }
            if case == "other commits" {
                git(&t.dir.0, &["clone", "-q", bare.to_str().unwrap(), "two"]);
                let two = t.dir.at("two");
                edit(&two.join("theirs.md"), "theirs\n");
                git(&two, &["add", "-A"]);
                git(&two, &["commit", "-qm", "theirs"]);
                git(&two, &["push", "-q"]);
            }
        }
        let there = || git(&bare, &["for-each-ref"]);
        let was = there();
        t.open();
        let kind = if n < 2 { "remote_unknown" } else { "remote_replaced" };
        for again in 0..4 {
            t.put(&format!("later-{again}"), &format!("later-{again}.md"), Some("later\n"));
            t.commits();
            let _ = t.push("s");
            t.sync("s", true).unwrap();
            assert_eq!(there(), was, "{case}");
            let why = t.now("s").unwrap().push.unwrap();
            assert!(why.starts_with(kind), "{case}: {why}");
            assert!(!t.repo().join("theirs.md").exists());
            if again == 1 {
                t.b = None;
                t.open();
            }
        }
        if n < 2 {
            let why = t.now("s").unwrap().push.unwrap();
            t.b = None;
            let all = why.split("run this in ").nth(1).unwrap();
            let all = all[all.find("git ").unwrap()..].replace("git ", "git -c user.name=a -c user.email=a@localhost ");
            let done = std::process::Command::new("sh").arg("-c").arg(all).current_dir(t.repo()).output().unwrap();
            assert!(done.status.success(), "{case}: {done:?}");
            t.open();
            t.put("last", "last.md", Some("last\n"));
            t.commits();
            t.push("s").unwrap();
            assert_eq!(t.now("s").unwrap().push, None, "{case}");
            assert_eq!(git(&bare, &["show", "main:last.md"]), "last\n");
            assert_eq!(git(&bare, &["show", "main:gone.md"]), "text\n");
        }
    }
}
