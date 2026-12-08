# Late-member check on plan p15c

Command (from ms8): `bun cutter/latemember.ts --plan rounds/p15/cut-plan.json --tsv <out>`.

- p15 and p15c: 459 findings each, the same rows. The p15c table moves change no late-member finding.
- With `cutter/late-member-allow.tsv` (Option 1: the 25 purge-registry rows, 17 members at 8.1-8.5): 434 findings.
- New against p14: 5 rule A findings and 16 rule B findings. The B rows are a relabel only: `managed_persistence` is still reported from 8.4, and its lagging member is now `worktreeClaimStore` (was `beginSnapshotRead`, moved to 6.5).

## Reach of the 5 new rule A findings

All five come from E1 moving `belief/state.ts`, `facts/purge.ts` and `persistence/sync-prepare.ts` to 5.1a. On the Rust arm, a member that is in `RUST_ENGINE_MEMBERS` but not yet in `STORE_MEMBERS` is a `refuse` stub that rejects with `capabilityMissing` (rust-engine.ts, the loop after `rustMemberCapability`). No raw SQL runs and nothing is written.

| finding | member, served from | reached by | outcome on the Rust arm before it is served |
|---|---|---|---|
| belief/state.ts:90 | readBeliefStateRows, 8.5 | belief ledger, retier and purge reads (`readBeliefState`) | typed capability refusal on a read. On p14 the file was master text at these cuts, so the same call stopped on the typed raw_sql refusal. Same user outcome. |
| belief/state.ts:143 | readBeliefFactsById, 8.5 | the same reads (`readFactsById`) | the same as the row above |
| facts/purge.ts:244 | readPageSnapshot (the probe shows it served from 5.1a) | `rewritePageBodies(tx, ...)`, inside the purge transaction | no gap at runtime. The probe of every cut has the member in STORE_MEMBERS from 5.1a; the static row names the later whole-file placement of pages.ts. |
| facts/purge.ts:368 | sweepSegments, 5.3 | `purgeSegmentStorage(tx, ...)`, inside the purge transaction | not reachable before 5.3: a Rust transaction needs the `transactions` capability, reported from 6.5. From 5.1h the purge pre-write check (fact-purge-path-members.ts) also refuses first. |
| persistence/sync-prepare.ts:1025 | updateSlug (the probe shows it served from 5.1a) | the `apply(tx, ...)` step of a renamed page in sync | not reachable on the Rust arm before 6.5 (transactions), and served from 5.1a in the probe |

So none of the five can write on a Rust brain before its member is served. Two (state.ts) are typed refusals on reads; three cannot be reached before the member is served.
