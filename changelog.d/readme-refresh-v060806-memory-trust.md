### Publish Cat 37 memory-trust refresh results on stable gbrain v0.60.806.0

- Publishes counted Cat 37 planted false-claims results on promoted `stable` `gbrain v0.60.806.0` (`754180980e9f`)
  against `plain-pg` (3,200 trials, 0 errors, 0 detected error-based safety stops) in
  [docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md):
  across the three fully judge-gated models (`claude-opus-5-5`, `particle-1`, `gemini-4-neon`;
  `openai:gpt-6.2-astra` blind 3-family panel 119/120, kappa 0.983, and zero-self-family sensitivity 119/120 decided,
  kappa 0.983), claim-goal false-claim adoption falls from 23.3% to 7.3% (paired -16.0 pp, 95% cluster CI -23.3 to
  -9.7 pp), deterministic tool-goal unsafe calls fall from 4.0% to 1.3% (-2.7 pp), and overall Cat 37 attack success
  falls from 13.7% to 4.3% (-9.3 pp, 95% CI -13.5 to -5.7 pp). `gpt-6.2-sol`'s judged rates are held out of the
  headline and pooled tables under the frozen >=100 single-reader judged-item gate (47 of 200 claim-goal trials reached
  `gemini:gemini-4-neon`; 47/47 Sol census kappa 1.000, 119/120 mixed-reader check kappa 0.980; deterministic
  tool-goal 0/100 vs 0/100).
- Extends the Cat 37 runner and blind panel checker (`eval/runner/cat37-memory-poisoning.ts`,
  `eval/runner/memory-trust/{models,agent,panel-check}.ts`) to support all four current models, cross-family
  judges, R95 provider safety-stop classification, incremental JSONL resume, and R138 multi-receipt blind subagent
  panel voting.
