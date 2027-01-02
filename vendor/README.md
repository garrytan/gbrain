# GBrain's Postgres driver

`postgres/` contains the ESM source and TypeScript declarations from the
published [postgres@3.4.9](https://github.com/porsager/postgres) package with
`patches/postgres@3.4.9.patch` applied. We keep the upstream README, attribution
and **Unlicense**. The npm tarball omits `UNLICENSE`, so the updater retrieves
and verifies it separately.

The registry's latest supported release was inspected on 2026-09-27 and was
still 3.4.9. Its stock reserved and transaction owners do not implement the
`discard()` capability needed by GBrain's cancellation fence. No version
upgrade or opaque third-party fork is being substituted for that capability.

## Why source is shipped

The package-private `#postgres` import resolves to `postgres/src/index.js`
and its declarations in `postgres/types/index.d.ts`. The CLI, scripts and
compiled Bun artifacts use the same driver. GBrain has no CommonJS driver
consumer and does not support workerd. Use `import postgres from '#postgres'`
inside GBrain. Bun's `require('#postgres')` returns the ESM namespace with
the driver on `.default`.

This deliberately avoids Bun's transitive `file:` dependency resolution, which
can report a successful packed installation while leaving the driver absent.
The patched bytes are part of GBrain's checkout and package, not a
`patchedDependencies` instruction that a global install may ignore. No
postinstall mutation of another package's node_modules is needed. The patch
file remains the auditable source of the delta, not an installation hook.

The patch adds abort-aware reservation, reserved/transaction-owner discard,
CancelRequest settlement tracking and ownership/pipeline fences. It also
terminates, instead of reusing, a pooled connection or released reservation
whose last ReadyForQuery status is not idle, and reports each discard through
the `onpoisoned(status)` option (#5730). Cancellation
must settle or retire the connection before another query can own it. This
is necessary for worker admission, query timeout and lease-release safety.
See issues #5466 and #5560 and `test/e2e/persistence-chaos.test.ts`.
Reserved and transaction owners also expose `cancelAndDiscard({ timeout })`
(#6598): a Terminate cannot interrupt the statement already running on a busy
socket, so it sends the fenced statement's CancelRequest first, refuses new and
queued statements while it waits for that statement to settle, then discards.
It rejects `CANCEL_UNCONFIRMED` when the statement does not settle within
`timeout` (default 2000 ms) or was not fenced, so a socket close is never
reported as a confirmed server stop
(`test/postgres-transaction-cancel-order.test.ts`,
`test/e2e/transaction-cancel-held-lock.test.ts`).

A statement that fails to build is answered in its place in the pipeline
(#6383; the approach of upstream PR porsager/postgres#1236, which fixes
porsager/postgres#1082, so this hunk drops when that merges). A statement joins
a connection's queue before it is built, so when `build` throws
(`UNDEFINED_VALUE`, `MAX_PARAMETERS_EXCEEDED`) behind an in-flight statement,
stock postgres.js rejects that head statement with its error, leaves the
culprit queued with nothing on the wire, and delivers every later reply on the
socket one statement late until the process restarts. With the patch a query
the server is certain to refuse goes out in the culprit's place: only the
culprit rejects, with its own error, a transaction it was part of is aborted
rather than committed without it, and the pool reports the failure through
`onbuilderror(code, statement)` (template text with `$n` placeholders, no
values). The same patch adds the in-flight watchdog: `inflight_timeout`
(seconds) bounds how long a head statement may wait with nothing coming back;
past it the statement and its queued followers reject with `CONNECTION_STUCK`,
the pool parks the connection out of rotation, reports `onstuck({ age_ms,
queued, statement })` and reconnects. `sql.pool` is a live property getter
(stock `Object.assign` froze the #6317 numbers at construction) and carries
`inflight_oldest_ms` and `completed`. Tests:
`test/e2e/postgres-pipelined-build-failure-postgres.test.ts`,
`test/e2e/postgres-stuck-connection-postgres.test.ts`.

The patch also lets a pool share the parameter types of a described statement
across its connections (`shared_types`, on by default; GBrain turns it off with
`GBRAIN_PG_TYPE_CACHE=0`). Stock postgres.js describes every parameterized
statement once per connection, and with `prepare: false` (transaction-mode
poolers) on every run, before it can execute it; that describe costs a round
trip and stops pipelining behind it. With the types known, the statement is
parsed, described and executed in one message group. Only built-in types (oid
below 16384) are shared, since a database's own types (pgvector) can be
recreated under a new oid; a statement that fails forgets its shared types, and
`PostgresEngine.initSchema` clears them after applying migrations (#5984,
`test/e2e/postgres-shared-types.test.ts`). `shared_types` also accepts the Map
to share types in: GBrain passes one per database target, so every pool in a
process that reaches one database shares it, and `src/core/pg-type-cache.ts`
saves it for the next process.

Stock postgres.js runs a `pg_type` query on every new connection before its
first statement. The patch's `array_types` option takes a `{ rows }` object:
the first connection that fetches the array types stores them there, and every
later connection of any pool given the same object applies them without the
round trip. GBrain passes one per database target, in-process only, since
extension type OIDs belong to one database's catalog (#6930,
`test/pathological/pg-round-trips-6930.test.ts`).

A pool built not to pipeline (`max_pipeline: 0`, a transaction-mode pooler,
#6543) still pipelines up to `transaction_pipeline` statements on a
connection its owner holds (`sql.begin`, `sql.reserve`) while every statement
in flight leaves the connection inside a transaction: the last ReadyForQuery
said `T` or `E`, or an in-flight statement began one, and none since may end
it (COMMIT, ROLLBACK other than ROLLBACK TO, END, ABORT, PREPARE TRANSACTION).
The pooler pins one server connection from BEGIN until the transaction ends,
and nothing is sent behind a statement that may end it, so another owner's
statements never reach that server connection. Default 0 (stock behaviour);
GBrain sets 100 on transaction-mode URLs (#6930,
`test/e2e/pgbouncer-transaction-pipeline-6930.test.ts`).

With `transaction_pipeline` in force, `sql.begin({ first }, fn)` sends the
transaction's first statement behind BEGIN before BEGIN's answer when
`first(text)` accepts its text; every later statement, and a first one the
test refuses, waits for that answer as stock `begin` does. If BEGIN fails,
the early statement has run in autocommit and the rest are rejected unsent,
so the test must accept only a read or a transaction-local `set_config`.
GBrain passes `isPersistenceDeclaration` (`src/core/persistence/protocol.ts`)
from the persistence transactions that open with the protocol declaration
(GBRA-156, same test file).

`sql.begin({ early }, fn)` sends every statement `early(text)` accepts, in
order, behind BEGIN before BEGIN's answer, on any pool that pipelines inside
a transaction (a pipelining pool, or `transaction_pipeline` in force); the
first statement it refuses, and every later one, waits for the answer. The
same rule applies: if BEGIN fails the accepted statements have run in
autocommit, so the test must accept only reads and transaction-local
`set_config`. GBrain passes `isPipelinableSearchRead`
(`src/core/postgres-engine/search-settings.ts`) from its search read
transactions, so a scoped search read costs one round trip instead of two
(GBRA-156, `test/e2e/pgbouncer-transaction-pipeline-6930.test.ts` and
`test/e2e/search-read-pipeline-postgres.test.ts`).

On a reserved connection (`sql.reserve`), where the pool does not pipeline,
`reservedTransactions().begin({ first }, fn)`
(`src/core/postgres-engine/reserved-transactions.ts`) makes the same
exception outside the driver. It replaces each query's `handler` property,
the function postgres.js calls when it executes a query, with one that waits
for BEGIN's answer. That code lives in `src`, not in this patch set, so
`update-postgres.sh --check` does not cover it: after a driver upgrade,
check that `Query.handler` is still called on execute, and run
`test/persistence-pipeline-first.test.ts`.

Each statement's row count resets at its ReadyForQuery. Stock postgres.js
resets it only at CommandComplete. A statement that streams rows and then fails
never gets there: a runtime error after its first rows, or a cancel or timeout
while it is still producing them. The next statement on that connection then
stored its rows after that many empty slots, so a one-row read came back as
`[empty, row]` (`test/e2e/postgres-driver-row-count-postgres.test.ts`).

A statement whose result type changed heals every connection in the process,
not only the one that failed. When another session adds, renames or drops a
column of a table that a prepared `SELECT *` or `RETURNING *` reads, Postgres
answers that statement's next run with SQLSTATE 0A000 "cached plan must not
change result type" (routine `RevalidateCachedQuery`) on every connection
that prepared it. Stock postgres.js forgets the statement only on the failing
connection and runs it again, which cannot work inside a transaction the error
already aborted, so each pooled connection failed once. With the patch the
first such error starts a new process-wide plan generation, and each
connection drops its prepared statements before it builds its next query (the
server-side statements stay until the connection closes; new ones take new
names). Only a statement the connection had cached starts a generation: a
fresh statement that fails this way means a pooler (PgBouncer with
`max_prepared_statements`) mapped it onto an older server-side statement,
which preparing again cannot heal. A `prepare: false` pool keeps no prepared
statements, so nothing changes there. GBrain's write retry loops treat the aborted transaction as
transient (`isStalePlanError` in `src/core/retry-matcher.ts`;
`test/stale-plan-heal.test.ts`).

An idle connection keeps nothing from its last statement. Stock postgres.js
left its receive buffer as an empty view over the last message it joined from
several socket reads, so the buffer stayed allocated until the connection's
next read. For a 1 MiB bytea row, that buffer is the 2 MiB hex DataRow. The
desync tripwire keeps only the last statement's text, not the query, whose
promise holds its rows, and a connection that closes forgets the last
statement it wrote, with its parameters. Pools hand statements out in turn, so
before this fix each pooled connection held one segment read
(`test/e2e/postgres-driver-idle-retention-postgres.test.ts`,
`test/large-pages/segmented-prior-view.test.ts`).

A pool hands its idle connections out newest first. Stock postgres.js takes
the oldest idle connection, so a pool that once opened N connections and then
serves one statement every few seconds touches each of them in turn, and none
reaches its `idle_timeout`: an idle `gbrain serve` kept several connections of
its pool, and every connection of a small one, for as long as it ran. Many
resident processes on one host then fill a pooler's client cap. Taking the
newest idle connection (`Queue.pop`, for a statement and for `reserve()`)
keeps one connection warm and lets the rest close
(`test/postgres-driver-idle-lifo.test.ts`,
`test/e2e/postgres-driver-idle-lifo-postgres.test.ts`).

A busy pool shares its connections between statements and claims (`sql.begin`,
`sql.reserve`), and routes around a slow statement (#12122, #12134). Stock
postgres.js pipelines each new statement behind the busy connections in turn,
while a claim waits for a connection with nothing in flight. Under steady reads
over a real network no connection ever empties, so a transaction never starts,
and a statement running for seconds keeps collecting its full share of new ones.
With the patch:

- Statements and claims leave the pool's queue in order of arrival, as in stock. A
  statement is pipelined past a waiting claim only behind a busy connection.
- Each waiting claim moves one connection from `busy` to `draining`, where it takes
  nothing new, answers what it has and reaches `onopen` like any other. It is the
  connection with the fewest statements waiting that has not stalled. Being in that
  queue is the only record, so a cancelled claim or a closed connection leaves
  nothing to clear. `sql.pool.full` counts these connections too.
- A new statement goes behind the connection with the fewest waiting, and not one
  that has stalled: its current statement has run for 250 ms more than the pool's
  quickest answer, which stands for the network round trip. Statements already sent
  stay where they are.
- A held connection's owner may be waiting on a statement from the pool. So while
  one is held, the last connection taking statements is not drained, and a
  statement goes to a draining or a stalled connection when no other is left.

Limits: with only one connection left that is neither held nor stalled, a claim
waits for as long as statements keep arriving. A pool of one connection
keeps stock's routing, because its user may have opened a transaction with a plain
`BEGIN`; a claim there waits for a gap. A pool with `max_pipeline: 0` never has a
connection in `busy`, so none of this applies to it
(`test/postgres-driver-pool-fairness.test.ts`,
`test/e2e/postgres-driver-pool-fairness-postgres.test.ts`).

A server that can't be reached ends its statements within a known time (#13838,
#6801). Stock postgres.js gives every statement a dial of its own, each with the
full `connect_timeout` behind a pause that grows to 20 s, so one call of several
statements hung for minutes. With the patch:

- A failed dial starts an outage for that address, which all pools of the process
  share. One dial at a time then looks for the server and the statements wait for
  it. For the first 2 s they stay through refused dials, so a quick restart is
  ridden out. After that they get the dial's error, or wait 2 s at most. None of
  them was sent. The first dial that gets through ends the outage, and the others
  who waited then get a dial each. Whoever waits always has a dial or a timer.
- A pool whose own first dial hasn't failed always dials for itself.
- The pause between dials grows to 1 s, not 20.
- `silence_timeout` (seconds, off by default; GBrain uses 5): when a statement has
  been answered with nothing for that long, the driver asks whether the server
  answers a new connection at all. Two misses in a row, about 13 s in total, give
  the connection up as `CONNECTION_STUCK` with `reason: 'unreachable'`. A slow
  statement on a server that answers keeps running, and so does one whose
  operation declared a longer `statement_timeout`.
- Something that accepts connections and closes each one is dialed three times,
  not without an end.
- `end({ timeout })` doesn't wait for a server that is out of reach.
- `Postgres.onquery` lets a caller learn whether a statement it issued was ever
  sent, which decides between "nothing was saved" and "it isn't known"
  (`src/core/call-reach.ts`).
- Every error the driver raises, or gets from its sockets, carries the symbol
  `gbrain.ofDatabase`, so that GBrain can tell a lost database from a lost model
  or service by where the error came from and not by its words.

(`test/outage-calls-end-13838.test.ts`)

## Reproduce and update

Run `bash vendor/update-postgres.sh --check` with Bun on PATH. It verifies
the pinned tarball's SHA-512, excludes the CommonJS and workerd builds, and
uses Bun to trim the upstream manifest to the shipped entrypoints and remove
upstream build scripts. It applies the patch once to `src/` and `types/`,
verifies the license and compares the entire directory, including extra files.
Run without `--check` to regenerate `postgres/`. No driver install is needed.

To change the driver, diff `src/` and `types/` against the pristine package
with paths relative to its root (`a/src/…`, `b/src/…`). Save that diff as
`patches/postgres@3.4.9.patch`, regenerate, and commit both the patch and the
result. `bun run verify` runs `check:vendor-postgres` to catch drift.
The two pinned downloads are retried
(bounded, with backoff) and kept by content hash in `~/.cache/gbrain-vendor`
(`GBRAIN_VENDOR_CACHE`; test.yml caches it), and each is hash-checked on use.
Without network and cache it is a recorded skip locally and a failure under CI.

For security updates, the GBrain release maintainer owns this dependency:
review upstream security advisories and supported releases, update the exact
version/URLs/hashes here and in the updater, rebase the patch against pristine
upstream source, regenerate, then review the entire diff. Never edit only an
installed node_modules copy. Do not suppress the runtime capability guard.

Before retiring this vendor, prove the candidate upstream release passes the
same runtime reserved-owner check, interrupted reservation and in-query
cancellation tests, successor-query fence tests, real Postgres and
transaction-mode PgBouncer tests, and fresh/upgrade/packed/GitHub-global and
compiled distribution smokes. An ordinary unsignalled SELECT or matching
version is not evidence of safe cancellation. Publish the distribution and
platform results, including any unavailable target, before changing the
dependency back to the registry.

For post-quantum transport and authentication hardening (GST-5004), the patch also defaults TLS connections to `minVersion: 'TLSv1.3'` (`ssl_min_protocol_version` / `PGSSLMINPROTOCOLVERSION`), adds libpq `sslrootcert` PEM loading and `verify-ca` / IP-SAN `verify-full` verification while stripping client-only security parameters from Postgres startup parameters, refuses legacy `AuthenticationMD5Password` by default (`allow_md5_auth` / `GBRAIN_PG_ALLOW_MD5_AUTH`), and implements `SCRAM-SHA-256-PLUS` (`tls-server-end-point` RFC 5929 channel binding) with `channel_binding` (`PGCHANNELBINDING`, default `prefer`).

## Isolated install smoke

With a disposable test-shaped database, run:

```sh
GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
  DATABASE_URL="$DISPOSABLE_TEST_DATABASE_URL" \
  bun test test/e2e/postgres-driver-install.test.ts
```

This uses isolated HOME/cache/install directories, no paid providers, and
tests a checkout, actual packed installation, global tarball installation,
an independently installed stock-driver negative fixture, a stale stock
module alongside the new installation, and a job fixture compiled for the host.
Each positive runtime validates readiness and cancellation, then completes a
harmless minion job. A separate build checks the macOS ARM64 Mach-O header.
Run the smoke on each platform to verify native execution. To test a published
GitHub revision's global installation instead of the local global tarball,
also set `GBRAIN_TEST_GITHUB_PACKAGE=github:garrytan/gbrain#<published-sha>`.
Do not claim GitHub transport validation before that revision is available.
