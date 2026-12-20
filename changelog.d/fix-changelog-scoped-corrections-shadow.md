**Add local zero-mutation shadow observation for scoped corrections and local-only `gbrain correct explain` diagnostics.**

### Added
- Local zero-mutation shadow observation for `memory_moment.correction_mode = 'shadow'` on turn-context IPC, recording allowlisted zero-PII `correction_shadow` telemetry counters in dedicated `correction-shadow.jsonl` and opaque turn correlation IDs without mutating prompts or wire payloads.
- Local-only `gbrain correct explain` diagnostics (refusing remote callers) to inspect active owner-direct scoped corrections, personal tenancy status, and recent shadow telemetry counters.

<!-- public-surface: no-behavior-change: adds new local-only correct_explain op and CLI subcommand without changing or breaking any existing tool or flag -->
