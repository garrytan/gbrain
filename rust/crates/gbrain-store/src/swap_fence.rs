//! The engine swap's write fence on the Rust store (`gbrain engine swap --to rust`, state `switched`).
//!
//! Between the authority switch and the route probe's pass, the config already names this store, so a
//! process that starts in that window opens it and could write. When the probe then fails, authority
//! goes back to the old primary and that write would be lost. The swap run installs this fence before
//! the switch: one marker record, `engine_swap.fence`, that names the run.
//!
//! - `fenced`: every write through [`crate::Store::write`] is refused with `engine_swap_write_fenced`,
//!   except the swap run's own calls (its fence calls here, and the calls it makes under [`with_run`]),
//!   and renewals of what was taken before the fence ([`renewal`]): a live lease's renewal and release,
//!   and a consumer row's renewal. A new lease take and a new consumer row are refused.
//! - `accepted`: the probe passed and the run recorded it; writes go through again. The record stays as
//!   proof that the probe passed, so a resume after a kill finishes the run and never rolls it back.
//!
//! The check reads the marker inside the write transaction (the first thing [`check`] does in
//! `write_chain`), so the read joins the transaction's read set: an optimistic write that read "no
//! fence" and commits after the install conflicts, runs again and is then refused. An explicit
//! transaction holds the store's exclusive writer, so an install queued behind it commits only after
//! it ends, and every statement after the install is refused.
//!
//! Raw write handles that do not go through `Store::write` (brain create, the first commit time, the
//! log activation, the format upgrade, the open-time access-flag scan, the keyword postings repair, the
//! derivation purge sweep and the id counter raise) write no user page data and are not fenced. See
//! `rust/docs/store/swap-fence.md`.

use crate::error::{ENGINE_SWAP_WRITE_FENCED, INVALID_ARGUMENT, INVALID_STATE, Result, StoreError};
use crate::kv::KvRead;
use crate::{Store, get_json, keys, put_json};
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};

/// The meta record name the marker lives under.
pub const SWAP_FENCE_RECORD: &str = "engine_swap.fence";

/// The marker's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SwapFenceState {
    Fenced,
    Accepted,
}

/// The marker record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwapFence {
    pub run_id: String,
    pub state: SwapFenceState,
}

thread_local! {
    /// The swap run whose own calls are writing on this thread: its fence calls, and a whole call the
    /// run makes under [`with_run`] (the N-API handle's `withSwapRun`, the run's probe token).
    static RUN: RefCell<Option<String>> = const { RefCell::new(None) };
    /// True while a renewal of something taken before the fence runs on this thread ([`renewal`]).
    static RENEWAL: Cell<bool> = const { Cell::new(false) };
}

/// Puts the thread's run back as it was when the scope ends, even on an early return or an unwind,
/// so scopes nest.
struct RunScope(Option<String>);

impl RunScope {
    fn open(run_id: Option<&str>) -> Self {
        RunScope(RUN.with(|r| r.replace(run_id.map(str::to_string))))
    }
}

impl Drop for RunScope {
    fn drop(&mut self) {
        let previous = self.0.take();
        RUN.with(|r| *r.borrow_mut() = previous);
    }
}

/// Runs `f` as swap run `run_id`'s own call: its writes pass that run's fence (and only that run's).
/// `None` runs `f` as no run. The run is put back as it was after `f`.
pub fn with_run<T>(run_id: Option<&str>, f: impl FnOnce() -> T) -> T {
    let _run = RunScope::open(run_id);
    f()
}

/// Puts the renewal flag back as it was when the scope ends.
struct RenewalScope(bool);

impl Drop for RenewalScope {
    fn drop(&mut self) {
        RENEWAL.with(|r| r.set(self.0));
    }
}

/// Runs `f`, a renewal of something its caller took before the fence (a live lease, the caller's own
/// consumer row), past the fence (condition B of the swap fence ruling). `f` must write only when what
/// it renews is still live and held by its caller: it never takes anything new. A take inside it
/// checks [`refuse_new`] itself.
pub(crate) fn renewal<T>(f: impl FnOnce() -> T) -> T {
    let _scope = RenewalScope(RENEWAL.with(|r| r.replace(true)));
    f()
}

fn read(read: &dyn KvRead) -> Result<Option<SwapFence>> {
    get_json(read, &keys::meta(SWAP_FENCE_RECORD))
}

/// The fence that refuses a write on this thread: a `fenced` marker for a run other than the one this
/// thread carries.
fn refusing(tx: &dyn KvRead) -> Result<Option<SwapFence>> {
    let Some(fence) = read(tx)? else {
        return Ok(None);
    };
    if fence.state != SwapFenceState::Fenced
        || RUN.with(|r| r.borrow().as_deref() == Some(fence.run_id.as_str()))
    {
        return Ok(None);
    }
    Ok(Some(fence))
}

fn refused(fence: &SwapFence) -> StoreError {
    StoreError::new(
        ENGINE_SWAP_WRITE_FENCED,
        format!(
            "engine swap run {} fences this store until its route probe passes; nothing was written",
            fence.run_id
        ),
    )
}

/// Refuses the write when the store is fenced for a run other than the one this thread carries, unless
/// it is a [`renewal`]. Called by `write_chain` before every `Store::write` run, on the run's own
/// transaction.
pub(crate) fn check(tx: &dyn KvRead) -> Result<()> {
    if RENEWAL.with(Cell::get) {
        return Ok(());
    }
    match refusing(tx)? {
        Some(fence) => Err(refused(&fence)),
        None => Ok(()),
    }
}

/// Inside a [`renewal`]: refuses taking something new (a new consumer row) while the store is fenced,
/// on the same transaction.
pub(crate) fn refuse_new(tx: &dyn KvRead) -> Result<()> {
    match refusing(tx)? {
        Some(fence) => Err(refused(&fence)),
        None => Ok(()),
    }
}

/// True while the store is fenced for a run other than this thread's: a renewal skips its cleanup
/// (deleting other processes' lapsed rows) then.
pub(crate) fn fenced(tx: &dyn KvRead) -> Result<bool> {
    Ok(refusing(tx)?.is_some())
}

fn valid_run(run_id: &str) -> Result<()> {
    let ok = !run_id.is_empty()
        && run_id.len() <= 64
        && run_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok {
        Ok(())
    } else {
        Err(StoreError::new(
            INVALID_ARGUMENT,
            "a swap run id is 1 to 64 letters, digits, '-' or '_'",
        ))
    }
}

impl Store {
    fn refuse_other_fence(&self, run_id: &str) -> Result<()> {
        match self.swap_fence()? {
            Some(f) if f.run_id != run_id && f.state == SwapFenceState::Fenced => {
                Err(StoreError::new(
                    INVALID_STATE,
                    format!("engine swap run {} still fences this store", f.run_id),
                ))
            }
            _ => Ok(()),
        }
    }

    /// The swap fence marker, or `None` when no swap run ever fenced this store.
    pub fn swap_fence(&self) -> Result<Option<SwapFence>> {
        read(&*self.read()?)
    }

    /// Fences the store for `run_id`. Idempotent for the same run (a `fenced` marker stays; an `accepted`
    /// one stays accepted, so a resume never takes a passed probe back). Replaces another run's `accepted`
    /// marker; refuses `invalid_state` while another run's marker is `fenced`.
    pub fn install_swap_fence(&self, run_id: &str) -> Result<SwapFence> {
        valid_run(run_id)?;
        // Another run's fence refuses this write in `check` before the closure runs: name it here first.
        self.refuse_other_fence(run_id)?;
        let _run = RunScope::open(Some(run_id));
        self.write(|tx| {
            match read(&*tx)? {
                Some(f) if f.run_id == run_id => return Ok(f),
                Some(f) if f.state == SwapFenceState::Fenced => {
                    return Err(StoreError::new(
                        INVALID_STATE,
                        format!("engine swap run {} still fences this store", f.run_id),
                    ));
                }
                _ => {}
            }
            let fence = SwapFence {
                run_id: run_id.to_string(),
                state: SwapFenceState::Fenced,
            };
            put_json(tx, &keys::meta(SWAP_FENCE_RECORD), &fence)?;
            Ok(fence)
        })
    }

    /// Records that `run_id`'s probe passed: writes go through again. Idempotent; refuses `invalid_state`
    /// when the marker is missing or names another run.
    pub fn accept_swap_fence(&self, run_id: &str) -> Result<SwapFence> {
        valid_run(run_id)?;
        self.refuse_other_fence(run_id)?;
        let _run = RunScope::open(Some(run_id));
        self.write(|tx| match read(&*tx)? {
            Some(f) if f.run_id == run_id => {
                let fence = SwapFence {
                    state: SwapFenceState::Accepted,
                    ..f
                };
                put_json(tx, &keys::meta(SWAP_FENCE_RECORD), &fence)?;
                Ok(fence)
            }
            Some(f) => Err(StoreError::new(
                INVALID_STATE,
                format!("the swap fence names run {}, not {run_id}", f.run_id),
            )),
            None => Err(StoreError::new(
                INVALID_STATE,
                "no swap fence is installed on this store",
            )),
        })
    }
}

#[cfg(test)]
mod tests;
