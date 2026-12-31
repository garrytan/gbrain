//! The process is killed at every step, and again at every step after the restart, while saves come in and a person edits and commits the same
//! files. No confirmed save may be lost or be in Git twice, and nothing the person did may be gone or committed for him.

use common::*;
use gbrain_git::{Save, Step};
use std::collections::BTreeSet;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

mod common;

const CHILD: &str = "GBRAIN_GIT_KILLS_CHILD";

enum Op {
    Save(Save),
    /// A person changes one text of a file into another, or removes the file if both are empty.
    Edit(&'static str, &'static str, &'static str),
    Stage(&'static str),
    Commit(&'static str),
    Pass,
}
use Op::{Commit, Edit, Pass, Stage};

/// What happens, and which saves are held at its end.
fn cases() -> Vec<(&'static str, Vec<Op>, Vec<&'static str>)> {
    let put = |id: &str, who: &str, path, base, new: &str| {
        Op::Save(save(id, who, &[(path, base, Some(new))]))
    };
    let (a1, a3) = (
        A.replace("Acme", "Acme-s1"),
        A.replace("works at Acme", "founded Acme-s3"),
    );
    let a2 = a1.replace("tea", "tea-s2");
    let s1 = || put("s1", "alice", ALICE, Some(A), &a1);
    let s2 = || put("s2", "bob", ALICE, Some(&a1), &a2);
    let s3 = || put("s3", "alice", ALICE, Some(A), &a3);
    let mut merged = save(
        "s4",
        "agent",
        &[(
            ALICE,
            Some(&A.replace("Acme", "Acme-o1")),
            Some(&A.replace("works at Acme", "founded Acme-o1-s3-s4")),
        )],
    );
    merged.settles.push("s3".into());
    let mut moved = save(
        "s5",
        "alice",
        &[("people/robert.md", Some(B), Some("# Robert-s5\n"))],
    );
    moved.files[0].from = Some(BOB.into());
    vec![
        (
            "three saves",
            vec![s1(), s2(), put("s6", "carol", NEW, None, "new-s6\n"), Pass],
            vec![],
        ),
        (
            "two rounds",
            vec![
                s1(),
                Pass,
                s2(),
                put("s6", "alice", BOB, Some(B), "# Bob-s6\n"),
                Pass,
            ],
            vec![],
        ),
        (
            "one save, three files",
            vec![
                Op::Save(save(
                    "s1",
                    "alice",
                    &[
                        (ALICE, Some(A), Some(&a1)),
                        (BOB, Some(B), None),
                        (NEW, None, Some("new-s1\n")),
                    ],
                )),
                Pass,
            ],
            vec![],
        ),
        ("a file moved", vec![Op::Save(moved.clone()), Pass], vec![]),
        (
            "the same version, other lines",
            vec![
                s1(),
                put("s2", "bob", ALICE, Some(A), &A.replace("tea", "tea-s2")),
                Pass,
            ],
            vec![],
        ),
        (
            "the same version, the same line",
            vec![s1(), put("s3", "bob", ALICE, Some(A), &a3), Pass],
            vec!["s3"],
        ),
        (
            "other lines, committed",
            vec![s1(), Edit(ALICE, "tea", "tea-o1"), Commit(ALICE), Pass],
            vec![],
        ),
        (
            "other lines, not committed",
            vec![s1(), Edit(ALICE, "tea", "tea-o1"), Pass],
            vec!["s1"],
        ),
        (
            "other lines, committed later",
            vec![
                s1(),
                Edit(ALICE, "tea", "tea-o1"),
                Pass,
                Commit(ALICE),
                Pass,
            ],
            vec![],
        ),
        (
            "other lines, staged",
            vec![s1(), Edit(ALICE, "tea", "tea-o1"), Stage(ALICE), Pass],
            vec!["s1"],
        ),
        (
            "the same line, settled by an agent",
            vec![
                s3(),
                Edit(ALICE, "Acme", "Acme-o1"),
                Commit(ALICE),
                Pass,
                Op::Save(merged),
                Pass,
            ],
            vec![],
        ),
        (
            "committed, and changed again",
            vec![
                s3(),
                put("s6", "bob", BOB, Some(B), "# Bob-s6\n"),
                Edit(ALICE, "Acme", "Acme-o1"),
                Commit(ALICE),
                Edit(ALICE, "tea", "tea-o2"),
                Pass,
            ],
            vec!["s3"],
        ),
        (
            "the file removed and committed",
            vec![s1(), Edit(ALICE, "", ""), Commit(ALICE), Pass],
            vec!["s1"],
        ),
        (
            "the file removed",
            vec![s1(), Edit(ALICE, "", ""), Pass],
            vec!["s1"],
        ),
        (
            "a file where a save makes one",
            vec![
                put("s1", "alice", NEW, None, "new-s1\n"),
                Edit(NEW, "", "new-o1\n"),
                Pass,
            ],
            vec!["s1"],
        ),
        (
            "moved, and changed by a person",
            vec![
                Edit(BOB, "Beta", "Beta-o1"),
                Commit(BOB),
                Op::Save(moved),
                Pass,
            ],
            vec!["s5"],
        ),
    ]
}

fn person(repo: &Path, op: &Op) {
    match op {
        Edit(path, "", "") => std::fs::remove_file(repo.join(path)).unwrap(),
        Edit(path, old, new) => {
            let text = std::fs::read_to_string(repo.join(path)).unwrap_or_default();
            let text = if old.is_empty() {
                text + new
            } else {
                text.replace(old, new)
            };
            put(&repo.join(path), &text);
        }
        Stage(path) => {
            git(repo, &["add", "-A", path]);
        }
        Commit(path) if !git(repo, &["status", "--porcelain", "--", path]).is_empty() => {
            git(repo, &["add", "-A", path]);
            git(repo, &["commit", "-q", "-m", "by hand", "--", path]);
        }
        _ => {}
    }
}

/// Goes on where the last process stopped. `what`: which case, at which step it dies (0: never), and whether it plays on or only starts.
fn child(what: &str) {
    let mut w = what.splitn(4, ' ');
    let mut n = || w.next().unwrap().parse::<usize>().unwrap();
    let (case, stop, plays) = (n(), n(), n() == 1);
    let dir = Path::new(w.next().unwrap());
    let at = Arc::new(AtomicUsize::new(0));
    let step: Step = Arc::new(move |name| {
        if at.fetch_add(1, SeqCst) + 1 == stop {
            println!("\nstopped {name}");
            std::io::stdout().flush().unwrap();
            std::process::abort();
        }
    });
    let done: BTreeSet<usize> = std::fs::read_to_string(dir.join("done"))
        .unwrap_or_default()
        .lines()
        .map(|l| l.parse().unwrap())
        .collect();
    let mut q = Queue::open(dir, step);
    if !done.is_empty() || !plays {
        q.pass();
    }
    if plays {
        let mut log = std::fs::File::options()
            .append(true)
            .create(true)
            .open(dir.join("done"))
            .unwrap();
        for (i, op) in cases()[case]
            .1
            .iter()
            .enumerate()
            .filter(|(i, _)| !done.contains(i))
        {
            match op {
                Op::Save(s) => q.save(s),
                Pass => drop(q.pass()),
                op => person(&dir.join("repo"), op),
            }
            writeln!(log, "{i}").unwrap();
        }
    }
    println!("\nfinished");
}

/// Where it was stopped, or `None` if it got to its end.
fn run(case: usize, stop: usize, plays: bool, dir: &Path) -> Option<String> {
    let mut c = Command::new(std::env::current_exe().unwrap());
    c.args(["killed_at_every_step", "--nocapture"]).env(
        CHILD,
        format!("{case} {stop} {} {}", u8::from(plays), dir.display()),
    );
    let out = c.stderr(Stdio::piped()).output().unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    if said.lines().any(|l| l == "finished") {
        return None;
    }
    let at = said.lines().find_map(|l| l.strip_prefix("stopped "));
    Some(
        at.unwrap_or_else(|| {
            panic!(
                "case {case}, step {stop}: {}",
                String::from_utf8_lossy(&out.stderr)
            )
        })
        .into(),
    )
}

fn check(dir: &Path, ops: &[Op], confirmed: &dyn Fn(usize) -> bool, held: Option<&[&str]>) {
    let (repo, q) = (dir.join("repo"), Queue::open(dir, no_step()));
    let in_git = q.in_git();
    let settled: Vec<_> = ops
        .iter()
        .filter_map(|o| if let Op::Save(s) = o { Some(s) } else { None })
        .filter(|s| in_git.contains_key(&s.id))
        .flat_map(|s| s.settles.clone())
        .collect();
    let mut by_hand = 1;
    for (i, op) in ops.iter().enumerate() {
        let all = |path: &str| {
            let log = git(
                &repo,
                &["log", "--format=%H", "--full-history", "main", "--", path],
            );
            log.lines()
                .filter_map(|c| try_git(&repo, &["cat-file", "blob", &format!("{c}:{path}")]).ok())
                .collect::<String>()
        };
        match op {
            Op::Save(s) => {
                let (times, waits) = (
                    in_git.get(&s.id).copied().unwrap_or(0),
                    q.waiting.iter().any(|w| w == s),
                );
                assert!(
                    times + usize::from(waits) <= 1,
                    "{} is {times} times in Git, waits: {waits}",
                    s.id
                );
                assert!(
                    times == 1 || waits || settled.contains(&s.id) || !confirmed(i),
                    "{} was confirmed and is lost",
                    s.id
                );
                if times == 1 {
                    let who = git(
                        &repo,
                        &[
                            "log",
                            "--format=%(trailers:key=Gbrain-Save,valueonly)",
                            &format!("--grep=^Gbrain-Save: {} ", s.id),
                        ],
                    );
                    let mut lines = who.lines().filter(|l| l.starts_with(&format!("{} ", s.id)));
                    let line = lines.next().unwrap();
                    assert!(line.contains(&format!(" {} <", s.who.name)), "{line}");
                    for f in &s.files {
                        let text = f
                            .bytes
                            .as_ref()
                            .map_or("", |b| std::str::from_utf8(&b.0).unwrap());
                        for word in text.split_whitespace().filter(|w| w.contains("-s")) {
                            assert!(
                                all(&f.path).contains(word),
                                "{}: {word} is in no version",
                                s.id
                            );
                        }
                    }
                }
            }
            Edit(path, _, new) if confirmed(i) => {
                let here = std::fs::read_to_string(repo.join(path)).unwrap_or_default();
                assert!(
                    (here + &all(path)).contains(new.trim()),
                    "the person's {new} is gone"
                );
            }
            Commit(_) => by_hand += 1,
            _ => {}
        }
    }
    assert!(in_git.len() <= ops.iter().filter(|o| matches!(o, Op::Save(_))).count());
    let theirs = git(&repo, &["log", "--format=%s", "--author=^person", "main"]);
    assert!(
        theirs.lines().count() <= by_hand,
        "commits in the person's name: {theirs}"
    );
    assert_eq!(git(&repo, &["fsck", "--strict", "--no-dangling"]), "");
    assert!(q.repo.kept().unwrap().is_empty());
    if let Some(held) = held {
        assert_eq!(
            q.waiting.iter().map(|w| &w.id[..]).collect::<Vec<_>>(),
            held
        );
        let dirty = git(&repo, &["status", "--porcelain", "-uall"]);
        let edits: Vec<&str> = ops
            .iter()
            .filter_map(|o| if let Edit(p, ..) = o { Some(*p) } else { None })
            .collect();
        assert!(
            dirty
                .lines()
                .all(|l| edits.contains(&l[3..].trim_matches('"'))),
            "{dirty}"
        );
    }
}

/// `TWICE=1` also kills it at every step after the restart, which takes some minutes.
#[test]
fn killed_at_every_step() {
    if let Ok(what) = std::env::var(CHILD) {
        return child(&what);
    }
    let (tmp, twice) = (Dir::new("kills"), std::env::var("TWICE").is_ok());
    let (next, kills, cases) = (AtomicUsize::new(0), AtomicUsize::new(0), cases());
    // How its branches are kept is all the same for what a person does, which are the later ones.
    let kinds = [("files", cases.len()), ("reftable", 4)];
    let kinds = &kinds[..1 + usize::from(has_reftable())];
    let all: Vec<_> = kinds
        .iter()
        .flat_map(|(refs, n)| (0..*n).map(move |c| (*refs, c)))
        .collect();
    for (refs, _) in kinds {
        let first = tmp.0.join(refs);
        std::fs::create_dir_all(first.join("repo")).unwrap();
        start_as(&first.join("repo"), refs);
    }
    std::thread::scope(|s| {
        for t in 0..std::thread::available_parallelism().unwrap().get() {
            let (next, kills, cases, all) = (&next, &kills, &cases, &all);
            let (tmp, dir) = (&tmp.0, tmp.0.join(format!("t{t}")));
            s.spawn(move || {
                loop {
                    let Some((refs, case)) = all.get(next.fetch_add(1, SeqCst)).copied() else {
                        return;
                    };
                    let (name, ops, held) = &cases[case];
                    let first = tmp.join(refs);
                    let fresh = || {
                        let _ = std::fs::remove_dir_all(&dir);
                        assert!(
                            Command::new("cp")
                                .arg("-r")
                                .arg(&first)
                                .arg(&dir)
                                .status()
                                .unwrap()
                                .success()
                        );
                    };
                    fresh();
                    assert_eq!(run(case, 0, true, &dir), None);
                    check(&dir, ops, &|_| true, Some(held));
                    let one = |stop, again| {
                        fresh();
                        let Some(mut at) = run(case, stop, true, &dir) else {
                            return false;
                        };
                        if again > 0 {
                            let Some(then) = run(case, again, false, &dir) else {
                                return false;
                            };
                            at = format!("{at}, then {then}");
                        }
                        kills.fetch_add(1, SeqCst);
                        let done: Vec<usize> = std::fs::read_to_string(dir.join("done"))
                            .unwrap_or_default()
                            .lines()
                            .map(|l| l.parse().unwrap())
                            .collect();
                        let result = std::panic::catch_unwind(|| {
                            assert_eq!(run(case, 0, false, &dir), None);
                            check(&dir, ops, &|i| done.contains(&i), None);
                            assert_eq!(run(case, 0, true, &dir), None);
                            // A save that went in before the person's edit isn't held by it.
                            let before = ops.iter().position(|o| matches!(o, Pass)).unwrap();
                            let all = (0..before).all(|i| done.contains(&i));
                            check(&dir, ops, &|_| true, all.then_some(held));
                        });
                        assert!(
                            result.is_ok(),
                            "{name}, {refs}: killed at {stop}, {again} ({at})"
                        );
                        true
                    };
                    for stop in (1..).take_while(|stop| one(*stop, 0)) {
                        let _ = twice && (1..).take_while(|again| one(stop, *again)).count() > 0;
                    }
                }
            });
        }
    });
    println!("{} runs with a kill", kills.load(SeqCst));
    assert!(kills.load(SeqCst) > 150);
}
