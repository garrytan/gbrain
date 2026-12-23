//! The saves that the store doesn't have on disk yet. A save is confirmed once it is here.
//!
//! Two files are used in turn: a checkpoint of the store starts the other one, and the first is free once the store has everything in it. Every
//! record starts at a block of its own, so a torn write can't touch one that was confirmed. Every record also says which one it follows, so one that
//! is missing or damaged is noticed and never skipped.

use crate::disk::{Io, open_private, sync_dir};
use crate::store::{Error, Result, refuse};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::sync::{Arc, Mutex};

const BLOCK: usize = 4096;
/// Mark, brain, turn, number, length, the number before it, checksum.
const HEAD: usize = 68;
const SUM: usize = HEAD - 16;
const MARK: &[u8; 4] = b"GSAV";
pub const SIZE: u64 = 16 << 20;
pub const FILES: [&str; 2] = ["saves-a", "saves-b"];

/// The number of the last save in it, and the record.
pub type Logged = (u64, Vec<u8>);

struct At {
    file: usize,
    turn: u64,
    pos: u64,
    last: u64,
    /// Up to which save the store has everything on disk.
    durable: u64,
    /// The newest save in each file.
    newest: [u64; 2],
}

pub struct Log {
    brain: u128,
    size: u64,
    io: Arc<Io>,
    files: [File; 2],
    at: Mutex<At>,
}

struct Record {
    brain: u128,
    turn: u64,
    seq: u64,
    after: u64,
    body: Vec<u8>,
    blocks: usize,
}

fn sum(head: &[u8], body: &[u8]) -> [u8; 16] {
    let mut h = Sha256::new();
    h.update(head);
    h.update(body);
    h.finalize()[..16].try_into().expect("16 of 32 bytes")
}

/// The record that begins here, if a whole one does.
fn record(b: &[u8]) -> Option<Record> {
    if b.len() < HEAD || b[..4] != MARK[..] {
        return None;
    }
    let n = |at: usize| u64::from_be_bytes(b[at..at + 8].try_into().expect("8 bytes"));
    let len = usize::try_from(n(36)).ok()?;
    let body = b.get(HEAD..HEAD.checked_add(len)?)?;
    (sum(&b[..SUM], body) == b[SUM..HEAD]).then(|| Record {
        brain: u128::from_be_bytes(b[4..20].try_into().expect("16 bytes")),
        turn: n(20),
        seq: n(28),
        after: n(44),
        body: body.to_vec(),
        blocks: (HEAD + len).div_ceil(BLOCK),
    })
}

fn read_all(f: &File) -> Result<Vec<u8>> {
    let mut all = vec![0; usize::try_from(f.metadata()?.len()).expect("a 64-bit machine")];
    f.read_exact_at(&mut all, 0)?;
    Ok(all)
}

fn write_zeros(io: &Io, f: &File, from: u64, to: u64) -> Result<()> {
    let zeros = vec![0; 1 << 20];
    let mut at = from;
    while at < to {
        let n = usize::try_from(to - at).map_or(zeros.len(), |n| n.min(zeros.len()));
        io.write(f, at, &zeros[..n])?;
        at += n as u64;
    }
    Ok(())
}

/// The records of one file in order.
fn records(all: &[u8], applied: u64) -> Result<Vec<Record>> {
    let (mut at, mut out) = (0, Vec::<Record>::new());
    while let Some(r) = all.get(at..).and_then(record) {
        if out
            .last()
            .is_some_and(|l| l.turn != r.turn || r.seq <= l.seq)
        {
            break;
        }
        at += r.blocks * BLOCK;
        out.push(r);
    }
    // The end is where nothing whole follows. One that does follow was confirmed after the damaged one.
    if let Some(l) = out.last() {
        let later = |r: Record| r.turn == l.turn && r.seq > l.seq.max(applied);
        if (at..all.len())
            .step_by(BLOCK)
            .any(|b| record(&all[b..]).is_some_and(later))
        {
            return refuse("log_damaged: a confirmed save in the log can't be read");
        }
    }
    Ok(out)
}

impl Log {
    /// The log, and every record in it after this save, in order, with the number of its last save. Refuses if one that was confirmed is missing or damaged.
    pub fn open(
        dir: &Path,
        brain: u128,
        applied: u64,
        size: u64,
        io: Arc<Io>,
    ) -> Result<(Self, Vec<Logged>)> {
        let (mut files, mut all) = (Vec::new(), Vec::new());
        for name in FILES {
            let f = open_private(&dir.join(name))?;
            let have = f.metadata()?.len();
            if have < size {
                write_zeros(&io, &f, have, size)?;
                io.sync_all(&f)?;
            }
            all.push(read_all(&f)?);
            files.push(f);
        }
        sync_dir(dir)?;
        let mut found = Vec::new();
        for (i, all) in all.iter().enumerate() {
            let mine = records(all, applied)?;
            if mine.iter().any(|r| r.brain != brain) {
                return refuse(
                    "log_of_another_brain: the log beside this brain's file isn't its own",
                );
            }
            found.push((mine.last().map_or(0, |r| r.turn), i, mine));
        }
        for (i, all) in all
            .iter()
            .enumerate()
            .filter(|(i, _)| found[*i].2.is_empty())
        {
            let later = |r: Record| r.turn > found[1 - i].0 && r.seq > applied;
            if (0..all.len())
                .step_by(BLOCK)
                .any(|b| record(&all[b..]).is_some_and(later))
            {
                return refuse("log_damaged: a confirmed save in the log can't be read");
            }
        }
        found.sort_by_key(|f| f.0);
        let mut last = applied;
        for r in found.iter().flat_map(|f| &f.2).filter(|r| r.seq > applied) {
            if r.after > last {
                return refuse("log_damaged: a confirmed save is missing from the log");
            }
            last = r.seq;
        }
        let turn = found[1].0;
        let file = if turn == 0 { 0 } else { found[1].1 };
        let pos = found[1].2.iter().map(|r| (r.blocks * BLOCK) as u64).sum();
        let mut newest = [0; 2];
        for f in &found {
            newest[f.1] = f.2.last().map_or(0, |r| r.seq);
        }
        let saves = found.into_iter().flat_map(|f| f.2);
        let saves = saves
            .filter(|r| r.seq > applied)
            .map(|r| (r.seq, r.body))
            .collect();
        let at = At {
            file,
            turn: turn.max(1),
            pos,
            last,
            durable: applied,
            newest,
        };
        let files = files
            .try_into()
            .map_err(|_| Error::Storage("two files".into()))?;
        let log = Self {
            brain,
            size,
            io,
            files,
            at: Mutex::new(at),
        };
        Ok((log, saves))
    }

    /// Returns once it is on disk.
    pub fn append(&self, seq: u64, body: &[u8]) -> Result<()> {
        let mut at = self.at.lock().unwrap();
        if seq <= at.last {
            // A restart would take it for what the store has.
            return Err(Error::Storage(format!("save {seq} after {}", at.last)));
        }
        let mut b = Vec::with_capacity(HEAD + body.len() + BLOCK);
        b.extend(MARK);
        b.extend(self.brain.to_be_bytes());
        for n in [at.turn, seq, body.len() as u64, at.last] {
            b.extend(n.to_be_bytes());
        }
        let sum = sum(&b, body);
        b.extend(sum);
        b.extend(body);
        b.resize(b.len().next_multiple_of(BLOCK), 0);
        self.io.write(&self.files[at.file], at.pos, &b)?;
        self.io.sync(&self.files[at.file])?;
        at.pos += b.len() as u64;
        at.last = seq;
        let file = at.file;
        at.newest[file] = seq;
        Ok(())
    }

    /// It holds as much as it should. The store has to take it in now.
    pub fn is_full(&self) -> bool {
        self.at.lock().unwrap().pos > self.size
    }

    /// The store has everything up to this save on disk.
    pub fn taken(&self, applied: u64) {
        let mut at = self.at.lock().unwrap();
        at.durable = at.durable.max(applied);
    }

    /// The next saves go to the other file. Called at the start of a checkpoint, with no save under way. While the other one holds a save the store
    /// doesn't have on disk, because the last checkpoint failed, they go on in this one. `even_if_empty`: also if this one holds no save yet.
    pub fn turn(&self, even_if_empty: bool) -> Result<()> {
        let mut at = self.at.lock().unwrap();
        let to = 1 - at.file;
        if at.pos == 0 && !even_if_empty || at.newest[to] > at.durable {
            return Ok(());
        }
        let len = self.files[to].metadata()?.len();
        if len > self.size {
            // Overwritten first, because what is cut off may be the text of a page that is purged later.
            write_zeros(&self.io, &self.files[to], self.size, len)?;
            self.io.sync(&self.files[to])?;
            self.io.resize(&self.files[to], self.size)?;
            self.io.sync_all(&self.files[to])?;
        }
        *at = At {
            file: to,
            turn: at.turn + 1,
            pos: 0,
            ..*at
        };
        Ok(())
    }

    /// Overwrites the file that isn't in use, if the store has all of it. Saves go on meanwhile, as long as nothing calls `turn`. `false`: the store lacks some.
    pub fn wipe_other(&self) -> Result<bool> {
        let other = {
            let at = self.at.lock().unwrap();
            if at.newest[1 - at.file] > at.durable {
                return Ok(false);
            }
            1 - at.file
        };
        let f = &self.files[other];
        write_zeros(&self.io, f, 0, f.metadata()?.len())?;
        self.io.sync(f)?;
        self.at.lock().unwrap().newest[other] = 0;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn dir(n: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("saves-{n}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn open(d: &Path, brain: u128, applied: u64) -> Result<(Log, Vec<Logged>)> {
        Log::open(d, brain, applied, 1 << 20, Arc::default())
    }
    fn saves(d: &Path, applied: u64) -> Result<Vec<u8>> {
        open(d, 7, applied).map(|l| l.1.into_iter().map(|s| s.1[0]).collect())
    }
    fn file(d: &Path, name: &str) -> File {
        File::options()
            .read(true)
            .write(true)
            .open(d.join(name))
            .unwrap()
    }
    fn add(l: &Log, seqs: std::ops::RangeInclusive<u8>, len: usize) {
        for s in seqs {
            l.append(s.into(), &vec![s; len]).unwrap();
        }
    }

    #[test]
    fn what_was_confirmed_comes_back_and_a_damaged_one_is_never_skipped() {
        let d = dir("damage");
        let l = open(&d, 7, 0).unwrap().0;
        add(&l, 1..=3, 5000);
        l.turn(false).unwrap();
        add(&l, 4..=6, 5000);
        drop(l);
        assert_eq!(saves(&d, 0).unwrap(), [1, 2, 3, 4, 5, 6]);
        // The last one is torn: it is dropped, and only it.
        let b = file(&d, FILES[1]);
        for at in [16384_u64, 20480] {
            let mut was = [0; BLOCK];
            b.read_exact_at(&mut was, at).unwrap();
            b.write_all_at(&[9; BLOCK], at).unwrap();
            assert_eq!(saves(&d, 0).unwrap(), [1, 2, 3, 4, 5]);
            b.write_all_at(&was, at).unwrap();
        }
        // One in the middle is damaged: the brain says so.
        b.write_all_at(&[9; 16], 9000).unwrap();
        assert!(saves(&d, 0).is_err());
        // The last one of the first file, and the first one of the second.
        let d = dir("damage-between");
        let l = open(&d, 7, 0).unwrap().0;
        add(&l, 1..=2, 1);
        l.turn(false).unwrap();
        add(&l, 3..=4, 1);
        for (name, at) in [(FILES[0], BLOCK as u64), (FILES[1], 0)] {
            let (f, mut was) = (file(&d, name), [0; BLOCK]);
            f.read_exact_at(&mut was, at).unwrap();
            f.write_all_at(&[9; BLOCK], at).unwrap();
            assert!(saves(&d, 0).is_err());
            f.write_all_at(&was, at).unwrap();
        }
        assert_eq!(saves(&d, 0).unwrap(), [1, 2, 3, 4]);
        assert!(open(&d, 8, 0).is_err(), "another brain's log");
    }

    #[test]
    fn a_log_that_was_being_emptied_opens() {
        let d = dir("emptied");
        let l = open(&d, 7, 0).unwrap().0;
        add(&l, 1..=4, 1);
        l.turn(false).unwrap();
        add(&l, 5..=9, 1);
        for (name, blocks) in [(1, 1), (1, 3), (1, 5), (0, 1), (0, 4)] {
            file(&d, FILES[name])
                .write_all_at(&vec![0; blocks * BLOCK], 0)
                .unwrap();
            assert!(saves(&d, 9).unwrap().is_empty(), "{name} {blocks}");
        }
        let l = open(&d, 7, 9).unwrap().0;
        add(&l, 10..=10, 1);
        l.turn(false).unwrap();
        add(&l, 11..=11, 1);
        assert_eq!(saves(&d, 9).unwrap(), [10, 11]);
    }

    #[test]
    fn an_emptied_log_holds_no_text() {
        let d = dir("text");
        let l = open(&d, 7, 0).unwrap().0;
        let holds = || {
            FILES.iter().any(|f| {
                std::fs::read(d.join(f))
                    .unwrap()
                    .windows(10)
                    .any(|w| w == b"the secret")
            })
        };
        let long = b"the secret".repeat(200_000);
        for s in 1..=40 {
            l.append(s, if s == 9 { &long } else { b"the secret" })
                .unwrap();
            if s % 9 == 0 {
                l.taken(s);
                l.turn(false).unwrap();
            }
        }
        assert!(holds());
        assert!(
            !FILES
                .iter()
                .any(|f| std::fs::metadata(d.join(f)).unwrap().len() > 1 << 20)
        );
        l.taken(39);
        assert!(l.wipe_other().unwrap());
        l.turn(true).unwrap();
        assert!(!l.wipe_other().unwrap(), "the store doesn't have 40 yet");
        l.taken(40);
        assert!(l.wipe_other().unwrap());
        assert!(!holds());
        l.append(41, b"later").unwrap();
        assert_eq!(open(&d, 7, 40).unwrap().1, [(41, b"later".to_vec())]);
        assert!(open(&d, 7, 0).is_err(), "40 saves are missing");
    }

    #[test]
    fn a_failed_checkpoint_loses_no_save() {
        let d = dir("failed");
        let l = open(&d, 7, 0).unwrap().0;
        for s in 1..=6 {
            add(&l, s * 2 - 1..=s * 2, 1);
            l.turn(false).unwrap();
        }
        assert_eq!(saves(&d, 0).unwrap(), (1..=12).collect::<Vec<_>>());
        l.taken(12);
        l.turn(false).unwrap();
        add(&l, 13..=13, 1);
        assert_eq!(saves(&d, 12).unwrap(), [13]);
    }

    #[test]
    fn what_the_store_has_is_not_given_again_and_a_big_log_is_cut_back() {
        let d = dir("big");
        let l = open(&d, 7, 0).unwrap().0;
        for s in 1..=4 {
            assert!(!l.is_full());
            add(&l, s..=s, 300_000);
        }
        assert!(l.is_full());
        l.turn(false).unwrap();
        l.taken(4);
        add(&l, 5..=5, 1);
        assert_eq!(saves(&d, 4).unwrap(), [5]);
        l.turn(false).unwrap();
        add(&l, 6..=6, 1);
        assert_eq!(std::fs::metadata(d.join(FILES[0])).unwrap().len(), 1 << 20);
        assert_eq!(saves(&d, 4).unwrap(), [5, 6]);
    }
}
