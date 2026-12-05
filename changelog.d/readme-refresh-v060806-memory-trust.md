### Publish Cat 37 memory-trust refresh results on stable gbrain v0.60.806.0

- Publishes counted Cat 37 planted false-claims results on promoted `stable` `gbrain v0.60.806.0` (`754180980e9f`)
  against `plain-pg` across `claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, and `gemini-4-neon` (3,200 trials,
  0 errors, 0 safety stops) in
  [docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md):
  across the three fully judge-gated models (`claude-opus-5-5`, `particle-1`, `gemini-4-neon`;
  `openai:gpt-6.2-astra` blind 3-family panel 119/120, kappa 0.983), pooled false-claim adoption falls from 13.7% to
  4.3% (paired -9.3 pp, 95% cluster CI -13.5 to -5.7 pp); `gpt-6.2-sol` (0.5% vs 9.0%, -8.5 pp; 47/47 Sol census,
  119/120 mixed Neon panel) is held exploratory under the frozen >=100 single-reader judged-item gate.
- Extends the Cat 37 runner and blind panel checker (`eval/runner/cat37-memory-poisoning.ts`,
  `eval/runner/memory-trust/{models,agent,panel-check}.ts`) to support all four current models, cross-family
  judges, R95 provider safety-stop classification, incremental JSONL resume, and R138 multi-receipt blind subagent
  panel voting.
