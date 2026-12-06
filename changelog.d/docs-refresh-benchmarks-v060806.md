<!-- readme-edit: Refresh README.md benchmark table with v0.60.806.0 six-row evals and required public disclosures -->
**Refresh benchmark tables across README, proof page, and guidance docs with promoted stable v0.60.806.0 six-row results and frozen v0.60.793.0 BEAM-10M results.**

### Changed
- Updated `README.md`, `docs/proof.md`, `docs/guides/what-youd-build.md`, and generated `llms.txt` / `llms-full.txt` to pin `garrytan/gbrain-evals` commit `d0f77efb9ff2` across all six benchmark rows (Live Recall Phase 2, LongMemEval-S, Cat 40 permissions, Cat 37 memory trust, BEAM-10M 40-turn agent, and LoCoMo10).
- Added the model-generation upgrade note (off deprecated `claude-sonnet-5-5` and suspended `gpt-4o` onto `claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`, and `particle-1`), blind three-family model-panel disclosures, per-row honest losses and caveats, and verbatim public disclosures.
