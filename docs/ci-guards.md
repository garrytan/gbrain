# CI guards

The guard registry, its self-test and the source guards it runs. Moved out of [TESTING.md](TESTING.md#guard-registry-and-self-test) to keep that file under its size cap.

## Guard registry and self-test

The privacy and test-isolation guards use `scripts/lib/guard-candidates.sh` to
scan fresh file contents in bounded batches before applying their detailed
per-file rules. They do not cache passing results. Candidate scanner failures
fail the guard, and matching files retain the same allowlists and diagnostics.

`scripts/guards-manifest.tsv` is THE single registry of `scripts/check-*`
guards, each classified `scanner` (greps/parses repo sources —
must eventually carry fixtures), `buildfresh`, or `repostate` (build/freshness
guards are exempt-with-reason, not fixture-tested).
`scripts/guard-self-test.sh` (`bun run check:guard-self-test`, wired into
`bun run verify`) proves every `selftest=yes` scanner CAN fail: it runs each
one against known-bad (must exit non-zero) and known-good (must pass) fixture
trees under `test/fixtures/guards/<guard>/{bad,good}/` via the
`GBRAIN_GUARD_ROOT` env seam (each guard-and-fixture pair is its own job, 4
at a time, `GUARD_SELF_TEST_JOBS` overrides; results print in manifest order; the whole pass must finish inside
its 30 s budget), and enforces manifest completeness — a new
`scripts/check-*` script that isn't registered in the manifest fails the
build. A guard whose pattern rots into a permanently-green no-op fails CI
instead of masquerading as coverage.

A guard may carry extra known-bad trees named `bad-<variant>/`; each one must
fail on its own. Refactor wave 1 adds one inside each split module location for
every scanner that names a split file, listed in
[`internal/docs/designs/refactor-wave-1/path-consumers.md`](../internal/docs/designs/refactor-wave-1/path-consumers.md).

### Layering guard

`scripts/check-layering.ts` (`bun run check:layering`, in `bun run verify`)
parses every file under `src/core/engine-sql/`, `src/core/schema-migrations/`
and `src/core/persistence/` and fails on any import, type-only included, of an
engine façade (`pglite-engine.ts`, `postgres-engine.ts`, `engine-factory.ts`)
from engine-sql, of `src/core/migrate.ts` from schema-migrations, or of
`src/core/ai/gateway.ts` from persistence. The first two directories are loaded
by the engines and by `migrate.ts`, so an import back up is an ESM cycle that
can fail with a temporal-dead-zone error at module load. Take the executor as a
parameter and import types from `src/core/engine.ts`; migration helpers live in
`schema-migrations/helpers.ts` and the `Migration` type in
`schema-migrations/types.ts`; persistence embeds via `src/core/embedding.ts`.

### Write-path model guards

`scripts/check-ai-sdk-importers.ts` (in `bun run verify`) fails when a file
outside `scripts/ai-sdk-importers.allowlist` imports a provider SDK (`ai`,
`@ai-sdk/*`, `@anthropic-ai/sdk`, `openai`) as a value, so every model call
goes through `invokeAI`. Each mutating op has a write-inference class
(`src/core/ops/write-inference.ts`). `test/write-path-zero-llm.serial.test.ts`
asserts no generative call before commit and only attributed facts extraction
after it; `test/write-path-no-egress.serial.test.ts`: keyless CLI writes open
no connection. Helper: `test/helpers/ai-tripwire.ts`.

### Durable-flush guard

`scripts/check-durable-flush.ts` (`bun run check:durable-flush`, in
`bun run verify`) fails on an `fsyncSync(fd)` anywhere in `src/` outside
`src/core/fs-durable.ts` whose `fd` is assigned from a read-only `openSync`
(flags omitted, a flag string without `w`/`a`/`+`, or `O_RDONLY` without
`O_WRONLY`/`O_RDWR`), file or directory, and on one whose flags it cannot
read: Windows refuses fsync on a read-only handle and has no directory flush
(EPERM; #5595, #5475). Fix: fsync the descriptor you wrote through before
closing it (`fchmodSync(fd)` first for its final mode), or call `flushFile` /
`flushDirectory(path, { bestEffort? })` from `src/core/fs-durable.ts`. A file
that cannot migrate yet goes in the guard's `ALLOWLIST` with a reason; a stale
entry fails. Fixtures: `test/fixtures/guards/check-durable-flush.ts/`. The
#5595/#5475 regressions run natively on the `windows-latest` row of the
test.yml `security-regressions` job; `test/helpers/win32-flush-semantics.ts`
makes them discriminate on POSIX.

### Windows hidden-console guard

`scripts/check-windows-hide.ts` (`bun run check:windows-hide`, in `verify`;
#4992): a runtime `child_process` import or `Bun.spawn*` in `src/` outside
`src/core/spawn.ts` fails unless the file is in `NOT_YET_MIGRATED` (a ratchet;
a stale entry fails); `windowsHide: false` needs an `ALLOWLIST` reason.
`test/windows-hidden-console.test.ts` is the native proof on the same row.

### Engine-sql ratchet

`scripts/check-engine-sql-ratchet.ts` (`bun run check:engine-sql-ratchet`, in
`bun run verify`) keeps each storage domain's SQL in one place,
`src/core/engine-sql/<domain>.ts`, by stopping SQL from growing back into the
engines. It parses `src/core/pglite-engine.ts`, `src/core/postgres-engine.ts`
and every file under `src/core/pglite-engine/` and `src/core/postgres-engine/`,
and names each class member (`PostgresEngine.getPage`), top-level function and
top-level variable (`insertFact`). A unit is SQL-bearing when the literal text
of a string, template, tagged template or `+` chain inside it has SQL
structure: `SELECT ... FROM <x>`, `SELECT <fn>(`, `INSERT INTO <x>`,
`UPDATE <x> [alias] SET`, `DELETE FROM <x>`, `WITH <x> AS (`,
`CREATE|ALTER|DROP <object kind>`, `TRUNCATE <x>`, `SET LOCAL <x>`,
`ON CONFLICT`, `WHERE ... ORDER BY|GROUP BY|LIMIT`, or a `$<n>::type` cast.
Comments and identifiers never count. Keywords match in upper or lower case
but never Title Case, and a lowercase match also needs a second SQL signal
(`where`, `returning`, `$1`, `::`, `;`, `*` and similar), so "Select a file"
or "could not delete from cache" is not SQL.

`scripts/engine-sql-baseline.tsv` lists `migrated<TAB><domain>` rows (the
domain's module must exist under `src/core/engine-sql/`) and
`method<TAB><path><TAB><QualifiedName>` rows for the SQL-bearing members that
remain. Rows only shrink. The guard fails on:

- a new SQL-bearing member with no row: move the SQL into
  `src/core/engine-sql/<domain>.ts` and delegate, or mark the declaration (on
  its line or the line above) with `// engine-sql-ok: <reason>`; an empty
  reason fails;
- a stale row, whose member is gone, no longer SQL-bearing or now marked:
  delete it, or run `bun scripts/check-engine-sql-ratchet.ts --prune`, which
  drops stale and duplicate rows and never adds one;
- a duplicate or malformed row, or a `migrated` row with no module.

When a domain moves, delete its members' rows and add its `migrated` row in
the same commit.

### Engine raw-SQL ratchet

`scripts/check-engine-raw-sql-ratchet.ts` (`bun run check:engine-raw-sql-ratchet`,
in `bun run verify`) keeps raw SQL outside the engines from growing while it
moves behind typed engine methods (D6 in `docs/designs/RUST_ENGINE.md`, "Track 2
rules"). It parses every `.ts` file under `src/` except the engines
(`src/core/engine.ts`, `src/core/pglite-engine.ts`, `src/core/postgres-engine.ts`,
`src/core/pglite-engine/`, `src/core/postgres-engine/` and
`src/core/engine-sql/`) and counts, per file:

- `execute_raw`: calls named `executeRaw`, `executeRawDirect` or
  `executeRawJsonb`, whatever the receiver (the engine, a transaction, a helper
  that takes `Pick<BrainEngine, 'executeRaw'>`, an executor), with a dot or a
  literal bracket (`e['executeRaw'](...)`);
- `sql_template`: tagged templates whose literal text has SQL structure;
- `driver_call`: `.unsafe(...)`, and `.query(...)` or `.exec(...)` with an
  argument whose literal text has SQL structure.

SQL structure is the engine-sql ratchet's test, so comments and prose never
count. A SQL string held in a variable and passed to `.query(v)` is not seen.

`scripts/engine-raw-sql-baseline.tsv` holds `path<TAB>metric<TAB>count` rows,
with an optional fourth `note` column, generated from the tree (`--print`). A
higher count or a file with no row fails, and so does a lower count until its
row is lowered (`bun scripts/check-engine-raw-sql-ratchet.ts --prune` lowers
stale rows, keeps their notes and never raises one). Instead of a new site,
call a typed engine method, or add one with its SQL in
`src/core/engine-sql/<domain>.ts` (CONTRIBUTING.md "Storage method"). When a
fix must add a site before its area is converted, raise the row (or add it) in
the same PR and write the reason in the note column, as
`scripts/module-size-limits.tsv` does; a reviewer sees the baseline change. A
moved or split file carries its rows with it in the same PR.

### Engine-kind branches

`scripts/check-engine-kind-branches.ts` (`bun run check:engine-kind-branches`,
in `bun run verify`) counts two-way engine branches per file over the same
files: `kind_compare` (`x === 'pglite'`, `x !== 'postgres'`, either side,
where `x` ends in `kind`, `engineKind`, `engine_kind` or `engine`) and
`kind_case` (`case 'pglite':` in a switch over such `x`). A third engine must
not fall silently into one of these branches, so new code asks a capability
question or switches over every engine kind with a `default` clause whose
first statement hands the switched value to a `never` check
(`const unreachable: never = kind;`, `kind satisfies never;`,
`assertNever(kind);`, or `return` / `throw assertNever(kind);`). Such an
exhaustive switch never counts: a third engine fails typecheck there instead.
A check after other statements, inside a nested function, on a shadowing name
or through a cast (`kind as never`) does not exempt a switch. Baseline
`scripts/engine-kind-branches-baseline.tsv`, same rules as above.

### Rust raw reads

`scripts/check-rust-raw-reads.ts` (`bun run check:rust-raw-reads`, in `bun run
verify`) keeps new raw SQL off the paths a Rust brain runs. A Rust brain refuses
every raw-SQL entry point with `engine_capability_missing` (`raw_sql`), so a
`gbrain sources add`, a get, a search or a query that reads through one fails
there. The raw-SQL ratchet above accepts a raised row with any note and so
cannot stop that. This guard parses the Rust-served surface (`src/core/ops/`,
`src/core/search/`, `src/core/operations.ts`, `src/mcp/`, the
`src/commands/{sources,sync,import,search,query,get,serve,init}*.ts` files and the
`src/core/{page,sync,import,duplicate-import,source,search}*.ts` files, plus
`src/core/page-state/projection-status.ts`, the projection-status cache a stdio
serve starts; never the engine files the raw-SQL ratchet skips) and fails on every call to a raw entry
point: `executeRaw`, `executeRawDirect`, `executeRawJsonb`, `scopedRawRead`, and
each member the Rust member table (`src/core/rust-engine/members/`) classes
`raw_sql`. Imports are not followed, because nearly every module is reachable
from every command; the surface list is the boundary, and a new directory on a
Rust-served path is added to `SURFACE` in the script.

A call passes when its enclosing named function either

- names a capability test (`servesRawSql`, `requireRawSql`, `lacksRawSql`,
  `hasCapability`, the string `'raw_sql'`) in its code. The guard strips comments
  first and matches on what is left, so a comment that names one (a TODO, a note
  that the caller checks) guards nothing; strings and templates stay. A rethrow
  of the refusal (`rethrowCapabilityRefusal`) is not a test, because it hands the
  refusal to the user. Or
- has an engine-kind test that covers the call: `engine.kind`,
  `ctx.engine.kind`, `this.engine.kind` or a variable set from one of them,
  compared with `'postgres'`, `'pglite'` or `'rust'`, where the call is in the
  branch a Rust brain does not take (the `if` or `?:` arm, the right side of a
  `&&` or `||`) or an earlier `if` returns or throws for a Rust brain. Any other
  `.kind` (`config.kind === 'string'`, `ref.kind`), a kind compared with another
  literal, a test that follows the call, and a test a Rust brain passes
  through guard nothing, or
- tests that a typed Rust member is present (`if (engine.readFoo)`,
  `typeof engine.readFoo === 'function'`, `engine.readFoo?.()`) and so reaches the
  raw call only on an engine without it.

The same comment stripping applies to the line a `refusal-handled` or `sql-only`
row cites: a comment that mentions a catch or a capability test does not hold the
claim. Fixtures: `bad-kind-lookalike` and `good-kind-guards` for the engine-kind
rule, `bad-capability-comment`, `bad-cite-comment` and `good-capability-code` for
comment stripping.

Known limits, named so nobody reads the guard as stronger than it is:

- The capability words still exempt the whole function by presence, not by
  position: a `lacksRawSql(engine)` call that sits after the raw call, or on
  another path, still exempts it. Only the engine-kind test is judged by where it
  sits.
- `switch (engine.kind)` is not recognized as a guard; a function that guards
  with one needs a baseline row.
- The engine-kind analysis is syntactic (an `if`, a `?:` or a `&&`/`||` that
  Rust does not take, or an earlier return or throw in an enclosing block), not
  full dominance analysis. A guard split across helpers, loops or a `try` that
  catches its own throw is not followed.

A call also passes when `scripts/rust-raw-reads-baseline.tsv` holds a row for it:
`path`, `function`, `callee`, `count`, `kind`, `c1`, `user_visible`, `reason`
(eight tab columns). The kind says what the reason claims: `refusal-handled` and
`sql-only` cite `src/file.ts:LINE` and the guard checks that line holds a
capability test, a catch or an engine-kind test; `refuse-ok` says why a Rust
brain may refuse; `known-gap` names a path a Rust brain should serve and cannot
yet, and leaves with the typed member that serves it. A row with a placeholder or
empty reason fails, and so does a row whose call is gone or fewer.

A `known-gap` reason names the refusal the user sees: the typed
`engine_capability_missing` with reason `raw_sql`, exit 1. Where a caller turns
it into something else (a rethrow with another message, a catch that returns
nothing or a partial answer, an HTTP 500), the reason says so, so the row never
claims a clean refusal it does not give.

Two flags say how much a row matters. `c1` (`yes` or `no`) is `yes` when the C1
fresh-init path reaches the call: `gbrain init --rust`, then import, search,
query, get, remember and recall, over the CLI and over MCP stdio serve, with no
hand-edited config and the default single source. Decide it by tracing the real
call path, not by the name of the command. A `c1=yes` reason cites the chain as
`src/file.ts:LINE` (the guard requires one). A call reached only under another
config is `c1=no`, and the reason names that config. `user_visible` (`yes` or
`no`) is `yes` when a non-managed brain reaches the call through a normal user
command or agent operation, and `no` for operator-only, maintenance, webhook,
metrics, schema-migration, doctor-only, repair-only and unreachable-on-Rust
paths. The guard fails on a flag other than `yes` or `no` and on a row without
eight columns.

The fix for a new call is a typed `BrainEngine` member (SQL in
`src/core/engine-sql/<domain>.ts`, Rust arm in
`src/core/rust-engine/store-members/`), not a row.
`test/rust-raw-read-refusal.serial.test.ts` runs `gbrain sources set-trust` on a
fresh Rust brain and asserts the exit code and the JSON error of the refusal a
`known-gap` row promises. `--print` lists the sites.

### Silent read-catches

`scripts/check-silent-read-catches.ts` (`bun run check:silent-read-catches`, in
`bun run verify`) counts, per file and enclosing function over `src/**/*.ts`,
the catches that turn a failed read into an empty answer: `catch_empty` (a
`catch` around a read whose handler is empty, or returns, assigns or pushes
`[]`, `{}`, `null`, `undefined`, `0`, `false`, `'ok'`, `{ status: 'ok' }`,
`new Map()`, `new Set()` or a local initialized to one of those before the
`try`) and `promise_catch_empty` (the same for `.catch(() => [])` and
`.catch(() => {})`). A read is a call on an engine or database receiver
(`engine`, `tx`, `exec`, `db`, `sql`, `store`, ...) or a read-verb name
(`get`, `list`, `load`, `read`, `find`, ...), minus the named write-only
methods in `WRITE_ONLY_METHODS` (`setConfig`, `putPage`, ...; one list, one
reason per entry, never a name prefix). A leading `rethrowCapabilityRefusal(err)`
(or an inline `.catch(err => rethrowCapabilityRefusal(err))`) does not exempt a site. The user then hears "nothing found" or "healthy" when
the truth is "I could not look", and the Rust engine copies that answer. The
header of the script lists the shapes it does not count.

A third metric, `promise_catch_raw_closure`, counts the `.catch(fn)` that
answers empty on a call to a local function with no read-verb name whose body
runs raw SQL (`executeRaw`, `executeRawDirect`, `executeRawJsonb`,
`scopedRawRead`), as in `refresh().catch(() => undefined)`. The two metrics
above do not look through the call, so a Rust brain's refusal of that read was
hidden. It was baselined once, at 15 rows; its rows only shrink.

A fourth metric, `capability_refusal_swallowed` (rule in
`scripts/capability-refusal-rule.ts`), counts a catch around a raw-SQL engine
call (`executeRaw`, `executeRawDirect`, `executeRawJsonb`, including the bare
`executeRawJsonb(engine, ...)` helper and a call inside a callback the try
awaits) whose handler can fall back before it lets a capability refusal
through. A Rust brain refuses untyped SQL by name
(`engine_capability_missing`); such a catch turns that refusal into a quiet
default. Fix: make `rethrowCapabilityRefusal(err)` the handler's first
statement, or `if (isEngineCapabilityRefusal(err)) throw err`; where the
fallback is right on every engine, write `// capability-refusal-ok: <reason>`.
Engine implementation files (the engines, `engine-sql/`, migrations) are out of
scope, because Rust never runs them. The rule sees `try`/`catch` and
`.catch(fn)` with an inline function; a `.then(ok, onError)` second argument, a
named `.catch(handler)` and a promise held in a variable before `.catch` are
not counted.

A new site fails with the file, function and fix. The three fixes:

1. Return a typed degraded marker (`DegradedStageEntry`,
   `src/core/search/hybrid/degraded.ts`), never the empty value, after
   `rethrowCapabilityRefusal(err)`.
2. In a doctor check, use `checkError(name, what, err)` (warn plus health
   unknown), not `status: 'ok'`.
3. Where an empty answer is truly right (a pre-migration "relation does not
   exist"), catch only that error and write `// silent-read-ok: <reason>` on
   the catch line or the line above (`/* silent-read-ok: <reason> */` works too; the reason is only the text inside the
   comment, never the code after it). An empty reason fails.

Baseline `scripts/silent-read-catches-baseline.tsv`: rows
`path#function<TAB>metric<TAB>count[<TAB>note]`, generated from the tree
(`--print`; `--list` shows every site with its line). Class methods are
`Class.method`, a nested function `outer>inner`, an anonymous callback
`outer<anon@N>`, with N the order among all anonymous functions under `outer`
(adding or removing an earlier one renumbers the rest: one stale row and one
rise for unchanged code, fixed by renaming those rows in place, never by
re-printing the whole file), code outside a function `<module>`. Counts only
fall: a rise or a stale row fails, and `--prune` lowers stale rows. The note
column names the behavior-audit finding that a fix deletes the row for.

**Adding a rule.** Rules are one exported list, `SILENT_READ_RULES` in
`scripts/silent-read-rules.ts`: `{ name, metric, matcher }` (plus an optional
`okMarker` and a one-line `fix` the guard prints when the count rises). A rule
may live in its own file and be added as one entry, as the capability-refusal
rule is. The matcher receives the catch node, the try block or `.catch`
receiver, the handler statements, the enclosing function and the error name,
and returns true for a violation. Add one entry, its fixtures (a
`bad-<rule>/` tree and a case in `good/` under
`test/fixtures/guards/check-silent-read-catches.ts/`, and cases in
`test/scripts/silent-read-catches.test.ts`), then generate its baseline rows
with `bun scripts/check-silent-read-catches.ts --print`, keeping the rows of
the new metric. The scanner, the baseline format and the manifest row do not
change; rows are keyed by metric, so rules never share counts.

### Page body readers

`bun run check:page-body-readers` (in verify): every site that reads or writes
a page body as one string has a row in `scripts/page-body-readers-baseline.tsv`
naming what it must become; rows only shrink. Rules: the script's header.

### Remote flag reads

`bun run check:remote-flag-reads` (in verify, next to
`check:remote-privacy-reads`): every caller-flag read in `src/` and `plugins/`,
in code and in comments, has a row in `scripts/remote-flag-reads-baseline.tsv`
(`path`, unit, count, class, note; byte-sorted, no line numbers). A read is
`ctx.remote`, `ctx?.remote`, `opts.remote`, a compared `remote ===` /
`remote !==` (or written the other way round: `false === c.remote`), a destructured `{ remote }` binding (also a computed
`{ ['remote']: r }` key and an assignment target `({ remote } = ctx)`),
`ctx['remote']`, `.remote` on a parameter or variable typed as an operation
context (OperationContext, ForwardedOperationContext, an alias or extension of
one, including `interface P extends OperationContext`) or on an op `handler`'s first parameter, or `isRemoteCaller(` and
`isRemoteCaller` under another name (an import or export alias, a destructured
or assigned alias, also one exported as `export const f = isRemoteCaller` or
`export { f }`, every call of it, and a bare reference such as a callback
argument), counted per (file, enclosing function or op name). The scan is
syntactic, with no type checker: `const c = ctx; c.remote`, a callback typed
only by context (other than `handler`), a non-literal computed key and a
namespace-import alias call (`ns.alias(`) are not seen. A local
`gbrain <op> --as <member>` preview runs handlers with `ctx.remote === false`,
so a read-visibility decision keyed on the caller flag leaks to the preview;
visibility is decided with `appliesHiddenCitationPolicy(ctx)`,
`readsAsRemoteCaller()`, `worldOnlyFacts(...)`, `resolveExcludePrivatePages`,
`readerSourceScope(ctx)` or `federatedSearchScope(ctx)`. Classes:
`WRITE-TRUST`, `TRANSPORT` and `COMMENT` (every read of the unit sits in a
comment); every row carries a one-line reason. A row classed `OPEN`, or with an
empty, `TODO` or `GUESS` note, fails. The list only shrinks:

- a unit with more reads than its row, or no row, fails (new read);
- a row above the unit's current count fails as stale (`--prune` lowers it);
- comment reads and code reads are kept apart in every class: a row may carry a
  sixth column, `comments`, the number of its reads that sit in comments (left
  out when 0), so a row allows at most count minus comments code reads and a
  comment read cannot be swapped for a code read; a `WRITE-TRUST` or `TRANSPORT`
  row whose unit reads the flag in comments only must be `COMMENT`; a row's code
  allowance never rises between versions of the file (`--prune` keeps the column
  in step);
- the rows may not sum above the pinned `# ceiling: N` in the file header, and
  the ceiling may not sit above the sum, so adding a row cannot pass;
- `# ceiling-ops: M` pins the rows under `src/core/ops/` and `src/core/verbs`
  the same way, on its own;
- in a git checkout, every version of the file is compared with the last
  version that existed before it (first-parent history with merges kept, `git log
  --first-parent --full-history -m`, then the working tree
  against HEAD): a version that raises either ceiling, adds a row, raises a
  row's count or changes a row's class fails. A commit that deletes the file
  fails (so deleting it and re-creating it higher cannot hide the rise), and so
  does a deleted working-tree file. The only class changes are `OPEN` to a real
  class and any class to `COMMENT` (which the `COMMENT` rule then verifies);
  `COMMENT` never turns into a live class and `WRITE-TRUST` and `TRANSPORT`
  never swap;
- the history check fails closed: in a shallow clone (or when git cannot read
  the history) the check fails and says so, rather than skipping. CI jobs that
  run `bun run verify` check out with `fetch-depth: 0` and fetch `master`
  without `--depth`, because a depth-limited fetch makes a full clone shallow
  again. Locally, run `git fetch --unshallow`;
- only a scope change may raise the whole ceiling or add rows (never
  `ceiling-ops`, which no change raises): a commit that widens what the scanner
  counts bumps `SCANNER_VERSION` in the script and adds one marker line,
  `# scope-change: scanner=<N> ceiling=<from>-><to> <reason>`, to the baseline.
  The marker is matched by content, not by commit sha, so it survives a squash
  merge. It counts only if the script's `SCANNER_VERSION` after that commit is
  `<N>` and higher than before, `<from>` is the ceiling before and `<to>` the
  ceiling after; a committed marker is never edited, moved or removed; a bare
  `# scope-change: <sha>` line excuses nothing. A marker cannot prove the rise
  is only what the new scanner found: a change to the script and its
  `SCANNER_VERSION` is reviewed as the code that defines the guard.

`--prune` only shrinks: it lowers counts and drops rows, and refuses (file
untouched) when the tree has a read the file does not allow, when the kept rows
sum above a ceiling, when a unit reads the flag in code more often than its row
allows (count minus comments: a shrink never raises the code allowance), or when
the result would still fail. `--write` only creates the file where none exists
(an exclusive create), with every row `OPEN`/`TODO`, which fails until each row
is classed; on an existing file, or one another process created meanwhile, it
refuses and leaves the file untouched. There is no flag that raises a ceiling (`--raise-ceiling` is gone);
any other flag fails. Rules and unit naming: the script's header.

### Engine-sql dynamic SQL

`scripts/check-engine-sql-dynamic.ts` (`bun run check:engine-sql-dynamic`, in
`bun run verify`) parses every file under `src/core/engine-sql/` except
`fragment.ts`, the renderer, which writes `$n` and splices trusted text by
design. In engine-sql every value reaches SQL as a bound parameter through
`sqlFragment`, and only constant text is spliced. Trusted text is a string
literal; a `const` in the same file initialized with trusted text or an
`as const` object or array literal (members and element accesses included); a
`CONSTANT_ALLOWLIST` name (`ENRICH_ORDER_SQL`); a call to a `VETTED_BUILDERS`
entry (`pageReadFilter`, `buildRecencyComponentSql`,
`privatePagesFilterFragment`, `currentCodeEdgeFilter`, `buildCJKKeywordSql`,
`currentTextProjectionFilter`); a template or `+` chain whose parts are all
trusted or are numbers the same function checked earlier with
`Number.isFinite(<same expression>)`; or a conditional whose branches are both
trusted. Both registries live in the script with a one-line reason each. The
guard fails on:

- `trustedSql(arg)` with an arg that is not trusted text: bind the value with
  `${value}` in `sqlFragment` instead, or register a new builder with its
  reason after review;
- an untagged template or `+` concatenation, passed directly or through a
  local variable (`let` appends included) as the SQL of `.query(`,
  `.unsafe(`, `.executeRaw(` or `executeRawJsonb(`, with an untrusted part:
  compose with `sqlFragment` and run it with `executor.run(fragment)`;
- a literal `$<digit>`, or a `$` right before a substitution, in a composed
  string (a template with substitutions, any `sqlFragment` template, any `+`
  operand): let `renderFragment` number the parameters. A static string passed
  as-is may carry `$1`;
- an expanded list, `IN (` right before a substitution or a non-literal `+`
  operand: bind the array as one parameter, `= ANY(${ids}::text[])`, so
  prepared-statement caches stay bounded.

Fixtures: `test/fixtures/guards/check-engine-sql-dynamic.ts/`; forms are
driven in `test/scripts/engine-sql-dynamic.test.ts`.

### Engine-sql brands

`scripts/check-engine-sql-brands.ts` (`bun run check:engine-sql-brands`, in
`bun run verify`) keeps the RLS read brands in
`src/core/engine-sql/brands.ts` unforgeable. `ScopedRead` records a read that
ran inside `withScopedReadTransaction` on master and `LegacyUnscopedRead` one
that ran unscoped on the pool (EO4), so a forged brand silently changes how a
read is scoped. The guard fails on:

- a brand key (any `__obtainVia...` name) in a text file under `src/`,
  `test/` or `scripts/` other than `brands.ts` and the guard's own script,
  fixtures and test: get a branded executor from `scopedRead(tx)` inside
  `withScopedReadTransaction`, or from `unscopedExecutor(executor, '<reason>')`;
- in `src/`, a cast onto `ScopedRead` or `LegacyUnscopedRead` outside
  `brands.ts`, an `as unknown as T` where `T` names `SqlExecutor`,
  `ScopedRead` or `LegacyUnscopedRead`, or a double cast passed straight to
  `scopedRead(` or `unscopedExecutor(`. Driver-handle casts such as
  `tx as unknown as PgConn` in `dialect-postgres.ts` pass;
- an import of `unscopedExecutor` or `LegacyUnscopedRead` (value, type,
  alias, re-export or `import('...').X` type) from outside engine-sql, the two
  engine façades, doctor (`src/commands/doctor.ts`, `src/commands/doctor/**`,
  `src/core/doctor*`), maintenance (`src/core/maintenance/**`), admin
  (`src/commands/admin*.ts`, `src/core/admin/**`), migrations
  (`src/core/migrate.ts`, `src/core/schema-migrations/**`,
  `src/commands/migrations/**`) and `test/`; an import of `scopedRead` from
  outside engine-sql, the façades and `test/`; or a namespace, dynamic or
  `require` import of `brands.ts` from outside that `scopedRead` list.
  `src/core/ops/**`, the MCP-facing surface, is always denied. Take the
  branded executor from the engine façade instead.

The allowlists live in the script.

### Retired-phrase guard

`scripts/check-retired-phrases.sh` (`bun run check:retired-phrases`, in
`bun run verify`, under a second) keeps the instructions agents follow
literally in step with refactor wave 1. It greps `CLAUDE.md`, `AGENTS.md`,
`CONTRIBUTING.md`, `docs/` and `skills/` for the contributor-workflow phrases
the wave retired: the old migrations-array wording and appending to it, the
rule that every engine method is written twice, the CLI switch-case step, the
migrate.ts region policy, and schema text listed as a hand-synced pair of
`schema.sql` and the PGLite schema module. The patterns and the current
instruction for each live in the script's `RETIRED` table. Historical records
may quote them and are exempt: `docs/designs/`, `docs/test-audit/`,
`docs/incidents/`, `docs/plans/`, `docs/proposals/`, `docs/research/`,
`docs/issues/`, `docs/superpowers/`, `docs/migrations/`, `skills/migrations/`
and the wave 1 porting kit (`docs/architecture/wave-1-*`); `CHANGELOG.md` is
not scanned. Each hit prints `FAIL: <file:line> retired phrase "<match>"`,
then `Why:`, `Fix:` with the current instruction, and `See:`. The fix is to
rewrite the sentence to the current workflow, never to exempt the file. To
retire another phrase, add a row to `RETIRED`. Fixtures:
`test/fixtures/guards/check-retired-phrases.sh/` (one `bad-<location>` tree per
scanned location); every pattern and the exemptions are driven in
`test/scripts/check-retired-phrases.test.ts`.

### Bash 3.2 parse guard

macOS ships GNU bash 3.2.57 as `/bin/bash`, and its parser rejects shapes
bash 5 accepts. The one that broke every Mac (#5810) is a heredoc inside
`$(...)` whose body holds an odd quote. `scripts/check-bash32.sh`
(`bun run check:bash32`) runs the real 3.2 parser, `bash -n`, over every
tracked `*.sh` except the guard fixtures under `test/fixtures/guards/`. It
uses the first parser available: `GBRAIN_BASH32=<path>` (a bash 3.x binary),
`/bin/bash` when it is bash 3.x (stock macOS), or the digest-pinned `bash:3.2`
Docker image (`GBRAIN_BASH32=docker` forces the image). With none it prints
one skip line and exits 0; `GBRAIN_TEST_BASH32_REQUIRE=1` makes that exit 2. Each
failure prints `FAIL: <file:line>`, `Why:` (macOS `/bin/bash` is 3.2), `Fix:`
(read heredoc text with `IFS= read -r -d '' VAR <<'EOF' || true`) and `See:`.
To reproduce one file by hand:
`docker run --rm -v "$PWD":/w -w /w bash:3.2 bash -n <file>`.

The guard checks parsing only. It is not in `bun run verify`, which must not
need Docker. The `test.yml` verify job runs it with `GBRAIN_TEST_BASH32_REQUIRE=1`
together with `test/scripts/check-bash32.test.ts`, whose real-parser cases
feed it the `test/fixtures/guards/check-bash32.sh/{bad,good}` trees. The
macOS 26 job runs it under `/bin/bash` and then runs `bun run verify` there,
which covers bash-4 runtime features the parser cannot see.
