### Publish Row 2 LongMemEval-S refresh results on stable gbrain v0.60.806.0

- Adds [docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md)
  with machine-readable artifacts ([report.json](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval/report.json),
  [records/verdicts.jsonl](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval/records/verdicts.jsonl),
  and blind panel vote records under `records/`) measuring promoted `stable` `gbrain v0.60.806.0` (`754180980e9f`)
  on LongMemEval-S across `claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, and `gemini-4-neon` with cross-family
  judges verified by blind three-family model panels.
- `gbrain v0.60.806.0` achieves 446/470 (94.9%) strict `recall_all@5` against 414/470 (88.1%) for plain Postgres hybrid
  search (+6.81 pp, exact McNemar p = 5.61e-6), beats plain Postgres hybrid search by +4.2 to +4.6 pp on 500-question
  accuracy across all four models (Opus 94.0%, Neon 93.2%, Sol 92.0%, `particle-1` 90.8%), and trades 1.3 to 3.3 pp
  against 150-question whole-history paste for 6.3x to 7.6x lower matched reader cost per correct answer (with
  `particle-1` cutting 500-question reader cost per correct answer by roughly 23x relative to Opus at a 3.2 pp accuracy
  gap).
