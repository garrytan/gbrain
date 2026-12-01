### ontology-sql: harness fixes before the first paid run

- [docs/benchmarks/2026-11-29-ontology-sql-preregistration.md](docs/benchmarks/2026-11-29-ontology-sql-preregistration.md)
  gains a dated amendment: gbrain v0.60.787.0, the fixes below, and BEAVER left out (its data needs a Hugging Face
  token this run does not have).
- The metering proxy refuses to send a particle-1 request body a second time after a failure not proven to happen
  before sending, so a request that may have been billed is never paid for twice.
- `score.py` refuses, and writes nothing, when a database is down, instead of marking answers wrong.
- `run.ts` needs the granted paid window, takes an exact task-id list, resumes only the same cell with attempt numbers
  continued, and stops a run cleanly when gbrain's Voyage requests hit the budget.
- `ao-arm.sh` (NVIDIA's C1 and Auto-Ontology arms) needs the paid window, runs exactly the chosen questions, retries a
  failed question once (never on particle-1), labels the as-shipped variant, wires the BIRD no-evidence run, records
  its spend, and reuses a built ontology only after checking the catalog still holds it.
- `stats.ts` checks a counted analysis against a frozen manifest of planned questions and cells, takes the interim look
  only on the manifest's scheduled half, keeps the as-shipped rows out of every contrast, and computes cost per correct
  answer from the proxy's spend records. `stats.ts manifest` and `datasets.ts tasks` write the manifest.
- gpt-6.2-sol now goes through OpenAI's Responses API in the ontology-sql agent loop and on Auto-Ontology's route,
  because Chat Completions refuses function tools with a reasoning effort for that model. The preregistration gains a
  second dated amendment recording this, the once-per-arm gbrain wiring gate, and the two setup fixes below.
- The harness metering proxy adds the `anthropic-version` header when Auto-Ontology's requests leave it out, and
  `ao-arm.sh` installs the pinned NeMo Gym into each Gym server environment from a local wheel, and Auto-Ontology's
  migrations from the pinned checkout.
- NVIDIA's C1 and Auto-Ontology arms now run FDABench-Lite questions that the dataset repeats on one database,
  matching each to ours by question id instead of refusing.
- A BEAM answer the reader refused now records the context it was sent, so the delivered-context gate counts it
  instead of reading 0 tokens.
- gbrain's BEAM arm cuts its delivered context to its 8,100-token budget before the reader sees it, dropping trailing
  pages and shortening the last one kept; the facts block is never cut, and each read records what was cut.
- The harness metering proxy no longer refuses a particle-1 request because an identical one is still in flight: it
  waits for that one to finish, then sends the second if the first was answered to a client still waiting for it, so
  two different questions with the same text both get answers. A client's retry of a request it gave up on is still
  never sent.
- A metering-proxy error while a particle-1 request is held no longer leaves an identical request that is waiting on it
  hanging: the held body is released if it was never sent, or marked failed if it had already gone out.

### ontology-sql: results

- [docs/benchmarks/2026-11-29-ontology-sql.md](docs/benchmarks/2026-11-29-ontology-sql.md) publishes the result: a
  frontier agent with the schema and SQL answers more business questions than NVIDIA's Auto-Ontology, gbrain over the
  database's exported documentation matches that agent, and on BEAM Auto-Ontology's conversation graph shows no
  measurable difference from gbrain. The scored rows, BEAM scores, gbrain call counts and judge check sit beside it.
- `eval/runner/ontology-sql/beam-judge-check.ts` checks the BEAM lane's three judges against a blind model panel with
  one vote per model family, seating Grok 4.7 through blind chunk files where a judge's own family drops out, and
  re-asks each panel vote that breaks the reply format once. `labelRun` takes a `retries` setting for that. Its
  `replay` step reads a saved vote log back through the panel's read-only cache, logs from before the panel's
  family-weighting change included, and confirms every recorded vote without sending a request.
- The preregistration gains dated entries for how the cells were run on one machine and for the judge check.
