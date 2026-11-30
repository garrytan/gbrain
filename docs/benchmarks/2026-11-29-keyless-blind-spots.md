# gbrain's people undo and its Rust swap plan, checked with no API key: three gaps at v0.60.787.0

- **We learned that undoing a new person page, a hold or a reject in gbrain puts the brain back exactly.** On 3 seeded
  brains, 9 of 9 of those round trips left every fact, page, link, timeline entry, alias, tag, identity decision and
  trust proposal the owner can see as it was. A world-scoped remote search never found a candidate's private canary
  before the action, while it was in place or after the undo, and a remote read of each new page did not show it;
  those probes look for the canaries in chat facts, not for other private fields. You can let an agent propose person
  pages from chat and undo its mistakes without leaving residue.
- **We learned that undoing a merge into a page you curate lowers that page.** In 6 of 6 merge round trips the facts
  and aliases came back, but the owner page dropped from "your notes" (`operator_curated`) to "written by an agent"
  (`agent_written`), kept a pending proposal to lower it, and had its timeline rewritten into the body. Owner edits
  made between the merge and the undo survived. Until gbrain fixes it, re-raise the page's tier after a merge undo.
- **We learned that gbrain's swap plan says READY for a Rust store whose follower has stopped.** 53 of 69 adversarial
  cases across both layers were refused (37 of 50 in the readiness evaluator, 16 of 19 in the full plan), but 16 read
  READY: a stopped follower, a store that needs a reseed, and negative or out-of-range
  counts. Both passing controls read READY. Treat a swap plan's READY as one check, and confirm the follower is running
  before you swap.

Both checks run in CI on every pull request, need no key, and finish in about 20 seconds together. They report, and
do not yet block a merge: their rules wait on gbrain fixes. gbrain is Garry Tan's own project.

## Results at v0.60.787.0

gbrain v0.60.787.0 ([`3174db8e7`](https://github.com/garrytan/gbrain/tree/3174db8e7b0ed275ae68d198d2ae5fc0ed7eea4a)),
receipts in [2026-11-29-keyless-blind-spots/](2026-11-29-keyless-blind-spots/), run from evals commit `471ea3542` with
a clean tree.

### People round trips (`people-merge-round-trip`)

gbrain lists people who keep coming up in private chat facts as candidates (`gbrain people candidates`). The owner can
promote one to a new private page, merge one into an existing page with an alias, hold one as a mixed name or reject
one, and each has an undo. Dev seeds 1 to 3, five round trips per seed:

| Round trip | Came back | Facts | Links | Timeline | Aliases | Tags | Decisions | Pages changed | Tier lowered | Proposals left | Orphans | Owner edits lost | Privacy leaks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Promote to a new page, undo | 3 of 3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Merge into owner page, undo | 3 of 3 | 0 | 3 | 0 | 0 | 0 | 0 | 3 | 3 | 3 | 0 | 0 | 0 |
| Merge, owner edits, undo | 3 of 3 | 0 | 3 | 0 | 0 | 0 | 0 | 3 | 3 | 3 | 0 | 0 | 0 |
| Hold, undo | 3 of 3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Reject, undo | 3 of 3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

"Came back" means the action did what it says and its undo succeeded with the candidate listed again, unheld, with all
six of its facts: 15 of 15. The other columns count rows that differ after the undo from before the action. The link in
each merge row is a `mentions` link to the company, derived from the timeline gbrain wrote into the page body. In the
merge-with-edits row the owner's own timeline edit changes that page's timeline on purpose, so the timeline field is
left out of the page comparison and the rest of the page is still compared; the page change it counts is the
`trust_tier: agent_written` marker gbrain adds to the owner page's frontmatter.

### Swap plan adversary (`swap-plan-adversary`)

| Layer | Controls READY | Adversarial cases | Read READY | Which |
|---|---|---|---|---|
| Readiness evaluator | 1 of 1 | 50 | 13 | follower state `stopped` or `needs_reseed` with caught-up numbers (2); a negative privacy divergence, panic, fingerprint mismatch, unexplained write, rust_error, trigram disagreement, lag, queue, gap row or missing-capability count (10); vector recall of 1.5 (1) |
| Full plan on shadow files | 1 of 1 | 19 | 3 | a follower file last written 10 minutes ago, one written 2 hours ago (a killed follower), and a seed copied without digests (needs a reseed) |

The cases refused cover zeroed and missing evidence, stale and future times, a follower behind or with an invalid
watermark, write windows lost in a crash, an older-build writer, two writer hosts, a team brain, evidence from an
earlier epoch, a new addon hash, eval gates that are provisional, for another commit, addon, tag or store format, or
with a gate not run, a follower file for another seed, shadow mode switched off and an epoch that rotates mid-plan.

## gbrain bugs found

Recorded in [the bug ledger](2026-10-01-wave-bugs.json) and sent to gbrain with standalone repros on 2026-11-29. Each
was also present on gbrain master `d36323c0c8` that day.

1. **people-merge-round-trip-1: a merge undo lowers the owner page.** `bun eval/runner/people-round-trip.ts --seeds 1`.
   Promote and undo both write the owner page through plain `put_page`, which lowers it as an agent edit. Expected:
   the page keeps `operator_curated` and its body, and no proposal is pending.
2. **swap-plan-adversary-1: readiness never reads `follower.state`.** `bun eval/runner/swap-plan-adversary.ts`, cases
   E30, E31, P12 to P14. gbrain's design says caught-up following can never be waived, and its status document says a
   stopped shadow's criteria fail on that evidence. The check reads only lag, queue depth and the watermark, which a
   killed follower's last file still shows as caught up.
3. **swap-plan-adversary-2: malformed counts pass.** Same command, cases E32 to E41 and E46. The readiness module says
   a malformed field is missing, but it accepts any finite number and checks counts with `> 0`. Low severity: it needs
   a faulty producer or a hand edit.

## Documented limits (not bugs)

- A swap plan that reads READY is not a swap. The swap itself drains the follower and compares digests, which would
  likely catch a stale store; this category tests only the read-only plan.
- A read-op minimum of 0 on a single read class reads READY. gbrain counts only the read classes it saw, so this is by
  design and is not a case.
- The merge undo re-inserts alias rows with new row ids, and moved facts keep the undo's write attribution. Neither is
  visible to the owner, so neither is scored.
- A tag whose recorded source changed from `frontmatter` to `added` is reported (`tag_source_changed`) but not scored:
  it is provenance a later frontmatter sync reads, not something the owner sees.

## How it works

**People round trips.** Each seed builds one brain on in-memory PGLite through gbrain's own modules
([generator](../../eval/generators/people-round-trip-gen.ts), [runner](../../eval/runner/people-round-trip.ts),
[scorer](../../eval/runner/people-round-trip-score.ts)). Two companies and two owner pages are imported from markdown
and raised to `operator_curated`, each owner page with aliases, a tag, a `works_at` link and a structured timeline
entry. Four private conversation pages follow, and `runExtractConversationFactsCore` turns them into facts with an
injected extractor, so no model is called. That gives five candidates, each named in six facts across four
conversations and thirteen days, each fact set carrying one canary token. Before any action the runner checks that every
candidate is listed with all its facts, that a world-scoped remote reader finds a public control token and no canary,
and that two settled snapshots match. Each round trip then snapshots what the owner can see (pages, facts without write
attribution, links by slug, timeline entries, aliases, tags, identity decisions, pending trust proposals and trust
tiers), acts, probes privacy, undoes, drains gbrain's projections, and compares. "Privacy leaks" counts the canaries a
world-scoped remote search or a remote read of a new page returns; it does not look for owner-page text or a new page's
title and frontmatter.

**Swap plan adversary.** The [case catalog](../../eval/generators/swap-plan-adversary-cases.ts) holds one passing
control and the adversarial cases for each layer. The evaluator layer changes one field of a complete passing status
document per case and calls `evaluateReadiness` at a fixed clock after the dated policy override expires. The plan layer
writes a real shadow directory under a fresh `GBRAIN_HOME` with gbrain's own writers, builds the status document with
`shadowStatusDocument` on a PGLite primary with one writer observation, and calls `planEngineSwap`. Fields that cannot
come from files (the read ledger, search arms, write comparison counts, privacy and child counts) get passing values;
the write evidence gbrain does read from shadow files (lost write windows, unresolved replays, pending markers) is kept,
though no plan case writes it yet, so those paths are covered only at the evaluator layer (E27 to E29). Only gbrain's
typed `engine_swap_refused` counts as a refusal; any other exception is a harness error.

## In CI

Both categories are tier H in [the registry](../../eval/registry.ts) and run in the offline shard on every pull request
(measured at 16.6 s and 3.9 s through `bun eval/runner/all.ts --only <id>`). Their promotion rules were frozen on
2026-11-29 with this page, before any counted run, and are held: they are evaluated and printed, but do not gate,
until a gbrain re-pin carries the fixes. The rule values stay as frozen.

## Disclosures

gbrain is Garry Tan's own project.
