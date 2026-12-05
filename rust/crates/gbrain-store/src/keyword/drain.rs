//! The backlog drain: a store with concurrent writers that opens a brain with more than
//! [`FOLD_AT`] pending keyword records (`pending.rs`) moves them into the postings before it
//! returns, so no user write folds the whole backlog in one commit.
//!
//! Why: one writer keeps up to `SW_PENDING_LIMIT` (512) records pending, while a store with
//! concurrent writers folds every pending record in the write that finds [`FOLD_AT`] (64) or
//! more. So the first keyword write after a switch from one writer to concurrent writers folded
//! the whole inherited backlog in one commit: a debug-build probe put about 262,000 posting keys
//! in that commit, and two saves at the same time each took over 8 seconds.
//!
//! How: each slice is one short write transaction of its own that runs one budgeted pre-fold
//! step (`prefold.rs`): at most `PREFOLD_BUDGET` units and a bounded number of visits, the same
//! bound a single-writer save has. The slices repeat until [`FOLD_AT`] or fewer records are
//! pending. A slice that loses a conflict to another writer is dropped and the next slice reads
//! again, so a user write always goes first. A crash between slices loses nothing: each slice is
//! atomic, and the next open drains again from the cursor record the last kept slice wrote. The
//! drain writes no record a store with concurrent writers does not already read and write (the
//! pending records, their count, the postings and the cursor record), so it changes no format.
//!
//! A fenced store (an engine swap's write fence, `swap_fence.rs`) and a read-only store are not
//! drained: their first fold, if any, stays as it was. Any other error ends the open, as it
//! would end a write.

use crate::error::{ENGINE_SWAP_WRITE_FENCED, Result, WRITE_CONFLICT};
use crate::kv::Kv;

use super::pending::{FOLD_AT, pending_count};
use super::prefold::{self, Hint, Spent};

/// The most slice attempts one drain makes (kept slices and conflicts together), so a drain that
/// cannot make progress ends; whatever is left is folded by the next write, as before.
const MAX_SLICES: usize = 100_000;

/// What a drain did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Drained {
    /// Slices kept.
    pub slices: usize,
    /// Slices dropped after a conflict.
    pub conflicts: usize,
    /// The largest step a kept slice ran.
    pub largest: Spent,
    /// The longest kept slice, from its transaction's start to its commit, in microseconds.
    pub longest_us: u128,
}

/// A test's hook, called after each kept slice with the drain so far.
#[cfg(test)]
pub(crate) type SliceHook = Box<dyn FnMut(&Drained)>;

#[cfg(test)]
thread_local! {
    /// Called after each kept slice with the drain so far, for tests (a crash test kills the
    /// process from it).
    pub(crate) static AFTER_SLICE: std::cell::RefCell<Option<SliceHook>> =
        const { std::cell::RefCell::new(None) };
}

/// Drains `kv`'s pending records down to [`FOLD_AT`] in short slices (see the module docs).
pub(crate) fn drain(kv: &dyn Kv) -> Result<Drained> {
    let mut done = Drained::default();
    if kv.is_read_only() || pending_count(&*kv.snapshot()?)? <= FOLD_AT {
        return Ok(done);
    }
    let hint = Hint::default();
    for _ in 0..MAX_SLICES {
        let started = std::time::Instant::now();
        let ticket = hint.ticket();
        // Every read and write of the slice is in this one attempt, so a conflict on any of them
        // (a key another writer holds locked, or a commit that lost) drops the slice alone.
        let attempt = || -> Result<Option<Spent>> {
            let mut tx = kv.begin_write()?;
            match crate::swap_fence::check(&*tx) {
                Err(e) if e.code == ENGINE_SWAP_WRITE_FENCED => return Ok(None),
                other => other?,
            }
            if pending_count(&*tx)? <= FOLD_AT {
                return Ok(None);
            }
            let spent = prefold::step(&mut *tx, &hint, ticket)?;
            tx.commit()?;
            Ok(Some(spent))
        };
        match attempt() {
            Ok(None) => return Ok(done),
            Ok(Some(spent)) => {
                hint.publish(ticket);
                done.slices += 1;
                done.longest_us = done.longest_us.max(started.elapsed().as_micros());
                if spent.units > done.largest.units || spent.visits > done.largest.visits {
                    done.largest = spent;
                }
                #[cfg(test)]
                AFTER_SLICE.with(|f| {
                    if let Some(f) = f.borrow_mut().as_mut() {
                        f(&done);
                    }
                });
            }
            Err(e) if e.code == WRITE_CONFLICT => {
                hint.reset();
                done.conflicts += 1;
                // Give the writer that holds the key the time to finish.
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            Err(e) => {
                hint.reset();
                return Err(e);
            }
        }
    }
    Ok(done)
}

#[cfg(test)]
mod tests;
