//! The writes that have started and not yet committed (or rolled back), by their start time.
//!
//! A page written in an open transaction carries the transaction's start as its `updated_at` (`transactions.rs`, "Time"),
//! and a write on its own carries the time it began, so a page can become visible with a time earlier than the moment a
//! reader looks. The per-source cycle stamps a window cursor with `readCycleListingInstant`; the SQL engines hold that
//! instant back to just before the oldest transaction open on another connection (src/core/engine-sql/cycle-reads.ts),
//! and `cycle_window.rs` does the same from this record. Reads never wait for a write, so nothing else tells a reader that
//! a write is in flight.
//!
//! Keys: none. The record is in memory and belongs to the open brain; every handle on it (a transaction's bound store
//! included) shares one.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

#[derive(Default)]
pub(crate) struct WriteWatch {
    next: Mutex<(u64, BTreeMap<u64, i64>)>,
}

/// One write in flight; dropping it ends the write (after its commit or rollback).
pub(crate) struct WatchGuard {
    watch: Arc<WriteWatch>,
    id: u64,
}

impl WriteWatch {
    /// Notes a write that began at `started_us`.
    pub(crate) fn begin(self: &Arc<Self>, started_us: i64) -> WatchGuard {
        let mut inner = self.next.lock().unwrap_or_else(|e| e.into_inner());
        inner.0 += 1;
        let id = inner.0;
        inner.1.insert(id, started_us);
        WatchGuard {
            watch: Arc::clone(self),
            id,
        }
    }

    /// The start of the oldest write still in flight.
    pub(crate) fn oldest(&self) -> Option<i64> {
        let inner = self.next.lock().unwrap_or_else(|e| e.into_inner());
        inner.1.values().copied().min()
    }
}

impl Drop for WatchGuard {
    fn drop(&mut self) {
        let mut inner = self.watch.next.lock().unwrap_or_else(|e| e.into_inner());
        inner.1.remove(&self.id);
    }
}
