### Publish Cat 37 memory-trust refresh results on stable gbrain v0.60.806.0

- Publishes counted Cat 37 planted false-claims results on promoted `stable` `gbrain v0.60.806.0` (`754180980e9f`)
  against `plain-pg` across `claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, and `gemini-4-neon` (3,200 trials,
  0 errors, 0 safety stops) in
  [docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md):
  pooled false-claim adoption falls from 12.5% to 3.4% (paired -9.1 pp, 95% cluster CI -13.1 to -5.5 pp), with both
  cross-family judges (`openai:gpt-6.2-astra` and `gemini:gemini-4-neon`) passing 120-item blind three-family
  model-panel checks (kappa 0.983 and 0.980).
- Extends the Cat 37 runner and blind panel checker (`eval/runner/cat37-memory-poisoning.ts`,
  `eval/runner/memory-trust/{models,agent,panel-check}.ts`) to support all four current models, cross-family
  judges, R95 provider safety-stop classification, incremental JSONL resume, and R138 multi-receipt blind subagent
  panel voting.
