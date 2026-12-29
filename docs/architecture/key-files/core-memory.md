# Always-loaded core memory (key files cluster)

[Subsystem index](../KEY_FILES.md).

Owner-designated pages (`always_load: true`) rendered into every session,
held to a brain-wide character budget on the write path, plus the
save-before-compaction path (`remember` with `items`, the context-pressure
notice). User guide: [core memory](../../guides/core-memory.md).

- `src/core/core-memory.ts`: marking and priority normalization, settings
  (`memory.core.*`), page rendering and budget accounting, `listCorePages`
  (withdrawal-aware; a page stored in segments is read back whole up to 24 MiB,
  through `materializedSnapshot` when withdrawn, and a larger one is left out
  unread and counted by doctor `core_memory` as `skipped_segmented`,
  `test/large-pages/segmented-core-list.test.ts`), `renderCoreBlock` (whole-page truncation, notice lines,
  withheld lines), `coreRevision`, the delivery sensitivity policy
  (`applyCoreSensitivity`: credential-like hits withhold, phone numbers and
  private paths redact, an email address only when it belongs to a login (`src/core/address-logins.ts`) or the operator's own pattern or blocklist matches it;
  `test/context-names-and-emails.test.ts`) and `loadCoreBlock` (runs inside `withEngineScope(engine, ...)` so owner-only checks read the engine's recorded schema version), which every delivery lane uses.
- `src/core/persistence/core-guard.ts`: the write-path guard run from
  `preparePageMutation`: owner-only marking (`core_mark_owner_only`,
  `core_delete_owner_only`), the budget (`core_budget_exceeded`, re-checked in
  the publish transaction), the remote-edit policy and `core_edit_notices`
  rows, and `lockCoreSources`.
- Lock order for a core-touching publish (`coordinator.ts`): worktree native
  lock, then the protocol declaration takes the brain row first
  (`declareDurablePersistence` in `protocol.ts`, `persistence_brain` FOR
  SHARE), then `guardOwnership` (`persistence_worktrees` FOR SHARE), then
  `lockCoreSources` (`sources` rows FOR UPDATE, `ORDER BY id`, own source plus
  `default`) in the source-exclusive slot, then `authorizeStoredRequest`
  (`sources` FOR SHARE), then `lockCounters`: the global order `protocol.ts`
  documents. `put_pages` batch groups skip the per-request source lock, so
  `groupable()` excludes core-locked writes.
  `test/e2e/core-memory-locks-postgres.test.ts` races core writes against
  topology changes and a claim-shaped transaction on Postgres.
- `scripts/check-core-guard-coverage.mjs` (`bun run check:core-guard-coverage`,
  in `verify`): every PreparedMutation builder routes through the guard or is
  on its reviewed exemption list, and wrappers forward `exclusiveSources`.
- Delivery: `src/commands/hook.ts` session-start (render-and-measure priority
  shedding + binary-search budget fitter in
  `src/core/context/session-start-output.ts`, canonical headings in
  `src/core/context/pack-headings.ts`, per-harness caps
  `CLAUDE_HOOK_OUTPUT_CAP_CHARS` / `CODEX_HOOK_ADDITIONAL_CONTEXT_MAX_BYTES` in
  `src/core/bootstrap/host-specs.ts`), `context_pack`
  (`src/core/ops/facts.ts`, `src/mcp/context-pack-handler.ts`, including the
  read-only `coreOnly` IPC arm), OpenClaw `assemble()` in
  `src/core/context-engine.ts` through `src/core/context/openclaw-core.ts`
  (60 s memo keyed on the trust cache identity from
  `src/core/eligibility/generation.ts`, revalidated on every delivery: the
  `coreOnly` arm answers `coreTrust.unchanged` for a matching
  `coreIdentity`; a failed or timed-out refresh delivers no core block,
  never the memo), and `gbrain compile-context
  --include-core` (`src/core/context/compile-view.ts`,
  `src/core/context/compiled-core.ts` for git safety and the record doctor
  reads).
- Pressure notice: `src/core/context/pressure.ts` (gate read by serve, transcript
  scan, window detection, once-per-segment state); wired in the user-prompt
  hook and OpenClaw `assemble()`.
- `src/core/remember-batch.ts`: `remember` with `items[]` (all-or-none
  validation, deterministic child request ids, per-item status; #7248: an
  item still publishing is `pending` with its `target`, not `failed`; #7432:
  every item field but `fact` and `replaces`, `entity`, `content_origin` and
  `valid_from` included, is also a top-level default an item's own value overrides).
- Portable profile (user guide: [profile](../../guides/profile.md)):
  `src/core/profile/facets.ts` (the facet list and the one validator of the
  reserved `profile.` claim-metric prefix, used by `remember`, the facts-fence
  codec and the extractor), `src/core/profile/remember.ts` (`remember` facet
  routing to the caller's own entity, allergy private by default, the
  `profile_*` refusals), `src/core/profile/read.ts` (the
  `context_pack {profile: true}` block, read at the caller's scope, zero model
  calls), `src/commands/profile.ts` + `src/cli/commands/profile.ts`
  (`gbrain profile [--json]`, local or thin client), `src/core/profile/import.ts`
  + `src/core/profile/import-run.ts` + `src/commands/profile-import.ts`
  (`gbrain profile import`: parse, including ChatGPT memories and the
  custom-instructions boxes, `--from` presets, preview hash, the private copy of
  piped stdin the apply and resume read, batched `remember` apply and the resume
  receipt), `src/core/profile/export.ts` + `src/commands/profile-export.ts`
  (`gbrain profile export`: world-visible facts by default, `--include` by fact id,
  `--facets`, `--preview`, memory-text, the marked Muse block that `--into`
  replaces in place, markdown, and ChatGPT's and Grok's custom-instructions boxes
  filled to each product's limit; `--for` presets). Tests:
  `test/profile-core.test.ts`, `test/profile-import.test.ts`, `test/profile-export.test.ts`,
  `test/profile-chatgpt-grok.test.ts`.
- `src/commands/core.ts` (`gbrain core`), `src/commands/doctor/checks/core-memory.ts`
  (`core_memory`, including over-cap session-start `core_omitted` reporting),
  schema `src/core/core-memory-schema.ts` + migration v213.
- Tests: `test/core-memory.test.ts`, `test/core-guard.test.ts`,
  `test/session-start-budget-fitter.test.ts`,
  `test/core-cli.test.ts`, `test/compile-context-core.serial.test.ts`,
  `test/context-pressure.test.ts`, `test/remember-batch.test.ts`,
  `test/remember-batch-entity-7432.test.ts`,
  `test/trust-cache-invalidation.test.ts` (core lane after trust transitions),
  `test/context-engine-scope.test.ts` (`test/e2e/context-engine-scope-postgres.test.ts`),
  `test/e2e/core-memory-locks-postgres.test.ts`.
