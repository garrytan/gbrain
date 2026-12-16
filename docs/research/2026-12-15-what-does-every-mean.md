# What does "every" mean? Exhaustive cross-record queries vs ranked retrieval

> **Status:** Hypothesis / proposed test — **NOT a shipped feature or measured result** · **Date:** 2026-12-15

- **Current hypothesis:** Ranked retrieval finds candidates; answering "every X" or returning an exact count requires a defined authorized snapshot, stable entity identity, complete coverage, four-valued evidence predicates, and per-item proof. Unknown is not zero.
- **What already ships vs what remains unsolved:** Merged PRs [#6271](https://github.com/garrytan/gbrain/pull/6271), [#6738](https://github.com/garrytan/gbrain/pull/6738), and [#7230](https://github.com/garrytan/gbrain/pull/7230) shipped honest keyword counts, anchored alias discovery, opt-in per-entity record lists, and single-phrase exhaustive literal scans, but none of them provides a generic multi-predicate cross-record join with a completeness guarantee.
- **You should not treat top-K search results, capped referrer lists, or missing fields as proof of an exact count.** Until a schema-agnostic cross-record contract is built and beats strong cheap controls across unrelated domains, keep this design as a hypothesis and proposed test.

## Question

What guarantees does an agent memory system need to answer exhaustive set and count questions (such as *"list every account matching predicates A, B, and C, and give the exact count"*) accurately without conflating top-K retrieval, incomplete extraction, or missing evidence with a true count?

## Prior belief and confidence

- **Prior belief:** Tuning ranked hybrid search, expanding aliases, or prompting an agent to page through search results is insufficient by itself for multi-predicate exhaustive counts over tens of thousands of records. Exact counts are a set-operation and completeness problem, not a ranking problem.
- **Confidence:** Medium-high on the diagnosis (supported by repeated low absolute scores on Cat 40 Hard many-record tasks and prior negative probes); low-to-medium on whether a schema-agnostic cross-record join primitive beats ordinary search plus simple SQL/keyword workflows across unrelated schemas without overfitting.

## What would disprove it

1. Ordinary GBrain tools (`search`, `search --exact`, `list_pages`, `entity`, `get_backlinks`) or simple existing relational/keyword queries matching a dedicated cross-record primitive on exact membership, aggregate count, and cost across fresh, unrelated schemas.
2. A schema-agnostic cross-record primitive improving only synthetic company-CRM worlds while failing to transfer to independent prose or unrelated domains (engineering incidents, personal notes/projects).

## Tested revision, method, and strongest baseline

- **Tested revision:** Code audit anchored to `v0.60.851.0` (inspecting merged [#6271](https://github.com/garrytan/gbrain/pull/6271) from `v0.60.174.0`, [#6738](https://github.com/garrytan/gbrain/pull/6738) from `v0.60.243.0`, and [#7230](https://github.com/garrytan/gbrain/pull/7230) from `v0.60.354.0`). No new cross-record enumeration primitive is implemented or measured in this entry.
- **Strongest baseline:**
  1. Shipped GBrain ordinary tools (`search` with `keyword_total` and `match: "keyword"` paging, `search_exact` / `gbrain search --exact`, `list_pages`, `entity`, `get_backlinks`, and opt-in `entity.record_types`).
  2. Plain Markdown file agent (`list_dir`, `grep`, `read_file`).
  3. Simple SQL joins over the same authorized tables where structured fields already exist.
- **Method and controls (proposed test — not yet run):**
  - **Synthetic benchmark scenario:** *"Every account with an unsigned renewal, an open support issue, and a contract expiring within 60 days"* evaluated at a fixed snapshot timestamp (`as-of`).
  - **Invariants enforced before aggregation:**
    1. **Defined authorized snapshot:** Enforce reader visibility/ACL scopes, source boundaries, and `as-of` user corrections before filtering or counting.
    2. **Stable identity:** Bind canonical entity IDs and normalized aliases across linked records without merging distinct look-alike accounts.
    3. **Same-contract joins and fanout deduplication:** Two open support tickets on one account (`acme-example`) must **not** double-count that account; contract clauses and amendments must join on the same governing contract.
    4. **Four-valued evidence and five absence/negation cases:** Distinguish (a) an explicitly unsigned renewal, (b) missing or never-recorded signature evidence (which must **not** be counted as unsigned), (c) contradictory records, (d) a superseded user correction, and (e) a complete underlying corpus with incomplete structured extraction (separating completeness relative to structured evidence from completeness relative to originating documents).
    5. **Per-item proof and honest completeness:** Return per-item supporting evidence and emit an exact count only when coverage is proved complete; keep `unknown` (truncated scan, deadline stop, or partial index) strictly distinct from exact `0`.
  - **Five-part scoring (proposed):** Score independently: (1) exact qualifying-record membership, (2) exact aggregate count, (3) per-item supporting evidence, (4) exclusion of nonqualifying items, and (5) appropriate completeness abstention.
  - **Boundary and adversarial fixtures:** Boundary expiry dates (day 59, 60, and 61), conflicting amendments, look-alike account collisions, duplicate tickets, long governing documents, saved corrections, missing inputs, partial indexes, and interrupted pagination.
  - **Cross-schema transfer control:** Run the exact same schema-agnostic contract against ordinary search and simple joins on different schemas, including unrelated synthetic domains (for example, engineering incident/PR/postmortem tracking and personal project/meeting/action-item graphs) and independently authored prose.

## Observed result

- **Proposed cross-record enumeration primitive:** *Not yet measured — hypothesis and proposed test only (not a shipped feature).*
- **Verified public baseline measurements (why this question is open):**
  - On two fresh 55,000-document Cat 40 Hard worlds (`v0.60.742.0`, [2026-11-19 Cat 40 Hard newest](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-19-cat40-hard-newest.md)), GBrain beat the plain-files agent on H1 many-record set/count tasks (**32/80 vs 19/80**, `+16.25 pp`, 95% CI `[+7.5, +25.0]`), yet frontier readers still answered only **40.0%** correctly (and `particle-1` scored **0/40**). On the 40-task H1 slice of [2026-11-24 H4 fix confirmation](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) (`v0.60.775.0`), Opus 5.5 scored **42.5%** on both arms and GPT-6.2 Sol scored **42.5%** (section on) vs **40.0%** (defaults off) on H1.
- **Verified audit of merged repo PRs and what remains unsolved:**
  - **[#6271](https://github.com/garrytan/gbrain/pull/6271) (`v0.60.174.0`, Cat 40 Hard fix wave):** Verified in [src/core/mentions/aliases.ts](../../src/core/mentions/aliases.ts), [src/core/verbs/entity-card-identity.ts](../../src/core/verbs/entity-card-identity.ts), and [src/core/search/keyword-paging.ts](../../src/core/search/keyword-paging.ts).
    - *Solved:* Anchored entity alias extraction (`aka_sources`, `identity_excerpt`, `identity_siblings`, `alias_guidance`), keyword fanout over up to 4 aliases, honest `keyword_total` / `keyword_truncated` (capped at 10,000 under a 2 s deadline, reporting `keyword_count_unavailable` instead of a bogus number on timeout), and `match: "keyword"` keyset-paged enumeration.
    - *Still unsolved:* `keyword_total` counts distinct pages matching a single keyword query, not deduplicated entities joined across multiple predicates, typed relationships, or expiry windows; bounded alias fanout does not prove exhaustive identity coverage.
  - **[#6738](https://github.com/garrytan/gbrain/pull/6738) (`v0.60.243.0`, Cat 40 next wave Part 1):** Verified in [src/core/verbs/entity-references.ts](../../src/core/verbs/entity-references.ts), [src/core/verbs/entity-names.ts](../../src/core/verbs/entity-names.ts), and [src/mcp/instructions.ts](../../src/mcp/instructions.ts).
    - *Solved:* Opt-in `entity.record_types` (empty/off by default) listing referring pages as `records` on `entity names` rows, full entity cards, and `context_pack` (bounded to 5 per page and 24 per call with exact-remainder `next` continuations to `get_backlinks`); explicit `references_unavailable` degraded state on timeout or read failure instead of returning an empty list; frontmatter `page_status` (max 40 chars, never inferred); non-ranking `amends` links; and the `in_effect` governing-record instruction.
    - *Still unsolved:* Opt-in per-entity `records` with capped continuations do not guarantee exhaustive cross-record joins over an account universe. Callers must still discover every candidate account, chase pagination per entity, resolve `as-of` corrections and four-valued predicates manually, and deduplicate ticket fanout without a unified completeness receipt.
  - **[#7230](https://github.com/garrytan/gbrain/pull/7230) (`v0.60.354.0`, `search_exact`):** Verified in [src/core/search/exact-scan.ts](../../src/core/search/exact-scan.ts).
    - *Solved:* Exhaustive literal scan (`gbrain search --exact`) for a single phrase with an explicit `complete: boolean` field.
    - *Still unsolved:* Covers single-phrase literal matches only, not cross-record joins, fanout deduplication, or four-valued negation vs missing evidence.

## Limitations

- **Unmeasured hypothesis:** This entry specifies invariants and a proposed test matrix; it carries zero new benchmark runs or production code.
- **Preserved negative findings on prior H1 attempts:**
  - Putting `search_exact` on the starter surface moved Cat 40 list-or-count from 9/84 to 17/84 (`p = 0.057`) while more than doubling Opus cost per episode (`$1.45` to `$3.37`), with 53/67 remaining failures hitting the 16-turn cap ([internal/docs/research/2026-11-11-search-exact-starter-probe.md](../../internal/docs/research/2026-11-11-search-exact-starter-probe.md); no default change).
  - Serving a per-turn list-or-count retrieval playbook got 9/14 vs 6/14 at a 32-turn cap — one short of its preregistered +4 bar — and showed at the 16-turn cap that served MCP instructions overrode GPT-6.2 Sol's first call in 14/14 recipe cells ([internal/docs/research/2026-11-20-retrieval-playbooks.md](../../internal/docs/research/2026-11-20-retrieval-playbooks.md); cut candidate, nothing built).
- **Ordinary search suffices on many workloads:** On personal-notes Q&A and multi-session recall ([docs/proof.md](../proof.md)), ordinary interactive search already delivers strong accuracy at low cost. Any exhaustive cross-record primitive must justify itself without hurting or complicating ordinary lookup paths.

## Resulting product decision

Hold exhaustive cross-record enumeration as an **unshipped research hypothesis**. Do not add CRM-specific or benchmark-shaped tools to GBrain. Keep the shipped truthfulness primitives from [#6271](https://github.com/garrytan/gbrain/pull/6271), [#6738](https://github.com/garrytan/gbrain/pull/6738), and [#7230](https://github.com/garrytan/gbrain/pull/7230) as the current contract until a schema-agnostic design clears offline contract tests and cross-domain baselines.

## Evidence that would reverse that decision

- **To build and ship a generic primitive:** Offline keyless parity across all five absence/negation cases and boundary fixtures, followed by a preregistered evaluation showing clear gains on exact qualifying-record membership, aggregate count, and completeness abstention over ordinary GBrain tools and simple SQL joins across **both** fresh company worlds and unrelated synthetic domains (plus independent prose), with bounded cost and zero regressions on existing benchmarks.
- **To retire the primitive hypothesis:** Evidence that ordinary GBrain tools plus simple SQL/query composition (or frontier model improvements alone) match a dedicated cross-record primitive across diverse schemas.

## Reproducer

- **Shipped code verified for this entry:**
  - [src/core/search/keyword-paging.ts](../../src/core/search/keyword-paging.ts) (`keyword_total`, `keyword_truncated`, `keyword_count_unavailable`, `match: "keyword"`)
  - [src/core/mentions/aliases.ts](../../src/core/mentions/aliases.ts) and [src/core/verbs/entity-card-identity.ts](../../src/core/verbs/entity-card-identity.ts) (anchored alias declarations, `aka_sources`, `identity_excerpt`)
  - [src/core/verbs/entity-references.ts](../../src/core/verbs/entity-references.ts) (`entity.record_types`, `references_unavailable`, `page_status`)
  - [src/core/search/exact-scan.ts](../../src/core/search/exact-scan.ts) (`search_exact`, `complete: boolean`)
- **Public baseline reports:** [2026-11-19 Cat 40 Hard newest](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-19-cat40-hard-newest.md), [2026-11-24 H4 fix confirmation](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md).

## Supersedes and next test

- **Supersedes:** None (initial entry).
- **Next test:** Build an offline, keyless synthetic test suite implementing the five-part scorer, all five absence/negation cases, fanout deduplication, and at least two non-CRM schemas, and compare ordinary GBrain tools + simple SQL joins against any proposed schema-agnostic cross-record primitive before requesting any paid evaluation.
