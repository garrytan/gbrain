# Seven ordering checks at 5cdd03f586

Master comparison: 3e081cd243. No product code changed for this check.

Correction to the earlier brief: all seven branch reads already have ORDER BY. Master had no corresponding order, or no corresponding read. The accepted proposal retains branch byte ordering; it does not remove sorting.

| Row | Read | Caller and consumption | Map/Set print check | Result |
|---|---|---|---|---|
| 1 | jobs-status.ts:44, countJobsByStatus | part56-carried-84-facade.ts:27 -> sync-cost-gate.ts:442-447. reduce sums the counts; sync-cost-gate.ts:506 prints the sum; :543/:551 serialize numbers. | No Map or Set. No rows are serialized by the product caller. | No output ordering dependence. |
| 2 | jobs-status.ts:67, readSourceJobCounts | facade:42 -> source-health.ts:404-420 builds jobCountsBySource. source-health.ts:286/:303 use .get(src.id). | Source output iterates sources, not the job-count Map. The Map only supplies key lookups. | No output ordering dependence. |
| 3 | jobs-status.ts:89, readEmbedBackfillBySource | facade:36 -> sync-status-report.ts:177-185 builds backfillMap. :242-244 use .get(src.id). | Output comes from sources.map at :212; no Map iteration reaches output. | No output ordering dependence. |
| 4 | eval-harness-reads.ts:91, TEXT_BEARING_COLUMNS_SQL / listTextBearingColumns | facade part8-82-facade.ts:57 -> scanTextColumns at :217-245. byTable Map constructs UNION arms. | Final SELECT orders every output field using SCAN_ORDER_SQL at :203/:243. No src product caller outside engine layers. | No current CLI/MCP/markdown output path. |
| 5 | eval-harness-reads.ts:189, SCAN_VISIBILITY_SQL hidden list | scanTextColumns at :220-222 checks hidden and joins it into an exception. | No Map/Set. Hidden-list order would reach error text if a caller exposed the exception. No current src product caller of scanTextColumns outside engine layers. | No current CLI/MCP/markdown output path; exception text is order-sensitive. |
| 6 | repair-busy.ts:25, REPAIR_BUSY_SQL.cursors | loadRepairBusySet, persistence/repair-busy.ts:61-70. The first cursor with a missing manifest causes an immediate return naming cursor.run_id. | Not a Map/Set print: first-element selection exposes order directly. repairBusyMessage at :89-93 and repairBusyError expose the text; fences.ts:280/:433 stores resolution; frontmatter.ts:574 uses opError. | FINDING. The run id in user-facing sync_in_progress text depends on fingerprint byte order. Master selected an unspecified row: no ORDER BY. Await owner ruling. |
| 7 | repair-busy.ts:27, REPAIR_BUSY_SQL.held | loadRepairBusySet builds new Set(heldPaths) at persistence/repair-busy.ts:64 and only calls held.has(entry.path) at :71. | The local held Set is never printed, spread, or serialized. Returned busy.paths/busy.slugs are queried with .has at :85, not iterated for output in the traced callers. | No output ordering dependence. |

Row 6 message: `the busy set could not be read (the manifest of sync run <run_id> is missing), so every candidate of the source is treated as in flight`. Branch cursor ordering uses `fingerprint COLLATE "C"`. Master persistence/repair-busy.ts:73-77 used an unordered checkpoint query. No stable master's order exists to copy.

Search covered src excluding shadow, engine wrappers, Rust members, and tests. Output analysis reaches the product consumption points above. The explorer did not execute a multi-missing-manifest reproduction, or trace CLI rendering beyond the error/resolution consumers. Do not call this end-to-end browser or CLI verification.

Mention-state documentation: 15922486ce clarifies that the Rust engine serves mention-pass reads. Four store write methods have no TypeScript caller; mention-pass writes still execute SQL. deletePurgedNameStoreRows reaches scrubPurgedGazetteerEntries. No runtime behavior changed.


## Owner ruling and preservation pin

The owner accepted all seven rows. Row 5 is a named exception-order limit with no current product caller. Row 6 retains byte order; master has no defined output order. A preservation pin at 74dff7ed4c creates two missing manifests with fingerprints a-1 and a0. PostgreSQL control confirms C: a-1,a0 and en_US: a0,a-1. All three arms name run-byte-first in the full repair message. No product ordering changed. See logs/batch3/d-pin.
