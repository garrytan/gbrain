//! `gbrain-next-sim`: deterministic crash, `fsyncgate` shared page-cache, and linearizability harness.

#![forbid(unsafe_code)]

pub mod check;
pub mod disk;
pub mod rng;
pub mod seed;

pub use check::{
    Class, Committed, Model, Reopen, Verdict, WriteSet, apply_writes, check_recovery,
    check_snapshot, replay_to,
};
pub use disk::{
    CrashMode, DiskStats, FaultPlan, SECTOR, SimDisk, SimFile, SimStorageBackend, SimStorageHooks,
};
pub use rng::SimRng;
pub use seed::{ENV_BASE, ENV_SEED, ENV_SEEDS, repro_line, run_seeds, seeds};
