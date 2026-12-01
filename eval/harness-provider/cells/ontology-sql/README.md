# ontology-sql BEAM lane cells

These nine cells are the BEAM lane of the ontology-sql preregistration
([docs/benchmarks/2026-11-29-ontology-sql-preregistration.md](../../../../docs/benchmarks/2026-11-29-ontology-sql-preregistration.md)):
three memory systems, each read by the three models under test, at BEAM's 100K tier (all 20 conversations, 400
questions), every arm filling the reader's context to the same 8,000-token target. All nine ran in the counted run; the
results are in [docs/benchmarks/2026-11-29-ontology-sql.md](../../../../docs/benchmarks/2026-11-29-ontology-sql.md).
The three gbrain cells set `trim_to_delivered`, so their rendered context is cut to `delivered_tokens` (8,100) before
the reader sees it, and the judge check ran after the counted cells from their saved receipts, both under the
preregistration's dated amendments.

| Arm | Provider | What it retrieves |
|---|---|---|
| beam-gbrain | `gbrain`, lane `combined-v2` | gbrain's pages and facts, with the settings of the newest BEAM run (`cells/mpw2/confirm/beam-100k-v2.json`) |
| beam-ao-graph | `ao-graph` | Auto-Ontology's conversation graph: its semantic node and path search, the turns those nodes cite, a prose note of the nodes and edges, then plain turn search for the rest of the budget |
| beam-ao-vector | `ao-vector` | Auto-Ontology's plain turn-vector search, the graph arm's own ablation |

Readers: `anthropic:claude-opus-5-5`, `particle:particle-1` and `openai:gpt-6.2-sol`. Every cell is judged by the
protocol judge `gemini:gemini-3.5-flash` and by a co-judge from another family (`models.co_judge`:
gpt-6.2-sol for the Opus rows, claude-opus-5-5 for the Sol and particle-1 rows), recorded beside the protocol verdict on
every judge receipt. Each cell fixes the reasoning effort its OpenAI and Particle models send (`models.reasoning_effort`,
from `REASONING_SETTING`: medium for gpt-6.2-sol wherever it reads or co-judges, high for particle-1; Opus takes none).
`test/eval/osql-beam-cells.test.ts` checks every cell against
`eval/runner/ontology-sql/models.ts`.

`bun run harness:cell plan <cell>` works keyless for each cell. `run` needs a paid window.

## Before any paid run

1. **Install Auto-Ontology at its pin**: `bun run harness:ao install` (`--check` only reads the install).
2. **Set the budgets.** `budget_usd` is a placeholder runaway stop in every cell; the real cap per cell comes from a
   dated amendment to the preregistration.
3. **Settle the open points below** in that amendment.

## Pilot checklist, per arm

A pilot runs a few conversations of one cell per arm, at most a tenth of that arm's budget, and passes only when
every line holds on its own outputs.

**Every arm**
- `summary.json` gates `complete`, `no_answer_or_retrieval_failures`, `delivered_context` (mean and p95 of
  delivered tokens within ±10% of 8,000), `no_remote_clamp` and `co_judge_complete` are all true.
- Every judge receipt has a `co_judge` record whose `judge_model` is the cell's `models.co_judge`.
- The proxy's request log shows every request under the cell's labels and no request to any host but the proxy's
  upstreams.
- Pilot conversations ingest and answer at the planned concurrency with no rate-limit stop.

**beam-ao-graph**
- Every ingest receipt's `worker.graph` reports nodes and edges above zero for every unit.
- Retrieve metadata shows `nodes_retrieved` and `edges_retrieved` above zero on most questions,
  `node_route_turns_delivered` above zero, and `ontology_block` set to `note`.
- The proxy log shows chat requests for `azure/anthropic/claude-opus-5-5` and embeddings for
  `voyage/voyage-4-large` only.

**beam-ao-vector**
- Retrieve metadata shows `vector_turns_delivered` above zero on every question.
- The proxy log shows embeddings only.

**beam-gbrain**
- Ingest receipts show facts extracted by `anthropic:claude-opus-5-5`.
- The proxy log shows rerank requests for `rerank-3-lite` and no chat request at question time (no query expansion).

**Judges (their own paid stage, before any counted unit)**
- gemini-3.5-flash, gpt-6.2-sol and claude-opus-5-5 each reach kappa of at least 0.6 on 100 outputs labelled blind by
  the model panel in `JUDGE_CHECK_PANEL` less the judge's own model ("checked by a model panel, not people").

## Open points for the amendment

- **Sealed questions.** All 20 conversations include the 14 sealed ones, and with them the 56 preference-following and
  instruction-following questions the P4 core-memory test reserves on those conversations.
- **gbrain arm settings.** The newest BEAM run extracted facts with gbrain's measured default, which resolves to a
  Haiku model, and overrode the reranker to rerank-2.5. These cells extract with claude-opus-5-5 (the registry's
  extractor), use gbrain's shipped reranker rerank-3-lite and turn query expansion off, so the arm is no longer
  identical to the published BEAM row.
- **gbrain build.** The cells measure the gbrain pinned in `package.json` when they run; the preregistration says
  the newest release at launch.
- **AO lane field.** The cell schema requires a gbrain lane; the AO cells say `raw`, which means nothing to
  Auto-Ontology.
- **Estimates.** The plan's estimate for the AO graph build uses assumed token ratios, and gbrain's Opus facts
  extraction is listed as unpriced; the pilot measures both.
