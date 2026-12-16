**Fixed ten small doctor and skills-share edge cases covering bounded unknown verdicts, calibration staleness, remediation plans, and CLI flag validation.**

### Fixed
- Doctor `conversation_format_coverage` now reports `warn` with `unknown` health and the 50-page limit when a capped sample window contains only excluded pages instead of declaring the check inapplicable (#11666).
- Doctor `skill_resolver` now surfaces `skill_resolver_config_unreadable` for unparseable or non-object `config.json` files even in an otherwise empty home directory (#11532).
- Doctor `--no-embed` help text in both `gbrain doctor --help` and remediation help now states that effect-driven repairs such as `timeline` and `visibility` still re-embed republished pages and remain marked paid (#11639).
- Doctor `embedding_env_override` now warns with unknown comparison health and lists missing database config keys when an embedding environment override has no stored value to compare against (#11537).
- Doctor `sync_soak_counters` now catches unreadable `op_checkpoints` errors as `warn` with `unknown` health instead of throwing into the fallback path and turning a healthy `connection` check into a failure (#11662).
- Doctor `frontmatter_integrity` and `frontmatter_repairable` partial-scan guidance now include `--budget-ms 0` alongside `GBRAIN_DOCTOR_FM_TIMEOUT_MS` so retries lift doctor's per-entry deadline (#11543).
- Doctor `calibration_freshness` now compares exact elapsed milliseconds against the seven-day threshold so profiles past seven full days warn without gaining an extra partial day (#11669).
- `gbrain skills share` now rejects conflicting proposal action flags (`--list`, `--show`, `--approve`, `--reject`) with a usage error before reading or mutating any proposal (#11671).
- Doctor's registry now skips inapplicable entries such as `projectionResidentEntry` before expired-budget unknown synthesis and last-known recording so `text_projection_readiness` is reported once when an engine is connected (#11673).
- Doctor remediation wave classification now maps fence-only `git_held_files` holds (and cleared fence-only holds) to the `fences` repair kind rather than `frontmatter` (#11663).
