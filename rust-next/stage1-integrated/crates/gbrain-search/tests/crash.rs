mod common;

use common::{Done, Random, Recorder, Temp, all_bytes, every, find, plain};
use gbrain_search::files::{Step, Watch};
use gbrain_search::quantize::{Code, Rotation, to_f16};
use gbrain_search::{Indexes, Origin, words};
use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

const DIMS: usize = 64;
const COLUMNS: &[(&str, usize)] = &[("chunks", DIMS)];

#[derive(Clone)]
struct Version {
    lsn: u64,
    text: Vec<String>,
    vectors: Vec<Vec<f32>>,
}

impl Version {
    fn new(r: &mut Random, page: u32, lsn: u64) -> Self {
        let chunks = 1 + r.below(3);
        let text = (0..chunks).map(|_| format!("only{page}v{lsn} shared{} shared{} everywhere", r.below(9), r.below(300))).collect();
        Self { lsn, text, vectors: (0..chunks).map(|_| r.vector(DIMS)).collect() }
    }

    fn put(&self, index: &Indexes, page: u32) -> io::Result<()> {
        index.put_text(page, self.lsn, &self.text.iter().enumerate().map(|(i, t)| (i as u32, t.as_str())).collect::<Vec<_>>())?;
        index.put_vectors("chunks", page, self.lsn, &plain(&self.vectors.iter().enumerate().map(|(i, v)| (i as u32, v.as_slice())).collect::<Vec<_>>()))
    }

    fn is_in(&self, index: &Indexes, page: u32) -> bool {
        let want = Some((self.lsn, self.text.len()));
        index.text().version(page) == want && index.column("chunks").unwrap().version(page) == want
    }

    /// What a file would hold if any of this version were in it: the hash of its own word, and its vectors.
    fn traces(&self, turn: &Rotation) -> Vec<Vec<u8>> {
        let mut out = vec![words::count(self.text[0].split(' ').next().unwrap()).1[0].0.to_le_bytes().to_vec()];
        out.extend(self.vectors.iter().map(|v| turn.unit(v).unwrap()[..16].iter().flat_map(|x| to_f16(*x).to_le_bytes()).collect()));
        out
    }

    fn check_found(&self, index: &Indexes, page: u32) {
        let hits = index.search_text(&format!("only{page}v{}", self.lsn), every(), 9).unwrap().hits;
        assert!(hits.len() == self.text.len() && hits.iter().all(|h| h.page == page && h.text_lsn == self.lsn));
        let within = [page].into_iter().collect();
        for (i, v) in self.vectors.iter().enumerate() {
            let hit = index.search_vectors("chunks", v, &within, 1).unwrap().hits[0];
            assert!(hit.number == i as u32 && hit.text_lsn == self.lsn && hit.score > 0.999);
        }
    }
}

#[derive(Clone)]
enum Op {
    Put(u32, Version),
    Flush,
    Purge(Vec<u32>),
}

impl Op {
    fn run(&self, index: &Indexes) -> io::Result<()> {
        match self {
            Op::Put(page, version) => version.put(index, *page),
            Op::Flush => index.flush(),
            Op::Purge(pages) => index.purge(pages),
        }
    }
}

fn script(seed: u64, first: u32, then: usize) -> Vec<Op> {
    let mut r = Random(seed);
    let mut lsn = 0;
    let mut next = || {
        lsn += 1;
        lsn
    };
    let mut ops: Vec<Op> = (0..first).map(|p| Op::Put(p, Version::new(&mut r, p, next()))).collect();
    ops.push(Op::Flush);
    for _ in 0..then {
        let page = r.below(first as usize + 50) as u32;
        ops.push(match r.below(20) {
            0..15 => Op::Put(page, Version::new(&mut r, page, next())),
            15..18 => Op::Flush,
            _ => Op::Purge(vec![page, r.below(first as usize) as u32]),
        });
    }
    ops
}

#[derive(Default)]
struct Expected {
    now: BTreeMap<u32, Version>,
    flushed: BTreeMap<u32, u64>,
    purged: BTreeMap<u32, Vec<Version>>,
    all: BTreeMap<u32, Vec<Version>>,
}

impl Expected {
    fn apply(&mut self, op: &Op) {
        match op {
            Op::Put(page, version) => {
                self.now.insert(*page, version.clone());
                self.all.entry(*page).or_default().push(version.clone());
            }
            Op::Flush => self.flushed = self.now.iter().map(|(p, v)| (*p, v.lsn)).collect(),
            Op::Purge(pages) => {
                for page in pages {
                    self.now.remove(page);
                    self.flushed.remove(page);
                    self.purged.entry(*page).or_default().extend(self.all.remove(page).unwrap_or_default());
                }
            }
        }
    }

    fn check_purged(&self, dir: &Path, turn: &Rotation) {
        let versions = self.purged.iter().flat_map(|(page, versions)| versions.iter().map(move |v| (page, v)));
        let (from, traces): (Vec<_>, Vec<_>) = versions.flat_map(|(page, v)| v.traces(turn).into_iter().enumerate().map(move |(i, t)| ((page, v.lsn, i), t))).unzip();
        let left = find(&all_bytes(dir), &traces).map(|i| from[i]);
        assert!(left.is_none(), "a purge left something behind (page, version, trace): {left:?}");
    }

    /// What the engine does at start: compare every page, put what differs, purge what shouldn't be there.
    fn repair(&self, index: &Indexes) {
        let known: BTreeSet<u32> = index.text().pages().iter().chain(index.column("chunks").unwrap().pages().iter()).collect();
        let extra: Vec<u32> = known.into_iter().filter(|p| !self.now.contains_key(p)).collect();
        index.purge(&extra).unwrap();
        self.now.iter().filter(|(p, v)| !v.is_in(index, **p)).for_each(|(p, v)| v.put(index, *p).unwrap());
        index.checked().unwrap();
    }

    fn check_all(&self, index: &Indexes, r: &mut Random) {
        assert!(index.text().whole() && index.column("chunks").unwrap().whole());
        assert_eq!(index.text().pages(), self.now.keys().copied().collect());
        assert_eq!(index.column("chunks").unwrap().pages(), self.now.keys().copied().collect());
        assert!(self.now.iter().all(|(p, v)| v.is_in(index, *p)));
        for _ in 0..20 {
            let (page, version) = self.now.iter().nth(r.below(self.now.len())).unwrap();
            version.check_found(index, *page);
            for old in self.all[page].iter().filter(|v| v.lsn != version.lsn) {
                assert!(index.search_text(&format!("only{page}v{}", old.lsn), every(), 9).unwrap().hits.is_empty());
            }
        }
        let chunks: usize = self.now.values().map(|v| v.text.len()).sum();
        assert_eq!(index.search_text("everywhere", every(), 100_000).unwrap().hits.len(), chunks);
    }
}

fn check_cut(ops: &[Op], ends: &[usize], count: usize, dir: &Path, r: &mut Random) {
    let turn = Rotation::new(DIMS);
    let done = ends.partition_point(|e| *e <= count);
    let mut expected = Expected::default();
    ops[..done].iter().for_each(|op| expected.apply(op));
    expected.check_purged(dir, &turn);

    let index = Indexes::open(dir, 1, COLUMNS).unwrap();
    assert!(index.text().whole() && index.column("chunks").unwrap().whole(), "a power cut isn't damage");
    let purging: &[u32] = if let Some(Op::Purge(pages)) = ops.get(done) { pages } else { &[] };
    // A page that was put again since the flush may be missing: the log has it.
    for (page, _) in expected.flushed.iter().filter(|(p, lsn)| !purging.contains(p) && expected.now[p].lsn == **lsn) {
        let has = [index.text().version(*page), index.column("chunks").unwrap().version(*page)];
        assert!(expected.now[page].is_in(&index, *page), "page {page} was flushed, step {count} left {has:?}");
    }
    // The page whose put was cut short counts as saved: the log had it first.
    if let Some(op) = ops.get(done) {
        expected.apply(op);
        if let Op::Purge(pages) = op {
            index.purge(pages).unwrap();
            expected.check_purged(dir, &turn);
        }
    }
    assert!(!index.search_text("everywhere", every(), 1).unwrap().complete);
    expected.repair(&index);
    assert!(index.search_text("everywhere", every(), 1).unwrap().complete);
    expected.check_all(&index, r);
    index.flush().unwrap();
    drop(index);
    let index = Indexes::open(dir, 1, COLUMNS).unwrap();
    expected.check_all(&index, r);
    expected.check_purged(dir, &turn);
}

#[test]
fn a_power_cut_at_any_step_loses_nothing_flushed_and_brings_nothing_back() {
    for (seed, first, then, every) in [(2, 12, 120, 1), (3, 12, 120, 1), (4, 60, 250, 3)] {
        let (temp, recorder) = (Temp::new(), Arc::new(Recorder::default()));
        let ops = script(seed, first, then);
        let index = Indexes::open_watched(&temp.0, 1, COLUMNS, Some(recorder.watch())).unwrap();
        let start = recorder.count();
        let ends: Vec<usize> = ops
            .iter()
            .map(|op| {
                op.run(&index).unwrap();
                recorder.count()
            })
            .collect();
        drop(index);
        // Puts only write vectors, all alike: start in the last of them.
        let start = start.max(ends[first as usize - 1].saturating_sub(10));
        let mut r = Random(seed);
        for count in (start..=recorder.count()).step_by(every) {
            let cut = Temp::new();
            recorder.cut(&temp.0, count, r.next(), &cut.0);
            check_cut(&ops, &ends, count, &cut.0, &mut r);
        }
    }
}

/// Fails the step numbered `at`, and after it as many as `more` says.
fn failing(at: usize, more: usize) -> (Watch, Arc<AtomicUsize>) {
    let seen = Arc::new(AtomicUsize::new(0));
    let count = seen.clone();
    let watch: Watch = Arc::new(move |_, _: &Step| {
        let n = count.fetch_add(1, SeqCst);
        if (at..=at + more).contains(&n) { Err(io::Error::other("the disk is full")) } else { Ok(()) }
    });
    (watch, seen)
}

#[test]
fn a_failed_step_is_reported_and_a_retry_or_restart_puts_it_right() {
    let ops = script(9, 20, 60);
    let total = {
        let temp = Temp::new();
        let (watch, seen) = failing(usize::MAX - 9, 0);
        let index = Indexes::open_watched(&temp.0, 1, COLUMNS, Some(watch)).unwrap();
        ops.iter().for_each(|op| op.run(&index).unwrap());
        seen.load(SeqCst)
    };
    let turn = Rotation::new(DIMS);
    let mut r = Random(1);
    for at in 0..total {
        let temp = Temp::new();
        let (watch, seen) = failing(at, at % 3);
        let Ok(mut index) = Indexes::open_watched(&temp.0, 1, COLUMNS, Some(watch.clone())) else {
            assert!(Indexes::open(&temp.0, 1, COLUMNS).is_ok());
            continue;
        };
        let mut expected = Expected::default();
        for op in &ops {
            expected.apply(op);
            for attempt in 0.. {
                if op.run(&index).is_ok() {
                    break;
                }
                assert!(seen.load(SeqCst) > at && attempt < 9);
                // An index that can't tell what the disk holds refuses until it is opened again.
                if attempt > 4 {
                    drop(index);
                    index = Indexes::open(&temp.0, 1, COLUMNS).unwrap();
                    expected.repair(&index);
                }
            }
            if !matches!(op, Op::Put(..)) {
                expected.check_purged(&temp.0, &turn);
            }
        }
        assert!(seen.load(SeqCst) > at);
        expected.check_all(&index, &mut r);
        index.flush().unwrap();
        drop(index);
        expected.check_all(&Indexes::open(&temp.0, 1, COLUMNS).unwrap(), &mut r);
    }
}

/// A purge that lists its new files, loses power, and is called again after the start: its old file has to be gone for good by then.
#[test]
fn a_purge_called_again_after_a_power_cut_leaves_nothing_to_a_second_one() {
    let (temp, recorder) = (Temp::new(), Arc::new(Recorder::default()));
    let index = Indexes::open_watched(&temp.0, 1, COLUMNS, Some(recorder.watch())).unwrap();
    index.put_text(1, 1, &[(0, "keep")]).unwrap();
    index.put_text(2, 1, &[(0, "secret")]).unwrap();
    index.flush().unwrap();
    let before = recorder.count();
    index.purge(&[2]).unwrap();
    let last = recorder.count();
    drop(index);
    let mut left = 0;
    for count in before..=last {
        let cut = Temp::new();
        recorder.cut(&temp.0, count, 1, &cut.0);
        let again = Arc::new(Recorder::default());
        Indexes::open_watched(&cut.0, 1, COLUMNS, Some(again.watch())).unwrap().purge(&[2]).unwrap();
        let steps = again.steps.lock().unwrap();
        let removed = steps.iter().rposition(|(p, d)| matches!(d, Done::Remove) && p.file_name().unwrap().to_string_lossy().starts_with("words-"));
        if let Some(at) = removed {
            left += 1;
            assert!(steps[at..].iter().any(|(p, d)| matches!(d, Done::SyncDir) && p.ends_with("text/")), "step {count}");
        }
    }
    assert!(left > 0);
}

/// The process dies in a purge, or the disk fails a sync. After the start the caller purges again, and then the power fails. Until a sync, zeros
/// can be all that the system shows of a vector that is still on the disk.
#[test]
fn a_purge_repeated_after_a_start_outlasts_a_power_cut() {
    let v = Random(5).vector(DIMS);
    let unit = Rotation::new(DIMS).unit(&v).unwrap();
    let traces = [unit[..16].iter().flat_map(|x| to_f16(*x).to_le_bytes()).collect(), Code::new(&unit).pieces[0][0].to_le_bytes().to_vec()];
    for (flushed, lost) in [(true, false), (false, false), (true, true), (false, true)] {
        let mut stopped = 0;
        for stop in 0.. {
            let (temp, recorder) = (Temp::new(), Arc::new(Recorder::default()));
            let left = Arc::new(AtomicUsize::new(usize::MAX));
            let watch: Watch = {
                let (recorder, watch, left) = (recorder.clone(), recorder.watch(), left.clone());
                Arc::new(move |path, step| {
                    if left.load(SeqCst) == 0 {
                        // Where a sync fails, the system may drop the writes and still show them.
                        if lost && matches!(step, Step::Sync) {
                            let mut steps = recorder.steps.lock().unwrap();
                            let synced = steps.iter().rposition(|(p, d)| p == path && matches!(d, Done::Sync)).unwrap_or(0);
                            let mut at = 0;
                            steps.retain(|(p, d)| {
                                at += 1;
                                at <= synced || p != path || !matches!(d, Done::Write { .. })
                            });
                        }
                        return Err(io::Error::other("stopped"));
                    }
                    left.fetch_sub(1, SeqCst);
                    watch(path, step)
                })
            };
            let index = Indexes::open_watched(&temp.0, 1, COLUMNS, Some(watch)).unwrap();
            index.put_vectors("chunks", 2, 1, &plain(&[(0, &v)])).unwrap();
            if flushed {
                index.flush().unwrap();
            } else {
                // The system wrote the vector to the disk by itself.
                recorder.steps.lock().unwrap().push((temp.0.join("vectors-chunks/vectors"), Done::Sync));
            }
            left.store(stop, SeqCst);
            if index.purge(&[2]).is_ok() {
                break;
            }
            stopped += 1;
            drop(index);
            Indexes::open_watched(&temp.0, 1, COLUMNS, Some(recorder.watch())).unwrap().purge(&[2]).unwrap();
            for seed in 0..8 {
                let cut = Temp::new();
                recorder.cut(&temp.0, recorder.count(), seed, &cut.0);
                assert_eq!(find(&all_bytes(&cut.0), &traces), None, "flushed {flushed}, lost {lost}, stopped at {stop}");
                assert!(Indexes::open(&cut.0, 1, COLUMNS).unwrap().column("chunks").unwrap().version(2).is_none());
            }
        }
        assert!(stopped >= 4, "{stopped}");
    }
}

/// The process dies while it saves a page's new version. The next one must not take away the old version before the new one is on the disk.
#[test]
fn a_flush_after_a_killed_one_keeps_the_page_through_a_power_cut() {
    let mut r = Random(6);
    let versions = [r.vector(DIMS), r.vector(DIMS)];
    for stop in 0.. {
        let (temp, recorder) = (Temp::new(), Arc::new(Recorder::default()));
        let left = Arc::new(AtomicUsize::new(usize::MAX));
        let watch: Watch = {
            let (watch, left) = (recorder.watch(), left.clone());
            Arc::new(move |path, step| {
                if left.load(SeqCst) == 0 {
                    return Err(io::Error::other("stopped"));
                }
                left.fetch_sub(1, SeqCst);
                watch(path, step)
            })
        };
        let index = Indexes::open_watched(&temp.0, 1, COLUMNS, Some(watch)).unwrap();
        index.put_vectors("chunks", 2, 1, &plain(&[(0, &versions[0])])).unwrap();
        index.flush().unwrap();
        index.put_vectors("chunks", 2, 2, &plain(&[(0, &versions[1])])).unwrap();
        left.store(stop, SeqCst);
        if index.flush().is_ok() {
            assert!(stop >= 4, "{stop}");
            break;
        }
        drop(index);
        let before = recorder.count();
        Indexes::open_watched(&temp.0, 1, COLUMNS, Some(recorder.watch())).unwrap().flush().unwrap();
        for count in before..=recorder.count() {
            for seed in 0..8 {
                let cut = Temp::new();
                recorder.cut(&temp.0, count, seed, &cut.0);
                let index = Indexes::open(&cut.0, 1, COLUMNS).unwrap();
                let (lsn, _) = index.column("chunks").unwrap().version(2).unwrap_or_else(|| panic!("lost, stopped at {stop}, cut at {count}"));
                let found = index.search_vectors("chunks", &versions[lsn as usize - 1], every(), 1).unwrap().hits;
                assert!(found.len() == 1 && found[0].score > 0.999, "stopped at {stop}, cut at {count}: {found:?}");
                assert!(index.column("chunks").unwrap().whole());
            }
        }
    }
}

#[test]
fn a_power_cut_while_a_column_is_removed_never_stops_the_next_open() {
    let (temp, recorder) = (Temp::new(), Arc::new(Recorder::default()));
    let index = Indexes::open_watched(&temp.0, 1, COLUMNS, Some(recorder.watch())).unwrap();
    index.put_vectors("chunks", 2, 1, &plain(&[(0, &Random(7).vector(DIMS))])).unwrap();
    index.flush().unwrap();
    drop(index);
    let before = recorder.count();
    drop(Indexes::open_watched(&temp.0, 1, &[], Some(recorder.watch())).unwrap());
    assert!(!temp.0.join("vectors-chunks").exists());
    {
        // The next open knows the column by its `head`, so all else has to be gone for good before that.
        let steps = &recorder.steps.lock().unwrap()[before..];
        let removed = |name: &str| steps.iter().position(|(p, d)| matches!(d, Done::Remove) && p.ends_with(name)).unwrap();
        let others = removed("vectors-chunks/slots").max(removed("vectors-chunks/vectors"));
        assert!(steps.iter().take(removed("vectors-chunks/head")).skip(others).any(|(_, d)| matches!(d, Done::SyncDir)));
    }
    for count in before..=recorder.count() {
        for seed in 0..8 {
            let cut = Temp::new();
            recorder.cut(&temp.0, count, seed, &cut.0);
            Indexes::open(&cut.0, 1, &[]).unwrap_or_else(|e| panic!("cut at {count}: {e}"));
            assert!(!cut.0.join("vectors-chunks").exists());
        }
    }
}

/// The store was rebuilt, so the pages have new numbers. The power fails at any step of the first start after that, then once more. Every vector
/// is still found by what it was made from, and in the end nothing of the store before is left.
#[test]
fn a_power_cut_after_a_rebuild_costs_no_embedding() {
    let mut r = Random(8);
    let made: Vec<(Origin, Vec<f32>)> = (0..12).map(|i| (Origin::of("model", &format!("text {i}")), r.vector(DIMS))).collect();
    let fill = |index: &Indexes, first: u32| {
        for (i, (origin, vector)) in made.iter().enumerate() {
            index.put_vectors("chunks", first + i as u32, 1, &[(0, *origin, vector)]).unwrap();
        }
        index.flush().unwrap();
    };
    // Like the caller after a rebuild: other numbers, and in another order.
    let compare = |index: &Indexes, first: u32, at: &str| {
        for (i, (origin, _)) in made.iter().rev().enumerate() {
            assert!(index.take_vectors("chunks", first + i as u32, 1, &[(0, *origin)]).unwrap().is_empty(), "{at}: text {i} from the end");
        }
        index.checked()
    };
    let (temp, recorder) = (Temp::new(), Arc::new(Recorder::default()));
    fill(&Indexes::open_watched(&temp.0, 1, COLUMNS, Some(recorder.watch())).unwrap(), 0);
    let before = recorder.count();
    let index = Indexes::open_watched(&temp.0, 2, COLUMNS, Some(recorder.watch())).unwrap();
    compare(&index, 100, "whole").unwrap();
    drop(index);
    let mut aside = 0;
    for count in before..=recorder.count() {
        for seed in 0..6 {
            let cut = Temp::new();
            recorder.cut(&temp.0, count, seed, &cut.0);
            let at = format!("cut at {count}, {seed}");
            aside += usize::from(cut.0.join("vectors-chunks/old-slots").exists());
            // Rebuilt once more, or the same store again.
            for store in [2 + seed % 2, 2 + seed % 3] {
                let index = Indexes::open(&cut.0, u128::from(store), COLUMNS).unwrap();
                assert!(index.column("chunks").unwrap().whole(), "{at}");
                compare(&index, 100, &at).unwrap();
                assert_eq!(index.column("chunks").unwrap().pages(), (100..112).collect(), "{at}");
                for (i, (_, vector)) in made.iter().rev().enumerate() {
                    let hit = index.search_vectors("chunks", vector, every(), 1).unwrap().hits[0];
                    assert!(hit.page == 100 + i as u32 && hit.score > 0.999, "{at}: {hit:?}");
                }
                assert!(!cut.0.join("vectors-chunks/old-slots").exists() && !cut.0.join("vectors-chunks/old-vectors").exists());
            }
        }
    }
    assert!(aside > 20, "{aside}");
}
