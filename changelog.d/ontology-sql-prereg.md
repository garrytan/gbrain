### New category: ontology-sql (preregistered, not yet run)

- [docs/benchmarks/2026-11-29-ontology-sql-preregistration.md](docs/benchmarks/2026-11-29-ontology-sql-preregistration.md)
  preregisters a test of NVIDIA's Auto-Ontology against NVIDIA's own one-shot control and a fair agent that can run SQL,
  on WWI, BIRD Mini-Dev, FDABench-Lite and BEAVER, with two gbrain arms (gbrain alone, and gbrain on top of the schema
  agent) and a BEAM memory lane comparing Auto-Ontology's chat-history graph with gbrain. Its registry entry is
  `docs/benchmarks/preregistrations.d/ontology-sql.json`.
- `eval/runner/ontology-sql/` holds the runner, the scorer (NVIDIA's `exec_match.py`, vendored with its Apache-2.0
  notice), the statistics and a keyless CI slice on a small synthetic database.
- The metering proxy (`eval/runner/harness-metering-proxy.ts`) gains a route profile that lets NVIDIA's unmodified
  harness call Anthropic, OpenAI, Particle and Voyage through it, and a preflight refuses to start NVIDIA's harness while
  any of its model endpoints points anywhere but the proxy.
- The N2 contradiction judge and the N7 extractor follow gbrain's new default models at v0.60.786.0
  (`anthropic:claude-haiku-5-5` and `anthropic:claude-sonnet-5-5`), as their preregistrations say they do.
- BEAM lane:
  - The BEAM harness gains two memory providers, `ao-graph` and `ao-vector`, that run NVIDIA's Auto-Ontology
    conversation memory unmodified at a pinned commit (`bun run harness:ao install`,
    `eval/harness-provider/auto-ontology.lock.json`). Every model and embedding call must go through the metering
    proxy; the providers refuse with a typed error when an endpoint or key is unset or points elsewhere. Both fill the
    reader's context to the cell's token target (see `eval/harness-provider/CONTRACTS.md`).
  - A cell can name `models.co_judge`: a second judge from another family that grades every answer beside the
    protocol judge, with its own summary block and completeness gate.
  - A cell can name `models.reasoning_effort` for its reader and co-judge, which the harness's OpenAI client then sends;
    the ontology-sql cells send medium for gpt-6.2-sol, so every arm runs each model at one fixed setting. Cells that
    name none send what they sent before.
  - Auto-Ontology cells get their model endpoints from the metering proxy's Auto-Ontology route profile, checked by the
    same preflight as NVIDIA's harness.
  - Nine unrun cells for the ontology-sql BEAM lane (gbrain, Auto-Ontology graph and Auto-Ontology turn search, each read
    by claude-opus-5-5, particle-1 and gpt-6.2-sol at the 100K tier), with a pilot checklist in
    `eval/harness-provider/cells/ontology-sql/README.md`.
  - `harness:cell plan` lists gbrain's facts extraction as unpriced when a cell names an extraction model, instead of
    leaving it out.
