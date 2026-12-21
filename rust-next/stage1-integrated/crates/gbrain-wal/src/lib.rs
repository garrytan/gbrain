#![forbid(unsafe_code)]

pub mod codec;
pub mod fs;
pub mod wal;

pub use fs::{CrashFailpointHook, OsDurableFs, SimDiskFs, trigger_failpoint};
pub use wal::{
    BatchSubmitResult, CommitReceipt, WalConfig, WalEngine, WalError, WalRecoveredState,
};
