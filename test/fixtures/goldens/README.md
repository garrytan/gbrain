# W0 goldens (refactor wave 1)

Outputs captured on master (`f8d1e3936`, v0.60.11.0) that the wave-1 refactor must
reproduce byte for byte. Each file is written by `test/helpers/golden.ts` as
`{ "normalizer": <name>, "golden": <normalized value> }` with sorted object keys.

- Compare: run the owning test normally (`bun test <file>`).
- Regenerate (deliberate, reviewer-visible): `GBRAIN_TEST_UPDATE_GOLDENS=1 bun test <file>`.
  A regenerated golden needs a reason in the PR body; a refactor commit never
  regenerates one.
- Every golden names its normalizer. Each normalizer was proven by capturing the
  golden twice and diffing to empty (`expectNormalizerStable`, or the manual
  double-capture receipt recorded in the owning test's header).

## Postgres SQL goldens (EO8 / EO4 / EO9)

- `sql-text/<domain>.json` (`test/engine-sql-sql-text.test.ts`): per PostgresEngine
  method and option variant in the 12 W1 domains, the ordered trace captured by the
  recording fake (`test/helpers/fake-postgres-sql.ts`, which renders with postgres.js's
  vendored `stringify`, so text is wire-exact). A W1 conversion must reproduce each
  entry byte for byte after `sql-text-v1` (`test/helpers/sql-text-normalizer.ts`):
  `textSha256` = exact text with `$N` renumbered by occurrence, `sql` = the same
  text whitespace-collapsed (readable diff), `params` = shape per placeholder
  occurrence, `lane` and `event` = pool / tx / savepoint / reserved and begin/commit.
- `sql-text/_driver.json`: tagged vs `unsafe`, param count and `unsafe()` options per
  statement. This is the only SQL golden an EO2 conversion (tagged -> `runUnsafe`)
  may regenerate, and only for the converted statements.
- `sql-text/_classification.json`: every PostgresEngine prototype member -> domain or
  out-of-scope bucket.
- `rls-scope-inventory.json` (`test/postgres-rls-scope-inventory.test.ts`): AST
  `withScopedReadTransaction` call sites (22 in 21 methods) plus runtime scoping per
  case with `GBRAIN_RLS_SCOPE_BINDING` on and off.
- `postgres-engine-gauge/*.json` (`test/postgres-engine-gauge-golden.test.ts`):
  checkoutGauge snapshots over a fixed in-flight op sequence, and gauge acquires per
  W1 domain case.

## Doctor and hybrid goldens (EO11 / T-G10 / A13)

- `doctor/registry-build-checks.json`, `doctor/registry-report-remote.json`
  (`test/doctor-registry-golden.test.ts`, `doctor-registry-v1`): ordered check names +
  categories reachable from `buildChecks` / `doctorReportRemote`, extracted by AST
  (`test/helpers/doctor-registry-ast.ts`), plus `early_returns_after`. The same test
  cross-checks that every runtime doctor golden below emits registry names in registry
  order.
- `doctor/json-*.json` (`test/doctor-json-golden.test.ts`, `doctor-json-v1`; Postgres:
  `test/e2e/doctor-json-golden.test.ts`, `doctor-json-pg-v1`): real `gbrain doctor --json`
  CLI children in a hermetic temp home (`test/helpers/doctor-json-golden.ts`: fixture
  skills dir, reduced PATH, keyless, `fetch` refused and logged by
  `test/helpers/no-network-preload.ts`). Variants: PGLite fresh / `--fast` / degraded
  embedding config, no config, unreachable Postgres (+`--fast`), fresh Postgres in a
  scratch database. The `schema_version` message carries `<latest>` for the migration
  registry maximum (as the package version is `<version>`), so a migration renumber does
  not regenerate these files; `expectSchemaLatestMatchesRegistry` asserts the raw report
  names the registry maximum (`test/doctor-json-golden-latest.test.ts` pins both).
  Receipt-storage `used_bytes` is `<volatile>`, and the message's `holds N reserved bytes`
  becomes `holds <reserved-bytes> reserved bytes`: receipts contain temp-home paths, so
  their byte count varies with the host's temp-directory path length.
  stderr lines are kept, except the read heartbeat's `still reading ... (N s so far)`
  lines and the human doctor's timed `[doctor.db_checks]` progress lines (a check name,
  or a long scan's note ending in `…`), which only a slow runner prints.
- `doctor/early-stop-*.json` (`test/doctor-early-stop-golden.serial.test.ts`,
  `doctor-checks-v1`): `buildChecks` null-engine, `--fast`, connect-error and
  getStats-failure early stops.
- `hybrid/ranked-results.json` (`test/hybrid-golden.test.ts`, `hybrid-ranked-v1`,
  identity): exact `(source, slug, page id, chunk id, chunk index, score)` for 8 queries
  through `hybridSearch` and `hybridSearchCached` cold + warm, hash stub embedder via
  `queryEmbedFn`, pinned clock.

## Jobs handler registry (A15)

- `jobs/handler-registry.json` (`test/jobs-handler-registry-golden.test.ts`,
  `jobs-handler-registry-v1`, identity): every job name `registerBuiltinHandlers`
  registers, in registration order, captured with a recording worker. The same
  test checks a real `MinionWorker.registeredNames` and the supervisor's
  `deriveHandlerNames` probe (dynamic import of `src/commands/jobs.ts`) against it.

## Migrations, routes, exports (A11 / TE1 / O13)

- `migrations/records.json` (`test/migrations-golden.test.ts`, `migrations-record-v1`):
  all MIGRATIONS entries in array order (the runner sorts by version), gaps 17-19 and
  100, name, exact `sql` / `sqlFor` hashes, `transaction`, `idempotent`, handler /
  verify presence, and sha256 of the normalized AST source of handler / verify bodies
  and the helpers they reference (`test/helpers/migration-records.ts`, tokens from
  `scripts/lib/normalize-tokens.ts`; never `Function.toString()`). Records are located
  by shape across `src/core/migrate.ts` and `src/core/schema-migrations/**`, helpers
  keyed by name, so the W3 split must reproduce the file unchanged.
- `serve-http/routes.json` (`test/serve-http-route-golden.test.ts`,
  `serve-http-routes-v1`): the ordered Express registration stack from `runServeHttp`
  by AST, following mount functions that receive the app.
- `serve-http/routes-runtime.json` (`test/serve-http-route-runtime-golden.test.ts`,
  `serve-http-routes-runtime-v1`): the Express 5 `app.router.stack` of an app built
  by `buildServeHttpApp` on in-memory PGLite (default and `--enable-dcr`), with the
  SDK auth router's nested routes and `#<n>` ordinals for handler objects shared
  across routes. Captured at the move-only extraction commit; the same test proves
  it describes the registrations in `serve-http/routes.json`.
- `exports/runtime.json`, `exports/types.json`, `exports/error-codes.json`
  (`test/export-surface-golden.test.ts`, `export-runtime-v1` / `export-types-v2` /
  `error-codes-v1`): runtime export names per package.json subpath, engine
  prototype-chain methods, a checker-printed type surface, and every registered
  error code. The type surface prints the `RegistryCode` union as its alias name;
  `exports/error-codes.json` pins its members sorted, one per line, so registering
  a code in `src/core/error-registry.ts` adds one line there and two PRs that each
  add a code do not conflict.
  `test/fixtures/export-consumer/consumer.ts` imports every subpath by package name
  and is typechecked by `bun run typecheck`.

## CLI goldens (A16b / EO5 / EO13)

- `cli/*.json` (`test/cli-goldens.test.ts`, `test/cli-dispatch-phase.test.ts`,
  `test/cli-thin-client-refusal-matrix.test.ts`, `test/cli-engine-free-db-down.test.ts`):
  `--help` / `--version` / `--tools-json` / unknown command, membership sets and alias
  table, per-command dispatch phase and thin-client mode (AST,
  `test/helpers/cli-dispatch-extract.ts`), literal command imports, the thin-client
  refusal matrix for every `handleCliOnly` case, and engine-free commands against an
  unreachable database. Normalizers in `test/helpers/cli-golden-normalize.ts`.

## Schema catalog and upgrade replay (E4 / EO3 / EO12)

- `catalog/*.json` (`test/schema-catalog-golden.test.ts`,
  `test/e2e/schema-catalog-golden.test.ts`, `schema-catalog-lines-v1`): catalog-level
  snapshots (`snapshotCatalog` in `test/helpers/schema-diff.ts`) at three configs on
  PGLite engine init, the PGLite blob without migrations, Postgres engine init and
  Postgres `db.initSchema()`.
- `pglite-upgrade-replay/` (`test/pglite-upgrade-replay.test.ts`): a master-built
  PGLite brain (`brain.tar.gz` + `MANIFEST.json`, rebuilt only on master with
  `bun scripts/build-pglite-upgrade-fixture.ts`), its post-boot catalog, and the
  objects a repeat boot recreates.
- `doctor/hot-checks-{pglite,postgres}-json.json` (`test/doctor-hot-checks-golden.test.ts`,
  `test/e2e/doctor-hot-checks-golden.test.ts`): full `doctor --json` on the hot-check
  fixture. The fence trend's calendar day is pinned, never dropped: PGLite runs every
  CLI process on one clock that starts on the capture day (`makeDoctorHome({ clock })`,
  `test/helpers/fixed-clock-preload.ts`); Postgres, whose server stamps its own times,
  stores `fence_integrity.details.trend[].by_day[].day` as `<sync-day>` only after
  `stampSyncDay` checks it equals the day the fixture's sync stamped (one of the days
  read around the sync). Regenerating writes the marker again.

## Setup migration ledger

- `setup/fresh-setup-migration-ledger.json` (`test/setup-migrations.test.ts`, `setup-migration-ledger-v1`):
  the files a fresh `gbrain setup claude-code` leaves in `migrations/` (`completed.jsonl`,
  `pending-host-work.jsonl`, `v0.22.4-audit.json`), line by line, with timestamps, the temp
  home, the brain id and the release stamp scrubbed. Captured on master `95b1ad61c`
  (v0.60.220.0) before the setup migration child shared one PGLite engine across
  migrations, and captured twice to prove the normalizer stable. A new setup migration or
  a changed phase detail regenerates it.
