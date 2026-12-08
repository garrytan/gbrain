//! The engine swap's write fence on the Rust store (`gbrain engine swap --to rust`, state `switched`).
//!
//! Between the authority switch and the route probe's pass, the config already names this store, so a
//! process that starts in that window opens it and could write. When the probe then fails, authority
//! goes back to the old primary and that write would be lost. The swap run installs this fence before
//! the switch: one marker record, `engine_swap.fence`, that names the run.
//!
//! - `fenced`: every write through [`crate::Store::write`] is refused with `engine_swap_write_fenced`,
//!   except the swap run's own calls here (they carry the run on the thread for the one write).
//!   The managed carry's finish installs the run's `fenced` marker in the transaction that verifies the carry
//!   ([`fence_in`]); the run's carry calls carry the run ([`RunScope`]). An accept also writes the carry's seal
//!   (`persistence/carry.rs`), a record of its own that a later run's install does not remove.
//! - `accepted`: the probe passed and the run recorded it; writes go through again. The record stays as
//!   proof that the probe passed, so a resume after a kill finishes the run and never rolls it back.
//! - released: a `fenced` marker of the run is deleted when the run ends before the switch took effect (nothing to
//!   switch, or the run stops before the route probe), so the store is as it was before the install. An `accepted`
//!   marker is never released.
//!
//! The check reads the marker inside the write transaction (the first thing [`check`] does in
//! `write_chain`), so the read joins the transaction's read set: an optimistic write that read "no
//! fence" and commits after the install conflicts, runs again and is then refused. An explicit
//! transaction holds the store's exclusive writer, so an install queued behind it commits only after
//! it ends, and every statement after the install is refused.
//!
//! Raw write handles that do not go through `Store::write` (brain create, the format upgrade, the
//! open-time access-flag scan, the keyword postings repair and the derivation sweep index repair) write
//! no user page data and are not fenced. See `rust/docs/store/swap-fence.md`.

use crate::error::{ENGINE_SWAP_WRITE_FENCED, INVALID_ARGUMENT, INVALID_STATE, Result, StoreError};
use crate::kv::{KvRead, KvWrite};
use crate::{Store, get_json, keys, put_json};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;

/// The meta record of the managed carry's run (persistence/carry.rs owns its contents: `{"run_id": ...}`).
pub(crate) const CARRY_STATE: &str = "carry_state";
/// The meta record the fence's accept writes, in the same transaction, when the store holds a carry: the carry is
/// sealed for good. It names the accepting run. The fence marker itself can be replaced by a later run's install, so
/// the seal does not read it. It lives here, in core, so the accept writes it without importing the carry.
pub(crate) const CARRY_SEAL: &str = "carry_seal";

#[derive(Serialize)]
struct CarrySeal<'a> {
    run_id: &'a str,
}

/// Seals an authoritative store for `accepted_by`, including a seed-only store's first future carry.
fn seal_carry(tx: &mut dyn KvWrite, accepted_by: &str) -> Result<()> {
    put_json(
        tx,
        &keys::meta(CARRY_SEAL),
        &CarrySeal {
            run_id: accepted_by,
        },
    )
}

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
    /// The swap run whose own fence call is writing on this thread, for that one write.
    static RUN: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// Clears the thread's run when the fence call ends, even on an early return. The carry calls of a managed swap open
/// one for their run (`persistence/carry.rs`): finish leaves the run's own fence up, and the run's own carry writes
/// and identity repairs go on behind it; any other writer is refused.
pub(crate) struct RunScope;

impl RunScope {
    pub(crate) fn open(run_id: &str) -> Self {
        RUN.with(|r| *r.borrow_mut() = Some(run_id.to_string()));
        RunScope
    }
}

impl Drop for RunScope {
    fn drop(&mut self) {
        RUN.with(|r| *r.borrow_mut() = None);
    }
}

fn read(read: &dyn KvRead) -> Result<Option<SwapFence>> {
    get_json(read, &keys::meta(SWAP_FENCE_RECORD))
}

/// Refuses the write when the store is fenced for a run other than the one this thread carries. Called by
/// `write_chain` before every `Store::write` run, on the run's own transaction.
pub(crate) fn check(tx: &dyn KvRead) -> Result<()> {
    let Some(fence) = read(tx)? else {
        return Ok(());
    };
    if fence.state != SwapFenceState::Fenced {
        return Ok(());
    }
    if RUN.with(|r| r.borrow().as_deref() == Some(fence.run_id.as_str())) {
        return Ok(());
    }
    Err(StoreError::new(
        ENGINE_SWAP_WRITE_FENCED,
        format!(
            "engine swap run {} fences this store until its route probe passes; nothing was written",
            fence.run_id
        ),
    ))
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

/// The install, inside a write: keeps this run's marker (`fenced` or `accepted`), replaces another run's `accepted`
/// one, refuses `invalid_state` while another run's is `fenced`, and writes `fenced` for the run otherwise. The carry's
/// finish calls it in the transaction that verifies the carry, so no native write can land between the two.
pub(crate) fn fence_in(tx: &mut dyn KvWrite, run_id: &str) -> Result<SwapFence> {
    if let Some(prior) = read(&*tx)?
        && prior.state == SwapFenceState::Accepted
    {
        seal_carry(tx, &prior.run_id)?;
    }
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
        let _run = RunScope::open(run_id);
        self.write(|tx| fence_in(tx, run_id))
    }

    /// Records that `run_id`'s probe passed: writes go through again. Idempotent; refuses `invalid_state`
    /// when the marker is missing or names another run.
    pub fn accept_swap_fence(&self, run_id: &str) -> Result<SwapFence> {
        valid_run(run_id)?;
        self.refuse_other_fence(run_id)?;
        let _run = RunScope::open(run_id);
        self.write(|tx| match read(&*tx)? {
            Some(f) if f.run_id == run_id => {
                if f.state == SwapFenceState::Fenced
                    && tx.get(&keys::meta(CARRY_SEAL))?.is_none()
                    && let Some(carry) = get_json::<serde_json::Value>(&*tx, &keys::meta(CARRY_STATE))?
                    && (carry.get("run_id").and_then(serde_json::Value::as_str) != Some(run_id)
                        || tx.get(&keys::meta("carry_finish"))?.is_none())
                {
                    return Err(StoreError::new(
                        INVALID_STATE,
                        "carry_unverified: finish the owning carry after its last write before acceptance",
                    ));
                }
                let fence = SwapFence {
                    state: SwapFenceState::Accepted,
                    ..f
                };
                put_json(tx, &keys::meta(SWAP_FENCE_RECORD), &fence)?;
                // The same transaction seals a carried store, so the seal outlives the marker.
                seal_carry(tx, run_id)?;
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

    /// Lifts the fence of `run_id` before the authority switch ever took effect: deletes a `fenced` marker of this
    /// run (the run found no engine switch to make, or its route probe never ran) so writes go through and the store
    /// is as before the install. Idempotent when no marker is stored. Refuses `invalid_state` for another run's
    /// marker (whatever its state) and for this run's `accepted` marker: a passed probe is never taken back.
    pub fn release_swap_fence(&self, run_id: &str) -> Result<()> {
        valid_run(run_id)?;
        // Another run's fence refuses this write in `check` before the closure runs: name it here first.
        self.refuse_other_fence(run_id)?;
        let _run = RunScope::open(run_id);
        self.write(|tx| match read(&*tx)? {
            None => Ok(()),
            Some(f) if f.run_id != run_id => Err(StoreError::new(
                INVALID_STATE,
                format!("the swap fence names run {}, not {run_id}", f.run_id),
            )),
            Some(f) if f.state == SwapFenceState::Accepted => Err(StoreError::new(
                INVALID_STATE,
                format!("run {run_id}'s route probe passed; its swap fence is accepted and stays"),
            )),
            Some(_) => {
                if tx.get(&keys::meta(CARRY_SEAL))?.is_none() {
                    tx.delete(&keys::meta("carry_finish"))?;
                }
                tx.delete(&keys::meta(SWAP_FENCE_RECORD))
            }
        })
    }
}

#[cfg(test)]
mod tests;
