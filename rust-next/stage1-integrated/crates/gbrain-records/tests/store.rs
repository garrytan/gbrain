use common::Random;
use gbrain_records::access::Caller;
use gbrain_records::backup::restore;
use gbrain_records::disk::Io;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Store};
use gbrain_wal::WalConfig;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;

mod common;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("records-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}
fn small_log() -> WalConfig {
    WalConfig {
        segment_bytes: 1 << 20,
        ..WalConfig::default()
    }
}
fn open(d: &Path) -> Engine {
    Engine::with(d, Store::open(d, 16 << 20).unwrap(), small_log()).unwrap()
}
fn put(slug: &str, text: &str, readers: &[&str]) -> Change {
    Change::PutPage {
        page: Page {
            source: "s".into(),
            slug: slug.into(),
            title: format!("title {text}"),
            content_hash: format!("h {text}"),
            revision: format!("r {text}"),
            frontmatter: if readers.is_empty() {
                serde_json::json!({})
            } else {
                serde_json::json!({ "readable_by": readers })
            },
            ..Page::default()
        },
        body: Body {
            truth: text.into(),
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
fn member(id: &str) -> Change {
    Change::PutMember(Member {
        id: id.into(),
        ..Member::default()
    })
}
fn rule(readers: &[&str]) -> Change {
    Change::PutRule(Rule {
        id: "42".into(),
        source: "s".into(),
        prefix: "team/".into(),
        readable_by: readers.iter().map(|r| r.to_string()).collect(),
        raw_only: false,
    })
}
fn fact(slug: &str, text: &str) -> Change {
    Change::PutFact {
        fact: Fact {
            source: "s".into(),
            subject: slug.into(),
            text: text.into(),
            ..Fact::default()
        },
        page: Some(slug.into()),
        about: None,
    }
}
fn id(e: &Engine, slug: &str) -> u64 {
    e.store
        .snapshot()
        .unwrap()
        .unchecked()
        .page_at("s", slug)
        .unwrap()
        .unwrap()
}
fn set(slug: &str, key: &str, value: serde_json::Value) -> Change {
    Change::SetFields {
        source: "s".into(),
        slug: slug.into(),
        fields: [(key.to_owned(), value)].into_iter().collect(),
    }
}
fn sees(e: &Engine, who: &str, page: u64) -> bool {
    let who = Caller::member(who);
    let direct = e
        .store
        .snapshot()
        .unwrap()
        .read_page(&who, page)
        .unwrap()
        .is_some();
    assert_eq!(
        direct,
        e.store
            .newest()
            .readable(&who)
            .unwrap()
            .contains(page as u32),
        "search and direct reads disagree"
    );
    direct
}
/// Every byte of every file, looked at for text.
fn on_disk(d: &Path, text: &str) -> bool {
    std::fs::read_dir(d).unwrap().any(|e| {
        let p = e.unwrap().path();
        if p.is_dir() {
            on_disk(&p, text)
        } else {
            std::fs::read(&p)
                .unwrap()
                .windows(text.len())
                .any(|w| w == text.as_bytes())
        }
    })
}

#[test]
fn a_page_moved_to_private_readers_is_private_at_once_and_after_restart() {
    let d = dir("move");
    let e = open(&d);
    for c in [member("bob"), member("alice"), put("p", "one", &[])] {
        e.commit(&c, None).unwrap();
    }
    let p = id(&e, "p");
    assert!(sees(&e, "bob", p));
    e.commit(&set("p", "readable_by", "alice".into()), None)
        .unwrap();
    assert!(!sees(&e, "bob", p) && sees(&e, "alice", p) && !sees(&e, "stranger", p));
    drop(e);
    let e = open(&d);
    assert!(!sees(&e, "bob", p) && sees(&e, "alice", p));
    e.checkpoint().unwrap();
    drop(e);
    let e = open(&d);
    assert!(!sees(&e, "bob", p) && sees(&e, "alice", p));
}

#[test]
fn purging_an_old_page_keeps_the_facts_of_a_new_page_with_the_same_name() {
    let d = dir("same-name");
    let e = open(&d);
    for c in [put("p", "old", &[]), fact("p", "old fact")] {
        e.commit(&c, None).unwrap();
    }
    let old = id(&e, "p");
    for c in [
        Change::DeletePage {
            source: "s".into(),
            slug: "p".into(),
            at: "t".into(),
        },
        put("p", "new", &[]),
        fact("p", "new fact"),
        Change::PurgePage { page: old },
    ] {
        e.commit(&c, None).unwrap();
    }
    let v = e.store.snapshot().unwrap();
    assert_eq!(v.unchecked().facts_of(id(&e, "p")).unwrap().len(), 1);
    assert_eq!(v.unchecked().facts_of(old).unwrap().len(), 0);
    assert!(v.unchecked().get::<Page>(id(&e, "p"), 0).unwrap().is_some());
}

/// The files keep only what a sync has covered, plus some part of the rest. A confirmed save must be there after the restart, readable.
#[test]
fn losing_power_loses_no_confirmed_save() {
    let (mut lost, mut losses) = (0, 0);
    for seed in 0..400 {
        let d = dir(&format!("power-{seed}"));
        let r = &mut Random::new(seed);
        let io = Arc::new(Io::default());
        let e = Engine::with(
            &d,
            Store::open_with(&d, 16 << 20, io.clone()).unwrap(),
            small_log(),
        )
        .unwrap();
        io.keep_unsynced();
        // Beyond about 200 steps the engine closes normally first.
        io.fail_after.store(r.below(400) as i64, Relaxed);
        let (mut have, mut purged, mut unsure) = (BTreeMap::new(), Vec::new(), String::new());
        for n in 0..60 {
            let slug = format!("p{}", r.below(5));
            let page = have.get(&slug).map(|_: &String| id(&e, &slug));
            let ok = match (r.below(6), page) {
                (0, Some(p)) => {
                    let gone = have.remove(&slug).unwrap();
                    purged.push((p, gone));
                    e.commit(&Change::PurgePage { page: p }, None).is_ok()
                }
                (1, _) => e.checkpoint().is_ok(),
                _ => {
                    let text = format!("text {seed} {n}");
                    let ok = e.commit(&put(&slug, &text, &[]), None).is_ok();
                    if ok {
                        have.insert(slug.clone(), text);
                    } else {
                        unsure = text;
                    }
                    ok
                }
            };
            if !ok {
                break;
            }
        }
        drop(e);
        let mut cut = Random::new(seed + 1000);
        lost += io.power_loss(|n| cut.below(n + 1)).unwrap();
        losses += 1;
        let e = open(&d);
        let v = e.store.snapshot().unwrap();
        for (slug, text) in &have {
            let p = v
                .unchecked()
                .page_at("s", slug)
                .unwrap()
                .unwrap_or_else(|| panic!("seed {seed}: {slug} is gone"));
            let is = v
                .unchecked()
                .get::<Body>(p, 0)
                .unwrap()
                .unwrap_or_else(|| panic!("seed {seed}: {slug} can't be read"))
                .truth;
            // The save that got an error may have reached the log before it.
            assert!(
                is == *text || is == unsure,
                "seed {seed}: {slug} is {is:?}, not {text:?} or {unsure:?}"
            );
        }
        for (p, _) in purged.iter().rev().skip(1) {
            assert!(
                v.unchecked().get::<Page>(*p, 0).unwrap().is_none(),
                "seed {seed}: a purged page is back"
            );
        }
        drop(v);
        for slug in have.keys() {
            e.commit(&put(slug, "after", &[]), None).unwrap();
        }
        drop(e);
        std::fs::remove_dir_all(&d).unwrap();
    }
    println!("{losses} power losses, {lost} writes lost");
    assert!(lost > 400);
}

#[test]
fn an_old_backup_does_not_bring_a_purged_page_back() {
    let d = dir("backup");
    let e = open(&d);
    for c in [
        put("p", "gone", &[]),
        put("q", "stays", &[]),
        fact("p", "gone too"),
    ] {
        e.commit(&c, Some("r")).ok();
        e.commit(&c, None).unwrap();
    }
    let to = dir("backup-to");
    std::fs::create_dir_all(to.join("keys")).unwrap();
    let (rows, keys) = (to.join("rows.redb"), to.join("keys/keys.bin"));
    e.store.add_key_copy(&keys).unwrap();
    e.store.backup(&rows).unwrap();
    let p = id(&e, "p");
    restore(&rows, &keys, &to.join("a")).unwrap();
    let a = open(&to.join("a"));
    assert_eq!(state(&a), state(&e));
    a.commit(&put("q", "saved after a restore", &[]), None)
        .unwrap();
    drop(a);
    assert_eq!(
        open(&to.join("a"))
            .store
            .snapshot()
            .unwrap()
            .unchecked()
            .get::<Body>(id(&e, "q"), 0)
            .unwrap()
            .unwrap()
            .truth,
        "saved after a restore"
    );
    e.commit(&Change::PurgePage { page: p }, None).unwrap();
    e.commit(&put("new", "newer than the rows", &[]), None)
        .unwrap();
    assert_eq!(restore(&rows, &keys, &to.join("b")).unwrap().purged, 2);
    let b = open(&to.join("b"));
    let v = b.store.snapshot().unwrap();
    assert!(
        v.unchecked().get::<Page>(p, 0).unwrap().is_none()
            && v.unchecked().get::<Body>(p, 0).unwrap().is_none()
            && v.unchecked().get::<Body>(id(&e, "q"), 0).unwrap().is_some()
    );
    assert!(
        v.unchecked().facts_of(p).unwrap().iter().all(|f| v
            .unchecked()
            .get::<Fact>(*f, 0)
            .unwrap()
            .is_none())
    );
    // Rows newer than the keys would hold pages nobody can read.
    let old_keys = std::fs::read(&keys).unwrap();
    for n in 0..3 {
        e.commit(&put(&format!("later {n}"), "x", &[]), None)
            .unwrap();
    }
    e.store.backup(&rows).unwrap();
    std::fs::write(&keys, old_keys).unwrap();
    assert!(matches!(
        restore(&rows, &keys, &to.join("c")),
        Err(Error::Refused(_))
    ));
    assert!(!to.join("c").exists());
}

/// Found by the kill test: replaying the log used to give a page a new key, and a backup made before the crash held rows under the old one.
#[test]
fn a_backup_made_before_a_crash_can_be_read_with_keys_copied_after_it() {
    let (d, to) = (dir("crash-backup"), dir("crash-backup-to"));
    std::fs::create_dir_all(to.join("keys")).unwrap();
    let e = open(&d);
    e.store.add_key_copy(&to.join("keys/keys.bin")).unwrap();
    e.commit(&put("p", "saved, not in a checkpoint", &[]), None)
        .unwrap();
    e.store.backup(&to.join("rows.redb")).unwrap();
    e.store.io.fail_after.store(0, Relaxed);
    drop(e);
    let e = open(&d);
    restore(
        &to.join("rows.redb"),
        &to.join("keys/keys.bin"),
        &to.join("r"),
    )
    .unwrap();
    assert_eq!(state(&open(&to.join("r"))), state(&e));
}

/// Many agents saving at once, each request sent twice. Every one is applied once and answered the same way both times.
#[test]
fn a_hundred_agents_saving_at_once_share_writes_and_keep_their_answers() {
    let d = dir("agents");
    let e = open(&d);
    let syncs = e.wal.durable_lsn().get();
    std::thread::scope(|s| {
        for a in 0..100 {
            let e = &e;
            s.spawn(move || {
                for n in 0..10 {
                    let c = if n == 9 {
                        fact(&format!("a{a}"), &format!("fact {a}"))
                    } else {
                        put(&format!("a{a}"), &format!("{a} {n}"), &[])
                    };
                    let request = format!("{a} {n}");
                    let first = e.commit(&c, Some(&request)).unwrap();
                    assert_eq!(e.commit(&c, Some(&request)).unwrap(), first);
                    assert!(matches!(
                        e.commit(&put("other", "x", &[]), Some(&request)),
                        Err(Error::Refused(_))
                    ));
                    if a == 0 {
                        e.checkpoint().unwrap();
                    }
                }
            });
        }
    });
    let v = e.store.snapshot().unwrap();
    for a in 0..100 {
        let p = id(&e, &format!("a{a}"));
        assert_eq!(
            (
                v.unchecked().children::<Version>(p).unwrap().len(),
                v.unchecked().facts_of(p).unwrap().len()
            ),
            (8, 1)
        );
    }
    assert_eq!(v.applied, 1000);
    let log_writes = e.wal.durable_lsn().get() - syncs;
    println!("1000 saves in {log_writes} log writes");
    assert!(log_writes <= 1010);
    let want = state(&e);
    drop(v);
    drop(e);
    let e = open(&d);
    assert_eq!(state(&e), want);
    assert!(
        e.commit(&put("a7", "7 3", &[]), Some("7 3")).unwrap()["lsn"]
            .as_u64()
            .is_some()
    );
    assert_eq!(
        state(&e),
        want,
        "a request sent again after a restart changes nothing"
    );
}

#[test]
fn a_late_retry_is_refused_and_never_applied_again() {
    let d = dir("requests");
    let open = || {
        let mut store = Store::open(&d, 16 << 20).unwrap();
        store.answers_kept = 10;
        Engine::with(&d, store, small_log()).unwrap()
    };
    let e = open();
    for n in 0..30 {
        e.commit(&put("p", &format!("{n}"), &[]), Some(&format!("{n}")))
            .unwrap();
    }
    e.checkpoint().unwrap();
    drop(e);
    let e = open();
    let before = state(&e);
    assert!(e.commit(&put("p", "25", &[]), Some("25")).unwrap()["revision"] == "r 25");
    assert!(
        matches!(e.commit(&put("p", "5", &[]), Some("5")), Err(Error::Refused(why)) if why.starts_with("already_applied"))
    );
    assert_eq!(state(&e), before);
}

#[test]
fn a_second_writer_and_another_brains_log_are_refused() {
    let (a, b) = (dir("first"), dir("second"));
    let e = open(&a);
    e.commit(&put("p", "a", &[]), Some("same id")).unwrap();
    assert!(matches!(Store::open(&a, 16 << 20), Err(Error::Refused(_))));
    drop(e);
    let e = open(&a);
    for n in 0..5 {
        e.commit(&put("p", &format!("more {n}"), &[]), None)
            .unwrap();
    }
    drop(e);
    let other = open(&b);
    // Fewer changes than this brain has, so its numbers alone would look already applied.
    for n in 0..1 {
        other
            .commit(&put("q", &format!("{n}"), &[]), Some("same id"))
            .unwrap();
    }
    drop(other);
    // The other brain's log, which holds an answer to the same request id, put under this one.
    for f in ["wal", "format.meta"] {
        let (from, to) = (b.join(f), a.join(f));
        if to.is_dir() {
            std::fs::remove_dir_all(&to).unwrap();
        } else {
            std::fs::remove_file(&to).unwrap();
        }
        std::fs::rename(from, to).unwrap();
    }
    let refused = Engine::with(&a, Store::open(&a, 16 << 20).unwrap(), small_log());
    assert!(matches!(refused, Err(Error::Refused(why)) if why.contains("another brain")));
}

#[test]
fn an_older_snapshot_never_shows_what_the_newest_rules_deny() {
    let d = dir("snapshot");
    let e = open(&d);
    let bob = Caller::member("bob");
    for c in [
        member("bob"),
        member("alice"),
        rule(&["bob"]),
        put("team/a", "a", &[]),
        put("open", "x", &[]),
    ] {
        e.commit(&c, None).unwrap();
    }
    let (a, open_page) = (id(&e, "team/a"), id(&e, "open"));
    let old = e.store.snapshot().unwrap();
    assert!(old.read_page(&bob, a).unwrap().is_some());
    for c in [rule(&["alice"]), put("team/b", "b", &[])] {
        e.commit(&c, None).unwrap();
    }
    assert!(
        old.read_page(&bob, a).unwrap().is_none()
            && old.read_page(&bob, id(&e, "team/b")).unwrap().is_none()
    );
    assert!(!sees(&e, "bob", a) && sees(&e, "alice", a));
    // What the snapshot itself denied stays denied, even if it is allowed now.
    e.commit(&rule(&["bob"]), None).unwrap();
    e.commit(&set("open", "readable_by", "alice".into()), None)
        .unwrap();
    let closed = e.store.snapshot().unwrap();
    e.commit(&set("open", "readable_by", serde_json::Value::Null), None)
        .unwrap();
    assert!(closed.read_page(&bob, open_page).unwrap().is_none() && sees(&e, "bob", open_page));
}

#[test]
fn a_purge_leaves_nothing_readable_even_with_an_older_snapshot_open() {
    const CANARY: &str = "zebra-canary-7731";
    let d = dir("purge");
    let e = open(&d);
    e.commit(&put("other", "keep me", &[]), None).unwrap();
    for n in 0..6 {
        e.commit(
            &put("p", &format!("{CANARY} {n} {}", "filler ".repeat(300)), &[]),
            Some(&format!("{CANARY}-{n}")),
        )
        .unwrap();
        e.checkpoint().unwrap();
    }
    e.commit(&fact("p", CANARY), None).unwrap();
    assert!(
        !on_disk(&d, CANARY),
        "nothing is written unencrypted, the log included"
    );
    let p = id(&e, "p");
    let keys: Vec<u8> = std::fs::read(d.join("keys.bin")).unwrap();
    let log = std::fs::read_dir(d.join("wal"))
        .unwrap()
        .map(|f| f.unwrap().path())
        .find(|p| std::fs::metadata(p).unwrap().len() >= 1 << 20)
        .unwrap();
    // What a freed disk block, a file system journal or a backup may still hold: every file as it was before the purge.
    let old_files = dir("purge-old-files");
    std::fs::create_dir_all(old_files.join("wal")).unwrap();
    std::fs::copy(d.join("records.redb"), old_files.join("records.redb")).unwrap();
    std::fs::copy(&log, old_files.join("wal").join(log.file_name().unwrap())).unwrap();
    let old = e.store.snapshot().unwrap();
    assert_eq!(old.unchecked().children::<Version>(p).unwrap().len(), 5);
    e.commit(&Change::PurgePage { page: p }, None).unwrap();
    assert!(
        old.unchecked().get::<Page>(p, 0).unwrap().is_none()
            && old.unchecked().get::<Body>(p, 0).unwrap().is_none()
            && old.unchecked().children::<Version>(p).unwrap().is_empty()
    );
    assert!(!on_disk(&d, CANARY));
    let after = std::fs::read(d.join("keys.bin")).unwrap();
    let was = &keys[(p as usize + 3) * 40..][..32];
    assert!(
        was != [0; 32] && !after.windows(32).any(|w| w == was),
        "the key is gone too"
    );
    assert!(
        matches!(
            e.commit(
                &put("p", &format!("{CANARY} 3 {}", "filler ".repeat(300)), &[]),
                None
            ),
            Err(Error::Refused(_))
        ),
        "purged content can't come back"
    );
    // With the keys as they are now, those old files give up everything but the purged page.
    let readable = |keys: &[u8]| {
        std::fs::write(old_files.join("keys.bin"), keys).unwrap();
        let s = Store::open(&old_files, 16 << 20).unwrap();
        let v = s.snapshot().unwrap();
        (
            v.unchecked().get::<Body>(p, 0).unwrap().is_some(),
            v.unchecked().children::<Version>(p).unwrap().len(),
            v.unchecked()
                .get::<Body>(id(&e, "other"), 0)
                .unwrap()
                .is_some(),
        )
    };
    assert_eq!(
        readable(&keys),
        (true, 5, true),
        "control: with the old keys they can be read"
    );
    assert_eq!(readable(&after), (false, 0, true));
    assert_ne!(keys[120..152], after[120..152], "the log has a new key");
    drop(old);
    drop(e);
    let e = open(&d);
    assert!(
        e.store.pending_erases().unwrap().is_empty()
            && e.store
                .snapshot()
                .unwrap()
                .unchecked()
                .page_at("s", "other")
                .unwrap()
                .is_some()
    );
}

fn script() -> Vec<Change> {
    let mut all = vec![member("bob"), rule(&["bob"])];
    for i in 0..6 {
        all.push(put(&format!("team/{i}"), &format!("text {i}"), &["alice"]));
        all.push(fact(&format!("team/{i}"), &format!("fact {i}")));
    }
    all.push(put("team/1", "text 1 again", &[]));
    all.push(Change::Rename {
        source: "s".into(),
        from: "team/2".into(),
        to: "moved".into(),
    });
    all.push(Change::PurgePage { page: 1 });
    all.push(put("team/3", "text 3 again", &[]));
    all.push(Change::PurgeFact {
        source: "s".into(),
        subject: "team/4".into(),
        text: "fact 4".into(),
    });
    all.push(put("team/0", "a new page", &[]));
    all
}
/// All rows and lookups an outsider can observe, without the page numbers' order of allocation.
fn state(e: &Engine) -> String {
    let v = e.store.snapshot().unwrap();
    let mut out = Vec::new();
    v.unchecked()
        .scan((0, 0), None, |o, _, p: Page| {
            out.push(format!(
                "{o} {:?} {} at {:?} back {:?} facts {:?} body {:?} versions {}",
                p.slug,
                p.title,
                v.unchecked().page_at("s", &p.slug).unwrap(),
                v.unchecked().backlinks(o).unwrap(),
                v.unchecked().facts_of(o).unwrap(),
                v.unchecked().get::<Body>(o, 0).unwrap(),
                v.unchecked().children::<Version>(o).unwrap().len()
            ));
            Ok(true)
        })
        .unwrap();
    v.unchecked()
        .scan((0, 0), None, |o, _, f: Fact| {
            out.push(format!("{o} {}", f.text));
            Ok(true)
        })
        .unwrap();
    out.join("\n")
}

/// Stops at every disk step of the store and of a copy of its keys in turn, during saves, checkpoints and purges, then restarts and finishes
/// the script. Each step is stopped three times: cleanly, with all but the end of its write done, and with only the second half done.
#[test]
fn stopping_at_any_step_loses_nothing_and_finishes_the_purge() {
    let run = |e: &Engine, from: usize| -> Result<(), usize> {
        for (i, c) in script().iter().enumerate().skip(from) {
            match e.commit(c, Some(&format!("req {i}"))) {
                Ok(_) | Err(Error::Refused(_)) => {}
                Err(_) => return Err(i),
            }
            if i % 3 == 2 && e.checkpoint().is_err() {
                return Err(i + 1);
            }
        }
        // A copy that couldn't be written doesn't fail the checkpoint, but it is noted.
        if e.checkpoint().is_err() || e.store.copies().iter().any(|c| !c.current) {
            return Err(script().len());
        }
        Ok(())
    };
    let copy_of = |d: &Path| {
        let c = d.with_extension("copy");
        std::fs::create_dir_all(&c).unwrap();
        c.join("keys.bin")
    };
    let d = dir("whole");
    let e = open(&d);
    e.store.add_key_copy(&copy_of(&d)).unwrap();
    let before = e.store.io.fail_after.load(Relaxed);
    run(&e, 0).unwrap();
    let steps = before - e.store.io.fail_after.load(Relaxed);
    let want = state(&e);
    drop(e);
    let next = std::sync::atomic::AtomicI64::new(0);
    std::thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| {
                loop {
                    let step = next.fetch_add(1, Relaxed);
                    if step >= 3 * steps {
                        break;
                    }
                    let d = dir(&format!("stop-{step}"));
                    let io = Arc::new(Io::default());
                    let store = Store::open_with(&d, 16 << 20, io.clone()).unwrap();
                    let e = Engine::with(&d, store, small_log()).unwrap();
                    let copy = copy_of(&d);
                    e.store.add_key_copy(&copy).unwrap();
                    io.fail_after.store(step / 3, Relaxed);
                    io.tear.store((step % 3) as u8, Relaxed);
                    let Err(at) = run(&e, 0) else {
                        panic!("step {step} was not reached")
                    };
                    drop(e);
                    // The change being saved when it stopped is sent again with the same request id.
                    let e = open(&d);
                    assert!(
                        e.store.pending_erases().unwrap().is_empty()
                            && e.store.unfinished_copies().unwrap().is_empty()
                    );
                    let same = |whole: usize| {
                        assert!(
                            std::fs::read(&copy).unwrap()[80..whole]
                                == std::fs::read(d.join("keys.bin")).unwrap()[80..whole],
                            "the copy differs after a stop at step {step}"
                        )
                    };
                    // A key cut in half belongs to a page that was never saved, and stays out of the copy.
                    let (main, copied) = (
                        std::fs::metadata(d.join("keys.bin")).unwrap().len() as usize,
                        std::fs::metadata(&copy).unwrap().len() as usize,
                    );
                    assert!(copied + 40 >= main);
                    same(main.min(copied));
                    run(&e, at.min(script().len())).unwrap();
                    same(std::fs::metadata(d.join("keys.bin")).unwrap().len() as usize);
                    assert_eq!(state(&e), want, "stopped at step {step}, change {at}");
                    assert!(
                        !on_disk(&d, "text 0") && !on_disk(&d, "fact 4"),
                        "purged text after a stop at step {step}"
                    );
                    drop(e);
                    std::fs::remove_dir_all(&d).unwrap();
                    std::fs::remove_dir_all(copy.parent().unwrap()).unwrap();
                }
            });
        }
    });
    println!("stopped at {steps} steps");
    assert!(steps > 100);
}

/// Random changes against plain maps that decide access in ten lines, with pages moved between
/// groups, groups and rules granted and taken away and granted again, members disabled, deleted names taken by new or renamed pages,
/// facts on one page about another, and up to six older snapshots. The answer has to be the same before a checkpoint, after it, and after a restart.
#[test]
fn random_changes_match_a_simple_model() {
    type Names = std::collections::BTreeSet<String>;
    #[derive(Clone, Default)]
    struct Model {
        pages: BTreeMap<u64, (String, Option<Names>, bool)>,
        rules: BTreeMap<&'static str, Names>,
        groups: BTreeMap<&'static str, Names>,
        disabled: Names,
        facts: BTreeMap<u64, (u64, u64, String, String)>,
        withdrawn: std::collections::BTreeSet<(String, String)>,
    }
    impl Model {
        fn may(&self, who: &str, p: u64) -> bool {
            let Some((slug, readers, live)) = self.pages.get(&p) else {
                return false;
            };
            let named = |list: &Names| {
                list.contains(who)
                    || self.groups[who]
                        .iter()
                        .any(|g| list.contains(&format!("group:{g}")))
            };
            *live
                && !self.disabled.contains(who)
                && readers.as_ref().is_none_or(named)
                && self
                    .rules
                    .iter()
                    .all(|(dir, list)| !slug.starts_with(dir) || named(list))
        }
    }
    const WHO: [&str; 3] = ["alice", "bob", "carol"];
    let some = |k: usize| -> Names {
        [
            vec![],
            vec!["alice"],
            vec!["group:7"],
            vec!["group:8"],
            vec!["bob", "group:7"],
            vec!["group:7", "group:8"],
        ][k]
            .iter()
            .map(|s| s.to_string())
            .collect()
    };
    let env = |name: &str, d: u32| std::env::var(name).map_or(d, |v| v.parse().unwrap());
    let (mut checks, mut old_checks, mut ops) = (0_u64, 0_u64, [0; 17]);
    for seed in 0..env("SEEDS", 40) {
        let d = dir(&format!("model-{seed}"));
        let mut e = open(&d);
        let r = &mut Random::new(seed);
        let mut m = Model::default();
        for w in WHO {
            m.groups.insert(w, Names::new());
            e.commit(&member(w), None).unwrap();
        }
        let mut n = 0;
        while n < env("STEPS", 150) {
            // Snapshots end with the process, so each round between restarts has its own.
            {
                let mut olds: Vec<(gbrain_records::store::Snapshot, Model)> = Vec::new();
                for _ in 0..12 {
                    n += 1;
                    if olds.len() == 6 {
                        olds.remove(0);
                    }
                    olds.push((e.store.snapshot().unwrap(), m.clone()));
                    let slug = format!("{}{}", ["team/", "hr/", ""][r.below(3)], r.below(3));
                    let at = m
                        .pages
                        .iter()
                        .find(|(_, p)| p.0 == slug && p.2)
                        .map(|p| *p.0);
                    let any = m.pages.keys().nth(r.below(m.pages.len().max(1))).copied();
                    let (readers, who) = (some(r.below(6)), WHO[r.below(3)]);
                    let names: Vec<&str> = readers.iter().map(String::as_str).collect();
                    let op = r.below(17);
                    ops[op] += 1;
                    let send_member = |m: &Model| {
                        e.commit(
                            &Change::PutMember(Member {
                                id: who.into(),
                                groups: m.groups[who].iter().cloned().collect(),
                                disabled: m.disabled.contains(who),
                                ..Member::default()
                            }),
                            None,
                        )
                        .unwrap()
                    };
                    match (op, at) {
                        (0..=2, _) => {
                            e.commit(&put(&slug, &format!("{seed} {n}"), &names), None)
                                .unwrap();
                            let p = id(&e, &slug);
                            assert!(
                                at.is_none_or(|a| a == p)
                                    && (at.is_some() || !m.pages.contains_key(&p))
                            );
                            m.pages
                                .insert(p, (slug, (!readers.is_empty()).then_some(readers), true));
                        }
                        (3, Some(p)) => {
                            let open = r.below(2) == 0;
                            e.commit(
                                &set(
                                    &slug,
                                    "readable_by",
                                    if open {
                                        serde_json::Value::Null
                                    } else {
                                        serde_json::json!(readers)
                                    },
                                ),
                                None,
                            )
                            .unwrap();
                            m.pages.get_mut(&p).unwrap().1 = (!open).then_some(readers);
                        }
                        (4, Some(p)) => {
                            let to = format!("{}{}", ["team/", "hr/", ""][r.below(3)], r.below(3));
                            let free = !m.pages.values().any(|x| x.0 == to && x.2);
                            assert_eq!(
                                e.commit(
                                    &Change::Rename {
                                        source: "s".into(),
                                        from: slug,
                                        to: to.clone()
                                    },
                                    None
                                )
                                .is_ok(),
                                free
                            );
                            if free {
                                m.pages.get_mut(&p).unwrap().0 = to;
                            }
                        }
                        (5, Some(p)) => {
                            e.commit(
                                &Change::DeletePage {
                                    source: "s".into(),
                                    slug,
                                    at: "t".into(),
                                },
                                None,
                            )
                            .unwrap();
                            m.pages.get_mut(&p).unwrap().2 = false;
                        }
                        (6, _) => {
                            if let Some(p) = any {
                                let x = m.pages[&p].clone();
                                let free = !x.2 && !m.pages.values().any(|y| y.0 == x.0 && y.2);
                                assert_eq!(
                                    e.commit(&Change::RestorePage { page: p }, None).is_ok(),
                                    free
                                );
                                if free {
                                    m.pages.get_mut(&p).unwrap().2 = true;
                                }
                            }
                        }
                        (7, _) => {
                            if let Some(p) = any {
                                e.commit(&Change::PurgePage { page: p }, None).unwrap();
                                m.pages.remove(&p);
                                m.facts.retain(|_, f| !(f.0 == p || (f.0 == 0 && f.1 == p)));
                            }
                        }
                        (8, _) => {
                            let dir = ["team/", "hr/"][r.below(2)];
                            e.commit(
                                &Change::PutRule(Rule {
                                    id: dir.trim_end_matches('/').into(),
                                    source: "s".into(),
                                    prefix: dir.into(),
                                    readable_by: readers.iter().cloned().collect(),
                                    raw_only: false,
                                }),
                                None,
                            )
                            .unwrap();
                            m.rules.insert(dir, readers);
                        }
                        (9 | 10, _) => {
                            m.groups
                                .get_mut(who)
                                .unwrap()
                                .insert(["7", "8"][r.below(2)].into());
                            send_member(&m);
                        }
                        (11, _) => {
                            m.groups
                                .get_mut(who)
                                .unwrap()
                                .remove(["7", "8"][r.below(2)]);
                            send_member(&m);
                        }
                        (12, _) => {
                            if !m.disabled.remove(who) {
                                m.disabled.insert(who.into());
                            }
                            send_member(&m);
                        }
                        (13 | 14, _) => {
                            // On a page about itself, on a page about another, or on none and about one.
                            let about = any
                                .filter(|p| m.pages[p].2)
                                .map(|p| (p, m.pages[&p].0.clone()));
                            let origin = at.filter(|_| op == 13).map(|p| (p, slug.clone()));
                            if let Some((_, subject)) = about.as_ref().or(origin.as_ref()) {
                                let text = format!("fact {}", r.below(12));
                                let f = Fact {
                                    source: "s".into(),
                                    subject: subject.clone(),
                                    text: text.clone(),
                                    ..Fact::default()
                                };
                                let out = e.commit(
                                    &Change::PutFact {
                                        fact: f,
                                        page: origin.as_ref().map(|o| o.1.clone()),
                                        about: about.as_ref().map(|a| a.1.clone()),
                                    },
                                    None,
                                );
                                assert_eq!(
                                    out.is_ok(),
                                    !m.withdrawn.contains(&(subject.clone(), text.clone()))
                                );
                                if let Ok(v) = out {
                                    m.facts.insert(
                                        v["fact"].as_u64().unwrap(),
                                        (
                                            origin.as_ref().map_or(0, |o| o.0),
                                            about.as_ref().map_or(0, |a| a.0),
                                            subject.clone(),
                                            text,
                                        ),
                                    );
                                }
                            }
                        }
                        (15, _) => {
                            if let Some((_, _, subject, text)) =
                                m.facts.values().nth(r.below(m.facts.len().max(1))).cloned()
                            {
                                e.commit(
                                    &Change::WithdrawFact {
                                        source: "s".into(),
                                        subject: subject.clone(),
                                        text: text.clone(),
                                    },
                                    None,
                                )
                                .unwrap();
                                m.facts.retain(|_, f| !(f.2 == subject && f.3 == text));
                                m.withdrawn.insert((subject, text));
                            }
                        }
                        (16, _) => {
                            e.checkpoint().unwrap();
                        }
                        _ => {}
                    }
                    for who in WHO {
                        for p in 1..30 {
                            checks += 1;
                            assert_eq!(
                                sees(&e, who, p),
                                m.may(who, p),
                                "seed {seed} step {n} {who} page {p}"
                            );
                            for (v, was) in &olds {
                                old_checks += 1;
                                assert_eq!(
                                    v.read_page(&Caller::member(who), p).unwrap().is_some(),
                                    was.may(who, p) && m.may(who, p),
                                    "older snapshot, seed {seed} step {n} {who} page {p}"
                                );
                            }
                        }
                    }
                    let (v, mut have) = (e.store.snapshot().unwrap(), BTreeMap::new());
                    v.unchecked()
                        .scan((0, 0), None, |o, _, f: Fact| {
                            have.insert(o, f.text);
                            Ok(true)
                        })
                        .unwrap();
                    assert_eq!(
                        have,
                        m.facts.iter().map(|(k, f)| (*k, f.3.clone())).collect(),
                        "facts, seed {seed} step {n}"
                    );
                    for p in m.pages.keys() {
                        assert_eq!(
                            v.unchecked().facts_of(*p).unwrap().len(),
                            m.facts.values().filter(|f| f.0 == *p || f.1 == *p).count(),
                            "facts of {p}, seed {seed} step {n}"
                        );
                    }
                }
            }
            if r.below(2) == 0 {
                drop(e);
                e = open(&d);
            }
        }
        drop(e);
        std::fs::remove_dir_all(&d).unwrap();
    }
    println!(
        "{checks} access checks now, {old_checks} through older snapshots, changes by kind {ops:?}"
    );
}

/// What can't be read back is refused before the log has it. Found at the next start instead, it would keep the brain from opening.
#[test]
fn a_save_that_could_not_be_read_back_is_refused() {
    let d = dir("unreadable");
    let e = open(&d);
    e.commit(&put("p", "one", &[]), None).unwrap();
    let nested = |n: usize| {
        let deep: serde_json::Value =
            serde_json::from_str(&format!("{}\"}}]\\\"\"{}", "[".repeat(n), "]".repeat(n)))
                .unwrap();
        set("p", "deep", deep)
    };
    let sure = |confidence: f32| {
        let Change::PutFact { fact, page, about } = fact("p", "a fact") else {
            unreachable!()
        };
        Change::PutFact {
            fact: Fact { confidence, ..fact },
            page,
            about,
        }
    };
    let refused = |c: &Change| matches!(e.commit(c, None), Err(Error::Refused(w)) if w.starts_with("not_storable"));
    assert!(refused(&sure(f32::INFINITY)) && refused(&sure(f32::NAN)) && refused(&nested(124)));
    let most = (1..124).rev().find(|n| !refused(&nested(*n))).unwrap();
    assert!((80..100).contains(&most), "{most}");
    e.commit(&sure(0.5), None).unwrap();
    // As a kill leaves it, so the log is read again.
    e.store.io.fail_after.store(0, Relaxed);
    drop(e);
    let e = open(&d);
    assert!(
        e.store
            .snapshot()
            .unwrap()
            .unchecked()
            .get::<Page>(id(&e, "p"), 0)
            .unwrap()
            .unwrap()
            .frontmatter["deep"]
            .is_array()
    );
    e.commit(&Change::PurgePage { page: id(&e, "p") }, None)
        .unwrap();
}
