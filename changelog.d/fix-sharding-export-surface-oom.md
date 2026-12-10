**Isolate heavy export-surface tests across CI runners and cut their memory use so unit shards stay within 16 GB.**

### Fixed
- Isolate `test/export-surface-normalization.test.ts` and `test/export-surface-golden.test.ts` across separate CI runners so memory-heavy unit tests do not land on the same 16 GB machine.
- Scope synthetic export-surface probes to their probe subpath and release finished compiler heaps between runs, cutting peak memory from 12.6 GB to 3.9 GB on normalization tests and from 8.5 GB to 4.3 GB on golden tests.
