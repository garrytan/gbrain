# Rollback after new writes on Rust (design note)

## What happens at master 5a8279cca5

A brain moves from PGLite to the Rust engine. The user writes on Rust, then goes back to PGLite.
`recovery-drills/rollback-after-writes.test.ts` models this with temp brains (master has no swap run, so the test writes
the swap-time copy into the Rust store directly):

| Test | Result at master |
|---|---|
| Before rollback: PGLite holds the swap-time brain, Rust holds the swap-time brain plus the new writes | pass |
| Routes: `gbrain engine swap --to pglite` refuses `invalid_params`; `gbrain migrate --to pglite` on the Rust brain refuses `engine_capability_missing` and creates nothing | pass |
| Kept: after the config points at PGLite again, PGLite answers with the swap-time brain, and the Rust store is unchanged | pass |
| RED: after the rollback, PGLite holds the writes made on Rust | fail |

The red diff names what is lost:

- `notes/alpha` edit made on Rust: PGLite answers `Alpha before the swap.`
- `notes/gamma`, created on Rust: absent on PGLite.
- tag `rust-tag` added to `notes/beta` on Rust: absent on PGLite.

What is kept: every page, tag and body from swap time, on PGLite; and every Rust write, in the Rust store file, which
the rollback leaves as it was. Nothing is deleted, but the Rust writes are invisible on PGLite.

The one rollback a user can do at master is a config edit. Nothing refuses it, and nothing warns that the Rust store
holds newer writes. So the loss is silent.

## Fix design

The fix is part 9's failback, not a change on this branch. This note names what it must cover, from the part 9 branch
(`origin/vorflux/part9-handoff-2`, `src/core/engine-swap/failback.ts`):

1. Copy back, then prove. Failback reads both engines through `BrainEngine` read calls, writes every page part, fact,
   open loop, config key and source that differs into the old primary under the swap run's write fence, and reads both
   engines again. They must agree before the config switches. The Rust store is never written and stays the recovery
   point. This turns the RED test green for pages and tags.
2. Accepted losses, shown with counts before any write: `page_version_collapse` (a page changed on Rust gets one new
   version on the old primary, not each Rust version) and `new_row_ids` (a page created on Rust gets a new row id).
3. Refusals (`failback_unavailable`, nothing written): a segmented body changed on Rust, image chunks, any fact added
   after the swap (`FACT_COLUMNS_WITHOUT_READ`: no read call returns those columns), and a source removed on Rust.
   A user who runs fact extraction on Rust cannot fail back until facts have a full read call.
4. Known limits in part 9: files without a page are not listed, and shadow digests are not updated after the swap.

Two more points the fix needs, from this test:

- Close the silent route. After a swap, the old primary stays fenced at cutover: part 9's
  `src/core/engine-swap/fence.ts` refuses every write that does not carry the swap run. Reading the code, the fence
  does not refuse reads, so a hand edit of the config back to the old engine would serve swap-time answers without a
  warning. Proposal: when the config names an engine whose database holds a graduation row at `cutover`, refuse to open
  it for normal use and point to `gbrain engine swap --to <engine>`. Not run; this reads part 9 code only.
- Rerun this test on part 9 with the rollback step changed to failback. The kept and lost lists then become the
  accepted-loss list above, and the RED test turns green for pages and tags.

No stored-format change is needed for any of this.
