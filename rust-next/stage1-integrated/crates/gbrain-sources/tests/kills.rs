//! The whole brain as a process of its own that is killed again and again, while several save, a person commits, and its store gets lost now and
//! then. Every confirmed save is in Git once in the end. Nobody else edits these pages, so none is held.

use common::*;
use gbrain_git::Base;
use gbrain_sources::{Brain, Options, State};
use serde_json::Value;
use std::collections::BTreeSet;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

mod common;

const CHILD: &str = "GBRAIN_SOURCES_KILLS_CHILD";

fn options() -> Options {
    let mut o = Options {
        every: Some(Duration::from_millis(50)),
        push: Duration::from_millis(200),
        ..quiet()
    };
    o.engine.every = Some(Duration::from_millis(20));
    o.engine.log_bytes = 32 << 10;
    o
}

/// Four who each add a line to a page, on and on, and note each line that was confirmed.
fn child(dir: &Path) {
    let run = std::env::var(CHILD).unwrap();
    let b = Brain::open(
        &dir.join("brain"),
        &[place("s", &dir.join("repo"))],
        &options(),
    )
    .unwrap();
    std::thread::scope(|s| {
        for who in 0..4 {
            let (b, run) = (&b, &run);
            s.spawn(move || {
                let mut log = std::fs::File::options()
                    .append(true)
                    .create(true)
                    .open(dir.join(format!("confirmed-{who}")))
                    .unwrap();
                for n in 0.. {
                    let (id, path) = (
                        format!("{run}-{who}-{n}"),
                        format!("page{}.md", (who + n) % 3),
                    );
                    loop {
                        let now = b.file("s", &path).unwrap();
                        let text = String::from_utf8(now.bytes.unwrap_or_default()).unwrap();
                        // Its own line far from the others', so that Git can merge a person's edit.
                        let text = if n % 5 == 4 {
                            format!("{text}saved {id}\n\n\n\n")
                        } else {
                            format!("{text}saved {id}\n")
                        };
                        match b.save(
                            "s",
                            save(&id, &path, now.base, Some(&text)),
                            Value::Null,
                            &|_| Ok(()),
                        ) {
                            Ok(_) => break,
                            Err(e) => {
                                assert!(e.to_string().starts_with("changed_meanwhile"), "{e}")
                            }
                        }
                    }
                    // In one write, so that it's all there or nothing.
                    log.write_all(format!("{id} {path}\n").as_bytes()).unwrap();
                }
            });
        }
    });
}

#[test]
fn a_brain_that_is_killed_again_and_again_loses_no_save_and_makes_none_twice() {
    if let Some(dir) = std::env::var_os("GBRAIN_SOURCES_KILLS_DIR") {
        return child(Path::new(&dir));
    }
    let d = Dir::new("kills");
    let repo = d.at("repo");
    repository(&repo);
    for n in 0..3 {
        edit(
            &repo.join(format!("page{n}.md")),
            "the person's line\n\n\n\n\n",
        );
    }
    edit(&repo.join("own.md"), "0\n");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "start"]);
    let rounds = std::env::var("ROUNDS").map_or(40, |n| n.parse().unwrap());
    let mut lost = 0;
    for run in 0..rounds {
        let mut c = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "a_brain_that_is_killed_again_and_again_loses_no_save_and_makes_none_twice",
                "--nocapture",
            ])
            .env(CHILD, format!("r{run}"))
            .env("GBRAIN_SOURCES_KILLS_DIR", &d.0)
            .stdout(Stdio::null())
            .stderr(std::fs::File::create(d.at("err")).unwrap())
            .spawn()
            .unwrap();
        let until = std::time::Instant::now() + Duration::from_millis(100 + (run * 7919 % 900));
        while std::time::Instant::now() < until {
            // The person at work, and Git isn't always free for him.
            edit(&repo.join("own.md"), &format!("{run} {until:?}\n"));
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
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            assert!(
                c.try_wait().unwrap().is_none(),
                "{}",
                std::fs::read_to_string(d.at("err")).unwrap()
            );
            std::thread::sleep(Duration::from_millis(30));
        }
        c.kill().unwrap();
        c.wait().unwrap();
        if run % 4 == 3 {
            // It may not even be there yet.
            lost += usize::from(std::fs::remove_file(d.at("brain/records.redb")).is_ok());
        }
    }
    // A Git that was killed leaves its lock for the person to remove.
    let _ = std::fs::remove_file(repo.join(".git/index.lock"));
    let open = || Brain::open(&d.at("brain"), &[place("s", &repo)], &quiet()).unwrap();
    let b = open();
    b.round("s").unwrap();
    assert!(b.engine().waiting("s").is_empty(), "{:?}", b.now("s"));
    let mut all = 0;
    let texts: Vec<String> = (0..3)
        .map(|n| git(&repo, &["show", &format!("main:page{n}.md")]))
        .collect();
    for who in 0..4 {
        for line in std::fs::read_to_string(d.at(&format!("confirmed-{who}")))
            .unwrap()
            .lines()
        {
            let (id, path) = line.split_once(' ').unwrap();
            let n: usize = path["page".len()..path.len() - 3].parse().unwrap();
            let times = texts[n]
                .lines()
                .filter(|l| *l == format!("saved {id}"))
                .count();
            all += 1;
            match b.known(id).unwrap().unwrap().state {
                State::InGit { .. } => assert_eq!(times, 1, "{id}"),
                other => panic!("{id}: {other:?}"),
            }
        }
    }
    // Those too that nobody was told about.
    for t in &texts {
        let mut lines: Vec<_> = t.lines().filter(|l| l.starts_with("saved")).collect();
        let n = lines.len();
        lines.sort_unstable();
        lines.dedup();
        assert_eq!(lines.len(), n);
    }
    let log = git(
        &repo,
        &["log", "--format=%(trailers:key=Gbrain-Save,valueonly)"],
    );
    let ids: Vec<&str> = log
        .lines()
        .filter_map(|l| l.split(' ').next())
        .filter(|l| !l.is_empty())
        .collect();
    assert_eq!(ids.iter().collect::<BTreeSet<_>>().len(), ids.len());
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");
    git(&repo, &["fsck", "--full"]);
    for (n, t) in texts.iter().enumerate() {
        assert_eq!(
            b.file("s", &format!("page{n}.md")).unwrap().bytes.unwrap(),
            t.as_bytes()
        );
        assert!(matches!(
            b.file("s", &format!("page{n}.md")).unwrap().base,
            Base::Commit(_)
        ));
    }
    println!(
        "{rounds} kills, the store lost {lost} times: {all} confirmed saves, {} commits",
        git(&repo, &["rev-list", "--count", "main"]).trim()
    );
    assert!(all > 100);
}
