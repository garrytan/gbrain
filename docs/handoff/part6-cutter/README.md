# Part 6 member-edge audit and hub cutter (work in progress, not maintained)

These scripts found the member edges that `docs/handoff/parts-5-9-manifest.md`
(rust-engine/parts-manifest 5ab084ec85) does not record. They are handed over
for the manifest regeneration. They are not product code and are not wired
into CI. Work on the cutter stopped: the shared `cut <id>` tool replaces it.

## Inputs

- Master 3547379d06 (base) and a local merge of rust-engine/main 6c3983265b
  with master (the "gap" tree). The gap commit was never pushed; rebuild it
  with `git merge` of the two heads and pass its SHA as `--gap`.
- `prs.json`: file -> PR from the manifest (built by `parse.py`).
- `deps.json`: PR -> declared depends-on PRs from the manifest PR table
  (built by `deps.py`).
- `hub.json`: the hub files of manifest section 7.
- Paths `/var/tmp/p6/...` are hard-coded. `lib.ts` loads TypeScript from
  `/var/tmp/p6/rmain/node_modules/typescript/lib/typescript.js`; change it to
  your checkout's `node_modules`.

## Scripts

| File | What it does | Status |
|---|---|---|
| `parse.py` | Parses manifest file lists into `prs.json`. | Works. |
| `deps.py` | Parses the manifest PR table into `deps.json`. | Works. |
| `lib.ts` | Shared TypeScript AST helpers: imports, `engine.<member>` and `this.<member>` uses, members and paths named in strings. | Works. |
| `cut.ts` | Cuts one PR set onto a base: owned files from the gap, hub files reconciled by unit. With `--audit <out>` it computes the member-edge moves instead (below). | Audit works. The cut does not: the simulated 5.1 cut still had 369 tsc errors. |
| `cut2.ts` | Unit-level closure cutter (pulls the declaring unit of each needed member). | Experiment; unfinished. |
| `chain.sh`, `vtree.sh` | Cut a chain of PRs in order and typecheck each tree. | Depend on `cut.ts`; same status. |
| `edges.py` | Turns the audit output into `member-edges-part6.tsv`. | Works. |
| `prerun.sh` | Runs part 6 test files on the PGLite and Rust arms of rust-engine/main. | Works. |

## How the audit computes moves

1. For every `.ts` file in the gap tree, collect what it needs: imported
   files, and the file that declares or implements each BrainEngine member it
   calls (`engine.x`, `this.x`) or names in a string.
2. Source files: a needed file must sit in a PR inside the closure (declared
   depends-on, transitively) of every PR that uses it. If it does not, move it
   to the latest PR that is in every user's closure. Repeat to a fixed point.
3. Test files: move each test to the earliest PR whose closure holds its own
   PR and every PR it needs. If no PR holds them all, the row is `test-no-pr`.

Run used for the TSV (27 s):

```
bun cut.ts --base 3547379d0670ff71df8775c9c3dfab4e572453ad --set "<all PR ids>" \
  --out <scratch dir> --only none --audit audit3.tsv
python3 -I edges.py audit3.tsv audit3.tsv.tests member-edges-part6.tsv
```

Result on manifest 5ab084ec85: 137 source moves, 66 test moves, 29 tests that
fit no PR. One source file has no common PR at all:
`src/core/engine-sql/atom-backlog.ts`, used by PR-8, 6.8, 8.1 and 9.3. PR-8 is
cut on master and no part 6 PR depends on it.

## TSV columns

`kind` (source, test, test-no-pr), `file`, `pr_in_manifest_5ab084ec85`,
`pr_it_needs`, `prs_involved` (the users of a source file, or the PRs a test
needs outside its closure), `pinned_by` (up to 3-4 files with the member,
import or string that pins it).
