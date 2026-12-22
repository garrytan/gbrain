//! Crash invariants carried over from the retired first Rust engine (tag
//! `archive/legacy-rust-engine`). The id above each test names the invariant it keeps.

mod archived_support;

use archived_support::*;
use gbrain_contract::{DerivedViewKind, DurableFs, Lsn, WalOp, WriteRequestStatus};
use gbrain_wal::{
    CommitReceipt, OsDurableFs, SimDiskFs, WalConfig, WalEngine, WalError, WalRecoveredState,
};
use std::collections::BTreeSet;
use std::io::{self, BufRead, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::Duration;

// ---------------------------------------------------------------------------
// Durability of what a reopen reports
// ---------------------------------------------------------------------------

/// Reopens twice with a power loss between, and requires that whatever the first reopen
/// reported as saved is still there after the second.
fn reopen_twice(what: &str, fs: Arc<dyn DurableFs>, lose_power: impl Fn(), request: &str) -> u64 {
    let report = |fs: Arc<dyn DurableFs>| {
        let (wal, rec) = open(fs);
        assert_eq!(
            rec.recovered_ops.len() as u64,
            rec.durable_lsn.get(),
            "{what}"
        );
        (rec.durable_lsn.get(), status(&wal, request))
    };
    let first = report(Arc::clone(&fs));
    lose_power();
    let second = report(fs);
    assert_eq!(
        first, second,
        "{what}: a reopen reported (durable_lsn, request status) that a power loss then took back"
    );
    first.0
}

// C-003: when the disk fails to flush, a write must not be reported saved and be lost later.
#[test]
fn c003_a_write_whose_flush_failed_is_not_reported_saved_and_then_lost() {
    let sim = Arc::new(SimDiskFs::new());
    let (wal, _) = open(sim.clone());
    wal.commit_op(page(1, Some("ok-1"), "one")).unwrap();
    sim.set_inject_eio(true);
    let err = wal.commit_op(page(2, Some("fail-2"), "two")).unwrap_err();
    assert!(matches!(err, WalError::OutcomeUnknown { .. }), "{err}");
    assert_eq!(status(&wal, "fail-2"), WriteRequestStatus::Unknown);
    drop(wal);
    assert!(!sim.exists(Path::new(POISON)), "the marker failed as well");
    sim.set_inject_eio(false);
    reopen_twice(
        "failed flush",
        sim.clone(),
        || sim.crash_drop_unsynced(),
        "fail-2",
    );
}

// C-003: after a failed flush Linux reports the next one as clean without writing the bytes, so
// a reopen has to write the last frame again before it calls it saved.
#[test]
fn c003_a_reopen_writes_a_frame_again_after_linux_dropped_it() {
    let sim = Arc::new(SimDiskFs::new());
    let fs = FaultFs::new(sim.clone());
    let (wal, _) = open(fs.clone());
    wal.commit_op(page(1, Some("ok-1"), "one")).unwrap();
    fs.on(|io, _| match io {
        Io::Sync | Io::SyncDir => Act::Fail,
        _ => Act::Pass,
    });
    wal.commit_op(page(2, Some("fail-2"), "two")).unwrap_err();
    drop(wal);
    fs.on(|_, _| Act::Pass);
    let seen = reopen_twice(
        "dropped pages",
        fs.clone(),
        || fs.lose_power(&sim),
        "fail-2",
    );
    assert_eq!(seen, 2, "the readable frame is kept, not thrown away");
}

// C-003: a reopen that cannot flush what it recovered must fail instead of reporting it saved.
#[test]
fn c003_a_reopen_that_cannot_flush_fails_and_the_next_one_recovers() {
    let sim = Arc::new(SimDiskFs::new());
    let fs = FaultFs::new(sim.clone());
    let (wal, _) = open(fs.clone());
    wal.commit_op(page(1, None, "one")).unwrap();
    let failing = |io, path: &str| match io {
        Io::Sync if is_log(path) => Act::Fail,
        _ => Act::Pass,
    };
    fs.on(failing);
    wal.commit_op(page(2, Some("fail-2"), "two")).unwrap_err();
    drop(wal);
    sim.remove_file(Path::new(POISON)).unwrap();
    let err = refusal(fs.clone(), cfg(8192), "the log cannot be flushed on reopen");
    assert!(matches!(err, WalError::Io(_)), "{err}");
    fs.on(|_, _| Act::Pass);
    reopen_twice(
        "after a failed reopen",
        fs.clone(),
        || fs.lose_power(&sim),
        "fail-2",
    );
}

// C-003: a disk that cannot flush at all (ENOTSUP) must never acknowledge a write.
#[test]
fn c003_an_unsupported_flush_is_never_acknowledged() {
    let sim = Arc::new(SimDiskFs::new());
    let (wal, _) = open(sim.clone());
    wal.commit_op(page(1, None, "one")).unwrap();
    sim.set_inject_enotsup(true);
    let err = wal.commit_op(page(2, None, "two")).unwrap_err();
    assert!(matches!(err, WalError::OutcomeUnknown { .. }), "{err}");
    let err = wal.commit_ops_atomic(vec![page(3, None, "three")]);
    assert!(matches!(err, Err(WalError::Poisoned(_))), "{err:?}");
    assert_eq!(wal.durable_lsn(), Lsn(1));
}

// C-003: after a disk lied about flushing, a power loss leaves the store at an earlier whole
// state, and a reopen on an honest disk makes what it reports really saved.
#[test]
fn c003_a_lying_flush_leaves_a_whole_prefix_and_an_honest_reopen_saves_it() {
    for reopen_first in [false, true] {
        let sim = Arc::new(SimDiskFs::new());
        let (wal, _) = open(sim.clone());
        wal.commit_op(page(1, None, "one")).unwrap();
        sim.set_skip_fsync_bug(true);
        wal.commit_ops_atomic(vec![page(2, None, "two"), page(3, None, "three")])
            .unwrap();
        drop(wal);
        sim.set_skip_fsync_bug(false);
        if reopen_first {
            assert_eq!(open(sim.clone()).1.durable_lsn, Lsn(3));
        }
        sim.crash_drop_unsynced();
        let (_, rec) = open(sim);
        let want = if reopen_first { 3 } else { 1 };
        assert_eq!(rec.durable_lsn, Lsn(want), "reopen_first={reopen_first}");
        assert_eq!(rec.recovered_ops.len() as u64, want);
    }
}

// ---------------------------------------------------------------------------
// Crashes
// ---------------------------------------------------------------------------

/// What a run of commits was told: every acknowledged op in lsn order, and the ops of the one
/// call that failed.
#[derive(Default)]
struct Acked {
    ops: Vec<Vec<u8>>,
    in_doubt: Vec<Vec<u8>>,
    epochs: (u64, u64),
}

impl Acked {
    /// The recovered state must hold every acknowledged op at its lsn, and the failed call's ops
    /// either all or not at all.
    fn check(&self, rec: &WalRecoveredState) -> Result<(), String> {
        let (acked, durable) = (self.ops.len(), rec.durable_lsn.get() as usize);
        if durable != acked && durable != acked + self.in_doubt.len() {
            return Err(format!(
                "{acked} acked, {} in doubt, {durable} recovered",
                self.in_doubt.len()
            ));
        }
        let all: Vec<_> = self.ops.iter().chain(&self.in_doubt).collect();
        let first = durable - rec.recovered_ops.len();
        if first as u64 > rec.checkpoint_lsn.get() {
            return Err(format!(
                "ops up to {first} are gone, checkpoint {:?}",
                rec.checkpoint_lsn
            ));
        }
        for (i, (lsn, op)) in rec.recovered_ops.iter().enumerate() {
            if lsn.get() as usize != first + i + 1 || &canon(op) != all[first + i] {
                return Err(format!("wrong op at lsn {}", lsn.get()));
            }
        }
        if rec.policy_epoch < self.epochs.0 || rec.caller_grant_epoch < self.epochs.1 {
            return Err("an epoch went back".into());
        }
        Ok(())
    }
}

/// Runs a random script until it ends or the disk stops answering.
fn random_script(wal: &WalEngine, rng: &mut Rng) -> Acked {
    let mut acked = Acked::default();
    let mut slot = 0;
    for _ in 0..14 {
        let mut some_ops = |n: u64, rng: &mut Rng| -> Vec<WalOp> {
            let mut one = || {
                slot += 1;
                match rng.below(6) {
                    0 => policy(slot),
                    1 => revoke("m-1", Some("7")),
                    2 => fact(u64::from(slot), "a claim", None),
                    3 => edges(None),
                    _ => page(slot, None, &"x".repeat(rng.below(300) as usize)),
                }
            };
            (0..n).map(|_| one()).collect()
        };
        let durable = wal.durable_lsn();
        let (ops, result) = match rng.below(8) {
            0..=2 => {
                let ops = some_ops(1, rng);
                let result = wal.commit_op(ops[0].clone()).map(|_| ());
                (ops, result)
            }
            3 => {
                let ops = some_ops(3, rng);
                let result = wal.commit_ops_grouped(ops.clone()).map(|_| ());
                (ops, result)
            }
            4 | 5 => {
                let n = 2 + rng.below(3);
                let ops = some_ops(n, rng);
                let result = wal.commit_ops_atomic(ops.clone()).map(|_| ());
                (ops, result)
            }
            6 => {
                let checkpoint = wal.checkpoint_lsn().get();
                let at = Lsn(checkpoint + rng.below(durable.get() - checkpoint + 1));
                let op = marker(DerivedViewKind::StorageCheckpoint, at, 1);
                (vec![op], wal.mark_checkpointed(at, 1).map(|_| ()))
            }
            _ => {
                let own = Lsn(durable.get() + 1);
                let op = marker(DerivedViewKind::StorageCheckpoint, own, 0);
                let result = wal.physical_scrub_wal(wal.checkpoint_lsn());
                if matches!(result, Err(WalError::InvalidOp(_))) {
                    continue;
                }
                (vec![op], result.map(|_| ()))
            }
        };
        let ops = ops.iter().map(canon);
        if result.is_err() {
            acked.in_doubt = ops.collect();
            break;
        }
        acked.ops.extend(ops);
        acked.epochs = wal.epochs();
    }
    acked
}

// C-001: whatever call the power fails at, every acknowledged write is there afterwards and the
// write under way is there whole or not at all.
#[test]
fn c001_every_acknowledged_write_survives_a_power_loss_at_any_call() {
    let mut interrupted = 0;
    let mut flagged = 0;
    for seed in 0..200 {
        for lying_disk in [false, true] {
            let mut rng = Rng::new(seed);
            let sim = Arc::new(SimDiskFs::new());
            sim.set_skip_fsync_bug(lying_disk);
            let fs = FaultFs::new(sim.clone());
            let config = cfg([400, 900, 4096][rng.below(3) as usize]);
            fs.power_off_at(rng.below(90));
            let acked = match try_open(fs.clone(), config.clone()) {
                Ok((wal, _)) => random_script(&wal, &mut rng),
                Err(_) => Acked::default(),
            };
            sim.set_skip_fsync_bug(false);
            if lying_disk {
                sim.crash_drop_unsynced();
                let checked = try_open(sim, config).map(|(_, rec)| acked.check(&rec));
                let caught = !matches!(checked, Ok(Ok(())));
                assert_eq!(caught, !acked.ops.is_empty(), "seed {seed}: lying disk");
                flagged += u32::from(caught);
                continue;
            }
            interrupted += u32::from(!acked.in_doubt.is_empty());
            let how = seed % 3;
            match how {
                0 => sim.crash_drop_unsynced(),
                1 => sim.crash_tear_last_write(rng.below(400) as usize),
                _ => sim.crash_flush_random_subset(seed),
            }
            // Those two leave out of the synced copy a file whose removal was not synced.
            sim.crash_drop_unsynced();
            let what = format!("seed {seed}, crash mode {how}");
            let (wal, rec) = try_open(sim.clone(), config.clone())
                .unwrap_or_else(|e| panic!("{what}: does not open: {e}"));
            acked.check(&rec).unwrap_or_else(|e| panic!("{what}: {e}"));
            let next = wal.commit_op(page(9999, None, "after")).unwrap().lsn;
            assert_eq!(next.get(), rec.durable_lsn.get() + 1, "{what}");
            drop(wal);
            sim.crash_drop_unsynced();
            let (_, again) = try_open(sim, config).unwrap();
            assert_eq!(again.durable_lsn, next, "{what}: second power loss");
        }
    }
    assert!(interrupted > 80, "only {interrupted} writes were cut short");
    assert!(
        flagged > 100,
        "only {flagged} runs on a lying disk were caught"
    );
}

const CHILD_DIR: &str = "GBRAIN_ARCHIVED_CHILD_DIR";
const FAILPOINT: &str = "GBRAIN_CRASH_FAILPOINT";

struct Killed(Child);

impl Drop for Killed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Starts this test again as a writer process and returns the lines it prints.
fn writer_process(dir: &Path, failpoint: Option<&str>) -> (Killed, mpsc::Receiver<String>) {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            "c002_a_killed_process_loses_no_acknowledged_write",
        ])
        .arg("--nocapture")
        .env(CHILD_DIR, dir)
        .env_remove(FAILPOINT)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(name) = failpoint {
        command.env(FAILPOINT, name);
    }
    let mut child = command.spawn().unwrap();
    let out = io::BufReader::new(child.stdout.take().unwrap());
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in out.lines().map_while(Result::ok) {
            let _ = tx.send(line);
        }
    });
    (Killed(child), rx)
}

fn run_writer_process(dir: &Path) {
    let (wal, rec) = open(Arc::new(OsDurableFs::new(dir).unwrap()));
    for n in rec.durable_lsn.get() + 1..1_000_000 {
        let request = format!("r-{n}");
        let lsn = wal
            .commit_op(page(n as u32, Some(&request), "child"))
            .unwrap()
            .lsn;
        let mut out = io::stdout().lock();
        writeln!(out, "acked {}", lsn.get()).unwrap();
        out.flush().unwrap();
    }
}

// C-002: killing the process at any point loses no acknowledged write, and sending the
// interrupted write again saves it exactly once.
#[test]
fn c002_a_killed_process_loses_no_acknowledged_write() {
    if let Ok(dir) = std::env::var(CHILD_DIR) {
        return run_writer_process(Path::new(&dir));
    }
    let next_line = |lines: &mpsc::Receiver<String>| {
        lines
            .recv_timeout(Duration::from_secs(60))
            .expect("the writer process stopped")
    };
    for failpoint in ["pre_wal_fsync", "post_wal_fsync_pre_ack"] {
        let dir = TempDir::new("kill");
        let fs = Arc::new(OsDurableFs::new(&dir.0).unwrap());
        let (wal, _) = open(fs.clone());
        for n in 1..=5 {
            wal.commit_op(page(n, Some(&format!("r-{n}")), "parent"))
                .unwrap();
        }
        drop(wal);
        let (child, lines) = writer_process(&dir.0, Some(failpoint));
        while !next_line(&lines).contains(&format!("FAILPOINT_READY:{failpoint}")) {}
        drop(child);
        let (wal, rec) = open(fs.clone());
        let saved = rec.durable_lsn == Lsn(6);
        assert!(saved || rec.durable_lsn == Lsn(5), "{:?}", rec.durable_lsn);
        assert!(
            saved || failpoint == "pre_wal_fsync",
            "a flushed write is gone"
        );
        let want = if saved {
            WriteRequestStatus::Committed
        } else {
            WriteRequestStatus::NotFound
        };
        assert_eq!(status(&wal, "r-6"), want);
        let retry = wal.commit_op(page(6, Some("r-6"), "child")).unwrap();
        assert_eq!((retry.lsn, retry.idempotent_replay), (Lsn(6), saved));
        drop(wal);
        let ops: Vec<_> = open(fs)
            .1
            .recovered_ops
            .iter()
            .map(|(_, op)| canon(op))
            .collect();
        let want = (1..=6).map(|n| {
            let body = if n == 6 { "child" } else { "parent" };
            canon(&page(n, Some(&format!("r-{n}")), body))
        });
        assert_eq!(ops, want.collect::<Vec<_>>());
    }
    for kill_after in [1, 7, 40] {
        let dir = TempDir::new("kill-loop");
        let (child, lines) = writer_process(&dir.0, None);
        let mut acked = 0;
        let mut note = |line: String| {
            if let Some((_, n)) = line.split_once("acked ") {
                acked = n.parse().unwrap();
            }
            acked
        };
        while note(next_line(&lines)) < kill_after {}
        drop(child);
        lines.iter().for_each(|line| {
            note(line);
        });
        let (_, rec) = open(Arc::new(OsDurableFs::new(&dir.0).unwrap()));
        let durable = rec.durable_lsn.get();
        assert!(
            durable == acked || durable == acked + 1,
            "{acked} acked, {durable} saved"
        );
        for (lsn, op) in &rec.recovered_ops {
            let request = format!("r-{}", lsn.get());
            assert_eq!(
                canon(op),
                canon(&page(lsn.get() as u32, Some(&request), "child"))
            );
        }
        assert_eq!(rec.recovered_ops.len() as u64, durable);
    }
}

// C-004: a store marked as broken stays closed and unchanged until someone removes the marker.
#[test]
fn c004_a_poisoned_store_stays_closed_and_unchanged() {
    let sim = Arc::new(SimDiskFs::new());
    let fs = FaultFs::new(sim.clone());
    let (wal, _) = open(fs.clone());
    wal.commit_op(page(1, None, "one")).unwrap();
    wal.commit_op(page(2, None, "two")).unwrap();
    fs.on(|io, path| match io {
        Io::Write if is_log(path) => Act::Fail,
        _ => Act::Pass,
    });
    let err = wal.commit_op(page(3, None, "three")).unwrap_err();
    assert!(matches!(err, WalError::OutcomeUnknown { .. }), "{err}");
    drop(wal);
    sim.crash_drop_unsynced();
    let reason = String::from_utf8(sim.read_all(Path::new(POISON)).unwrap()).unwrap();

    for case in ["as written", "unreadable", "not UTF-8"] {
        fs.on(move |io, path| match io {
            Io::Read if case == "unreadable" && path == POISON => Act::Deny,
            _ => Act::Pass,
        });
        if case == "not UTF-8" {
            put_file(&*sim, POISON, &[0xFF, 0xFE]);
        }
        let before = files(&*sim);
        for config in [cfg(8192), read_only(8192)] {
            match refusal(fs.clone(), config, case) {
                WalError::Poisoned(m) => assert!(case != "as written" || m == reason, "{m}"),
                other => panic!("{case}: {other}"),
            }
            assert_eq!(files(&*sim), before, "{case}");
        }
    }
    sim.remove_file(Path::new(POISON)).unwrap();
    let (wal, rec) = open(sim);
    assert_eq!(rec.recovered_ops.len(), 2);
    assert_eq!(wal.commit_op(page(3, None, "three")).unwrap().lsn, Lsn(3));
}

// C-005: readers see a write only after it is flushed, and then all of it at once.
#[test]
fn c005_readers_never_see_a_write_that_is_not_flushed() {
    for flush_fails in [false, true] {
        let fs = FaultFs::new(Arc::new(SimDiskFs::new()));
        let (wal, _) = open(fs.clone());
        wal.commit_op(page(1, None, "one")).unwrap();
        let (entered_tx, entered) = mpsc::channel();
        let (release, released) = mpsc::channel::<()>();
        fs.on(move |io, path| {
            if io != Io::Sync || !is_log(path) {
                return Act::Pass;
            }
            entered_tx.send(()).unwrap();
            let _ = released.recv();
            if flush_fails { Act::Fail } else { Act::Pass }
        });
        let look = |wal: &WalEngine| {
            let (_, durable, _, _, mask, tail) = wal.snapshot_with_tail_ops();
            let since = wal.tail_ops_since(Lsn(1)).unwrap().len();
            (durable.get(), mask.shadowed_slots.len(), tail.len(), since)
        };
        const OLD: (u64, usize, usize, usize) = (1, 1, 1, 0);
        const NEW: (u64, usize, usize, usize) = (4, 4, 4, 3);
        let done = AtomicBool::new(false);
        std::thread::scope(|s| {
            let release = release;
            let stop = StopOnDrop(&done);
            let writer = s.spawn(|| {
                wal.commit_ops_atomic(vec![
                    page(2, Some("a-1"), "two"),
                    page(3, None, "three"),
                    page(4, None, "four"),
                ])
            });
            entered.recv_timeout(Duration::from_secs(60)).unwrap();
            assert_eq!(look(&wal), OLD);
            assert_eq!(wal.durable_lsn(), Lsn(1));
            let (answer_tx, answer) = mpsc::channel();
            let asked = Arc::clone(&wal);
            s.spawn(move || answer_tx.send(status(&asked, "a-1")));
            if let Ok(early) = answer.recv_timeout(Duration::from_millis(100)) {
                assert_ne!(early, WriteRequestStatus::Committed);
            }
            let reader = s.spawn(|| {
                let mut seen = BTreeSet::new();
                while !done.load(Ordering::SeqCst) {
                    let (_, durable, _, _, mask, tail) = wal.snapshot_with_tail_ops();
                    seen.insert((durable.get(), mask.shadowed_slots.len(), tail.len()));
                }
                seen
            });
            release.send(()).unwrap();
            let result = writer.join().unwrap();
            assert_eq!(result.is_err(), flush_fails, "{result:?}");
            let now = look(&wal);
            drop(stop);
            let mut seen = reader.join().unwrap();
            assert_eq!(now, if flush_fails { OLD } else { NEW });
            seen.remove(&(1, 1, 1));
            seen.remove(&(4, 4, 4));
            assert!(seen.is_empty(), "half a write was visible: {seen:?}");
            let later = if flush_fails {
                WriteRequestStatus::Unknown
            } else {
                WriteRequestStatus::Committed
            };
            assert_eq!(status(&wal, "a-1"), later);
        });
    }
}

/// Cuts the last frame at every byte, and drops every 64-byte block of it in turn. The store
/// must open with the frame's ops all there or none of them there.
fn tear_everywhere(what: &str, before: &Files, after: &Files, config: &WalConfig, ids: &[&str]) {
    let ops = |files: &Files| {
        let (_, rec) = try_open(disk_with(files), config.clone()).unwrap();
        canons(&rec.recovered_ops)
    };
    let (old, new) = (ops(before), ops(after));
    assert!(new.len() > old.len() + 1 && new.starts_with(&old), "{what}");
    let (was, is) = (&before[SEG1], &after[SEG1]);
    let differs = |i: &usize| was.get(*i) != Some(&is[*i]);
    let start = (0..is.len()).find(differs).unwrap();
    let frame = &is[start..log_end(is)];

    let mut torn = Vec::new();
    for keep in 0..=frame.len() {
        torn.push((format!("{what}, {keep} bytes"), frame[..keep].to_vec()));
    }
    for block in 0..frame.len().div_ceil(64) {
        let mut holed = frame.to_vec();
        let end = frame.len().min(block * 64 + 64);
        holed[block * 64..end].fill(0);
        torn.push((format!("{what}, block {block} missing"), holed));
    }
    let mut whole_count = 0;
    for (what, bytes) in torn {
        let whole = bytes == frame[..bytes.len()] && frame[bytes.len()..].iter().all(|&b| b == 0);
        let whole = whole && (config.preallocate || bytes.len() == frame.len());
        whole_count += u32::from(whole);
        let sim = disk_with(before);
        sim.write_at(Path::new(SEG1), start as u64, &bytes).unwrap();
        sim.full_sync_file(Path::new(SEG1)).unwrap();
        let (wal, rec) = try_open(sim.clone(), config.clone()).unwrap();
        let want = if whole { &new } else { &old };
        assert_eq!(&canons(&rec.recovered_ops), want, "{what}");
        for id in ids {
            let committed = status(&wal, id) == WriteRequestStatus::Committed;
            assert_eq!(committed, whole, "{what}: {id}");
        }
        let next = wal.commit_op(page(77, None, "next")).unwrap().lsn;
        assert_eq!(next.get(), want.len() as u64 + 1, "{what}");
        drop(wal);
        sim.crash_drop_unsynced();
        let (_, rec) = try_open(sim, config.clone()).unwrap();
        assert_eq!(rec.recovered_ops.len(), want.len() + 1, "{what}");
    }
    assert!(
        whole_count > 0,
        "{what}: the whole frame was never accepted"
    );
}

// C-006: a batch cut short by a power loss is there whole or not at all.
#[test]
fn c006_a_torn_atomic_batch_is_kept_whole_or_not_at_all() {
    for preallocate in [true, false] {
        let config = WalConfig {
            preallocate,
            ..cfg(4096)
        };
        let sim = Arc::new(SimDiskFs::new());
        let (wal, _) = try_open(sim.clone(), config.clone()).unwrap();
        wal.commit_op(page(1, None, "one")).unwrap();
        let before = files(&*sim);
        let vector = WalOp::UpsertVectorChunk {
            chunk_id: 1,
            dense_slot: 2,
            vector_space_id: 1,
            vector_bytes: None,
        };
        wal.commit_ops_atomic(vec![
            page(2, Some("a-1"), "two"),
            vector,
            edges(Some("a-2")),
            fact(3, "a claim", Some("a-3")),
        ])
        .unwrap();
        let what = format!("atomic, preallocate={preallocate}");
        let after = files(&*sim);
        tear_everywhere(&what, &before, &after, &config, &["a-1", "a-2", "a-3"]);
    }
}

// C-006: the same for a frame that carries the writes of two callers.
#[test]
fn c006_a_torn_frame_with_two_writers_is_kept_whole_or_not_at_all() {
    for _ in 0..50 {
        let sim = Arc::new(SimDiskFs::new());
        let fs = FaultFs::new(sim.clone());
        let (wal, _) = try_open(fs.clone(), cfg(4096)).unwrap();
        let (entered_tx, entered) = mpsc::channel();
        let (release, released) = mpsc::channel::<()>();
        fs.on(move |io, path| {
            if io == Io::Sync && is_log(path) {
                let _ = entered_tx.send(());
                let _ = released.recv();
            }
            Act::Pass
        });
        let (before, sizes) = std::thread::scope(|s| {
            let first = s.spawn(|| wal.commit_op(page(1, None, "one")).unwrap());
            entered.recv_timeout(Duration::from_secs(60)).unwrap();
            let before = files(&*sim);
            let pair = vec![page(2, Some("a-1"), "two"), page(3, Some("a-2"), "three")];
            let a = s.spawn(|| wal.commit_ops_grouped(pair).unwrap().batch_size);
            let b = s.spawn(|| {
                let op = page(4, Some("b-1"), "four");
                wal.commit_op(op).unwrap().batch_size
            });
            std::thread::sleep(Duration::from_millis(20));
            drop(release);
            first.join().unwrap();
            (before, (a.join().unwrap(), b.join().unwrap()))
        });
        if sizes == (2, 2) {
            let after = files(&*sim);
            let ids = ["a-1", "a-2", "b-1"];
            tear_everywhere("two writers", &before, &after, &cfg(4096), &ids);
            return;
        }
    }
    panic!("two writers never shared a frame");
}

// C-007: a panic in the middle of a write leaves the store readable, tells the truth about the
// write, and blocks later writes until the store is opened again.
#[test]
fn c007_a_panic_during_a_write_leaves_a_consistent_store() {
    let cases = [
        ("before the write", Io::Write, Act::Panic, Some(1)),
        ("halfway", Io::Write, Act::PanicHalfway, Some(1)),
        ("after the write", Io::Write, Act::PanicAfter, None),
        ("before the flush", Io::Sync, Act::Panic, None),
        ("after the flush", Io::Sync, Act::PanicAfter, Some(2)),
    ];
    for (what, at, act, want) in cases {
        for atomic in [false, true] {
            let sim = Arc::new(SimDiskFs::new());
            let fs = FaultFs::new(sim.clone());
            let (wal, _) = open(fs.clone());
            wal.commit_op(page(1, Some("r-1"), "one")).unwrap();
            fs.on(move |io, path| {
                if io == at && is_log(path) {
                    act
                } else {
                    Act::Pass
                }
            });
            let write = |n: u32| {
                let op = page(n, Some(&format!("r-{n}")), "body");
                catch_unwind(AssertUnwindSafe(|| {
                    if atomic {
                        wal.commit_ops_atomic(vec![op])
                    } else {
                        wal.commit_op(op)
                    }
                }))
            };
            assert!(write(2).is_err(), "{what}: the panic reaches the caller");
            fs.on(|_, _| Act::Pass);
            assert!(!matches!(write(3), Ok(Ok(_))), "{what}: a later write");
            drop(wal);
            let seen = reopen_twice(what, sim.clone(), || sim.crash_drop_unsynced(), "r-2");
            assert!(want.is_none_or(|w| w == seen), "{what}: {seen} ops");
            let (wal, rec) = open(sim);
            let committed = status(&wal, "r-2") == WriteRequestStatus::Committed;
            assert_eq!(committed, rec.recovered_ops.len() == 2, "{what}");
            assert_eq!(status(&wal, "r-1"), WriteRequestStatus::Committed);
        }
    }
}

// C-008: positions and epochs never go back, also when a scrub threw the old log away.
#[test]
fn c008_positions_and_epochs_never_go_back_across_a_scrub_and_a_crash() {
    let sim = Arc::new(SimDiskFs::new());
    let mut floor = (Lsn(0), 0, 0);
    let mut rise = |what: &str, now: (Lsn, u64, u64), strictly: bool| {
        assert!(now.0 > floor.0 || (!strictly && now.0 == floor.0), "{what}");
        assert!(now.1 >= floor.1 && now.2 >= floor.2, "{what}: {now:?}");
        floor = now;
    };
    let (wal, _) = open(sim.clone());
    wal.ensure_min_epochs(4, 8);
    let receipts = [
        policy(3),
        revoke("m-1", None),
        page(1, None, "one"),
        page(2, None, "two"),
        page(3, None, "three"),
    ]
    .map(|op| wal.commit_op(op).unwrap());
    for r in &receipts {
        rise(
            "first commits",
            (r.lsn, r.policy_epoch, r.caller_grant_epoch),
            true,
        );
    }
    assert_eq!(wal.epochs(), (5, 9));
    drop(wal);
    for round in 0..3 {
        let coords = |wal: &WalEngine| (wal.durable_lsn(), wal.epochs().0, wal.epochs().1);
        let (wal, _) = open(sim.clone());
        checkpoint_and_scrub(&wal).unwrap();
        rise("scrub", coords(&wal), true);
        if round == 1 {
            sim.set_inject_eio(true);
            wal.commit_op(policy(4)).unwrap_err();
            sim.set_inject_eio(false);
            rise("failed commit", coords(&wal), false);
        }
        drop(wal);
        sim.crash_drop_unsynced();
        let (wal, rec) = open(sim.clone());
        let recovered = (rec.durable_lsn, rec.policy_epoch, rec.caller_grant_epoch);
        assert_eq!(recovered, coords(&wal));
        rise("reopen", recovered, false);
        let r = wal.commit_op(page(1, None, "next")).unwrap();
        rise(
            "next commit",
            (r.lsn, r.policy_epoch, r.caller_grant_epoch),
            true,
        );
    }
}

// C-016: sending a write again never applies it twice, also after its log segment is gone and
// the power failed while the segments were being removed.
#[test]
fn c016_a_retry_after_the_segment_is_gone_is_answered_not_applied() {
    for n in 0.. {
        let sim = Arc::new(SimDiskFs::new());
        let fs = FaultFs::new(sim.clone());
        let (wal, _) = try_open(fs.clone(), cfg(400)).unwrap();
        let first = page(1, Some("r-1"), "one");
        let pair = vec![page(2, Some("p-1"), "two"), page(3, Some("p-2"), "three")];
        assert_eq!(wal.commit_op(first.clone()).unwrap().lsn, Lsn(1));
        assert_eq!(wal.commit_ops_atomic(pair.clone()).unwrap().lsn, Lsn(3));
        for slot in 4..10 {
            wal.commit_op(page(slot, None, &"x".repeat(200))).unwrap();
        }
        assert!(wal.stats().3 > 4, "the log has rolled over");
        let calls = fs.power_off_at(n);
        let done = checkpoint_and_scrub(&wal).is_ok();
        drop(wal);
        sim.crash_drop_unsynced();
        let (wal, rec) = try_open(sim.clone(), cfg(400)).unwrap();
        let what = format!("power lost at call {n}");
        assert!(!done || !sim.exists(Path::new(SEG1)), "{what}");
        for (ops, lsn) in [(vec![first.clone()], 1), (pair, 3)] {
            let again = wal.commit_ops_atomic(ops).unwrap();
            assert!(again.idempotent_replay, "{what}");
            assert_eq!(again.lsn, Lsn(lsn), "{what}");
        }
        assert!(wal.commit_op(first).unwrap().idempotent_replay, "{what}");
        let other = wal.commit_op(page(1, Some("r-1"), "other")).unwrap_err();
        assert!(matches!(other, WalError::IdempotencyConflict(_)), "{other}");
        assert_eq!(wal.durable_lsn(), rec.durable_lsn, "{what}");
        for id in ["r-1", "p-1", "p-2"] {
            assert_eq!(status(&wal, id), WriteRequestStatus::Committed, "{what}");
        }
        if calls.load(Ordering::SeqCst) <= n {
            assert!(done);
            break;
        }
    }
}

// C-016: the same write sent by eight callers at once is applied once.
#[test]
fn c016_the_same_write_from_many_callers_is_applied_once() {
    for _ in 0..20 {
        let (wal, _) = open(Arc::new(SimDiskFs::new()));
        let start = std::sync::Barrier::new(8);
        let send = |atomic: bool| {
            start.wait();
            let op = page(1, Some("same"), "one");
            if atomic {
                wal.commit_ops_atomic(vec![op]).unwrap()
            } else {
                wal.commit_op(op).unwrap()
            }
        };
        let receipts: Vec<CommitReceipt> = std::thread::scope(|s| {
            let send = &send;
            let callers: Vec<_> = (0..8).map(|i| s.spawn(move || send(i % 4 == 0))).collect();
            callers.into_iter().map(|c| c.join().unwrap()).collect()
        });
        assert!(receipts.iter().all(|r| r.lsn == Lsn(1)));
        let applied = receipts.iter().filter(|r| !r.idempotent_replay).count();
        assert_eq!((applied, wal.durable_lsn()), (1, Lsn(1)));
    }
}
