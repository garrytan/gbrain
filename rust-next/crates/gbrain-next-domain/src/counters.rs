//! Non-spoofable process-wide `AtomicU64` native execution counters (`W1`).
//!
//! Per `VF-280487` / `KNOWLEDGE-280647 v1`, empty results are never proof of
//! parity. Native runtime entry points increment these monotonic process-wide
//! counters directly so harnesses can prove the Rust engine actually executed.

use std::sync::atomic::{AtomicU64, Ordering};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

static INVOCATIONS_TOTAL: AtomicU64 = AtomicU64::new(0);
static QUERIES_SERVED: AtomicU64 = AtomicU64::new(0);
static SCOPE_REFUSALS: AtomicU64 = AtomicU64::new(0);
static PANIC_ISOLATIONS: AtomicU64 = AtomicU64::new(0);
static ROWS_SCANNED_TOTAL: AtomicU64 = AtomicU64::new(0);

/// Immutable snapshot of process-wide native execution counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct NativeCountersSnapshot {
    /// Total native kernel invocations observed in this process.
    pub invocations_total: u64,
    /// Total read/search/fact/set queries served by the native kernel.
    pub queries_served: u64,
    /// Total fail-closed scope/trust refusals recorded.
    pub scope_refusals: u64,
    /// Total caught panics isolated at the native boundary.
    pub panic_isolations: u64,
    /// Total logical rows scanned by native execution (`W1` positive-control proof).
    pub rows_scanned_total: u64,
}

/// Process-wide monotonic native execution counter facade.
///
/// Counters are strictly monotonic (never resettable over the wire).
pub struct NativeCounters;

impl NativeCounters {
    /// Reads a consistent snapshot of the process-wide native execution counters.
    pub fn snapshot() -> NativeCountersSnapshot {
        NativeCountersSnapshot {
            invocations_total: INVOCATIONS_TOTAL.load(Ordering::Acquire),
            queries_served: QUERIES_SERVED.load(Ordering::Acquire),
            scope_refusals: SCOPE_REFUSALS.load(Ordering::Acquire),
            panic_isolations: PANIC_ISOLATIONS.load(Ordering::Acquire),
            rows_scanned_total: ROWS_SCANNED_TOTAL.load(Ordering::Acquire),
        }
    }

    /// Records a single native invocation.
    pub fn record_invocation() -> u64 {
        INVOCATIONS_TOTAL.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Records a served query and the number of logical rows scanned.
    pub fn record_query_served(rows_scanned: u64) -> u64 {
        if rows_scanned > 0 {
            ROWS_SCANNED_TOTAL.fetch_add(rows_scanned, Ordering::AcqRel);
        }
        QUERIES_SERVED.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Records a fail-closed scope or trust-ceiling refusal.
    pub fn record_scope_refusal() -> u64 {
        SCOPE_REFUSALS.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Records a panic isolated via `catch_unwind`.
    pub fn record_panic_isolation() -> u64 {
        PANIC_ISOLATIONS.fetch_add(1, Ordering::AcqRel) + 1
    }
}
