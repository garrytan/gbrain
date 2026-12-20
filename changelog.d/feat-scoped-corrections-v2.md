**Add opt-in scoped correction capture, fail-closed audience_scope, cascading retirement withdrawal, and single correction_mode enum.**

<!-- behavior-change: memory_moment_correction_mode -->

### Added
- Add `memory_moment.correction_mode` (`off` | `shadow` | `draft_only`, default `off`, env override `GBRAIN_MEMORY_MOMENT_CORRECTION_MODE`) in `src/core/memory-moment/correction-mode.ts` and register it in runtime config keys.
- Add single-store `rule_meta:v1` natural capture, bounded active-rule withdrawal filtering, fail-closed owner-direct session resolution, and cascading rule withdrawal in `src/core/facts/scoped-correction-capture.ts`.
- Add dual-engine PGLite and PostgreSQL 16 regression coverage and an independent behavioral oracle in `test/memory-moment/scoped-corrections-v2.test.ts` (registered in `test/postgres-unit-arms.txt`).

### Changed
- Enforce fail-closed `audience_scope` and `room_key` matching in `matchAndScoreScope` and persist `replaces_claim` lineage on `saveScopedCorrection`.
- Restrict raw hot-memory exclusion of `rule_meta:v1` preference facts in `assembleTurnContext` strictly to `draft_only` mode so `off` and `shadow` emit byte-identical turn context.
- Cascade durable fact withdrawal from `retireRule` in `src/core/rules/correct.ts` to any linked scoped rule facts.
- Support personal-brain local owner-private visibility ceiling and `entity_slug` forwarding in `preActionCheckAdapter`, failing closed for company brains and remote callers.
