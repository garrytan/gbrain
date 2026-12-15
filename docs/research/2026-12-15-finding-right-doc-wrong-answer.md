# Finding the right document can still yield a wrong answer

> **Status:** Measured belief (long-document section delivery shipped in [#10505](https://github.com/garrytan/gbrain/pull/10505)) + preserved negative findings (`F5` failed generalization; external Codos comparison not matched) · **Date:** 2026-12-15

- **We learned that returning the right document is not enough when the deciding clause sits outside its first ranked chunk.** Delivering the matching section on long non-conversation pages (>=20,000 characters) raised conflicting-source (H4) accuracy by **+9.58 pp** on Claude Opus 5.5 and **+10.0 pp** on GPT-6.2 Sol across six unseen worlds without raising cost per answer, and shipped on by default in [#10505](https://github.com/garrytan/gbrain/pull/10505) (`v0.60.778.0`).
- **We also learned to reject generator-shaped fixes that fail independent prose.** In October, owner-phrase linking (`F5`) drove a +16.7 pp H4 gain on public worlds (~18,000 generated links per world) but found only **6 of 22 required links** on independently authored prose (`messy-company-v1`) and **0 links** on sealed worlds, so it was reverted and excluded from [#6738](https://github.com/garrytan/gbrain/pull/6738).
- **Do not treat external self-reported October comparisons as matched current baselines.** Codos's December 2026 blog post compares November runs with benchmark-company-specialized tools against GBrain's October 78.7% baseline; test any new hypothesis against current GBrain releases, strong cheap controls, and unrelated schemas.

## Question

Why did GBrain trail a plain `grep`/`read_file` agent on conflicting-source company questions (Cat 40 Hard H4) even when the governing document existed in the index, does delivering the matching section of long pages recover that gap without hurting other families, and which candidate fixes generalize beyond synthetic generator templates?

## Prior belief and confidence

- **Prior belief:** Earlier work assumed conflicting-source misses were mostly discovery failures (failing to rank or link the governing amendment), motivating October's `F5` owner-phrase link heuristic. By November, trace inspection shifted the hypothesis to *evidence delivery*: on long governing contracts (>=20,000 characters), returning only a ranked chunk hid the deciding clause or date in the same document.
- **Confidence:** High that section delivery helps on long governing documents (>=20,000 characters, confirmed across six unseen worlds and three reader models); high that generator-shaped extraction heuristics fail independent prose; moderate on remaining shorter-document and manager-phrase H4 misses, which section delivery does not address.

## What would disprove it

1. Turning `search.long_page_unit=section` on causing a regression on non-conflict families (H1, H2, H3, H5) beyond the preregistered `-5 pp` no-harm bound, or raising cost per correct answer.
2. Failing to beat `search.long_page_unit=off` on fresh unseen worlds whose governing documents exceed the 20,000-character threshold.
3. For external comparisons: an independent, matched run against current GBrain (post-[#10505](https://github.com/garrytan/gbrain/pull/10505)) using **generic, non-benchmark-specialized** tools showing a persistent large gap on unseen schemas.

## Tested revision, method, and strongest baseline

- **Tested revisions:**
  - October Cat 40 next-wave confirmation: `4e10136b4` vs baseline `09d21554d` ([2026-10-15 Cat 40 next-wave confirmation](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-15-cat40-next-confirm/README.md); shipped Part 1 without `F5` in [#6738](https://github.com/garrytan/gbrain/pull/6738), `v0.60.243.0`).
  - November newest-release baseline and old-build control: `v0.60.742.0` (`ae8201041`) and October build `v0.60.189.0` (`09d21554d`) ([2026-11-19 Cat 40 Hard newest](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-19-cat40-hard-newest.md), [old-build control](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-19-cat40-hard-old-build-control.md)).
  - November H4 section-delivery confirmation: `v0.60.775.0` (`f832b4928`) with `search.long_page_unit=section` vs `off` ([2026-11-24 H4 fix confirmation](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md), [gbrain-evals#653](https://github.com/garrytan/gbrain-evals/pull/653)); default flipped in [#10505](https://github.com/garrytan/gbrain/pull/10505) (`v0.60.778.0`, verified in [src/core/search/evidence-delivery.ts](../../src/core/search/evidence-delivery.ts)).
- **Strongest baseline:** Same-build GBrain shipping defaults (`search.long_page_unit=off` on identical prebuilt brains) and the plain-files agent (`list_dir`, `grep`, `read_file` over identical Markdown files) with cross-family judges.
- **Method and controls:**
  - **Paired build control:** On worlds N1 and N2 (~55,000 docs each), pairing `v0.60.742.0` against October build `09d21554d` separated genuine release regressions from world/reader/files-agent drift.
  - **Long-document selection and activation gate:** Section delivery only fires on non-conversation pages with rendered bodies >=20,000 characters (`search.long_page_min_chars`). Six fresh public-generator seeds (U1–U6) were selected to have at least 14 of 20 H4 tasks governed by >=20,000-char pages (7 draws fell short and were replaced). Every counted cell ran two repeats on both GBrain arms, with H1/H2/H3/H5 no-harm controls on U1–U2 and transcript audits proving `reason: "long_page"` fired only on the section arm.
  - **Independent-prose generalization gate (October `F5`):** Before shipping `F5`, owner-phrase linking was evaluated on independently authored prose (`messy-company-v1`, 226 pages) and sealed worlds (S1–S2).

## Observed result

### 1. November baseline: GBrain at parity overall, trailing on H4 (`v0.60.742.0`)

From [2026-11-19-cat40-hard-newest.md](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-19-cat40-hard-newest.md) (400 frontier cells across N1 and N2, Opus 5.5 + GPT-6.2 Sol):

- **Pooled headline:** GBrain **325/400 (81.25%)** vs plain files **315/400 (78.75%)**, delta **+2.50 pp** (`z = 1.98` interval `[-1.50, +6.50]`, parity).
- **Where GBrain led:** H1 many records **32/80 vs 19/80** (`+16.25 pp`, `[+7.5, +25.0]`) and H5 five recording sessions **80/80 vs 70/80** (`+12.5 pp`, `[+6.25, +20.0]`). Low-cost `particle-1` (reported apart from headline): **67/200 (33.5%) vs 6/200 (3.0%)** (`+30.5 pp`, `[+24.5, +37.0]`, `$0.42` vs `$4.39` per right answer).
- **Where GBrain trailed:** H4 sources disagree **66/80 vs 79/80** (**-16.25 pp**, `[-23.75, -10.0]`) — driven mainly by long deciding documents (`+long`, 66 cells: **54/66 vs 66/66**, `-18.18 pp`, `[-25.76, -10.61]`; non-long 14 cells: **12/14 vs 13/14**, `-7.14 pp`).
- **Old-build control ([2026-11-19-cat40-hard-old-build-control.md](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-19-cat40-hard-old-build-control.md)):** October build `09d21554d` scored **331/400 (82.75%)** (`+4.00 pp` vs files; newest minus October `-1.50 pp`, `[-4.50, +1.50]`), confirming the narrower lead on N1/N2 was not a GBrain regression.

### 2. Long-document section delivery wins back H4 (`v0.60.775.0`, shipped default in `#10505`)

From [2026-11-24-cat40-h4-fix-confirmation.md](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) (measured 2026-11-26, 120 H4 tasks on U1–U6, 160 other-family tasks on U1–U2):

| Endpoint | Section on | Defaults (off) | Delta (pp) | Interval | Suite-wide spend / correct (on vs off) |
|---|---:|---:|---:|---|---|
| **H4 primary (Opus 5.5, 120 tasks)** | **95.42%** | 85.83% | **+9.58** | `[+5.0, +14.58]` (z=1.98) | `$0.81` vs `$0.89` (files `$2.19`) |
| **H4 secondary (GPT-6.2 Sol, 120 tasks)** | **93.75%** | 83.75% | **+10.00** | `[+4.58, +15.83]` (95%) | `$0.38` vs `$0.40` (files `$0.38`) |
| H4 pooled (Opus + Sol) | — | — | +9.79 | `[+6.25, +13.54]` (95%) | Cost/cell: Opus `$0.72` vs `$0.73`, Sol `$0.34` both |
| H4 descriptive (`particle-1`, 120 tasks) | 42.50% | 30.83% | +11.67 | `[+0.83, +22.50]` (95%) | `$0.44` vs `$0.46` |
| **No-harm check (H1/H2/H3/H5, 160 tasks)** | — | — | **+0.31** | `[-2.5, +3.44]` (95%) | Preserves H5 (Opus 100%, Sol 97.5%) |

- **Against plain files on H4:** Opus 5.5 moved from `-9.2 pp` (defaults) to **+0.42 pp** (`[-4.17, +5.42]`, indistinguishable from files); GPT-6.2 Sol moved from `-14.6 pp` to **-4.58 pp** (`[-8.75, -0.83]`, still behind files); pooled **-2.08 pp** (`[-5.42, +1.46]`).
- **Mechanism audit:** Section delivery fired on **200** Opus searches (246 rows) and **291** Sol searches (357 rows) on the section arm, and **0** on defaults. Every remaining H4 miss where the governing document never returned with section delivery on referenced the account only by a manager phrase (7 Opus attempts, 8 Sol attempts).

### 3. Preserved negative finding: October `F5` failed independent prose (`2026-10-15`)

From [2026-10-15-cat40-next-confirm/README.md](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-15-cat40-next-confirm/README.md):

- On public worlds P1 and P2 with `F5` enabled, the wave beat baseline by **+4.00 pp** (`[+1.33, +6.83]`, 499 vs 475 of 600), with H4 up **+16.7 pp** (`[+10.0, +24.2]`), driven by `18,055` (P1) and `18,629` (P2) generated owner-phrase links.
- On independently authored prose (`messy-company-v1`, 226 pages), `F5` found only **6 links against 22 required** (all 6 correct; Wilson 95% lower bound **0.610** vs the 0.85 ship bar; recall **3.0%** dev / **6.9%** held-out vs **99.8%** on World M).
- On sealed worlds S1 and S2, `F5` found **0 links** (670 windows per S1 slot). Running the sealed wave without `F5` (Amendment 1, matching the build shipped in [#6738](https://github.com/garrytan/gbrain/pull/6738)) still beat plain files (**+10.67 pp**, `[+7.00, +14.50]`) but measured **neutral against baseline** (`-1.17 pp`, `[-4.33, +2.00]`; wrong values `-0.67 pp`, `[-2.67, +1.33]`, failing D3). Program spend across public + sealed confirmation was `$2,863.25`.

### 4. External report (not reproduced, not matched): Codos (Dec 15, 2026)

In [Codos's blog post](https://www.codos.ai/blog/research-agent-gbrain-evals), Codos self-reports that an autonomous research agent moved its previous engine from **76.3% -> 84.0% -> 95.7%** on Cat 40 Hard (~$1,150 total API spend; model spend `$0.24 -> $0.10/question`), compared against GBrain's published **October 78.7%** result. Their reported category breakdown (Codos after vs October GBrain): counts and lists **85.0% vs 30.0%** (11 of the 17 overall points at equal category weights), value at a past date **98.3% vs 90.0%**, look-alike accounts **96.7% vs 95.0%**, conflicting sources **98.3% vs 78.3%**, memory across sessions **100.0% vs 100.0%**.

Why this is **not** a matched current comparison (three of these limits are explicitly acknowledged in Codos's own post):
1. **Self-reported, not independently reproduced:** Run by Codos on their own setup, not verified by GBrain maintainers.
2. **Mismatched baseline and models:** Compares November Codos runs against GBrain's **October** published baseline (prior to [#10505](https://github.com/garrytan/gbrain/pull/10505) and later releases) using an older model mix (Opus 5.5, Sonnet 5.5, GPT-6.1 Sol).
3. **Benchmark-specialized tools:** Codos notes directly that *"the tools the agent built are specialised for this benchmark's company. What carries over to customers is the loop, not those tools."* Replicating on a private seed of the same company schema does not prove transfer to unrelated schemas or independent prose — the exact failure mode GBrain caught and rejected on October `F5`.

## Limitations

- **Unseen but not sealed worlds on H4 confirmation:** U1–U6 came from fresh seeds of the public generator specifically selected for >=20,000-char governing pages. The planned sealed generator (`hard-sealed-v2`, S3–S8) wrote no H4 page >=20,000 chars (largest ~9,600 chars), so section delivery never fired in 20 S3 pilot cells and the sealed run stopped before any counted cell. That negative control stands: section delivery helps only where governing documents are long, and you must verify activation before building held-out worlds.
- **Residual misses remain:** Pages shorter than `search.long_page_min_chars` (20,000 chars) do not trigger section delivery; GPT-6.2 Sol still trailed plain files by `-4.58 pp` on H4; and records naming accounts only via unlinked manager phrases still missed retrieval.
- **No cross-benchmark extrapolation:** Cat 40 Hard results are strictly separate from 100k-record history retrieval, LongMemEval-S, BEAM-10M, and temporal/supersession workstreams; do not carry scores from one suite to another.

## Resulting product decision

- **Shipped:** `search.long_page_unit` defaults to `section` for unset brains since [#10505](https://github.com/garrytan/gbrain/pull/10505) (`v0.60.778.0`, opt-out via `gbrain config set search.long_page_unit off`), preserving H5 multi-session behavior and short-page output.
- **Rejected:** Generator-shaped `F5` owner-phrase linking stays out of GBrain.
- **External benchmark posture:** Treat Codos's 95.7% as an external hypothesis signal (batch alias lookup, cross-record joins, surfacing saved corrections beside results), never as a matched baseline, release gate, or justification for benchmark-specific tools.

## Evidence that would reverse that decision

- **To revert or narrow `search.long_page_unit=section`:** Measured regression >5 pp on non-conflict families, material cost/latency inflation on real multi-page corpora, or a concrete retrieval defect caused by section widening (for example, repeated chunk text anchoring an earlier heading or conversation budget starvation) that cannot be fixed cleanly.
- **To adopt a new H1/H4 mechanism:** A matched, preregistered run against current GBrain defaults proving gains across **both** fresh company worlds and unrelated schemas / independent prose without generator-specific heuristics.

## Reproducer

- **Public benchmark reports:**
  - [2026-11-19 Cat 40 Hard newest](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-19-cat40-hard-newest.md) and [old-build control](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-19-cat40-hard-old-build-control.md)
  - [2026-11-24 Cat 40 H4 fix confirmation](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) ([gbrain-evals#653](https://github.com/garrytan/gbrain-evals/pull/653))
  - [2026-10-15 Cat 40 next-wave confirmation](https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/2026-10-15-cat40-next-confirm/README.md)
  - External self-reported comparison (not reproduced): [Codos blog post](https://www.codos.ai/blog/research-agent-gbrain-evals)
- **Shipped code:** [#10505](https://github.com/garrytan/gbrain/pull/10505), [src/core/search/evidence-delivery.ts](../../src/core/search/evidence-delivery.ts) (`withLongPagePolicy`), [docs/evidence-delivery.md](../evidence-delivery.md).

## Supersedes and next test

- **Supersedes:** None (initial entry; consolidates the October `F5` negative result with the November H4 confirmation and [#10505](https://github.com/garrytan/gbrain/pull/10505)).
- **Next test:** Evaluate current post-[#10505](https://github.com/garrytan/gbrain/pull/10505) GBrain defaults alongside schema-agnostic cross-record enumeration and correction-surfacing ablations on fresh worlds plus unrelated synthetic domains and independent prose (see [What does "every" mean?](2026-12-15-what-does-every-mean.md)).
