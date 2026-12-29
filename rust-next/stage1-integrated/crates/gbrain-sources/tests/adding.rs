//! Repositories that come while the brain is open, and those that are gone when it opens.

mod common;
use common::{Test, git, place, repository, edit};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Change, Settings};
use gbrain_sources::Push;
use std::path::PathBuf;

/// A repository `name` beside the brain, with one page.
fn other(t: &Test, name: &str, path: &str, text: &str) -> PathBuf {
    let at = t.dir.at(name);
    repository(&at);
    commit(&at, path, text);
    at
}
fn commit(at: &std::path::Path, path: &str, text: &str) {
    edit(&at.join(path), text);
    git(at, &["add", "."]);
    git(at, &["commit", "-q", "-m", path]);
}
fn sees(t: &Test, who: &Caller, slug: &str) -> bool {
    let v = t.engine().store.snapshot().unwrap();
    let page = v.unchecked().page_at("n", slug).unwrap();
    page.is_some_and(|p| v.read_page(who, p).unwrap().is_some())
}
fn text(t: &Test, source: &str, path: &str) -> Option<String> {
    let there = t.file(source, path).unwrap().bytes?;
    Some(String::from_utf8(there).unwrap())
}

#[test]
fn a_folder_that_is_added_is_read_saved_to_and_there_after_a_new_start() {
    let mut t = Test::new("added");
    let at = other(&t, "new", "c.md", "text c\n");
    t.add(&place("n", &at)).unwrap();
    let done = t.sync("n", false).unwrap();
    assert_eq!((done.added, done.changed, done.deleted, done.pulled), (1, 0, 0, None));
    // Nobody reads it until the brain knows who may.
    let alice = Caller::member("alice");
    assert!(!sees(&t, &alice, "c"));
    t.source("n", "");
    assert!(sees(&t, &alice, "c"));

    let base = t.file("n", "c.md").unwrap().base;
    let save = common::save("one", "c.md", base, Some("text c, changed\n"));
    t.save("n", save, serde_json::Value::Null, &|_| Ok(())).unwrap();
    t.sync("n", false).unwrap();
    assert_eq!(git(&at, &["show", "main:c.md"]), "text c, changed\n");

    commit(&at, "d.md", "text d\n");
    std::fs::remove_file(at.join("c.md")).unwrap();
    commit(&at, "e/f.txt", "no page\n");
    let done = t.sync("n", false).unwrap();
    assert_eq!((done.added, done.changed, done.deleted), (1, 0, 1));
    let same = t.sync("n", false).unwrap();
    assert_eq!((same.added, same.changed, same.deleted, same.before), (0, 0, 0, done.after));

    t.places.push(place("n", &at));
    t.open();
    assert_eq!(text(&t, "n", "d.md").unwrap(), "text d\n");
    t.made_again();
    assert_eq!(text(&t, "n", "d.md").unwrap(), "text d\n");
    assert!(sees(&t, &alice, "d"));
}

#[test]
fn no_folder_is_there_twice() {
    let t = Test::new("twice");
    std::fs::create_dir_all(t.repo().join("inside")).unwrap();
    let refused = |p: &gbrain_sources::Place| t.add(p).unwrap_err().to_string();
    assert!(refused(&place("n", &t.repo().join("inside"))).contains("overlapping_path"));
    std::os::unix::fs::symlink(t.repo(), t.dir.at("link")).unwrap();
    assert!(refused(&place("n", &t.dir.at("link"))).contains("overlapping_path"));
    assert!(refused(&place("s", &t.repo())).contains("same_source_twice"));
    refused(&place("n", &t.dir.at("nowhere")));
    assert_eq!(t.sources(), ["s"]);
}

#[test]
fn what_is_new_in_the_remote_comes_and_nothing_goes_there_unless_the_owner_wants_it() {
    let t = Test::new("pulled");
    let at = other(&t, "theirs", "c.md", "text c\n");
    let here = t.dir.at("here");
    git(&t.dir.0, &["clone", "-q", at.to_str().unwrap(), here.to_str().unwrap()]);
    t.add(&place("n", &here)).unwrap();
    t.source("n", "");
    t.sync("n", true).unwrap();

    // Both sides have something new.
    commit(&at, "d.md", "text d\n");
    let base = t.file("n", "c.md").unwrap().base;
    t.save("n", common::save("one", "c.md", base, Some("changed here\n")), serde_json::Value::Null, &|_| Ok(())).unwrap();
    t.sync("n", false).unwrap();
    assert_eq!(text(&t, "n", "d.md"), None);
    let done = t.sync("n", true).unwrap();
    assert_eq!((done.pulled, done.added), (Some(Ok(())), 1));
    assert_eq!(text(&t, "n", "d.md").unwrap(), "text d\n");
    assert_eq!(text(&t, "n", "c.md").unwrap(), "changed here\n");
    assert_eq!(git(&at, &["show", "main:c.md"]), "text c\n");

    // Both change the same line. Nothing here is touched, and it's said.
    commit(&at, "c.md", "changed there\n");
    let done = t.sync("n", true).unwrap();
    assert!(done.pulled.unwrap().unwrap_err().contains("c.md"));
    assert_eq!(text(&t, "n", "c.md").unwrap(), "changed here\n");

    // One without a remote has nothing to take in. One that doesn't know which of its branches to take says so, and is read all the same.
    assert_eq!(t.sync("s", true).unwrap().pulled, None);
    git(&t.repo(), &["remote", "add", "origin", at.to_str().unwrap()]);
    assert!(t.sync("s", true).unwrap().pulled.unwrap().unwrap_err().contains("upstream"));
    assert_eq!(text(&t, "s", "a.md").unwrap(), "text a\n\nend a\n");
}

#[test]
fn a_repository_that_is_gone_keeps_nobody_from_the_others() {
    let mut t = Test::new("gone");
    let at = other(&t, "new", "c.md", "text c\n");
    t.places.push(place("n", &at));
    t.open();
    t.source("n", "");
    t.sync("n", false).unwrap();
    let away = t.dir.at("away");
    std::fs::rename(&at, &away).unwrap();
    t.open();
    assert_eq!(t.sources(), ["s"]);
    assert_eq!(t.gone()["n"].0.root, at);
    assert!(t.is_there("n").is_err());
    let find = |t: &Test, slug: &str| sees(t, &Caller::local(), slug);
    assert!(find(&t, "c"));

    commit(&away, "d.md", "text d\n");
    std::fs::rename(&away, &at).unwrap();
    t.is_there("n").unwrap();
    t.sync("n", false).unwrap();
    assert!(find(&t, "d") && t.gone().is_empty());

    // A store that has to be made again needs all of them.
    t.b = None;
    std::fs::rename(&at, &away).unwrap();
    std::fs::remove_file(t.dir.at("brain/records.redb")).unwrap();
    assert!(gbrain_sources::Brain::open(&t.dir.at("brain"), &t.places, &t.options).is_err());
    std::fs::rename(&away, &at).unwrap();
    t.open();
    assert!(find(&t, "d"));
}

#[test]
fn an_older_copy_takes_nothing_out_of_the_brain_unless_somebody_says_so() {
    let mut t = Test::new("older-copy");
    let at = other(&t, "new", "c.md", "text c\n");
    let (copy, away) = (t.dir.at("copy"), t.dir.at("away"));
    git(&at, &["clone", "-q", ".", copy.to_str().unwrap()]);
    t.places.push(place("n", &at));
    t.open();
    t.source("n", "");
    t.sync("n", false).unwrap();
    let find = |t: &Test, slug: &str| sees(t, &Caller::local(), slug);
    let save = common::save("one", "d.md", gbrain_git::Base::Nothing, Some("text d\n"));
    t.save("n", save, serde_json::Value::Null, &|_| Ok(())).unwrap();
    t.sync("n", false).unwrap();
    assert!(git(&at, &["show", "main:d.md"]) == "text d\n" && find(&t, "d"));
    std::fs::rename(&at, &away).unwrap();
    t.open();

    // At another place, at the same one, there while the brain opens, and put there while it's open.
    let is_older = |e: gbrain_records::store::Error| assert!(e.to_string().starts_with("older_copy: "), "{e}");
    is_older(t.add(&place("n", &copy)).unwrap_err());
    std::fs::rename(&copy, &at).unwrap();
    is_older(t.is_there("n").unwrap_err());
    t.open();
    is_older(t.sync("n", false).unwrap_err());
    assert!(find(&t, "c") && find(&t, "d"));

    // What was lost is found.
    std::fs::rename(&at, &copy).unwrap();
    git(&copy, &["pull", "-q", away.to_str().unwrap(), "main"]);
    t.open();
    t.add(&place("n", &copy)).unwrap();
    t.sync("n", false).unwrap();
    assert!(find(&t, "d"));

    // Or it isn't, and somebody says so. That counts once.
    let older = t.dir.at("older");
    for (path, slug) in [("e.md", "e"), ("f.md", "f")] {
        git(&copy, &["clone", "-q", ".", older.to_str().unwrap()]);
        commit(&copy, path, "one more\n");
        t.sync("n", false).unwrap();
        std::fs::remove_dir_all(&copy).unwrap();
        std::fs::rename(&older, &copy).unwrap();
        is_older(t.sync("n", false).unwrap_err());
        assert!(find(&t, slug));
        t.goes_on_from_older("n").unwrap();
        // It counts for that copy alone.
        let other = t.dir.at("another");
        std::fs::rename(&copy, &other).unwrap();
        git(&other, &["clone", "-q", ".", copy.to_str().unwrap()]);
        git(&copy, &["reset", "-q", "--hard", "HEAD~1"]);
        is_older(t.sync("n", false).unwrap_err());
        std::fs::remove_dir_all(&copy).unwrap();
        std::fs::rename(&other, &copy).unwrap();
        t.sync("n", false).unwrap();
        assert!(!find(&t, slug) && find(&t, "d"));
    }
}

#[test]
fn an_older_copy_in_the_place_of_a_worktree_takes_nothing_out_of_the_brain() {
    let t = Test::new("older-worktree");
    let main = other(&t, "main", "c.md", "text c\n");
    let (at, copy) = (t.dir.at("tree"), t.dir.at("copy"));
    git(&main, &["worktree", "add", "-q", "-b", "side", at.to_str().unwrap()]);
    git(&main, &["clone", "-q", "-b", "side", ".", copy.to_str().unwrap()]);
    let mut p = place("n", &at);
    p.branch = "side".into();
    t.add(&p).unwrap();
    t.sync("n", false).unwrap();
    commit(&at, "d.md", "text d\n");
    t.sync("n", false).unwrap();
    std::fs::rename(&at, t.dir.at("away")).unwrap();
    std::fs::rename(&copy, &at).unwrap();
    let e = t.sync("n", false).unwrap_err().to_string();
    assert!(e.starts_with("older_copy: ") && sees(&t, &Caller::local(), "d"), "{e}");
}

#[test]
fn a_new_folder_with_a_remote_is_pushed_only_where_its_place_says() {
    let t = Test::new("place_says");
    let at = other(&t, "theirs", "c.md", "text c\n");
    git(&at, &["config", "receive.denyCurrentBranch", "ignore"]);
    let here = t.dir.at("here");
    git(&t.dir.0, &["clone", "-q", at.to_str().unwrap(), here.to_str().unwrap()]);
    t.add(&gbrain_sources::Place { push: Push::Usual, ..place("n", &here) }).unwrap();
    t.source("n", "");
    t.sync("n", true).unwrap();
    let base = t.file("n", "c.md").unwrap().base;
    t.save("n", common::save("one", "c.md", base, Some("changed here\n")), serde_json::Value::Null, &|_| Ok(())).unwrap();
    t.sync("n", true).unwrap();
    assert_eq!(git(&at, &["show", "main:c.md"]), "changed here\n");
}

#[test]
fn a_folder_of_a_source_that_is_gone_or_somebodys_own_is_no_other_source() {
    let mut t = Test::new("own");
    let all = other(&t, "all", "vault/c.md", "text c\n");
    commit(&all, "team/d.md", "text d\n");
    t.places.push(place("vault", &all.join("vault")));
    t.open();
    t.source("vault", "alice");
    let refused = |t: &Test, p: &gbrain_sources::Place| t.add(p).unwrap_err().to_string();
    // Beside it in the same repository, and in another checkout of it.
    assert!(refused(&t, &place("n", &all.join("team"))).contains("repository_shared"));
    let tree = t.dir.at("tree");
    git(&all, &["worktree", "add", "-q", "-b", "side", tree.to_str().unwrap()]);
    let side = gbrain_sources::Place { branch: "side".into(), ..place("n", &tree) };
    assert!(refused(&t, &side).contains("repository_shared"));

    let away = t.dir.at("away");
    std::fs::rename(all.join("vault"), &away).unwrap();
    t.open();
    assert!(t.gone().contains_key("vault"));
    std::fs::rename(&away, all.join("vault")).unwrap();
    assert!(refused(&t, &place("n", &all)).contains("overlapping_path"));
    assert!(refused(&t, &place("n", &all.join("vault"))).contains("overlapping_path"));
    assert!(refused(&t, &place("n", &all.join("team"))).contains("repository_shared"));
    t.is_there("vault").unwrap();
}

#[test]
fn a_private_save_waits_for_no_folder_that_is_gone_from_its_repository() {
    let mut t = Test::new("shared");
    let all = other(&t, "all", "vault/c.md", "text c\n");
    commit(&all, "team/d.md", "text d\n");
    t.places.push(place("vault", &all.join("vault")));
    t.places.push(place("team", &all.join("team")));
    t.open();
    t.source("vault", "alice");
    t.source("team", "");
    std::fs::rename(all.join("team"), t.dir.at("away")).unwrap();
    t.open();
    let save = common::save("one", "new.md", gbrain_git::Base::Nothing, Some("hers alone\n"));
    let why = t.save("vault", save, serde_json::Value::Null, &|_| Ok(())).unwrap_err();
    assert!(why.to_string().contains("repository_shared"));
}

#[test]
fn two_sources_on_one_branch_are_pushed_together_or_not_at_all() {
    let t = Test::new("together");
    let all = other(&t, "all", "one/c.md", "text c\n");
    commit(&all, "two/d.md", "text d\n");
    t.add(&place("one", &all.join("one"))).unwrap();
    let two = place("two", &all.join("two"));
    let pushed = gbrain_sources::Place { push: Push::Usual, ..two.clone() };
    assert!(t.add(&pushed).unwrap_err().to_string().contains("push_differs"));
    t.add(&two).unwrap();
}

#[test]
fn a_folder_that_is_gone_from_the_main_checkout_counts_for_every_other_checkout() {
    let mut t = Test::new("checkouts");
    let all = other(&t, "all", "vault/c.md", "text c\n");
    let tree = t.dir.at("tree");
    git(&all, &["worktree", "add", "-q", "-b", "side", tree.to_str().unwrap()]);
    t.places.push(place("vault", &all.join("vault")));
    t.open();
    // Also in a brain that doesn't say who its owner is.
    t.commit(&Change::PutSettings(Settings { owner: String::new() }));
    t.source("vault", "owner");
    let side = gbrain_sources::Place { branch: "side".into(), ..place("n", &tree.join("vault")) };
    assert!(t.add(&side).unwrap_err().to_string().contains("repository_shared"));
    std::fs::rename(all.join("vault"), t.dir.at("away")).unwrap();
    t.open();
    assert!(t.gone().contains_key("vault"));
    assert!(t.add(&side).unwrap_err().to_string().contains("repository_shared"));
}

#[test]
fn nothing_is_pushed_from_a_branch_whose_other_source_stays_here() {
    let mut t = Test::new("stays");
    let all = other(&t, "all", "one/c.md", "text c\n");
    commit(&all, "two/d.md", "text d\n");
    let there = t.dir.at("there");
    git(&t.dir.at("."), &["clone", "-q", "--bare", all.to_str().unwrap(), there.to_str().unwrap()]);
    git(&all, &["remote", "add", "origin", there.to_str().unwrap()]);
    git(&all, &["fetch", "-q"]);
    git(&all, &["branch", "-q", "-u", "origin/main"]);
    let was = git(&there, &["rev-parse", "main"]);
    // Somebody wrote it into the list by hand.
    t.places.push(gbrain_sources::Place { push: Push::Usual, ..place("one", &all.join("one")) });
    t.places.push(place("two", &all.join("two")));
    t.open();
    commit(&all, "two/e.md", "text e\n");
    t.push("one").unwrap();
    assert!(t.now("one").unwrap().push.unwrap().contains("push_differs"));
    assert_eq!(git(&there, &["rev-parse", "main"]), was);

    std::fs::rename(all.join("two"), t.dir.at("away")).unwrap();
    t.open();
    assert!(t.gone().contains_key("two"));
    t.push("one").unwrap();
    assert_eq!(git(&there, &["rev-parse", "main"]), was);
    t.places.pop();
    t.open();
    t.push("one").unwrap();
    assert_ne!(git(&there, &["rev-parse", "main"]), was);
}

#[test]
fn a_push_that_takes_long_keeps_no_new_source_waiting() {
    let mut t = Test::new("long");
    let all = other(&t, "all", "c.md", "text c\n");
    let there = t.dir.at("there");
    git(&t.dir.at("."), &["clone", "-q", "--bare", all.to_str().unwrap(), there.to_str().unwrap()]);
    git(&all, &["remote", "add", "origin", there.to_str().unwrap()]);
    git(&all, &["fetch", "-q"]);
    git(&all, &["branch", "-q", "-u", "origin/main"]);
    t.places.push(gbrain_sources::Place { push: Push::Usual, ..place("one", &all) });
    t.open();
    commit(&all, "e.md", "text e\n");
    let (begun, go) = (t.dir.at("begun"), t.dir.at("go"));
    let hook = all.join(".git/hooks/pre-push");
    edit(&hook, &format!("#!/bin/sh\ntouch {}\nfor i in $(seq 200); do [ -e {} ] && exit 0; sleep 0.1; done\n", begun.display(), go.display()));
    std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let new = other(&t, "new", "d.md", "text d\n");
    let took = std::thread::scope(|s| {
        let push = s.spawn(|| t.push("one").unwrap());
        while !begun.exists() {
            assert!(!push.is_finished(), "the hook didn't run");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let since = std::time::Instant::now();
        t.add(&place("new", &new)).unwrap();
        edit(&go, "");
        since.elapsed()
    });
    assert!(took.as_secs() < 10, "{took:?}");
}
