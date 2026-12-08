# Engine parity arms

Linked from [docs/TESTING.md](../../docs/TESTING.md#rust-parity-arm-opt-in).

`test/engine-parity/` runs each case on PGLite, then on Postgres when
`DATABASE_URL` is set, then on Rust when `GBRAIN_TEST_RUST_ARM=1`. The harness
creates each Postgres arm database from `template0` with the `en_US.utf8`
locale, whatever the server's default is, because a C-locale database hides
text-order differences. A server without that locale fails the file with one
line naming it; there is no fall back to C. The CI image has it:

```bash
docker run -d --name parity-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 pgvector/pgvector:pg16
docker exec parity-pg pg_isready -U postgres
docker exec parity-pg psql -U postgres -c 'CREATE DATABASE gbrain_test'
docker exec parity-pg psql -U postgres -d gbrain_test -c 'CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm'
DATABASE_URL=postgresql://postgres:postgres@localhost:55432/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
  bun test --timeout=60000 ./test/engine-parity/
docker rm -f parity-pg
```

The database name must contain `test`, or the guard refuses it. The harness
creates one fresh en_US database per file from that URL and empties it between
cases without restarting its sequences. A case must not compare or pass raw
generated ids: count them from the case's first row, or compare by name.
For the Rust arm, run `bun run rust:build`, then add
`GBRAIN_TEST_RUST_ARM=1 GBRAIN_RUST_ENGINE_ADDON=$PWD/rust/target/addon/gbrain_engine.linux-x64-glibc.node`.
`test/engine-parity/rust-tally.tsv` pins, for each parity file, how many cases
the Rust arm answers equal to PGLite and how many stop on a typed refusal. A
file with fewer equal or more stopped cases than its pin fails, so a member
that falls back to a refusal cannot pass. A file that does better prints the
new counts. After a change to Rust coverage, or at each merge, regenerate the
pin with `bun test/engine-parity/rust-tally.ts --write` and commit it. A row can end in a
one-line reason its stopped cases stop by design; the regenerate keeps it while
the file still has stopped cases.

With the same `DATABASE_URL` set, also run the Postgres SQL goldens:

```bash
bun test ./test/engine-sql-sql-text.test.ts ./test/postgres-rls-scope-inventory.test.ts
```

These goldens record the Postgres engine's SQL on a recording fake. A change
to Postgres SQL (for example a `COLLATE "C"`) moves them, so run them with
every Postgres arm. Regenerate them with `GBRAIN_TEST_UPDATE_GOLDENS=1` and
commit the changed files.

Two more goldens read a real Postgres database, so they also need
`DATABASE_URL`:

```bash
bun test ./test/e2e/schema-catalog-golden.test.ts ./test/e2e/doctor-json-golden.test.ts
```

Commit first: the doctor golden's `eval_drift` check fails on uncommitted
retrieval files.

## Known Rust stops

A known Rust stop takes one of two forms; there is no third. A capability refusal uses the in-test pin: the case
catches the error, asserts that its code is `engine_capability_missing` on the Rust arm, and rethrows it. Any other
refusal code uses `rustStop: { code, pin }`: the Rust run must throw an Error with that code whose message carries
the pin (why, the owner, how to unpin), after it calls every member in `methods`. It counts as stopped. With a pin,
that stop is the only Rust outcome accepted: a case that returns, or ends on a capability refusal, fails until the
pin is removed.
