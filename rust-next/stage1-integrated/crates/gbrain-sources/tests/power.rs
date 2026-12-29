//! The power fails while several save and a person commits. The brain works on a disk of its own, an ext4 image, and a copy of the image holds
//! what had reached the disk at that moment and nothing that was only in memory. Every save confirmed by then has to be there after the next
//! start, also if the store is lost with it.
//!
//! It mounts, so it needs Linux and `sudo` without a password: `GBRAIN_POWER=1 cargo test --release -p gbrain-sources --test power`.
#![cfg(target_os = "linux")]

use common::*;
use gbrain_sources::{Brain, Options, State};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::Write;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

mod common;

const PAGES: usize = 3;

fn options() -> Options {
    let mut o = Options {
        every: Some(Duration::from_millis(100)),
        ..quiet()
    };
    o.engine.every = Some(Duration::from_millis(50));
    o.engine.log_bytes = 32 << 10;
    o
}

/// Each notes a save on another disk once it's confirmed.
fn child(dir: &Path) {
    let disk = dir.join("disk");
    let b = Brain::open(
        &disk.join("brain"),
        &[place("s", &disk.join("repo"))],
        &options(),
    )
    .unwrap();
    std::thread::scope(|s| {
        for who in 0..3 {
            let b = &b;
            s.spawn(move || {
                let mut log = std::fs::File::create(dir.join(format!("confirmed-{who}"))).unwrap();
                for n in 0.. {
                    let (id, path) = (
                        format!("{who}-{n}"),
                        format!("page{}.md", (who + n) % PAGES),
                    );
                    loop {
                        let now = b.file("s", &path).unwrap();
                        let text = String::from_utf8(now.bytes.unwrap_or_default()).unwrap();
                        let text = format!("{text}saved {id}\n");
                        let one = save(&id, &path, now.base, Some(&text));
                        match b.save("s", one, Value::Null, &|_| Ok(())) {
                            Ok(_) => break,
                            Err(e) => {
                                assert!(e.to_string().starts_with("changed_meanwhile"), "{e}")
                            }
                        }
                    }
                    log.write_all(format!("{id} {path}\n").as_bytes()).unwrap();
                    std::thread::sleep(Duration::from_millis(5));
                }
            });
        }
    });
}

fn run(program: &str, args: &[&str]) {
    let out = Command::new(program).args(args).output().unwrap();
    assert!(
        out.status.success(),
        "{program} {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}
struct Disk(PathBuf);
impl Disk {
    fn mount(image: &Path, at: &Path) -> Self {
        // The file system writes nothing by itself while the image is copied.
        run(
            "sudo",
            &[
                "-n",
                "mount",
                "-o",
                "loop,commit=600",
                image.to_str().unwrap(),
                at.to_str().unwrap(),
            ],
        );
        Self(at.into())
    }
}
impl Drop for Disk {
    fn drop(&mut self) {
        run("sudo", &["-n", "umount", "-l", self.0.to_str().unwrap()]);
    }
}

fn signal(group: u32, name: &str) {
    run("kill", &[name, "--", &format!("-{group}")]);
}
/// A process that has just begun to start another one can't stand still before that is done, so everything goes on for a moment then.
fn stop(group: u32) {
    for _ in 0..200 {
        signal(group, "-STOP");
        for _ in 0..50 {
            if stopped(group) {
                return;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        signal(group, "-CONT");
        std::thread::sleep(Duration::from_millis(3));
    }
    panic!("it doesn't stand still");
}
/// All processes of a group stand still, and none is in the middle of a write.
fn stopped(group: u32) -> bool {
    std::fs::read_dir("/proc").unwrap().flatten().all(|p| {
        let Ok(stat) = std::fs::read_to_string(p.path().join("stat")) else {
            return true;
        };
        let after = stat.rsplit_once(") ").unwrap().1;
        let group_of: u32 = after.split(' ').nth(2).unwrap().parse().unwrap();
        let still = |t: std::fs::DirEntry| {
            let stat = std::fs::read_to_string(t.path().join("stat")).unwrap_or_default();
            stat.rsplit_once(") ")
                .is_none_or(|(_, s)| ['T', 'Z', 'X'].iter().any(|c| s.starts_with(*c)))
        };
        group_of != group
            || std::fs::read_dir(p.path().join("task"))
                .map_or(true, |mut t| t.all(|t| t.map_or(true, still)))
    })
}

#[test]
fn a_power_cut_loses_no_confirmed_save() {
    if let Some(dir) = std::env::var_os("GBRAIN_POWER_DIR") {
        return child(Path::new(&dir));
    }
    if std::env::var_os("GBRAIN_POWER").is_none() {
        return println!("skipped: GBRAIN_POWER isn't set");
    }
    let rounds = std::env::var("ROUNDS").map_or(1, |n| n.parse().unwrap());
    (0..rounds).for_each(|_| round());
}
/// The kernel writes by itself too, and a copy with a part from before that and one from after it is no moment there ever was. Says how many of those
/// it threw away.
fn copy_whole(image: &Path, to: &Path) -> usize {
    let (image, to) = (image.to_str().unwrap(), to.to_str().unwrap());
    for torn in 0..100 {
        run("cp", &["--sparse=always", image, to]);
        let same = Command::new("cmp").args(["-s", image, to]).status();
        if std::env::var_os("TORN").is_some() || same.unwrap().success() {
            return torn;
        }
    }
    panic!("the image never stands still");
}
fn round() {
    // In memory if there is such a place: the image is copied often.
    let shared = PathBuf::from("/dev/shm");
    let folder = if shared.is_dir() {
        shared
    } else {
        std::env::temp_dir()
    };
    let d = Dir::in_folder(&folder, "power");
    let (image, at) = (d.at("image"), d.at("disk"));
    std::fs::create_dir(&at).unwrap();
    run("truncate", &["-s", "512M", image.to_str().unwrap()]);
    let me = Command::new("id").arg("-u").output().unwrap().stdout;
    let me = String::from_utf8(me).unwrap();
    let owner = format!("root_owner={0}:{0}", me.trim());
    run("mkfs.ext4", &["-q", "-E", &owner, image.to_str().unwrap()]);

    let disk = Disk::mount(&image, &at);
    let repo = at.join("repo");
    repository(&repo);
    for n in 0..PAGES {
        edit(&repo.join(format!("page{n}.md")), "first\n");
    }
    edit(&repo.join("own.md"), "0\n");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "start"]);
    run("sync", &[]);
    let mut c = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "a_power_cut_loses_no_confirmed_save",
            "--nocapture",
        ])
        .env("GBRAIN_POWER_DIR", &d.0)
        .process_group(0)
        .stdout(Stdio::null())
        .stderr(std::fs::File::create(d.at("err")).unwrap())
        .spawn()
        .unwrap();
    let count = 30;
    let (mut confirmed, mut torn) = (Vec::new(), 0);
    for cut in 0..count {
        std::thread::sleep(Duration::from_millis((cut * 7919 % 97) as u64));
        if cut % 10 == 5 {
            edit(&repo.join("own.md"), &format!("{cut}\n"));
            let _ = Command::new("git")
                .current_dir(&repo)
                .args([
                    "-c",
                    "user.name=person",
                    "-c",
                    "user.email=p@example.com",
                    "commit",
                    "-q",
                    "-m",
                    "own",
                    "own.md",
                ])
                .output();
        }
        assert!(
            c.try_wait().unwrap().is_none(),
            "{}",
            std::fs::read_to_string(d.at("err")).unwrap()
        );
        stop(c.id());
        let sure: BTreeMap<String, String> = (0..3)
            .flat_map(|who| {
                let log =
                    std::fs::read_to_string(d.at(&format!("confirmed-{who}"))).unwrap_or_default();
                log.lines()
                    .filter_map(|l| l.split_once(' '))
                    .map(|(i, p)| (i.to_string(), p.to_string()))
                    .collect::<Vec<_>>()
            })
            .collect();
        torn += copy_whole(&image, &d.at(&format!("cut{cut}")));
        signal(c.id(), "-CONT");
        confirmed.push(sure);
    }
    signal(c.id(), "-KILL");
    c.wait().unwrap();
    std::thread::sleep(Duration::from_millis(100));
    drop(disk);

    let (mut bad, mut waiting, mut his) = (Vec::new(), 0, 0);
    for (cut, sure) in confirmed.iter().enumerate() {
        for lost in [false, true] {
            let image = d.at(&format!("cut{cut}"));
            let other = d.at("twin");
            std::fs::copy(&image, &other).unwrap();
            let disk = Disk::mount(&other, &at);
            let result = std::panic::catch_unwind(|| after(&at, sure, lost, cut % 10 == 5));
            match result {
                Ok(Some(n)) => waiting += n,
                Ok(None) => his += 1,
                Err(_) => bad.push((cut, lost)),
            }
            drop(disk);
        }
        std::fs::remove_file(d.at(&format!("cut{cut}"))).unwrap();
    }
    let all = confirmed.last().unwrap().len();
    println!(
        "{count} power cuts, {all} confirmed saves, {waiting} not in Git at a cut, {his} times his own commit lost, {torn} copies thrown away: bad {bad:?}"
    );
    assert!(bad.is_empty() && all > 100 && waiting > 0);
}

/// The next start after a cut. Says how many confirmed saves Git didn't have yet. `None`: a person's commit was the newest, and Git, which doesn't wait for
/// the disk by itself, had lost it.
fn after(at: &Path, sure: &BTreeMap<String, String>, lost: bool, person: bool) -> Option<usize> {
    let repo = at.join("repo");
    let asks = |args: &[&str]| {
        let mut c = Command::new("git");
        c.current_dir(&repo).args(args).output().unwrap()
    };
    let newest = asks(&["log", "-1", "--format=%s", "main"]);
    let is_his = !newest.status.success() || newest.stdout == b"own\n";
    if is_his && !asks(&["fsck", "--full", "--strict"]).status.success() {
        return None;
    }
    if lost {
        let _ = std::fs::remove_file(at.join("brain/records.redb"));
    }
    // His Git took its locks away, but not on the disk. He removes them, and those of the brain go by themselves.
    for lock in ["index.lock", "HEAD.lock", "refs/heads/main.lock"] {
        if person {
            let _ = std::fs::remove_file(repo.join(".git").join(lock));
        }
    }
    let had = git(
        &repo,
        &["log", "--format=%(trailers:key=Gbrain-Save,valueonly)"],
    );
    let b = Brain::open(&at.join("brain"), &[place("s", &repo)], &quiet()).unwrap();
    b.round("s").unwrap();
    assert!(b.engine().waiting("s").is_empty(), "{:?}", b.now("s"));
    let texts: Vec<String> = (0..PAGES)
        .map(|n| git(&repo, &["show", &format!("main:page{n}.md")]))
        .collect();
    for (id, path) in sure {
        let n: usize = path["page".len()..path.len() - 3].parse().unwrap();
        let times = texts[n]
            .lines()
            .filter(|l| *l == format!("saved {id}"))
            .count();
        assert_eq!(times, 1, "{id}");
        let state = b.known(id).unwrap().unwrap().state;
        assert!(matches!(state, State::InGit { .. }), "{id}: {state:?}");
    }
    let log = git(
        &repo,
        &["log", "--format=%(trailers:key=Gbrain-Save,valueonly)"],
    );
    let mut ids: Vec<&str> = log
        .lines()
        .filter_map(|l| l.split(' ').next())
        .filter(|l| !l.is_empty())
        .collect();
    let all = ids.len();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), all);
    // Neither his file nor Git's index has to be on the disk when his commit is, and what his editor was writing (`common::edit`) can still be there.
    let changed = git(&repo, &["status", "--porcelain"]);
    let is_his = |l: &str| l.ends_with(" own.md") || l == "?? own.md~";
    assert!(changed.lines().all(is_his), "{changed}");
    git(&repo, &["fsck", "--full", "--strict"]);
    for (n, t) in texts.iter().enumerate() {
        assert_eq!(
            b.file("s", &format!("page{n}.md")).unwrap().bytes.unwrap(),
            t.as_bytes()
        );
    }
    let new = sure
        .keys()
        .filter(|id| !had.lines().any(|l| l.split(' ').next() == Some(id)));
    Some(new.count())
}
