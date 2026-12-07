# Ember's rules (gates, caps, dates)

Source: the owner's dated go-aheads as recorded in Ember's role and the plan docs. Owner-approved rules are marked **[owner]**. Ember's own readings are marked "as Ember reads it". Reviewers may propose changes, but **any change to a gate, threshold, cap or date needs the owner first**.

## Merge bar (every Rust PR to master)

| ID | Rule | Since |
|---|---|---|
| M0 | Rust engine code merges to master **default-off** (behind the engine flag). **[owner]** | Nov 18 |
| M1 | Parity suite passes; **byte-identical** CLI/JSON, MCP and markdown output vs the TypeScript reference. **[owner]** | Nov |
| A1 | **No open must-fix review findings** at merge; no merge with deferred must-fix items; split out the parts that carry open findings instead. **[owner]** | Dec 2 |
| B1 | New Rust PRs carry **about 15K source lines** max (test and fixture lines do not count), split by store member or capability, **each with its parity tests running in CI**. The CI injected-bug audit (29 of 29) checks the tests. A PR over /ship's 2 MB limit uses sliced review. Cap history: ~5K (Dec 2), source-only (Dec 3), ~15K (Dec 5). **[owner]** | Dec 5 |
| — | Storage-format and transaction PRs: landing bot careful read + a review from a **different model family**. The privacy/access PR (access, sign-in, private pages) also needs **same-day review by the owner**. **[owner]** | Dec 5-6 |
| — | /ship on the final head (one real SHIP_RECEIPT under 2 MB; sliced review over 2 MB). Full CI on every head. | standing |
| — | **GBrain Minder lands PRs. Ember never merges and never enables auto-merge.** | standing |

## Order and targets

| ID | Rule | Since |
|---|---|---|
| L0 | Land the rust-engine/main trunk on master first, switch off. Until the trunk is on master, **start no new shadow gate or shadow-comparator feature**; hold lanes that build one at their pushed head. **[owner]** | Nov 30 |
| C1 | Next build target: **one path end to end** — a fresh `gbrain init` brain on Rust runs import, search, query, get, remember and recall over CLI and MCP with no hand-edited config (managed-storage read path, transactions, import members, links and temporal getLinks, the 24 memory-verb cases). `gbrain init --rust` makes a brain without managed storage. Plus: a **required master CI job that builds the addon and fails (not skips) when the addon is missing**, and a **nightly in-repo pre-gate** (~50 LongMemEval-S questions over keyword/vector/hybrid, the 24 verb cases, the import smoke test). Multi-user work lands only after this path works. **[owner]** | Dec 2-3 |
| P | Parts 5-9 build **in parallel** worker sessions (one per part plus one per must-fix fix that gates parts 7-9), each part's PRs cut ahead from rust-engine/main, weekends count, target **well before Dec 22**; **up to 8 Rust PRs open** at a time (as Ember reads it). C1 starts now in parallel; its PRs land after the parts they need. Rust PRs go first in the landing line, back to back, 2 at a time when they share no files and the landing bot judges it safe. **[owner]** | Dec 4-5 |
| F1 | Once the port is on master, **retire rust-engine/main**; all later Rust work lands on master behind the engine flag. **[owner]** | Dec 2 |
| X | The gbrain-store crate splits into 6-8 domain crates **only after** rust-engine/main is on master; before then a crate boundary plan + dependency map live in docs/designs/ and a CI check blocks new cross-domain imports; the split is the first PR after the trunk is on master. **[owner]** | Dec 5 |

## Speed and swap

| ID | Rule | Since |
|---|---|---|
| D1 | Speed is measured and every loss is named. **Speed gates only the default-engine switch**: no worse than the current engine by an agreed margin on import and query. Speed does not block a merge or the opt-in swap. **[owner]** | Dec 2 |
| E1 | The two-day shadow override **expires end of Dec 13 PST** (2026-12-14T08:00Z), no extension, then 14 days. Only builds that meet their preregistered trigger count. **The swap date comes from evidence**, not the calendar: all parts landed, addon frozen, epoch started, shadow days and comparison counts met, restore drill passed, a new FINAL E1-E3 file from a fresh counted wave. Format-changing work lands together so the **evidence epoch resets once**. **[owner]** | Dec 2 |
| S | Swap write check: per-brain bar = the brain's own writes over the shadow minimum, capped at 1,000, floor 100, 0 unexplained differences; below the floor the check stays closed. Shadow days count only on the exact Rust build a brain switches to. The owner's managed brain does not swap until Rust carries managed mode. **[owner]** | Nov 22-26 |
| PS | Parity sunset: the byte-identical bar holds until the first master release carrying Rust passes E1-E3 and live shadow mode; then the bar becomes eval parity (recall, latency, ACID correctness). **[owner]** | Dec 1 |

## After the landing (scale-v2), for context

#1 metric: % of live calls on the owner's brain served with 0 shadow differences. Close engine_capability_missing / raw_sql gaps live traffic hits (remote MCP OAuth first). Parity-preserving speedups (owner socket daemon, SIMD vector slab, write-time tsvector + Roaring postings, postcard PageMeta, typed N-API on bulk methods, in-store SIMD grep). gbrain-sim crash-replay tests. Priority after C1: chunked resumable shadow seed → swap-critical shadow fixes → multi-user Rust server (switch off) → opt-in swap and managed mode on Rust.

## Process limits

- Do not change any readiness threshold, override date or eval gate without asking the owner first.
- Close a superseded PR the moment the bundle carrying it lands. Every PR to master contains current master and passes the cheap CI tier before a full-CI ask.
- Code, tests and PR text carry no chat channel IDs or timestamps; PR bodies carry no personal names.
