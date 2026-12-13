## What changed

**Move a brain to the Rust engine and back.** `gbrain engine swap --to rust --yes --expect <hash>` moves a PGLite or Postgres brain to the opt-in Rust engine. It runs the plan you approved by its hash: it writes a verified recovery checkpoint, fences the old brain against writes, copies what the shadow missed, checks that every table matches on both engines, switches the config, and has a fresh `gbrain` process confirm the brain opens on the Rust engine. A failed check puts the old engine back at once. `--status` shows a stopped run and `--resume` continues it. Failback (`gbrain engine swap --to <old engine>` after a swap) copies the Rust store back to the old primary.

**Refusals before anything changes.** A swap is refused while the brain has remote callers, while another process holds the brain, while a variable or service still selects the old engine, and when the source database has a partition layout the copy cannot carry (`unsupported_partition_layout`: a foreign-table partition in any schema, or a partition leaf in another schema).

**Store identity.** The swap checks that the Rust store it switches to is the store its final verification compared. A store replaced after that check stops the run before the switch (`store_replaced`); a verified store put back goes on from its verification.

**Row order.** Every ORDER BY that this part had changed to byte order (`COLLATE "C"`) is back to master's text. Three lists that part 8 had moved onto byte-order members print in master's order again on PGLite and Postgres: the token names bound to no member in `gbrain access serves`, the sources holding an ambiguous slug in `gbrain quarantine clear`, and the slugs the refusal breaker holds back in `gbrain doctor`. Lists whose order differs between a Postgres brain with a non-C collation and the Rust engine (byte order) are named in the swap plan's `collation_order_differs` report and in `internal/docs/designs/RUST_ENGINE_INTERFACES.md` "Text order"; these three lists are now named there too.

## Why

The Rust engine plan of record (internal/docs/designs/RUST_ENGINE.md) lands in parity-gated parts. This part gives a brain a way onto the Rust engine and a way back, with output that stays byte-identical on the engines it already had.

## Blast radius

Opt-in only: nothing runs until someone runs `gbrain engine swap`. PGLite and Postgres brains that never swap send master's statements.

## Known residuals

- **A double replacement under the fence.** If the verified store is replaced, put back, and verification was already rebound to the other store, `--resume` can fail verification under the run's own write fence. The run stops before the switch.
- **The identity-check window.** A short window remains between the last store identity check and the config publish. An unverified store put at the path inside that window could take writes; after the publish, the switched step refuses it before it accepts the brain.
- **Partition attached during the fence install (fixed).** A partition leaf attached after the layout check passes and before the fence installs used to fail with a plain error. It now gets the typed `unsupported_partition_layout` refusal, and the swap still fails closed.

- **Incomplete collation report for `extract --grammar`.** This caller uses `listSlugHolderSourceIds`, whose Postgres order can differ from Rust byte order. The swap collation report does not name this caller. This report limitation remains unchanged.

## Named losses and doc changes

- **No origin marker for a page purged on Rust (the 6712 loss).** When failback finds a page absent on the Rust engine, it deletes the page on the old primary under the write fence, as `migrate-engine` copies do, and writes no origin marker for that delete. rust/README.md "Named losses of engine-swap failback" names it.
- **Failback links (`listPageLinksForFailback`).** Failback reads each page's links through `listPageLinksForFailback`, which keeps the links of a page soft-deleted on the Rust engine and links whose far end is soft-deleted, hidden by rederive, or private, on all three engines.
- **`unsupported_partition_layout`.** docs/reference/error-codes-catalog.md and docs/guides/engine-swap.md (`#unsupported_partition_layout`) now say which layouts are refused and how to repair them before a retry.
- **Rust byte order.** The Rust engine sorts text in byte order. A Postgres brain with a non-C collation keeps its collation's order, as on master. The swap report names each list that can change order.

<details><summary>Agent notes</summary>

## Approvals
| Ask | His words | By | Scope |
|---|---|---|---|
| Rust engine part PRs at about 15K source lines, parity-gated, byte-identical output, reviewer-merged | "Do it" (Dec 2) | Owner go-ahead | The Rust engine plan of record (internal/docs/designs/RUST_ENGINE.md) |

- Owner go-ahead, Dec 7 2026: each part lands after a Gemini carbon and neon review and no open must-fix finding
- Owner go-ahead, Dec 9 2026: full PR CI on the exact head replaces the full local test run

This PR was opened through the sandbox's GitHub login; GitHub shows the repository owner's account as author.

### Testing
At `85e94d0649`: all 11 gates pass. The 16-file PGLite/Postgres/Rust list passes. The 155-file sweep has 6 pre-existing red files. Census returns 123: 2814 pass, 51 skip, 47 todo, 5 fail (the same pre-existing part 8 cases).

The three master-order callers have red/green/revert-red evidence: 33 pass / 6 fail, then 130 pass / 0 fail on PGLite and Postgres, then 33 pass / 6 fail. The partition attach race has 16/1, 17/0, 16/1. Related race tests: PGLite 89 pass / 39 skip / 0 fail; Postgres 148 pass / 0 fail.

The first final check at `e0ac6b83c7` found three stale generated artifacts. Their regeneration passed at the final head. The original run stopped before sweep/census; no code changed beyond generator output.

### Review evidence
<each round: reviewer model, effort, inputs read, the change it covered, its findings and where each landed>

### Disclosures
<second-family review state; skipped or red checks with their owners>

```gstack-ship-receipt
<pasted byte for byte from /ship on the final pushed head; not run yet>
```

</details>
