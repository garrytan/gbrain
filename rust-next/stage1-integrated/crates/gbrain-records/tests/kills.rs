//! Real kills. A child saves, purges, catches up, backs up and restores, and says so line by line. The parent kills it at a random moment, opens the
//! same files and checks them against what the child had said. `KILLS=400` kills it that often.

use common::*;
use gbrain_records::backup::restore;
use gbrain_records::engine::{Engine, Options};
use gbrain_records::rows::*;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

mod common;

const CHILD: &str = "RECORDS_KILLS_CHILD";

/// It also catches up by itself, as in use.
fn options() -> Options {
    Options {
        log_bytes: 256 << 10,
        every: Some(Duration::from_millis(10)),
        ..quiet()
    }
}

fn child(dir: &Path, seed: u64) {
    let say = |s: String| {
        let mut o = std::io::stdout();
        writeln!(o, "{s}").unwrap();
        o.flush().unwrap();
    };
    // The test runner may have begun this line.
    say(String::new());
    let e = Engine::with(&dir.join("live"), &options()).unwrap();
    let (backup, r) = (dir.join("backup.redb"), &mut Random::new(seed));
    for n in 0..u64::MAX {
        let slug = format!("p{}", r.below(12));
        let v = e.store.snapshot().unwrap();
        let page = v.unchecked().page_at("s", &slug).unwrap();
        drop(v);
        match (r.below(14), page) {
            (0 | 1, Some(p)) => {
                say(format!("purging {p} {slug}"));
                e.commit(&purge(p), None).unwrap();
                say(format!("purged {p} {slug}"));
            }
            (2, _) => {
                say("catching-up".into());
                e.checkpoint().unwrap();
            }
            (3, _) => {
                say("backing-up".into());
                e.store.backup(&backup).unwrap();
            }
            (4, _) if backup.exists() => {
                // First out of the way, so that a kill leaves no part of the old one there.
                let _ = std::fs::remove_dir_all(dir.join("old copy"));
                let _ = std::fs::rename(dir.join("copy"), dir.join("old copy"));
                say("restoring".into());
                let list = e.store.purges().unwrap();
                restore(&backup, &dir.join("copy"), &list, &Arc::default()).unwrap();
            }
            _ => {
                let text = format!("t-{seed}-{n}");
                say(format!("saving {slug} {text}"));
                let long = format!("{text} {}", "filler ".repeat(200));
                let mut c = put_text(&slug, json!({}), &long);
                if let Change::PutPage { page, .. } = &mut c {
                    page.revision.clone_from(&text);
                }
                e.commit(&c, Some(&text)).unwrap();
                say(format!("saved {slug} {text}"));
            }
        }
    }
}

#[test]
fn a_process_killed_at_any_moment_loses_nothing_and_brings_nothing_back() {
    if let Ok(is) = std::env::var(CHILD) {
        let (seed, dir) = is.split_once(' ').unwrap();
        return child(Path::new(dir), seed.parse().unwrap());
    }
    let times: u64 = std::env::var("KILLS").map_or(40, |n| n.parse().unwrap());
    let (dir, r) = (Dir::new("kills"), &mut Random::new(3));
    let me = std::env::current_exe().unwrap();
    // What each page may be: one text, or one of two if the child was killed in between.
    let mut have: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut gone: BTreeSet<u64> = BTreeSet::new();
    let mut during: BTreeMap<String, u32> = BTreeMap::new();
    let mut restores = 0;
    for round in 0..times {
        let mut c = Command::new(&me)
            .args(["a_process_killed", "--nocapture"])
            .env(CHILD, format!("{} {}", round + 1, dir.0.display()))
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let out = BufReader::new(c.stdout.take().unwrap());
        let read = std::thread::spawn(move || out.lines().map_while(Result::ok).collect());
        std::thread::sleep(Duration::from_millis(20 + r.below(230) as u64));
        c.kill().unwrap();
        c.wait().unwrap();
        let lines: Vec<String> = read.join().unwrap();
        for l in &lines {
            let w: Vec<&str> = l.split(' ').collect();
            match w[0] {
                "saving" => {
                    let may = have.entry(w[1].into()).or_insert(vec![String::new()]);
                    may.push(w[2].into());
                }
                "saved" => drop(have.insert(w[1].into(), vec![w[2].into()])),
                "purging" => have.entry(w[2].into()).or_default().push(String::new()),
                "purged" => {
                    have.remove(w[2]);
                    gone.insert(w[1].parse().unwrap());
                }
                _ => {}
            }
        }
        let last = lines.last().and_then(|l| l.split(' ').next());
        *during.entry(last.unwrap_or_default().into()).or_default() += 1;

        let e = Engine::with(&dir.at("live"), &quiet()).unwrap();
        assert!(e.finish_purges(Duration::from_secs(5)).unwrap());
        let v = e.store.snapshot().unwrap();
        for (slug, may) in &mut have {
            let page = v.unchecked().page_at("s", slug).unwrap();
            let is = page.map_or(String::new(), |p| {
                let row: Page = v.unchecked().get(p, 0).unwrap().unwrap();
                row.revision
            });
            let end = &lines[lines.len().saturating_sub(6)..];
            assert!(
                may.contains(&is),
                "round {round}: {slug} is {is:?}, not one of {may:?}: {end:?}"
            );
            *may = vec![is];
        }
        let purged = |e: &Engine, p: u64| {
            let v = e.store.snapshot().unwrap();
            v.unchecked().get::<Page>(p, 0).unwrap().is_none()
        };
        assert!(
            gone.iter().all(|p| purged(&e, *p)),
            "round {round}: a purged page is back"
        );
        let (backup, to) = (dir.at("backup.redb"), dir.at("check"));
        if backup.exists() {
            restores += 1;
            let _ = std::fs::remove_dir_all(&to);
            let list = e.store.purges().unwrap();
            let how = restore(&backup, &to, &list, &Arc::default()).unwrap();
            assert!(how.list_was_whole);
            let c = open(&to);
            assert!(
                gone.iter().all(|p| purged(&c, *p)),
                "round {round}: back from a backup"
            );
        }
        // The child was killed while it restored, or it wasn't: there is no brain there, or a whole one.
        if dir.at("copy/records.redb").exists() {
            let c = open(&dir.at("copy"));
            let v = c.store.snapshot().unwrap();
            let whole = |p, _, _: Page| {
                assert!(v.unchecked().get::<Body>(p, 0).unwrap().is_some());
                Ok(true)
            };
            v.unchecked().scan((0, 0), None, whole).unwrap();
        }
    }
    println!(
        "killed {times} times, after it had said: {during:?}. {} pages purged, {restores} restores",
        gone.len()
    );
    assert!(gone.len() > 10 && restores > 5);
}
