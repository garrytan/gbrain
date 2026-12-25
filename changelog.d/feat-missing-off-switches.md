**Every paid step can be turned off by name, and so can every paid call of one MCP client.**

### Added
- **A switch for each paid step that only had a dollar cap.** `maintenance.embed`, `cycle.grade_takes.enabled`, `cycle.calibration_profile.enabled`, `cycle.standing_questions.refresh`, `cycle.synthesize_concepts.enabled`, `decide.remote` and `dream.triage.enabled` (the sorting of new conversations, which `dream.synthesize.budget_usd 0` never stopped). `gbrain config set <switch> false` stops the step before any model call; unset leaves everything as it was.
- **`mcp.paid_calls_off` turns paid model calls off for the clients you list.** Their searches match words only and say so. Pages they save are stored and found by their words, and nothing is paid for them later either, until you approve it or someone else saves the page. Agent, sync and import jobs of a listed client are refused.
- [docs/operations/spend-controls.md](docs/operations/spend-controls.md#turning-a-paid-step-off) lists the switch of every paid step.

### Changed
- **A cap saved as 0 still keeps its step off, and six switches keep it in step.** Turning one of them off also saves the old cap as 0, so going back to an earlier version doesn't start the step again. Turning it on removes that 0. `gbrain config` says both. While the switch is off, the cap can't be changed.
- Turning on an older switch now names a saved 0 that still keeps the step off.

### Fixed
- **`cycle.extract_atoms.enabled false` was ignored.** It now stops atom extraction in every source, including the backlog drains, retries and the auto-drain.

<!-- behavior-change: extract_atoms_off_switch -->
