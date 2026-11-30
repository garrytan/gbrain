//! A pending update of an 8-byte little-endian i64 counter (absent = 0), made of adds
//! (`add_i64`) and add-or-removes (`add_i64_or_remove`). A writer keeps one per key without
//! reading the counter, and two of them combine exactly: an add after an add-or-remove that
//! removed the record starts from zero, as the calls one after the other do.

/// The counter becomes `max(value + add, floor)`, and the record is removed when `remove` is set
/// and that is zero or less.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CounterOp {
    add: i64,
    floor: Option<i64>,
    remove: bool,
}

impl CounterOp {
    /// `add_i64(delta)`.
    pub(crate) fn add(delta: i64) -> Self {
        CounterOp {
            add: delta,
            floor: None,
            remove: false,
        }
    }

    /// `add_i64_or_remove(delta)`.
    pub(crate) fn add_or_remove(delta: i64) -> Self {
        CounterOp {
            add: delta,
            floor: None,
            remove: true,
        }
    }

    /// The lowest value a later operation sees after this one: a removed record reads as zero.
    fn floor_seen(self) -> Option<i64> {
        if self.remove {
            Some(self.floor.map_or(0, |m| m.max(0)))
        } else {
            self.floor
        }
    }

    /// This one, then `next`, as one operation.
    pub(crate) fn then(self, next: CounterOp) -> CounterOp {
        let carried = self.floor_seen().map(|m| m.wrapping_add(next.add));
        let floor = match (carried, next.floor) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        CounterOp {
            add: self.add.wrapping_add(next.add),
            floor,
            remove: next.remove,
        }
    }

    /// The counter after this operation on `value`; `None` when the record is removed.
    pub(crate) fn apply(self, value: i64) -> Option<i64> {
        let sum = value.wrapping_add(self.add);
        let value = self.floor.map_or(sum, |m| sum.max(m));
        (!(self.remove && value <= 0)).then_some(value)
    }

    /// For an admission below `cap`: the delta `d` such that the counter after this operation is
    /// below `cap` exactly when the value before it plus `d` is (a removed record counts as
    /// zero), so it can be admitted without a read. `None` when the floor alone keeps it at or
    /// above `cap`: then the value decides, and a read is needed.
    pub(crate) fn below_shift(self, cap: i64) -> Option<i64> {
        match self.floor_seen() {
            Some(m) if m >= cap => None,
            _ => Some(self.add),
        }
    }

    /// The same update as calls of `add_i64` (`Ok`) and `add_i64_or_remove` (`Err`), in order,
    /// for a writer that takes only those.
    pub(crate) fn calls(self) -> Vec<std::result::Result<i64, i64>> {
        match (self.floor, self.remove) {
            (None, false) => vec![Ok(self.add)],
            (None, true) => vec![Err(self.add)],
            // max(v + add, m) is the add-or-remove of add - m (a removed record reads as zero),
            // then + m; with `remove` and m <= 0 it is the add-or-remove of add alone, and with
            // m > 0 it never reaches zero.
            (Some(m), true) if m <= 0 => vec![Err(self.add)],
            (Some(m), _) => vec![Err(self.add.wrapping_sub(m)), Ok(m)],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(start: i64, ops: &[CounterOp]) -> Option<i64> {
        let mut value = Some(start);
        for op in ops {
            value = op.apply(value.unwrap_or(0));
        }
        value
    }

    fn all() -> Vec<CounterOp> {
        let mut out = Vec::new();
        for d in -3..=3 {
            out.push(CounterOp::add(d));
            out.push(CounterOp::add_or_remove(d));
        }
        out
    }

    /// Composition, the admission shift and the call form agree with the operations one at a time,
    /// for every triple of small adds and add-or-removes on every small start.
    #[test]
    fn combined_operations_match_the_operations_one_at_a_time() {
        let ops = all();
        for a in &ops {
            for b in &ops {
                for c in &ops {
                    let combined = a.then(*b).then(*c);
                    assert_eq!(combined, a.then(b.then(*c)), "{a:?} {b:?} {c:?}");
                    for start in -4..=4 {
                        let want = run(start, &[*a, *b, *c]);
                        assert_eq!(combined.apply(start), want, "{start} {a:?} {b:?} {c:?}");
                        let mut by_calls = Some(start);
                        for call in combined.calls() {
                            let before = by_calls.unwrap_or(0);
                            by_calls = match call {
                                Ok(d) => Some(before.wrapping_add(d)),
                                Err(d) => Some(before.wrapping_add(d)).filter(|v| *v > 0),
                            };
                        }
                        assert_eq!(by_calls, want, "calls: {start} {combined:?}");
                        for cap in -2..=3 {
                            let seen = want.unwrap_or(0);
                            if let Some(d) = combined.below_shift(cap) {
                                assert_eq!(
                                    start + d < cap,
                                    seen < cap,
                                    "{start} {combined:?} {cap}"
                                );
                            } else {
                                assert!(seen >= cap, "{start} {combined:?} {cap}");
                            }
                        }
                    }
                }
            }
        }
    }

    /// At the ends of the range the combined operation and its calls leave what the operations one
    /// at a time leave, adds wrapping as the store's do: i64::MAX, then an add-or-remove of 0 (the
    /// record stays), then +1 wraps to i64::MIN.
    #[test]
    fn combined_operations_wrap_as_the_operations_one_at_a_time() {
        assert_eq!(
            CounterOp::add_or_remove(0)
                .then(CounterOp::add(1))
                .apply(i64::MAX),
            Some(i64::MIN)
        );
        let mut ops = Vec::new();
        for d in [i64::MIN, -1, 0, 1, i64::MAX] {
            ops.push(CounterOp::add(d));
            ops.push(CounterOp::add_or_remove(d));
        }
        let starts = [i64::MIN, i64::MIN + 1, -1, 0, 1, i64::MAX - 1, i64::MAX];
        for a in &ops {
            for b in &ops {
                for c in &ops {
                    let combined = a.then(*b).then(*c);
                    for start in starts {
                        let want = run(start, &[*a, *b, *c]);
                        assert_eq!(combined.apply(start), want, "{start} {a:?} {b:?} {c:?}");
                        let mut by_calls = Some(start);
                        for call in combined.calls() {
                            let before = by_calls.unwrap_or(0);
                            by_calls = match call {
                                Ok(d) => Some(before.wrapping_add(d)),
                                Err(d) => Some(before.wrapping_add(d)).filter(|v| *v > 0),
                            };
                        }
                        assert_eq!(by_calls, want, "calls: {start} {a:?} {b:?} {c:?}");
                    }
                }
            }
        }
    }
}
