//! Real SIGKILLs. A child saves, purges, checkpoints, backs up and restores, and says so line by line; the parent kills it at a random moment,
//! opens the same files and checks them against what the child had said. `KILLS=400` kills it that often.
use common::Random;
use gbrain_records::backup::restore;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::Store;
use gbrain_wal::WalConfig;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

mod common;

fn open(d: &Path) -> Engine {
    Engine::with(
        d,
        Store::open(d, 16 << 20).unwrap(),
        WalConfig {
            segment_bytes: 1 << 20,
            ..WalConfig::default()
        },
    )
    .unwrap()
}
fn put(slug: &str, text: &str) -> Change {
    let page = Page {
        source: "s".into(),
        slug: slug.into(),
        content_hash: text.into(),
        revision: text.into(),
        ..Page::default()
    };
    Change::PutPage {
        page,
        body: Body {
            truth: format!("{text} {}", "filler ".repeat(200)),
            timeline: String::new(),
        },
        chunks: vec![Chunk {
            text: text.into(),
            source: String::new(),
        }],
        links: vec![],
        entries: vec![],
        expected_revision: None,
        at: "t".into(),
    }
}

/// Two copies of the keys. The folder of the second is taken away now and then, as an unplugged disk would be.
fn copies(dir: &Path) -> [PathBuf; 2] {
    [dir.join("keys/keys.bin"), dir.join("usb/keys.bin")]
}
fn plug_in(dir: &Path) {
    if dir.join("unplugged").exists() {
        std::fs::rename(dir.join("unplugged"), dir.join("usb")).unwrap();
    }
}

fn child(dir: &Path, seed: u32) {
    let say = |s: String| {
        let mut o = std::io::stdout();
        writeln!(o, "{s}").unwrap();
        o.flush().unwrap();
    };
    let (live, rows, keys) = (dir.join("live"), dir.join("rows/rows.redb"), copies(dir));
    // The test runner may have begun this line.
    say(String::new());
    let e = open(&live);
    for k in &keys {
        if !e.store.copies().iter().any(|c| c.path == *k) {
            say("adding-copy".into());
            e.store.add_key_copy(k).unwrap();
            say("added-copy".into());
        }
    }
    let r = &mut Random::new(seed);
    for n in 0.. {
        let slug = format!("p{}", r.below(12));
        let page = e
            .store
            .snapshot()
            .unwrap()
            .unchecked()
            .page_at("s", &slug)
            .unwrap();
        match r.below(14) {
            0 | 1 => {
                if let Some(p) = page {
                    say(format!("purging {p} {slug}"));
                    let a = e.commit(&Change::PurgePage { page: p }, None).unwrap();
                    assert_eq!(a["finished"], keys[1].exists());
                    say(format!("purged {p} {slug} {}", a["finished"]));
                }
            }
            2 => {
                say("checkpointing".into());
                e.checkpoint().unwrap();
                say("checkpointed".into());
            }
            3 => {
                say("backing-up".into());
                e.store.backup(&rows).unwrap();
                say("backed-up".into());
            }
            4 => {
                if rows.exists() {
                    let old = dir.join("old-copy");
                    let _ = std::fs::remove_dir_all(&old);
                    let _ = std::fs::rename(dir.join("copy"), old);
                    say("restoring".into());
                    let _ = restore(&rows, &keys[0], &dir.join("copy"));
                    say("restored".into());
                }
            }
            5 => {
                if keys[1].exists() {
                    std::fs::rename(dir.join("usb"), dir.join("unplugged")).unwrap();
                } else {
                    plug_in(dir);
                }
            }
            _ => {
                let text = format!("t-{seed}-{n}");
                say(format!("saving {slug} {text}"));
                e.commit(&put(&slug, &text), Some(&text)).unwrap();
                say(format!("saved {slug} {text}"));
            }
        }
    }
}

const CHILD: &str = "RECORDS_KILLS_CHILD";

#[test]
fn a_process_killed_at_any_moment_loses_nothing_and_brings_nothing_back() {
    if let Ok(is) = std::env::var(CHILD) {
        let (seed, dir) = is.split_once(' ').unwrap();
        return child(Path::new(dir), seed.parse().unwrap());
    }
    let times: u32 = std::env::var("KILLS").map_or(25, |n| n.parse().unwrap());
    let dir = &std::env::temp_dir().join(format!("records-kills-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(dir);
    for f in ["keys", "usb", "rows"] {
        std::fs::create_dir_all(dir.join(f)).unwrap();
    }
    let dir = &dir.canonicalize().unwrap();
    let r = &mut Random::new(3);
    let (mut have, mut gone): (BTreeMap<String, Vec<String>>, BTreeSet<u64>) = Default::default();
    let (mut during, mut restores, mut followed): (BTreeMap<String, u32>, u32, u32) =
        Default::default();
    for round in 0..times {
        let mut c = Command::new(std::env::current_exe().unwrap())
            .args(["a_process_killed", "--nocapture"])
            .env(CHILD, format!("{} {}", round + 1, dir.display()))
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let out = BufReader::new(c.stdout.take().unwrap());
        let reader =
            std::thread::spawn(move || out.lines().map_while(Result::ok).collect::<Vec<_>>());
        std::thread::sleep(Duration::from_millis(20 + r.below(230) as u64));
        c.kill().unwrap();
        c.wait().unwrap();
        let lines = reader.join().unwrap();
        for l in &lines {
            let w: Vec<&str> = l.split(' ').collect();
            match w[0] {
                "saving" => have
                    .entry(w[1].into())
                    .or_insert_with(|| vec![String::new()])
                    .push(w[2].into()),
                "saved" => {
                    have.insert(w[1].into(), vec![w[2].into()]);
                }
                "purging" => have.entry(w[2].into()).or_default().push(String::new()),
                "purged" => {
                    have.remove(w[2]);
                    gone.insert(w[1].parse().unwrap());
                }
                _ => {}
            }
        }
        *during
            .entry(
                lines
                    .last()
                    .map_or("opening".into(), |l| l.split(' ').next().unwrap().into()),
            )
            .or_default() += 1;
        plug_in(dir);
        let e = open(&dir.join("live"));
        let known = e.store.copies();
        assert!(e.store.unfinished_copies().unwrap().is_empty());
        for c in &known {
            followed += 1;
            assert!(
                std::fs::read(&c.path).unwrap()[80..]
                    == std::fs::read(dir.join("live/keys.bin")).unwrap()[80..],
                "round {round}: {} differs",
                c.path.display()
            );
        }
        let v = e.store.snapshot().unwrap();
        for (slug, may_be) in &mut have {
            let is = v
                .unchecked()
                .page_at("s", slug)
                .unwrap()
                .map_or(String::new(), |p| {
                    v.unchecked().get::<Page>(p, 0).unwrap().unwrap().revision
                });
            assert!(
                may_be.contains(&is),
                "round {round}: {slug} is {is:?}, expected one of {may_be:?}; the child ended with {:?}",
                &lines[lines.len().saturating_sub(6)..]
            );
            *may_be = vec![is];
        }
        for p in &gone {
            assert!(
                v.unchecked().get::<Page>(*p, 0).unwrap().is_none()
                    && v.unchecked().get::<Body>(*p, 0).unwrap().is_none(),
                "round {round}: purged page {p} is back"
            );
        }
        let (rows, to) = (dir.join("rows/rows.redb"), dir.join("check"));
        if rows.exists() && !known.is_empty() {
            let _ = std::fs::remove_dir_all(&to);
            restore(&rows, &known[0].path, &to).unwrap();
            for copy in [to, dir.join("copy")] {
                if copy.exists() {
                    restores += 1;
                    let c = open(&copy);
                    let v = c.store.snapshot().unwrap();
                    let mut pages = 0;
                    v.unchecked()
                        .scan((0, 0), None, |o, _, _: Page| {
                            pages += 1;
                            assert!(v.unchecked().get::<Body>(o, 0).unwrap().is_some());
                            if copy.ends_with("check") {
                                assert!(
                                    !gone.contains(&o),
                                    "round {round}: purged page {o} came back from a backup"
                                );
                            }
                            Ok(true)
                        })
                        .unwrap();
                }
            }
        }
    }
    println!(
        "killed {times} times, last thing said before it: {during:?}. Pages purged {}, restores checked {restores}, copies of the keys checked {followed}. Nothing lost, nothing purged came back.",
        gone.len()
    );
    std::fs::remove_dir_all(dir).unwrap();
}
