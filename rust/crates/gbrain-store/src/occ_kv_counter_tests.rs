//! Writers of different pages that share a counter never wait on one another: the blind big-endian
//! add (`add_u64_be`, the vector generation), the blind add-or-remove (`add_i64_or_remove`, the
//! keyword pending count) and the counter admission (`counter_below`). An admission waits only
//! for a retried write that read the counter and holds its key.

use super::*;
use crate::commit_log::{self, CommitPosition, LogOp, LogSettings};
use crate::error::WRITE_CONFLICT;
use crate::kv::Kv;

const GEN: &[u8] = b"ygen";
const COUNT: &[u8] = b"ycount";

fn be(kv: &OccKv, key: &[u8]) -> Option<u64> {
    let read = kv.snapshot().unwrap();
    read.get(key)
        .unwrap()
        .map(|v| u64::from_be_bytes(v.as_slice().try_into().unwrap()))
}

fn locked(key: &[u8]) -> BTreeSet<Vec<u8>> {
    BTreeSet::from([key.to_vec()])
}

/// Two open writes of different pages each raise one big-endian counter: both commit, in either
/// order, and the counter rises by both.
#[test]
fn blind_big_endian_adds_of_two_writers_both_commit() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.put(GEN, &7u64.to_be_bytes()).unwrap();
    seed.commit().unwrap();
    let mut a = kv.begin_write().unwrap();
    let mut b = kv.begin_write().unwrap();
    a.put(b"ypage/a", b"a").unwrap();
    a.add_u64_be(GEN, 1).unwrap();
    b.put(b"ypage/b", b"b").unwrap();
    b.add_u64_be(GEN, 1).unwrap();
    b.add_u64_be(GEN, 2).unwrap();
    a.commit().unwrap();
    b.commit().unwrap();
    assert_eq!(be(&kv, GEN), Some(11));
    assert_eq!(kv.stats().snapshot().conflicts, 0);
}

/// A read of the counter is still a read: a writer that read it before another raised it is
/// refused, as any stale read is.
#[test]
fn a_read_of_a_big_endian_counter_still_conflicts() {
    let kv = crate::test_support::occ_kv();
    let mut a = kv.begin_write().unwrap();
    let mut b = kv.begin_write().unwrap();
    assert_eq!(a.get(GEN).unwrap(), None);
    a.add_u64_be(GEN, 1).unwrap();
    // Its own pending add over the snapshot value.
    assert_eq!(a.get(GEN).unwrap(), Some(1u64.to_be_bytes().to_vec()));
    b.add_u64_be(GEN, 1).unwrap();
    b.commit().unwrap();
    assert_eq!(a.commit().unwrap_err().code, WRITE_CONFLICT);
    assert_eq!(be(&kv, GEN), Some(1));
}

/// Mixing encodings on one key is refused; a put then an add sets the sum outright.
#[test]
fn a_big_endian_add_never_mixes_with_another_counter_encoding() {
    let kv = crate::test_support::occ_kv();
    let mut w = kv.begin_write().unwrap();
    w.add_u64_be(GEN, 1).unwrap();
    assert!(w.add_i64(GEN, 1).is_err());
    w.add_i64(COUNT, 1).unwrap();
    assert!(w.add_u64_be(COUNT, 1).is_err());
    w.put(b"yset", &5u64.to_be_bytes()).unwrap();
    w.add_u64_be(b"yset", 2).unwrap();
    w.commit().unwrap();
    assert_eq!(be(&kv, b"yset"), Some(7));
    assert_eq!(be(&kv, GEN), Some(1));
}

/// A store with the commit log on and `seed` committed before the log starts.
fn logged(seed: impl FnOnce(&mut dyn KvWrite)) -> Arc<OccKv> {
    let kv = Arc::new(crate::test_support::occ_kv());
    kv.set_commit_clock(Arc::new(crate::SystemEnv), None)
        .unwrap();
    let mut tx = kv.begin_write().unwrap();
    commit_log::write_activation(&mut *tx, CommitPosition::new(kv.version().unwrap() + 1, 0))
        .unwrap();
    seed(&mut *tx);
    tx.commit().unwrap();
    kv.enable_commit_log(LogSettings::default()).unwrap();
    kv
}

/// Commits `writes` as one group commit, in this order: an exclusive write holds the pipeline while
/// each joins the queue (bounded wait) before the next is sent, then lets them go together. Returns
/// the log record of each, in that order.
fn commit_in_one_batch(
    kv: &Arc<OccKv>,
    writes: Vec<Box<dyn KvWrite>>,
) -> Vec<commit_log::CommitRecord> {
    let hold = kv.begin_write_exclusive().unwrap();
    let mut commits = Vec::new();
    for (i, w) in writes.into_iter().enumerate() {
        commits.push(std::thread::spawn(move || w.commit_position()));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while kv.queued_commits() < i + 1 {
            assert!(
                std::time::Instant::now() < deadline,
                "the commits never queued"
            );
            std::thread::yield_now();
        }
        // The count goes up just before the send, under the sender's lock: taking the lock waits
        // until the send is done, so the next commit queues behind this one.
        drop(kv.shared.sender.lock().unwrap());
    }
    drop(hold);
    let positions: Vec<CommitPosition> = commits
        .into_iter()
        .map(|c| c.join().unwrap().unwrap())
        .collect();
    assert!(
        positions
            .windows(2)
            .all(|p| p[0].sequence == p[1].sequence && p[0] < p[1]),
        "one batch, distinct positions in queue order: {positions:?}"
    );
    let read = kv.snapshot().unwrap();
    let page = commit_log::read_commit_log(&*read, None, usize::MAX).unwrap();
    positions
        .iter()
        .map(|p| {
            page.records
                .iter()
                .find(|r| r.position == *p)
                .cloned()
                .unwrap_or_else(|| panic!("no record at {p:?}"))
        })
        .collect()
}

/// What `records` log for `key`, in order.
fn logged_ops(records: &[commit_log::CommitRecord], key: &[u8]) -> Vec<LogOp> {
    records
        .iter()
        .flat_map(|r| r.ops.iter())
        .filter(|(k, _)| k == key)
        .map(|(_, op)| op.clone())
        .collect()
}

/// `records` replayed in order on a fresh store that holds `seed`: the value of `key` there.
fn replayed(
    seed: impl FnOnce(&mut dyn KvWrite),
    records: &[commit_log::CommitRecord],
    key: &[u8],
) -> Option<Vec<u8>> {
    let fresh = crate::test_support::occ_kv();
    let mut tx = fresh.begin_write().unwrap();
    seed(&mut *tx);
    tx.commit().unwrap();
    for record in records {
        let mut tx = fresh.begin_write().unwrap();
        commit_log::apply_record(&mut *tx, record).unwrap();
        tx.commit().unwrap();
    }
    fresh.snapshot().unwrap().get(key).unwrap()
}

/// With the commit log on, two big-endian adds committed in one batch each log the value their own
/// add produced, at their own positions, so replaying the log gives the stored value without a new
/// op kind.
#[test]
fn the_commit_log_records_a_big_endian_add_as_the_value_it_set() {
    let seed = |w: &mut dyn KvWrite| w.put(GEN, &7u64.to_be_bytes()).unwrap();
    let kv = logged(seed);
    let mut a = kv.begin_write().unwrap();
    let mut b = kv.begin_write().unwrap();
    a.add_u64_be(GEN, 1).unwrap();
    b.add_u64_be(GEN, 3).unwrap();
    let batch = commit_in_one_batch(&kv, vec![a, b]);
    assert_eq!(
        logged_ops(&batch, GEN),
        vec![
            LogOp::Put(8u64.to_be_bytes().to_vec()),
            LogOp::Put(11u64.to_be_bytes().to_vec())
        ]
    );
    assert_eq!(be(&kv, GEN), Some(11));
    assert_eq!(
        replayed(seed, &batch, GEN),
        Some(11u64.to_be_bytes().to_vec())
    );
}

/// A retried write that read the counter holds its key (the keyword fold): an admission under the
/// cap waits until the holder commits, so the holder does not lose to the add again, and it does
/// not take the key, so it joins no line. Then it commits its add.
#[test]
fn an_admission_waits_for_a_key_a_retry_holds_and_the_holder_wins() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 4).unwrap();
    seed.commit().unwrap();
    let mut holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    assert_eq!(holder.counter_below(COUNT, 4).unwrap(), Some(4));
    let done = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|s| {
        let adder = s.spawn(|| {
            let mut w = kv.begin_write().unwrap();
            assert_eq!(w.counter_below(COUNT, 64).unwrap(), None);
            w.add_i64(COUNT, 1).unwrap();
            w.commit().unwrap();
            done.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(!done.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(kv.shared.locks.waiting(COUNT), 0);
        // The fold: the count back to zero, from the value the holder read.
        holder.put(COUNT, &0i64.to_le_bytes()).unwrap();
        holder.commit().unwrap();
        adder.join().unwrap();
    });
    assert_eq!(le(&kv, COUNT), Some(1));
    assert_eq!(kv.stats().snapshot().conflicts, 0);
}

/// A refusal that had to wait for a holder read a value the holder may have changed: it ends with
/// a conflict at once, so the retry reads again and holds the key.
#[test]
fn a_refusal_that_waited_for_a_holder_is_a_conflict() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 4).unwrap();
    seed.commit().unwrap();
    let holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    std::thread::scope(|s| {
        let refused = s.spawn(|| {
            let mut w = kv.begin_write().unwrap();
            w.counter_below(COUNT, 4).unwrap_err().code
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        drop(holder);
        assert_eq!(refused.join().unwrap(), WRITE_CONFLICT);
    });
    // With no holder, the same refusal is a plain read.
    let mut after = kv.begin_write().unwrap();
    assert_eq!(after.counter_below(COUNT, 4).unwrap(), Some(4));
}

/// The fold under contention: a retried write that read the count holds it while 16 writers hammer
/// the count with admissions and adds. The holder commits within 2 s, and no transaction is lost:
/// every add lands, and nothing conflicts.
#[test]
fn a_retried_fold_holding_the_count_is_not_starved_by_sixteen_adders() {
    const ADDERS: usize = 16;
    const EACH: usize = 25;
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 64).unwrap();
    seed.commit().unwrap();
    let mut holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    assert_eq!(holder.counter_below(COUNT, 64).unwrap(), Some(64));
    let started = std::sync::Barrier::new(ADDERS + 1);
    let lost = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|s| {
        for i in 0..ADDERS {
            let (kv, started, lost) = (&kv, &started, &lost);
            s.spawn(move || {
                started.wait();
                for k in 0..EACH {
                    let mut w = kv.begin_write().unwrap();
                    w.put(format!("ypage/{i}/{k}").as_bytes(), b"x").unwrap();
                    assert_eq!(w.counter_below(COUNT, i64::MAX).unwrap(), None);
                    w.add_i64(COUNT, 1).unwrap();
                    if w.commit().is_err() {
                        lost.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    }
                }
            });
        }
        started.wait();
        // Let the adders reach the count while the holder still holds it.
        std::thread::sleep(std::time::Duration::from_millis(50));
        let start = std::time::Instant::now();
        holder.put(COUNT, &0i64.to_le_bytes()).unwrap();
        let folded = holder.commit();
        let took = start.elapsed();
        assert!(folded.is_ok(), "the fold lost: {folded:?}");
        assert!(
            took < std::time::Duration::from_secs(2),
            "the fold took {took:?}"
        );
    });
    assert_eq!(lost.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(le(&kv, COUNT), Some((ADDERS * EACH) as i64));
    assert_eq!(kv.stats().snapshot().conflicts, 0);
}

/// A write whose wait guard already answers true (an optimistic transaction that another one waits
/// for) stops at a held key at once with `write_conflict`, as before the admission wait.
#[test]
fn a_guarded_admission_whose_guard_answers_true_stops_at_a_held_key_at_once() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    let holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    let mut w = kv.begin_write().unwrap();
    w.set_key_wait_guard(std::sync::Arc::new(|| true), None);
    let start = std::time::Instant::now();
    // A wait would end only at this deadline, 5 s on.
    let err =
        crate::call_context::with_deadline(Some(start + std::time::Duration::from_secs(5)), || {
            w.counter_below(COUNT, 64)
        })
        .unwrap_err();
    assert_eq!(err.code, WRITE_CONFLICT);
    assert!(start.elapsed() < std::time::Duration::from_secs(1));
    drop(holder);
}

/// A guarded admission waits while its guard answers false, and stops with `write_conflict` on the
/// key soon after the guard turns true, long before the holder ends or the deadline comes.
#[test]
fn a_guarded_admission_wait_stops_once_its_guard_turns_true() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    let holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    let flag = std::sync::Arc::new(AtomicBool::new(false));
    let mut w = kv.begin_write().unwrap();
    let seen = flag.clone();
    w.set_key_wait_guard(
        std::sync::Arc::new(move || seen.load(Ordering::SeqCst)),
        None,
    );
    let start = std::time::Instant::now();
    std::thread::scope(|sc| {
        sc.spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(200));
            flag.store(true, Ordering::SeqCst);
        });
        let err = crate::call_context::with_deadline(
            Some(start + std::time::Duration::from_secs(5)),
            || w.counter_below(COUNT, 64),
        )
        .unwrap_err();
        assert_eq!(err.code, WRITE_CONFLICT);
        assert_eq!(conflict_key(&err).as_deref(), Some(COUNT));
    });
    let took = start.elapsed();
    assert!(took >= std::time::Duration::from_millis(200), "{took:?}");
    assert!(took < std::time::Duration::from_secs(1), "{took:?}");
    drop(holder);
}

/// An admission that waits for a holder past the call's deadline ends `write_conflict` on the key
/// (the retry then queues for it under the same deadline), and leaves no one in the key's line.
#[test]
fn an_admission_wait_that_reaches_the_call_deadline_is_a_conflict() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    let holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    let mut w = kv.begin_write().unwrap();
    let start = std::time::Instant::now();
    let deadline = start + std::time::Duration::from_millis(50);
    let err = crate::call_context::with_deadline(Some(deadline), || w.counter_below(COUNT, 64))
        .unwrap_err();
    assert_eq!(err.code, WRITE_CONFLICT);
    assert_eq!(conflict_key(&err).as_deref(), Some(COUNT));
    assert!(std::time::Instant::now() >= deadline);
    assert_eq!(kv.shared.locks.waiting(COUNT), 0);
    drop(holder);
}

fn le(kv: &OccKv, key: &[u8]) -> Option<i64> {
    let read = kv.snapshot().unwrap();
    read.get(key)
        .unwrap()
        .map(|v| i64::from_le_bytes(v.as_slice().try_into().unwrap()))
}

/// Two open writes each take one off a count of 2 without reading it: both commit, and the second
/// removes the record (zero), as a read-then-delete would have.
#[test]
fn blind_add_or_remove_of_two_writers_both_commit_and_remove_at_zero() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 2).unwrap();
    seed.commit().unwrap();
    let mut a = kv.begin_write().unwrap();
    let mut b = kv.begin_write().unwrap();
    a.put(b"ypage/a", b"a").unwrap();
    a.add_i64_or_remove(COUNT, -1).unwrap();
    // A later admission in the same write counts the pending delta and reads nothing.
    assert_eq!(a.counter_below(COUNT, 64).unwrap(), None);
    b.put(b"ypage/b", b"b").unwrap();
    b.add_i64_or_remove(COUNT, -1).unwrap();
    a.commit().unwrap();
    assert_eq!(le(&kv, COUNT), Some(1));
    b.commit().unwrap();
    assert_eq!(le(&kv, COUNT), None);
    assert_eq!(kv.stats().snapshot().conflicts, 0);
    // An add after the removal in one write: the sum, as add after delete gives.
    let mut c = kv.begin_write().unwrap();
    c.add_i64(COUNT, 1).unwrap();
    c.add_i64_or_remove(COUNT, -1).unwrap();
    c.add_i64(COUNT, 1).unwrap();
    c.commit().unwrap();
    assert_eq!(le(&kv, COUNT), Some(1));
    let mut d = kv.begin_write().unwrap();
    d.add_u64_be(GEN, 1).unwrap();
    assert!(d.add_i64_or_remove(GEN, -1).is_err());
}

/// With the commit log on, two add-or-removes committed in one batch are logged as the put and the
/// delete each made, at their own positions, and replaying them gives the stored state.
#[test]
fn the_commit_log_records_an_add_or_remove_as_the_put_or_delete_it_made() {
    let seed = |w: &mut dyn KvWrite| w.add_i64(COUNT, 2).unwrap();
    let kv = logged(seed);
    let mut a = kv.begin_write().unwrap();
    let mut b = kv.begin_write().unwrap();
    a.add_i64_or_remove(COUNT, -1).unwrap();
    b.add_i64_or_remove(COUNT, -1).unwrap();
    let batch = commit_in_one_batch(&kv, vec![a, b]);
    assert_eq!(
        logged_ops(&batch, COUNT),
        vec![LogOp::Put(1i64.to_le_bytes().to_vec()), LogOp::Delete]
    );
    assert_eq!(le(&kv, COUNT), None);
    assert_eq!(replayed(seed, &batch, COUNT), None);
}
/// A key freed just as the deadline passed does not let a waiting admission go on after it: the
/// admission ends `write_conflict`, as a key wait in `acquire` does. The guard frees the key past
/// the deadline, during the wait.
#[test]
fn a_key_freed_after_the_deadline_does_not_let_the_admission_go_on() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    let holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    let (free_it, freed_rx) = mpsc::channel::<()>();
    let (freed, freed_ack) = mpsc::channel::<()>();
    let freed_ack = std::sync::Mutex::new(freed_ack);
    let free_it = std::sync::Mutex::new(free_it);
    let calls = std::sync::Arc::new(AtomicUsize::new(0));
    std::thread::scope(|sc| {
        let (kv, calls) = (&kv, calls.clone());
        let admission = sc.spawn(move || {
            // The deadline starts on this thread, just before the call, so the wait begins before
            // it whatever the load.
            let deadline = Instant::now() + Duration::from_millis(500);
            let mut w = kv.begin_write().unwrap();
            w.set_key_wait_guard(
                std::sync::Arc::new(move || {
                    // The first ask comes before the wait; the second during it.
                    if calls.fetch_add(1, Ordering::SeqCst) == 1 {
                        std::thread::sleep(
                            (deadline + Duration::from_millis(20))
                                .saturating_duration_since(Instant::now()),
                        );
                        let _ = free_it.lock().unwrap().send(());
                        let _ = freed_ack
                            .lock()
                            .unwrap()
                            .recv_timeout(Duration::from_secs(30));
                    }
                    false
                }),
                None,
            );
            crate::call_context::with_deadline(Some(deadline), || w.counter_below(COUNT, 64))
        });
        // Bounded: an admission that never asked a second time has ended already.
        let asked = freed_rx.recv_timeout(Duration::from_secs(30)).is_ok();
        drop(holder);
        let _ = freed.send(());
        let got = admission.join().unwrap();
        assert!(asked, "the wait never asked the guard during the wait");
        // The call's deadline is the only one, so the guarded wait ends `timeout`, not a conflict.
        assert_eq!(got.map_err(|e| e.code), Err(crate::error::TIMEOUT));
    });
}

/// An owner waiting in line for a key nobody holds any more (a handoff, before the waiter has
/// woken to take it) keeps the key busy: an admission waits for it as for a held key, here until
/// its deadline, instead of going on ahead of the line.
#[test]
fn an_admission_does_not_pass_a_waiter_in_line_for_a_free_key() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    // Owner 0 is never handed out (owners start at 1): a waiter that has not woken yet.
    {
        let mut table = kv.shared.locks.table.lock().unwrap();
        kv.shared.locks.join_line(&mut table, COUNT, 0);
    }
    let mut w = kv.begin_write().unwrap();
    let start = std::time::Instant::now();
    let got = crate::call_context::with_deadline(
        Some(start + std::time::Duration::from_millis(100)),
        || w.counter_below(COUNT, 64),
    );
    assert_eq!(got.map_err(|e| e.code), Err(WRITE_CONFLICT));
    assert!(start.elapsed() >= std::time::Duration::from_millis(90));
    {
        let mut table = kv.shared.locks.table.lock().unwrap();
        kv.shared.locks.leave_line(&mut table, COUNT, 0);
    }
    let mut after = kv.begin_write().unwrap();
    assert_eq!(after.counter_below(COUNT, 64).unwrap(), None);
}

/// A transaction whose wait guard already answers true does not wait, and does not go on ahead of
/// an owner waiting in line for a key nobody holds any more either: its admission ends
/// `write_conflict` at once, as at a held key.
#[test]
fn an_admission_that_gives_up_does_not_pass_a_waiter_in_line() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    {
        let mut table = kv.shared.locks.table.lock().unwrap();
        kv.shared.locks.join_line(&mut table, COUNT, 0);
    }
    let mut w = kv.begin_write().unwrap();
    w.set_key_wait_guard(std::sync::Arc::new(|| true), None);
    let got = w.counter_below(COUNT, 64);
    assert_eq!(got.map_err(|e| e.code), Err(WRITE_CONFLICT));
    {
        let mut table = kv.shared.locks.table.lock().unwrap();
        kv.shared.locks.leave_line(&mut table, COUNT, 0);
    }
    let mut after = kv.begin_write().unwrap();
    after.set_key_wait_guard(std::sync::Arc::new(|| true), None);
    assert_eq!(after.counter_below(COUNT, 64).unwrap(), None);
}

/// An admission after this write's own add-or-remove still waits for an owner in line for the key:
/// with the record removed at the floor, the decision needs the value, and reading it must not go
/// on ahead of the waiter either.
#[test]
fn an_admission_after_an_add_or_remove_does_not_pass_a_waiter_in_line() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    {
        let mut table = kv.shared.locks.table.lock().unwrap();
        kv.shared.locks.join_line(&mut table, COUNT, 0);
    }
    let mut w = kv.begin_write().unwrap();
    w.add_i64_or_remove(COUNT, -1).unwrap();
    let start = std::time::Instant::now();
    let got = crate::call_context::with_deadline(
        Some(start + std::time::Duration::from_millis(100)),
        || w.counter_below(COUNT, 0),
    );
    assert_eq!(got.map_err(|e| e.code), Err(WRITE_CONFLICT));
    {
        let mut table = kv.shared.locks.table.lock().unwrap();
        kv.shared.locks.leave_line(&mut table, COUNT, 0);
    }
    let mut after = kv.begin_write().unwrap();
    after.add_i64_or_remove(COUNT, -1).unwrap();
    assert_eq!(after.counter_below(COUNT, 0).unwrap(), Some(2));
}

/// A kept admission holds for the exact value its writes leave, not for a shifted bound: a writer
/// that saw 0, took one off and was admitted under 1 must not commit once another writer has set
/// the count to i64::MIN, where taking one off wraps to i64::MAX.
#[test]
fn a_kept_admission_fails_the_commit_when_its_own_add_wraps_on_the_latest_value() {
    let kv = crate::test_support::occ_kv();
    let mut a = kv.begin_write().unwrap();
    a.add_i64(COUNT, -1).unwrap();
    assert_eq!(a.counter_below(COUNT, 1).unwrap(), None);
    let mut b = kv.begin_write().unwrap();
    b.put(COUNT, &i64::MIN.to_le_bytes()).unwrap();
    b.commit().unwrap();
    let err = a.commit().unwrap_err();
    assert_eq!(err.code, WRITE_CONFLICT);
    assert_eq!(le(&kv, COUNT), Some(i64::MIN));
}

/// The deadline given with the wait guard (the transaction's) ends an admission wait as the call's
/// does: `write_conflict` on the key while the holder stays open.
#[test]
fn the_wait_guard_deadline_ends_an_admission_wait() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    let holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    // The admission runs on its own thread and is watched with a bound, so a deadline that is
    // ignored fails the test instead of hanging it; the holder is dropped before the join.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::scope(|sc| {
        let kv = &kv;
        let admission = sc.spawn(move || {
            let mut w = kv.begin_write().unwrap();
            let start = std::time::Instant::now();
            w.set_key_wait_guard(
                std::sync::Arc::new(|| false),
                Some(start + std::time::Duration::from_millis(100)),
            );
            let got = w.counter_below(COUNT, 64);
            let _ = tx.send(());
            got
        });
        let ended = rx.recv_timeout(std::time::Duration::from_secs(2));
        drop(holder);
        let got = admission.join().unwrap();
        assert!(ended.is_ok(), "the wait went on past the guard's deadline");
        let err = got.unwrap_err();
        assert_eq!(err.code, WRITE_CONFLICT);
        assert_eq!(conflict_key(&err).as_deref(), Some(COUNT));
    });
}

fn seed_counter(kv: &OccKv, start: Option<i64>) {
    let mut seed = kv.begin_write().unwrap();
    match start {
        Some(v) => seed.put(COUNT, &v.to_le_bytes()).unwrap(),
        None => seed.delete(COUNT).unwrap(),
    }
    seed.commit().unwrap();
}

/// One writer's adds and add-or-removes of one counter, combined into one pending operation, leave
/// what the calls leave one after the other: an add after an add-or-remove that took the counter to
/// zero or below starts from the removed record (1, then -2, then +1 leaves 1, not a removed
/// record). Every sequence of up to three calls on every start, the ends of the range included
/// (adds wrap), for the writer's own read, its admission at every cap and the committed value.
#[test]
fn combined_counter_calls_match_the_calls_one_after_the_other() {
    use crate::test_support::{CounterCall, counter_reference};
    let mut sequences: Vec<Vec<CounterCall>> = CounterCall::ALL.iter().map(|c| vec![*c]).collect();
    for _ in 0..2 {
        let longer: Vec<Vec<CounterCall>> = sequences
            .iter()
            .filter(|s| s.len() == sequences.last().unwrap().len())
            .flat_map(|s| {
                CounterCall::ALL.iter().map(move |c| {
                    let mut s = s.clone();
                    s.push(*c);
                    s
                })
            })
            .collect();
        sequences.extend(longer);
    }
    let kv = crate::test_support::occ_kv();
    // The example: 1, then -2 (the record goes), then +1 leaves 1.
    seed_counter(&kv, Some(1));
    let mut w = kv.begin_write().unwrap();
    w.add_i64_or_remove(COUNT, -2).unwrap();
    w.add_i64(COUNT, 1).unwrap();
    w.commit().unwrap();
    assert_eq!(le(&kv, COUNT), Some(1), "1, then -2, then +1");
    let starts = [
        None,
        Some(-1),
        Some(0),
        Some(1),
        Some(2),
        Some(i64::MAX),
        Some(i64::MIN),
    ];
    for start in starts {
        for calls in &sequences {
            let want = counter_reference(start, calls);
            let seen = want.unwrap_or(0);
            for cap in [1, 2, i64::MAX - 1, i64::MAX, i64::MIN] {
                seed_counter(&kv, start);
                let mut w = kv.begin_write().unwrap();
                for call in calls {
                    call.run(&mut *w, COUNT).unwrap();
                }
                let admitted = w.counter_below(COUNT, cap).unwrap();
                assert_eq!(
                    admitted,
                    (seen >= cap).then_some(seen),
                    "start {start:?}, calls {calls:?}, cap {cap}"
                );
            }
            seed_counter(&kv, start);
            let mut w = kv.begin_write().unwrap();
            for call in calls {
                call.run(&mut *w, COUNT).unwrap();
            }
            let read = w
                .get(COUNT)
                .unwrap()
                .map(|v| i64::from_le_bytes(v.try_into().unwrap()));
            assert_eq!(read, want, "read: start {start:?}, calls {calls:?}");
            w.commit().unwrap();
            assert_eq!(
                le(&kv, COUNT),
                want,
                "commit: start {start:?}, calls {calls:?}"
            );
        }
    }
}

/// A retry never takes a key after its deadline, even a key that is free by then: it ends
/// `timeout` (reason `key_wait`) and holds nothing, as a wait for a held key does.
#[test]
fn a_free_key_is_not_taken_after_the_deadline() {
    let kv = crate::test_support::occ_kv();
    let past = std::time::Instant::now();
    let err = kv
        .begin_write_locked_until(&locked(COUNT), Some(past))
        .err()
        .expect("a key was taken after the deadline");
    assert_eq!(err.code, crate::error::TIMEOUT);
    assert!(!kv.shared.locks.busy_key(COUNT));
}

/// A multi-user brain on `kv`, which the test keeps so it can reach the key locks.
fn mu_store_on(kv: &std::sync::Arc<OccKv>) -> crate::Store {
    crate::Store::open_kv(
        kv.clone(),
        std::sync::Arc::new(crate::env::SystemEnv),
        crate::OpenOptions {
            multiuser: true,
            ..crate::OpenOptions::default()
        },
    )
    .unwrap()
}

/// A write whose admission wait reached the call's deadline commits nothing, even when the holder
/// ends after the deadline and before the retry queues for the key: the retry does not run.
#[test]
fn a_write_whose_admission_wait_reached_the_deadline_commits_nothing_when_the_key_frees() {
    let kv = std::sync::Arc::new(crate::test_support::occ_kv());
    let s = mu_store_on(&kv);
    s.write(|w| w.add_i64(COUNT, 3)).unwrap();
    let mut holder = Some(kv.begin_write_locked(&locked(COUNT)).unwrap());
    let mut runs = 0;
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(50);
    let got = crate::call_context::with_deadline(Some(deadline), || {
        s.write(|w| {
            runs += 1;
            let admitted = w.counter_below(COUNT, 64);
            // The holder ends past the deadline, before the retry queues for the key.
            holder.take();
            admitted?;
            w.put(b"ypage/late", b"late")
        })
    });
    assert_eq!(got.map_err(|e| e.code), Err(crate::error::TIMEOUT));
    assert_eq!(runs, 1, "the write ran again after its deadline");
    assert_eq!(kv.snapshot().unwrap().get(b"ypage/late").unwrap(), None);
    assert_eq!(le(&kv, COUNT), Some(3));
}

/// An admission in a transaction whose layer holds the counter key in another encoding (here a
/// raise) decides on the value with the layers applied, but still waits for an owner in line for
/// the key first, here until its deadline, instead of reading ahead of the line.
#[test]
fn a_transaction_admission_over_another_encoding_does_not_pass_a_waiter_in_line() {
    let kv = std::sync::Arc::new(crate::test_support::occ_kv());
    let s = mu_store_on(&kv);
    s.write(|w| w.add_i64(COUNT, 3)).unwrap();
    {
        let mut table = kv.shared.locks.table.lock().unwrap();
        kv.shared.locks.join_line(&mut table, COUNT, 0);
    }
    let t = s
        .begin_bound(crate::transactions::TxnOptions {
            mode: crate::transactions::TxnMode::Optimistic,
            ..crate::transactions::TxnOptions::default()
        })
        .unwrap();
    let start = std::time::Instant::now();
    let got = crate::call_context::with_deadline(
        Some(start + std::time::Duration::from_millis(100)),
        || {
            t.write(|w| {
                w.raise_counter(COUNT, 0)?;
                w.counter_below(COUNT, 64)
            })
        },
    );
    // The call's deadline is the only one, so the optimistic transaction's wait ends `timeout`.
    assert_eq!(got.map_err(|e| e.code), Err(crate::error::TIMEOUT));
    assert!(start.elapsed() >= std::time::Duration::from_millis(90));
    {
        let mut table = kv.shared.locks.table.lock().unwrap();
        kv.shared.locks.leave_line(&mut table, COUNT, 0);
    }
}

/// A refusal over another encoding at the key (this write's own raise) that had to wait for a
/// holder read a value the holder may have changed: it ends with a conflict, as any refusal that
/// waited does.
#[test]
fn a_refusal_over_another_encoding_that_waited_for_a_holder_is_a_conflict() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 100).unwrap();
    seed.commit().unwrap();
    let mut holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    let mut w = kv.begin_write().unwrap();
    w.raise_counter(COUNT, 0).unwrap();
    std::thread::scope(|sc| {
        let kv = &kv;
        sc.spawn(move || {
            // The holder commits only once the admission is in its wait, so the admission cannot
            // start after the key is free and refuse from its snapshot without waiting.
            let start = std::time::Instant::now();
            while kv.waits_started() == 0 && start.elapsed() < std::time::Duration::from_secs(5) {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            holder.put(COUNT, &5i64.to_le_bytes()).unwrap();
            holder.commit().unwrap();
        });
        let got = w.counter_below(COUNT, 64);
        assert_eq!(got.map_err(|e| e.code), Err(WRITE_CONFLICT));
    });
}

/// A retry checks its deadline when it takes each key, under the table lock: a retry that reached
/// the table only after its deadline (here the table stays locked past it) takes no key, even a
/// free one.
#[test]
fn a_retry_that_reaches_a_free_key_after_its_deadline_does_not_take_it() {
    let kv = crate::test_support::occ_kv();
    let table = kv.shared.locks.table.lock().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let got = std::thread::scope(|sc| {
        let kv = &kv;
        let retry = sc.spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(50);
            // Published just before the retry reaches the table, so the table stays locked
            // until well past the deadline the retry runs under, however late it started.
            tx.send(deadline).unwrap();
            kv.begin_write_locked_until(&locked(COUNT), Some(deadline))
                .err()
                .map(|e| e.code)
        });
        let deadline = rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        std::thread::sleep(
            (deadline + std::time::Duration::from_millis(100))
                .saturating_duration_since(std::time::Instant::now()),
        );
        drop(table);
        retry.join().unwrap()
    });
    assert_eq!(got, Some(crate::error::TIMEOUT));
    assert!(!kv.shared.locks.busy_key(COUNT));
}

/// An admission held up on the key table past its deadline does not go on when it finally gets
/// the table and finds the key free: the holder released it only after the deadline (here the
/// test stands in for the holder, under the table lock).
#[test]
fn an_admission_that_reaches_the_table_after_its_deadline_does_not_go_on() {
    let kv = crate::test_support::occ_kv();
    let locks = &kv.shared.locks;
    let mut table = locks.table.lock().unwrap();
    table.held.insert(COUNT.to_vec(), u64::MAX);
    locks
        .count
        .fetch_add(1, std::sync::atomic::Ordering::Release);
    locks
        .busy
        .fetch_add(1, std::sync::atomic::Ordering::Release);
    let (tx, rx) = std::sync::mpsc::channel();
    let got = std::thread::scope(|sc| {
        let admission = sc.spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(50);
            tx.send(deadline).unwrap();
            locks
                .wait_free(COUNT, Some(deadline), None)
                .map_err(|e| e.code)
        });
        let deadline = rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        std::thread::sleep(
            (deadline + std::time::Duration::from_millis(100))
                .saturating_duration_since(std::time::Instant::now()),
        );
        table.held.remove(COUNT);
        locks
            .count
            .fetch_sub(1, std::sync::atomic::Ordering::Release);
        locks
            .busy
            .fetch_sub(1, std::sync::atomic::Ordering::Release);
        drop(table);
        admission.join().unwrap()
    });
    assert_eq!(got, Err(crate::error::TIMEOUT));
}

/// Many add-or-removes of one counter in one writer, or in one transaction over several
/// statements, keep composition linear: each call extends the pending operation instead of
/// copying its whole history (a bulk rebuild drops one pending record per document).
#[test]
fn many_counter_calls_in_one_writer_do_not_copy_the_history_each_time() {
    use crate::counter_op::STEPS_COPIED;
    let kv = std::sync::Arc::new(crate::test_support::occ_kv());
    let mut w = kv.begin_write().unwrap();
    STEPS_COPIED.with(|c| c.set(0));
    for _ in 0..1000 {
        w.add_i64_or_remove(COUNT, -1).unwrap();
        w.add_i64(COUNT, 2).unwrap();
    }
    let copied = STEPS_COPIED.with(|c| c.get());
    assert!(
        copied < 10_000,
        "a writer copied {copied} steps for 2000 calls"
    );
    w.commit().unwrap();
    assert_eq!(le(&kv, COUNT), Some(1001));

    seed_counter(&kv, None);
    let s = mu_store_on(&kv);
    let t = s
        .begin_bound(crate::transactions::TxnOptions {
            mode: crate::transactions::TxnMode::Optimistic,
            ..crate::transactions::TxnOptions::default()
        })
        .unwrap();
    STEPS_COPIED.with(|c| c.set(0));
    t.write(|w| {
        for _ in 0..1000 {
            w.add_i64_or_remove(COUNT, -1)?;
            w.add_i64(COUNT, 2)?;
        }
        Ok(())
    })
    .unwrap();
    for _ in 0..100 {
        t.write(|w| {
            w.add_i64_or_remove(COUNT, -1)?;
            w.add_i64(COUNT, 2)
        })
        .unwrap();
    }
    let copied = STEPS_COPIED.with(|c| c.get());
    assert!(
        copied < 20_000,
        "a transaction copied {copied} steps for 2200 calls"
    );
    t.commit_transaction().unwrap();
    assert_eq!(le(&kv, COUNT), Some(1101));
}

/// The give-up path checks the deadline too: an admission whose wait guard already answers true
/// and that reaches the key table only after its deadline (another key is busy, so it must look)
/// does not go on, even though its own key is free.
#[test]
fn a_guarded_admission_that_reaches_the_table_after_its_deadline_does_not_go_on() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    let other = kv.begin_write_locked(&locked(b"another key")).unwrap();
    let table = kv.shared.locks.table.lock().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let got = std::thread::scope(|sc| {
        let kv = &kv;
        let admission = sc.spawn(move || {
            let mut w = kv.begin_write().unwrap();
            w.set_key_wait_guard(std::sync::Arc::new(|| true), None);
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(50);
            tx.send(deadline).unwrap();
            crate::call_context::with_deadline(Some(deadline), || w.counter_below(COUNT, 64))
                .map_err(|e| e.code)
        });
        let deadline = rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        std::thread::sleep(
            (deadline + std::time::Duration::from_millis(100))
                .saturating_duration_since(std::time::Instant::now()),
        );
        drop(table);
        admission.join().unwrap()
    });
    drop(other);
    assert_eq!(got, Err(crate::error::TIMEOUT));
}

/// In an optimistic transaction (it has a wait guard) an admission wait that ends at the call's
/// own deadline, earlier than the transaction's or with none, ends `timeout`, not
/// `write_conflict`: a conflict would run the transaction again, and the rerun would queue for the
/// key under the transaction's deadline only, waiting past the statement's.
#[test]
fn a_guarded_admission_wait_that_reaches_the_call_deadline_first_ends_timeout() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    let holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    for txn_deadline in [None, Some(std::time::Duration::from_secs(30))] {
        let (tx, rx) = std::sync::mpsc::channel();
        let got = std::thread::scope(|sc| {
            let kv = &kv;
            let admission = sc.spawn(move || {
                let mut w = kv.begin_write().unwrap();
                let now = std::time::Instant::now();
                w.set_key_wait_guard(std::sync::Arc::new(|| false), txn_deadline.map(|d| now + d));
                let call = now + std::time::Duration::from_millis(100);
                let got =
                    crate::call_context::with_deadline(Some(call), || w.counter_below(COUNT, 64));
                let _ = tx.send(());
                got.map_err(|e| e.code)
            });
            let ended = rx.recv_timeout(std::time::Duration::from_secs(5));
            assert!(ended.is_ok(), "the wait went on past the call's deadline");
            admission.join().unwrap()
        });
        assert_eq!(
            got,
            Err(crate::error::TIMEOUT),
            "transaction deadline {txn_deadline:?}"
        );
    }
    drop(holder);
}

/// A give-up guard that turns true only after the call's deadline has passed (the guard itself was
/// slow) does not turn the expired wait into a conflict: the transaction would run again and queue
/// for the key past the statement's deadline. The wait ends `timeout`.
#[test]
fn a_give_up_that_comes_after_the_call_deadline_ends_timeout() {
    let kv = crate::test_support::occ_kv();
    let mut seed = kv.begin_write().unwrap();
    seed.add_i64(COUNT, 3).unwrap();
    seed.commit().unwrap();
    let holder = kv.begin_write_locked(&locked(COUNT)).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let got = std::thread::scope(|sc| {
        let kv = &kv;
        let admission = sc.spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(100);
            let asks = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let mut w = kv.begin_write().unwrap();
            w.set_key_wait_guard(
                std::sync::Arc::new(move || {
                    // The first ask comes before the wait and answers false; the next one, during
                    // the wait, holds on until past the deadline and then answers true.
                    if asks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                        return false;
                    }
                    std::thread::sleep(
                        (deadline + std::time::Duration::from_millis(50))
                            .saturating_duration_since(std::time::Instant::now()),
                    );
                    true
                }),
                None,
            );
            let got =
                crate::call_context::with_deadline(Some(deadline), || w.counter_below(COUNT, 64));
            let _ = tx.send(());
            got.map_err(|e| e.code)
        });
        let ended = rx.recv_timeout(std::time::Duration::from_secs(5));
        assert!(ended.is_ok(), "the wait went on past the call's deadline");
        admission.join().unwrap()
    });
    drop(holder);
    assert_eq!(got, Err(crate::error::TIMEOUT));
}
