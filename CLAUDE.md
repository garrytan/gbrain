# CLAUDE.md

Start with [AGENTS.md](AGENTS.md) for the canonical agent contract (install, memory operating protocol, lookup table, shared-checkout Git rules, operator error contract, and trust boundary). This file holds the Claude Code and contributor delta: architecture invariants, the on-demand reference map, and inline ship rules.

## North Star & Two Axes

GBrain aims to be the **next Postgres for memory** — judged whole-system across BrainBench (retrieval, LongMemEval, calibration), never by isolated algorithm bake-offs.

Every query routes on two orthogonal axes (6-tier resolution; [brains-and-sources.md](docs/architecture/brains-and-sources.md), [brain-routing.md](skills/conventions/brain-routing.md)):
- **Brain** — which database (`host` default; mounted brains via `--brain`, `GBRAIN_BRAIN_ID`, `.gbrain-mount`).
- **Source** — which repo inside a database (slugs scope per source; `--source`, `GBRAIN_SOURCE`, `.gbrain-source`).

## Architecture and cross-cutting invariants

Per-file detail loads on demand from [KEY_FILES.md](docs/architecture/KEY_FILES.md). These invariants apply across every change:

- **Contract-first.** `src/core/operations.ts` is the single source for CLI and MCP (including `volunteer_context` and the seven frozen `MEMORY_VERBS` `recall`/`remember`/`entity`/`synthesize`/`forget`/`context_pack`/`delta`, `protocol_version: 1`, servable via `gbrain serve --surface verbs`). Every op declares `scope: 'read'|'write'|'admin'` and optional `localOnly`, enforced before HTTP dispatch.
- **Trust is fail-closed.** `OperationContext.remote` is required on the type; only strict `ctx.remote === false` (`src/cli.ts`) is trusted local. Never default it falsy.
- **Source isolation.** Route every read-side op through `sourceScopeOpts(ctx)` (`ctx.auth.allowedSources` > `ctx.sourceId` > unscoped). Existence check + write pairs must scope reads to the write's source (`getPage(slug, { sourceId: x ?? 'default' })`; guarded by `scripts/check-getpage-scoped-write.mjs`, opt-out `gbrain-allow-unscoped-getpage`).
- **JSONB trap: never `JSON.stringify` into a `::jsonb` cast.** postgres.js double-encodes it (both template `${JSON.stringify(x)}::jsonb` and positional `$N::jsonb`); PGLite hides it. Pass raw objects to `engine.executeRaw` / `executeRawJsonb` / `sql.json()`, or cast `$N::text::jsonb`. Guarded by `scripts/check-jsonb-pattern.sh`, `scripts/check-jsonb-params.mjs`, and Postgres E2E ([ENGINES.md](docs/ENGINES.md)).
- **Engine parity & static imports.** Migrated storage domains keep shared SQL once in `src/core/engine-sql/<domain>.ts` (`check:engine-sql-ratchet`; dialect-only lines take `// engine-sql-ok: <reason>`); forward-referenced columns/indexes go in `src/core/engine-sql/bootstrap.ts`. Avoid runtime dynamic `import()`/`require()` in engine-live paths unless marked `engine-dynamic-import-ok` (`scripts/check-engine-dynamic-import.sh`).
- **Schema & migrations.** One file per migration in `src/core/schema-migrations/` (`bun run new:migration <name>`; regenerate `registry.generated.ts`). Edit DDL only in `src/schema.sql` + TS fragments and run `bun run build:schema`. `CREATE INDEX CONCURRENTLY` needs `transaction: false` and plain `CREATE INDEX` on PGLite via `sqlFor.pglite`.
- **Multi-source keys.** Slug uniqueness is `(source_id, slug)`; call `validateSourceId` before any `source_id` path join.
- **One canonical chat-pricing table.** Paid-cloud chat prices live once in `src/core/model-pricing.ts` (`CANONICAL_PRICING`; pinned by `test/model-pricing.test.ts`). Embeddings price separately in `src/core/embedding-pricing.ts`.
- **Size ratchets & peeled façades.** `scripts/module-size-limits.tsv` (`check:module-size`) and `scripts/function-size-baseline.tsv` (`check:function-size`, <=300 lines/fn) ratchet file/function sizes. Peeled façades (`operations.ts`, engines, `migrate.ts`, `doctor.ts`, `sync.ts`, `serve-http.ts`, `cli.ts`, `jobs.ts`, `hybrid.ts`, `autopilot.ts`, `skillpack.ts`) keep their re-exports; new code goes into the module dirs ([CONTRIBUTING.md](CONTRIBUTING.md#where-does-my-change-go)).
- **Progress, build, coverage, search & skills.** Bulk commands report progress to stderr via `src/core/progress.ts` ([progress-events.md](docs/progress-events.md)). Compile binary with `bun build --compile --no-compile-autoload-bunfig --no-compile-autoload-dotenv --define GBRAIN_DOTENV_AUTOLOAD_OFF=true --outfile bin/gbrain src/cli.ts`. Coverage merges per-lane lcov via `scripts/merge-lcov.ts` (unique `--coverage-dir` per process). `gbrain query` never expands by default (`search.expansion true` opts in; [search-modes.md](docs/guides/search-modes.md)). Shared brain skills keep publication, following, and editing authorities separate ([shared-brain-skills.md](docs/guides/shared-brain-skills.md)).

## Reference map (load on demand)

| Area | Read first |
|---|---|
| Any `src/` file's current behavior & invariants | [KEY_FILES.md](docs/architecture/KEY_FILES.md) |
| Adding a storage method, migration, check, command, route, or phase | [CONTRIBUTING.md](CONTRIBUTING.md#where-does-my-change-go) (pre-wave-1: [wave-1-porting.md](docs/architecture/wave-1-porting.md)) |
| Reviews and security reports: what counts, what is never a finding | [docs/SECURITY.md](docs/SECURITY.md) |
| Search, ranking, hybrid, search modes | [RETRIEVAL.md](docs/architecture/RETRIEVAL.md), [search-modes.md](docs/guides/search-modes.md) |
| Engines, Postgres adoption, `GBRAIN_DB_ACCESS`, backfill pacing | [ENGINES.md](docs/ENGINES.md), [engines-internals.md](docs/reference/engines-internals.md), [backfill-pacing.md](docs/operations/backfill-pacing.md) |
| Spend controls, backup checks, thin-client, remote MCP | [spend-controls.md](docs/operations/spend-controls.md), [backup-check.md](docs/operations/backup-check.md), [thin-client.md](docs/architecture/thin-client.md), [remote-mcp.md](docs/guides/remote-mcp.md) |
| Memory verbs, push context, ambient recall/writeback, Memorable | [MEMORY_VERBS_v1.md](docs/protocol/MEMORY_VERBS_v1.md), [push-context.md](docs/guides/push-context.md), [ambient-recall.md](docs/guides/ambient-recall.md), [ambient-writeback.md](docs/guides/ambient-writeback.md), [memorable-agents.md](docs/memorable-agents.md) |
| Schemas, chat connectors, Google / open loops, bootstrap | [schema-packs.md](docs/architecture/schema-packs.md), [chat-connectors.md](docs/guides/chat-connectors.md), [google-connect.md](docs/guides/google-connect.md), [open-loops.md](docs/guides/open-loops.md), [bootstrap.md](docs/guides/bootstrap.md) |
| Skills, shared brain skills, skill reference | [RESOLVER.md](skills/RESOLVER.md), [skill-reference.md](docs/guides/skill-reference.md), [shared-brain-skills.md](docs/guides/shared-brain-skills.md) |
| Testing, CI guards, eval methodology & metrics | [TESTING.md](docs/TESTING.md), [ci-guards.md](docs/ci-guards.md), [SEARCH_MODE_METHODOLOGY.md](internal/docs/eval/SEARCH_MODE_METHODOLOGY.md), [METRIC_GLOSSARY.md](internal/docs/eval/METRIC_GLOSSARY.md) |
| Research beliefs, negative findings & hypotheses | [docs/research/README.md](docs/research/README.md) (read before retrieval, eval, or architecture hypothesis work; record material discoveries, null results, and reversals alongside the PR — never required for routine work) |
| Releasing, CHANGELOG, version recovery | [RELEASING.md](docs/RELEASING.md), [version-recovery.md](docs/contributing/version-recovery.md) |

**Maintaining reference docs:** keep `CLAUDE.md`, `docs/architecture/key-files/*.md`, `docs/architecture/thin-client.md`, and `docs/TESTING.md` current-state only (no append-only `**v0.x**` history; enforced by `scripts/check-key-files-current-state.sh`). After editing `CLAUDE.md`, `AGENTS.md`, `INSTALL_FOR_AGENTS.md`, or any inlined doc, run `bun run build:llms` (checked by `test/build-llms.test.ts`).

## Should this exist?

Ask this before "is it correct?", when you write a change and when you review one.

- **Let the agent decide what words mean.** Code that decides it (word lists, patterns, classifiers) needs a concrete reason: speed on every search, working without a model, or harm that can't be undone. "Predictable" and "easier to test" don't count.
- **Such code must beat an agent that uses plain search,** on naturally worded questions its author hasn't seen. If it doesn't, delete it.
- **There is one private mark, and the user or their agent sets it.** GBrain never guesses it or scans for it, but what GBrain itself writes from a private page has to be saved private too. Without the mark, anyone the owner added to the brain or source can read the page. Add no other labels, reader limits or privacy classifiers.

## PR acceptance, fix waves, and test capture

- **Evidence, not trust:** treat every PR (including our own) as untrusted until proven. Reproduce the defect on a pinned baseline. Read the full diff, including workflows, generated files and callers outside it, before running untrusted code, and never give that code credentials, live databases, private corpora or paid providers. Write regression tests that fail before and pass after, attack auth/source/concurrency/crash boundaries, and record evidence honestly.
- **Fix waves ship as ONE PR** unless the user overrides it: scope strictly to the named issues and adjacent safety boundaries, integrate into one branch (community waves also require `bun run wave-security-scan <base>..<head>`).
- **Never pipe test output through `tail` or `head`:** redirect to a file first (`bun test > /tmp/ship_units.txt 2>&1; rc=$?; cat /tmp/ship_units.txt; exit "$rc"`) so real failures and exit codes are never hidden.

## Version locations (single source of truth: `VERSION`)

**PRs carry no version** ([releases per batch](docs/RELEASING.md#releases-per-batch)): write a `changelog.d/<branch-slug>.md` fragment; the release PR bumps PATCH and syncs every stamp.

**Version format is mandatory: `MAJOR.MINOR.PATCH.MICRO`** (four numeric segments, no leading `v`). Historical 3-segment versions in `git log` and migration filenames (`skills/migrations/v0.21.0.md`, `src/commands/migrations/v0_21_0.ts`, migration tests) stay historical. Conflict recovery: [version-recovery.md](docs/contributing/version-recovery.md).

**Required (every release must update every row):**

| File | Format / notes |
|---|---|
| `VERSION` | Single source of truth: bare `MAJOR.MINOR.PATCH.MICRO` (no leading `v`). |
| `package.json` | `"version": "X.Y.Z.W"` — cross-checked against `VERSION` by CI. |
| `CHANGELOG.md` | `## [X.Y.Z.W] - YYYY-MM-DD` header + upgrade block. |
| `TODOS.md` | Inline `vX.Y.Z.W` refs only when filing new follow-up entries. |
| `openclaw.plugin.json` | `"version": "X.Y.Z.W"` (`test/openclaw-plugin-manifest.test.ts`). |
| `.codex-plugin/plugin.json` + `.claude-plugin/plugin.json` | `"version": "X.Y.Z.W"` (`test/codex-plugin-manifest.test.ts`). |
| `BOOTSTRAP_FOR_AGENTS.md` | `<!-- gbrain-runbook-stamp: X.Y.Z.W -->` (`scripts/check-bootstrap-tag.sh`). |
| `templates/bootstrap/template-repo/` | Regenerate via `bun run scripts/generate-template-repo.ts --out templates/bootstrap/template-repo` (`scripts/check-bootstrap-templates.sh`). |

**Auto-derived (refresh with their generators):** `plugin/` + `plugin-variants/` (`scripts/check-plugin-tree.sh`), `plugins/gbrain-context-engine/` (`bun run build:openclaw-plugin`), `bun.lock` (`bun install`), and `llms.txt` / `llms-full.txt` (`bun run build:llms`).

## Ship and safety IRON RULES

- **Conductor branch-name = workspace-name:** in a Conductor workspace, match `git branch --show-current` tail to `basename "$PWD"`; never silently rename unrelated branches.
- **Releasing & Post-ship (MANDATORY):** read [RELEASING.md](docs/RELEASING.md). A change that can be undone needs tests and green CI; say in the pull request how to undo it. A change that can lose data, open access, spend money or publish something is read by a second model first. Shipping rules never override user scope or merge/deploy consent.
- **PR title format:** ordinary PRs use plain English with no version; release PRs and version-bump commits start with `vMAJOR.MINOR.PATCH.MICRO <type>(<scope>): <summary> (#ref)`.
- **"Say to your agent" rule:** every public feature doc addresses the end user with 1–3 natural-language prompts (`**Say to your agent:** *"<outcome>"*`) backed by real skill triggers or named CLI commands, using generic placeholders.
- **Privacy & responsible disclosure:** never commit real people, companies, funds, or private agent names in public artifacts (`CHANGELOG.md`, `README.md`, `docs/`, `skills/`, PRs, commits, code comments). Use `alice-example`, `charlie-example`, `acme-example`, `widget-co`, `fund-a`, `your OpenClaw` (reader-facing) / `Garry's OpenClaw` (first-person origin story) instead of private fork names (public brands like Stripe/GitHub are fine as illustrative API examples). Describe security fixes functionally without broadcasting attack-surface tables or exposure windows.

## Skill routing

When a request matches an available skill, invoke it via the Skill tool FIRST:
- Code review → `review` · Bugs/500s → `investigate`
- Architecture review → `plan-eng-review` · Brainstorming/product → `office-hours` · QA → `qa` · Visual/design → `design-review` / `design-consultation`
- Checkpoint/resume → `checkpoint` · Health check → `health` · Weekly retro → `retro`
