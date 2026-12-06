### Publish Live Recall Phase 2 results on stable gbrain v0.60.806.0 and refresh README across all six benchmark rows

- Adds [docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)
  and its six redacted public scorecards and blind three-family judge panel summaries under
  `docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall/` measuring personal-notes recall on promoted
  `stable` `gbrain v0.60.806.0` (`754180980e9f`, 98 kept of 99 frozen tasks, schema `v348`, `v0.60.613.0` drift anchor
  dropped after pre-paid keyless `LR_SCHEMA_MISMATCH`, shipped fail-open keyword timeouts counted per Amendment 2). All
  four readers beat no-retrieval by 54.1 to 72.4 percentage points (zero tasks worse). Against same-day `grep`+`read`
  (unadjusted secondary contrasts; reader/answer-model cost excluding Voyage retrieval), `claude-opus-5-5` leads 86.6%
  vs 77.3% on 97 matched pairs (86.7% on all 98; +9.3 pp, uncalibrated grounded +12.4 pp, 33% lower reader cost per
  correct) and `particle-1` leads 64.3% vs 48.0% (+16.3 pp, uncalibrated grounded +14.3 pp, 36% lower reader cost per
  correct; -22.4 pp vs Opus on separate marginal CIs 54.5% to 74.3% vs 80.2% to 92.8% at 5.7x lower reader cost), while
  `gemini-4-neon` (80.6% vs 75.5%, +5.1 pp) and `gpt-6.2-sol` (67.3% vs 74.5%, -7.1 pp) show no measurable difference.
  Both cross-family judges pass blind three-family model-panel validation for plain correctness only (checked by a model
  panel, not people; citation grounding is judge-scored without independent panel calibration, and Google sat as one of
  the three non-judge panel families on Astra's shared draw alongside strictly non-Google judge `openai:gpt-6.2-astra`).
- Refreshes [README.md](README.md), [docs/README.md](docs/README.md), and [docs/disclosures.md](docs/disclosures.md) in
  present tense across all six completed README benchmark rows (Rows 1, 2, 3, 4, and 6 on promoted `stable`
  `v0.60.806.0`, and Row 5 BEAM-10M carried forward on `v0.60.793.0`), replacing superseded figures and updating each
  page's Changelog in the same commit.
