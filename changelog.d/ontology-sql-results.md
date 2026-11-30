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
