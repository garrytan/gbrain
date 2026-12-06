### Preregister BG1-C2 changing-facts confirmation on gbrain v0.60.809.0

- Adds [docs/benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md](docs/benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md)
  and its registry entry [docs/benchmarks/preregistrations.d/bg1-c2-v060809.json](docs/benchmarks/preregistrations.d/bg1-c2-v060809.json)
  for a fresh 40-world sealed changing-facts confirmation on `gbrain v0.60.809.0` (`2006bf8fa`) against the
  memory-bank and extract-first servers across `claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, and
  `gemini-4-neon`, with cross-family gating judges calibrated by a blind three-family model panel.
- Adds the disjoint sealed slot range `bg1-101` through `bg1-166`
  ([eval/decisions/datasets/bg1c2-manifest.json](eval/decisions/datasets/bg1c2-manifest.json),
  [eval/decisions/splits/bg1c2.json](eval/decisions/splits/bg1c2.json)) and keyless custody, cell, re-read, launch,
  verdict, and blind panel-check wiring with unit tests in
  [test/eval/bg1c2-prereg-wiring.test.ts](test/eval/bg1c2-prereg-wiring.test.ts).
