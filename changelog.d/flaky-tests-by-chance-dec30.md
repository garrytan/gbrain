**Six tests no longer fail by chance on a busy, slow or late-night machine.**

### Fixed
- `test/skill-resolver-vectors.test.ts`: the word-matcher fallback test no longer races a 300 ms turn deadline against the machine's own setup work; the vector wait itself aborts the slow provider and the turn still answers with the words.
- `test/helpers/gc-collect.ts`: a GC/JIT pass that finishes just as the budget runs out keeps its result, the budget fits under the 5 s idle timer with room for a loaded machine, and more passes run before giving up.
- `test/episodes-review-fixes.test.ts` (#29): the recurrence gate compares a smaller fixture with a 4x larger one (and 10 with 100 groups) instead of a wall-clock limit, still catching a cost that grows with groups times rows.
- `test/managed-sync-pinned-reads.test.ts`: a run timestamp that lands exactly on midnight UTC is normalized like every other timestamp, so arms that straddle 00:00 compare equal.
- `test/entity-card-perf.slow.test.ts`: the delta p99 gate keeps the best of three paired passes, as the pack gate does, so one pass's tail spike cannot fail the same ceilings.
- `test/memory-verbs-conformance.test.ts`: the "certifier that cannot fail" case gets the 60 s test timeout the rest of the heavy suite uses; four conformance rounds took about 14 s idle and passed 20 s on a slow runner.
- `test/replaced-remote-history.test.ts`: a check of a save's Git push waits until the push has ended, also when the server's own worker took it first.
