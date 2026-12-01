# Preregistration: does an auto-built ontology help frontier agents answer business questions in SQL, and what does gbrain add? (ontology-sql)

Written 2026-11-29. The file freezes when its pull request merges, before the first paid request. Values that don't
exist yet (dataset hashes not yet downloaded, the harness commit that runs the cells, the judge checks' results, the
ledger run ids) are appended under "Recorded before cells" before the first counted cell. Any other change after the
merge is a dated amendment at the end, never an edit.

## Question

NVIDIA's Auto-Ontology reads a database and writes a map of it for AI agents: what each table and column means, which
tables join, which values a column takes, and named calculations such as revenue. NVIDIA reports it first on the BEAVER
text-to-SQL leaderboard (14.1% against the runner-up's 14.0%, both on Opus 5.5) and ships an evaluation repository with
WWI, BIRD Mini-Dev and FDABench-Lite, but publishes no scores for those three, and its control is a single model call
with no tools while Auto-Ontology loops and probes the database.

**The questions:** (1) with matched models, does Auto-Ontology answer more questions correctly than NVIDIA's own
control on NVIDIA's own evaluation datasets; (2) does it answer more than a fair agent that sees the schema and can run
SQL; (3) what does gbrain add on top of that agent; and (4) how does gbrain, given the same documentation, compare with
Auto-Ontology like for like? A second lane asks whether Auto-Ontology's graph built from chat history beats gbrain on
BEAM, the long-conversation memory test this repository already runs. The answers decide which Auto-Ontology ideas
gbrain's maintainers (GBRA-108) build, and this category becomes the frozen yardstick those changes are measured on.

## Public lesson

- If the ontology helps: "We learned that an auto-built map of a database (meanings, joins, valid values, named
  calculations) lifts a frontier agent's correct answers by X points over the same agent with only the schema. You
  should give agents that work on business data a documented map, not just the schema."
- If it doesn't: "We learned that a frontier agent that can read the schema and run SQL already gets what an auto-built
  ontology adds (difference X, interval Y to Z). You should test a plain agent with SQL before you build an ontology
  layer."
- For gbrain either way: "gbrain on top of a schema agent changed correct answers by X points (interval Y to Z)," stated
  plainly, losses included.

## Evidence class

Held-out confirmation on public data, labelled with its limits. Every dataset is public and may have been seen in model
training. BIRD Mini-Dev comes from BIRD Dev, which NVIDIA tuned Auto-Ontology's BIRD-specific extra prompts against
(they stay off here, as NVIDIA's default). WWI's gold queries were written by NVIDIA, and 11 of its 41 are near copies of
saved analyses only the ontology arm could retrieve in NVIDIA's setup (handled under Arms). BEAVER's public dw split is
not the leaderboard's hidden test set. None of the gbrain arms were tuned on any of these datasets.

## Build and data

- **gbrain build.** The newest release on gbrain's master at launch; today v0.60.786.0 (`586d1faab`), the pin this
  pull request moves package.json to. If a newer release lands before the first counted gbrain cell, a dated amendment
  re-pins before that cell. The build freezes once counted gbrain cells start.
- **Upstreams.** NVIDIA auto-ontology-eval at `871bb9244ae8efc57a950721e4496dbb4c3adbb5`, auto-ontology at
  `e83ea37c74408bf1babdc6a2f75a0abd9f85f7a7` (the commit the evaluation repository pins), NeMo Gym at
  `5d6429f5b1362af47954d8cf72f03cbe443ff941`, Python 3.13. NVIDIA's source runs unpatched.
- **Datasets** (`eval/runner/ontology-sql/datasets.lock.json` pins each download by SHA-256; a mismatch refuses with
  `DATASET_HASH_MISMATCH`):
  - WWI, 41 questions from the evaluation repository (MIT, Microsoft's sample database), on Postgres 17.
  - BIRD Mini-Dev, 500 questions, the corrected package of 2025-07-04 (Google Drive file id
    `13VLWIwpw5E3d5DUkMvzw7hvHE67a4XkG`; the older Aliyun archive has duplicate and wrong gold rows), SQLite.
  - FDABench-Lite, its 169 SQL tasks as the evaluation repository seeds them.
  - BEAVER dw, 100 questions drawn with seed 77 as the evaluation repository draws them, from Hugging Face
    `beaverbench/beaver-query` and `beaverbench/beaver-table` (MIT; access needs a Hugging Face account that accepts the
    authors' contact-sharing condition), on MySQL 8. BEAVER never blocks the rest: without access at launch it is
    reported as left out.
  - No dataset content is committed. The keyless CI slice uses a small synthetic database written for this repository
    (`eval/runner/ontology-sql/fixtures/ci-slice/`).
- **Licences.** BIRD is CC BY-SA 4.0, so nothing derived from it is committed. NVIDIA's `exec_match.py` is vendored by
  hash with its Apache-2.0 notice. The other datasets' licences are recorded before cells.
- **Harness.** The gbrain-evals commit that carries this file. Runner: `eval/runner/ontology-sql/`. NVIDIA's harness
  runs through `ao-arm.sh` with every model, embedding and rerank endpoint pointed at the repository's metering proxy
  (`eval/runner/harness-metering-proxy.ts`, AO route profile); a preflight refuses with `AO_ENDPOINT_UNSET` unless
  every endpoint variable points at the proxy, because an unset one silently routes to NVIDIA's gateway.

## Arms

SQL lane, one sample per question per arm per model:

| Arm | What the model gets | Source |
|---|---|---|
| C1, NVIDIA's control | Question, evidence and schema dump (plus BIRD's column descriptions); one call, no tools | NVIDIA `schema_only_sql`, unchanged |
| C2, agent control | The same text as C1 plus the dataset's saved analyses, in the prompt; tools `run_sql` and `submit` | this repository |
| AO, Auto-Ontology | Question and evidence; its own pipeline retrieves from its ontology and probes values | NVIDIA `auto_ontology_sql`, every model role set to the model under test |
| GB, gbrain | Question and evidence; gbrain's read tools over the exported documentation pages, `run_sql` and `submit`; no schema in the prompt | this repository |
| GB+, gbrain on the agent control | C2's exact prompt plus gbrain's read tools | this repository, Opus only |

- **Agent loop (C2, GB, GB+).** One loop, budgets of 24 tool calls and 10 SQL runs (Auto-Ontology's own), `run_sql`
  returns at most 100 rows with a 30-second timeout, plain prompt, no gstack anywhere (R44). Prompts are recorded by
  hash before cells.
- **gbrain loading.** A deterministic exporter (`to-pages.ts`, no model and no value profiling) writes one page per
  table with its columns, types, declared keys and the dataset's own descriptions (the same text the controls get),
  declared foreign keys as typed links, and each saved analysis as a page. gbrain imports them with its shipped
  features only. Anything gbrain doesn't do yet shows as a lower score.
- **gbrain's query expansion** (which calls a Haiku model inside gbrain) is removed from the tool schema and forced off,
  as `eval/runner/tool-bridge.ts` does for every agent arm, so no model outside the models list runs.
- **WWI leak.** The headline WWI score uses the 30 questions whose gold query is not a near copy of a saved analysis;
  all 41 are shown and labelled. Every arm except C1 gets the same saved analyses.
- **Auto-Ontology's ontology** is built once per database with Opus 5.5 and reused for every reader model. Its rows for
  Sol and particle-1 are labelled "Opus-built ontology", with the build's cost amortised into their cost per correct
  answer. Embeddings and rerank go to Voyage through the proxy (2,048 dimensions, `passage` sent as `document`), a
  stated deviation from NVIDIA's Nemotron embedder. BIRD-specific extra prompts are off and BIRD-Interact is off.
- **Sensitivity row.** Auto-Ontology as NVIDIA's code ships it (Opus for SQL, Sonnet 5.5 for its helper calls; role
  system-internal), Opus only, on WWI and BIRD Mini-Dev. Descriptive.
- **BIRD no-evidence run.** On Opus, C2, AO, GB and GB+ on BIRD Mini-Dev with the evidence field removed. BIRD's
  evidence hands every arm the definitions an ontology would supply, so this is the in-version ceiling-raise attempt
  (R61). Secondary and descriptive.
- **BEAVER dw** runs every SQL-lane arm and model and is reported as its own table.

BEAM lane: three arms as cells of the existing BEAM harness at the 100K tier (20 conversations, 400 questions): gbrain
(its existing adapter), AO-graph (Auto-Ontology's conversation graph and its semantic node and path search) and AO-vector
(its plain turn-vector search, the graph's own ablation). Every arm delivers to the harness's 8,000-token target with
the same reader prompt, and must pass the harness's delivered-context gate (mean and p95 within ±10%,
[CONTRACTS.md](../../eval/harness-provider/CONTRACTS.md)). Readers: claude-opus-5-5, particle-1 and gpt-6.2-sol.

**Why the Claude Code and Codex rule (R110) does not apply.** Every model here runs through its provider's API inside
the same harness for every arm, and no coding agent product is under test.

## Readers and judges

| Model | Role |
|---|---|
| claude-opus-5-5 | under test; builds Auto-Ontology's ontology and AO-graph's graph, and extracts gbrain's facts in the BEAM lane (extractor); BEAM co-judge for Sol and particle-1 rows |
| particle:particle-1 | under test; never a judge |
| gpt-6.2-sol | under test; BEAM co-judge for Claude rows |
| gemini-3.5-flash | BEAM protocol judge, fixed by the harness |
| voyage:voyage-4-large, voyage:rerank-2.5 | Auto-Ontology's embedder and reranker in place of NVIDIA's (system-internal replacement) |
| voyage:voyage-4, voyage:rerank-3-lite | gbrain's shipped embedder and reranker at the pinned release (system-internal; read again before cells) |
| claude-sonnet-5-5 | Auto-Ontology's helper model as shipped, sensitivity row only (system-internal) |

Each model runs at one fixed reasoning setting in every arm (`eval/runner/ontology-sql/models.ts`): Opus at the
API's default thinking with output room from `withThinkingRoom`, Sol at `reasoning_effort: medium`, particle-1 at
`reasoning_effort: high`. Anthropic requests use the native Messages API with tool-based structured output.

The SQL lane has no model judge: NVIDIA's `exec_match.py` runs the predicted and gold SQL and compares the result rows
(BIRD's rule; BEAVER's string-normalised rule for BEAVER). The BEAM lane's three judges are each checked before any
counted unit on 100 outputs labelled blind by a model panel (gemini-4-neon, gemini-4-carbon, gpt-6.2-astra and
claude-opus-5-5, less the judge's own model, by majority; R131); each must reach kappa of at least 0.6, and the report
says "checked by a model panel, not people". No judge grades its own family's rows.

## Metric and denominator

- **SQL lane.** Correct answers (execution match) over the questions in the analysis set, per arm and model, paired by
  question. The confirmatory endpoint pools WWI's 30 clean questions, BIRD Mini-Dev's 500 and FDABench-Lite's 169,
  weighted by question; WWI's full 41, BEAVER and the no-evidence run are reported apart. Cost per correct answer comes
  from the proxy's metered usage.
- **Failures.** NeMo Gym's in-harness metrics, which count a failed or missing rollout as zero, are ignored; the scorer
  (`score.py`) runs offline and serially on every arm's SQL. A transport or harness failure is typed apart from model
  output and never counted wrong: the unit is retried once under a named rule (particle-1 only when the failure is
  proven to have happened before anything was sent), and a failure that persists drops that question for every arm,
  reported per arm. No output is a miss. A provider's safety stop is a miss reported on its own (R38, R95). A gold query
  that fails or times out drops its question for every arm. The proxy caps concurrency per provider and passes
  Retry-After back to the client.
- **Read-only data.** Postgres through a role with `default_transaction_read_only` and a statement timeout, Auto-Ontology's
  catalog in its own database, SQLite opened with `mode=ro&immutable=1`, MySQL in a read-only session; database files are
  hashed before and after.
- **BEAM lane.** The protocol judge's score over 400 questions, per arm and reader, with a paired bootstrap clustered by
  conversation (20 clusters). The abilities (knowledge update, contradiction resolution, event ordering, abstention) are
  descriptive.

## Decision rule

- **Confirmatory family (Opus, SQL lane), Holm across four contrasts:** P1 AO − C1, P2 AO − C2, P3a GB+ − C2, P3b GB − AO.
  Sol and particle-1 rows are descriptive with unadjusted intervals.
- Each contrast reads its Holm-adjusted 95% interval from a 10,000-resample bootstrap stratified by dataset, with exact
  McNemar beside it. "Helps" only when the lower bound is above 0; "hurts" when the upper bound is below 0; "matches"
  only when the whole interval lies inside ±5 points (two one-sided tests); otherwise "no measurable difference at this
  sample size". The same wording applies to the particle-1 gap to Opus and to the BEAM lane.
- **Smallest detectable difference,** stated in advance: about 5.6 points for each confirmatory contrast (699 paired
  questions, about 20% discordant pairs, 80% power, Holm's strictest step). BEAM lane, overall: about 5 to 7 points; if
  the pilot puts it above 6, 500K-tier conversations are added on Opus only by dated amendment before counted cells.

## What each outcome changes

| Outcome | What we do |
|---|---|
| P2 helps and P3b shows GB behind AO | The ontology ideas help on business data. GBRA-108 builds the portable ones first (confirmed links, named calculations, answerability checks, valid-value facts through an exporter recipe, not core database connectors). A roadmap item counts as done only when GB+ − C2 grows by at least half of AO − C2 on this frozen category. |
| P2 matches or shows no measurable difference | The SQL ontology adds nothing a frontier agent with schema and SQL can't do. The BIRD no-evidence run is read as the ceiling-raise (R61), then one "Why null?" cycle (R48) ends in KEEP, FIX-METHOD or CUT-CANDIDATE. GBRA-108 takes only the memory-graph ideas, judged on the BEAM lane, and adds no SQL features. |
| P2 hurts | Reported plainly; GBRA-108 adds no SQL features. |
| P3b matches, or GB ahead of AO | gbrain already matches Auto-Ontology like for like: no SQL roadmap items, and the page says so. |
| P3a helps | gbrain adds value on top of a schema agent; the page says so with the interval. |
| P3a matches or shows no measurable difference | gbrain adds nothing measurable on top of a schema agent; the page says so. |
| P3a hurts (GB+ below C2) | GBRA-108 investigates gbrain's tool selection before any roadmap item, and the page reports the loss. |
| P1 helps | NVIDIA's advantage over its own control reproduces with matched models. |
| P1 does not help (AO at or below C1) | The page says plainly that NVIDIA's advantage did not reproduce with matched models and our proxy, with every deviation listed. |
| BEAM: AO-graph helps over gbrain overall | GBRA-108 prioritises statement revisions, semantic edges, path embeddings and the prose note, with this lane as their acceptance test. |
| BEAM: matches or no measurable difference | Those ideas move down GBRA-108's roadmap. |
| BEAM: gbrain ahead | The page says so. |
| particle-1 on GB costs at most a fifth of Opus per correct answer and its gap to Opus matches inside ±5 points | We recommend it for structured-data development loops; otherwise we don't. |

Later reruns of only the gbrain arms on a new gbrain release are marked as not run at the same time as the other arms.

## Pilot per arm

Each arm's pilot spends at most a tenth of that arm's budget: 20 questions per dataset per model (WWI's pilot uses only
the 11 leaked questions, so the headline 30 stay unseen). It must show:

- **C1:** NVIDIA's control produced SQL for every question through the proxy, with no NVIDIA endpoint called.
- **C2:** the trace shows `run_sql` calls and a `submit`.
- **AO:** the trace has Auto-Ontology's retrieve and value-validation nodes, every model, embedding and rerank call went
  through the proxy, and no NVIDIA endpoint was called.
- **GB and GB+:** the trace shows gbrain tool calls returning exported pages.
- **Every arm:** every task is supplied with usable gold, the proxy routed every role, no more than 5% no output, and
  the planned concurrency holds without a rate-limit stop.
- **BEAM arms:** graph nodes and edges retrieved (AO-graph), the delivered-context gate passing, and each judge's
  check passing before any counted unit (the judge checks run in their own paid stage, sized to what they need).

An arm that fails is fixed or left out and reported as left out. If particle-1 can't do Auto-Ontology's structured
output or tool calling, that is reported as a result.

## Judge check

SQL lane: no model judge (execution match). BEAM lane: gemini-3.5-flash (protocol judge, all rows), gpt-6.2-sol
(Claude rows) and claude-opus-5-5 (Sol and particle-1 rows), each checked on 100 outputs labelled blind by the model
panel above, kappa of at least 0.6, errors read per arm.

## Interim look

One look at half the confirmatory questions (stratified by dataset, in a seeded random run order), with O'Brien-Fleming
bounds at two-sided alpha 0.05: stop for a difference only when every decision contrast crosses |z| ≥ 2.80; the final
look uses 1.98. Stop for futility only when conditional power under the planned effect is below 10% for every contrast.
No other look counts. A run that stops early says so and reports its estimates as possibly overstated.

## Budget

Ledger: the shared budget ledger (`eval/runner/budget-ledger.ts`), one budget run per paid window, with every request
priced and reserved by the metering proxy before it is sent. A cap is set in the ledger; reaching it pauses the run at
the cell boundary until the cap is extended, and the run resumes from its output directory. Particle runs in a single
paid window covering every particle-1 cell. Dollar amounts live in the tracking issue (GST-4169).

## Harness details fixed before any cell

These are choices the harness makes that a reader needs to judge the numbers. Each is tested keyless in this pull
request unless it says otherwise.

**Datasets and ids.** Task ids map to the evaluation repository's names (`wwi-<id>` to `wideworldimporters-<id>`,
`bird-minidev-<id>` to `bird-<id>`, `fdabench-lite-<id>` to `fdabench-<id>`, `beaver-dw-<id>` to
`beaverbench-<id>`). FDABench's database files and descriptions and BEAVER's three artifacts are not hashed yet (no
download without access here); their hashes are recorded below before cells, and the loader refuses them until then.

**Scoring.** Each gold query runs once with the full time limit before any prediction is scored, and a gold that fails
or times out drops its question for every arm. This departs from NVIDIA in two places, both so that one slow arm can't
remove a question for that arm alone: NVIDIA's BIRD scorer shares one time limit between the prediction and the gold
and counts a failed gold as a miss, and its BEAVER scorer treats a failed gold as an empty result. On BEAVER, an answered
query that errors or times out counts as an empty result (NVIDIA's rule), so it matches an empty gold. No output and a
provider refusal are misses everywhere. SQLite runs under an authorizer that allows reads only. A question drops for
every arm of the same model and evidence condition, so an Opus failure never drops a Sol row; missing and
budget-refused rows drop the same way, and each drop is counted against the arm that caused it. Cost per correct answer
counts every attempt, retries included.

**Statistics.** Holm uses four contrasts even if one is missing, ordered by exact McNemar p. Each interval is a
percentile bootstrap at Holm's level for its step. "Helps" and "hurts" are read before "matches", and "matches" needs
the Holm-adjusted 95% interval strictly inside ±5 points (stricter than a 90% two-one-sided interval). The interim z is
McNemar's normal statistic and a crossing counts in either direction; conditional power uses the B-value formula under
a planned effect of 5.6 points; a missing confirmatory contrast blocks both stops; after the interim look the final
two-sided level is the one the 1.98 bound spends (about 0.0477). The BEAM comparison needs all 20 conversations.

**Agent arms.** The exporter's pages are imported with gbrain's file importer, so gbrain treats them as curated pages
rather than quoted chat, and declared foreign keys become `references` links. In a paid run gbrain embeds and reranks
with its shipped models through the metering proxy; the keyless CI slice runs keyword-only and says so in its receipt.
Opus uses the Messages API with `max_tokens` from `withThinkingRoom` at 16,000 and its thinking blocks sent back each
turn; Sol and particle-1 use Chat Completions with `max_completion_tokens` 32,000. `run_sql` admits one read statement
(SELECT, WITH, VALUES, EXPLAIN, SHOW, DESCRIBE, or a SQLite PRAGMA without `=`), because a read-only SQLite connection
still allows `VACUUM INTO`; results stop at 100 rows and 20,000 characters. A model turn with no tool call gets one
nudge and a second ends the unit as no output; `submit` counts toward the 24 calls. GB+ sends C2's exact prompts, so
their prompt hashes match. Units run in a seeded shuffle (seed 1). A failure counts as proven before sending only for a
connection that never opened or the proxy's `mpw_proxy_upstream_unreachable`; a particle-1 rate limit therefore drops
its question rather than being resent.

**NVIDIA's harness.** Auto-Ontology's ontology is built once per database by claude-opus-5-5 and reused by every reader
and by the as-shipped row. Its Anthropic calls are translated to the Messages API: a `json_schema` response format
becomes a tool with automatic tool choice and an instruction (Claude 5 rejects a forced tool), and `strict` is
dropped; an Anthropic request that asks to stream is refused. The proxy raises a particle-1 request's output limit to
particle-1's floor of 16,000 tokens, the counterpart of `withThinkingRoom` for Opus. NVIDIA's discarded policy call
stays on the helper model at its own 1,024-token limit. NeMo Gym's client retries rate limits and 503s for up to an
hour; the proxy never retries but meters each retried request. Concurrency is 8 per provider at the proxy and 3 in Gym
(NVIDIA's default). Two parts are not wired yet and are wired by dated amendment before their cells, or left out and
reported as left out: C1 and AO on BEAVER (MySQL through NVIDIA's harness) and AO in the BIRD no-evidence run (NVIDIA's
task builder has no switch for it).

**BEAM lane.** All 20 BEAM-100K conversations include the 14 sealed ones. GBRA-49's ruling of 2026-10-10 reopened them as
regression and descriptive evidence and records that P4's reservations on them are spent; so the BEAM lane is
descriptive, not held-out, and its rows for those 14 conversations stay aggregates-only in git and on Drive until Q1's
sealed wave S2a has run. The gbrain arm uses the newest BEAM run's combined settings with three changes: facts
extraction on claude-opus-5-5 (the same model that builds Auto-Ontology's graph, in place of gbrain's Haiku default),
gbrain's shipped reranker (rerank-3-lite) and query expansion off; so it is not identical to the published BEAM row.
Each cell's ledger cap is a placeholder until set in the tracking issue.

## Known limitations

- Public data, possibly in training data; BIRD Dev was used in Auto-Ontology's tuning.
- Voyage replaces NVIDIA's Nemotron embedder and reranker, and our proxy translates Auto-Ontology's model calls; both are
  deviations from NVIDIA's setup, listed on the results page.
- The ontology is built once with Opus for every reader.
- gbrain runs on PGLite, its shipped default; the Rust engine joins when it serves search and links.

## Recorded before cells

Recorded 2026-11-30, before the first counted cell.

- **Manifest:** [2026-11-29-ontology-sql/manifest.json](2026-11-29-ontology-sql/manifest.json), written by
  `stats.ts manifest` from the three datasets' task files and the planned cells in
  [manifest-cells.json](2026-11-29-ontology-sql/manifest-cells.json). Its `manifestSha256` is
  `64350bfddf87c8257452c35e9c26ab3b8dbe61a016164b53cd0b24ba34fc7dec`, and the file's sha256 is
  `33feea2a9148a35f27a0abd09fe49e5616c84ae15cc62db1d1dbe6f2d1e20618`. It plans 699 pooled questions: BIRD Mini-Dev 500,
  FDABench-Lite 169 and WWI 30. The interim half is 250, 84 and 15. WWI's 11 leaked questions run and are reported apart.
- **Seed:** 453784271, drawn from `/dev/urandom` once before the manifest was written.
- **Harness commit:** af381ce901914bf1ef001462c0383ad6f7918a03. Counted cells run at the commit that carries this
  entry, which changes only this document and adds the manifest. The gbrain build is v0.60.787.0
  (`3174db8e7b0ed275ae68d198d2ae5fc0ed7eea4a`). The Auto-Ontology pin is `871bb9244ae8efc57a950721e4496dbb4c3adbb5`.
- **Ledger runs:** `ontology-sql-counted-2026-11-30T07-55-00-182Z-fd8d0ca1` for claude-opus-5-5, gpt-6.2-sol and the
  judges, and `ontology-sql-counted-particle-2026-11-30T07-55-00-240Z-819e6f86` for every particle-1 cell.
- **Order:** the confirmatory cell (claude-opus-5-5, with evidence, every arm) runs its interim lists first, and the
  interim look is taken on exactly those questions before any other SQL question is scored. The BEAM lane runs alongside.

## Amendments

### 2026-11-29, before any paid request: newest gbrain, harness fixes from the review, and BEAVER left out

1. **gbrain build.** gbrain v0.60.787.0 (`3174db8e7`) became the newest release on master after this file was written,
   so every gbrain cell runs on it instead of v0.60.786.0. It is one release and 11 commits later, mostly in the Rust
   engine and docs; PGLite, the engine these cells use, did not change. The build freezes when the first counted gbrain
   cell starts.
2. **Resent particle-1 requests.** This replaces "NeMo Gym's client retries rate limits and 503s for up to an hour; the
   proxy never retries but meters each retried request". NeMo Gym's client and Auto-Ontology's own model calls still
   resend failed requests (their retry counts are fixed in NVIDIA's code), and the proxy meters every resent request.
   For particle-1, the proxy now refuses a request whose body is byte-identical to one still in flight, or to one that
   failed in a way not proven to happen before sending, or to one whose answer arrived after the client had given up
   (HTTP 409, `mpw_particle_resend_refused`, nothing sent), so within one run a particle-1 request that may have been
   billed is never sent twice. The proxy remembers bodies only while it runs, so a particle-1 resume or rerun happens
   only inside a granted paid window and skips questions whose recorded earlier attempt may have been billed; after a
   crash, an attempt that was in flight and never recorded may be asked again. Gym runs with
   `NEMO_GYM_MAX_ROLLOUT_ATTEMPTS=1`.
3. **Retry in NVIDIA's arms.** C1 and AO follow the same named rule as the agent arms: a question whose first attempt
   failed in transport or in the harness runs once more as a second Gym run on just those questions (attempt 2), except
   on particle-1. Each run of NVIDIA's harness holds exactly the questions it was given (a task-id list, joined to
   NVIDIA's task file on database and question text), so the WWI pilot runs only the 11 leaked questions.
4. **AO in the BIRD no-evidence run** is wired: its task file is built by NVIDIA's own `build_records` with
   `evidence=False`, which NVIDIA's command line offers only for BEAVER. NVIDIA's source still runs unpatched.
5. **BEAVER is left out.** Its data is gated behind a Hugging Face token this run does not have, and NVIDIA's arms would
   also need MySQL wiring, so BEAVER is left out of every arm and reported as left out (R111). Nothing else changes: it
   was never in the pooled endpoint.
6. **Frozen manifest and the interim schedule.** Before the first counted cell, `stats.ts manifest` writes the planned
   questions of each pooled dataset, the planned cells, and the interim half: for each dataset, the first half (rounded
   down) of its questions in an order shuffled with a recorded seed, so the look is stratified by dataset. The manifest's
   SHA-256 and seed go under "Recorded before cells". The confirmatory cell (claude-opus-5-5, with evidence) runs its
   interim lists first. The interim look reads exactly those questions, takes its planned final size from the manifest,
   and refuses to run without it or with any other question scored. The final analysis refuses a cell, arm or question
   outside the manifest and a planned unit with no scored row. A report made without the manifest says it is not a
   counted verdict.
7. **Cost per correct answer.** Each paid run is one arm and writes the metering proxy's spend (every attempt and every
   request label, gbrain's Voyage requests included) beside its predictions. Cost per correct answer is that spend over
   correct answers among every scored question it paid for: WWI's 11 leaked questions are included, since they were
   paid for. Each dataset's Auto-Ontology build is spread evenly over the AO rows of every reader model and evidence
   condition that reused it. A dataset with scored rows but no spend record makes that cost unknown.
8. **Database outages.** When a database connection fails or breaks while `score.py` runs, it refuses and writes
   nothing (`OSQL_SCORE_DATABASE_UNAVAILABLE`), so no answer is marked wrong because a database was down; the pass is
   rerun once the database is back.
9. **Paid windows, resumes and budget stops.** Both runners refuse a paid run without the granted paid window. The agent
   runner resumes only the same cell (dataset, arm, model, evidence condition, seed, task selection and settings),
   continues attempt numbers from earlier attempts, records a gbrain unit that was running when the run paused on a
   budget refusal as budget-refused, and drops a particle-1 unit whose refused attempt was billed for a turn instead of
   asking again; its receipt is publishable only when every planned unit finished. A run of NVIDIA's arms in which the
   proxy refused any request on the budget is not scored. For Opus and Sol it is rerun into a fresh output; a
   particle-1 cell stays paused for the experiment's owner to decide, and any rerun covers only questions with no
   particle-1 request in its log.
10. **Auto-Ontology as shipped.** Its rows carry the label `as-shipped` and stay out of every analysis set, health gate
   and contrast; they are reported in their own descriptive table.

### 2026-11-30, after the pilot's first stage and before any counted cell: Sol's API, the gbrain wiring gate, and two setup fixes

The pilot's first stage ran claude-opus-5-5 and gpt-6.2-sol on the agent arms, and Opus on C1, AO and Auto-Ontology's
build, then stopped on setup failures (R111). No counted cell has run. Its findings change four things:

1. **Sol uses OpenAI's Responses API.** Every gpt-6.2-sol request on the agent arms returned HTTP 400 and was not
   billed: "Function tools with reasoning_effort are not supported for gpt-6.2-sol in /v1/chat/completions. To use
   function tools, use /v1/responses or set reasoning_effort to 'none'." Auto-Ontology's route sent Sol the same way,
   so its C1 and AO would have failed as well. Sol keeps `reasoning_effort: medium`, sent as `reasoning: { effort:
   medium }` to `/v1/responses` with `store: false`, in both the agent loop and the Auto-Ontology route. The agent loop
   sends back each turn's encrypted reasoning along with its tool calls, the way the Responses API expects for tool loops.
   Auto-Ontology's route carries no reasoning between turns, because NVIDIA's Chat Completions client has no field for
   it, so Sol on C1 and AO reasons afresh on each call, as it would have on Chat Completions. Function tools go out with
   `strict: false` (the Responses API's default is strict), so Sol gets the same unconstrained tool schemas Chat
   Completions would have sent; a tool NVIDIA marks strict keeps its own setting.
   On the Auto-Ontology route, a Chat Completions request from NVIDIA's code is translated to a Responses request (tools,
   tool choice, earlier tool calls and results, and a JSON-schema response format) and the reply back into a chat
   completion. Sampling and stop fields, which a reasoning request does not take, are dropped with a note in the request
   log. NVIDIA's code is unchanged. Effort `none` on Chat Completions was turned down because it is a weaker Sol than
   the one registered above. Under "Harness details", "Sol and particle-1 use Chat Completions" now reads "particle-1
   uses Chat Completions and Sol the Responses API", with the same 32,000-token output limit (`max_output_tokens`).
2. **The GB and GB+ pilot gate checks the wiring once per arm.** The gate "the trace shows gbrain tool calls returning
   exported pages" passes for an arm when at least one pilot dataset's trace shows it. On Opus, WWI GB made 12 gbrain
   searches and FDABench GB made 13, and both returned exported pages. BIRD GB, WWI GB+ and BIRD GB+ answered without
   calling gbrain at all. Once the wiring has been shown, a cell in which the model never calls gbrain is a measured
   outcome. It is not a broken setup. It counts toward P3a, and toward GBRA-108's tool-selection branch under "What each
   outcome changes". The GB and GB+ prompts are unchanged: nothing pushes the model to call gbrain.
3. **Auto-Ontology's Anthropic requests carry `anthropic-version`.** Every Opus ontology-build request got HTTP 400
   "anthropic-version: header is required", because the harness proxy never added that header on the Auto-Ontology
   route. The proxy now sets it when the client leaves it out. Nothing else in those requests changes.
4. **NeMo Gym's server environments and Auto-Ontology's migrations.** Gym pins each server's own environment to the
   parent's nemo-gym version (0.7.0rc0, built from the pinned Git commit), which is on no package index, so the C1
   server could not be installed. `ao-arm.sh` now builds the pinned Gym commit into a local wheel and points uv at
   it. Auto-Ontology's catalog migrations had been fetched from GitHub on first use, which failed twice in the pilot.
   They are now copied from the pinned Auto-Ontology checkout. The pins are unchanged and NVIDIA's code runs unpatched.
5. **FDABench's repeated questions.** FDABench-Lite asks some questions more than once on the same database, under
   different question ids (70 of its 169 rows fall in 24 such groups). NVIDIA's arms join each of their rows to ours by
   database and question text, so these refused, and C1 and AO ran nothing on FDABench. A row that matches several
   questions now narrows to the one with the same question id (NVIDIA's `fdabench-FDA0805` is our
   `fdabench-lite-FDA0805`). Anything still ambiguous refuses, as before.
6. **A reader refusal counts the context it was sent.** In the BEAM pilot, Opus refused (Anthropic `stop_reason:
   refusal`) 9, 7 and 11 of 40 answers in the AO-graph, AO-vector and gbrain cells. These refusals are scored as answers
   and reported as their own outcome. The harness had recorded their delivered context as 0 tokens, even though the
   context was sent, and that dragged the delivered-context gate's mean below its band. Each refusal now records the
   context its prompt carried. Recounted from the pilot's receipts, the AO-graph and AO-vector cells pass the gate
   (means 7,951 and 7,929, p95 7,997 and 7,993 against 8,000 ± 10%).
7. **gbrain's delivered context is cut to its budget.** Item 6 left out that the recount still fails the gbrain cell:
   with its refusals counted, its delivered context averages 8,565 tokens with p95 9,551 over 39 answered questions,
   against 8,000 ± 10%. gbrain's page fill returns whole pages, so the last pages it adds run past the `token_budget`
   the lane asks for, and asking for less would not bring the context inside the band. The combined-v2 lane now cuts
   the rendered context to `delivered_tokens` (8,100) before the reader sees it (`trim_to_delivered` in the three
   gbrain BEAM cells). Trailing documents are dropped, then the last one kept is cut short at the longest prefix that
   fits. The facts block is never cut. Each read records its tokens before and after the cut, the tokens cut, and the
   documents dropped or cut short. Applied offline to the pilot's 40 gbrain reads, the cut changes 37 of them and removes
   19,582 of 343,429 tokens (5.7%): at most 1,487 from one read, a median of 287 among the reads it changes. It drops
   164 documents and cuts 37 short, and the delivered context then averages 8,096 tokens with p95 8,100. gbrain's
   build, settings, retrieval calls and reader prompt are unchanged, and the arm is not exempted from the gate. The
   gbrain cell reruns its two pilot conversations at the commit that carries this item. If its p95 is still outside
   the band, the pilot stops there.
8. **A repeated particle-1 question waits instead of being refused.** In the particle-1 pilot, NVIDIA's harness sent
   C1's requests for FDABench's FDA0781 and FDA0783, two questions with the same text on the same database, as
   byte-identical bodies 2.6 seconds apart. The harness proxy holds every particle-1 body it sends so that a client's
   retry of a request Particle may have billed is never sent again, and it refused the second body as still in
   flight. FDA0783's C1 row was recorded as a transport error. The rule stays, but an identical body that arrives while
   the first is in flight now waits for it to settle. It goes out if the first was answered to a client still waiting
   for it, and it is refused, as before, if the first failed in a way not proven to happen before sending or its
   client had gone (a retry). claude-opus-5-5 and gpt-6.2-sol are unaffected: the hold applies to particle-1 only.
   Every counted particle-1 cell runs at the commit that carries this item.

The pilot continues at the commit that carries this amendment, under the same pilot window.

### 2026-11-30, during the counted run: how the cells were run on one machine

This entry records run-order fixes made during the counted run. They are fixes to the script that runs the cells one
after another on the run machine. The harness commit, the arms, prompts, models, questions and scoring are unchanged,
and every counted cell still runs at the commit named under "Recorded before cells".

1. **Auto-Ontology runs one at a time.** The first launch ran the SQL lane and the BEAM lane side by side, and every
   C1 and AO interim run stopped before its ontology build: `ao-arm.sh` binds its catalog database to
   127.0.0.1:5432, and the BEAM AO-vector cell's embedded Postgres was already listening there (Docker: "failed to bind
   host port 127.0.0.1:5432/tcp: address already in use"). The runs stopped at step 4 of `ao-arm.sh`, before the
   metering proxy started, so no model request was sent. The pilot had run the two lanes one after the other, so it
   never hit this. The same overlap would also have put the BEAM AO-graph and AO-vector cells on one embedded Postgres
   instance (`mpw-ao`), where one cell's shutdown stops the other's database. So every Auto-Ontology run, SQL or BEAM,
   now takes one blocking lock before it starts (`flock -o <run dir>/ao.lock`, around `ao-arm.sh` and around
   `harness:cell run` for the AO cells), and the BEAM AO cells start after the interim half's last cell. The gbrain
   BEAM cells do not use that port and still run alongside. All six C1 and AO interim cells reran after the fix and are
   in the interim look and the analysis, and the results page says they reran. Separately, the BEAM AO-graph Opus cell
   first failed at planning: three cells planned in the same second and all three fetched the BEAM dataset into one
   cache file, and AO-graph read it half-written (`JSONDecodeError: Invalid control character`). It sent no request,
   and it ran again once the cache was complete.
2. **A stage counts as done only when its cells finished.** The script had marked the interim half done even though its
   C1 and AO runs had failed. The interim half is now marked done only when all 15 of its cells have predictions, and
   the BEAM lane only when all six of its cells passed.
3. **AO on particle-1 reuses the Opus-built ontologies on a second machine.** The particle-1 cells run on their own
   machine, so the Auto-Ontology catalog volume was copied there byte for byte. `ao-arm.sh` records the volume's Docker
   creation time in each dataset's ontology marker and refuses to reuse an ontology when that time differs. The copied
   volume was created at 2026-11-30T22:26:39Z, and the original at 2026-11-30T08:30:34Z, so AO on particle-1 refused on
   all three datasets (`AO_ARM_NO_ONTOLOGY`) before NVIDIA's harness started, with no spend. With both copies idle, a
   hash of every row of every catalog table matched on both machines: 42 tables, list digest `37e1463584157db1`. On the
   particle-1 machine only, the first line of the three markers was changed to the copied volume's creation time. Each
   marker's table list is unchanged, so the check that every table holding rows after the build still holds rows runs
   as written. No harness code changed and no ontology was rebuilt, so AO on particle-1 reads exactly the ontologies
   that AO on claude-opus-5-5 read.

### 2026-12-01, after the counted cells and before any BEAM number counts: the BEAM judge check

The section "Judge check" asked for each BEAM judge to pass its check before any counted unit. It runs after the
counted cells instead, from their saved judge receipts, so no judge's grades change and nothing is re-judged. The BEAM
numbers count only for judges that pass; a judge that fails is reported as failing, and the rows it graded are reported
as not checked. The check is `eval/runner/ontology-sql/beam-judge-check.ts`, and it runs as follows.

1. **What is labelled.** One unit is one rubric item a judge scored: the question, the answer the judge read and the
   rubric criterion, taken from the judge's own request in the cell's receipts, with the judge's score (1, 0.5 or 0)
   as its verdict (complete, partial or none). Each judge gets 130 units drawn with seed 20261201: each score class
   gets its share of that judge's items with a floor of 15, rotating across cells. The panel sees no verdict, cell,
   system or model name.
2. **Who labels.** Gemini 4 Neon, Gemini 4 Carbon, GPT-6.2 Astra and Claude Opus 5.5, less the judge's own family (for
   the gemini-3.5-flash judge, less only its own model, which is none of them). Where that leaves two families
   (the gpt-6.2-sol and claude-opus-5-5 judges), Grok 4.7 is seated as a third family. Grok runs as Capy subagents
   that read blind chunk files of about 33 prompts each; the script records each chunk's SHA-256, and each reply line
   must be exactly `{"id", "label", "reason"}` under the same reply rules as the other voters.
3. **The vote.** Each family carries one vote, split evenly among its seated models (Neon and Carbon half each). A unit's
   label is the one with more than half of the seated weight, failed votes counted; otherwise it is "can't tell".
4. **The gates, per judge.** At least three families seated, at least 100 decided units, Cohen's kappa of the judge
   against the panel of at least 0.6 with each class holding at least 5 panel labels, "can't tell" on at most 15% of
   units, and no voter failing more than 1% of its votes. The results page also shows the panel without Grok (two
   families) beside the three-family result, and for the gemini-3.5-flash judge how often Astra and Opus agree. It says
   the judges were checked by a model panel, not people.

5. **One reask for a reply that breaks the format** (added during the label run). Claude Opus 5.5 sometimes wrote one
   sentence before its JSON object, which the reply contract counts as a failed vote. After the label run, each ledger
   vote whose reply broke the contract (not a failed request) is asked once more with the same blind prompt plus one
   line, "Output ONLY the single JSON object with no leading text.", and never with the first reply. Both raw replies
   stay in the vote log, a vote already re-asked is never sent again, and the 1% gate counts votes still broken after
   that one retry. The results page reports the format failures before and after the reask, and how often the new label
   matches a valid object at the end of the first reply.

## Disclosures

gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which
makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of
Y Combinator. Garry Tan runs Y Combinator.
