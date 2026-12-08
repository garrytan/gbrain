# 5.1a-5.1c: part 5 cutter input check (Sat Dec 5, 2026, 9:13 PM PST)

Input: vorflux/part5-1-cutter-input at 497d702dbb (smokes) and 314a3c8ae9 (guard rows).

- UNCALLED +69/-0 and the 69 seeded-PGLite smokes: the cutter reproduces
  test/engine-surface-coverage.test.ts byte for byte on the cut 5.1a-5.1c tree
  (`bun uncalled.ts <cut-5.1c> --smokes <dir with uncalled-smokes/5.1a-5.1c.ts>`).
  sha256 of part 5's file and of the cutter output: f7c96cd2629e63b3c46ce7076f2a497af8b69340bf2607a0bfe431f6e33b7c13
- On the cut tree (pinned master e5bdba554e): bun test test/engine-surface-coverage.test.ts
  80 pass / 0 fail; tsc on that file: 0 errors.
- Code: a 3-way merge of the cut with master 634caef4c1 gives part 5's 6 conflict files;
  the result differs from part 5's merge c43d8fbc56 only in those 6 resolutions and the
  regenerated src/core/pglite-schema.generated.ts.
- Guard rows (314a3c8ae9): not yet reproduced byte for byte. Differences are listed in the
  trunk lead's DECISION reply.
