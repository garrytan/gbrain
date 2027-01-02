//! Folders that `gbrain.yml` keeps out of Git. The file can say so at any time, and whatever is saved there from then on is in no commit.
//!
//! 1. Protects: what the user keeps out of Git. A commit that has it can't be taken back once it's pushed.
//! 2. Fails when: a page of such a folder gets into a commit after the file named it, is gone because somebody took it out of Git, or can't be read.
//! 3. Real Git, and a real store that is opened and made again.

mod common;
use common::*;
use gbrain_git::{Base, Bytes};
use gbrain_records::access::Caller;
use gbrain_sources::{Move, State};
use serde_json::Value;

fn says(t: &Test, text: &str) {
    edit(&t.repo().join("gbrain.yml"), text);
}
const RAW: &str = "storage:\n  db_only:\n    - Raw/\n";
fn stays(t: &Test, id: &str, path: &str, text: &str) {
    let before = t.in_git(path);
    t.put(id, path, Some(text));
    t.commits();
    assert_eq!((t.state(id), t.in_git(path)), (State::Private, before));
    assert_eq!(t.text(path.strip_suffix(".md").unwrap()).as_deref(), Some(text));
}
fn goes(t: &Test, id: &str, path: &str, text: &str) {
    t.put(id, path, Some(text));
    t.commits();
    assert_eq!(t.in_git(path).as_deref(), Some(text), "{:?}", t.now("s"));
}

#[test]
fn a_folder_that_is_named_later_stays_out_from_then_on() {
    let mut t = Test::new("later");
    goes(&t, "s1", "raw/old.md", "one\ntwo\nthree\n");
    says(&t, RAW);
    stays(&t, "s2", "raw/new.md", "only here-1\n");
    stays(&t, "s3", "raw/old.md", "one\ntwo\nonly here-2\n");
    goes(&t, "s4", "rawer.md", "goes there\n");
    t.same_again();
    stays(&t, "s5", "raw/new.md", "only here-3\n");
    stays(&t, "s6", "raw/after.md", "only here-4\n");
    // It can be deleted, and Git hears nothing of it.
    t.put("s7", "raw/after.md", None);
    t.commits();
    assert_eq!(t.text("raw/after"), None);
    stays(&t, "s7b", "raw/after.md", "only here-5\n");
    // One that Git has goes there too when it's deleted.
    t.put("s7c", "raw/old.md", None);
    t.commits();
    assert_eq!((t.text("raw/old"), t.in_git("raw/old.md")), (None, None));
    assert!(!t.history().contains("only here"), "{}", t.history());
    t.same_again();
    // No folder any more, as on the other engines. What was kept out stays out until somebody commits it.
    says(&t, "storage:\n  db_only: []\n");
    goes(&t, "s8", "raw/last.md", "in Git again\n");
    assert!(!t.history().contains("only here"), "{}", t.history());
    t.same_again();
}

#[test]
fn while_nobody_can_tell_which_folders_nothing_goes_to_git_and_nothing_is_lost() {
    let mut t = Test::new("unclear");
    says(&t, "storage:\n  db_only: [raw/,\n    media/]\n");
    t.put("s1", "raw/new.md", Some("only here-1\n"));
    t.put("s2", "a.md", Some("goes later\n"));
    t.commits();
    for id in ["s1", "s2"] {
        let State::Waiting(Some(why)) = t.state(id) else { panic!("{:?}", t.state(id)) };
        assert!(why.contains("db_only_unclear") && why.contains("gbrain.yml"), "{why}");
    }
    assert_eq!(t.text("raw/new").as_deref(), Some("only here-1\n"));
    t.open();
    says(&t, RAW);
    t.commits();
    assert_eq!((t.state("s1"), t.in_git("a.md").as_deref()), (State::Private, Some("goes later\n")));
    assert_eq!(t.now("s").unwrap().waits.len(), 0);
    stays(&t, "s3", "raw/new.md", "only here-2\n");
    // What was decided stays so, also if the file is gone.
    std::fs::remove_file(t.repo().join("gbrain.yml")).unwrap();
    t.same_again();
    t.commits();
    assert_eq!(t.state("s1"), State::Private);
    assert!(!t.history().contains("only here"), "{}", t.history());
}

/// Each step that changes what waits writes all of it once more, and that can be a file of a GB.
#[test]
fn what_waits_for_a_folder_that_is_named_then_stays_in_one_step() {
    let mut t = Test::new("one-step");
    says(&t, "storage:\n  db_only: [raw/,\n    media/]\n");
    for n in 0..20 {
        t.put(&format!("s{n}"), &format!("raw/{n}.md"), Some("only here\n"));
    }
    t.commits();
    says(&t, RAW);
    let applied = |t: &Test| t.engine().store.snapshot().unwrap().applied;
    let before = applied(&t);
    t.commits();
    assert_eq!(applied(&t) - before, 1);
    for n in 0..20 {
        assert_eq!(t.state(&format!("s{n}")), State::Private);
    }
    t.same_again();
    assert!(!t.history().contains("only here"), "{}", t.history());
}

#[test]
fn a_page_that_somebody_takes_out_of_git_for_that_stays_in_the_brain() {
    let mut t = Test::new("untracked");
    t.by_hand("raw/one.md", Some("the first\n"));
    t.by_hand("raw/two.md", Some("private\nthe second\n"));
    t.by_hand("c.md", Some("the third\n"));
    t.commits();
    says(&t, RAW);
    git(&t.repo(), &["rm", "-rq", "--cached", "raw", "c.md"]);
    git(&t.repo(), &["add", "gbrain.yml"]);
    git(&t.repo(), &["commit", "-qm", "out"]);
    t.commits();
    assert_eq!(t.text("raw/one").as_deref(), Some("the first\n"));
    assert_eq!((t.sees("owner", "raw/two"), t.sees("bob", "raw/two"), t.text("c")), (true, false, None));
    t.same_again();
    stays(&t, "s1", "raw/one.md", "only here\n");
    t.same_again();
    assert!(!t.history().contains("only here"), "{}", t.history());
}

#[test]
fn a_source_whose_private_pages_go_to_git_keeps_its_folders_out_too() {
    let mut t = Test::new("whole-private");
    t.source("s", "alice");
    goes(&t, "s1", "p.md", "private\nin its own repository\n");
    says(&t, RAW);
    stays(&t, "s2", "raw/new.md", "private\nonly here-1\n");
    stays(&t, "s3", "raw/open.md", "only here-2\n");
    stays(&t, "s4", "raw/new.md", "private\nonly here-3\n");
    t.put("s5", "raw/open.md", None);
    t.commits();
    assert_eq!(t.text("raw/open"), None);
    goes(&t, "s6", "p.md", "private\nand again\n");
    assert!(!t.history().contains("only here"), "{}", t.history());
    t.same_again();
}

#[test]
fn a_private_page_that_is_opened_there_stays_out() {
    let mut t = Test::new("opened");
    says(&t, RAW);
    stays(&t, "s1", "raw/p.md", "private\nonly here-1\n");
    assert!(!t.sees("bob", "raw/p"));
    stays(&t, "s2", "raw/p.md", "world\nonly here-2\n");
    assert!(t.sees("bob", "raw/p"));
    assert!(!t.history().contains("only here"), "{}", t.history());
    t.same_again();
}

#[test]
fn a_page_that_moves_there_from_another_source_stays_out() {
    let mut t = Test::new("moves-there");
    let other = t.dir.at("other");
    repository(&other);
    edit(&other.join("x.md"), "only there\n");
    git(&other, &["add", "."]);
    git(&other, &["commit", "-qm", "start"]);
    t.places.push(place("o", &other));
    t.open();
    t.source("o", "");
    says(&t, RAW);
    let m = Move { by: Caller::local(), seen: None, from: "o".into(), path: "x.md".into(), to: "s".into(), new_path: "raw/x.md".into(), opens: false };
    let mut s = save("m1", "x.md", Base::Nothing, None);
    s.files.clear();
    t.move_page(&m, s, Value::Null, &|_| Ok(())).unwrap();
    t.commits();
    t.round("o").unwrap();
    assert_eq!(t.text("raw/x").as_deref(), Some("only there\n"));
    assert!(!t.history().contains("only there"), "{}", t.history());
    assert!(!git(&other, &["ls-files"]).contains("x.md"));
}

#[test]
fn a_source_in_a_folder_of_a_checkout_follows_the_file_of_the_whole_one_too() {
    let mut t = Test::new("inside");
    edit(&t.repo().join("team/a.md"), "text\n");
    git(&t.repo(), &["add", "."]);
    git(&t.repo(), &["commit", "-qm", "team"]);
    t.places = vec![place("s", &t.repo().join("team"))];
    t.b = None;
    std::fs::remove_dir_all(t.dir.at("brain")).unwrap();
    t.open();
    says(&t, "storage:\n  db_only:\n    - team/raw/\n");
    edit(&t.repo().join("team/gbrain.yml"), "storage:\n  db_only:\n    - own/\n");
    for (id, path) in [("s1", "raw/x.md"), ("s2", "own/x.md"), ("s3", "team/raw/x.md")] {
        t.put(id, path, Some("a page\n"));
        t.commits();
        assert_eq!(t.in_git(&format!("team/{path}")).is_some(), id == "s3", "{path}");
    }
}

#[test]
fn a_page_that_gets_a_name_there_goes_there_without_its_new_text() {
    let mut t = Test::new("renamed-there");
    goes(&t, "s1", "a.md", "in Git\n");
    goes(&t, "s2", "b.md", "in Git too\n");
    says(&t, RAW);
    let mut s = save("s3", "raw/a.md", Base::Bytes(Bytes(b"in Git\n".to_vec())), Some("only here-1\n"));
    s.files[0].from = Some("a.md".into());
    t.go(s).unwrap();
    t.commits();
    assert_eq!((t.text("raw/a").as_deref(), t.text("a"), t.in_git("a.md").as_deref()), (Some("only here-1\n"), None, Some("in Git\n")));
    // Private and with its new name, then open while nobody can tell which folders.
    let mut s = save("s4", "raw/b.md", Base::Bytes(Bytes(b"in Git too\n".to_vec())), Some("private\nonly here-2\n"));
    s.files[0].from = Some("b.md".into());
    t.go(s).unwrap();
    says(&t, "storage:\n  db_only: [raw/,\n    media/]\n");
    t.put("s5", "raw/b.md", Some("world\nonly here-3\n"));
    t.commits();
    says(&t, RAW);
    t.commits();
    assert_eq!(t.text("raw/b").as_deref(), Some("world\nonly here-3\n"));
    assert!(!t.history().contains("only here"), "{}", t.history());
    t.same_again();
}

#[test]
fn what_was_saved_there_stays_when_git_gives_the_file_another_name() {
    let mut t = Test::new("renamed-in-git");
    goes(&t, "s1", "raw/old.md", "one\ntwo\nthree\n");
    says(&t, RAW);
    stays(&t, "s2", "raw/old.md", "one\ntwo\nonly here\n");
    std::fs::create_dir_all(t.repo().join("archive")).unwrap();
    git(&t.repo(), &["mv", "raw/old.md", "archive/old.md"]);
    git(&t.repo(), &["commit", "-qm", "moved"]);
    t.commits();
    assert_eq!((t.text("raw/old").as_deref(), t.text("archive/old").as_deref()), (Some("one\ntwo\nonly here\n"), Some("one\ntwo\nthree\n")));
    t.same_again();
}

#[test]
fn pages_stay_however_git_lost_them() {
    let mut t = Test::new("lost");
    for path in ["raw/one.md", "raw/two.md", "raw/three.md"] {
        t.by_hand(path, Some(&format!("{path} said this\n")));
    }
    t.commits();
    says(&t, RAW);
    // Among so many files that nobody looks at each.
    for n in 0..20_001 {
        edit(&t.repo().join(format!("x/{n}.txt")), "x");
    }
    git(&t.repo(), &["rm", "-q", "--cached", "raw/one.md"]);
    git(&t.repo(), &["add", "gbrain.yml", "x"]);
    git(&t.repo(), &["commit", "-qm", "out"]);
    t.commits();
    git(&t.repo(), &["rm", "-q", "--cached", "raw/two.md"]);
    git(&t.repo(), &["commit", "-qm", "Revert \"three\"\n\nThis reverts commit 0123456789012345678901234567890123456789."]);
    t.commits();
    // In a history that was written anew.
    git(&t.repo(), &["rm", "-q", "--cached", "raw/three.md"]);
    git(&t.repo(), &["commit", "-q", "--amend", "-m", "out"]);
    t.commits();
    for path in ["raw/one", "raw/two", "raw/three"] {
        assert_eq!(t.text(path), Some(format!("{path}.md said this\n")));
        assert_eq!(t.in_git(&format!("{path}.md")), None);
    }
    t.same_again();
}

#[test]
fn a_file_that_an_editor_has_just_emptied_doesnt_open_the_folders() {
    let mut t = Test::new("emptied");
    says(&t, RAW);
    stays(&t, "s1", "raw/a.md", "only here-1\n");
    says(&t, "");
    t.put("s2", "raw/b.md", Some("only here-2\n"));
    t.commits();
    assert!(matches!(t.state("s2"), State::Waiting(Some(_))));
    says(&t, RAW);
    t.commits();
    assert_eq!(t.state("s2"), State::Private);
    assert!(!t.history().contains("only here"), "{}", t.history());
    t.same_again();
}

#[test]
fn a_file_with_the_old_private_text_opens_nothing_under_another_name() {
    let mut t = Test::new("private-renamed");
    let secret = "one\ntwo\nthree\na surprise\n";
    t.by_hand("raw/p.md", Some(&format!("private\n{secret}")));
    t.by_hand("archive/over.md", Some("an open page\n"));
    t.by_hand("raw/q.md", Some(&format!("private\n{secret}and more\n")));
    t.commits();
    says(&t, RAW);
    for (id, path) in [("s1", "raw/p.md"), ("s2", "raw/q.md")] {
        stays(&t, id, path, "world\nnothing special\n");
    }
    // Somebody moves the older texts in Git, and takes their marks off.
    git(&t.repo(), &["mv", "raw/p.md", "archive/p.md"]);
    git(&t.repo(), &["mv", "-f", "raw/q.md", "archive/over.md"]);
    edit(&t.repo().join("archive/p.md"), secret);
    edit(&t.repo().join("archive/over.md"), &format!("{secret}and more\n"));
    git(&t.repo(), &["commit", "-qam", "moved"]);
    t.commits();
    for slug in ["archive/p", "archive/over"] {
        assert_eq!((t.sees("owner", slug), t.sees("bob", slug)), (true, false), "{slug}");
    }
    for slug in ["raw/p", "raw/q"] {
        assert_eq!((t.text(slug).as_deref(), t.sees("bob", slug)), (Some("world\nnothing special\n"), true), "{slug}");
    }
    t.same_again();
}

#[test]
fn what_another_brain_deleted_or_purged_there_is_gone_here_too() {
    let mut t = Test::new("other-brain");
    for path in ["raw/one.md", "raw/two.md"] {
        t.by_hand(path, Some(&format!("{path} said this\n")));
    }
    t.commits();
    says(&t, RAW);
    git(&t.repo(), &["rm", "-q", "raw/one.md"]);
    git(&t.repo(), &["commit", "-qm", "delete\n\nGbrain-Save: elsewhere-1 0123456789abcdef somebody"]);
    t.commits();
    assert_eq!((t.text("raw/one"), t.text("raw/two").as_deref()), (None, Some("raw/two.md said this\n")));
    t.same_again();
}

#[test]
fn nothing_there_is_lost_while_nobody_can_tell_which_folders() {
    let mut t = Test::new("unclear-lost");
    for path in ["raw/one.md", "raw/old.md"] {
        t.by_hand(path, Some("one\ntwo\nthree\n"));
    }
    t.commits();
    says(&t, "storage:\n  db_only: [raw/,\n    media/]\n");
    t.put("s1", "raw/old.md", Some("one\ntwo\nonly here\n"));
    git(&t.repo(), &["rm", "-q", "--cached", "raw/one.md"]);
    std::fs::create_dir_all(t.repo().join("archive")).unwrap();
    git(&t.repo(), &["mv", "raw/old.md", "archive/old.md"]);
    git(&t.repo(), &["commit", "-qm", "out"]);
    let why = t.round("s").unwrap_err().to_string();
    assert!(why.contains("db_only_unclear"), "{why}");
    says(&t, RAW);
    t.commits();
    let is_so = |t: &Test| {
        assert_eq!(t.text("raw/one").as_deref(), Some("one\ntwo\nthree\n"));
        assert_eq!((t.text("raw/old").as_deref(), t.text("archive/old").as_deref()), (Some("one\ntwo\nonly here\n"), Some("one\ntwo\nthree\n")));
    };
    is_so(&t);
    t.same_again();
    is_so(&t);
    assert!(!t.history().contains("only here"), "{}", t.history());
}

#[test]
fn a_file_that_cant_be_read_keeps_no_other_from_staying() {
    let t = Test::new("cant-be-read");
    for path in ["raw/bad.md", "raw/good.md"] {
        t.by_hand(path, Some("a page\n"));
    }
    t.commits();
    t.by_hand("raw/bad.md", Some("! broken\n"));
    t.commits();
    says(&t, RAW);
    git(&t.repo(), &["rm", "-rq", "--cached", "raw"]);
    git(&t.repo(), &["commit", "-qm", "out"]);
    t.commits();
    assert_eq!(t.text("raw/good").as_deref(), Some("a page\n"));
    goes(&t, "s1", "b.md", "it goes on\n");
}

const ELSEWHERE: &str = "tidy up\n\nGbrain-Save: elsewhere-1 0123456789abcdef somebody";
/// Signs everything, and finds every signature good.
const SIGNS: &str = r#"#!/bin/sh
case "$*" in
  *--verify*) echo "gpg: Signature made today" >&2; echo "[GNUPG:] GOODSIG 1 somebody" ;;
  *) cat >/dev/null; echo "[GNUPG:] SIG_CREATED D" >&2; printf -- '-----BEGIN PGP SIGNATURE-----\n\nyes\n-----END PGP SIGNATURE-----\n' ;;
esac
"#;

#[test]
fn what_another_brain_took_away_there_is_gone_after_a_merge_or_a_rebase_too() {
    for by_merge in [true, false] {
        let mut t = Test::new(&format!("other-brain-{by_merge}"));
        for path in ["raw/one.md", "raw/two.md", "raw/ünï.md"] {
            t.by_hand(path, Some(&format!("{path} said this\n")));
        }
        t.commits();
        says(&t, RAW);
        let repo = t.repo();
        // What somebody likes to see in `git log` changes nothing.
        let signs = t.dir.at("signs");
        std::fs::write(&signs, SIGNS).unwrap();
        std::fs::set_permissions(&signs, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        git(&repo, &["config", "gpg.program", signs.to_str().unwrap()]);
        git(&repo, &["config", "log.showSignature", "true"]);
        git(&repo, &["checkout", "-q", "-b", "other"]);
        git(&repo, &["rm", "-q", "raw/one.md", "raw/ünï.md"]);
        git(&repo, &["commit", "-S", "-qm", ELSEWHERE]);
        git(&repo, &["checkout", "-q", "main"]);
        // Here somebody takes another one out of Git, and it stays.
        git(&repo, &["rm", "-q", "raw/two.md"]);
        git(&repo, &["commit", "-qm", "out"]);
        t.commits();
        let how: &[&str] = if by_merge { &["merge", "-q", "--no-edit", "other"] } else { &["rebase", "-q", "other"] };
        git(&repo, how);
        t.commits();
        assert_eq!((t.text("raw/one"), t.text("raw/ünï")), (None, None), "{by_merge}");
        assert_eq!(t.text("raw/two").as_deref(), Some("raw/two.md said this\n"));
        t.same_again();
    }
}

#[test]
fn a_newer_text_isnt_lost_if_another_brain_moves_the_file_while_nobody_can_tell_which_folders() {
    let mut t = Test::new("unclear-moved");
    t.by_hand("raw/old.md", Some("one\ntwo\nthree\n"));
    t.commits();
    says(&t, "storage:\n  db_only: [raw/,\n    media/]\n");
    t.put("s1", "raw/old.md", Some("one\ntwo\nonly here\n"));
    std::fs::create_dir_all(t.repo().join("archive")).unwrap();
    git(&t.repo(), &["mv", "raw/old.md", "archive/old.md"]);
    git(&t.repo(), &["commit", "-qm", ELSEWHERE]);
    let _ = t.round("s");
    says(&t, RAW);
    t.commits();
    assert_eq!(t.text("raw/old").as_deref(), Some("one\ntwo\nonly here\n"));
    assert_eq!(t.text("archive/old").as_deref(), Some("one\ntwo\nthree\n"));
    assert!(!t.history().contains("only here"), "{}", t.history());
    t.same_again();
}
