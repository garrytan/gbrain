# Contributing to GBrain

Thank you for helping improve GBrain. **Responsiveness is open; the code supply
chain is closed.** Bug reports, minimal reproductions, failing test cases, and
production issue reports are the highest-leverage contributions—we triage and
reply quickly. Outside pull requests are warmly welcomed as bug reports, repros, and reference
implementations; after our checks, small fixes may be used as written on our
own branch and larger or sensitive changes are rebuilt by us, always with full
contributor attribution. See
[Welcome PRs](#welcome-prs) and
[How an outside pull request is handled](#how-an-outside-pull-request-is-handled)
for how contributions work.

## Setup

```bash
git clone https://github.com/garrytan/gbrain.git
cd gbrain
bun install --frozen-lockfile && bun run test && bun run verify
```

`bun run test` is the parallel unit loop; `bun run verify` is CI's guard
battery. [`docs/TESTING.md`](docs/TESTING.md#quick-start) covers E2E, failure
logs and the lanes.

Requires Bun 1.4.4 or newer, matching `package.json`.

### Windows

`bun run test`, `verify`, `ci:local` and `test:e2e` all dispatch through bash, so
the shell scripts under `scripts/` must be checked out with Unix line endings.
The root `.gitattributes` pins `*.sh text eol=lf`, which overrides the
`core.autocrlf=true` that Git for Windows installs by default. A fresh clone is
correct with no extra steps.

`.gitattributes` pins `*.md text eol=lf` for the same reason. The frontmatter
readers anchor on a `---` fence followed by a Unix line ending, so a CRLF
checkout makes a well-formed document parse as having no frontmatter. That
failure is silent: no error, the field just comes back empty.

If you cloned before either pin existed, your working copy still has the old
Windows line endings. Bash will fail with `$'\r': command not found`, and
frontmatter will read as absent. Refresh it once, from the repository root.
`git reset --hard` discards uncommitted changes, so commit them or run
`git stash -u` first.

```bash
git rm --cached -r . -q
git reset --hard
bash -n scripts/run-unit-parallel.sh          # silence means bash can read the scripts
git ls-files --eol -- '*.md' | grep -cE 'w/(crlf|mixed)' # 0 means Markdown is clean
```

Every `check:*` entry in `package.json` invokes its script as `bash scripts/<name>.sh`
rather than relying on the shebang, because bun on Windows cannot exec a `.sh`
directly. Keep that prefix when you add a new shell-script check.

## Project structure

```
src/
  cli.ts                  CLI entry point: op dispatch + the ordered CLI-only pipeline (handleCliOnly)
  cli/
    command-table.ts      One record per CLI-only command (phase, thin-client mode, lazy loader)
    commands/             Per-command dispatch modules each record loads (glue only)
  commands/               CLI-only command implementations (init, upgrade, import, export, etc.)
    doctor.ts             gbrain doctor façade (flag parse, registry run, output)
    doctor/               registry.ts (ordered check registry) + checks/<topic>.ts entries
    sync.ts               gbrain sync façade (re-exports performSync, performFullSync, ...)
    sync/                 Sync implementation: SyncRun state + phases (preflight, deletes, renames, imports, finalize)
    jobs.ts, jobs/        gbrain jobs façade (subcommand table, registerBuiltinHandlers) + one module per subcommand
    serve-http.ts         HTTP server: buildServeHttpApp (shared context, mount order) + listen/shutdown
    serve-http-<area>.ts  mount<Area>(app, ctx) route modules (oauth, metrics, admin-api, relay-admin, spa, mcp, webhooks)
    autopilot*.ts         Autopilot mode table, daemon tick steps, dispatch, probes
    migrations/           Versioned upgrade orchestrators (vX.Y.Z, gbrain apply-migrations)
  core/
    operations.ts         Operation contract assembly (façade over ops/)
    ops/                  Contract types + security fences + the op domain modules
    engine.ts             BrainEngine interface
    engine-factory.ts     Engine factory (dynamic import of the configured engine)
    postgres-engine.ts    Postgres + pgvector implementation (façade; migrated domains delegate to engine-sql/)
    postgres-engine/      Postgres-only modules (cancellation, init-schema lock)
    pglite-engine.ts      PGLite (embedded Postgres via WASM) implementation (façade)
    pglite-engine/        PGLite-only modules (checkpoint guard, dialect-specific reads)
    engine-sql/           One SQL implementation per migrated storage domain: executor, dialect adapters,
                          sqlFragment, RLS read brands, row normalizer, forward-reference bootstrap
    migrate.ts            Schema-migration runner (re-exports MIGRATIONS from the generated registry)
    schema-migrations/    One file per schema migration (v<NNN>-<name>.ts) + registry.generated.ts
    pglite-schema.ts      Façade over the generated PGLite schema template (pglite-schema.generated.ts)
    doctor-categories.ts  The single doctor check category authority
    page-state/           Canonical snapshots, revisions, versions and guarded projections
    persistence/          Durable requests, owner coordination, recovery and writer enforcement
    db.ts                 Connection management + schema loader
    import-file.ts        Import pipeline (chunk + embed + tags)
    sync-*.ts             Reusable sync clusters (cost-gate, git, anchor, lock, reconcile, status-report, ...)
    minions/              Job queue + worker; handlers/ holds one module per built-in job handler
    types.ts              TypeScript types
    markdown.ts           Frontmatter parsing
    config.ts             Config file management
    storage.ts            Pluggable blob storage interface
    storage/              Blob storage backends (S3, Supabase, local)
    supabase-admin.ts     Supabase admin API
    file-resolver.ts      MIME detection + content hashing
    sql-query.ts          Scalar-only tagged SQL for OAuth/admin/auth tables (sqlQueryForEngine)
    bootstrap/            Agent-bootstrap flow (interview, hooks, repo, verify)
    yaml-lite.ts          Lightweight YAML parser
    chunkers/             3-tier chunking (recursive, semantic, llm)
    search/               Hybrid search: hybrid.ts runs the named stages in hybrid/ (request, arms, rank, cache)
    embedding.ts          Embedding service (provider-routed; Voyage default)
  mcp/
    server.ts             MCP stdio server (generated from operations)
    http-transport.ts     HTTP MCP transport (OAuth, body caps)
    dispatch.ts           Op dispatch + scope enforcement + param redaction
    rate-limit.ts         Rate limiting
  schema.sql              Postgres DDL, hand-edited (fragment regions + both engine blobs generated by bun run build:schema)
skills/                   Fat markdown skills for AI agents
test/                     Unit tests (bun test, no DB required)
test/e2e/                 E2E tests (requires DATABASE_URL, real Postgres+pgvector)
  fixtures/               Miniature realistic brain corpus (16 files)
  helpers.ts              DB lifecycle, fixture import, diagnostics
  mechanical.test.ts      All operations against real DB
  skills.test.ts          Tier 2 skill tests (requires OpenClaw + API keys)
docs/                     Architecture docs
```

Façades (`operations.ts`, `doctor.ts`, `sync.ts`, `jobs.ts`, `serve-http.ts`, `hybrid.ts`,
`migrate.ts`, `pglite-schema.ts`, both engines) keep exporting everything they always exported;
new code goes in the module directories, never back into the façade. If you are porting a branch
written before refactor wave 1, the [porting guide](docs/architecture/wave-1-porting.md) maps every
moved symbol to its new home.

Per-file invariants live in `docs/architecture/KEY_FILES.md` — read a file's entry
before editing it.

## Running tests

The canonical reference for test tiers, isolation rules, timing, and the E2E
lifecycle is [`docs/TESTING.md`](docs/TESTING.md). The short version:

```bash
# Inner edit loop (~8min full suite on a Mac dev box; single files in seconds)
bun run test                      # parallel 4-shard fan-out (memory-adaptive) + serial post-pass; PGLite snapshot default-on
bun test test/markdown.test.ts    # specific unit test

# Pre-push gate (50+ parallel checks + typecheck)
bun run verify

# Pre-merge local suites (platform/persistence matrices run separately)
bun run test:full                 # verify + parallel unit + slow + smart e2e

# Slow / serial / e2e in isolation
bun run test:slow                 # *.slow.test.ts only (cold-path correctness)
bun run test:serial               # *.serial.test.ts only (pooled per-file processes, heaviest-first)
bun run test:e2e                  # real-Postgres E2E (requires DATABASE_URL)

# E2E setup (Postgres with pgvector)
docker compose -f docker-compose.test.yml up -d
DATABASE_URL=postgresql://postgres:postgres@localhost:5434/gbrain_test bun run test:e2e

# Or use your own Postgres / Supabase
DATABASE_URL=postgresql://... bun run test:e2e
```

Heads-up: a bare `bun test` refuses to start while `DATABASE_URL` or
`GBRAIN_DATABASE_URL` is set in your environment — some tests run destructive
SQL against whatever those URLs point at. Unset the variable for unit runs
(they need no database) or use the wrappers: the unit/slow runners strip the
variables at their boundary, and `bun run test:e2e` opts in at its own. The
refusal message walks you through it; details in
[`docs/TESTING.md`](docs/TESTING.md) ("Database-URL run guard"). If you point
`bun run test:e2e` at your own Postgres or Supabase, a second floor applies:
the database name must carry "test" as a word segment (like `gbrain_test`
above) or destructive tests refuse to run — opt a differently-named database
in one-shot with `GBRAIN_E2E_ALLOW_DB=<name>`.

Changes to durable persistence also require the native/runtime, process-crash,
soak, deployment-matrix and read-latency gates in
[`scripts/persistence/README.md`](scripts/persistence/README.md#test-suites).
`test:full` alone does not execute those complete platform and runtime matrices.
Keep each result tied to its tested revision and disclose skipped cells.

Use `bun run verify` before pushing. It runs 50+ guard checks in parallel
(`scripts/run-verify-parallel.sh`), including: banned fork-name leaks
(`scripts/check-privacy.sh`), `JSON.stringify(x)::jsonb` interpolation
patterns (`scripts/check-jsonb-pattern.sh`), `\r` progress bleed to stdout
(`scripts/check-progress-to-stdout.sh`), test-isolation rule violations
(`scripts/check-test-isolation.sh` — see "Writing tests that survive the parallel
loop" below), silent fallback to recursive chunking in the compiled binary
(`scripts/check-wasm-embedded.sh`), stale admin-dashboard build artifacts
(`scripts/check-admin-build.sh`), resolver drift on bundled skills
(`bun run check:resolver`), and typecheck. Findings we can always undo (docs,
sizes, counts, test hygiene) are listed with their fix and
[don't block](docs/ci-guards.md#shown-checks). The guard REGISTRY is
`scripts/guards-manifest.tsv`, and `scripts/guard-self-test.sh` (also in
`verify`) proves each self-tested scanner guard (`selftest=yes` in the
manifest; coverage ratchets up from the `todo` rows) can actually fail by
running it against known-bad fixtures — a new `scripts/check-*` guard must be
registered in the manifest or the build fails. There is no `check:all` script; the
trailing-newline and no-legacy-getconnection checks run in `verify` with
everything else, and `test/public-exports.test.ts` owns the package export map.

### Writing tests that survive the parallel loop

`bun run test` shards 1000+ unit-test files across up to 4 worker processes,
capping total concurrency (shards × intra-shard files) to available memory and
re-running OOM-killed or externally-killed files serially before calling them
failures (see `docs/TESTING.md` for the rescue-pass details and knobs). Files
in the same shard share a process, so process-global state leaks between them.
Four lint rules (`scripts/check-test-isolation.sh`, R1–R4) enforce isolation:
no direct `process.env` mutation (use `withEnv()` from
`test/helpers/with-env.ts`), no `mock.module(...)` outside `*.serial.test.ts`,
and every `new PGLiteEngine(` goes inside the canonical `beforeAll` block with
a paired `afterAll(disconnect)`.

**The full rules, the canonical PGLite block, the `withEnv` pattern, and the
`*.serial.test.ts` quarantine policy live in
[`docs/TESTING.md`](docs/TESTING.md#test-isolation-lint-and-helpers)
— read that before writing a new test file.** Files that predate the rules are
listed in `scripts/check-test-isolation.allowlist`; the allow-list MUST shrink
over time — never add new entries.

### Discrimination test — required for every fix (#3665)

A fix's test is only worth anything if it **fails without the fix**. A test
that passes both ways is worse than no test: it inflates reviewer confidence,
gets weighted into the CI shards forever, and keeps passing after a future
refactor silently breaks the behavior. (An adversarial review pass found PRs
where 7 of 8 new tests passed on master.)

`scripts/check-test-discriminates.sh` checks that in one command and prints a
one-line result you can include in the PR:

```bash
bash scripts/check-test-discriminates.sh <test-file> <source-file> [<source-file>...]
```

It reverts the source files to the pre-fix state (plain file copies, no git
stash), runs the test file, requires at least one EXECUTED test to fail —
it counts Bun's individual `(fail) <name>` lines, not its failure summary —
then restores the files. Exit 0 prints the paste-ready field line. Exit 1
means the test passed with the fix reverted: tighten the assertions before
asking for review. Exit 3 means Bun exited nonzero without a failed test
(a vacuous failure). If Bun reports an unhandled error, check whether reverting
the fix removed a module the test imports. Exit 2 means a usage or setup error.

Vacuous-assertion shapes to avoid (they recur):
- asserting only `exit ≠ 0` (a missing binary also exits non-zero);
- asserting membership in a set that covers every reachable value
  (`['warn','fail']` when those are the only outputs);
- asserting a substring that would also appear in the broken output —
  assert parsed structure instead.

For a range of merged changes or internal branch commits, the contributor audit
runs the same check per change without the helper's whole-file revert: it
reverses only that change's product hunks at the audited head, so later fixes
stay in place (never pass `--prs` with untrusted external PR heads; external
diffs are read as text only). Try it on the offline fixture first:

```bash
bun scripts/contributor-audit-fixture.ts /tmp/audit-demo   # prints the audit command for the fixture range
bun run audit:contributors <base>..<head> [--prs <manifest>] [--json]
```

Details, exit codes and the scrubbed sandbox: [Contributor audit](docs/TESTING.md#contributor-audit).

Before adding a test, answer the four questions in the
[authoring gate](docs/TESTING.md#authoring-gate); before deleting one, follow
[Retiring a test](docs/TESTING.md#retiring-a-test) and record its evidence
table in the PR body.

Relatedly: a test whose only assertion is a regex over source text pins
spelling, not behavior. A test that reads `src/` text (`readFileSync`,
`readFile` or `Bun.file` on a `src/` path, directly or through a path
constant) needs a tagged marker on or just above the read:
`// test-reads-source-ok[<category>]: <why>`, with the category one of
`prompt-byte`, `trust-boundary`, `generated-artifact`, `structural` or
`raw-bytes`. `test/test-reads-source-smell.test.ts` enforces this and ratchets
pre-existing files by their exact count of unjustified read sites. It counts
read sites only, so new assertions over an existing source binding still need
the authoring gate. See [Source reads in tests](docs/TESTING.md#source-reads-in-tests).

### Local CI gate (recommended before pushing)

```bash
bun run ci:local         # full gate: gitleaks + guards/typecheck + 4-shard parallel unit + E2E
bun run ci:local:diff    # doc-only diff: gitleaks + doc checks; otherwise the full gate
bun run ci:select-e2e    # print the E2E files the diff selects (nothing for doc-only, else all)
bun run ci:ubicloud      # the same gate fanned out across ephemeral Ubicloud VMs (~5 min)
bun run ci:ubicloud:diff # Ubicloud gate with the same doc-only fast path
```

`ci:local` spins up four pgvector services plus a transaction-mode PgBouncer via
`docker-compose.ci.yml`, runs everything PR CI runs plus the full E2E suite
sharded 4 ways in parallel, then tears down. Named volumes keep the install warm
across runs. Requires Docker (Docker Desktop, OrbStack, or Colima) and `gitleaks`
on host (`brew install gitleaks`). Override the postgres host port with
`GBRAIN_CI_PG_PORT=5435 bun run ci:local` if 5434 collides.

`ci:ubicloud` needs no Docker or gitleaks locally, only `UBICLOUD_API_KEY` (or
`UBICLOUD_API_TOKEN`) for a Ubicloud project. It tests the working tree,
uncommitted edits included; see "Ubicloud fan-out" in
[`docs/TESTING.md`](docs/TESTING.md).

E2E selection runs every E2E file for any change that is not doc-only; diff
narrowing is retired because a typical E2E file imports most of `src/`. A
doc-only diff still runs llms freshness, the KEY_FILES byte caps, the README
growth guard, documented paths, skill references and the privacy guards (`scripts/ci-doc-checks.sh`).
See [E2E selection](docs/TESTING.md#e2e-selection).

### Memory-trust smoke (trust tiers, write gate, purge)

Touching trust tiers, the write gate, owner confirmation or `forget --purge`?
Run `bun run trust:smoke` first (Bun >= 1.4.4, zero keys, in-memory PGLite,
about ten seconds). It drives the four seams through real write paths: the tier
stamp, the gate verdict, the owner confirm (and an agent's refusal) and purge
with no residual or resurrection, and prints one line per check. The script
header (`scripts/trust-smoke.ts`) names the focused test file for each seam.
Then the end-to-end layer: `gbrain eval brainbench --suite trust,state-resolution,poisoning,deletion`
(see `docs/eval/BRAINBENCH.md`), and the full gate.

### Local graduation smoke (PGLite → Postgres)

A five-minute end-to-end check of `gbrain migrate --to postgres` on the E2E
container conventions from [`docs/TESTING.md`](docs/TESTING.md) (pinned
`pgvector/pgvector:pg16`, a database name carrying "test", tear down when done).
It uses its own container name and port so it never touches `gbrain-test-pg`,
and an isolated `GBRAIN_HOME` so it never touches your brain. Unset
`DATABASE_URL` and `GBRAIN_DATABASE_URL` first: the plan lists either one as a
blocker when it points anywhere but the target.

```bash
# 1. Target database
docker run -d --name gbrain-graduation-pg \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=gbrain_graduation_test \
  -p 127.0.0.1:5436:5432 pgvector/pgvector:pg16
until docker exec gbrain-graduation-pg pg_isready -U postgres; do sleep 1; done

# 2. Source brain with write history, in a throwaway home
export GBRAIN_HOME="$(mktemp -d)"
bun run src/cli.ts init --pglite --no-embedding
echo "Alice Example runs the acme-example pilot." | bun run src/cli.ts put people/alice-example

# 3. Plan (exit 3, nothing changes), then run with the plan hash
export GBRAIN_TARGET_URL=postgresql://postgres:postgres@localhost:5436/gbrain_graduation_test
bun run src/cli.ts migrate --to postgres --url-env GBRAIN_TARGET_URL --json > plan.json; echo "exit $?"
bun run src/cli.ts migrate --to postgres --url-env GBRAIN_TARGET_URL --yes --expect "$(jq -r .plan_hash plan.json)"

# 4. The brain answers from Postgres
bun run src/cli.ts doctor --no-migrate --json
bun run src/cli.ts get people/alice-example
bun run src/cli.ts migrate --status --json

# 5. Clean up (always, pass or fail)
docker rm -f gbrain-graduation-pg
rm -rf "$GBRAIN_HOME" plan.json
unset GBRAIN_HOME GBRAIN_TARGET_URL
```

Expected: step 3 prints `exit 3` and then a run that ends with the target's
doctor result, `get` returns the page, and `ls "$GBRAIN_HOME/.gbrain"` before
cleanup shows `brain.pglite` as a tombstone file next to the retained
`brain.pglite.graduated-<run_id>` copy. For rollback,
run `bun run src/cli.ts migrate --rollback-to-source` before step 5 and check
that `get` answers from PGLite again.

### PR-side security checks

Besides the test gate, PRs may trigger three security workflows: Semgrep CE
SAST (every PR — **blocking for findings new since the PR base**, so a net-new
issue fails the check while pre-existing findings never block an unrelated PR;
scheduled/dispatch runs do a full-tree report-only scan), OSV-Scanner (only when
`package.json` or `bun.lock` change), and actionlint (only when
`.github/workflows/**` change). See `SECURITY.md` → "Automated security
scanning" for details.

## Building

```bash
bun build --compile --no-compile-autoload-bunfig --no-compile-autoload-dotenv --define GBRAIN_DOTENV_AUTOLOAD_OFF=true --outfile bin/gbrain src/cli.ts
```

## Adding a new operation

GBrain uses a contract-first architecture. Add your operation to one domain module
and it automatically appears in the CLI, MCP server, and tools-json:

1. Add your operation to the matching domain module under `src/core/ops/`
   (`pages.ts`, `search.ts`, `takes.ts`, `jobs.ts`, ... — define params, handler,
   cliHints there). `src/core/operations.ts` is the assembly façade that spreads
   every domain module into the single `operations` array: a new op in an existing
   domain needs no façade change; a brand-new domain module gets one spread line
   in `operations.ts`. Shared contract types live in `src/core/ops/contract.ts`,
   the security/scope fences in `src/core/ops/context.ts`.
2. If the operation writes (`mutating: true`), classify it in `OP_DESTRUCTIVE`
   (`src/core/ops/destructive.ts`; `true` if destructive in any input mode, `false` if
   strictly additive; enforced by `test/ops-mutation-tags.test.ts`) and set
   `writeInference`: `'none'` (no model call pre-commit; default), `'embedding'`,
   `'async_derived'` (generative work post-commit only), `'opt_in_media'`,
   `'explicit_llm'`, or `'non_content'` (`src/core/ops/write-inference.ts`). Add a
   runtime case in `test/write-path-zero-llm.serial.test.ts` (`COVERED`) for `'none'`,
   `'embedding'`, or `'async_derived'` writes.
3. Add tests
4. That's it. The CLI, MCP server, and tools-json are generated from operations.

For CLI-only commands (init, upgrade, import, export, files, embed, doctor, sync):
1. Put the implementation in `src/commands/mycommand.ts`.
2. Add a record to `src/cli/command-table.ts` (`name`, `phase`, `thinClient`, and
   `load: () => import('./commands/mycommand.ts')`) and its dispatch module
   `src/cli/commands/mycommand.ts`, exporting `run(args, ctx)` for a pre-connect
   (engine-free) command or `run(engine, args, ctx)` for a post-connect one.
3. Regenerate the flag registry: `bun run build:flag-registry`. The CLI rejects
   unknown flags before dispatch; each CLI-only command's legal flag set is
   derived from its source into `src/core/cli-flag-registry.generated.ts`.
   `test/cli-flag-validation.test.ts` pins registry freshness, drift, and
   consumption evidence (a safety flag like `--dry-run` may only be advertised
   if the command's code actually reads it), so a stale registry fails the
   build. At runtime a missing registry entry fails open — a forgotten regen
   never bricks a command. Rerun the regen whenever you add or remove a flag
   on an existing command, too.

The full recipe for this and the other change kinds is in
[Where does my change go?](#where-does-my-change-go) below.

Parity tests (`test/parity.test.ts`) verify CLI/MCP/tools-json stay in sync.

## Should this exist?

Ask this before "is it correct?", when you write a change and when you review one.

- **Let the agent decide what words mean.** Code that decides it (word lists, patterns, classifiers) needs a concrete reason: speed on every search, working without a model, or harm that can't be undone. "Predictable" and "easier to test" don't count.
- **Such code must beat an agent that uses plain search,** on naturally worded questions its author hasn't seen. If it doesn't, delete it.
- **There is one private mark, and the user or their agent sets it.** GBrain never guesses it or scans for it, but what GBrain itself writes from a private page has to be saved private too. Without the mark, anyone the owner added to the brain or source can read the page. Add no other labels, reader limits or privacy classifiers.

**Feature docs speak to the user.** Every public feature doc gives 1–3 natural-language prompts (`**Say to your agent:** *"<outcome>"*`) backed by real skill triggers or named CLI commands, with generic placeholders.

## Where does my change go?

First ask whether it should exist at all: [the three rules](#should-this-exist).

An op added to a domain module under `src/core/ops/` keeps its automatic path:
it appears in the CLI, the MCP server and `--tools-json` with no other edit
(see [Adding a new operation](#adding-a-new-operation)). Everything else lands
in one of these nine places. Every row ends with the same pre-merge gate:
`bun run verify`, then `bun run ci:ubicloud` (or `bun run ci:local`) for the
full unit + E2E run on PGLite, direct Postgres and PgBouncer.

The façades these rows edit (`src/cli.ts`, `src/core/engine.ts`, both engine
files, `src/commands/sync.ts`) remain under their `check:module-size` limits.
When an engine façade needs room, move a cohesive interface to an
`engine-members/` companion and implementation methods to a typed companion
facade. Attach the companion's prototype descriptors to the engine prototype so
methods keep the engine instance as their receiver and can still route private
helpers. Do not raise a ceiling merely for an extraction; preserve or lower the
ratchet. Every row also adds a behavior test of its own; the "Smallest test"
column lists the guards and goldens to run next to it.

| Change kind | Create or edit | Registry to touch | Regenerate | Smallest test |
|---|---|---|---|---|
| Storage method (a `BrainEngine` method) | Put the signature in the owning engine interface (or an `engine-members/` companion); put shared SQL once in `src/core/engine-sql/<domain>.ts`; implement it through the typed PGLite/Postgres companion facades, whose descriptors preserve the engine receiver and private-helper routing | Preserve or lower `scripts/module-size-limits.tsv` ceilings. A new SQL-bearing engine member fails `check:engine-sql-ratchet`; `scripts/engine-sql-baseline.tsv` rows only shrink. The method also needs a family in `FAMILIES` (`test/engine-parity/coverage.ts`) and a `parityTest` case in `test/engine-parity/`; a new parity file also gets a row in `test/postgres-unit-arms.txt`. Three more tests pin engine methods: `test/export-surface-golden.test.ts` (every `PGLiteEngine` and `PostgresEngine` prototype method), `test/postgres-rls-scope-inventory.test.ts` (which Postgres reads run through `withScopedReadTransaction`) and `test/remote-read-floor.test.ts` (a new `privatePagesFilterFragment` or `privateProvenanceFilterFragment` call uses `remoteReadFloorSql` / `remoteProvenanceFloorSql`, or gets a row in its `PLAIN` list with the reason) | `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/export-surface-golden.test.ts test/postgres-rls-scope-inventory.test.ts`, then review the golden diff; `bun test/engine-parity/coverage.ts --write` (refreshes `test/engine-parity/coverage.tsv`; `test/engine-parity/coverage.test.ts` fails until you do) | `test/engine-sql-<domain>-<topic>.test.ts` on PGLite (seed with `engine.putPage(slug, { type, title, compiled_truth })`; the default source id is `'default'`); for a write, a case in `test/helpers/engine-sql-rollback-cases.ts`, run by `bun test test/engine-sql-transaction.test.ts` |
| Schema migration | `bun run new:migration <snake_name>` writes `src/core/schema-migrations/v<NNN>-<name>.ts`; fresh-install DDL in `src/schema.sql` (or the TS fragment its region banner names); a forward-reference probe in `src/core/engine-sql/bootstrap.ts` only when the schema blob references a column older brains lack | `src/core/schema-migrations/registry.generated.ts` (generated) | `new:migration` already regenerates the registry; rerun `bun run build:schema-migrations` only after editing or renaming a migration file. `bun run build:schema` whenever `schema.sql` or a fragment changed. Every object a fresh install should have goes in `schema.sql` (or its fragment) as well as the migration; grep `src/schema.sql` first so you do not add a second index on the same columns. A migration that updates a page column the revision trigger watches, or writes `tags`, empties search for every page it touches until the rebuild (#9192): `bun run check:migration-projection` fails until `scripts/migration-projection-baseline.tsv` says how search keeps answering | `bun test test/scripts/build-schema-migrations.test.ts test/migrate.test.ts`, then `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/migrations-golden.test.ts test/schema-catalog-golden.test.ts` and review the golden diff |
| Doctor check | A `{ name, emits, run }` entry in the topic module under `src/commands/doctor/checks/` (a new topic gets a new file): `name` and `emits` are string literals, and `run` names a top-level `async function run<X>(ctx): Promise<Check[]>` in the same file that builds `const checks: Check[] = []` and calls `checks.push({ name: '<literal>', ... })` directly (the `emits` test walks that AST; helpers and returned array literals are invisible to it) | `DOCTOR_CHECK_REGISTRY` in `src/commands/doctor/registry.ts` (position = output order; `test/doctor-registry-golden.test.ts` pins `dangling_aliases` as the last check, so insert before `searchModeEntry`) and every emitted name in `src/core/doctor-categories.ts` and in one priority set of `src/core/doctor-priority.ts` (p0 only for security, privacy, data loss or hard outage; else hygiene) | The doctor goldens, deliberately: `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/doctor-registry-golden.test.ts test/doctor-json-golden.test.ts` | `test/doctor-<name>.test.ts` on in-memory PGLite (copy `test/doctor-slug-collisions.test.ts`), plus `bun test test/doctor-registry.test.ts test/doctor-priority.test.ts` |
| CLI-only command | The implementation in `src/commands/<name>.ts`; the dispatch module `src/cli/commands/<name>.ts`; a help line in `printHelp` (`src/cli.ts`, so raise its `module-size-limits.tsv` ceiling by one) | A record in `CLI_COMMANDS` (`src/cli/command-table.ts`): `phase: 'pre-connect'` when the command never touches the database, `'post-connect'` when its `run(engine, args, ctx)` needs an engine; `thinClient: 'none'` unless remote brains must refuse it (`'refuse'`, or `'route-then-refuse'` for subcommand routing); `selfHelp: true` when the command has flags or subcommands (its `run` then prints its own `--help`); optional `skipStartupHooks`; `load: () => import('<literal>')` | `bun run build:flag-registry`; the CLI goldens, deliberately: `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/cli-goldens.test.ts test/cli-dispatch-phase.test.ts test/cli-dispatch-thin-client.test.ts` | `test/<name>.test.ts` spawning `bun src/cli.ts <name>` and asserting output and exit code, plus `bun test test/cli-command-table.test.ts test/cli-flag-validation.test.ts` |
| HTTP route (`gbrain serve --http`) | The route inside `mount<Area>(app, ctx)` in `src/commands/serve-http-<area>.ts` (`/admin/api/*` goes in `serve-http-admin-api.ts`, `/mcp` in `serve-http-mcp.ts`, OAuth in `serve-http-oauth.ts`); a new area is a new module plus one mount call in `buildServeHttpApp` (`src/commands/serve-http.ts`). An `/admin` route takes `ctx.requireAdmin` before its handler (except `/admin/grants*` and `/admin/handoff*`, which use `ctx.requireRelayAdmin` with `adminLimits.failures` and explicit allowlist entries in `test/serve-http-admin-route-guard.test.ts`) | None for a route in an existing area; a new area adds its mount call in `buildServeHttpApp` (order matters) | The route goldens, deliberately: `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/serve-http-route-golden.test.ts test/serve-http-route-runtime-golden.test.ts` | A behavior test (`test/serve-http-<area>-<route>.test.ts`: mount the area on a bare `express()` app with a stub ctx; `mountAdminApi` reads `requireAdmin`, `sseClients` and `mcpResourceUrl` at mount time) plus `bun test test/serve-http-admin-route-guard.test.ts`, which finds the new route by itself |
| Sync phase | A module under `src/commands/sync/` taking `(run, Pick<SyncPlan, ...>, ...)` and returning `SyncResult \| undefined`; state it shares across awaits becomes a field on `SyncRun` (`src/commands/sync/sync-run.ts`). A value for the final summary flows `SyncRun` field -> `finalizeIncrementalSync` (`sync/finalize.ts`) -> `SyncResult` (`src/commands/sync.ts`, raise its ceiling) -> `printSyncResult` (`sync/report.ts`) when it should print | The phase call order in `performSyncInner` (`src/commands/sync/incremental.ts`) | Nothing | A case in `test/sync-run-ordering.serial.test.ts` (it has the git-repo + PGLite harness: `commitPages`, `performSync`), plus `bun test test/sync.test.ts test/sync-run-ordering.serial.test.ts` |
| Release version and migration numbers | `changelog.d/<branch-slug>.md` (your entry, no version heading; /ship writes it) and one `behavior-changes.d/<id>.md` per new upgrade-notice row (with its `kind:`); a removal or rename of something stable keeps first adds a [`deprecations.d/<id>.md`](deprecations.d/README.md) record; number a new migration master's latest + 1 | None: the release PR writes every version stamp; never edit VERSION, the manifests or a released CHANGELOG section | On a migration-number collision, `bun run migrations:renumber`; a PR stamped the old way converts with `bun run release:unstamp` | `bun run verify` (check:regen-all builds the behavior-change table); `bun test test/scripts/release-restamp.test.ts test/scripts/build-behavior-changes.test.ts` when you change those scripts ([docs](docs/RELEASING.md#releases-per-batch)) |
| Stress-test a touched test (flake hunt) | Nothing: `bun run test:stress [files…] [--iterations N] [--base <ref>] [--postgres]` (defaults: files changed versus `origin/master`, 10 iterations, a fresh database per iteration) | None | Nothing | The same command; a failing iteration prints its reproduce line |
| A bundled skill (`skills/<name>/SKILL.md`), or a command, flag or operation a skill names | The skill text, in the same PR as the code it describes; follow [Changing a skill](#changing-a-skill) | `skills/skill-budgets.tsv` only for a skill over 16 KB (a ceiling goes up only in a reviewer-visible edit); `scripts/skill-drift-baseline.txt` only shrinks | `bun run scripts/generate-skills-manifest.ts` (the skills lock) | `bash scripts/skills-commit-gate.sh` (it runs `bun run check:skill-health` and prints the `Skill-size:` lines for your commit message) |

The PR stress gate (`stress-changed-tests`) runs every test file the PR adds or
changes once per push, and the [READY check](scripts/stress/README.md#ready-check)
runs it 10 times before the PR lands, both with that same `bun run test:stress`
command. A touched file that fails an iteration is root-caused in the same PR,
never retried green.

A golden regenerated on purpose is a reviewer-visible diff: say in the PR body
why the output changed. Regenerate generated files instead of merging them
(`registry.generated.ts`, `schema-embedded.generated.ts`,
`pglite-schema.generated.ts`, `cli-flag-registry.generated.ts`).

### Which directory?

| If your code is... | It goes in | Not in |
|---|---|---|
| SQL behind a `BrainEngine` method, shared by both engines | `src/core/engine-sql/<domain>.ts` | an engine file (only dialect-specific code stays in `pglite-engine/` or `postgres-engine/`, marked `// engine-sql-ok: <reason>`) |
| A blob storage backend (files, attachments; S3, Supabase Storage, local disk) | `src/core/storage/` behind `src/core/storage.ts` | `engine-sql/` (that is the database) |
| Durable write-path protocol above the engine (requests, owner coordination, recovery, writer enforcement) | `src/core/persistence/` | `engine-sql/` (it holds statements, not protocols) |
| A numbered DDL change applied on `initSchema` (`schema_version`) | `src/core/schema-migrations/` | `src/commands/migrations/` |
| A versioned upgrade orchestrator run once per release (`gbrain apply-migrations`, host work) | `src/commands/migrations/` (agent notes in `skills/migrations/`) | `schema-migrations/` |
| One step of an incremental sync run that shares `SyncRun` state | `src/commands/sync/<phase>.ts` | `src/core/sync-*.ts` |
| Sync logic other code reuses (cost gate, git helpers, locks, reconcile, status report) | `src/core/sync-*.ts` (no `SyncRun`) | `src/commands/sync/` |
| SQL on OAuth, admin or auth tables outside `BrainEngine` (scalar binds only) | `sqlQueryForEngine` from `src/core/sql-query.ts` (`executeRawJsonb` for JSONB) | the engine-sql executor, which only engines hand out |
| SQL inside an engine method | the `SqlExecutor` the engine passes to `src/core/engine-sql/<domain>.ts` | `sql-query.ts` |
| An HTTP route | `src/commands/serve-http-<area>.ts` (flat files, one per area) | a new directory or back in `serve-http.ts` |
| CLI-only command wiring | `src/cli/commands/<name>.ts` (dispatch glue) + a `src/cli/command-table.ts` record | new branches in `src/cli.ts` |
| A CLI-only command's behavior | `src/commands/<name>.ts` | `src/cli/commands/` |
| A built-in Minion job handler | `src/core/minions/handlers/<name>.ts`, registered in `registerBuiltinHandlers` (`src/commands/jobs.ts`) | the body of `jobs.ts` |
| A hybrid search step | the stage module in `src/core/search/hybrid/` that owns it | the body of `hybridSearch` |

`bun run verify` also counts raw SQL outside the engines (`check:engine-raw-sql-ratchet`) and two-way engine-kind branches (`check:engine-kind-branches`), per file. Prefer a typed `BrainEngine` method, a capability check, or a switch over every engine kind that ends in a `never` check. A new or higher count needs a row with a reason in `scripts/engine-raw-sql-baseline.tsv` or `scripts/engine-kind-branches-baseline.tsv`; after you remove sites, lower the row with the script's `--prune`. See [CI guards](docs/ci-guards.md#engine-raw-sql-ratchet).

### Worked example: an engine-sql read and write

Say the salience domain needs a count of salient pages (a read) and a way to
clear emotional weight (a write). The domain is migrated (`migrated salience`
in `scripts/engine-sql-baseline.tsv`); a domain that is not migrated yet
works the same way, and its older methods move over later.

1. **Declare the methods** on `BrainEngine` in `src/core/engine.ts`:

   ```ts
   countSalientPages(opts: { minWeight: number; sourceId?: string; sourceIds?: string[] }): Promise<number>;
   clearEmotionalWeight(slugs: string[], sourceId: string): Promise<number>;
   ```

   The source scope arrives already resolved: the op layer turns the caller's
   context into `sourceId` / `sourceIds` with `sourceScopeOpts(ctx)`. Store
   functions filter on it and never resolve it themselves.

2. **Write the SQL once** in `src/core/engine-sql/salience.ts`:

   ```ts
   import type { SqlExecutor } from './executor.ts';
   import type { ScopedRead } from './brands.ts';
   import { sqlFragment } from './fragment.ts';
   import { compileRowNormalizer } from './normalize.ts';

   // Declared once at module scope: int8 arrives as a string from postgres.js
   // and as a number from PGLite; the declared kind makes both a number.
   // Declare only columns that need conversion (jsonb, bigint, date, vector,
   // text[]); plain text and numeric columns pass through untouched.
   const normalizeCount = compileRowNormalizer<{ n: number }>({ n: 'bigint' });

   export async function countSalientPages(
     exec: ScopedRead,
     opts: { minWeight: number; sourceId?: string; sourceIds?: string[] },
   ): Promise<number> {
     const scope = opts.sourceIds && opts.sourceIds.length > 0
       ? sqlFragment`AND p.source_id = ANY(${opts.sourceIds}::text[])`
       : opts.sourceId
         ? sqlFragment`AND p.source_id = ${opts.sourceId}`
         : sqlFragment``;
     const { rows } = await exec.run(sqlFragment`
       SELECT count(*)::bigint AS n
         FROM pages p
        WHERE p.emotional_weight >= ${opts.minWeight}
          AND p.deleted_at IS NULL
          ${scope}
     `);
     return normalizeCount(rows[0] ?? { n: 0 }).n;
   }

   export async function clearEmotionalWeight(exec: SqlExecutor, slugs: string[], sourceId: string): Promise<number> {
     if (slugs.length === 0) return 0;
     const { affectedRows } = await exec.run(sqlFragment`
       UPDATE pages SET emotional_weight = 0
        WHERE slug = ANY(${slugs}::text[]) AND source_id = ${sourceId}
          AND emotional_weight <> 0
     `);
     return affectedRows;
   }
   ```

   Parameter encoding: every value is a `${}` inside `sqlFragment`, which
   numbers the placeholders when the statement renders; never write `$1` in a
   composed string. Lists bind as one array, `= ANY(${ids}::text[])`, never as
   an expanded `IN (...)`. JSONB goes through `jsonbParam(obj)` (see
   `writeContradictionsRun` in `engine-sql/takes.ts`), never
   `JSON.stringify` into a `::jsonb` cast. A vector binds as its text literal
   with a `::vector` cast, a `bigint` with an explicit `::bigint`, and a
   `Date` as-is. Only constant text may be spliced with `trustedSql(...)`.
   Read results go through a declared normalizer, and write counts through
   `affectedRows`; never read the driver's `.count`.

3. **Delegate from both engines**, choosing the read's RLS scope. The brand
   on the read's parameter decides how the engine must obtain the executor:
   `ScopedRead` for a source-scoped read that should bind `app.scopes` when
   `GBRAIN_RLS_SCOPE_BINDING` is on (follow the domain's sibling reads), and
   `LegacyUnscopedRead` via `unscopedExecutor(this.engineSql, '<specific reason>')`
   for a read that runs on the pool with no scope transaction. Writes take the
   plain `this.engineSql`.

   ```ts
   // src/core/postgres-engine.ts
   async countSalientPages(opts: { minWeight: number; sourceId?: string; sourceIds?: string[] }): Promise<number> {
     return this.withScopedReadTransaction(opts.sourceIds, opts.sourceId, async (tx) =>
       salienceImpl.countSalientPages(scopedRead(this.engineSqlOn(tx)), opts));
   }
   async clearEmotionalWeight(slugs: string[], sourceId: string): Promise<number> {
     return salienceImpl.clearEmotionalWeight(this.engineSql, slugs, sourceId);
   }

   // src/core/pglite-engine.ts (no RLS layer: the engine brands its own executor)
   async countSalientPages(opts: { minWeight: number; sourceId?: string; sourceIds?: string[] }): Promise<number> {
     return salienceImpl.countSalientPages(scopedRead(this.engineSql), opts);
   }
   async clearEmotionalWeight(slugs: string[], sourceId: string): Promise<number> {
     return salienceImpl.clearEmotionalWeight(this.engineSql, slugs, sourceId);
   }
   ```

   `this.engineSql` is a getter that builds a fresh adapter over the engine's
   current connection on every access. Never store it: inside
   `engine.transaction()` the engine is a clone whose connection is the
   transaction, and a cached executor would write outside it.

4. **Test it.** A PGLite unit test for both methods, with the canonical
   PGLite block from [docs/TESTING.md](docs/TESTING.md#test-isolation-lint-and-helpers).
   A rollback case for the write in `test/helpers/engine-sql-rollback-cases.ts`
   (`bun test test/engine-sql-transaction.test.ts` runs it on PGLite; the E2E
   twin runs it on Postgres). A Postgres arm in the domain's parity E2E
   (`test/e2e/engine-parity-salience.test.ts`), which the backend matrix runs
   on direct Postgres and PgBouncer. `bun run verify` then runs the
   engine-sql guards: the ratchet (no SQL left in the engines), the
   dynamic-SQL scanner (only constant text spliced), the brand guard (no
   forged `ScopedRead`) and the layering guard (engine-sql never imports an
   engine). See [docs/TESTING.md, "Engine-sql"](docs/TESTING.md#engine-sql).

## Changing a skill

Skills are what agents follow, and every byte of a skill loads on every task
that uses it. Before you add a line, stop at the first step that handles the
change:

1. **Fix it below the skill.** A mechanical mistake gets a clearer error, a
   check or a test in the tool. Prose is for judgment calls.
2. **Check the model needs it.** If a fresh session already does the right
   thing without the line, add nothing.
3. **Edit, don't append.** Change the line that already covers the idea. Each
   meaning lives in one place across `SKILL.md`, its references and the
   tool's own help.
4. **Pick the lowest level that reaches the agent in time:** the
   `description` (one trigger per case, loaded every session), `SKILL.md`
   (what every task needs), `references/` behind a link that says when to
   read it (what only some tasks need), the command's `--help`, or its errors.
5. **Write the rule, not the story.** One positive rule under a short name;
   the incident goes in the commit message.

**Skills move with code.** A PR that renames or removes a command, subcommand,
flag or operation updates every skill that names it in the same PR.
`bun run check:skill-health` runs each `gbrain ...` invocation a skill shows
through the dispatcher's own subcommand and unknown-flag checks, checks that
each operation-shaped `tools:` entry is a real operation, and fails with the
file, line, nearest valid name and the edit to make:

```text
SKILL_DRIFT_UNKNOWN_FLAG skills/x/SKILL.md:42 'gbrain doctor --jsn' (did you mean '--json'?)
    fix: doctor rejects --jsn; did you mean --json. Edit the line, or restore the flag in the CLI
```

A line that shows a wrong invocation on purpose carries
`<!-- skill-drift-ok: <reason> -->` (on that line or the one before). An
existing finding nobody can fix yet goes in `scripts/skill-drift-baseline.txt`,
which only shrinks. A command that skills call with a second word but that
declares no subcommands can only have its flags checked; declare its
subcommands in `src/cli/subcommands.ts`, or (for a positional argument) list it
in `scripts/skill-drift-undeclared-subcommands.txt`, which also only shrinks.

**Size budget.** A `SKILL.md` over 16 KB needs a row in
`skills/skill-budgets.tsv` and stays under its ceiling; a description stays
under 1 KB. Offset growth with a cut. Put the size before and after in the
commit message (`skills-commit-gate.sh` prints the `Skill-size: <skill>
<before>→<after>` lines). When a skill is more than 10% over its last diet,
give it a diet rather than another paragraph: measure what a typical task
loads, place every fact on its level, cut what the model already knows, and
keep the slim version only if a blinded before/after eval on tasks written
before cutting shows agents do at least as well. Then set its row's
`last_diet_bytes` and lower the ceiling to the new size plus 10%.
`gbrain skillpack health <skill>` applies the same limits to an installed
copy and prints the fix for each finding.

**Verify** by rerunning the case that prompted the change in a fresh session,
plus any test that asserts the skill's text.

The ladder and the diet are adapted from the open-source skill-diet skill (MIT).

## Adding a new engine

See [`docs/ENGINES.md`](docs/ENGINES.md#adding-a-new-engine) for the full guide. In short:

1. Create `src/core/myengine-engine.ts` implementing `BrainEngine`, and add it to
   the engine factory in `src/core/engine-factory.ts`.
2. If it speaks the Postgres dialect, write a dialect adapter implementing
   `SqlExecutor` (`src/core/engine-sql/executor.ts`) next to `dialect-pglite.ts`
   and `dialect-postgres.ts`, and delegate every migrated domain to
   `src/core/engine-sql/<domain>.ts` exactly as the two engines do; the domain
   SQL, the RLS read brands and the forward-reference bootstrap come for free.
   Methods of domains that are not migrated yet are written in the engine.
3. A non-SQL engine implements every method itself.
4. Run the engine-agnostic suites against it (the engine-sql contract tests in
   [docs/TESTING.md](docs/TESTING.md#engine-sql) plus `test/e2e/engine-parity.test.ts`)
   and document it in `docs/`.

The original SQLite engine plan was superseded by PGLite (embedded Postgres 17 via WASM), which uses the same SQL dialect as Postgres and eliminates the need for a separate FTS5/sqlite-vss translation layer. See [`docs/ENGINES.md`](docs/ENGINES.md) for the engine architecture and the rationale.

## CONTRIBUTOR_MODE — turn on the dev loop

gbrain captures retrieval traffic so you can replay real queries against
your code changes before merging. **This is off by default** (production
users get a quiet brain, no surprise data accumulation). Contributors turn
it on with one shell rc line:

```bash
# In ~/.zshrc or ~/.bashrc:
export GBRAIN_CONTRIBUTOR_MODE=1
```

That's it. Every `query` / `search` you (or agents pointed at your dev
brain) run from that shell now writes a row to `eval_candidates`, and the
[replay tool](#running-real-world-eval-benchmarks-touching-retrieval-code)
has data to work against.

What CONTRIBUTOR_MODE actually does:

- Turns on `query`/`search` capture into the local `eval_candidates` table.
  Without it the gate is closed and capture is a no-op.
- That's all. PII scrubbing, retention, and replay are independent.

Resolution order (most explicit wins):

1. `eval.capture: true` in `~/.gbrain/config.json` → on
2. `eval.capture: false` in `~/.gbrain/config.json` → off
3. `GBRAIN_CONTRIBUTOR_MODE=1` → on
4. otherwise → off

Quick check that capture is actually running:

```bash
gbrain query "anything" >/dev/null
psql $DATABASE_URL -c 'SELECT count(*) FROM eval_candidates'
# (or `gbrain doctor` — surfaces silent capture failures cross-process)
```

To disable capture even with the env var set, write
`{"eval": {"capture": false}}` to `~/.gbrain/config.json` — explicit config
beats the env var both directions.

## Running real-world eval benchmarks (touching retrieval code)

If your PR touches retrieval — search ranking, RRF fusion, embeddings,
intent classification, query expansion, source boost, or the `query` /
`search` op handlers — run `gbrain eval replay` against a snapshot of
real traffic before merging. Requires `CONTRIBUTOR_MODE` (above) so you
have captured rows to replay against.

Quick loop:

```bash
gbrain eval export --since 7d > baseline.ndjson    # snapshot before your change
# ... make your change ...
gbrain eval replay --against baseline.ndjson       # diff retrieval, get Jaccard@k
```

Three numbers come back: mean Jaccard@k between captured and current slug
sets, top-1 stability, and mean latency Δ. The replay tool flags the worst
regressions so you can eyeball whether the change is hurting real queries.

Trigger paths (rerun if your diff touches any of these):

- `src/core/search/hybrid.ts` and its stages in `src/core/search/hybrid/`
- `src/core/search/source-boost.ts`, `sql-ranking.ts`
- `src/core/search/query-intent.ts`, `expansion.ts`, `dedup.ts`
- `src/core/embedding.ts`
- `src/core/ops/search.ts` (query / search op handlers)
- `src/core/postgres-engine.ts` / `pglite-engine.ts` (searchKeyword /
  searchVector SQL) and any search SQL under `src/core/engine-sql/`

See [`docs/eval-bench.md`](./docs/eval-bench.md) for the full guide
including CI integration, hand-crafted NDJSON corpora (so a fresh checkout
without captured data can still replay), and cost considerations. The
NDJSON wire format is documented in
[`docs/eval-capture.md`](./docs/eval-capture.md).

For public benchmark coverage on top of replay, `gbrain eval longmemeval
<dataset.jsonl>` runs LongMemEval against gbrain's hybrid
retrieval. One in-memory PGLite per question, runtime-enumerated
`TRUNCATE` between questions, ground-truth scoring via LongMemEval's
published `evaluate_qa.py`. Use it alongside replay when changes affect
retrieval quality on long-context conversational data — replay catches
regressions on YOUR queries, LongMemEval catches them on a public set the
benchmark community already cites. See the "Public benchmarks: LongMemEval"
section in [`docs/eval-bench.md`](./docs/eval-bench.md).

## Shipping

Releases go through the `/ship` skill, never hand-rolled. The full release +
contributor process (CHANGELOG voice, version-locations sync, PR conventions,
community-PR-wave workflow) lives in [`docs/RELEASING.md`](docs/RELEASING.md).
Accepted outside contributions are not merged directly from outside branches:
after our checks, a small fix may be used as written on our own branch and
larger or sensitive changes are rebuilt by us, always verified through our full
test, evaluation, and security checks. Contributor attribution stays attached
via `Contributed by @handle`, `Co-Authored-By:` trailers, and `CHANGELOG.md`
credit, with `master` landings reported separately from prereleases, verified
release attestation, and `stable` promotion.

### gstack repo config (`.gstack/`)

Two committed files tell gstack (1.105.3.0 or later) about gbrain's own gates;
gstack reads both from master, so a branch's edits take effect after it merges.

- `.gstack/pregate.json`: `gstack-pregate run --allow-repo-commands` runs a
  guard when the branch touches its files: the serial-lane manifest test, the
  CLI goldens, `regen:all --check` and the schema-migration order check. A
  failing guard prints its fix line. `sealed` lists eval output that must never
  reach this public repository (run reports, sealed-confirmation and counted
  cell outputs, per-cell `results.jsonl`/`usage.jsonl.gz`);
  `gstack-pregate sealed` refuses a push that adds one. `remote_gate` names
  `scripts/pregate-remote-gate.sh`: on a machine under 8 cores pregate records
  the selected test files as a requires-remote obligation instead of running
  them locally (a hub file such as `src/core/config.ts` selects nearly the
  whole suite). `serial_patterns` (`**/*.serial.test.*` and
  `test/e2e/**/*.test.ts`) makes the local test lane run each matching file in
  its own `bun test` process, since E2E files share one test database and
  process-wide state. `UBI_OWNER=<thread code> gstack-pregate --stage tests --remote
  --spend-cap <usd> --allow-repo-commands` then runs the full Ubicloud gate on
  the working tree and clears the obligation from its
  `PREGATE_REMOTE: tree=… tests=… failed=…` line. On a clean tree whose Test and
  E2E full runs already passed on GitHub, the line comes from those runs and no
  VM starts ([remote-gate reuse](docs/ci-event-parity.md#remote-gate-reuse)).
  `run_profiles` and `remote_gate_runs` let `gstack-pregate clear --run <Test run>
  --run <E2E run>` clear that obligation from a slot's passed full-ci runs of
  the same tree, checked against the inventory `bash scripts/pregate-remote-gate.sh
  --list` prints ([run evidence](docs/ci-event-parity.md#run-evidence-for-gstack-gstack-pregate-clear---run)).
  `ship_lanes_from` maps /ship's unit, serial, slow and E2E lane commands to
  those runs, so /ship carries a lane from full-ci instead of running it again
  ([/ship lanes](docs/ci-event-parity.md#ship-lanes)).
- `.gstack/ship-policy.json`: releases per batch (`changelog_fragments` in
  `changelog.d`, `merge: "direct"`, `restamp_command` and `release_tool` /
  `release_outputs` for the release PR; [how](docs/RELEASING.md#releases-per-batch)),
  the stamp rule (the release stamp files and version patterns) and the
  migration numbering `gstack-pregate regate` and `gstack-tree-receipt` use
  to decide whether a head is the same tree that passed the gate, plus
  `min_gstack_version` (1.105.3.0, the first gstack that reads pregate.json's
  `skippable.dispatch`; an older one refuses with an upgrade fix).
  `review_exclude_paths` (gstack 1.93.33.0 or newer, read from master only)
  keeps docs and generated goldens out of /ship's reviewer diffs, so a large
  wave stays under the reviewers' 2 MB ceiling: `docs/**`,
  `rust/docs/**` (the Rust engine's design docs), `test/fixtures/goldens/**`, and the three PostgreSQL search goldens of the
  Rust store (`english_stem.tsv`, `ts_parse.json` and `tsearch.json` in
  `rust/crates/gbrain-store/tests/fixtures/`, which
  `regen-search-goldens.ts` there checks against PostgreSQL 18.6). Those files stay covered by the privacy, gitleaks and doc
  checks, and every code, test and config line is still reviewed.

### How an outside pull request is handled

Thanks for contributing to GBrain. Before you start, check
[Welcome PRs](#welcome-prs) to see what kinds of reports and proposals help
most. Here is how our stewardship model works, so nothing comes as a surprise.

**Responsiveness is open; the code supply chain is closed.** Issues, minimal
reproductions, failing test cases, and production bug reports are the
highest-leverage ways to improve GBrain, and we triage and reply quickly
(typically within 48 hours). Outside pull requests are warmly welcomed as
high-signal **bug reports, repros, and reference implementations**—not direct
merges.

**Why we work this way.** External branches do not run through our full
verification, evaluation, soak-testing, and security checks, and directly
merging unvetted external branches increases regression and supply-chain risk.
Landing accepted changes on our own branch from trusted `master` lets us
respond rapidly to real user problems while keeping `master` landings verified
(reported separately from prerelease cuts, verified release attestation, and
promotion to `stable`).

**What happens to an outside pull request:**

- **Small fixes may be used as written after our checks:** small means at most
  50 changed lines of ordinary GBrain source, plus the test. We copy the
  reviewed lines onto our own branch, name the author, and run our own tests.
  The pull request itself is still closed, not merged.
- **Larger or sensitive changes are rebuilt by us:** anything larger than that—and
  any change touching sign-in and access, release and CI, dependencies, build
  and package settings, install and update code, scripts, files that instruct
  agents, generated or binary files, or anything that starts a program, contacts
  a network, reads keys, or decodes hidden text—is rebuilt on current `master`
  through our full test, evaluation, and security checks with full credit. We do
  not execute or directly merge outside branches, and we do not promise a fixed
  external-PR merge SLA.
- **Honest release status:** when a verified fix lands on `master`, we report it
  as merged on `master` (separate from prerelease cuts, verified release
  attestation, and promotion to `stable`).

**How you are credited.** Every pull request lands on `master` as one squashed
commit. When your report or reference implementation drives a change, the
verified commit includes `Contributed by @handle` and a `Co-Authored-By:`
trailer with your name, our PR lists yours on a `Supersedes #N` line (which
closes your PR with a thank-you comment linking the verified commit), and every
accepted contribution is credited in `CHANGELOG.md`. For outside PRs, **"closed,
not merged" is the normal happy outcome**—it means your contribution landed on
our own verified branch, not that your work was turned down. When we do not take
a change, we close the PR with a short note explaining why and what would change
our answer.

**Before you file a bug or send a fix:** follow
[Reporting and fixing GBrain bugs with a coding agent](docs/guides/reporting-bugs-with-an-agent.md)
(give that page to your agent before it searches for bugs or writes a fix). In
addition to what that guide asks for, include:

- **Version and environment:** the version where you saw the problem
  (`gbrain version`), OS, Bun version, and database engine (PGLite or
  Postgres).
- **Privacy placeholders:** never include real personal contact details,
  credentials, private emails, or proprietary company or fund names in repros,
  tests, fixtures, or docs—use generic placeholders such as `alice-example`,
  `acme-example`, or `fund-a`.

GitHub allows each person without write access at most 20 open pull requests,
drafts included; issues don't count.

Official project replies come from repository maintainers or automated GitHub
Apps installed on `garrytan/gbrain` (such as `github-actions[bot]` for workflow
comments); a comment from any unrelated third-party account claiming to triage
issues or pull requests does not speak for GBrain. Every outside issue gets a prompt
first reply (typically within 48 hours). A bug report we cannot reproduce gets
a follow-up question after 60 days, and is closed two weeks later if nobody
answers.

To browse what the community has reported without automated CI issues, use the
[community issues](https://github.com/garrytan/gbrain/issues?q=is%3Aissue%20is%3Aopen%20-label%3Aagent-filed)
search (it hides issues carrying the `agent-filed` label added by automated
checks). Issues labelled
[`community-open`](https://github.com/garrytan/gbrain/issues?q=is%3Aissue%20is%3Aopen%20label%3Acommunity-open)
highlight areas where a repro, failing test, or reference implementation is
especially helpful.

The **Fix-wave gate** check runs on every PR into `master`. It fails every PR
whose head branch is not in `garrytan/gbrain` itself and posts a welcome
comment explaining this process when the PR opens. A red gate on an outside PR
is expected by design and is not a negative judgment of the work. Branches
pushed directly to `garrytan/gbrain` by maintainers pass.

Because outside contributions land on our own verified branch on `master` rather
than by merging a fork directly, the Fix-wave gate stays red on outside pull
requests by design and does not indicate a rejected contribution. Once the
verified fix lands on `master`, we credit you and close the pull request with a
link to the landed commit. Process and settings:
[docs/RELEASING.md](docs/RELEASING.md#fix-wave-gate).

## Welcome PRs

Issues with a minimal reproduction, failing test case, or production failure
report are always the fastest way to help. External pull requests are warmly
welcomed as reference implementations, repros, and design proposals—see
[How an outside pull request is handled](#how-an-outside-pull-request-is-handled)
for how accepted fixes are copied or rebuilt, verified, and credited.

We use two labels to make scoping clear at a glance:

| Label | Means |
|---|---|
| `community-open` | A repro, failing test, documentation fix, or reference implementation is especially welcome here. |
| `internal-core` | Touches security, storage engines, migrations, or build/release infrastructure: start with an issue and repro before writing code. |

### High-leverage contribution areas

- **Bug reports with minimal repros and failing tests**: concrete failure cases
  on current `master` anywhere in GBrain.
- **Documentation and guides**: README, `docs/`, examples, install steps, and
  agent-loaded Markdown (`skills/`, `AGENTS.md`, `CLAUDE.md`, prompts). Clear
  typo reports, broken links, doc improvements, and reference PRs are warmly
  welcomed; accepted changes land on our own verified branch (files that
  instruct agents are always rebuilt) with full attribution.
- **CLI ergonomics and error messages**: clearer output, `--help` text, and
  actionable errors with before-and-after examples.
- **Importers, exporters, collectors, and enrichment adapters**: reference
  implementations and proposals for new ways to bring data in or send it out.
- **Docker and deployment recipes**: Compose files and self-hosting guides, for
  example for self-hosted Postgres.
- **Localization, CJK, and Unicode edge cases**: concrete inputs where text is
  split, matched, sorted, or rendered incorrectly.

### Issue first: core and security-sensitive areas

Changes in these areas affect security, stored data, or how GBrain is built and
released. Open an issue with the problem, a repro, or a short design proposal
before writing code; if we accept it, we implement and verify it on current
`master` and credit you in full.

- **Rust engines and storage engines**: the legacy experimental Node-API
  addon (`rust/`, `src/core/rust-engine/` — see [`rust/README.md`](rust/README.md)),
  the active standalone pure-Rust engine (`rust-next/` — see
  [`rust-next/README.md`](rust-next/README.md)), and new database engine
  implementations. PostgreSQL and PGLite remain the supported production
  engines, and the PostgreSQL Rust accelerator direction is shelved; read the
  [Rust engine roadmap](docs/architecture/rust-roadmap.md) before proposing
  storage-engine changes.
- **Auth and trust boundaries**: OAuth and tokens, remote MCP callers, and
  anything that changes who can read or write what. We take
  [no page labels or reader limits beyond the one private mark](#should-this-exist).
- **Schema migrations** and anything that rewrites stored data on upgrade.
- **CI, release, and install**: `.github/`, `.gstack/`, release and install
  scripts, dependencies, and lockfiles.
- **Large or cross-cutting changes**: new architecture, multi-module refactors,
  or changes spanning hundreds of lines. Performance proposals should also
  start with an issue and a reproducible benchmark.
