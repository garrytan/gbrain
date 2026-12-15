**Enforce per-source background chat opt-outs across cycle phases and close cross-source `grade_takes` leaks.**

### Fixed
- Close cross-source take selection, global evidence lookup, and empty `sourceIds` widening in `grade_takes` so opted-out sources never enter grading prompts or leak into other sources' grades.
- Enforce `sources.config.background_chat = false` across all 19 chat and decide cycle phases, `sync`-reachable import guardrails, opt-in image OCR, F6 incremental fact extraction, autonomous subagents, SkillOpt runs, and Rust `count_atom_extraction_backlog` store parity while leaving embeddings, ordinary reads and writes, deterministic repairs, and explicit interactive commands unchanged.
- Release reserved spend and attempt claims at zero cost when a send-time `background_chat` preflight refuses a call across chat, decide, OCR, daily ledgers, batch lanes, and cycle budget meters.

Contributed by @babyspectrum. Refs #11310.
