# Guard rows for 5.1a-5.1c: the cutter reproduces part 5 byte for byte

Local proof only. Nothing here was rebased or force-pushed. Pushed branches take master by plain merge.

- Start tree: part 5's merge of master 634caef4c1, commit c43d8fbc56, in a detached local worktree with its own `bun install --frozen-lockfile --ignore-scripts` node_modules (master 634caef4c1 adds the `@gskills/core` dependency).
- Moves applied (the three placement moves, as in cut-plan round p12):
  1. `test/held-embedding-approval.test.ts` restored from master (its deletion moves to 5.1i, where its `.serial` replacement lands).
  2. `scripts/build-pglite-fresh-schema.ts`: the fresh-schema activation-revision hunk lands in 5.1a (was 9.4).
  3. Guard rows come from `generator/guards.ts` as per-PR rows; each wiring PR removes its own rows.
- Commands:
  - `bun run regen:all --goldens`
  - `bun generator/guards.ts . --pr 5.1a-5.1c --chain PR-A,PR-B,PR-8,5.1a-5.1c,5.1d-5.1f,5.1g-5.3,5.4-5.10,6.1-6.8,7.1-7.6,8.1-8.7,9.1-9.4 --wiring generator/wiring.tsv --notes generator/module-size-notes.tsv --g b8820dcf10 --repo <repo> --no-regen`
- Result: guards.ts exit 0, every guard check passes. `git diff --name-only 314a3c8ae9` is empty and there are no untracked files: the whole tree equals part 5's guard commit 314a3c8ae9 (23 files: 15 generated files, 7 guard files, the held test).
- What guards.ts did: engine-raw-sql +1 row, core-world-reads +1, page-body-readers +24, module-size 4 ceilings set to the measured size, engine-sql-dynamic 32 entries copied from rust-engine/main in its order, orphan-modules 27 held rows added and 1 stale test-only entry removed.
- Two fixes to reach byte identity:
  - engine-sql-dynamic: guards.ts copied one entry more than part 5 (`UNBACKED_FACT_SQL`). The check passes without it, so guards.ts now drops every copied entry the check does not need. Part 5's 32 entries are the minimum.
  - module-size: the ceiling numbers matched, but each raised row also carries a reason. guards.ts now appends `; Rust engine <PR>: raised <old> -> <new> (measured): <reason>`. The reason text is an input (`generator/module-size-notes.tsv`, one row per PR and file); for 5.1a-5.1c the 4 reasons are part 5's words. A raised row with no reason row fails the step, so every later PR needs its reasons written, or `--generic-notes`.
- Row lifetime: before it adds rows, guards.ts removes every held orphan row whose wiring PR is at or before the current PR, and fails if that module is still an orphan. It also fails if a held row names a later PR but the module is already wired.
- Wiring table: `generator/wiring.tsv`, 83 rows (from PR, module, wiring PR). Its 27 rows for 5.1a-5.1c are part 5's 27 held rows. No row is unwired at 9.1-9.4.
- Toolchain: Bun 1.4.5.
