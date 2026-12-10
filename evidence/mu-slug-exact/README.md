# mu10 round-8 Step 1: the Rust store serves exact capital-stored slug spellings

Branch: `vorflux/mu-slug-exact` = `cf0083b23edacb7e893e20c5ccac3ad286fd7a44`
(commits `e52daa5812` serving, `956e302791` seed freshness, `759aaf5c97` unpin, `f751b9ab44` adapter digests,
`cf0083b23e` tallies). Base: the pushed trunk `rust-engine/multiuser` = `39bb3153b0`.
Ruling: EMBER-mu10-r6-slug-push (due 2026-12-16).

Every count below was read from the named log in this directory.

## Done condition

The 4 stop pins at test/rust-stop-pins/lane-1.tsv lines 19-22 are REMOVED, and
test/engine-parity/slug-normalize.test.ts passes on all 5 arms with byte-identical output:

- PGLite + real Postgres 17 + embedded Rust: 17/0 (`slug-emb.log`)
- served env: 17/0 (`slug-served-env2.log`)
- served config: 17/0 (`slug-served-config3.log`)

## Revert table (red with the fix reverted, green with the fix)

| Fix | Reverted | Red | Green |
|---|---|---|---|
| e52daa5812: reads serve the exact stored spelling and writes change the row in place | all serving files checked out at 39bb3153b0, addon rebuilt | slug-normalize 13 pass / 4 fail, the capital cases refuse engine_capability_missing again (`rv1-embedded.log`) | 17/0 (`slug-emb.log`) |
| 956e302791: a commit-log store that committed nothing but its open rows is fresh for a seed | seed.rs checked out at 39bb3153b0, addon rebuilt | served-config 13 pass / 4 fail, the seeded cases refuse shadow_seed (`rv2-config.log`) | 17/0 (`slug-served-config3.log`) |

Fail-first: the 4 cases were the pinned stops at the base (rust-tally row `slug-normalize.test.ts 4 13`);
the base itself fails them unpinned, which is what the removed rows documented.

## Tallies (written by the tools, no hand pins)

- `rust-tally.ts --write` ran every parity file green on an idle machine and wrote
  `test/engine-parity/rust-tally.tsv`: slug-normalize 4/13 -> 8/9 (`rust-tally-summary.log` has every
  per-file line); six other rows were stale from the trunk's own last run and gained one case each
  (cli-reads-import 22->23, served-remote-access-control 1->2, served-remote-g1-household-members 1->2,
  served-remote-timeline 2->3, served-remote-write-requests 8->9, shared-skill-members 10/1 -> 11/1).
- `rust-managed-tally.tsv`'s slug-normalize row measured by the per-file managed run the lane's notes
  document (`managed-row-run.log` prints it): 4/13 -> 8/9.
- `bun test test/rust-parity-tally.test.ts`: 8/8.

## Gates at cf0083b23e

- `bun run typecheck` PASS; `bun scripts/regen-all.ts --check` all 25 artifacts fresh (after the adapter
  digests were regenerated for the changed store-member adapters); `bun test test/engine-parity/coverage.test.ts` 6/6.
- `cargo test -p gbrain-store --lib` 1958/0 and `cargo clippy -p gbrain-store -- -D warnings` PASS
  (`cargo-clippy-summary.log`).
- Round-7 core set green on the served arms: served-env 123/0 (`core-served-env.log`),
  served-config 123/0 (`core-served-config.log`).
- Managed pins on served-env: the ruled `cancel_write_request` pair fails and nothing else
  (`mgd-served.log`; the same pair fails at the trunk head 39bb3153b0).
- no-undo: 3/851, the known A pair plus `src/core/last-retrieved.ts`, which master #11339
  (2d91f8067435eddf6793735cebba49ef6a93141f) changed after the trunk's last master merge. The pushed
  trunk 39bb3153b0 fails identically (3/851), so the third file is base-owned, not this branch's undo;
  the trunk's next master merge carries it. No master merge ran this round (ruled out).
- #11305 hand check: all three files absent, as on master.

## Judgment calls (for the scoped pair to read)

1. The write members' wrapper-level legacy-spelling refusal is REMOVED, not just relaxed: the served
   arms run the store members in the owner process, where the stored-slug AsyncLocalStorage does not
   travel, so a scope-conditioned skip could not fire there. The store's own resolution (exact spelling
   when a page holds it, else the normal form) is the single authority, matching what the SQL engines'
   `withStoredSlug` write path produces on every op-layer write. Divergence left: a DIRECT
   engine.putPage by a held capital spelling updates that row in place on Rust, where the SQL engines'
   upsert would key the normal form; no parity case exercises a direct member write by a held spelling
   (the four cases write through the operation layer, and the full rust-tally run is green).
2. The case-4 tail reads pages and tags back with raw SQL on the SQL arms; the Rust engine has no SQL
   dialect (D18, a permanent named loss), so its arm reads the same facts through typed members
   (listPages with the deleted state, the snapshot's tags) and asserts the same expected values.
3. Seed freshness now skips every commit-log key: a store that committed nothing but its own open rows
   (the multi-user switch a config-route open records, and the log records they leave) stays fresh,
   because every write that leaves data behind also leaves a key the scan names.
