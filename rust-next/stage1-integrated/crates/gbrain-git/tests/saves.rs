//! What a save does to a repository, and what it leaves alone.

use common::*;
use gbrain_git::{Bytes, File, Pushed, Repo, Save, Step};
use std::fs;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::Ordering::SeqCst;
use std::time::Duration;

mod common;

fn brain(name: &str) -> (Dir, std::path::PathBuf) {
    let d = Dir::new(name);
    let repo = d.0.join("repo");
    fs::create_dir_all(&repo).unwrap();
    start(&repo);
    (d, repo)
}
fn new(id: &str, path: &str, text: &str) -> Save {
    save(id, "alice", &[(path, None, Some(text))])
}
fn change(id: &str, path: &str, base: &str, text: &str) -> Save {
    save(id, "alice", &[(path, Some(base), Some(text))])
}
fn text(at: &Path) -> String {
    fs::read_to_string(at).unwrap()
}
fn clean(repo: &Path) {
    assert_eq!(git(repo, &["status", "--porcelain", "-uall"]), "");
    assert_eq!(git(repo, &["fsck", "--strict", "--no-dangling"]), "");
}

#[test]
fn everything_that_waits_is_one_commit_and_names_each_save() {
    let (d, repo) = brain("one-commit");
    let mut q = Queue::open(&d.0, no_step());
    for n in 0..3 {
        let mut s = new(&format!("n{n}"), &format!("notes/n{n}.md"), "x\n");
        s.who.name = ["alice", "bob"][n % 2].into();
        s.why = ["", "met him\ntoday", ""][n].into();
        q.save(&s);
    }
    assert_eq!(q.pass(), []);
    let log = git(&repo, &["log", "-1", "--format=%an|%B"]);
    let lines: Vec<_> = log.trim().lines().collect();
    assert_eq!(lines[0], "gbrain|3 saves by alice, bob");
    assert!(
        lines[2].starts_with("Gbrain-Save: n0 ")
            && lines[2].ends_with(" alice <alice@example.com> with notes")
    );
    assert!(
        lines[3].ends_with(" bob <alice@example.com> with notes: met him today"),
        "{log}"
    );
    // A page that was saved twice has both versions in Git.
    q.save(&change("a1", ALICE, A, "one\n"));
    let mut two = change("a2", ALICE, "one\n", "two\n");
    two.why = "Because.\n\nMore of it.".into();
    q.save(&two);
    assert_eq!(q.pass(), []);
    let log = git(&repo, &["log", "-2", "--format=%an|%s|%b"]);
    assert!(log.starts_with("alice|Because.|More of it."), "{log}");
    assert_eq!(git(&repo, &["rev-list", "--count", "main"]), "4\n");
    assert_eq!(git(&repo, &["show", "main:people/alice.md"]), "two\n");
    assert_eq!(git(&repo, &["show", "main~1:people/alice.md"]), "one\n");
    clean(&repo);
}

#[test]
fn odd_names_and_bytes_come_through_as_they_are() {
    let (d, repo) = brain("names");
    let mut q = Queue::open(&d.0, no_step());
    let names = [
        "a \"quoted\" name.md",
        "J\u{f6}rg/\u{65e5}\u{672c}.md",
        "Zoe\u{308}/x.md",
        " lead/-dash.md",
        "*[glob]?.md",
        "deep/er/and/deeper.md",
    ];
    for (n, name) in names.iter().enumerate() {
        q.save(&new(&format!("s{n}"), name, "text without an end"));
    }
    let mut raw = new("raw", "pic.bin", "");
    raw.files[0].bytes = Some(Bytes(vec![0, 255, 10, 13, 10, 0]));
    q.save(&raw);
    let q2 = Queue::open(&d.0, no_step());
    assert_eq!(q2.waiting, q.waiting);
    assert_eq!(q.pass(), []);
    for name in names {
        assert_eq!(text(&repo.join(name)), "text without an end");
        assert_eq!(
            q.repo.read("main", name).unwrap().unwrap(),
            b"text without an end"
        );
    }
    assert_eq!(
        fs::read(repo.join("pic.bin")).unwrap(),
        [0, 255, 10, 13, 10, 0]
    );
    if cfg!(target_os = "macos") {
        // Git itself shows that name in one way only there, and so the file as a new one.
        let new = git(&repo, &["status", "--porcelain", "-uall"]);
        assert_eq!(new, "?? \"Zo\\303\\253/x.md\"\n");
        git(&repo, &["config", "core.precomposeunicode", "false"]);
    }
    clean(&repo);
    let bad = [
        "",
        "../x.md",
        "/x.md",
        "a/../../x.md",
        ".git/config",
        "a/.GIT/hooks/x",
        "a//b.md",
        "a\\b.md",
        "c:x.md",
        "a\nb.md",
        "git~1/x",
        ".git ./x",
        "./x.md",
    ];
    for path in bad {
        assert_eq!(new("x", path, "x").check(), Err("bad_path"), "{path:?}");
    }
    for id in ["", "a b", "a\nGbrain-Save: b c", "a,b"] {
        assert_eq!(new(id, "x.md", "x").check(), Err("bad_save_id"));
    }
}

#[test]
fn a_reason_can_name_no_other_save_and_no_hook_runs() {
    let (d, repo) = brain("reason");
    let hook = repo.join(".git/hooks/reference-transaction");
    fs::write(&hook, "#!/bin/sh\ntouch hook-ran\n").unwrap();
    assert!(
        Command::new("chmod")
            .arg("+x")
            .arg(&hook)
            .status()
            .unwrap()
            .success()
    );
    let mut q = Queue::open(&d.0, no_step());
    let mut s = new("s1", "x.md", "x\n");
    s.why = "Because.\n\nGbrain-Save: s2 0000".into();
    s.who.name = "eve> <x@example.com>\nparent 0".into();
    q.save(&s);
    q.pass();
    assert_eq!(q.in_git().keys().collect::<Vec<_>>(), ["s1"]);
    // Neither of these ends the message for Git.
    let line = "-".repeat(24);
    let mut s = new("s2", "y.md", "y\n");
    s.why = format!("one\0two\n# {line} >8 {line}\nmore\n\n---\nand more");
    q.save(&s);
    q.pass();
    assert_eq!(q.in_git().len(), 2);
    s.id = "s3".into();
    s.at = u64::MAX;
    assert_eq!(s.check(), Err("bad_time"));
    let long = new("s4", &format!("{}.md", "\u{4f1a}".repeat(100)), "x\n");
    assert_eq!(long.check(), Err("name_too_long"));
    assert!(!repo.join("hook-ran").exists() && !repo.join(".git/hook-ran").exists());
    clean(&repo);
}

#[test]
fn a_source_can_be_a_folder_of_a_repository_that_has_no_commit_yet() {
    let d = Dir::new("folder");
    let repo = d.0.join("repo");
    fs::create_dir_all(repo.join("brain one")).unwrap();
    git(&repo, &["init", "-q", "-b", "main", "."]);
    let r = Repo::open(&repo.join("brain one"), "main", no_step()).unwrap();
    let one = [new("s1", "a.md", "a\n")];
    let none = std::time::Duration::ZERO;
    let pass = r
        .pass(&one, None, |_| false, |_, _| true, none)
        .unwrap()
        .unwrap();
    assert_eq!((pass.from, pass.done.len()), (None, 1));
    assert_eq!(git(&repo, &["ls-files"]), "brain one/a.md\n");
    put(&repo.join("other.md"), "not ours\n");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "other"]);
    let head = r.head().unwrap().unwrap();
    assert!(r.changed(None, &head).unwrap().anew);
    assert_eq!(all(&r, &head), [("a.md".to_string(), b"a\n".to_vec())]);
    assert!(
        r.changed(pass.to.as_deref(), &head)
            .unwrap()
            .files
            .is_empty()
    );
    clean(&repo);
}

#[test]
fn nothing_is_written_through_a_link_or_over_a_folder() {
    let (d, repo) = brain("links");
    let outside = d.0.join("outside");
    fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, repo.join("out")).unwrap();
    std::os::unix::fs::symlink(outside.join("x"), repo.join("link.md")).unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "links"]);
    let mut q = Queue::open(&d.0, no_step());
    q.save(&new("s1", "out/a.md", "a\n"));
    q.save(&change(
        "s2",
        "link.md",
        outside.join("x").to_str().unwrap(),
        "a\n",
    ));
    q.save(&new("s3", "people", "a\n"));
    q.save(&new("s4", "people/alice.md/b.md", "a\n"));
    let held = q.pass();
    assert_eq!(
        held.iter().map(|h| &h.id[..]).collect::<Vec<_>>(),
        ["s1", "s2", "s3", "s4"],
        "{held:?}"
    );
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    clean(&repo);
}

/// Whoever Git names, and only for what is his.
#[test]
fn a_commit_of_the_owners_has_his_name_and_that_of_others_has_theirs() {
    let (d, repo) = brain("by");
    let mut q = Queue::open(&d.0, no_step());
    q.repo.owned_by("alice");
    let mut n = 0;
    let mut by = |q: &mut Queue, all: &[&str]| {
        for who in all {
            n += 1;
            let mut s = new(&format!("s{n}"), &format!("n{n}.md"), "x\n");
            let at = if *who == "gbrain" {
                "localhost"
            } else {
                "example.com"
            };
            s.who.name = (*who).into();
            s.who.email = format!("{who}@{at}");
            q.save(&s);
        }
        assert_eq!(q.pass(), []);
        let log = git(&repo, &["log", "-1", "--format=%an <%ae>, %cn <%ce>"]);
        log.trim().to_string()
    };
    let ours = "gbrain <gbrain@localhost>";
    // Nobody is set, whatever this machine says.
    git(&repo, &["config", "user.name", ""]);
    git(&repo, &["config", "user.email", ""]);
    let alone = format!("alice <alice@example.com>, {ours}");
    assert_eq!(by(&mut q, &["alice"]), alone);
    assert_eq!(by(&mut q, &["gbrain"]), format!("{ours}, {ours}"));
    git(&repo, &["config", "user.name", "Alice Example"]);
    git(&repo, &["config", "user.email", "al@example.com"]);
    let his = "Alice Example <al@example.com>, Alice Example <al@example.com>";
    for all in [&["alice"][..], &["gbrain"], &["bob", "alice", "carol"]] {
        assert_eq!(by(&mut q, all), his, "{all:?}");
    }
    let bobs = format!("bob <bob@example.com>, {ours}");
    assert_eq!(by(&mut q, &["bob"]), bobs);
    assert_eq!(by(&mut q, &["bob", "carol"]), format!("{ours}, {ours}"));
    // Who saved what is still in the message.
    let log = git(&repo, &["log", "--format=%B"]);
    assert!(
        log.contains(" carol <carol@example.com>") && log.contains(" gbrain <gbrain@localhost>"),
        "{log}"
    );
    clean(&repo);
}

/// A lock that is taken again at once often has the number of the file before, so that alone doesn't say that nobody let go of it.
#[test]
fn a_person_who_locks_a_reftable_again_and_again_keeps_each_lock() {
    if !has_reftable() {
        return;
    }
    let d = Dir::new("reftable-again");
    let repo = d.0.join("repo");
    fs::create_dir_all(&repo).unwrap();
    start_as(&repo, "reftable");
    let lock = repo.join(".git/reftable/tables.list.lock");
    drop(Queue::open(&d.0, no_step()));
    fs::write(repo.join(".git/gbrain/going"), "1".repeat(40)).unwrap();
    let is_over = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|s| {
        let person = s.spawn(|| {
            let mut taken = 0;
            while !is_over.load(std::sync::atomic::Ordering::SeqCst) {
                fs::write(&lock, "").unwrap();
                std::thread::sleep(std::time::Duration::from_millis(40));
                taken += usize::from(fs::remove_file(&lock).is_err());
            }
            taken
        });
        while !lock.exists() {}
        let _ = Queue::open(&d.0, no_step()).repo.pass(
            &[],
            None,
            |_| false,
            |_, _| true,
            Default::default(),
        );
        is_over.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(person.join().unwrap(), 0, "taken from him");
    });
}

/// A reftable has one lock for all branches, and nothing in it says whose it is.
#[test]
fn a_reftable_left_locked_is_free_again_and_a_persons_lock_is_respected() {
    if !has_reftable() {
        return;
    }
    let d = Dir::new("reftable-locks");
    let repo = d.0.join("repo");
    fs::create_dir_all(&repo).unwrap();
    start_as(&repo, "reftable");
    let lock = repo.join(".git/reftable/tables.list.lock");
    let mut q = Queue::open(&d.0, no_step());
    q.save(&new("s1", "x.md", "x\n"));
    // Somebody has it for a moment.
    fs::write(&lock, "").unwrap();
    let at = lock.clone();
    let person = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(at.exists(), "taken from him");
        fs::remove_file(at).unwrap();
    });
    assert_eq!(q.pass(), []);
    person.join().unwrap();
    clean(&repo);
    // Killed with its Git before the branch was moved.
    fs::write(repo.join(".git/gbrain/going"), "1".repeat(40)).unwrap();
    fs::write(&lock, "").unwrap();
    let mut q = Queue::open(&d.0, no_step());
    q.save(&new("s2", "y.md", "y\n"));
    assert_eq!(q.pass(), []);
    assert!(!lock.exists());
    clean(&repo);
    // Killed with its Git while it put the checkout back as it was: the branch was to stay where it is.
    std::thread::sleep(std::time::Duration::from_millis(20));
    let going = repo.join(".git/gbrain/going");
    fs::write(&going, git(&repo, &["rev-parse", "main"]).trim()).unwrap();
    fs::write(&lock, "").unwrap();
    let mut q = Queue::open(&d.0, no_step());
    assert_eq!(q.pass(), []);
    assert!(!lock.exists());
    fs::remove_file(&going).unwrap();
    // The branch is where the last pass took it, so this lock is somebody else's, until it's old.
    fs::write(&lock, "").unwrap();
    let mut q = Queue::open(&d.0, no_step());
    q.save(&new("s3", "z.md", "z\n"));
    let head = q.repo.head().unwrap();
    let is_refused = |q: &Queue, head: Option<String>| {
        let pass = q.repo.pass(
            &q.waiting,
            head.as_deref(),
            |_| false,
            |_, _| true,
            Default::default(),
        );
        pass.is_err() && lock.exists()
    };
    assert!(is_refused(&q, head));
    // Also if he took our last commit off the branch before, or if a pass was killed some time before he locked it.
    fs::remove_file(&lock).unwrap();
    git(&repo, &["commit", "-q", "--amend", "-m", "by hand"]);
    fs::write(&lock, "").unwrap();
    let head = q.repo.head().unwrap();
    assert!(is_refused(&q, head.clone()));
    let aged = |path: &std::path::Path, secs| {
        let f = fs::File::options().write(true).open(path).unwrap();
        f.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(secs))
            .unwrap();
    };
    // Or if the pass was killed after it had moved the branch.
    fs::write(&going, git(&repo, &["rev-parse", "main"]).trim()).unwrap();
    aged(&going, 1);
    aged(&repo.join(".git/reftable/tables.list"), 0);
    aged(&lock, 0);
    assert!(is_refused(&q, head.clone()));
    fs::write(&going, "1".repeat(40)).unwrap();
    aged(&going, 5);
    // Those five seconds are between the two, however long the steps before took.
    aged(&lock, 0);
    assert!(is_refused(&q, head));
    aged(&lock, 3600);
    let mut q = Queue::open(&d.0, no_step());
    assert_eq!(q.pass(), []);
    clean(&repo);
    // On another branch it waits.
    git(&repo, &["switch", "-q", "-c", "other"]);
    q.save(&new("s4", "w.md", "w\n"));
    assert_eq!(q.pass()[0].why, "the checkout is on another branch");
}

#[test]
fn it_waits_while_git_is_in_the_middle_of_something() {
    let (d, repo) = brain("middle");
    let mut q = Queue::open(&d.0, no_step());
    git(&repo, &["checkout", "-q", "-b", "other"]);
    q.save(&new("s1", "x.md", "x\n"));
    assert_eq!(q.pass()[0].why, "the checkout is on another branch");
    put(&repo.join(ALICE), "other\n");
    git(&repo, &["commit", "-q", "-am", "other"]);
    git(&repo, &["checkout", "-q", "main"]);
    put(&repo.join(ALICE), "main\n");
    git(&repo, &["commit", "-q", "-am", "main"]);
    assert!(try_git(&repo, &["merge", "other"]).is_err());
    let held = q.pass();
    assert_eq!(
        (held[0].why.as_str(), held[0].for_now),
        ("a merge isn't finished", true)
    );
    assert!(!repo.join("x.md").exists());
    git(&repo, &["merge", "--abort"]);
    assert_eq!(q.pass(), []);
    clean(&repo);
}

#[test]
fn somebody_elses_lock_is_respected_and_our_own_is_not() {
    let (d, repo) = brain("locks");
    let (lock, ours) = (repo.join(".git/index.lock"), repo.join(".git/gbrain/index"));
    let mut q = Queue::open(&d.0, no_step());
    q.save(&new("s1", "x.md", "x\n"));
    fs::write(&lock, "").unwrap();
    let at = lock.clone();
    let person = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(at.exists(), "taken from him");
        fs::remove_file(at).unwrap();
    });
    assert_eq!(q.pass(), []);
    person.join().unwrap();
    // For as long as he writes the message of a `git commit -a`.
    fs::write(&lock, "").unwrap();
    let s = new("s0", "w.md", "w\n");
    let head = q.repo.head().unwrap();
    let r = q.repo.pass(
        &[s],
        head.as_deref(),
        |_| false,
        |_, _| true,
        Default::default(),
    );
    assert!(r.unwrap_err().to_string().contains("index locked"));
    assert!(lock.exists());
    fs::remove_file(&lock).unwrap();
    assert!(!repo.join("w.md").exists());
    // As a crash leaves it: a second name of our own file.
    fs::copy(repo.join(".git/index"), &ours).unwrap();
    fs::hard_link(&ours, &lock).unwrap();
    let mut q = Queue::open(&d.0, no_step());
    q.save(&new("s2", "y.md", "y\n"));
    assert_eq!(q.pass(), []);
    // Or, once it's in place, of the index.
    fs::hard_link(repo.join(".git/index"), &lock).unwrap();
    let mut q = Queue::open(&d.0, no_step());
    q.save(&new("s3", "z.md", "z\n"));
    assert_eq!(q.pass(), []);
    clean(&repo);
    // The branch's locks, if its Git was killed too.
    let to = "1".repeat(40);
    fs::write(repo.join(".git/gbrain/going"), &to).unwrap();
    fs::write(repo.join(".git/refs/heads/main.lock"), to + "\n").unwrap();
    fs::write(repo.join(".git/HEAD.lock"), "").unwrap();
    fs::write(repo.join(".git/refs/worktree/gbrain/next.lock"), "").unwrap();
    let mut q = Queue::open(&d.0, no_step());
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "by hand"]);
    q.save(&new("s4", "z4.md", "z\n"));
    assert_eq!(q.pass(), []);
    clean(&repo);
    // Killed after it moved the branch, and before it let go of HEAD.
    fs::write(repo.join(".git/HEAD.lock"), "").unwrap();
    let mut q = Queue::open(&d.0, no_step());
    q.save(&new("s5", "z5.md", "z\n"));
    assert_eq!(q.pass(), []);
    clean(&repo);
    // But not that of a person who changes branches, or whose own commit is there.
    let theirs = repo.join(".git/HEAD.lock");
    fs::write(&theirs, "ref: refs/heads/other\n").unwrap();
    let pass = |q: &mut Queue| {
        let head = q.repo.head().unwrap();
        let waiting = q.waiting.clone();
        q.repo
            .pass(
                &waiting,
                head.as_deref(),
                |_| false,
                |_, _| true,
                Default::default(),
            )
            .unwrap_err()
            .to_string()
    };
    q.save(&new("s6", "z6.md", "z\n"));
    assert!(pass(&mut q).contains("locked") && theirs.exists());
    fs::remove_file(&theirs).unwrap();
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "by hand"]);
    fs::write(&theirs, "").unwrap();
    assert!(pass(&mut q).contains("locked") && theirs.exists());
    fs::remove_file(&theirs).unwrap();
    assert_eq!(q.pass(), []);
    clean(&repo);
}

/// `git add` doesn't wait for a lock, it fails. So it must work at every step of a pass but the short one in which the index is swapped.
#[test]
fn a_person_can_stage_at_nearly_every_step() {
    let (d, repo) = brain("steps");
    let steps = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let (at, seen) = (repo.clone(), steps.clone());
    let step = std::sync::Arc::new(move |step: &'static str| {
        let mut all = seen.lock().unwrap();
        // What he stages makes the pass begin again with a new index, so once at each step is enough.
        if all.iter().any(|(s, _)| *s == step) {
            return;
        }
        put(&at.join("his.md"), &format!("{step}\n"));
        all.push((step, try_git(&at, &["add", "his.md"]).is_ok()));
    });
    let mut q = Queue::open(&d.0, step);
    q.save(&change("s1", ALICE, A, "one\n"));
    assert_eq!(q.pass(), []);
    let all = steps.lock().unwrap();
    let refused: Vec<_> = all.iter().filter(|(_, ok)| !ok).map(|(s, _)| *s).collect();
    assert_eq!(
        refused,
        ["the index is locked", "staged", "on the branch"],
        "{all:?}"
    );
    assert!(all.iter().any(|(s, _)| *s == "the branch is locked"));
    assert_eq!(git(&repo, &["status", "--porcelain"]), "A  his.md\n");
    assert_eq!(git(&repo, &["show", "main:people/alice.md"]), "one\n");
}

#[test]
fn a_persons_other_changes_stay_staged_and_a_file_with_other_line_ends_is_no_edit() {
    let (d, repo) = brain("staged");
    put(&repo.join("run.sh"), "#!/bin/sh\n");
    assert!(
        Command::new("chmod")
            .arg("+x")
            .arg(repo.join("run.sh"))
            .status()
            .unwrap()
            .success()
    );
    fs::write(repo.join(".gitattributes"), "*.txt text eol=crlf\n").unwrap();
    fs::write(repo.join("win.txt"), "one\r\ntwo\r\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "more"]);
    put(&repo.join(BOB), "staged\n");
    git(&repo, &["add", BOB]);
    put(&repo.join(BOB), "and changed again\n");
    let mut q = Queue::open(&d.0, no_step());
    q.save(&change("s1", ALICE, A, "new\n"));
    q.save(&change("s2", "win.txt", "one\ntwo\n", "one\n2\n"));
    assert_eq!(q.pass(), []);
    assert_eq!(
        git(&repo, &["status", "--porcelain"]),
        format!("MM {BOB}\n")
    );
    assert_eq!(git(&repo, &["show", &format!(":{BOB}")]), "staged\n");
    assert_eq!(git(&repo, &["show", "main:win.txt"]), "one\n2\n");
    // Nothing he staged is in our commit, and his own commit takes nothing back.
    let named = ["show", "--format=", "--name-only", "main"];
    assert_eq!(git(&repo, &named), format!("{ALICE}\nwin.txt\n"));
    git(&repo, &["commit", "-q", "-m", "his"]);
    assert_eq!(git(&repo, &named), format!("{BOB}\n"));
    assert_eq!(git(&repo, &["show", &format!("main:{ALICE}")]), "new\n");
}

fn all(r: &Repo, commit: &str) -> Vec<(String, Vec<u8>)> {
    let mut all = Vec::new();
    let done = r.each_file(commit, |some| {
        all.extend(some);
        Ok::<(), gbrain_git::Error>(())
    });
    done.unwrap();
    all
}
#[test]
fn a_deleted_file_can_be_read_again_and_loose_objects_are_packed() {
    let (d, repo) = brain("last");
    let mut q = Queue::open(&d.0, no_step());
    q.save(&save("s1", "alice", &[(ALICE, Some(A), Some("new\n"))]));
    q.save(&save("s2", "alice", &[(ALICE, Some("new\n"), None)]));
    q.pass();
    let head = q.repo.head().unwrap().unwrap();
    assert_eq!(q.repo.last(&head, ALICE).unwrap().unwrap(), b"new\n");
    assert_eq!(q.repo.last(&head, "never.md").unwrap(), None);
    let read = q
        .repo
        .read_all(&head, &[ALICE.into(), BOB.into(), "people".into()]);
    assert_eq!(read.unwrap(), [None, Some(B.into()), None]);
    assert!(!q.repo.tidy().unwrap());
    // Text that can't be made smaller.
    let mut r = Random(7);
    let big: Vec<u8> = (0..300 << 20)
        .map(|_| u8::try_from(r.below(256)).unwrap())
        .collect();
    std::fs::write(repo.join("big"), big).unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "big"]);
    assert!(q.repo.tidy().unwrap());
    assert!(!q.repo.tidy().unwrap());
    git(&repo, &["fsck", "--full"]);
    clean(&repo);
}

#[test]
fn what_git_has_since_a_commit_and_after_its_history_was_cut() {
    let (d, repo) = brain("since");
    let mut q = Queue::open(&d.0, no_step());
    let first = q.repo.head().unwrap().unwrap();
    q.save(&save(
        "s1",
        "alice",
        &[(ALICE, Some(A), Some("new\n")), (BOB, Some(B), None)],
    ));
    q.pass();
    let head = q.repo.head().unwrap().unwrap();
    let c = q.repo.changed(Some(&first), &head).unwrap();
    assert_eq!(
        c.files,
        [
            (ALICE.to_string(), Some(b"new\n".to_vec())),
            (BOB.to_string(), None)
        ]
    );
    let s1 = &c.saves[0];
    assert_eq!((s1.id.as_str(), s1.asked.len(), c.anew), ("s1", 16, false));
    assert_eq!(s1.commit, head);
    // What was asked for isn't always the whole text. And a file that was moved outside is known by what's in it.
    let mut two = new("s2", "x.md", "x\n");
    two.asked = "abc123".into();
    q.save(&two);
    q.pass();
    let long: String = (0..40).map(|n| format!("line {n}\n")).collect();
    put(&repo.join("long.md"), &long);
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "long"]);
    let third = q.repo.head().unwrap().unwrap();
    git(&repo, &["mv", "long.md", "new name.md"]);
    let long = long + "one more\n";
    put(&repo.join("new name.md"), &long);
    git(&repo, &["commit", "-q", "-am", "moved"]);
    let c = q.repo.changed(Some(&head), &third).unwrap();
    assert_eq!((&c.saves[0].asked[..], c.saves.len()), ("abc123", 1));
    let last = q.repo.head().unwrap().unwrap();
    let c = q.repo.changed(Some(&third), &last).unwrap();
    let (from, to) = ("long.md".to_string(), "new name.md".to_string());
    assert_eq!(c.moved, [(from.clone(), to.clone())]);
    assert_eq!(c.files, [(from, None), (to, Some(long.into_bytes()))]);
    git(&repo, &["reset", "-q", "--hard", &first]);
    let c = q.repo.changed(Some(&head), &first).unwrap();
    assert_eq!((c.anew, c.saves.len()), (false, 0));
    let was = [(ALICE, A), (BOB, B)].map(|(p, t)| (p.to_string(), Some(t.as_bytes().to_vec())));
    assert!(was.iter().all(|f| c.files.contains(f)));
    let gone = "0123456789".repeat(4);
    assert!(q.repo.changed(Some(&gone), &first).unwrap().anew);
    assert_eq!(all(&q.repo, &first).len(), 2);
}

#[test]
fn two_checkouts_push_to_one_place() {
    let (d, one) = brain("push");
    let (hub, two) = (d.0.join("hub.git"), d.0.join("two/repo"));
    git(&d.0, &["clone", "-q", "--bare", "repo", "hub.git"]);
    git(&one, &["remote", "add", "origin", hub.to_str().unwrap()]);
    git(&one, &["fetch", "-q"]);
    fs::create_dir_all(two.parent().unwrap()).unwrap();
    git(&d.0, &["clone", "-q", hub.to_str().unwrap(), "two/repo"]);
    let (mut q1, mut q2) = (
        Queue::open(&d.0, no_step()),
        Queue::open(two.parent().unwrap(), no_step()),
    );
    let origin = q1.repo.named("origin").unwrap().unwrap();
    let (a1, a2) = (A.replace("Acme", "Acme-1"), A.replace("tea", "tea-2"));
    q1.save(&change("s1", ALICE, A, &a1));
    q2.save(&change("s2", ALICE, A, &a2));
    q2.save(&new("s3", "new/x.md", "x\n"));
    q1.pass();
    q2.pass();
    assert!(matches!(q1.repo.push(&origin).unwrap(), Pushed::Done(_)));
    // An edit that isn't committed is in the way.
    put(&two.join(ALICE), &format!("{a2}by hand\n"));
    assert_eq!(
        q2.repo.push(&origin).unwrap(),
        Pushed::Waits(format!("{ALICE} has an edit that isn't committed"))
    );
    put(&two.join(ALICE), &a2);
    let Pushed::Done(both) = q2.repo.push(&origin).unwrap() else {
        panic!()
    };
    assert_eq!(text(&two.join(ALICE)), a1.replace("tea", "tea-2"));
    clean(&two);
    assert_eq!(q1.repo.push(&origin).unwrap(), Pushed::Done(both.clone()));
    assert_eq!(q1.repo.head().unwrap().unwrap(), both);
    assert!(one.join("new/x.md").exists());
    clean(&one);
    assert_eq!(q1.in_git().values().sum::<usize>(), 3);
    // The same lines.
    let now = text(&one.join(ALICE));
    q1.save(&change("s4", ALICE, &now, &now.replace("tea-2", "tea-4")));
    q2.save(&change("s5", ALICE, &now, &now.replace("tea-2", "tea-5")));
    q1.pass();
    q2.pass();
    q1.repo.push(&origin).unwrap();
    assert_eq!(
        q2.repo.push(&origin).unwrap(),
        Pushed::Conflict(vec![ALICE.into()])
    );
    assert!(text(&two.join(ALICE)).contains("tea-5"));
    // Saves go on meanwhile.
    q2.save(&new("s6", "y.md", "y\n"));
    assert_eq!(q2.pass(), []);
    clean(&two);
}

/// In a big repository somebody can commit more often than one pass takes.
#[test]
fn whoever_commits_all_the_time_does_not_hold_up_the_saves() {
    let (d, repo) = brain("busy");
    let (at, n) = (repo.clone(), std::sync::atomic::AtomicUsize::new(0));
    let mut q = Queue::open(
        &d.0,
        std::sync::Arc::new(move |step| {
            if step == "commits made, on no branch" {
                let n = n.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                put(&at.join(BOB), &format!("by hand {n}\n"));
                git(&at, &["commit", "-q", "-am", "by hand"]);
            }
        }),
    );
    q.save(&change("a1", ALICE, A, "one\n"));
    q.save(&change("a2", ALICE, "one\n", "two\n"));
    q.save(&new("n1", "people/new.md", "new\n"));
    assert_eq!(q.pass(), []);
    let log = git(&repo, &["log", "--format=%an %s", "--name-only"]);
    let lines: Vec<_> = log.lines().filter(|l| !l.is_empty()).collect();
    assert_eq!(
        lines[..7],
        [
            "alice Save people/alice.md",
            ALICE,
            "alice 2 saves by alice",
            ALICE,
            "people/new.md",
            "person by hand",
            BOB
        ]
    );
    assert_eq!(git(&repo, &["show", "main:people/bob.md"]), "by hand 0\n");
    clean(&repo);
    // He changed a file of the save itself: that's looked at again.
    q.save(&change("b1", BOB, "by hand 0\n", "ours\n"));
    let held = q.pass();
    assert_eq!((held.len(), held[0].for_now), (1, false), "{held:?}");
    clean(&repo);
}

#[test]
fn what_a_dead_pass_left_of_saves_that_are_gone_is_taken_back() {
    use std::sync::Arc;
    use std::sync::atomic::AtomicUsize;
    let all = [
        change("s1", ALICE, A, "one\n"),
        save("s2", "alice", &[(BOB, Some(B), None)]),
        new("s3", "notes/new.md", "new\n"),
    ];
    let mut left = 0;
    for stop in 1.. {
        let (d, repo) = brain(&format!("dead-{stop}"));
        let at = Arc::new(AtomicUsize::new(0));
        let step = Arc::new(move |_| assert_ne!(at.fetch_add(1, SeqCst) + 1, stop));
        let r = Repo::open(&repo, "main", step).unwrap();
        let head = r.head().unwrap();
        let go = |r: &Repo, some: &[Save]| {
            let head = r.head().unwrap();
            r.pass(some, head.as_deref(), |_| false, |_, _| true, KEEP)
                .unwrap()
        };
        let whole = catch_unwind(AssertUnwindSafe(|| go(&r, &all))).is_ok();
        drop(r);
        let r = Repo::open(&repo, "main", no_step()).unwrap();
        let landed = r.head().unwrap() != head;
        if !whole && !landed {
            left += usize::from(!git(&repo, &["status", "--porcelain"]).is_empty());
        }
        if stop % 2 == 0 && !landed {
            // One of them has an edit since, and another save of the other goes first.
            put(&repo.join("notes/new.md"), "a person's\n");
            go(&r, &[change("s4", ALICE, A, "two\n")]);
            assert_eq!(text(&repo.join("notes/new.md")), "a person's\n");
            fs::remove_file(repo.join("notes/new.md")).unwrap();
        }
        go(&r, &[]);
        clean(&repo);
        assert_eq!(repo.join(BOB).exists(), !landed, "{stop}");
        drop(d);
        if whole {
            assert!(landed && left > 3, "{left}");
            return;
        }
    }
}

/// A person changes the line that a waiting save changes. A second save, made from that one, adds a line elsewhere and goes in. It doesn't show that the
/// first is in as well.
#[test]
fn a_later_save_does_not_take_the_one_before_it_along() {
    let (_d, repo) = brain("later");
    let at = repo.join(ALICE);
    let (base, first) = ("a\n\nb\n\nc\n", "a\n\nb first\n\nc\n");
    put(&at, base);
    git(&repo, &["commit", "-qam", "base"]);
    let all = [
        change("s1", ALICE, base, first),
        change("s2", ALICE, first, "a\n\nb first\n\nc\n\nsecond\n"),
    ];
    put(&at, "a\n\nb by hand\n\nc\n");
    git(&repo, &["commit", "-qam", "by hand"]);
    let step = |s: &str| assert_ne!(s, "files written");
    let r = Repo::open(&repo, "main", std::sync::Arc::new(step)).unwrap();
    let go = |r: &Repo| {
        let head = r.head().unwrap();
        r.pass(&all, head.as_deref(), |_| false, |_, _| true, KEEP)
            .unwrap()
            .unwrap()
    };
    assert!(catch_unwind(AssertUnwindSafe(|| go(&r))).is_err());
    drop(r);
    assert_eq!(text(&at), "a\n\nb by hand\n\nc\n\nsecond\n");
    put(&at, "a, and more\n\nb by hand\n\nc\n\nsecond\n");
    git(&repo, &["commit", "-qam", "all of it"]);
    let pass = go(&Repo::open(&repo, "main", no_step()).unwrap());
    let ids = |all: &[&str]| all.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(
        pass.held.iter().map(|h| h.id.clone()).collect::<Vec<_>>(),
        ids(&["s1"])
    );
    assert_eq!(
        pass.done.iter().map(|d| d.id.clone()).collect::<Vec<_>>(),
        ids(&["s2"])
    );
}

/// Somebody has the save's lines at another place, or only those of a later save. Git's version stays, and nobody calls the save done.
#[test]
fn a_save_is_only_done_if_all_of_it_is_there() {
    let ends = |killed: bool, base: &str, all: &[Save], theirs: &str| {
        let (d, repo) = brain("done");
        put(&repo.join(ALICE), base);
        git(&repo, &["commit", "-qam", "base"]);
        if killed {
            let step = |s: &str| assert_ne!(s, "files written");
            let r = Repo::open(&repo, "main", std::sync::Arc::new(step)).unwrap();
            assert!(catch_unwind(AssertUnwindSafe(|| go(&r, all))).is_err());
        }
        put(&repo.join(ALICE), theirs);
        git(&repo, &["commit", "-qam", "by hand"]);
        let pass = go(&Repo::open(&repo, "main", no_step()).unwrap(), all);
        let held: Vec<String> = pass.held.into_iter().map(|h| h.id).collect();
        drop(d);
        (held, git_text(&pass.done))
    };
    let one = |base, new| [change("s1", ALICE, base, new)];
    // Under another heading.
    let base = "# Yes\n# Notes\n";
    let all = one(base, "# Yes\n- ship\n# Notes\n");
    let (held, _) = ends(false, base, &all, "# Yes\n# No\n- ship\n# Notes\n");
    assert_eq!(held, ["s1"]);
    // About somebody else.
    let base = "## Alice\nmember\n\n\n## Bob\nmember\n";
    let all = one(base, "## Alice\nadmin\n\n\n## Bob\nmember\n");
    let theirs = "## Alice\nmember\n\n\n## Bob\nadmin\n";
    let (_, text) = ends(true, base, &all, theirs);
    assert_eq!(text, "## Alice\nadmin\n\n\n## Bob\nadmin\n");
    // Only the later one of two.
    let all = [
        change("s1", ALICE, "a\n", "a\nfirst\n"),
        change("s2", ALICE, "a\nfirst\n", "a\nfirst\nsecond\n"),
    ];
    let (held, text) = ends(true, "a\n", &all, "a\nsecond\n");
    assert!(held.contains(&"s1".into()) && text.is_empty(), "{held:?}");
    // Both, with more of his own. The later one replaced a line of the first.
    let all = [
        change("s1", ALICE, "a\n\n\nz\n", "a\nfirst\n\n\nz\n"),
        change("s2", ALICE, "a\nfirst\n\n\nz\n", "a\nsecond\n\n\nz\n"),
    ];
    let theirs = "a\nsecond\n\n\nz, and more\n";
    let (held, text) = ends(true, "a\n\n\nz\n", &all, theirs);
    assert_eq!((held.len(), &*text), (0, theirs));
}
fn go(r: &Repo, all: &[Save]) -> gbrain_git::Pass {
    let head = r.head().unwrap();
    let pass = r.pass(all, head.as_deref(), |_| false, |_, _| true, KEEP);
    pass.unwrap().unwrap()
}
/// What the last save that's done left.
fn git_text(done: &[gbrain_git::Done]) -> String {
    let last = done.last().and_then(|d| d.files[0].1.clone());
    String::from_utf8(last.unwrap_or_default()).unwrap()
}

#[test]
fn what_the_repository_ignores_or_encrypts_stays_out_of_it() {
    let (_d, repo) = brain("ignored");
    put(&repo.join(".gitignore"), "diary/\n");
    put(&repo.join(".gitattributes"), "vault/** filter=crypt\n");
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-qm", "rules"]);
    let all = [
        new("s1", "diary/today.md", "dear diary\n"),
        new("s2", "vault/key.md", "words\n"),
        change(
            "s3",
            "diary/today.md",
            "dear diary\n",
            "dear diary, and more\n",
        ),
        new("s4", "notes/open.md", "open\n"),
    ];
    let pass = go(&Repo::open(&repo, "main", no_step()).unwrap(), &all);
    let held: Vec<_> = pass.held.iter().map(|h| (&*h.id, h.for_now)).collect();
    assert_eq!(held, [("s1", true), ("s2", true), ("s3", true)]);
    assert!(pass.held[0].why.contains("ignores") && pass.held[1].why.contains("crypt"));
    assert_eq!(pass.done.len(), 1);
    assert!(!repo.join("diary").exists());
    // A person has put the file into Git all the same.
    put(&repo.join("diary/today.md"), "dear diary\n");
    git(&repo, &["add", "-f", "diary/today.md"]);
    git(&repo, &["commit", "-qm", "mine"]);
    let pass = go(&Repo::open(&repo, "main", no_step()).unwrap(), &all[2..3]);
    assert_eq!(pass.done.len(), 1);
}

#[test]
fn a_program_stays_a_program() {
    use std::os::unix::fs::PermissionsExt;
    let (_d, repo) = brain("program");
    fs::set_permissions(repo.join(ALICE), fs::Permissions::from_mode(0o755)).unwrap();
    git(&repo, &["commit", "-qam", "runs"]);
    let r = Repo::open(&repo, "main", no_step()).unwrap();
    go(&r, &[change("s1", ALICE, A, "new\n")]);
    assert!(git(&repo, &["ls-tree", "main", ALICE]).starts_with("100755"));
    clean(&repo);
}

/// A push takes in what others have pushed, and is killed. The source is a folder of the repository.
#[test]
fn a_push_that_was_cut_short_loses_no_edit_and_goes_on() {
    for (stop, edits) in [("a file swapped", true), ("files written", false)] {
        let (d, there) = brain("pushed");
        git(&there, &["config", "receive.denyCurrentBranch", "ignore"]);
        let here = d.0.join("here");
        git(&d.0, &["clone", "-q", "repo", "here"]);
        let theirs = |text: &str, also: &str| {
            put(&there.join(ALICE), text);
            put(&there.join(also), text);
            git(&there, &["add", "-A"]);
            git(&there, &["commit", "-qm", text]);
        };
        theirs("theirs\n", "outside.md");
        let (at, once) = (here.join(ALICE), std::sync::atomic::AtomicBool::new(edits));
        let edited = at.clone();
        let step = move |s: &str| {
            if s == "new files beside the old" && once.swap(false, SeqCst) {
                put(&edited, "by hand\n");
            }
            assert_ne!(s, stop);
        };
        let folder = here.join("people");
        let open = |step| Repo::open(&folder, "main", step).unwrap();
        let r = open(std::sync::Arc::new(step));
        let remote = r.upstream().unwrap().unwrap();
        assert!(catch_unwind(AssertUnwindSafe(|| r.push(&remote))).is_err());
        drop(r);
        let r = open(no_step());
        // The next one leaves the other file alone.
        theirs("theirs too\n", "another.md");
        put(&there.join("outside.md"), "");
        git(&there, &["commit", "-qam", "empty"]);
        let head = r.head().unwrap();
        for _ in 0..3 {
            let _ = r.pass(&[], head.as_deref(), |_| false, |_, _| true, KEEP);
        }
        if edits {
            assert_eq!(text(&at), "by hand\n");
        } else {
            clean(&here);
            assert!(matches!(
                r.push(&remote).unwrap(),
                gbrain_git::Pushed::Done(_)
            ));
            assert_eq!(text(&at), "theirs too\n");
            clean(&here);
        }
    }
}

/// An old file is replaced while an editor has it open.
#[test]
fn a_replaced_file_is_kept_from_when_it_was_replaced() {
    use std::io::Write;
    use std::time::{Duration, SystemTime};
    let (_d, repo) = brain("replaced");
    let mut open = fs::File::options()
        .append(true)
        .open(repo.join(ALICE))
        .unwrap();
    open.set_modified(SystemTime::now() - Duration::from_secs(3600))
        .unwrap();
    let r = Repo::open(&repo, "main", no_step()).unwrap();
    let long = |all: &[Save]| {
        let head = r.head().unwrap();
        let keep = Duration::from_secs(600);
        r.pass(all, head.as_deref(), |_| false, |_, _| true, keep)
    };
    long(&[change("s1", ALICE, A, "new\n")]).unwrap();
    long(&[]).unwrap();
    open.write_all(b"by hand\n").unwrap();
    assert!(long(&[]).is_err() || text(&repo.join(ALICE)).contains("by hand"));
    assert_eq!(text(&repo.join(ALICE)), format!("{A}by hand\n"));
}

/// As long as the engine keeps a replaced file for whoever has it open.
const OPEN: Duration = Duration::from_secs(600);
/// Everything that anybody can still find: the file, Git, and what was kept beside them.
fn anywhere(repo: &Path, r: &Repo, path: &str) -> String {
    let kept = r.kept().unwrap();
    let kept: String = kept.iter().map(|f| text(f)).collect();
    git(repo, &["log", "-p", "--format="]) + &text(&repo.join(path)) + &kept
}

/// An editor writes into the file itself, and two passes replace it before he's done.
#[test]
fn an_edit_that_is_written_while_two_passes_replace_the_file_is_there() {
    use std::io::Write;
    let (d, repo) = brain("twice-replaced");
    let mut q = Queue::open(&d.0, no_step());
    let mut open = fs::File::options()
        .write(true)
        .open(repo.join(ALICE))
        .unwrap();
    q.save(&change("s1", ALICE, A, "one\n"));
    assert_eq!(q.pass_keeping(OPEN), []);
    q.save(&change("s2", ALICE, "one\n", "two\n"));
    assert_eq!(q.pass_keeping(OPEN), []);
    open.write_all(b"first half\n").unwrap();
    q.pass_keeping(OPEN);
    open.write_all(b"second half\n").unwrap();
    q.pass_keeping(OPEN);
    let all = anywhere(&repo, &q.repo, ALICE);
    assert!(all.contains("first half\nsecond half\n"), "{all}");
}

/// The same, and it's saved again before the first edit is back in its place.
#[test]
fn an_edit_that_is_written_while_the_file_is_saved_again_is_there() {
    use std::io::Write;
    let (d, repo) = brain("saved-again");
    let mut open = fs::File::options()
        .write(true)
        .open(repo.join(ALICE))
        .unwrap();
    let (at, mut half) = (repo.join(ALICE), Some(open.try_clone().unwrap()));
    let half = std::sync::Mutex::new(half.take());
    let step = std::sync::Arc::new(move |step: &'static str| {
        if step == "a file swapped"
            && let Some(mut open) = half.lock().unwrap().take()
        {
            open.write_all(b"first half\n").unwrap();
            put(&at, "saved again\n");
        }
    });
    let mut q = Queue::open(&d.0, step);
    q.save(&change("s1", ALICE, A, "one\n"));
    q.pass_keeping(OPEN);
    open.write_all(b"second half\n").unwrap();
    q.pass_keeping(OPEN);
    let all = anywhere(&repo, &q.repo, ALICE);
    assert!(all.contains("first half\nsecond half\n"), "{all}");
    assert_eq!(text(&repo.join(ALICE)), "saved again\n");
}

/// What he puts back is a version Git has. It's his edit all the same: he took an agent's save out again.
#[test]
fn an_undone_save_stays_undone_when_the_next_one_replaces_the_file() {
    use std::io::Write;
    for through_the_open_file in [false, true] {
        let (d, repo) = brain(&format!("undone-{through_the_open_file}"));
        let at = repo.join(ALICE);
        let mut q = Queue::open(&d.0, no_step());
        q.save(&change("s1", ALICE, A, "one\n"));
        assert_eq!(q.pass_keeping(OPEN), []);
        let mut open = fs::File::options().write(true).open(&at).unwrap();
        let (place, undone) = (at.clone(), std::sync::atomic::AtomicBool::new(false));
        let step = std::sync::Arc::new(move |step: &'static str| {
            if step == "new files beside the old"
                && !through_the_open_file
                && !undone.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                put(&place, A);
            }
        });
        let mut q = Queue::open(&d.0, step);
        q.save(&change("s2", ALICE, "one\n", "two\n"));
        let held = q.pass_keeping(OPEN);
        if through_the_open_file {
            assert_eq!(held, []);
            open.set_len(0).unwrap();
            open.write_all(A.as_bytes()).unwrap();
            q.pass_keeping(OPEN);
        } else {
            assert_eq!(held.len(), 1);
        }
        assert_eq!(text(&at), A);
        assert_eq!(q.pass_keeping(OPEN).len(), held.len());
        assert_eq!(text(&at), A);
    }
}

/// It goes back into its place, and just then he saves once more.
#[test]
fn an_edit_that_goes_back_does_not_replace_a_newer_one() {
    let (_d, repo) = brain("newer");
    let at = repo.join(ALICE);
    let step = std::sync::Arc::new(move |step: &'static str| match step {
        "new files beside the old" => put(&at, "by hand\n"),
        "a person's edit about to go back" => put(&at, "once more\n"),
        _ => {}
    });
    let r = Repo::open(&repo, "main", step).unwrap();
    let head = r.head().unwrap();
    let all = [change("s1", ALICE, A, "one\n")];
    // Its file is known to be Git's when the pass looks, and his edit comes while it's being swapped.
    let _ = r.pass(&all, head.as_deref(), |_| false, |_, _| true, KEEP);
    assert_eq!(text(&repo.join(ALICE)), "once more\n");
    let all = anywhere(&repo, &r, ALICE);
    assert!(all.contains("by hand\n"), "{all}");
}

const DIES: &str = "GBRAIN_GIT_DIES_IN_A_REFTABLE";
/// A reftable has one lock for all branches. A pass takes it only to move the branch, and says so before (`left_in_reftable`). A Git that took it for
/// anything else is killed here with the pass, as in a crash.
#[test]
fn a_pass_that_dies_locks_nobody_out_of_a_reftable() {
    let me = "a_pass_that_dies_locks_nobody_out_of_a_reftable";
    if let Ok(dir) = std::env::var(DIES) {
        let mut q = Queue::open(Path::new(&dir), no_step());
        q.save(&new("s1", "x.md", "x\n"));
        q.pass();
        return;
    }
    if !has_reftable() {
        return;
    }
    let d = Dir::new("reftable-dies");
    let repo = d.0.join("repo");
    fs::create_dir_all(&repo).unwrap();
    start_as(&repo, "reftable");
    let bin = d.0.join("bin");
    let script = r#"#!/bin/sh
PATH=${PATH#*:}
at=$GBRAIN_GIT_DIES_IN_A_REFTABLE/repo/.git/reftable/tables.list
was=$(cat "$at")
git "$@"
code=$?
case " $* " in
*" --stdin "*) ;;
*) if [ "$was" != "$(cat "$at")" ]; then cp "$at" "$at.lock" && kill -9 $PPID; fi ;;
esac
exit $code
"#;
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("git"), script).unwrap();
    let mode = std::os::unix::fs::PermissionsExt::from_mode(0o755);
    fs::set_permissions(bin.join("git"), mode).unwrap();
    let path = std::env::var("PATH").unwrap();
    let pass = Command::new(std::env::current_exe().unwrap())
        .args([me, "--exact"])
        .env(DIES, &d.0)
        .env("PATH", format!("{}:{path}", bin.display()))
        .output()
        .unwrap();
    let mut q = Queue::open(&d.0, no_step());
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "by hand"]);
    assert_eq!(q.pass(), []);
    assert!(pass.status.success(), "{pass:?}");
    assert_eq!(q.in_git().len(), 1);
    clean(&repo);
}

/// A person stages a file and changes it again in the same second, to a text as long as the one before. Git has to see that after a save, too.
#[test]
fn an_edit_right_after_it_was_staged_is_seen() {
    for n in 0..5 {
        let (_d, repo) = brain(&format!("staged-{n}"));
        put(&repo.join(ALICE), "one\n");
        git(&repo, &["add", ALICE]);
        fs::write(repo.join(ALICE), "two\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let r = Repo::open(&repo, "main", no_step()).unwrap();
        let head = r.head().unwrap();
        let all = [new("s1", "notes/new.md", "new\n")];
        r.pass(&all, head.as_deref(), |_| false, |_, _| true, KEEP)
            .unwrap();
        assert_eq!(git(&repo, &["diff", "--name-only"]).trim(), ALICE);
    }
}

/// The power failed while a person committed. The branch isn't at his commit, and an object of it is empty. A save with the same text is whole.
#[test]
fn an_object_that_a_power_cut_emptied_is_written_again() {
    let (_d, repo) = brain("emptied");
    put(&repo.join("same"), "the same words\n");
    let id = git(&repo, &["hash-object", "-w", "same"]);
    fs::remove_file(repo.join("same")).unwrap();
    let object = repo.join(format!(".git/objects/{}/{}", &id[..2], id[2..].trim()));
    fs::remove_file(&object).unwrap();
    put(&object, "");
    let r = Repo::open(&repo, "main", no_step()).unwrap();
    let head = r.head().unwrap();
    let all = [new("s1", "notes/new.md", "the same words\n")];
    r.pass(&all, head.as_deref(), |_| false, |_, _| true, KEEP)
        .unwrap();
    git(&repo, &["fsck", "--full", "--strict"]);
    assert_eq!(
        git(&repo, &["show", "main:notes/new.md"]).trim(),
        "the same words"
    );
}
const KEEP: std::time::Duration = std::time::Duration::ZERO;

/// What another checkout has encrypted would be there as it is in Git, and look like an edit.
#[test]
fn a_file_that_git_decrypts_is_left_to_the_person() {
    let (d, there) = brain("filtered");
    git(&there, &["config", "receive.denyCurrentBranch", "ignore"]);
    put(&there.join(".gitattributes"), "vault/** filter=turn\n");
    git(&there, &["add", "-A"]);
    git(&there, &["commit", "-qm", "attributes"]);
    git(&d.0, &["clone", "-q", "repo", "here"]);
    let here = d.0.join("here");
    for repo in [&there, &here] {
        for how in ["clean", "smudge"] {
            git(repo, &["config", &format!("filter.turn.{how}"), "rev"]);
        }
    }
    put(&there.join("vault/a.md"), "secret\n");
    git(&there, &["add", "-A"]);
    git(&there, &["commit", "-qm", "vault"]);
    let r = Repo::open(&here, "main", no_step()).unwrap();
    let remote = r.upstream().unwrap().unwrap();
    let Pushed::Waits(why) = r.push(&remote).unwrap() else {
        panic!()
    };
    assert_eq!(why, "vault/a.md goes through a filter of Git; run git pull");
    git(&here, &["pull", "-q"]);
    assert_eq!(text(&here.join("vault/a.md")), "secret\n");
    clean(&here);
    assert!(matches!(
        r.push(&remote).unwrap(),
        Pushed::Done(_) | Pushed::Nothing
    ));
}

/// Git leaves the index free meanwhile, and refuses the commit if the branch has moved when he's done.
#[test]
fn somebody_who_writes_a_commit_message_can_finish_it() {
    let all = [
        ("files", "done"),
        ("files", "given up"),
        ("reftable", "done"),
        ("reftable", "given up"),
    ];
    for (refs, commits) in all.into_iter().take(if has_reftable() { 4 } else { 2 }) {
        let d = Dir::new(&format!("message-{refs}-{}", &commits[..4]));
        let repo = d.0.join("repo");
        fs::create_dir_all(&repo).unwrap();
        start_as(&repo, refs);
        put(&repo.join(BOB), "by hand\n");
        git(&repo, &["add", BOB]);
        // A file system can give two files the same time for some milliseconds, and nobody writes a message that soon after a commit.
        std::thread::sleep(std::time::Duration::from_millis(20));
        let (begun, go) = (d.0.join("begun"), d.0.join("go"));
        let editor = d.0.join("editor");
        let ends = if commits == "done" {
            "echo his words > \"$1\""
        } else {
            "exit 1"
        };
        put(
            &editor,
            &format!(
                "touch {}; while [ ! -e {} ]; do sleep 0.02; done; {ends}\n",
                begun.display(),
                go.display()
            ),
        );
        let mut his = std::process::Command::new("git")
            .current_dir(&repo)
            .args(["-c", "user.name=person", "-c", "user.email=p@example.com"])
            .args(["-c", &format!("core.editor=sh {}", editor.display())])
            .arg("commit")
            .stderr(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        while !begun.exists() {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let mut q = Queue::open(&d.0, no_step());
        q.save(&change("s1", ALICE, A, "one\n"));
        let held = q.pass();
        assert!(held[0].for_now, "{held:?}");
        assert_eq!(held[0].why, "somebody is writing the message of a commit");
        put(&go, "");
        assert_eq!(his.wait().unwrap().success(), commits == "done");
        let message = repo.join(".git/COMMIT_EDITMSG");
        if commits == "given up" {
            // For a while nobody can tell.
            assert!(q.pass()[0].for_now);
            let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(601);
            let f = fs::File::options().write(true).open(&message).unwrap();
            f.set_modified(long_ago).unwrap();
        }
        assert_eq!(q.pass(), []);
        let log = git(&repo, &["log", "--format=%s"]);
        let has = log.lines().filter(|l| *l == "his words").count();
        assert_eq!(has, usize::from(commits == "done"), "{log}");
        assert_eq!(text_of(&repo, ALICE), "one\n");
    }
}
fn text_of(repo: &std::path::Path, path: &str) -> String {
    git(repo, &["show", &format!("main:{path}")])
}

/// Its message is there, and the branch never moves.
#[test]
fn a_commit_that_has_nothing_to_commit_holds_up_nobody() {
    let (d, repo) = brain("empty");
    let mut q = Queue::open(&d.0, no_step());
    let mut was = A.to_string();
    for n in 0..3 {
        let empty = try_git(&repo, &["commit", "-qm", "by a job\n\n- a\n- b\n- c"]);
        assert!(empty.is_err());
        let next = format!("{n}\n");
        q.save(&change(&format!("s{n}"), ALICE, &was, &next));
        assert_eq!(q.pass(), []);
        assert_eq!(text_of(&repo, ALICE), next);
        was = next;
    }
}

/// Killed after the files were there and before they were in a commit, and the saves are gone when it's back. `head`: whether the branch had a commit.
fn very_many_are_taken_back(head: bool) {
    let d = Dir::new(if head { "back-many" } else { "back-first" });
    let repo = d.0.join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main", "."]);
    if head {
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
    }
    let long = "a-title-that-is-as-long-as-many-titles-of-notes-are-".repeat(4);
    let mut s = new("s1", "x.md", "x\n");
    let one = s.files.remove(0);
    s.files = (0..11_000)
        .map(|n| File {
            path: format!("notes/{long}{n}.md"),
            ..one.clone()
        })
        .collect();
    let at = |step: Step| Repo::open(&repo, "main", step).unwrap();
    let pass = |r: &Repo, all: &[Save]| {
        let head = r.head().unwrap();
        r.pass(all, head.as_deref(), |_| false, |_, _| true, Duration::ZERO)
            .unwrap()
            .unwrap()
    };
    let dies = at(std::sync::Arc::new(|s| {
        assert_ne!(s, "the branch is locked")
    }));
    assert!(catch_unwind(AssertUnwindSafe(|| pass(&dies, &[s]))).is_err());
    drop(dies);
    assert_eq!(fs::read_dir(repo.join("notes")).unwrap().count(), 11_000);
    pass(&at(no_step()), &[]);
    let left = fs::read_dir(repo.join("notes")).map_or(0, Iterator::count);
    assert_eq!(
        (left, git(&repo, &["status", "--porcelain"])),
        (0, String::new())
    );
}
#[test]
fn very_many_files_of_a_pass_that_was_cut_short_are_taken_back() {
    very_many_are_taken_back(true);
    very_many_are_taken_back(false);
}

#[test]
fn a_file_is_as_old_as_its_first_commit_and_as_new_as_its_last() {
    let (_d, repo) = brain("times");
    let r = Repo::open(&repo, "main", no_step()).unwrap();
    let began = r.head().unwrap().unwrap();
    let commit = |at: u64, what: &[&str]| {
        git(&repo, &["add", "-A"]);
        let mut c = Command::new("git");
        c.current_dir(&repo)
            .env("GIT_COMMITTER_DATE", format!("{at} -0500"))
            .env("GIT_CONFIG_GLOBAL", "/dev/null");
        c.args([
            "-c",
            "user.name=person",
            "-c",
            "user.email=person@example.com",
        ]);
        assert!(c.args(what).status().unwrap().success());
    };
    let now = ["commit", "-qm", "x"];
    let long = "One line.\nAnother line.\nAnd a third one.\n";
    put(&repo.join("a b.md"), long);
    put(&repo.join("gone.md"), "x\n");
    put(&repo.join("é.md"), "x\n");
    commit(1_600_000_000, &now);
    fs::create_dir_all(repo.join("new")).unwrap();
    fs::rename(repo.join("a b.md"), repo.join("new/a\tb.md")).unwrap();
    fs::remove_file(repo.join("gone.md")).unwrap();
    commit(1_600_000_100, &now);
    let middle = r.head().unwrap().unwrap();
    // Two branches at once, and a file that only the merge has.
    git(&repo, &["checkout", "-qb", "side"]);
    put(&repo.join("side.md"), "x\n");
    commit(1_600_000_300, &now);
    git(&repo, &["checkout", "-q", "main"]);
    put(&repo.join("é.md"), "y\n");
    commit(1_600_000_200, &now);
    git(&repo, &["merge", "-q", "--no-ff", "--no-commit", "side"]);
    put(&repo.join("merge.md"), "x\n");
    commit(1_600_000_400, &now);
    let head = r.head().unwrap().unwrap();
    let all = r.times(None, &head).unwrap();
    let day = |n: u64| 1_600_000_000 + n;
    assert_eq!(all.of("new/a\tb.md"), Some((day(0), day(100))));
    assert_eq!(all.of("é.md"), Some((day(0), day(200))));
    assert_eq!(all.of("side.md"), Some((day(300), day(300))));
    assert_eq!(all.of("merge.md"), all.of("never.md"));
    let last = r.times(Some(&middle), &head).unwrap();
    assert_eq!(last.of("é.md"), Some((day(200), day(200))));
    assert_eq!(last.of("side.md"), Some((day(300), day(300))));
    assert!(r.times(None, &began).unwrap().of(ALICE).unwrap().0 > day(400));
    for (name, value) in [
        ("log.showRoot", "false"),
        ("log.follow", "true"),
        ("log.showSignature", "true"),
        ("color.ui", "always"),
    ] {
        git(&repo, &["config", name, value]);
        assert_eq!(r.times(None, &head).unwrap(), all, "{name}");
    }
}
