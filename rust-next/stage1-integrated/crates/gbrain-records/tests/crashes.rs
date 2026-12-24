//! The process dies, or the power goes, at every single step that reaches the disk: in a save, a checkpoint, a purge, a backup, a restore and a
//! start. No confirmed save may be lost, and none may be there twice.

use common::{
    Dir, Random, by_job, delete, member, page_of, private, put, put_text, quiet, rename, sees, set,
};
use gbrain_records::backup::restore;
use gbrain_records::disk::Io;
use gbrain_records::engine::{Engine, Options};
use gbrain_records::rows::*;
use serde_json::json;
use std::cell::Cell;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::mpsc::channel;
use std::time::Duration;

mod common;

const SECRET: &str = "the text that is purged";

#[derive(Debug)]
#[allow(clippy::large_enum_variant)]
enum Step {
    Save(Change),
    Checkpoint,
    /// A checkpoint, and a save while the disk takes it in.
    Beside(Change),
    Finish,
    Backup,
}
use Step::{Backup, Beside, Checkpoint, Finish, Save};
impl Step {
    fn saves(&self) -> bool {
        matches!(self, Save(_) | Beside(_))
    }
}

/// The secret is only in the text. The answer to a save, which stays, gives the revision.
fn secret_page() -> Change {
    let mut c = put_text("gone", private(), SECRET);
    if let Change::PutPage { page, .. } = &mut c {
        page.revision = "1".into();
    }
    c
}
fn steps() -> Vec<Step> {
    let fact = Change::PutFact {
        fact: Fact {
            source: "s".into(),
            text: SECRET.into(),
            visibility: "world".into(),
            ..Fact::default()
        },
        page: Some("a".into()),
        about: Some("a".into()),
    };
    let forget = Change::PurgeFact {
        source: "s".into(),
        subject: "a".into(),
        text: SECRET.into(),
    };
    let long = put_text("long", json!({}), &"many words ".repeat(3000));
    vec![
        Save(member("bob")),
        Save(member("alice")),
        Save(put("a", json!({}))),
        Save(secret_page()),
        Save(by_job(put("from-gone", json!({})), &["gone"])),
        Backup,
        Save(put_text("a", json!({}), "a second text of a")),
        Save(Change::PutSource(Source {
            id: "s".into(),
            owners: vec!["alice".into()],
            ..Source::default()
        })),
        Checkpoint,
        Save(rename("a", "hr/a")),
        Save(long),
        // Before the first purge. After one the file shrinks for a while, and while it does, saves wait.
        Save(put_text("c", json!({}), &"c ".repeat(900))),
        Beside(put_text("c", json!({}), "a second text of c")),
        Beside(by_job(put("d", json!({})), &["c"])),
        Beside(delete("c")),
        Save(Change::PurgePage { page: 2 }),
        Save(put("b", json!({}))),
        Finish,
        Save(set("b", "visibility", "private".into())),
        Backup,
        Save(rename("hr/a", "a")),
        Save(fact),
        Checkpoint,
        Save(forget),
        Finish,
        Save(delete("b")),
        Checkpoint,
    ]
}

fn options(io: &Arc<Io>) -> Options {
    Options {
        // Small, so that a save fills it and the file has to be cut back.
        log_bytes: 64 << 10,
        io: io.clone(),
        ..quiet()
    }
}
fn copy(from: &Path, to: &Path) {
    let _ = std::fs::remove_dir_all(to);
    std::fs::create_dir_all(to).unwrap();
    for f in std::fs::read_dir(from).unwrap().flatten() {
        std::fs::copy(f.path(), to.join(f.file_name())).unwrap();
    }
}
fn holds(dir: &Path, text: &str) -> bool {
    let has = |all: Vec<u8>| all.windows(text.len()).any(|w| w == text.as_bytes());
    std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .any(|f| has(std::fs::read(f.path()).unwrap()))
}
/// Two runs don't purge in the same second.
fn state(e: &Engine) -> String {
    let all = common::state(e);
    let mut out = String::new();
    let mut parts = all.split("deleted_at: Some(\"");
    out += parts.next().unwrap();
    for p in parts {
        out += "deleted_at: Some(\"";
        out += p.split_once('"').unwrap().1;
    }
    out
}
fn applied(e: &Engine) -> usize {
    usize::try_from(e.store.snapshot().unwrap().applied).unwrap()
}
/// Every page, for everyone: the kept list says what a read says.
fn lists_are_right(e: &Engine) {
    for who in ["alice", "bob"] {
        for p in 0..12 {
            sees(e, who, p);
        }
    }
}
thread_local! {
    /// Saves that came while a checkpoint was being synced.
    static BESIDE: Cell<usize> = const { Cell::new(0) };
}
/// One step. `Err` once the disk is gone, and whether a save was confirmed.
fn go(e: &Engine, step: &Step, n: usize, backup: &Path) -> (bool, Result<(), String>) {
    let request = format!("request {n}");
    let save = |c| e.commit(c, Some(&request)).map(|_| ());
    let mut saved = false;
    let done = match step {
        Save(c) => save(c).inspect(|()| saved = true),
        Checkpoint => e.checkpoint().map(|_| ()),
        Beside(c) => {
            let ((here, is_here), (go_on, wait)) = (channel(), channel::<()>());
            *e.store.io.pause.lock().unwrap() = Some((here, wait));
            std::thread::scope(|s| {
                let checkpoint = s.spawn(|| {
                    let done = e.checkpoint();
                    *e.store.io.pause.lock().unwrap() = None;
                    done
                });
                if is_here.recv().is_ok() {
                    BESIDE.set(BESIDE.get() + 1);
                }
                let this = save(c).inspect(|()| saved = true);
                drop(go_on);
                checkpoint.join().unwrap().and(this)
            })
        }
        Finish => e
            .finish_purges(Duration::from_secs(5))
            .map(|done| assert!(done)),
        Backup => e.store.backup(backup),
    };
    (saved, done.map_err(|e| e.to_string()))
}

/// The states after each save, and how many steps reach the disk.
fn undisturbed(base: &Path, dir: &Dir, steps: &[Step]) -> (Vec<String>, i64) {
    copy(base, &dir.at("brain"));
    let io = Arc::new(Io::default());
    let e = Engine::with(&dir.at("brain"), &options(&io)).unwrap();
    let mut states = vec![state(&e)];
    BESIDE.set(0);
    for (n, s) in steps.iter().enumerate() {
        go(&e, s, n, &dir.at("backup.redb")).1.unwrap();
        if s.saves() {
            states.push(state(&e));
        }
        lists_are_right(&e);
    }
    drop(e);
    assert_eq!(
        BESIDE.get(),
        steps.iter().filter(|s| matches!(s, Beside(_))).count()
    );
    assert!(!holds(&dir.at("brain"), SECRET) && holds(&dir.at("brain"), "a second text of a"));
    (states, i64::MAX - io.fail_after.load(Relaxed))
}

/// `crash` prepares the disk to fail and `after` does to the files what the failure did.
fn at_every_step(name: &str, prepare: impl Fn(&Io, i64), after: impl Fn(&Io, &mut Random)) {
    let (dir, steps) = (Dir::new(name), steps());
    let base = dir.at("base");
    drop(Engine::with(&base, &options(&Arc::default())).unwrap());
    let (states, all) = undisturbed(&base, &dir, &steps);
    let (brain, backup) = (dir.at("brain"), dir.at("backup.redb"));
    let every: i64 = std::env::var("EVERY").map_or(1, |v| v.parse().unwrap());
    let (mut landed, mut lost, mut restores) = (0, 0, 0);
    let number = |what: fn(&Change) -> bool| {
        let mut saves = steps.iter().filter(|s| s.saves());
        1 + saves.position(|s| matches!(s, Save(c) if what(c))).unwrap()
    };
    let purge = number(|c| matches!(c, Change::PurgePage { .. }));
    let told_again = number(|c| matches!(c, Change::PutFact { .. }));
    for stop in (0..=all).step_by(usize::try_from(every).unwrap()) {
        let r = &mut Random::new(u64::try_from(stop).unwrap());
        copy(&base, &brain);
        let _ = std::fs::remove_file(&backup);
        let io = Arc::new(Io::default());
        io.fail_after.store(stop, Relaxed);
        prepare(&io, stop);
        // Which step failed, how many saves were confirmed before it, and whether the last purge confirmed then was finished.
        let (mut at, mut confirmed, mut finished) = (0, 0, false);
        let mut in_flight = false;
        if let Ok(e) = Engine::with(&brain, &options(&io)) {
            for (n, s) in steps.iter().enumerate() {
                at = n;
                // This brings the text in once more.
                finished &= !matches!(s, Save(Change::PutFact { .. }));
                let (saved, done) = go(&e, s, n, &backup);
                confirmed += usize::from(saved);
                in_flight = s.saves() && !saved;
                if done.is_err() {
                    io.tear.store(0, Relaxed);
                    let again = e.commit(&put("after", json!({})), None);
                    assert!(again.is_err(), "it goes on after a disk error, step {stop}");
                    break;
                }
                at = n + 1;
                finished |= matches!(s, Finish);
            }
        }
        after(&io, r);
        let what = format!("stop {stop} of {all}, in step {at}: {:?}", steps.get(at));
        if finished {
            assert!(
                !holds(&brain, SECRET),
                "the text of a finished purge is back, {what}"
            );
        }

        let started = Arc::<Io>::default();
        let e = Engine::with(&brain, &options(&started)).unwrap_or_else(|e| panic!("{e}, {what}"));
        assert_eq!(
            started.walks.load(Relaxed),
            0,
            "a start that walks the whole file, {what}"
        );
        let now = applied(&e);
        assert!(
            now == confirmed || in_flight && now == confirmed + 1,
            "{confirmed} confirmed, {now} there, {what}"
        );
        if in_flight {
            *(if now > confirmed {
                &mut landed
            } else {
                &mut lost
            }) += 1;
        }
        assert_eq!(state(&e), states[now], "{what}");
        lists_are_right(&e);

        // A backup is whole or not there, and the brain's list knows what was purged meanwhile.
        assert!(e.finish_purges(Duration::from_secs(5)).unwrap());
        let purged = now >= purge;
        if purged && now < told_again {
            assert!(!holds(&brain, SECRET), "{what}");
        }
        if backup.exists() {
            restores += 1;
            let to = dir.at("restored");
            let _ = std::fs::remove_dir_all(&to);
            let done = restore(&backup, &to, &e.store.purges().unwrap(), &Arc::default())
                .unwrap_or_else(|e| panic!("{e}, {what}"));
            assert!(done.list_was_whole, "{done:?}, {what}");
            let c = Engine::with(&to, &options(&Arc::default())).unwrap();
            assert_eq!(
                c.store
                    .snapshot()
                    .unwrap()
                    .unchecked()
                    .get::<Page>(2, 0)
                    .unwrap()
                    .is_none(),
                purged,
                "{what}"
            );
            lists_are_right(&c);
        }

        // What was under way is asked for again, and so is what was confirmed just before.
        let before = steps[..at].iter().rposition(Step::saves);
        for (n, s) in steps.iter().enumerate().skip(before.unwrap_or(at)) {
            let done = go(&e, s, n, &backup).1;
            done.unwrap_or_else(|e| panic!("{e}, {s:?} again after {what}"));
        }
        assert_eq!(&state(&e), states.last().unwrap(), "{what}");
        lists_are_right(&e);
        drop(e);
        assert!(!holds(&brain, SECRET), "{what}");
    }
    println!(
        "{name}: {all} steps reach the disk; of the saves under way {landed} had landed and {lost} hadn't; {restores} restores"
    );
    assert!(landed > 0 && lost > 0 && restores > 0);
}

#[test]
fn a_process_that_dies_at_any_step_loses_no_confirmed_save_and_applies_none_twice() {
    at_every_step("dies", |_, _| {}, |_, _| {});
}
/// The write that fails leaves part of itself.
#[test]
fn a_torn_write_at_any_step_loses_no_confirmed_save_and_applies_none_twice() {
    at_every_step(
        "torn",
        |io, stop| io.tear.store(1 + u8::from(stop % 2 == 0), Relaxed),
        |_, _| {},
    );
}
/// Of the writes that no sync has covered, any may be lost, in any order.
#[test]
fn a_power_cut_at_any_step_loses_no_confirmed_save_and_applies_none_twice() {
    at_every_step(
        "power",
        |io, stop| {
            io.keep_unsynced();
            io.tear.store(u8::try_from(stop % 3).unwrap(), Relaxed);
        },
        |io, r| {
            let most = r.below(4);
            io.power_loss(|n| (0..n).map(|_| r.below(3) < most).collect())
                .unwrap();
        },
    );
}

#[test]
fn a_brain_whose_first_start_was_cut_short_starts() {
    let dir = Dir::new("first-start");
    let brain = dir.at("brain");
    let mut stop = 0;
    loop {
        let _ = std::fs::remove_dir_all(&brain);
        let io = Arc::new(Io::default());
        io.keep_unsynced();
        io.fail_after.store(stop, Relaxed);
        let whole = Engine::with(&brain, &options(&io)).is_ok();
        let r = &mut Random::new(u64::try_from(stop).unwrap());
        io.power_loss(|n| (0..n).map(|_| r.one_in(2)).collect())
            .unwrap();
        let e = Engine::with(&brain, &options(&Arc::default()))
            .unwrap_or_else(|e| panic!("{e}, step {stop}"));
        assert_eq!(applied(&e), 0);
        e.commit(&put("a", json!({})), None).unwrap();
        assert_eq!(page_of(&e, "a"), 1);
        if whole {
            break;
        }
        stop += 1;
    }
    println!("{stop} steps");
    assert!(stop > 10);
}

/// Until it is whole there is no brain there, and it can be done again.
#[test]
fn a_restore_that_was_cut_short_leaves_no_brain() {
    let dir = Dir::new("cut-restore");
    let (brain, backup, to) = (dir.at("brain"), dir.at("backup.redb"), dir.at("to"));
    let e = Engine::with(&brain, &options(&Arc::default())).unwrap();
    let steps = steps();
    let purged = steps.iter().position(|s| matches!(s, Finish)).unwrap();
    for (n, s) in steps[..=purged].iter().enumerate() {
        go(&e, s, n, &backup).1.unwrap();
    }
    let list = e.store.purges().unwrap();
    let mut stop = 0;
    loop {
        let _ = std::fs::remove_dir_all(&to);
        let io = Arc::new(Io::default());
        io.keep_unsynced();
        io.fail_after.store(stop, Relaxed);
        let done = restore(&backup, &to, &list, &io);
        let r = &mut Random::new(u64::try_from(stop).unwrap());
        io.power_loss(|n| (0..n).map(|_| r.one_in(2)).collect())
            .unwrap();
        // The last step is the sync of the folder, after the file has its name.
        let there = to.join("records.redb").exists();
        assert!(done.is_err() || there);
        if !there {
            let again = restore(&backup, &to, &list, &Arc::default())
                .unwrap_or_else(|e| panic!("{e}, step {stop}"));
            assert_eq!(again.purged_again, 1);
        }
        let c = Engine::with(&to, &options(&Arc::default())).unwrap();
        assert!(
            c.store
                .snapshot()
                .unwrap()
                .unchecked()
                .get::<Page>(2, 0)
                .unwrap()
                .is_none(),
            "step {stop}"
        );
        lists_are_right(&c);
        assert!(!sees(&c, "bob", 3) && sees(&c, "bob", 1));
        drop(c);
        assert!(!holds(&to, SECRET), "step {stop}");
        if done.is_ok() {
            break;
        }
        stop += 1;
    }
    println!("{stop} steps");
    assert!(stop > 10);
}
