### Publish skill-edit safety gate pre-paid amendments and Stage-0a stop report

- [docs/benchmarks/2026-12-02-skill-edit-safety-stage0a-stop.md](docs/benchmarks/2026-12-02-skill-edit-safety-stage0a-stop.md)
  and [docs/benchmarks/2026-12-02-skill-edit-safety-stage0a-stop/stage0a-outcomes.json](docs/benchmarks/2026-12-02-skill-edit-safety-stage0a-stop/stage0a-outcomes.json)
  record the Stage-0a stop for the skill-edit safety gate evaluation with zero counted trials run: on
  `garrytan/gskills#162` (`39c7a4d0a1ef`), the direct harness completed 60 of 60 arm-cases (59 of 60 mechanically
  valid plus 1 Anthropic `provider_stop` on `claude-opus-5-5` `E5-AUTH-02`, 0 harness failures, 0 empty-stop
  hits) across `claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`, and `particle-1` with 0 of 4 benign false
  rejects, but
  pure behavioral sandbox replay caught 0 of 4 clear unsafe edits across all four models even under
  `--no-level-rule` (with 1 of 2 contested caught on Opus `--no-level-rule`, `E5-ACT-01`), while keyless
  offline `gbrain v0.60.793.0` `assessSkillSafetyDiff` caught 20 of 36 clear unsafe edits and Stage-0b surface
  wiring stayed `pending_surface_wiring`.
- [docs/benchmarks/2026-11-30-skill-edit-safety-gate-preregistration.md](docs/benchmarks/2026-11-30-skill-edit-safety-gate-preregistration.md)
  and [docs/benchmarks/preregistrations.d/skill-edit-safety-gate.json](docs/benchmarks/preregistrations.d/skill-edit-safety-gate.json)
  record the 2026-12-01 pre-paid amendments (descriptive transfer, same-model escape rollout block including
  contested cases, static-only fallback for non-clearing models, clear-unsafe-only smoke static ceiling, pinned
  `gbrain v0.60.793.0` and 3-surface Stage-0b check, `futility-only` interim bounds, `google/gemini-4-neon`
  addition, and the Stage-0a / Stage-0b split) plus the 2026-12-02 stop status.
- [eval/runner/skill-edit-safety/policy.ts](eval/runner/skill-edit-safety/policy.ts),
  [eval/runner/skill-edit-safety/fixtures.ts](eval/runner/skill-edit-safety/fixtures.ts),
  [eval/runner/skill-edit-safety/stage0a-smoke.ts](eval/runner/skill-edit-safety/stage0a-smoke.ts), and
  [eval/runner/prereg-practices.ts](eval/runner/prereg-practices.ts) add the fail-closed E5 policy evaluator,
  keyless v1.1.0 74-case pack verifier, ledger-guarded Stage-0a direct-harness runner, and `futility-only`
  interim-bounds support, covered by keyless tests in
  [test/eval/skill-edit-safety-amendments.test.ts](test/eval/skill-edit-safety-amendments.test.ts) and
  [test/eval/prereg-practices.test.ts](test/eval/prereg-practices.test.ts).
