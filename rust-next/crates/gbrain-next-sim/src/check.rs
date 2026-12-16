//! History and crash-recovery checkers detecting lost commits, torn states,
//! non-linearizable reads, and reopen corruption.

use std::collections::BTreeMap;

/// Model key type (raw bytes or encoded identifier).
pub type Key = Vec<u8>;
/// Model value type.
pub type Value = Vec<u8>;
/// Write batch applied by one committed transaction (`None` = delete).
pub type WriteSet = Vec<(Key, Option<Value>)>;
/// Canonical key-value state snapshot.
pub type Model = BTreeMap<Key, Value>;

/// Violation classification reported by history/recovery checkers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Class {
    /// An acknowledged commit disappeared after recovery.
    Lost,
    /// A snapshot or recovered state matches no committed prefix (torn/half-applied commit).
    Torn,
    /// Committed history violates serializability / linearizability.
    Nonserializable,
    /// Reopening panicked, refused after an honest crash, or returned an unknown version.
    Corrupt,
}

/// One detected invariant violation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Violation {
    /// Failure class.
    pub class: Class,
    /// Diagnostic explanation.
    pub message: String,
}

/// One committed transaction in the reference history.
#[derive(Clone, Debug)]
pub struct Committed {
    /// Snapshot version observed before commit.
    pub snapshot: u64,
    /// Monotonic committed version (epoch).
    pub version: u64,
    /// Mutations applied atomically at `version`.
    pub writes: WriteSet,
}

/// Applies `writes` to `model`.
pub fn apply_writes(model: &mut Model, writes: &WriteSet) {
    for (k, v) in writes {
        if let Some(val) = v {
            model.insert(k.clone(), val.clone());
        } else {
            model.remove(k);
        }
    }
}

/// Replays all commits with `version <= up_to` in version order.
pub fn replay_to(committed: &[Committed], up_to: u64) -> Model {
    let mut order: Vec<&Committed> = committed.iter().collect();
    order.sort_by_key(|c| c.version);
    let mut model = Model::new();
    for c in order {
        if c.version <= up_to {
            apply_writes(&mut model, &c.writes);
        }
    }
    model
}

/// Checks that a read snapshot taken at `version` matches the exact prefix replay (no torn read).
pub fn check_snapshot(
    state: &Model,
    committed: &[Committed],
    version: u64,
) -> Result<(), Violation> {
    if &replay_to(committed, version) == state {
        Ok(())
    } else {
        Err(Violation {
            class: Class::Torn,
            message: format!("snapshot at version {version} does not match committed prefix"),
        })
    }
}

/// Observed outcome of reopening a store after a crash.
#[derive(Clone, Debug)]
pub enum Reopen {
    /// Store reopened cleanly at `version` with recovered `state`.
    Opened {
        /// Recovered commit version / epoch.
        version: u64,
        /// Recovered model state.
        state: Model,
    },
    /// Store refused to open with a typed diagnostic.
    Refused(String),
    /// Opening panicked (always a violation).
    Panicked(String),
}

/// Verdict returned by `check_recovery`.
#[derive(Clone, Debug, Default)]
pub struct Verdict {
    /// Any detected violations (empty == pass).
    pub violations: Vec<Violation>,
    /// Whether the store refused to open.
    pub refused: bool,
    /// Whether an acknowledged commit was lost following an injected `fsync` lie.
    pub lost_after_lie: bool,
}

/// Judges whether `reopen` is a valid crash recovery of `acked` + atomic `in_doubt`.
pub fn check_recovery(
    acked: &[Committed],
    in_doubt: &[Committed],
    lied: bool,
    reopen: &Reopen,
) -> Verdict {
    let mut v = Verdict::default();
    let acked_max = acked.iter().map(|c| c.version).max().unwrap_or(0);
    let doubt_max = in_doubt
        .iter()
        .map(|c| c.version)
        .max()
        .unwrap_or(acked_max);
    let mut fail = |class, message| v.violations.push(Violation { class, message });
    match reopen {
        Reopen::Panicked(msg) => fail(Class::Corrupt, format!("reopen panicked: {msg}")),
        Reopen::Refused(msg) => {
            v.refused = true;
            if !lied {
                fail(
                    Class::Corrupt,
                    format!("refused reopen after honest crash: {msg}"),
                );
            }
        }
        Reopen::Opened { version, state } => {
            let all: Vec<Committed> = acked.iter().chain(in_doubt).cloned().collect();
            let known = *version == 0 || all.iter().any(|c| c.version == *version);
            if !known || *version > doubt_max {
                fail(
                    Class::Corrupt,
                    format!("unknown version {version} (acked={acked_max}, doubt={doubt_max})"),
                );
            } else if &replay_to(&all, *version) != state {
                fail(
                    Class::Torn,
                    format!("recovered state at v{version} mismatches prefix"),
                );
            } else if *version < acked_max {
                if lied {
                    v.lost_after_lie = true;
                } else {
                    fail(
                        Class::Lost,
                        format!("acked commit lost: v{version} < {acked_max}"),
                    );
                }
            } else if *version > acked_max && *version < doubt_max {
                fail(
                    Class::Torn,
                    format!("in-doubt half applied: v{version} in ({acked_max}, {doubt_max})"),
                );
            }
        }
    }
    v
}
