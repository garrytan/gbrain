### Added bitter-lesson-memory preregistration and verified benchmark harness

- Adds the preregistration ([docs/benchmarks/2026-12-02-bitter-lesson-memory-preregistration.md](docs/benchmarks/2026-12-02-bitter-lesson-memory-preregistration.md))
  and registry entry ([docs/benchmarks/preregistrations.d/bitter-lesson-memory.json](docs/benchmarks/preregistrations.d/bitter-lesson-memory.json))
  for the `bitter-lesson-memory` category testing Arjun Kumar's
  [The Bitter Lesson for Agent Memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory)
  (Hatchery, 2026-12-02; repo `github.com/hatchery-build/memory`) across 24 sealed 300-session worlds,
  eight memory strata (S1-S8), Track A raw-vs-compiled ablations, and Track B shipped `gbrain v0.60.797.0`.
- Adds the keyless generator, deterministic scorer, corpus audit, power simulator, and live paid
  MeteringProxy runner (`eval/generators/bitter-lesson-memory-gen.ts`, `eval/runner/blm/*`, and
  `test/eval/bitter-lesson-memory.test.ts`), including real Voyage `voyage-4` / `rerank-3-lite`
  retrieval, checkpointed two-pass `claude-opus-5-5` L1 compilation, real `gbrain` PGLite F6 ingestion
  with `valid_from`/`valid_until` coverage receipts, and two-stage `S7` stale-vs-fresh PGLite clones.
- Extends `eval/runner/cat40/loop.ts`, `eval/runner/systems/file-agent.ts`, and
  `eval/runner/systems/gbrain-agent.ts` with opt-in shared-prefix `prompt_cache_key`, symmetric
  `tool_choice: 'auto'` wrap-up turns, normalized delivery traces, and `BLM_F6_POSTURE` while keeping
  existing callers unchanged, and registers `bitter-lesson-memory-ci` in `eval/registry.ts` and
  `eval/runner/brainbench-shard-weights.json`.
