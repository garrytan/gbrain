# Cost per correct answer on personal-agent memory: frontier re-judge and gbrain GBRAIN_F6=1

Measured and re-judged 2026-12-01 across 3,600 answers on ten public changing-facts worlds (`bg1-dev-01` through
`bg1-dev-10`, 200 questions per system, two readers): all 3,200 saved answers from the
[2026-11-24 cost-and-speed benchmark](2026-11-24-cost-speed.md) (eight systems, unchanged monthly bills, server sizes
and write-to-queryable speeds) plus 400 new counted answers from a ninth row, `gbrain-defaults-f6`
(`gbrain v0.60.791.0`, `13e70cb42`, running with `GBRAIN_F6=1` conversation fact extraction and Arm P
`search.query_facts_block` retrieval on the exact same worlds, readers, probes and idle windows). Every answer is
graded by `gemini-4-neon` (low thinking, temperature 0) using the changing-facts battleground prompt, which was
calibrated against people in the [2026-11-29 human-labelled judge check](2026-11-29-human-labelled-judge-check.md)
(kappa 0.952 and 0.828 on LongMemEval; 0.753 overall on changing facts, with 98.0% agreement outside withdrawn facts).
All 3,600 verdicts, counted F6 records and offline recount scripts are in
[`2026-12-01-cost-speed-frontier-rejudge/`](2026-12-01-cost-speed-frontier-rejudge/).

- **We learned that moving from shipped `gbrain v0.60.776.0` defaults to `gbrain v0.60.791.0` with `GBRAIN_F6=1`
  conversation fact extraction and Arm P `search.query_facts_block` 8,000-token packed reads lifts accuracy by +20.5
  points on `claude-opus-5-5` (73.5% to 94.0%) and +22.5 points on `particle-1` (70.5% to 93.0%) while adding $0.12 a
  month to a heavy user's system bill.** Because the new row updates the build, the retrieval block and the F6 flag
  together with no same-build no-F6 control, that gain belongs to the combined configuration rather than the flag alone.
  On a heavy month (2,000 messages saved, 300 questions asked, AWS m7i server), `gbrain-defaults-f6` cuts cost per
  correct answer from $0.39 to **$0.31** ($0.30 to $0.32) with `claude-opus-5-5` — close to `ext-extract-first`
  ($0.30, 97.0%) and slightly below `ext-memory-bank` ($0.33, 95.5%) on marginal bootstrap intervals — and from $0.35
  to **$0.27** ($0.26 to $0.28) with `particle-1`, matching `ext-memory-bank` ($0.27, 93.0%) and lower than
  `ext-extract-first` ($0.32, 83.5%). Write-to-queryable speed stays 1.3 s at the median and 1.8 s at p95 (210 of 210
  probes found), versus 2.1 min / 8.7 min for `ext-extract-first` and 17.8 s / 24.4 s for `ext-memory-bank`. You
  should run `gbrain v0.60.791.0` with `GBRAIN_F6=1` and `search.query_facts_block` whenever an agent answers
  changing-fact queries over chat history.
- **We learned that the net accuracy gap separating `gbrain-defaults-f6` from `ext-extract-first` and
  `ext-memory-bank` — and 7 of its 12 Opus misses (8 of 14 on `particle-1`) — comes from post-build writes that never
  ran fact extraction.** In `gbrain v0.60.791.0`, `GBRAIN_F6=1` runs fact extraction once as a batch build
  (`gbrain_f6_build`) after bulk import rather than on each incremental session write. On the 177 questions whose gold
  sessions were in the extracted bulk import, `gbrain-defaults-f6` scores **97.2%** (172/177) on `claude-opus-5-5`
  and **96.6%** (171/177) on `particle-1` — statistically matching `ext-extract-first` (96.6% Opus, p = 1.0) and
  `ext-memory-bank` (94.9% Opus, p = 0.39; 92.1% `particle-1`, p = 0.057) and beating `ext-extract-first` on
  `particle-1` (85.9%, p = 0.00016). On the 23 questions whose gold sessions arrived in the 21 held-back post-build
  writes, `gbrain-defaults-f6` drops back to pre-F6 accuracy (**69.6%** Opus, 16/23; **65.2%** `particle-1`, 15/23),
  while both external extraction servers score 100% (23/23 on Opus). Scaling F6's $1.39/Mtok extraction rate from 85.6%
  bulk coverage to 100% of monthly writes would add only **$0.016 a month** on the heavy profile ($73.97 to $73.98), so
  cost is not what blocks incremental or background F6 extraction in `gbrain`.
- **We learned that exact key match broke the November 24 cost-per-correct ranking, and without a rented server
  `gbrain-defaults-f6` has the lowest `particle-1` cost per correct answer of any tested system ($0.0032, 95%
  interval $0.0031 to $0.0033; Opus minus `particle-1` accuracy gap +1.0 pp, 95% interval -1.0 to +3.5 pp, McNemar
  p = 0.625).** Under `gemini-4-neon`, `baseline-none` drops from 18 false key-match hits to 0 of 200 on both
  readers, and shipped-default `gbrain-defaults` without F6 rises from 11.5% key-matched to 73.5% Opus / 70.5%
  `particle-1`. On API calls alone, `gbrain-defaults-f6` costs **$0.048** ($0.047 to $0.050) per correct answer on
  `claude-opus-5-5` (beating `ext-memory-bank` at $0.073 and no-F6 `gbrain-defaults` at $0.058, behind
  `ext-extract-first` at $0.044 and `baseline-file-agent` at $0.024). This study uses one human-calibrated frontier
  judge (`gemini-4-neon`), without a second-judge sensitivity run.

## Cost per correct answer, heavy user (2,000 messages and 300 questions a month)

Every metered monthly bill and write-to-queryable speed for the eight original systems is unchanged from
[2026-11-24-cost-speed.md](2026-11-24-cost-speed.md); `gbrain-defaults-f6` adds the ninth counted row measured on
2026-12-01 on the same ten worlds, readers, 21 held-back write probes per world and two 2-hour idle windows ($0 idle
upkeep). `Cost per correct answer` is computed from all 3,600 `gemini-4-neon` verdicts (cluster bootstrap across
the ten worlds, 95% intervals in parentheses). Primary server ladder: AWS m7i on demand ($73.58/month for m7i.large
plus storage).

| System | System cost a month | Answer model a month, claude-opus-5-5 | Answer model a month, particle-1 | Total a month, claude-opus-5-5 | Cost per correct answer, claude-opus-5-5 | Cost per correct answer, particle-1 | Write to queryable, p50 | Write to queryable, p95 | Build | Measured |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gbrain-defaults-f6 | $73.97 ($73.96 to $73.97) | $13.33 ($13.25 to $13.42) | $0.60 ($0.58 to $0.62) | $87.29 ($87.21 to $87.38) | $0.31 ($0.30 to $0.32) | $0.27 ($0.26 to $0.28) | 1.3 s (1.3 s to 1.3 s) | 1.8 s (1.8 s to 1.9 s) | gbrain v0.60.791.0 (13e70cb42), GBRAIN_F6=1 Arm P | 2026-12-01 |
| gbrain-defaults | $73.85 ($73.85 to $73.85) | $12.48 ($11.96 to $12.99) | $0.55 ($0.51 to $0.58) | $86.33 ($85.80 to $86.84) | $0.39 ($0.36 to $0.42) | $0.35 ($0.32 to $0.38) | 1.2 s (1.2 s to 1.3 s) | 1.7 s (1.7 s to 1.8 s) | gbrain v0.60.776.0 (3a360389f), shipped defaults | 2026-11-26 |
| ext-extract-first | $80.39 ($80.35 to $80.44) | $6.28 ($6.17 to $6.39) | $0.43 ($0.39 to $0.46) | $86.67 ($86.56 to $86.78) | $0.30 ($0.29 to $0.31) | $0.32 ($0.31 to $0.35) | 2.1 min (1.9 min to 2.3 min) | 8.7 min (5.8 min to more than 10 minutes) | bundle lock 9777b7a8, recipe | 2026-11-26 to 2026-11-27 |
| ext-memory-bank | $74.56 ($74.50 to $74.61) | $19.86 ($19.67 to $20.03) | $0.95 ($0.93 to $0.97) | $94.42 ($94.23 to $94.60) | $0.33 ($0.32 to $0.34) | $0.27 ($0.26 to $0.28) | 17.8 s (16.9 s to 18.8 s) | 24.4 s (21.2 s to 26.3 s) | bundle lock f54d89df, recipe, observations on | 2026-11-26 to 2026-11-27 |
| ext-verbatim-session | $73.59 ($73.59 to $73.59) | $29.69 ($28.02 to $31.14) | $1.23 ($1.15 to $1.31) | $103 ($102 to $105) | $3.28 ($2.36 to $5.35) | $2.38 ($1.72 to $3.84) | 462 ms (439 ms to 477 ms) | more than 10 minutes | bundle lock e2e066bf, recipe | 2026-11-26 |
| baseline-hybrid | $73.60 ($73.60 to $73.60) | $25.68 ($25.05 to $26.27) | $1.08 ($1.05 to $1.10) | $99.28 ($98.64 to $99.87) | $0.88 ($0.77 to $1.04) | $0.68 ($0.60 to $0.80) | 476 ms (466 ms to 486 ms) | 604 ms (557 ms to 650 ms) | gbrain-evals 46a975b4 | 2026-11-26 |
| baseline-file-agent | $73.58 ($73.58 to $73.58) | $7.08 ($6.59 to $7.52) | $1.27 ($1.19 to $1.36) | $80.67 ($80.17 to $81.10) | $0.27 ($0.27 to $0.28) | $0.26 ($0.26 to $0.27) | 33 ms (30 ms to 36 ms) | 56 ms (53 ms to 61 ms) | gbrain-evals 46a975b4, uncapped grep, 40 turns | 2026-11-26 |
| baseline-none | $0 ($0 to $0) | $1.52 ($1.49 to $1.54) | $0.057 ($0.056 to $0.058) | $1.52 ($1.49 to $1.54) | no correct answers | no correct answers | not measured | not measured | gbrain-evals 46a975b4 | 2026-11-26 |
| baseline-full-context | $0 | doesn't fit | doesn't fit | doesn't fit | doesn't fit | doesn't fit | no write | no write | gbrain-evals 46a975b4, prompt caching | 2026-11-26 |

Other profiles and server ladders are generated directly from the same 3,600 verdicts in
[`table-primary-light.md`](2026-12-01-cost-speed-frontier-rejudge/table-primary-light.md) (light profile, AWS m7i:
`gbrain-defaults-f6` $2.49 Opus / $2.48 `particle-1` vs `gbrain-defaults` $3.19 / $3.27),
[`table-sensitivity-heavy.md`](2026-12-01-cost-speed-frontier-rejudge/table-sensitivity-heavy.md) (heavy profile, AWS
Graviton m7g at $29.78/month: `baseline-file-agent` $0.12 Opus / $0.11 `particle-1`, `ext-extract-first`
$0.15 / $0.15, `gbrain-defaults-f6` **$0.15 / $0.11**, `ext-memory-bank` $0.18 / $0.11, `gbrain-defaults`
$0.19 / $0.14) and
[`table-sensitivity-light.md`](2026-12-01-cost-speed-frontier-rejudge/table-sensitivity-light.md) (light profile,
m7g: `gbrain-defaults-f6` $1.04 Opus / $1.00 `particle-1`). At the light profile (215 messages and 32 questions a
month, ~104,000-token one-year history), `baseline-full-context` fits both readers (99.5% on `claude-opus-5-5`,
91.5% on `particle-1`) at $0.89 to $0.93 per correct answer with `claude-opus-5-5` and $0.035 to $0.036 with
`particle-1` (warm cache to cold), beating every rented server on a light user's month.

### Without a dedicated server (heavy profile, API calls only)

When memory runs on the user's own computer or an existing box, hosting drops out ($0 server bill) and system
write/read API calls plus answer-model tokens set the entire bill.

| System | Cost per correct answer, claude-opus-5-5 (no server) | Cost per correct answer, particle-1 (no server) | Accuracy, claude-opus-5-5 | Accuracy, particle-1 | Opus minus particle-1 (95% interval) |
| --- | --- | --- | --- | --- | --- |
| baseline-file-agent | $0.024 ($0.022 to $0.025) | $0.0044 ($0.0042 to $0.0047) | 98.5% (197/200) | 95.0% (190/200) | +3.5 pp (+1.0 to +6.5) |
| ext-extract-first | $0.044 ($0.043 to $0.046) | $0.028 ($0.026 to $0.030) | 97.0% (194/200) | 83.5% (167/200) | +13.5 pp (+8.0 to +19.5) |
| gbrain-defaults-f6 | $0.048 ($0.047 to $0.050) | $0.0032 ($0.0031 to $0.0033) | 94.0% (188/200) | 93.0% (186/200) | +1.0 pp (-1.0 to +3.5) |
| gbrain-defaults | $0.058 ($0.052 to $0.063) | $0.0036 ($0.0033 to $0.0039) | 73.5% (147/200) | 70.5% (141/200) | +3.0 pp (+0.5 to +5.5) |
| ext-memory-bank | $0.073 ($0.070 to $0.076) | $0.0067 ($0.0064 to $0.0070) | 95.5% (191/200) | 93.0% (186/200) | +2.5 pp (-1.0 to +5.5) |
| baseline-hybrid | $0.23 ($0.20 to $0.27) | $0.0099 ($0.0088 to $0.012) | 37.5% (75/200) | 36.5% (73/200) | +1.0 pp (0.0 to +3.0) |
| ext-verbatim-session | $0.94 ($0.67 to $1.57) | $0.039 ($0.027 to $0.066) | 10.5% (21/200) | 10.5% (21/200) | 0.0 pp (0.0 to 0.0) |
| baseline-none | no correct answers | no correct answers | 0.0% (0/200) | 0.0% (0/200) | 0.0 pp (0.0 to 0.0) |

Two patterns stand out once hosting is removed:

- **`gbrain-defaults-f6` cuts Opus API-only cost per correct answer by 17% relative to shipped defaults ($0.048 vs
  $0.058) and beats `ext-memory-bank` by 34% ($0.048 vs $0.073).** Moving to `gbrain v0.60.791.0` with F6 extraction and the `query_facts_block`
  context block raises monthly system API calls from $0.21 to $0.30 (+$0.09: $0.003 write + $0.097 background
  extraction + $0.204 query rerank/embed, alongside +$0.03 in hosting growth for +$0.12 total) and Opus reader spend
  from $12.48 to $13.33, while lifting accuracy from 73.5% to 94.0%.
  `ext-extract-first` ($0.044) stays slightly cheaper on Opus because its reads average fewer tokens ($6.28/month on
  Opus), while `baseline-file-agent` ($0.024) stays lowest by searching raw files directly with no memory server.
- **On `particle-1`, `gbrain-defaults-f6` achieves the lowest server-free cost per correct answer ($0.0032, 95%
  interval $0.0031 to $0.0033) while staying within 1.0 point of `claude-opus-5-5` (93.0% vs 94.0%, 95% interval
  -1.0 to +3.5 pp, McNemar p = 0.625).** By contrast, `ext-extract-first` spends $6.49/month on write-time extraction
  (`gpt-5-mini`) — dominating `particle-1`'s $0.43/month reader bill — and drops 13.5 points when `particle-1`
  reads its extracted facts (83.5% vs 97.0%, McNemar p = 1.4e-6), putting its server-free cost per correct answer at
  $0.028 (8.6x `gbrain-defaults-f6`).

## Accuracy: key-match versus frontier judge, and paired gaps

Exact key match failed for two opposite reasons: it rejected 89% to 99% of `unclear` answers from accurate systems
that recited earlier values before stating the current one, and it accepted 18 Opus and 4 `particle-1` abstentions on
`baseline-none` because phrases like "none" or "nothing" matched the withdrawn-fact key.

| System | Reader | Key-matched correct (unclear) | Frontier correct (95% interval) | Paired gap: gbrain-defaults-f6 minus system (95% interval, McNemar p) | Excl. withdrawn facts (180 q) | Withdrawn facts (20 q) |
| --- | --- | --- | --- | --- | --- | --- |
| baseline-full-context | claude-opus-5-5 | 14/200 (176) | 199/200, 99.5% (98.5% to 100.0%) | -5.5 pp (-8.5 to -2.5, p = 0.0034) | 179/180 (99.4%) | 20/20 |
| baseline-file-agent | claude-opus-5-5 | 15/200 (169) | 197/200, 98.5% (97.0% to 100.0%) | -4.5 pp (-8.0 to -1.5, p = 0.035) | 177/180 (98.3%) | 20/20 |
| ext-extract-first | claude-opus-5-5 | 15/200 (175) | 194/200, 97.0% (93.0% to 100.0%) | -3.0 pp (-7.5 to +2.0, p = 0.24) | 174/180 (96.7%) | 20/20 |
| ext-memory-bank | claude-opus-5-5 | 14/200 (175) | 191/200, 95.5% (92.5% to 98.0%) | -1.5 pp (-6.0 to +3.0, p = 0.65) | 175/180 (97.2%) | 16/20 |
| gbrain-defaults-f6 | claude-opus-5-5 | 17/200 (172) | 188/200, 94.0% (91.0% to 96.5%) | reference | 171/180 (95.0%) | 17/20 |
| gbrain-defaults | claude-opus-5-5 | 23/200 (141) | 147/200, 73.5% (68.0% to 79.0%) | +20.5 pp (+15.5 to +26.0, p = 1.0e-11) | 137/180 (76.1%) | 10/20 |
| baseline-hybrid | claude-opus-5-5 | 27/200 (66) | 75/200, 37.5% (32.0% to 43.0%) | +56.5 pp (+49.5 to +63.5, p = 5.6e-33) | 69/180 (38.3%) | 6/20 |
| ext-verbatim-session | claude-opus-5-5 | 23/200 (16) | 21/200, 10.5% (6.5% to 14.5%) | +83.5 pp (+79.5 to +88.0, p = 1.1e-50) | 19/180 (10.6%) | 2/20 |
| baseline-none | claude-opus-5-5 | 18/200 (0) | 0/200, 0.0% (0.0% to 0.0%) | +94.0 pp (+91.0 to +96.5, p = 5.1e-57) | 0/180 (0.0%) | 0/20 |
| baseline-file-agent | particle-1 | 17/200 (177) | 190/200, 95.0% (92.5% to 97.5%) | -2.0 pp (-7.0 to +3.0, p = 0.48) | 171/180 (95.0%) | 19/20 |
| gbrain-defaults-f6 | particle-1 | 17/200 (167) | 186/200, 93.0% (90.0% to 96.0%) | reference | 169/180 (93.9%) | 17/20 |
| ext-memory-bank | particle-1 | 18/200 (165) | 186/200, 93.0% (90.5% to 95.5%) | 0.0 pp (-5.0 to +4.5, p = 1.0) | 169/180 (93.9%) | 17/20 |
| baseline-full-context | particle-1 | 31/200 (153) | 183/200, 91.5% (88.5% to 94.5%) | +1.5 pp (-3.0 to +6.0, p = 0.70) | 167/180 (92.8%) | 16/20 |
| ext-extract-first | particle-1 | 16/200 (172) | 167/200, 83.5% (78.0% to 88.0%) | +9.5 pp (+3.5 to +15.5, p = 0.0026) | 151/180 (83.9%) | 16/20 |
| gbrain-defaults | particle-1 | 23/200 (127) | 141/200, 70.5% (65.0% to 76.5%) | +22.5 pp (+17.0 to +28.5, p = 4.4e-12) | 132/180 (73.3%) | 9/20 |
| baseline-hybrid | particle-1 | 26/200 (58) | 73/200, 36.5% (31.0% to 41.5%) | +56.5 pp (+49.0 to +63.5, p = 8.3e-32) | 68/180 (37.8%) | 5/20 |
| ext-verbatim-session | particle-1 | 18/200 (11) | 21/200, 10.5% (6.5% to 14.5%) | +82.5 pp (+78.5 to +87.0, p = 4.3e-50) | 19/180 (10.6%) | 2/20 |
| baseline-none | particle-1 | 4/200 (0) | 0/200, 0.0% (0.0% to 0.0%) | +93.0 pp (+90.0 to +96.0, p = 2.0e-56) | 0/180 (0.0%) | 0/20 |

Paired comparisons against shipped defaults (`gbrain-defaults`) are also preserved in
[`summary.json`](2026-12-01-cost-speed-frontier-rejudge/summary.json) (`paired_vs_gbrain`): without F6,
`gbrain-defaults` trailed `baseline-file-agent` by 25.0 pp, `ext-extract-first` by 23.5 pp and
`ext-memory-bank` by 22.0 pp on Opus. With `GBRAIN_F6=1`, `gbrain-defaults-f6` beats `gbrain-defaults` on
42 Opus questions while regressing on 1 (47 vs 2 on `particle-1`), and is statistically indistinguishable from
`ext-extract-first` (-3.0 pp, p = 0.24) and `ext-memory-bank` (-1.5 pp, p = 0.65) on Opus while beating
`ext-extract-first` by +9.5 pp (p = 0.0026) and tying `ext-memory-bank` (0.0 pp, p = 1.0) on `particle-1`.

### Accuracy by stratum: what `GBRAIN_F6=1` fixes

On `claude-opus-5-5`, `GBRAIN_F6=1` lifts `gbrain` across all eight changing-fact strata, eliminating the worst
misses on withdrawn facts (`s5_withdrawn`, 10/20 to 17/20), full histories (`s8_history`, 12/20 to 19/20) and
as-known/as-of temporal queries:

- `s1_updated`: `gbrain-defaults` 23/30 (76.7%) -> `gbrain-defaults-f6` **29/30 (96.7%)** (vs `ext-extract-first` 29/30, `ext-memory-bank` 28/30, `baseline-file-agent` 28/30).
- `s2_corrected`: 24/30 (80.0%) -> **29/30 (96.7%)** (vs 29/30, 27/30, 30/30).
- `s3_repeated_stale`: 22/30 (73.3%) -> **26/30 (86.7%)** (vs 28/30, 30/30, 30/30; 3 of the 4 F6 misses are in the unextracted held-back sessions below).
- `s4_conflicting`: 24/30 (80.0%) -> **29/30 (96.7%)** (vs 30/30, 30/30, 30/30).
- `s5_withdrawn`: 10/20 (50.0%) -> **17/20 (85.0%)** (vs 20/20, 16/20, 20/20; 2 of the 3 F6 misses are held-back).
- `s6_as_of`: 16/20 (80.0%) -> **19/20 (95.0%)** (vs 20/20, 20/20, 20/20).
- `s7_as_known`: 16/20 (80.0%) -> **20/20 (100.0%)** (vs 20/20, 20/20, 20/20).
- `s8_history`: 12/20 (60.0%) -> **19/20 (95.0%)** (vs 18/20, 20/20, 19/20; the single F6 miss is held-back).

## Bulk-extracted (177 q) versus held-back post-bulk (23 q) split

The cost-and-speed protocol holds back the final 21 sessions of each world (210 sessions across ten worlds, 14.4% of
content tokens) and writes them one by one after bulk import finishes to time write-to-queryable latency. In
`gbrain v0.60.791.0`, `GBRAIN_F6=1` runs `gbrain_f6_build` once at the end of bulk import (extracting 14,746 facts
from 1,330 bulk sessions) and does not run fact extraction on later incremental session writes or inside idle
`gbrain maintain`. By contrast, `ext-extract-first` and `ext-memory-bank` run their extractors on every
held-back session, which is why their write-to-queryable times are 17.8 s to 8.7 min while `gbrain-defaults-f6` stays
at 1.3 s / 1.8 s.

Splitting the 200 questions mechanically by whether any gold session lies in those 21 held-back writes separates the
quality of F6's extracted facts from the lack of incremental extraction:

| System | Reader | Bulk-extracted (177 q) | Held-back post-bulk (23 q) | F6 minus system on bulk 177 (McNemar p) | F6 minus system on held-back 23 (McNemar p) |
| --- | --- | --- | --- | --- | --- |
| gbrain-defaults-f6 | claude-opus-5-5 | 172/177, 97.2% (95.4% to 98.9%) | 16/23, 69.6% (58.8% to 82.4%) | reference | reference |
| ext-extract-first | claude-opus-5-5 | 171/177, 96.6% (91.5% to 100.0%) | 23/23, 100.0% (100.0% to 100.0%) | +0.6 pp (p = 1.0) | -30.4 pp (p = 0.016) |
| ext-memory-bank | claude-opus-5-5 | 168/177, 94.9% (91.6% to 97.8%) | 23/23, 100.0% (100.0% to 100.0%) | +2.3 pp (p = 0.39) | -30.4 pp (p = 0.016) |
| baseline-file-agent | claude-opus-5-5 | 175/177, 98.9% (97.3% to 100.0%) | 22/23, 95.7% (85.0% to 100.0%) | -1.7 pp (p = 0.45) | -26.1 pp (p = 0.070) |
| gbrain-defaults | claude-opus-5-5 | 132/177, 74.6% (68.4% to 80.4%) | 15/23, 65.2% (50.0% to 77.3%) | +22.6 pp (p = 2.0e-11) | +4.3 pp (p = 1.0) |
| gbrain-defaults-f6 | particle-1 | 171/177, 96.6% (94.3% to 98.9%) | 15/23, 65.2% (50.0% to 80.0%) | reference | reference |
| baseline-file-agent | particle-1 | 168/177, 94.9% (91.9% to 98.2%) | 22/23, 95.7% (85.0% to 100.0%) | +1.7 pp (p = 0.55) | -30.4 pp (p = 0.016) |
| ext-memory-bank | particle-1 | 163/177, 92.1% (89.5% to 94.7%) | 23/23, 100.0% (100.0% to 100.0%) | +4.5 pp (p = 0.057) | -34.8 pp (p = 0.0078) |
| ext-extract-first | particle-1 | 152/177, 85.9% (80.2% to 90.6%) | 15/23, 65.2% (42.1% to 89.3%) | +10.7 pp (p = 0.00016) | 0.0 pp (p = 1.0) |
| gbrain-defaults | particle-1 | 127/177, 71.8% (65.5% to 78.1%) | 14/23, 60.9% (42.9% to 75.0%) | +24.9 pp (p = 8.4e-12) | +4.3 pp (p = 1.0) |

Seven of `gbrain-defaults-f6`'s 12 Opus misses (58%) and 8 of its 14 `particle-1` misses (57%) come from those 23
unextracted held-back questions. On the 177 bulk-extracted questions, `gbrain-defaults-f6` reaches 97.2% Opus and
96.6% `particle-1` — matching `ext-extract-first` (+0.6 pp, p = 1.0) and `ext-memory-bank` (+2.3 pp, p = 0.39) on
Opus, matching `ext-memory-bank` (+4.5 pp, p = 0.057) on `particle-1`, and beating `ext-extract-first` by +10.7 pp
(p = 0.00016) on `particle-1`.

### Scaled extraction `$/Mtok` sensitivity and batch-timing diagnostic

Because `f6_build` ran only on the 1,546,513 bulk content tokens (85.6% of the 1,807,356 total content tokens), the
main monthly table amortizes its metered background extraction (`claude-haiku-5-5` + `voyage-4`) across all tokens
at **$1.19/Mtok**, whereas the true rate on extracted tokens is **$1.39/Mtok**.

Scaling `f6_build`'s $1.39/Mtok background extraction rate to **100% of monthly write tokens** (modeling what
monthly spend would be if every ongoing session ran F6 extraction, holding accuracy and hosting fixed):

- **Heavy profile, primary m7i ladder:** `write + background` moves from $0.100 to **$0.116/month** (+$0.016/month);
  total system bill moves from $73.97 to **$73.98/month** (API-only $0.304 to **$0.320/month**). Cost per correct
  answer stays **$0.31** ($0.30 to $0.32) on `claude-opus-5-5` and **$0.27** ($0.26 to $0.28) on `particle-1`
  (API-only: **$0.048** Opus, **$0.0033** `particle-1`).
- **Heavy profile, Graviton m7g sensitivity ladder:** total system bill moves from $30.17 to **$30.18/month**; cost per
  correct answer stays **$0.15** Opus and **$0.11** `particle-1`.
- **Light profile:** `write + background` moves from $0.011 to **$0.013/month** (+$0.002/month); the rounded system
  bill nudges by one cent ($73.62 to $73.63/month on m7i, $29.82 to $29.83/month on m7g), while rounded monthly totals
  with readers ($75.05 Opus / $73.69 `particle-1` on m7i) and every per-correct figure ($2.49 / $2.48 m7i; $1.04 /
  $1.00 m7g) stay unchanged.
- **History-growth diagnostic (187x timing artifact):** `cs1Load`'s first-quarter versus last-quarter write rate
  flags `gbrain-defaults-f6` at $0.031/Mtok in the first quarter versus $5.75/Mtok in the last quarter (ratio 187x).
  This is a batch-timing artifact rather than superlinear scaling: `f6_build` runs once in `finish()` after all bulk
  sessions commit, so all $1.39/Mtok of extraction across the whole corpus lands inside the last quarter's wall-clock
  window (~4x the per-token rate) while quarters 1 to 3 record only commit embeddings. Monthly bills divide total
  ingest spend by total corpus tokens and are not affected.

## Judge calibration and the withdrawn-fact caveat

- **Human calibration of `gemini-4-neon`:** In the
  [2026-11-29 human-labelled judge check](2026-11-29-human-labelled-judge-check.md), `gemini-4-neon` (low thinking)
  matched settled human labels at kappa 0.952 (0.897 to 0.991) on LongMemEval half 1, 0.828 (0.728 to 0.916) on
  LongMemEval half 2, and 0.753 (0.559 to 0.929) overall on changing facts. Inside the 180 human-labelled changing-facts
  answers in `labels.json`, `gemini-4-neon` agreed with people on 145 of 148 non-withdrawn items (98.0%, 3 false
  passes and 0 false fails) and on 15 of 32 `s5_withdrawn` items (16 false fails and 1 false pass).
- **Sensitivity excluding `s5_withdrawn` (180 of 200 questions):** Removing all 20 withdrawn-fact questions leaves
  every `gbrain-defaults-f6` comparison against `gbrain-defaults` and both external extraction servers unchanged in
  direction and significance (while `ext-memory-bank` at 175/180 edges past `ext-extract-first` at 174/180 on Opus,
  and `gbrain-defaults-f6` versus `baseline-file-agent` narrows from -4.5 pp, p = 0.035 to -3.3 pp, 95% interval
  -7.2 to +0.6, p = 0.146). `gbrain-defaults-f6` moves from 94.0% to **95.0%** (171/180) on `claude-opus-5-5`
  (+18.9 pp over `gbrain-defaults` at 76.1%, p = 1.1e-9; -1.7 pp vs `ext-extract-first` at 96.7%, p = 0.61; -2.2 pp
  vs `ext-memory-bank` at 97.2%, p = 0.42) and from 93.0% to **93.9%** (169/180) on `particle-1` (+20.6 pp over
  `gbrain-defaults` at 73.3%, p = 7.8e-10; +10.0 pp over `ext-extract-first` at 83.9%, p = 0.0021; tied with
  `ext-memory-bank` at 93.9%).
- **Spot-check of withdrawn-fact failures and key-match disagreements:** Inspecting failed `s5_withdrawn` answers on
  `gbrain-defaults` (10 fails) and `ext-memory-bank` (4 fails) showed genuine retrieval misses where the answer
  reported a stale retracted value instead of the withdrawal. On `gbrain-defaults-f6`, 2 of the 3 `s5_withdrawn`
  misses came from unextracted held-back sessions. Inspecting answers marked `stale` by key match and `correct` by
  `gemini-4-neon` (such as 13/13 on `baseline-file-agent` Opus) showed accurate paraphrases of withdrawn facts that
  exact key match penalized for naming the canceled item.
- **Cross-family check:** No tested reader is a Google model (`claude-opus-5-5` is Anthropic and `particle-1` is
  Particle), and none of the tested memory systems calls a Google model internally (`gbrain-defaults-f6` extracts
  with `claude-haiku-5-5` and embeds/reranks with Voyage), so `gemini-4-neon` grades zero same-family rows.
- **Limits:** All nine rows measure accuracy on the 200 seeded changing-facts questions from `bg1-dev-01..10`, not
  LongMemEval or real user transcripts. `gbrain-defaults-f6` was measured on 2026-12-01 on `gbrain v0.60.791.0`
  while the eight original rows come from 2026-11-26 to 2026-11-27 (including `gbrain-defaults` on `v0.60.776.0`);
  all nine ran the exact same worlds, readers, probes and metering proxy. Only one frontier judge (`gemini-4-neon`)
  ran here; a second-judge sensitivity check was not run.

## Reproduce

All 3,600 `gemini-4-neon` verdicts (each with `prompt_sha256`, `instrument_sha256`, `finish: "STOP"` and token
usage) and the counted `gbrain-defaults-f6` run archive are committed under
[`2026-12-01-cost-speed-frontier-rejudge/records/`](2026-12-01-cost-speed-frontier-rejudge/records/):

- [`records/verdicts.ndjson`](2026-12-01-cost-speed-frontier-rejudge/records/verdicts.ndjson) — 3,200 verdicts for the
  November 24 saved answers.
- [`records/verdicts-f6.ndjson`](2026-12-01-cost-speed-frontier-rejudge/records/verdicts-f6.ndjson) — 400 verdicts for
  the counted `gbrain-defaults-f6` row.
- [`records/f6-extract.tar.gz`](2026-12-01-cost-speed-frontier-rejudge/records/f6-extract.tar.gz) — all three counted
  `cs1.gbrain-defaults.f6-extract` shards (answers, writes, probes, idle windows, hosting samples and metered usage;
  retrieved evidence, snapshots and lease databases omitted for size, matching November 24's `records.tar.gz`).

To rebuild every JSON artifact, markdown table, bulk-vs-held-back split and extraction sensitivity locally with zero
provider calls:

```bash
GBRAIN_EVALS_BG1_WORLD_END=2026-11-22 bun docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge/recount.ts --write
```

Both archives pass the loader's sum-back check with zero failed triggers, zero missing idle records, zero missing
hosting samples and zero missing or mismatched verdicts: attributed plus unattributed dollars equal billed dollars to
within $0.000001 ($0.00003 unattributed in November 24's startup slot probe and $0.00003 in the F6 startup slot
probes).

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.
