//! A person edits, stages and commits the same files as fast as he can while saves go in, and the process with the saves is killed at any moment,
//! also in the middle of a Git command. `SECONDS=300` goes on that long.

use common::*;
use std::collections::BTreeMap;
use std::io::Write;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

mod common;

const CHILD: &str = "GBRAIN_GIT_RACE_CHILD";
const PAGES: [&str; 6] = [
    "people/p0.md",
    "people/p1.md",
    "people/p2.md",
    "notes/p3.md",
    "notes/p4.md",
    "p5.md",
];

/// The new text, and which word it replaced.
fn change(text: &str, word: &str, r: &mut Random) -> (String, String) {
    let mut gone = String::new();
    let mut lines: Vec<String> = text.lines().map(Into::into).collect();
    let n = r.below(lines.len() + 1);
    match lines.get_mut(n) {
        Some(l) => {
            gone = l.split(' ').nth(2).unwrap_or_default().into();
            *l = format!(
                "{} {word}",
                l.split(' ').take(2).collect::<Vec<_>>().join(" ")
            )
        }
        None => lines.push(format!("added {word}")),
    }
    (lines.join("\n") + "\n", gone)
}

fn person(repo: &Path, seed: u64, until: Instant) -> Vec<(String, String, bool)> {
    let (mut r, mut did) = (Random(seed), Vec::new());
    for n in 0.. {
        if Instant::now() >= until {
            break;
        }
        let (page, word) = (PAGES[r.below(6)], format!("o{seed}x{n}."));
        let at = repo.join(page);
        let text = change(&std::fs::read_to_string(&at).unwrap(), &word, &mut r).0;
        if r.below(2) == 0 {
            put(&at, &text);
        } else {
            // An editor that writes into the file itself, in two halves.
            let mut f = std::fs::File::options().write(true).open(&at).unwrap();
            let half = text.len() / 2;
            f.write_all(&text.as_bytes()[..half]).unwrap();
            std::thread::sleep(Duration::from_millis(r.below(5) as u64));
            f.write_all(&text.as_bytes()[half..]).unwrap();
            f.set_len(text.len() as u64).unwrap();
        }
        let mut committed = false;
        if r.below(6) > 0 && try_git(repo, &["add", page]).is_ok() && r.below(5) > 0 {
            committed = try_git(
                repo,
                &["commit", "-q", "-m", &format!("by hand {word}"), "--", page],
            )
            .is_ok();
        }
        did.push((page.to_string(), word, committed));
        std::thread::sleep(Duration::from_millis(r.below(120) as u64));
    }
    did
}

fn child(what: &str) {
    let (seed, dir) = what.split_once(' ').unwrap();
    let (dir, mut r) = (Path::new(dir), Random(seed.parse().unwrap()));
    let keep = Duration::from_millis(500);
    let mut q = Queue::open(dir, no_step());
    let mut log = std::fs::File::options()
        .append(true)
        .create(true)
        .open(dir.join("saved"))
        .unwrap();
    let mut n = 0;
    loop {
        n += 1;
        q.pass_keeping(keep);
        for k in 0..=r.below(4) {
            let (page, id) = (PAGES[r.below(6)], format!("s{seed}x{n}x{k}."));
            let waits = q.waiting.iter().rev().find(|s| s.files[0].path == page);
            let base = match waits {
                Some(s) if r.below(2) == 0 => s.files[0].bytes.clone().unwrap().0,
                _ => q.repo.read("main", page).unwrap().unwrap(),
            };
            let base = String::from_utf8(base).unwrap();
            let (new, gone) = change(&base, &id, &mut r);
            writeln!(log, "{id} {gone}").unwrap();
            q.save(&save(
                &id,
                ["alice", "bob"][k % 2],
                &[(page, Some(&base), Some(&new))],
            ));
            writeln!(log, "{id} confirmed").unwrap();
        }
        std::thread::sleep(Duration::from_millis(r.below(30) as u64));
    }
}

/// Git moves a branch in a reftable and then puts its tables together, under the same lock. Killed there, it leaves the lock, and nobody can tell it from a
/// person's until it's a minute old. Then the next pass takes it away. One from before the branch was moved has to be gone at once.
fn a_minute_later(repo: &Path) {
    let (lock, going) = (
        repo.join(".git/reftable/tables.list.lock"),
        repo.join(".git/gbrain/going"),
    );
    let when = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    let to = std::fs::read_to_string(&going).unwrap_or_default();
    let is_there = || try_git(repo, &["merge-base", "--is-ancestor", &to, "main"]).is_ok();
    if lock.exists() && (to.is_empty() || when(&lock) < when(&going) || is_there()) {
        let f = std::fs::File::options().write(true).open(&lock).unwrap();
        f.set_modified(std::time::SystemTime::now() - Duration::from_secs(61))
            .unwrap();
    }
}

#[test]
fn a_person_and_saves_at_the_same_files() {
    if let Ok(what) = std::env::var(CHILD) {
        return child(&what);
    }
    let seconds: u64 = std::env::var("SECONDS").map_or(10, |n| n.parse().unwrap());
    let begin = Instant::now();
    let (mut kills, mut saves, mut edits, mut kept, mut waited) = (0, 0, 0, 0, 0);
    let mut replaced = 0;
    for seed in 1.. {
        // On a slow machine less happens in that time.
        let enough = kills > 5 && saves > 50 && edits > 50;
        let most = if enough { seconds } else { seconds + 120 };
        if begin.elapsed() >= Duration::from_secs(most) {
            break;
        }
        let d = Dir::new(&format!("race{seed}"));
        let repo = d.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let refs = seed % 2 == 0 && has_reftable();
        start_as(&repo, if refs { "reftable" } else { "files" });
        for p in PAGES {
            put(
                &repo.join(p),
                &(0..9).map(|n| format!("line {n}\n\n")).collect::<String>(),
            );
        }
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "pages"]);
        let until = Instant::now() + Duration::from_secs(5);
        let did = std::thread::scope(|s| {
            let did = s.spawn(|| person(&repo, seed, until));
            let mut r = Random(seed);
            for n in 0.. {
                if Instant::now() >= until {
                    break;
                }
                let mut c = Command::new(std::env::current_exe().unwrap());
                c.args(["a_person_and", "--nocapture"])
                    .env(CHILD, format!("{} {}", seed * 1000 + n, d.0.display()));
                let mut c = c
                    .process_group(0)
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap();
                std::thread::sleep(Duration::from_millis(100 + r.below(900) as u64));
                assert!(
                    c.try_wait().unwrap().is_none(),
                    "{}",
                    std::io::read_to_string(c.stderr.take().unwrap()).unwrap()
                );
                // With every Git it has started.
                Command::new("kill")
                    .args(["-9", "--", &format!("-{}", c.id())])
                    .status()
                    .unwrap();
                c.wait().unwrap();
                kills += 1;
            }
            did.join().unwrap()
        });
        a_minute_later(&repo);
        let mut q = Queue::open(&d.0, no_step());
        q.pass();
        git(&repo, &["add", "-A"]);
        // Whoever was killed, a person can commit.
        if !git(&repo, &["status", "--porcelain"]).is_empty() {
            git(&repo, &["commit", "-q", "-m", "the rest"]);
        }
        q.pass();
        let in_git = q.in_git();
        let all = git(&repo, &["log", "-p", "-m", "--full-history", "--format="]);
        let saved = std::fs::read_to_string(d.0.join("saved")).unwrap();
        let saved: Vec<(&str, &str)> = saved.lines().filter_map(|l| l.split_once(' ')).collect();
        // A save can be made from one that Git doesn't have yet, and replace its line. If a person then commits the file with both, that line never was in a
        // commit.
        let mut there: Vec<&str> = Vec::new();
        for (id, gone) in saved.iter().rev() {
            if there.contains(id) || all.contains(id) || q.waiting.iter().any(|s| s.id == *id) {
                there.extend([*id, gone]);
            }
        }
        for (id, _) in saved.iter().filter(|s| s.1 == "confirmed") {
            let (times, waits) = (
                in_git.get(*id).copied().unwrap_or(0),
                q.waiting.iter().any(|s| s.id == *id),
            );
            assert_eq!(
                times + usize::from(waits),
                1,
                "{seed}: {id} is {times} times in Git, waits: {waits}"
            );
            assert!(
                there.contains(id),
                "{seed}: {id} has its commit, and its text is nowhere"
            );
            saves += 1;
            replaced += usize::from(!waits && !all.contains(id));
        }
        waited += q.waiting.len();
        let beside: String = q
            .repo
            .kept()
            .unwrap()
            .iter()
            .map(|f| std::fs::read_to_string(f).unwrap())
            .collect();
        let last: BTreeMap<_, _> = did.iter().map(|(page, word, _)| (page, word)).collect();
        for (page, word, committed) in &did {
            if *committed || last[page] == word {
                assert!(
                    all.contains(word) || beside.contains(word),
                    "{seed}: the person's {word} on {page} is gone"
                );
                kept += usize::from(!all.contains(word));
            }
        }
        edits += did.len();
        assert_eq!(git(&repo, &["status", "--porcelain"]), "");
        assert_eq!(git(&repo, &["fsck", "--strict", "--no-dangling"]), "");
    }
    println!(
        "{kills} kills, {saves} saves of which {waited} are held and {replaced} were replaced before Git had them, {edits} edits by hand of which {kept} are beside the repository"
    );
    assert!(kills > 5 && saves > 50 && edits > 50);
}
