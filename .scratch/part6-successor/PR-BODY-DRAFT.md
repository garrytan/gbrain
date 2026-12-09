Rust now serves typed diagnostics, source maintenance, link state, and usage reads without raw SQL on these paths.
This builds on part 5, PR 11311: https://github.com/garrytan/gbrain/pull/11311.
The Rust engine stays opt-in. Remote access-control support is not part of this change.

<details><summary>What and why</summary>

## What

Adds typed engine methods for diagnostics and their required producers. Source renaming preserves source identity, pages, and configuration. Equal-cost usage rows now sort by model, then phase. The existing non-tied usage output remains byte-identical at 904 bytes.

Classifies diagnostics reads explicitly. New writes keep fail-closed shadow invalidation until a complete relation plan exists.

## Why

These typed methods remove raw-SQL refusals from the covered Rust diagnostic paths while retaining the SQL engines as parity references.

## Scope and limits

- Catalog foreign-key introspection still refuses with `engine_capability_missing/raw_sql`; part 6 owns this limit through December 21, 2026 PST.
- Remote MCP `access_control` remains refused. Part 6b owns that work.
- No default-engine switch, readiness threshold, or evaluation gate changes.
- No native binding definitions change in the own cut.
- Source cap before dependency landing: cut +3,109/-42; accepted previous-trial own +2,907/-257. Refresh counts before publication.
- Previous-trial inherited source +15,717/-823 stays separate. Refresh inheritance after prerequisites land.

</details>

<details><summary>Discrimination and tests</summary>

## Discrimination test

The carried rename probe failed on all three engines before the implementation, then passed. The populated usage probe also failed on all three engines before the implementation.

The diagnostics classification regression failed on the cut before the fix. Four write-map coverage tests then passed with 202 assertions. Reverting the production classification reproduced one executed assertion failure. Restoring it made the registry set pass on trial-2.

## Tests

- Exact trial d249e55ee073ec563f8f37e6c3dcec24835b7861: PGLite/Postgres/Rust parity and source-lock proof, 44 passed, 0 failed, 685 assertions.
- Trial-2 registry checks: 237 passed, 0 failed, 1,600 assertions across seven files.
- Trial-2 typecheck: passed before the classification-only correction.
- Trial-2 store-boundary suite: one documentation-count failure; exact part 5 head 2151f1d7d1 independently reproduces it. Cut baseline passes the assertion.
- Trial-2 no-undo: two missing changelog fragments introduced by the prerequisite release merge; unresolved, not waived.
- Trial-2 aa99f5258061bab88807c2e932162e108c7a4233 three-engine proof: 44 passed, 0 failed, 685 assertions. Native source digest matches the fresh addon.
- Full local test.yml unit corpus: not started because the prerequisite registry set is not fully green.
- Earlier unsuccessful composition attempts remain recorded in the rotation handoff. No failed run counts as passing evidence.

</details>

<details><summary>Agent notes</summary>

## Publication and approvals

Draft text only. No PR exists for this cut. Do not publish before part 5 and 5b-C1a land, the final master merge passes the required gates, the delegated reviews finish, and the real `/ship` completes.

The approved part 6 scope covers this implementation. The December 9, 2026 delegated ruling keeps the master-only cut separate from its dependency trials.

Gemini carbon and neon reviews target cut 3ede5a19c4. The local classification fix waits for those reviews before one cut push.

No `/ship` receipt exists yet. No merge approval or release readiness is claimed.

</details>
