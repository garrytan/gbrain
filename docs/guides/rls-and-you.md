# RLS and you

Short version: every table in your gbrain's `public` schema needs Row Level
Security enabled. If one doesn't and the schema may be reachable with an anon
key (Supabase, or PostgREST roles on the database), `gbrain doctor` fails and
the process exits 1. On a plain Postgres with no such exposure it warns.

This guide explains why, what to do when you hit the check, and the escape hatch
for the cases where you really do want a table to stay readable by the anon key.

## Why RLS matters

Supabase exposes everything in the `public` schema via PostgREST. Whatever's
there is reachable by the anon key, which is a client-side secret by design.
If RLS is off on a public table, the anon key can read it. On anything sensitive
(auth tokens, chat history, financial data) that's an exfiltration vector, not
a footgun.

gbrain's service-role connection holds `BYPASSRLS`, so enabling RLS without
policies does NOT break gbrain itself. It just blocks the anon key's default
read. That's the security posture: deny-by-default to anon, full access for
the service role.

## What to do when doctor fails

Doctor's message names every table missing RLS and gives you a `ALTER TABLE`
line per table:

```
1 table(s) WITHOUT Row Level Security: expenses_ramp.
Fix: ALTER TABLE "public"."expenses_ramp" ENABLE ROW LEVEL SECURITY;
If a table should stay readable by the anon key on purpose, see
docs/guides/rls-and-you.md for the GBRAIN:RLS_EXEMPT comment escape hatch.
```

99% of the time, you want the fix. Run the SQL. Re-run `gbrain doctor`. Done.

## Auto-RLS: the event trigger and the one-time backfill

gbrain ships two mechanisms (schema migration v35) that close the gap where a
table could exist in your `public` schema without RLS for any amount of time
at all.

**1. The event trigger.** A Postgres DDL event trigger named
`auto_rls_on_create_table` runs `ALTER TABLE … ENABLE ROW LEVEL SECURITY`
on every newly created `public.*` table. It covers `CREATE TABLE`,
`CREATE TABLE AS … SELECT`, and `SELECT … INTO` — every syntax Postgres
reports as a table-creation command. Tables created by gbrain itself, by
any other app sharing the same Supabase project, or by a human running raw
SQL all get RLS enabled the moment they exist.
Non-`public` schemas (`auth`, `storage`, `realtime`, etc.) are explicitly
ignored — Supabase manages those, and we should not touch them.

**2. The one-time backfill.** The first upgrade that applies migration v35
walks every existing `public.*` base table whose RLS is off and whose comment
doesn't carry the `GBRAIN:RLS_EXEMPT` exemption (see below) and enables RLS
on each. After the upgrade, `gbrain doctor`'s `rls` check should be a no-op
on every brain.

**3. The gbrain-table backfill.** Schema migration v275 enables RLS on every
table gbrain itself creates that is still without it. A gbrain table could
miss RLS when its RLS came only from a full schema replay, which
`gbrain apply-migrations --yes` does not run, or only from the event trigger
above, which needs a superuser and is absent on many managed brains. v275
touches only gbrain's own tables, leaves a table that already has RLS or
carries the `GBRAIN:RLS_EXEMPT` comment alone, and reads or writes no row. It
acts only when the migrating role bypasses RLS and owns the table; otherwise
it names the table on stderr and leaves it, and doctor's `rls` check keeps
naming it.

### A plain Postgres role

RLS protects tables from a Data API such as Supabase's. gbrain takes one of
the roles `anon`, `authenticated`, `authenticator` or `service_role` as the
sign that the server has one.

| Server | gbrain's role | Schema setup |
|---|---|---|
| Has a Data API role | No `BYPASSRLS`, or may not create the event trigger | Stops and names the SQL an administrator runs |
| Has none (most managed Postgres) | Any role that owns the database | Finishes. Whatever the role may not do is skipped with a warning, so RLS can stay off |

A role that owns its tables reads and writes them with RLS on or off. If you
put PostgREST or a similar API in front of the database later, enable RLS
first: `gbrain doctor` prints the SQL. The `vector` extension must be there
or be creatable by the role.

### Keeping a table RLS-off through the backfill

If you have public tables that are intentionally RLS-off and you want them
to stay that way, you MUST add the `GBRAIN:RLS_EXEMPT` comment **before**
migration v35 (the RLS backfill) runs on that brain (for one of gbrain's own
tables, before v275). The backfill flips RLS on for any
public table that doesn't carry the exact comment contract documented below.
There is no `--dry-run` flag on the migration.

The minimum cost of getting this wrong is one round-trip: the operator runs
the SQL to enable RLS on a table that should have been exempt, then
`ALTER TABLE … DISABLE ROW LEVEL SECURITY` and adds the exempt comment to
prevent a re-flip on a later doctor run. No data is lost.

### Cross-app implications

If a non-gbrain app (a side project, a script you wrote, anything) creates
tables in the same Supabase project, the trigger will enable RLS on those
tables too. Two ways to handle that:

1. **The app's connection role has BYPASSRLS** (e.g. it's also using the
   `postgres` role). Newly created tables get RLS on but the app reads/writes
   freely because BYPASSRLS bypasses policies entirely.
2. **The app's role does NOT have BYPASSRLS.** Then the app needs to add a
   `CREATE POLICY` immediately after creating the table, granting itself
   the read/write access it needs. The trigger does NOT add policies — it
   only enables RLS, leaving the deny-by-default posture in place until the
   app's policy lands.

If neither condition holds, the app will fail to read its own freshly-created
tables. The fix is at the app side, not gbrain's: either grant BYPASSRLS or
ship a policy.

### What if the trigger gets dropped?

`gbrain doctor` includes an `rls_event_trigger` check that verifies the
trigger is installed and enabled. If you drop it manually for any reason
(debugging, migration testing, anything), doctor warns and points you here.

Recreate it by re-running the trigger DDL from migration v35 — idempotent
(`CREATE OR REPLACE` + `DROP EVENT TRIGGER IF EXISTS`), safe to paste into
psql as a BYPASSRLS role (e.g. `postgres`):

```sql
CREATE OR REPLACE FUNCTION auto_enable_rls()
RETURNS event_trigger SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  obj record;
BEGIN
  FOR obj IN SELECT * FROM pg_event_trigger_ddl_commands()
    WHERE object_type = 'table'
    AND schema_name = 'public'
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', obj.object_identity);
  END LOOP;
END;
$$ LANGUAGE plpgsql;

DROP EVENT TRIGGER IF EXISTS auto_rls_on_create_table;
CREATE EVENT TRIGGER auto_rls_on_create_table
  ON ddl_command_end
  WHEN TAG IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
  EXECUTE FUNCTION auto_enable_rls();
```

(This is the DDL migration v35 runs, with the `SET search_path` later migrations add: keep that clause when you
paste it, or doctor's `function_search_path` check fails until you run the `ALTER FUNCTION` it prints. The
original lives in `src/core/schema-migrations/v035-auto-rls-event-trigger.ts`, one file per schema migration. There's no CLI shortcut:
`gbrain apply-migrations --force-retry` targets the vX.Y.Z orchestrator
registry, not numeric schema migrations like v35.)

### Why no FORCE ROW LEVEL SECURITY?

Postgres has two RLS dials. `ENABLE` blocks anon/authenticated; `FORCE` also
blocks the table OWNER unless they hold BYPASSRLS. We use `ENABLE` only,
matching the posture in `src/schema.sql`, migrations v24, and v29. `FORCE`
would lock non-BYPASSRLS apps out of their own freshly-created tables (the
trigger function inherits the caller's role, not the gbrain role) — which
defeats the cross-app coexistence story above. If you want defense-in-depth
`FORCE` on a specific gbrain-owned table, add it explicitly in your own
migration; gbrain's auto-RLS does not opt you in by default.

## The 1% case: deliberate exemption

Sometimes a public table is supposed to be readable by the anon key. An
analytics view backing a public dashboard. A read-only reference table. A
plugin that ships its own frontend and intentionally uses the anon key for
reads.

gbrain has an escape hatch for these. It is deliberately painful to set up.
That is the feature.

### The format

```sql
-- In psql, connected as a BYPASSRLS role (e.g. postgres):
COMMENT ON TABLE public.your_table IS
  'GBRAIN:RLS_EXEMPT reason=<why this is anon-readable on purpose>';
```

Rules:

- The comment value MUST start with `GBRAIN:RLS_EXEMPT` (case-sensitive).
- It MUST include `reason=` followed by at least 4 characters of justification.
- No other prefix, no checkbox in a config file, no environment variable. Only
  a Postgres table comment counts.
- If RLS is also off on the table (which it must be for the anon key to
  actually read), you also need `ALTER TABLE ... DISABLE ROW LEVEL SECURITY;`
  explicitly. Disabling alone is not enough; the comment is what tells doctor
  this is intentional.

### Example

```sql
ALTER TABLE public.expenses_ramp DISABLE ROW LEVEL SECURITY;
COMMENT ON TABLE public.expenses_ramp IS
  'GBRAIN:RLS_EXEMPT reason=analytics-only, anon-readable ok, owner=you, 2026-04-22';
```

After that, `gbrain doctor` reports:

```
rls: ok — RLS enabled on 20/21 public tables (1 explicitly exempt: expenses_ramp)
```

Note that every subsequent run re-enumerates your exemptions by name. That's
intentional. The escape hatch is not a one-time sign-off, it's a recurring
reminder. If you ever want to know which tables are open, run `gbrain doctor`.

## Why SQL and not a CLI subcommand

gbrain does NOT ship a `gbrain rls-exempt add <table>` command. A CLI command
would make it easy for an agent to silently open a table to anon reads. The
comment-in-psql requirement forces the operator to type the justification
in SQL, which is:

- Visible in shell history.
- Visible in a git-tracked schema dump.
- Visible in `pg_dump` output the next time you restore.
- Visible in `gbrain doctor` output on every run.

An agent CAN still run the SQL, but it can't do it without the user seeing the
action. That's the "write it in blood" design.

## Auditing exemptions later

To see every exemption in the current DB:

```sql
SELECT
  c.relname AS table_name,
  obj_description(c.oid, 'pg_class') AS comment
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND obj_description(c.oid, 'pg_class') LIKE 'GBRAIN:RLS_EXEMPT%';
```

If that list is longer than you remember signing off on, that's the signal.

## Removing an exemption

Just drop the comment and re-enable RLS:

```sql
ALTER TABLE public.expenses_ramp ENABLE ROW LEVEL SECURITY;
COMMENT ON TABLE public.expenses_ramp IS NULL;
```

`gbrain doctor` stops listing the table as exempt and goes back to checking
it like any other.

## Adding a gbrain table (contributors)

A new gbrain-owned table gets RLS in both places a brain can receive it. For
fresh installs, add `ALTER TABLE <table> ENABLE ROW LEVEL SECURITY;` to the
BYPASSRLS-guarded RLS block in `src/schema.sql`, then run
`bun run build:schema`; the generator keeps that block out of the PGLite
template by an explicit rule (PGLite has no role system). For existing
brains, the schema migration that creates the table
(`bun run new:migration <name>`, one file in `src/core/schema-migrations/`)
enables RLS too, with a `sqlFor: { pglite: ... }` variant that leaves it out.
The auto-RLS event trigger and doctor's `rls` check backstop a table that
slips through on Postgres, but they are the safety net, not the plan: the
trigger needs a superuser and is missing on many managed brains, and
`gbrain apply-migrations --yes` runs migrations without replaying
`src/schema.sql`. `test/e2e/rls-every-table-postgres.test.ts` checks every
public table after a fresh install and after that migrations-only upgrade,
both with the trigger inert, so a table that relies on either one fails it.

## Function search_path

Every plpgsql function gbrain installs pins `search_path = pg_catalog, public, pg_temp`,
so a same-named object in another schema can never change what the function
reads or writes. `pg_temp` is named last because PostgreSQL otherwise searches the
caller's temporary schema first for tables and views: a session, the owner included,
could shadow a purge or withdrawal ledger a guard reads with an empty temporary one of
the same name and store purged content again. On an older brain, migration v277 appends
`pg_temp` to every gbrain function it owns with `ALTER FUNCTION` (no body changes), and
`gbrain doctor` (`function_search_path`) names any function it could not change, with the
`ALTER FUNCTION` to run as its owner. Since migration v318 (gbrain#7632, gbrain#7659) a
write role that RLS keeps from reading a ledger is refused with `writer_coordinator_required`
(`unreadable_state`) on the writes that guard checks, instead of reading the ledger as empty
and letting purged or withdrawn content through; [docs/ENGINES.md](../ENGINES.md#purge-and-withdrawal-guards)
has the policies a scoped write role needs. The three fact-fingerprint functions
(`gbrain_fact_fingerprint`, `gbrain_fact_fingerprint_v1`,
`gbrain_fact_normalize`) are SQL functions that an index expression uses, so
they call `pg_catalog.`-qualified built-ins instead of pinning a setting (a
pinned setting would stop Postgres inlining them). Supabase's database linter
still reports those three under "Function Search Path Mutable"; that warning
is expected and safe to dismiss for them.

## PGLite

If you're on PGLite (the zero-config default), doctor skips this check
entirely: PGLite is embedded, single-user, and has no PostgREST in front of
it. The public-schema-exposure risk doesn't exist. You'll see:

```
rls: ok — Skipped (PGLite — no PostgREST exposure, RLS not applicable)
```

If you migrate to Supabase or self-hosted Postgres later, the check starts
running and will flag any table that came over without RLS.

## Self-hosted Postgres

If you're running Postgres without PostgREST in front, the anon-key exposure
doesn't apply. Doctor looks for an exposure signal before it fails the check:
the PostgREST role names (`anon`, `authenticated`, `authenticator`,
`service_role`) in `pg_roles`, or a Supabase database URL. With neither, a
table without RLS is a `warn`:

```
rls: warn — 1 table(s) WITHOUT Row Level Security: local_notes. No PostgREST
exposure detected (...), so this is a warning: enable RLS before putting
PostgREST or a similar API in front of the public schema. Fix: ALTER TABLE ...
```

The fix is still worth running: `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` is
harmless on any Postgres (it only constrains non-bypass roles, which gbrain
doesn't use), and the guard is in place if you add PostgREST later. Once one
of those roles exists, the same table fails the check.

**Say to your agent:** *"Check whether my brain's database tables are protected
before I expose it."*
