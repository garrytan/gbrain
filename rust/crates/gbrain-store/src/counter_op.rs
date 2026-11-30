//! A pending update of an 8-byte little-endian i64 counter (absent = 0), made of adds
//! (`add_i64`) and add-or-removes (`add_i64_or_remove`). A writer keeps one per key without
//! reading the counter, and two of them combine exactly, adds wrapping as the store's do: an add
//! after an add-or-remove that removed the record starts from zero, as the calls one after the
//! other do.

/// The calls in order, each `(delta, remove)`: add `delta`, then, with `remove`, remove the
/// record when the value is zero or less (a removed record reads as zero). An add is merged into
/// the call after it, which is exact, so every call but the last removes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CounterOp {
    steps: Vec<(i64, bool)>,
}

impl CounterOp {
    /// `add_i64(delta)`.
    pub(crate) fn add(delta: i64) -> Self {
        CounterOp {
            steps: vec![(delta, false)],
        }
    }

    /// `add_i64_or_remove(delta)`.
    pub(crate) fn add_or_remove(delta: i64) -> Self {
        CounterOp {
            steps: vec![(delta, true)],
        }
    }

    /// This one, then `next`, as one operation.
    pub(crate) fn then(&self, next: &CounterOp) -> CounterOp {
        #[cfg(test)]
        STEPS_COPIED.with(|c| c.set(c.get() + self.steps.len()));
        let mut op = self.clone();
        op.append(next);
        op
    }

    /// `next` added to the end of this operation in place: the same operation as `then`, without
    /// copying the steps already here (a writer that adds to one counter many times stays linear).
    pub(crate) fn append(&mut self, next: &CounterOp) {
        let mut rest = next.steps.iter().copied();
        if let Some(last) = self.steps.last_mut()
            && !last.1
            && let Some((delta, remove)) = rest.next()
        {
            *last = (last.0.wrapping_add(delta), remove);
        }
        self.steps.extend(rest);
    }

    /// The counter after this operation on `value`; `None` when the record is removed.
    pub(crate) fn apply(&self, value: i64) -> Option<i64> {
        let mut value = Some(value);
        for &(delta, remove) in &self.steps {
            let next = value.unwrap_or(0).wrapping_add(delta);
            value = (!(remove && next <= 0)).then_some(next);
        }
        value
    }

    /// The same update as calls of `add_i64` (`Ok`) and `add_i64_or_remove` (`Err`), in order.
    pub(crate) fn calls(&self) -> Vec<std::result::Result<i64, i64>> {
        self.steps
            .iter()
            .map(|&(delta, remove)| if remove { Err(delta) } else { Ok(delta) })
            .collect()
    }
}

#[cfg(test)]
thread_local! {
    /// How many steps `then` copied on this thread (tests count copies to keep composition linear).
    pub(crate) static STEPS_COPIED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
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

    /// Composition and the call form agree with the operations one at a time,
    /// for every triple of small adds and add-or-removes on every small start.
    #[test]
    fn combined_operations_match_the_operations_one_at_a_time() {
        let ops = all();
        for a in &ops {
            for b in &ops {
                for c in &ops {
                    let combined = a.then(b).then(c);
                    assert_eq!(combined, a.then(&b.then(c)), "{a:?} {b:?} {c:?}");
                    for start in -4..=4 {
                        let want = run(start, &[a.clone(), b.clone(), c.clone()]);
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
                .then(&CounterOp::add(1))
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
                    let combined = a.then(b).then(c);
                    for start in starts {
                        let want = run(start, &[a.clone(), b.clone(), c.clone()]);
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
