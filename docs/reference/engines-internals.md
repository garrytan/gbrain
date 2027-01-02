# Engine internals and operator reference

Deep architecture, Postgres RLS recipes, embedded-host API and pool diagnostics split out of the [Pluggable Engine Architecture](../ENGINES.md) user guide.

> **Transitional v1 internals vs. GBrain v2 direction:** Everything below documents GBrain v1's PGLite and PostgreSQL internals (`0` of their components are authorized for deletion). **GBrain v2** targets **one native Rust engine everywhere** (`local`, `server`, and `hosted`), retiring both PostgreSQL and PGLite once all seven independent evidence bars are satisfied; permanent three-engine parity is not the destination. See the [Rust Engine Roadmap](../architecture/rust-roadmap.md) for the reconciled retirement inventory and complexity-deletion review gate.

## Storage domains and engine-sql

Both engines speak the same SQL dialect, so a storage domain's SQL is written
once. `src/core/engine-sql/<domain>.ts` holds it; each engine method in that
domain is a one-line delegation. The domains migrated so far are the
`migrated` rows of `scripts/engine-sql-baseline.tsv`; the remaining rows of
that file are the engine members that still carry their own SQL, and the file
only shrinks (`check:engine-sql-ratchet` fails on a new SQL-bearing engine
member).

```
PGLiteEngine / PostgresEngine   one-line delegations; RLS scoping per method
      | get engineSql()         fresh adapter per access, never stored
      v
engine-sql/<domain>.ts          the domain's SQL once; sqlFragment composition;
      |                         ScopedRead / LegacyUnscopedRead brands; row kinds
      v
engine-sql/executor.ts          SqlExecutor: query / run / executeRaw / unsafe /
      |                         transaction; results as { rows, affectedRows }
      +--> dialect-pglite.ts    db.query on the engine's checkpoint-admitted handle
      +--> dialect-postgres.ts  runUnsafe(conn, sql, params, { prepare: true, simple: false })
```

The contract, each part pinned by a test listed in
[docs/TESTING.md, "Engine-sql"](../TESTING.md#engine-sql):

- **Lifetime.** `engineSql` reads the engine's current connection on every
  access. `transaction()` clones the engine with a swapped connection, so a
  stored executor would write outside the transaction.
- **Parameters.** Positional only, composed with `sqlFragment` (placeholders
  are numbered at render time). Arrays bind as `= ANY($n::type[])`, JSONB
  through `jsonbParam()`, vectors as a text literal with a `::vector` cast.
  Only constant text may be spliced (`check:engine-sql-dynamic`).
- **Results and errors.** `{ rows, affectedRows }`; driver errors pass through
  unchanged. Columns whose decoding differs between drivers are declared once
  per statement with `compileRowNormalizer`.
- **Capabilities.** Real engine differences are capabilities on the executor
  (`maxBindParamsPerStatement`, `transactionAdvisoryLocks`,
  `probesEmbeddingCast`), never `if (engine === ...)` in domain code.
- **RLS scope.** Every read declares how it is scoped: `ScopedRead` (runs
  inside `withScopedReadTransaction` on Postgres, see the RLS section below)
  or `LegacyUnscopedRead` (runs on the pool, obtained with
  `unscopedExecutor(executor, reason)`). The brands are unforgeable
  (`check:engine-sql-brands`).
- **Layering.** Nothing under `engine-sql/` imports an engine façade
  (`check:layering`); take the executor as a parameter.

Code that is genuinely dialect-specific stays in the engine or in
`src/core/pglite-engine/` / `src/core/postgres-engine/`, marked
`// engine-sql-ok: <reason>`. The forward-reference bootstrap both engines run
before replaying the schema blob is `engine-sql/bootstrap.ts`. A step-by-step
read and write example is in
[CONTRIBUTING.md, "Worked example"](../../CONTRIBUTING.md#worked-example-an-engine-sql-read-and-write).

## How search works across engines

```
                        +-------------------+
                        |  hybrid.ts        |
                        |  (RRF fusion +    |
                        |   dedup, shared)  |
                        +--------+----------+
                                 |
                    +------------+------------+
                    |                         |
           +--------v--------+       +--------v--------+
           | engine.search   |       | engine.search   |
           |   Keyword()     |       |   Vector()      |
           +-----------------+       +-----------------+
                    |                         |
        +-----------+-----------+   +---------+---------+
        |                       |   |                   |
+-------v-------+  +-------v---+   +-------v---+  +----v--------+
| Postgres:     |  | PGLite:   |   | Postgres: |  | PGLite:     |
| tsvector +    |  | tsvector +|   | pgvector  |  | pgvector    |
| ts_rank +     |  | ts_rank   |   | HNSW      |  | HNSW        |
| websearch_to_ |  | (same SQL)|   | cosine    |  | cosine      |
| tsquery       |  |           |   |           |  | (same SQL)  |
+---------------+  +-----------+   +-----------+  +-------------+
```

RRF fusion, multi-query expansion, and 4-layer dedup are engine-agnostic. They operate on `SearchResult[]` arrays. Only the raw keyword and vector searches are engine-specific.

## Postgres query-plan statistics


Current-projection filters use `(text_projection_revision = knowledge_revision)
IS TRUE` with matching expression statistics, rather than relying on the
planner's fixed column-equality estimate. Migration 160 creates and collects
those statistics; bulk import, sync, reindex and completed projection recovery
refresh them outside page locks. This also matters on PGLite, where an empty
initial schema sample cannot describe later imports. Maintenance needs an
authorized database role; an RLS-hidden statistics view is not evidence that
the object is absent. Highly selective queries may correctly choose an exact
plan. The [retrieval guide](../architecture/RETRIEVAL.md#named-thing-retrieval-per-page-pool--title--alias--evidence)
describes bounded candidate recovery and incomplete-result metadata.

On Postgres the same refresh also analyzes the page columns every search
filter reads (`deleted_at`, `source_id`, `type`, `slug`) and
`content_chunks(model, modality, page_id, body_generation)`, and an embed drain that embedded
anything analyzes those chunk columns once at its end (each ANALYZE bounded by
a 30 s statement and 2 s lock timeout). Without those statistics the vector
candidate statement sorts every eligible chunk instead of walking the HNSW
index, and at 1M chunks and above that sort runs past the 8 s vector budget,
so hybrid search falls back to keyword-only results until autovacuum
analyzes the tables. If a refresh is skipped (a lock, or a role that does not
own the tables), run `ANALYZE content_chunks(model, modality, page_id, body_generation)` and
`ANALYZE pages` as the table owner.

## Opt-in RLS source-scope binding (`GBRAIN_RLS_SCOPE_BINDING`)

Defense-in-depth layer for Postgres deployments that want the database itself
to enforce source isolation, in addition to the mandatory app-layer filters
(`sourceScopeOpts` — layer 1, always on).

**Mechanism.** With `GBRAIN_RLS_SCOPE_BINDING=1` (or `true`), the engine's
source-scoped read methods wrap their queries in a transaction that first runs
`SELECT set_config('app.scopes', $1, true)` — the value is a bound parameter
(federated `sourceIds` CSV > scalar `sourceId` > `'*'` for unscoped internal
reads), transaction-local (equivalent to `SET LOCAL`, which itself can't take
bound params). An RLS policy can then filter rows by
`current_setting('app.scopes', true)`.

**Default off.** With the env var unset, reads call through on the shared pool
with no per-read transaction and no pool-slot hold (the search methods keep
their own transaction for `SET LOCAL statement_timeout` and `jit = off`).

**Enabling it** (operator-managed SQL; gbrain ships no DDL for this):

```sql
ALTER TABLE pages ENABLE ROW LEVEL SECURITY;
CREATE POLICY pages_scope_filter ON pages
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));

-- Required: connections that don't run through the scoped read helper
-- (admin, autopilot, cycle, writes) must default to unscoped, or they
-- see zero rows once the policy exists:
ALTER ROLE <runtime-role> SET app.scopes = '*';

-- If the runtime role OWNS the table, RLS is skipped for it unless forced:
ALTER TABLE pages FORCE ROW LEVEL SECURITY;
```

Safe to enable in either order: the env var without a policy is a no-op
setting; a policy without the env var is enforced only via the role default.

**Honest caveat:** only read paths routed through the scoped helper carry a
per-request scope binding — unwrapped paths (writes, admin/maintenance reads)
run under the role default and are not backstopped per caller. This is layer 2;
the app-layer source filters remain layer 1 and stay mandatory. Behavioral pins
live in `test/postgres-engine-rls-scope.test.ts`.

**Segmented page tables.** A page over 1 MiB stored in segments (`pages.segmented_storage`)
keeps its text in `page_segment_texts`, its layout and headings in
`page_body_manifest`, uploads in progress in `page_body_stagings` /
`page_body_staging_parts` (with the segment texts each one holds in
`page_body_staging_texts`), view sizes in `page_view_digests`, and per-segment
derivation results (link candidates, window anchors) in `page_segment_derivations`,
with each page's derivation spend in `page_derivation_spend` and derivation purges
in progress in `page_segment_derivation_purges` / `page_segment_derivation_purge_pages`.
gbrain enables RLS on all ten on every schema replay, as it does on `pages` and
`content_chunks`, so with no policy a role that does not bypass RLS reads no row
of them. Title search, the source-scoped vector scan, the chunk windows search
reads around its hits, `get_chunks` and get_page check a chunk of a page stored
in segments against `page_body_manifest`. A restricted read role that can see
such a chunk (a segmented page of one of its sources) needs `SELECT` on it;
without it those reads fail with `permission_denied` (42501). A role that sees
no such chunk, as every role does while no page is segmented
(`pages.segmented_storage` is off by default), reads as before without the
grant (`test/e2e/segmented-switch-off-rls.test.ts`). Search and page reads also
check `needs_rederive` so cross-source derived pages marked after a purge stay
hidden; a restricted read role needs `SELECT` and `needs_rederive_scope_filter`
on `needs_rederive` (without `SELECT`, those reads fail closed with
`permission_denied` (42501); with `SELECT` and no permissive policy under RLS,
they also fail closed and return no rows). Grant it together with
these policies, never with an open one, or the role reads every source's segment
text. A scoped role then sees exactly the segment rows of its sources:

<!-- gbrain:segmented-rls-recipe:begin (applied verbatim by test/e2e/segmented-rls-scope.test.ts) -->
```sql
-- The pages_scope_filter predicate, on each table's own source_id.
CREATE POLICY page_segment_texts_scope_filter ON page_segment_texts
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY page_body_manifest_scope_filter ON page_body_manifest
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY page_body_stagings_scope_filter ON page_body_stagings
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
-- A write role records the texts each staging holds here; without a policy its
-- segmented writes are refused.
CREATE POLICY page_body_staging_texts_scope_filter ON page_body_staging_texts
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
-- Search joins sources; a scoped role sees its own.
CREATE POLICY sources_scope_filter ON sources
  USING (current_setting('app.scopes', true) = '*'
         OR id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
-- Search and page reads check needs_rederive to hide cross-source purged pages;
-- a scoped role sees marks for its own sources (and source-less marks).
CREATE POLICY needs_rederive_scope_filter ON needs_rederive
  USING (current_setting('app.scopes', true) = '*'
         OR source_id IS NULL
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
-- Fact reads check fact_withdrawals, derivation_inputs, slug_aliases, and
-- slug_rename_history to keep withdrawn facts and facts sourced from
-- restricted or suppressed pages hidden.
CREATE POLICY fact_withdrawals_scope_filter ON fact_withdrawals
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY derivation_inputs_scope_filter ON derivation_inputs
  USING (current_setting('app.scopes', true) = '*'
         OR source_id IS NULL
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY slug_aliases_scope_filter ON slug_aliases
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY slug_rename_history_scope_filter ON slug_rename_history
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
-- Fact reads also evaluate folder/lineage access rules and pending coverage;
-- keep USING (true) so a scoped role never hides rules and reveals covered pages.
CREATE POLICY access_policy_state_scope_filter ON access_policy_state FOR SELECT USING (true);
CREATE POLICY access_policy_state_stamp_lock_scope ON access_policy_state FOR UPDATE USING (true) WITH CHECK (false);
CREATE POLICY access_rules_scope_filter ON access_rules FOR SELECT USING (true);
CREATE POLICY access_pending_coverage_scope_filter ON access_pending_coverage FOR SELECT USING (true);
-- No source_id of their own: visible exactly when their staging or page is
-- (the pages policy filters the subquery). content_chunks holds every page's
-- chunk text, segmented or not.
CREATE POLICY page_body_staging_parts_scope_filter ON page_body_staging_parts
  USING (current_setting('app.scopes', true) = '*'
         OR EXISTS (SELECT 1 FROM page_body_stagings s WHERE s.id = staging_id));
CREATE POLICY page_view_digests_scope_filter ON page_view_digests
  USING (current_setting('app.scopes', true) = '*'
         OR EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id));
CREATE POLICY page_segment_derivations_scope_filter ON page_segment_derivations
  USING (current_setting('app.scopes', true) = '*'
         OR EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id));
CREATE POLICY content_chunks_scope_filter ON content_chunks
  USING (current_setting('app.scopes', true) = '*'
         OR EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id));
CREATE POLICY chunk_fts_scope_filter ON chunk_fts
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
-- A write role books segmented derivation spend and records derivation purges
-- here; without a policy those writes are refused.
CREATE POLICY page_derivation_spend_scope_filter ON page_derivation_spend
  USING (current_setting('app.scopes', true) = '*'
         OR EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id));
CREATE POLICY page_segment_derivation_purges_scope_filter ON page_segment_derivation_purges
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY page_segment_derivation_purge_pages_scope_filter ON page_segment_derivation_purge_pages
  USING (current_setting('app.scopes', true) = '*'
         OR EXISTS (SELECT 1 FROM page_segment_derivation_purges r WHERE r.request_id = page_segment_derivation_purge_pages.request_id));

-- A read role that searches and reads pages. The other tables it reads
-- (config, timeline_entries, facts, ...) need policies of their own.
GRANT SELECT ON pages, content_chunks, chunk_fts, page_body_manifest, page_segment_texts,
  page_view_digests, sources, needs_rederive, fact_withdrawals, derivation_inputs,
  slug_aliases, slug_rename_history, access_policy_state, access_rules,
  access_pending_coverage TO <reader-role>;

-- If the runtime role OWNS these tables, as for pages:
ALTER TABLE page_segment_texts FORCE ROW LEVEL SECURITY;
ALTER TABLE page_body_manifest FORCE ROW LEVEL SECURITY;
ALTER TABLE page_body_stagings FORCE ROW LEVEL SECURITY;
ALTER TABLE page_body_staging_parts FORCE ROW LEVEL SECURITY;
ALTER TABLE page_body_staging_texts FORCE ROW LEVEL SECURITY;
ALTER TABLE page_view_digests FORCE ROW LEVEL SECURITY;
ALTER TABLE page_segment_derivations FORCE ROW LEVEL SECURITY;
ALTER TABLE page_derivation_spend FORCE ROW LEVEL SECURITY;
ALTER TABLE page_segment_derivation_purges FORCE ROW LEVEL SECURITY;
ALTER TABLE page_segment_derivation_purge_pages FORCE ROW LEVEL SECURITY;
ALTER TABLE content_chunks FORCE ROW LEVEL SECURITY;
ALTER TABLE chunk_fts FORCE ROW LEVEL SECURITY;
ALTER TABLE needs_rederive FORCE ROW LEVEL SECURITY;
ALTER TABLE fact_withdrawals FORCE ROW LEVEL SECURITY;
ALTER TABLE derivation_inputs FORCE ROW LEVEL SECURITY;
ALTER TABLE slug_aliases FORCE ROW LEVEL SECURITY;
ALTER TABLE slug_rename_history FORCE ROW LEVEL SECURITY;
```
<!-- gbrain:segmented-rls-recipe:end -->

A role whose reads do not run through the scoped helper is scoped by its own
default (`ALTER ROLE <reader-role> SET app.scopes = 'source-a,source-b'`). The
policies read `app.scopes` only; the app-layer source filters stay layer 1.

A write role that does not own the tables needs `SELECT, INSERT, UPDATE, DELETE`
on all ten, as on any table a migration adds, even while no page is segmented:
purging soft-deleted pages, fact withdrawal (`forget_fact`, `purge_fact`), the
maintenance sweep's facts pass, doctor's credential check and the segment
storage sweep name them. Its ordinary writes (`put_page`, `remember`, sync
imports, their embedding and the unchanged-file check) do not, while it sees no
segmented chunk (`test/e2e/segmented-switch-off-write-role.test.ts`). With the
policies above it creates segmented pages and sees only its sources' rows
(`test/e2e/segmented-rls-scope.test.ts`).

<a id="owner-only-delete-triggers"></a>
**Owner-only delete triggers.** Rows derived from an owner-only source (an `imessage` source, or
one with `owner_only: true`) stay owner-only after their origin is gone. Since migration v322
(GST-3032) a `BEFORE DELETE` trigger on `sources`, `pages`, `facts`, `takes` and
`timeline_entries` records the deleted row and every row derived from it in `owner_only_marks`,
and reads treat a marked row, or one derived from a marked row, as owner-only. Nothing derived
is deleted. A take or timeline row counts as owner-only by its own lineage as well as its page's.
The first owner-only source (or mark) sets a one-way flag, a comment on `owner_only_marks`;
from then on the guard stays on even after the last owner-only source is removed. A brain that
never held owner-only data never reads `owner_only_marks`, so its logins need no new grant.
The triggers run as the deleting role. A role whose reads row-level security limits (a scoped
writer, or `FORCE ROW LEVEL SECURITY` on a table it owns) could miss derived rows: its delete
of a row it sees as owner-only is refused with `owner_only_lineage_unreadable` (delete it as
the table owner without `FORCE`, or as a `BYPASSRLS` login, and the derived rows are marked),
and its delete of a row it sees as open goes through but sets the `('*', 'row_security')`
mark, which closes owner-only lineage the way a missing trigger does. `CREATE TRIGGER` needs the table's owner: a table another role owns gets
no trigger, the migration run and `gbrain doctor` (`owner_only_marks_triggers`) name it with
`ALTER TABLE ... OWNER TO`, and `gbrain apply-migrations --force-schema` run by its owner
creates it. While a trigger is missing or disabled on a brain that holds an owner-only source or
a mark, owner-only lineage reads closed: every row with a recorded derivation input and every
synthesized concept or question counts as owner-only. It stays closed after the triggers are
back (a delete in the gap left no marks) until the owner, having checked what was deleted in
the gap, deletes the `('*', 'unguarded')` row by hand; the closed mode itself never adds a mark.

A scoped writer that keeps making permanent deletes (the recipe above) keeps owner-only lineage
closed: while a login whose reads row-level security limits makes permanent deletes on a brain
that holds owner-only data, every derived row and synthesized concept stays owner-only for
everyone but the owner. Deleting the `('*', 'row_security')` row does not end it, because that
login's next permanent delete sets it again. The ways out are to run permanent deletes as the
table owner (without `FORCE`) or a `BYPASSRLS` login, or to stop holding owner-only data:
remove the owner-only source and, once the rows derived from it may be read by others again,
its marks.

<a id="owner-only-marks-privileges"></a>**Privileges on `owner_only_marks`.** The table follows
the sibling pattern: row-level security on and no policy, so a role with only table privileges
(Supabase's `anon` and `authenticated`) neither reads nor adds a mark. No migration grants
anything. On a brain that has held owner-only data, every non-owner login that reads `sources`
needs `SELECT` (to read owner-only lineage exactly) and, if it makes permanent deletes,
`INSERT` on `owner_only_marks`, each with a permissive policy in the shape below (`USING (true)`,
and `WITH CHECK (true)` to add) and no restrictive policy that applies to it; any other policy
counts as none. Without them the login reads
owner-only lineage closed, never open and never an error, and its permanent deletes are
refused with `owner_only_marks_unwritable`, which names the grant. Nobody but the owner
removes a mark, and only the owner of `owner_only_marks` sets the flag, so the first
owner-only source is added by that role. `gbrain doctor` (`owner_only_marks_triggers`) names
each login that still needs the statements and prints them; the owner runs:

<!-- gbrain:owner-only-marks-recipe:begin (applied verbatim by test/e2e/owner-only-marks-scoped-login.test.ts) -->
```sql
-- A login that reads and makes permanent deletes (the writer role above):
GRANT SELECT, INSERT ON owner_only_marks TO <writer-role>;
CREATE POLICY owner_only_marks_read_<writer-role> ON owner_only_marks FOR SELECT TO <writer-role> USING (true);
CREATE POLICY owner_only_marks_add_<writer-role> ON owner_only_marks FOR INSERT TO <writer-role> WITH CHECK (true);
-- A read-only login (the reader role above) needs the read half only:
GRANT SELECT ON owner_only_marks TO <reader-role>;
CREATE POLICY owner_only_marks_read_<reader-role> ON owner_only_marks FOR SELECT TO <reader-role> USING (true);
```
<!-- gbrain:owner-only-marks-recipe:end -->

Owner-only lineage is read exactly only by a login whose reads of the lineage tables (`sources`,
`facts`, `derivation_inputs`, `links`, `pages`, `takes`, `timeline_entries`) are complete: the
table owner without `FORCE`, a `BYPASSRLS` login, or a login with a permissive `USING (true)`
policy and no restrictive one on each. On a brain that has held owner-only data any other login
reads it closed, never open and never an error: every row with a recorded derivation input,
every synthesized concept or question, every row in an owner-only source and every page or
fact whose source row the login cannot read counts as owner-only for it. So the scoped writer above, whose `pages` and `sources` policies read
`app.scopes`, sees every derived row as owner-only. A login that cannot read `derivation_inputs`
in full (the reader role above has only a source-scoped `derivation_inputs_scope_filter` policy, not a full `USING (true)` policy) sees every row as owner-only, also after the
last owner-only source is removed.

**Who must act.** Nobody has to: such a login reads closed, so owner-only data stays hidden
from it and nothing errors. An operator who runs a scoped login (the writer or reader role
above) on a brain that has held owner-only data, and wants that login to read derived rows
exactly again, so that a row derived only from open rows reads as open, gives it complete reads
of each lineage table `gbrain doctor` names for it (`owner_only_marks_triggers`, details
`closed_logins` and `lineage_sql`). As the table owner, for each named table:

```sql
GRANT SELECT ON public.<table> TO <login>;
DROP POLICY IF EXISTS gbrain_lineage_read_<login> ON public.<table>;
CREATE POLICY gbrain_lineage_read_<login> ON public.<table> FOR SELECT TO <login> USING (true);
```

Then drop any restrictive policy on those tables that applies to the login. This gives the
login every row of those tables, so it undoes the source scoping its own policies give it. That
trade is the operator's to make: no migration grants anything or adds a policy.

<a id="purge-and-withdrawal-guards"></a>
**Purge and withdrawal guards.** The guards that refuse purged content and keep withdrawn
facts withdrawn run as the writing role (`SECURITY INVOKER`) and read their ledgers
(`fact_purges`, `fact_withdrawals`, `take_purges`, `page_purges` and the derivation purge
tables) under that role's RLS. Since migration v318 (#7632, #7659) they fail closed: when
RLS applies to the writing role on a ledger and no permissive policy of the role covers it,
the guard refuses the write with `writer_coordinator_required: writer state is unreadable to
this database role` (P0001, relationship `unreadable_state`), whose `HINT` names the table
and the policy to add, instead of reading the ledger as empty and letting a purged claim,
take, page or derivation, or a withdrawn fact, through. The refused writes are fact inserts
and claim updates, fact re-activations, take writes, page content writes, segment derivation
writes, and page soft-deletes or segment retirements while the derivation purge tables are
unreadable. The owner (without `FORCE ROW LEVEL SECURITY`), a role that bypasses RLS, a
ledger without RLS and PGLite are not affected. A scoped write role needs these policies, on
top of the maintainer recipe below for `pages` and `sources`; they let it read only the
ledger rows of the sources it writes and change none:

<!-- gbrain:ledger-rls-recipe:begin (applied verbatim by test/guard-ledgers-fail-closed-7632.test.ts) -->
```sql
-- The ledgers of the writer's own sources, with the pages_scope_filter predicate.
CREATE POLICY fact_purges_writer_scope ON fact_purges FOR SELECT TO <writer-role>
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY fact_withdrawals_writer_scope ON fact_withdrawals FOR SELECT TO <writer-role>
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY take_purges_writer_scope ON take_purges FOR SELECT TO <writer-role>
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY page_purges_writer_scope ON page_purges FOR SELECT TO <writer-role>
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY page_segment_derivation_purges_writer_scope ON page_segment_derivation_purges FOR SELECT TO <writer-role>
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
-- The note a page leaving a running derivation sweep's scope leaves for that sweep.
CREATE POLICY page_segment_derivation_purge_pages_writer_note ON page_segment_derivation_purge_pages FOR INSERT TO <writer-role>
  WITH CHECK (EXISTS (SELECT 1 FROM page_segment_derivation_purges r
                      WHERE r.request_id = page_segment_derivation_purge_pages.request_id));
```
<!-- gbrain:ledger-rls-recipe:end -->

A bulk fact insert (the fence import in `src/core/engine-sql/facts.ts`) defers the withdrawal
stamp to the end of its statement, so when one of its rows matches a withdrawal the guard
updates that row in `facts`, and the write role then needs a permissive `UPDATE` policy on
`facts` covering the row, beside its `SELECT` policy, or the guard refuses the insert with the
same `writer_coordinator_required` error.

**Check that the upgrade replaced every guard.** Migrations v318, v321 and v350 can only replace a guard
function the role running them owns. A guard owned by another role is left as it was, and each
migration only names it in one stderr line. Left by v318, it still lets a scoped writer without
ledger policies through (`guards: N purge or withdrawal guard(s) still read their ledgers as empty ...`).
Left by v321, a facts guard still lacks the name-tag rule, so a claim forgotten or
purged under another subject can come back on a name tag (`guards: N purge or withdrawal guard(s)
keep their body from before name keys ...`). Left by v350, a withdrawal guard still lacks the scope-page
rule, so a claim forgotten on the scope page (`memory/scope`) and saved there again is stored active
(`guards: N withdrawal guard(s) keep their body from before the scope-page rule ...`). After upgrading, run this as any role that can read
the catalog. Every one of the seven rows must show `fails_closed = t`:

```sql
SELECT p.proname, pg_get_userbyid(p.proowner) AS owner,
       strpos(p.prosrc, 'row_security_active(') > 0 AS fails_closed
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.proname IN ('gbrain_guard_inserted_facts',
  'gbrain_preserve_fact_withdrawal', 'gbrain_refuse_purged_fact', 'gbrain_refuse_purged_take',
  'gbrain_refuse_purged_page', 'gbrain_refuse_purging_derivation', 'gbrain_mark_derivation_scope_entry')
ORDER BY 1;
```

For a row with `fails_closed = f`, connect as the role in its `owner` column and run
`ALTER FUNCTION public.<proname>() OWNER TO <the role gbrain migrates as>;`. Then run
`gbrain apply-migrations --yes`, or start gbrain: every migration run re-creates a guard that
is missing its check or its current body, provided the migrating role owns it. You can also run
gbrain once as the owning role instead. Run the query again to confirm. The query sees only the
ledger check, so a facts guard v321 or v350 left still shows `fails_closed = t`. On Postgres, `gbrain doctor`
(`guard_ledger_checks`) runs the same check, also checks the current body of the three facts guards
(`unbacked_page` in `gbrain_refuse_purged_fact`; in `gbrain_preserve_fact_withdrawal` and
`gbrain_guard_inserted_facts`, the scope-page test `source_markdown_slug, '') = 'memory/scope'`, since a
body from before v350 already holds the plain `memory/scope` text), and names each guard left behind with its owner, and the fix:
`gbrain apply-migrations --yes` when the doctor's role may re-create it, else the
`ALTER FUNCTION ... OWNER TO` SQL to run as the owning role first.

The segmented storage recipe above already covers the two derivation purge tables for a
role it applies to. A policy that filters out ledger rows of a source the role writes hides
them from the guard, as before. Every gbrain function that pins a search_path ends it with
`pg_temp` (migration v277, #7632), so a session's temp table or view named like a ledger
cannot hide it from a guard; before, any session, the owner included, could store purged
content that way. Each definition outside
`src/core/schema-migrations/` pins `pg_catalog, public, pg_temp` itself (`bun run check:search-path`
fails one that does not, or a pinned function missing from `PINNED_FUNCTION_NAMES`), so a schema
replay keeps it; historical migration bodies still pin the old path, so every migration run ends by
putting `pg_temp` back (`hardenFunctionSearchPaths` in `src/core/function-search-path.ts`), and the
schema blob's generated hardening region must stay its last statement. Where the migrating role
does not own a function, the run that applies migrations names it on stderr and leaves it;
`gbrain doctor` (`function_search_path`) prints the schema-qualified `ALTER FUNCTION` to run as its
owner, or `gbrain apply-migrations --yes` below v277 ([function search path](../guides/troubleshooting.md#function-search-path);
`test/e2e/function-search-path-postgres.test.ts`).

<a id="writer-protocol-fences"></a>
**Writer-protocol fences.** The managed-writer guard, the persistence protocol floor, protocol
activation and the Git-canonical source counter also run as the writing role and read their state
under its RLS. Since migration v278 (#7636) they fail closed: a role that cannot see the
`persistence_brain` row is refused on every guarded write, managed brain or not, instead of being
treated as unmanaged. The message is `writer_coordinator_required: writer state is unreadable to
this database role`: the managed-writer guard raises it as P0001, the request, effect and
activation guards of the persistence protocol as SQLSTATE 42501. During a coordinated write's
publication either one is stored on the receipt as `writer_coordinator_required` (relationship
`unreadable_state`, the role remedy, and the owner-only `error_detail.state` naming the table; since
#7777 for the protocol guards, #7780 for the state and remedy). A protocol guard's
refusal outside publication (write admission, protocol activation) reaches the command as that
database error, which gbrain's generic database output labels `permission_denied` with grant
advice: the code at the start of the message names the refusal. On a managed brain the same refusal covers, for a writer without the git protocol, a
hidden `git_canonical_brain` row and, while the brain has any Git-canonical source, a hidden
target or old source row whether or not that source is Git-canonical; and a hidden page row behind a tag,
timeline entry or take. Protocol activation (row-level security on `sources`, `persistence_requests`,
`persistence_effects`, `persistence_worktrees` or `persistence_source_bindings`) and a change to
which sources are Git-canonical (row-level security on `sources`) refuse any role it applies to,
whatever its policies; only the table owner (without `FORCE ROW LEVEL SECURITY`) or a role that
bypasses RLS passes them ([write refusals](../guides/write-refusals.md#writer-coordinator-required);
`test/writer-fence-fail-closed-7636.test.ts`).

<a id="derived-state-maintainers"></a>**Derived-state maintainers.** Eight triggers keep derived state as the writing role:
deleting a page removes its `page_retrievals` rows, soft-deleting or moving it clears its
`extract_atoms_page_state` rows, a tag write moves its page's revision, a `page_versions` row copies the page's
trust tier and writer, a page update re-indexes its `timeline_entries` text, a page write queues or drops its
`page_projection_jobs` row (reading `sources`), and a trust-relevant change bumps `trust_policy_state`. Since
migration v281 (#7637) each refuses with `writer_coordinator_required` (relationship `unreadable_state`, the error
names the table) when row-level security applies to the role on a table it needs and no permissive policy for the role
covers a command it runs there. Before, such a role kept stale derived state (a deleted page's retrieval rows stayed)
or failed with a raw RLS error. The owner (without `FORCE ROW LEVEL SECURITY`) and a role that bypasses RLS are not
affected. The guest-source guard in the trust trigger and guest admission read `guest_sources` the same way: since
migration v314 a role that row-level security keeps from reading it is refused (`writer_coordinator_required`,
`unreadable_state`, state `guest_sources`) on every page, fact, take and timeline write, because it cannot tell a guest
source from an ordinary one. A scoped write role that does not own these tables needs these policies; the maintainer tables hold ids,
timestamps and counters but no page text, so the writer sees every row, and a policy that filters them would leave the
rows it hides stale:

<!-- gbrain:maintainer-rls-recipe:begin (applied verbatim by test/derived-state-maintainers-7637.test.ts) -->
```sql
-- The writer's own pages and sources, with the pages_scope_filter predicate.
-- Tag writes update the page revision; version rows and the projection queue
-- read the page and its source.
CREATE POLICY pages_writer_scope ON pages FOR ALL TO <writer-role>
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')))
  WITH CHECK (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
CREATE POLICY sources_writer_scope ON sources FOR SELECT TO <writer-role>
  USING (current_setting('app.scopes', true) = '*'
         OR id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
-- The timeline text a page update indexes: the entries of pages the writer sees.
CREATE POLICY timeline_entries_writer_scope ON timeline_entries FOR SELECT TO <writer-role>
  USING (EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id));
-- Derived state with no page text: every row, so a deleted page's rows go too.
CREATE POLICY page_retrievals_writer ON page_retrievals FOR ALL TO <writer-role>
  USING (true) WITH CHECK (true);
CREATE POLICY extract_atoms_page_state_writer ON extract_atoms_page_state FOR ALL TO <writer-role>
  USING (true) WITH CHECK (true);
CREATE POLICY page_projection_jobs_writer ON page_projection_jobs FOR ALL TO <writer-role>
  USING (true) WITH CHECK (true);
CREATE POLICY trust_policy_state_writer ON trust_policy_state FOR ALL TO <writer-role>
  USING (true) WITH CHECK (true);
-- Skinny Postgres keyword FTS projection (v354); kept in sync by triggers on content_chunks and pages.
CREATE POLICY content_chunks_writer_scope ON content_chunks FOR ALL TO <writer-role>
  USING (EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id))
  WITH CHECK (EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id));
CREATE POLICY chunk_fts_writer_scope ON chunk_fts FOR ALL TO <writer-role>
  USING (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')))
  WITH CHECK (current_setting('app.scopes', true) = '*'
         OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')));
-- Which sources are guest sources and who writes them: every row, read only.
CREATE POLICY guest_sources_writer ON guest_sources FOR SELECT TO <writer-role>
  USING (true);
```
<!-- gbrain:maintainer-rls-recipe:end -->

<a id="folder-access-tables"></a>**Folder access tables.** A page write stamps the folder rules covering its slug
from `access_policy_state` and `access_rules`, and remote reads hide the prefixes listed in
`access_pending_coverage`, all as the database role doing the write or read. A role that row-level security keeps
from reading those tables never reads them as "no rule": the stamp refuses the write with
`writer_coordinator_required` (relationship `unreadable_state`, naming the table), and reads treat every page as
under a pending prefix, so nothing is shown. The owner (without `FORCE ROW LEVEL SECURITY`) and a role that
bypasses RLS are not affected, and `gbrain access` rule commands refuse such a role with `permission_denied`. A scoped
role that writes or serves pages needs these policies; they let it read the rules and lock a source's policy row while
stamping, but not change either. Row-level security does not cover TRUNCATE or triggers, so the recipe also revokes
those. A policy that filters these rows hides rules from the role and so reveals the pages under them: keep `USING (true)`. The folder-rule lineage test also reads `slug_rename_history` (every slug a renamed page has had), which renames write; a role that cannot read it reads every page as covered, so a scoped reader needs at least the source-scoped `SELECT` policy from `Segmented page tables` above and a scoped writer needs a `USING (true)` policy there like the other tables it writes. The recipe for the three access tables:

<!-- gbrain:access-rls-recipe:begin (applied verbatim by test/access-folder-scoped-role.test.ts) -->
```sql
CREATE POLICY access_policy_state_reader ON access_policy_state FOR SELECT TO <writer-role> USING (true);
CREATE POLICY access_policy_state_stamp_lock ON access_policy_state FOR UPDATE TO <writer-role>
  USING (true) WITH CHECK (false);
CREATE POLICY access_rules_reader ON access_rules FOR SELECT TO <writer-role> USING (true);
CREATE POLICY access_pending_coverage_reader ON access_pending_coverage FOR SELECT TO <writer-role> USING (true);
REVOKE TRUNCATE, TRIGGER, REFERENCES ON access_policy_state, access_rules, access_pending_coverage FROM <writer-role>;
```
<!-- gbrain:access-rls-recipe:end -->

A row of `access_pending_coverage` can also say that a source is closed after a
restore (`detail.purge_replay`). Migration v361 adds a trigger that keeps that part
through any delete, insert or update of the row, such as the folder-rule statements
of an older version, which then succeed with a warning. Only `gbrain beliefs open`
sets `gbrain.open_closed_source` in its transaction and takes it away. A role that
cannot read the row finds the closed sources in `config`, under
`purge_replay.closed.<source>`.

**In engine-sql.** A read in a migrated domain takes a `ScopedRead` when it
runs through this helper and a `LegacyUnscopedRead` when it runs on the pool
(`src/core/engine-sql/brands.ts`); the engine obtains the branded executor, so
the type system keeps each read's scoping as it is. Moving a read from
unscoped to scoped adds a transaction and a pool hold per read with the flag
on, so it is a deliberate change with its own load test, never a drive-by.
The non-owner `NOBYPASSRLS` isolation test is
`test/e2e/engine-sql-rls-scope.test.ts`.

## Opening an engine from settings (experimental)

`openEngine(settings)` (`src/core/engine-open.ts`, exported as `gbrain/engine-open`) creates and connects an engine
from one value, for a host that embeds several brains in one process or keeps its settings somewhere other than
`~/.gbrain`. It is off by default and refuses unless `settings.embedded_core === true` (`embedded_core_required`).
The CLI, `gbrain serve` and mounts never call it and behave exactly as before.

```ts
import { openEngine } from 'gbrain/engine-open';

const engine = await openEngine({
  embedded_core: true,
  engine: 'postgres',
  database: { url, directUrl },        // PGLite: { path }, or none for an in-memory brain
  pool: { max: 4 },                    // this engine's own pool (default 4), never the db.ts singleton
  host: { id: hostId },                // required UUID: the persistence host identity
  writer: { id, credential, lane: 'stdio' },
  embedding: { model: 'voyage:voyage-4', dimensions: 1024 },
  ai: { providers: { voyage: { apiKey } }, models: { chat } },
});
await engine.initSchema();             // the host migrates; a connect never does
await engine.disconnect();
```

What the settings decide, with nothing read from a config file, an environment variable, the home directory or the
working directory:

- **Connection.** The direct (DDL/session) pool uses only
  `database.directUrl`, or the route a known pooler URL derives; `GBRAIN_DIRECT_DATABASE_URL` is never consulted.
  Each URL must be one single-host URL naming its host, user and database (`engine_settings_invalid` otherwise).
  Both pools pass every connection field to the driver (port 5432 when unnamed; no password when the URL has none),
  so no `PG*` variable picks the server or credentials. The statement-description cache stays in the process
  instead of `<home>/cache/pg-types` unless a CLI-path pool to the same database shares the process. PGLite skips the
  `GBRAIN_PGLITE_SNAPSHOT` fast path.
- **Host identity.** `hostIdFor(engine)` (`src/core/persistence/identity.ts`) answers `host.id` for the engine and
  everything sharing its `engineKey`; every host-id read in `src/core` goes through it (two CLI-only sites
  excepted), and for any other engine it is `localHostId()`. No `host.json` is read or minted; no id refuses
  `engine_host_missing`. The consumer heartbeat records `embedded:<host-id>`, read as identity given at open.
- **Writer.** An unauthenticated write uses `settings.writer` for its lane (a remote call needs a `stdio` writer, a
  local one `cli`), registered in `persistence_local_writers` on first use with the default read/write ceiling. An
  existing registration keeps its own ceiling, another credential or lane under the id refuses `permission_denied`,
  and a revoked one is never replaced. Engines that make their first write at the same moment register the writer once;
  a credential already registered under another id refuses `permission_denied`. No `<brain>.<lane>.json` file is read or minted; with no writer for the lane
  the write refuses `writer_registration_required`.
- **Embedding identity.** `initSchema()` seeds a fresh brain from `settings.embedding` (else the built-in default),
  never from the process gateway, and refuses `engine_embedding_mismatch` on a database that records another model
  or width.
- **AI gateway.** Embed, chat, expansion and rerank calls use only `settings.ai` (`providers`: id to
  `{ apiKey, baseUrl }`; `models`: chat, expansion, reranker) and `settings.embedding`, never a `process.env`
  key, the config file or the process gateway. An unnamed provider refuses `engine_scope_missing` and nothing is
  sent. Operations, persistence consumers, minion jobs, `POST /mcp`, `hybridSearch` and the import paths enter
  their engine's scope; wrap any other direct call in `withEngineScope(engine, fn)`. With an embedded engine open,
  a call in no scope refuses `engine_scope_required`; `withLocalScope(fn)` (the CLI, serve and jobs enter it) uses
  the process gateway. Batch shrink, no-key and structured-output memory, usage rows and the alias policy are per
  engine. Query embeddings are cached per engine until close, unless `cache_namespace` (a host's name for
  one tenant database) keeps them warm; a new key starts cold.
- **Read back.** `embeddedSettings(engine)` returns a frozen copy with no secrets.
- **Close.** `disconnect()` closes the engine for good and drops its settings, even while a reconnect is in flight
  (any pool that reconnect builds is ended). A later `connect()` or `reconnect()` refuses `engine_closed`; call
  `openEngine` again instead.
- **Files.** File ops use `settings.storage` (local, or s3 with an endpoint) and its key `prefix`.

Still process-wide: CLI file storage, transcription, the AI call log and timeouts, `GBRAIN_*` tuning variables (pool lifetime,
connect and session timeouts, `GBRAIN_PREPARE`, `GBRAIN_DIRECT_POOL_SIZE`, `GBRAIN_DISABLE_DIRECT_POOL`,
`GBRAIN_RLS_SCOPE_BINDING`, the PGLite close watchdog), `PG*` TLS and tuning
variables, the connection-events audit log, and operation-level
config reads (content-sanity screening, schema-pack resolution, the embedding switch on publication). None of them
picks an engine's database, host identity, writer, embedding identity or AI keys. A source with a git checkout keeps its native coordination lock under the
process's persistence home.

### Upgrading an embedded host

- Unscoped AI calls refuse `engine_scope_required` even after `configureGateway`; wrap them as above.
- `openEngine` refuses an unknown settings key, top-level or nested (`engine_settings_invalid` names it).
- `examples/embedded-two-brains.ts` is a two-brain host on package exports only: `bun examples/embedded-two-brains.ts`.

## Canonical schema sources

> **Transitional v1 schema chain:** This SQL DDL pipeline (`src/schema.sql` plus sequential migrations and runner/registry modules) remains active for GBrain v1 PGLite and PostgreSQL deployments today (`0` components authorized for deletion). Under GBrain v2, the SQL migration chain is scheduled for retirement once both SQL engines exit and strictly disposable, rebuildable Rust indexes are independently verified ([reconciled retirement inventory](../architecture/rust-roadmap.md#reconciled-transitional-retirement-inventory)).

Schema DDL text has one hand-edited copy. `bun run build:schema`
(`scripts/build-schema.ts`) generates everything else in a fixed order:

```
TS fragment modules (canonical for their tables) ─┐
src/schema.sql (canonical for every other table) ─┴─> src/schema.sql BEGIN/END GENERATED regions
                                                        ├─> src/core/schema-embedded.generated.ts (Postgres blob)
                                                        └─> src/core/pglite-schema.generated.ts   (PGLite template)
```

- **Fragments** (`FRAGMENTS` in the generator): `grants/schema.ts`, `facts/withdrawal-schema.ts`,
  `lease-schema.ts`, `page-state/schema.ts`, `persistence/schema.ts`,
  `page-state/projection-schema.ts`, `persistence/topology-schema.ts`,
  `company-brain/receipt-schema.ts`, `shared-skills/schema-all.ts`. Migrations import the same
  constants, so a fragment is also the migration text. Each has one region in `src/schema.sql`
  whose banner names the file to edit; never edit inside a region.
- **PGLite template**: every `src/schema.sql` statement and fragment, transformed by explicit
  capability rules (`PGLITE_RULES`, `PGLITE_DO_BLOCKS`, `PGLITE_ADDITIONS`, each with a reason).
  `getPGLiteSchema(dims, model)` fills `__EMBEDDING_DIMS__` / `__EMBEDDING_MODEL__` and applies the
  chunk-index and FTS-language policies at runtime. An unknown statement kind, an unclassified
  `DO` block, or a rule that no longer matches fails the build.
- **Guards**: `check:schema-fresh` regenerates the whole chain into a temp dir and names the source
  to edit on drift; the catalog goldens (`test/schema-catalog-golden.test.ts`,
  `test/e2e/schema-catalog-golden.test.ts`) and `test/pglite-upgrade-replay.test.ts` pin the end
  state.

Engine differences in the bootstrap (not reconciled; changing them is a schema change):
`file_migration_ledger` is Postgres-only. PGLite gets `code_edges_chunk`, `code_edges_symbol`,
`dream_verdicts`, `sources.chunker_version`, the `content_chunks` code-symbol and `search_vector`
columns (with their indexes and trigger), `pages_generation_idx` and `idx_pages_updated_at_desc`
from migrations. Postgres gets `slug_aliases`, `page_aliases`, the `page_links` view and
`persistence_requests_database_pending` from migrations.

Worked examples:

1. **Add a column or index to a hand-written table** (say `pages.foo`). Scaffold the migration
   (`bun run new:migration add_pages_foo`: `ALTER TABLE pages ADD COLUMN IF NOT EXISTS foo TEXT;`,
   and for an index on Postgres `CREATE INDEX CONCURRENTLY` with `transaction: false` plus a plain
   `sqlFor.pglite`). Add the column to the `pages` `CREATE TABLE` in `src/schema.sql` so fresh
   installs get it, then `bun run build:schema`; both blobs follow.
2. **Add a table.** Put its `CREATE TABLE` in `src/schema.sql` and create it in a migration. If
   migrations and the blob should share one text, make it a TS fragment instead: export the SQL
   constant, import it from the migration, add a `FRAGMENTS` entry and an empty region
   (`-- BEGIN GENERATED from <path> (<CONST>). ...` / `-- END GENERATED from <path> (<CONST>)`)
   where the table belongs, then `bun run build:schema`. A Postgres-only table gets a
   `PGLITE_RULES` drop entry with its reason.
3. **When the forward-reference bootstrap changes.** Existing brains replay the blob before
   migrations run. If the blob gains an index, FK, trigger or view that references a column an
   older brain may lack, add that column's probe and `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`
   to the forward-reference bootstrap both engines run (`src/core/engine-sql/bootstrap.ts`:
   probe, gap, DDL). A partial index's `WHERE` predicate and `INCLUDE` list count as references (an
   index filtering on a column a later migration adds wedges the replay). A column only defined in a
   `CREATE TABLE` needs no bootstrap entry. `test/schema-bootstrap-coverage.test.ts` names any gap.
   The schema-history upgrade tests (`test/schema-history-upgrade.slow.test.ts` on PGLite,
   `test/e2e/schema-history-upgrade.test.ts` on Postgres) upgrade a stored fresh brain of each release
   from schema v260 on (`test/fixtures/schema-history/`, written by
   `scripts/capture-schema-history-fixture.ts`) and compare the result with a fresh install.

## Direct pool sizing and transaction diagnostics

<a id="direct-pool-by-command"></a>The direct pool's size follows the command.
`gbrain serve`, `gbrain jobs`, `gbrain autopilot` and `gbrain sync --watch`
open up to 3 direct connections. A command that exits but owns writes or takes
a lease (`sync`, `put`, `import`, `dream`, `cycle`, `sources`, `mcp`,
`migrate-graduation`) and the diagnostics that report the route (`doctor`,
`engine`) open 1. Every other command routes nothing through the direct pool:
its statements use the ordinary pool, as with `GBRAIN_DISABLE_DIRECT_POOL=1`.
Two exceptions keep the direct route for it: applying pending schema
migrations (one connection, for the session advisory lock and the 30-minute
statement timeout), and taking a lease such as an embed or extract lock
(the command then opens 1, so the lease heartbeat keeps its own connection).
`GBRAIN_DIRECT_POOL_SIZE` still sets the size wherever a direct pool opens.
`GBRAIN_DIRECT_POOL_BY_COMMAND=0` restores the earlier behavior: every command
may open the full 3-connection direct pool.

When the combined connection count from [pool sizing](../ENGINES.md#pool-sizing) does not fit, run fewer long-running processes (for example one
shared `gbrain serve --http` instead of one stdio `serve` per agent session),
or raise the pooler's limit. Do not lower a long-running process below 6.

`gbrain doctor` check `session_lane_budget` (read-only) counts this role's
connections in `pg_stat_activity` across every process, by process kind
(`serve`, `sync`, `jobs`, … from the `gbrain <kind>:<pid>:<nonce>`
connection name) and host, and warns at 80% of the limit with the kinds
holding the most. Postgres cannot read a pooler's per-role limit, so behind a
Supabase pooler set `GBRAIN_SESSION_LANE_LIMIT` to the project's `pool_size`;
without it the check reports the counts only. Without a pooler the limit is
`max_connections` less the reserved slots. Behind a pooler the count is an
upper bound: connections that bypass it (a direct `db.<ref>` host) count too,
and a transaction pooler's server connections carry its own name, so they are
counted apart, not attributed to a process.

With a direct route configured, the persistence consumer's own tick
statements (idle probe, switch read, recovery and expired-claim scans,
capacity marking) take the direct pool beside the claims, renewals and the
heartbeat, so a transaction-mode pooler never sits between the owner and its
bookkeeping (#6317; `gbrain sources writer status --json` shows
`connection.lane: direct`). `GBRAIN_CONSUMER_DIRECT_LANE=0` keeps those scans
on the ordinary pool when the direct pool is too small for them.
`pool_exhausted` errors (SQLSTATE `53300`) and the
[serve boot timeout](#serve-boot-timeout) print this guidance.

<a id="serve-boot-timeout"></a>**`serve_boot_timeout`** (stderr, exit 1).
`gbrain serve` made no boot progress for `GBRAIN_SERVE_BOOT_TIMEOUT_SECONDS`
(default 60; 0 disables), so it released the database and exited. The window
restarts at every boot phase, progress note and answered request, so a large
brain whose boot is slow but advancing is never stopped; the line also says how long the
boot had been running. The line
names the boot phase that never finished (`source_preflight`,
`writeback_config`, `mcp_connect`, `source_scope`, `persistence_consumer`,
`resolve_ipc_bind`, `startup_sweep`) and the pool pressure
(`pool=<tracked checkouts>/<pool max>`). When the pool is below 6 or saturated,
the fix is `export GBRAIN_POOL_SIZE=6` plus [pooler sizing](../ENGINES.md#pool-sizing); otherwise
check the configured provider endpoints for the named phase, or raise the
timeout.

### Pool and transaction diagnostics

These warn lines and errors come from the Postgres engine's connection pools.
Each one names a stable code, its cause, a command and this anchor.

<a id="pg-connection-poisoned"></a>**`pg_connection_poisoned`** (warn).
A pooled connection came back to the pool inside a transaction (ReadyForQuery
status `T`) or a failed one (`E`), usually because a caller released a reserved
connection without `COMMIT` or `ROLLBACK`. The driver terminates that connection
instead of reusing it, so later statements never run inside the leftover
transaction and never fail with SQLSTATE `25P02`. Queued statements move to a
fresh connection. The line names the status byte and the pool (`read` or
`direct`) and carries no query text. `getPoolDiagnostics().poisonedDiscards`
counts discards per engine. There is no opt-out. Nothing needs to be repaired;
if the line repeats, run `gbrain doctor --json` and report the warn lines with
the operations that preceded them. A pool created with `max: 1` keeps the
driver's documented single-connection idiom (`BEGIN` as an ordinary query)
for unreserved statements.

<a id="schema-lock-blocked"></a>**`schema_lock_blocked`** (error, retryable).
A schema step waited its `lock_timeout` for a table lock another session holds
and stopped instead of hanging (#5227). `gbrain init` and `upgrade` replay
`schema.sql` on the reserved DDL backend; every `ALTER TABLE` there takes an
ACCESS EXCLUSIVE lock even as a no-op, so one open transaction in another
client (idle in transaction, a stuck job) used to park the whole command in
`wait_event_type=Lock` with no output. The replay runs under a session-level
`lock_timeout` on that backend (`GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS`, default
60; the value found before is restored on release, so a pooled backend never
leaks it), a transaction-wrapped migration binds the same wait with
`SET LOCAL lock_timeout`, and a `transaction: false` migration sets and
restores it on its own reserved backend. Handler migrations and the
post-migration `verifySchema` run outside the bound: they issue their own
statements (`CREATE INDEX CONCURRENTLY` cannot run in a transaction) and stay
as they were. While the wait is active a separate one-backend connection
samples `pg_blocking_pids()` of the waiting backend once, so the refusal names
the blocking sessions by pid, `application_name`, state and transaction age;
after the cancel the blocker may already be gone, and the message says when the
sample came late. Query text is never read or shown. `detail` names the step
(`replay`, `migration v<N>`). The RLS block skips tables whose
`relrowsecurity` is already set, so a re-run on a live brain no longer takes
ACCESS EXCLUSIVE on them. `init` retries a blocked step a few times with a
short backoff (`init-schema-retry.ts`); a lock that never clears is a bounded
failure, not a hang. Fix: let the named session finish or, with the user's
agreement, end it on the database host with `SELECT pg_terminate_backend(<pid>)`,
then rerun the same command. Test: `test/e2e/init-schema-lock-blocked.test.ts`.

<a id="pg-connection-stuck"></a>**`pg_connection_stuck`** (warn). A pooled
statement ran past its in-flight budget, either with nothing coming back from
the server (`reason=idle`) or while bytes kept arriving (`reason=age`, #6543),
so the vendored driver retired that connection:
the statement and every statement queued behind it failed with the driver error
`CONNECTION_STUCK`, the connection left the pool before its socket closed, and
the pool reconnected on its own (#6383). Usually only a wedged connection
reaches the budget: a pipeline the client and server no longer agree on, a
transaction-mode pooler that swallowed a `CancelRequest` and left the backend
in `ClientRead`, or a dead peer. It is not proof: behind a transaction-mode
pooler (port 6543) the startup `statement_timeout` never reaches the backend
(`SHOW statement_timeout` reads `0`; `/health?deep=1` reports it as
`transport.session_timeouts_not_applied`), so a legitimately slow statement can
reach the budget too (#6543). The budget is the pool's own startup `statement_timeout` (5 min on
the read pool, 30 min on the direct pool, `GBRAIN_STATEMENT_TIMEOUT` for the
read pool) plus `GBRAIN_PG_STUCK_GRACE_MS` (default `30000`); it follows the
configured timeout even through a pooler that drops the startup parameter, and
`GBRAIN_PG_STUCK_GRACE_MS=0` or `off` disables the watchdog. Two clocks run
against it: the idle clock restarts on every byte the server sends, the age
clock never does, so a statement that keeps streaming rows or notices past the
budget is retired too. The budget is derived per statement and travels with the
operation: a statement after a `SET [LOCAL] statement_timeout` or
`set_config('statement_timeout', …)` on its connection (inside a transaction,
on a reserved connection, or in the same simple query) gets
`max(budget, that timeout + grace)`, and a declared `0` (an index build, a bulk
copy) has no cap. The driver reads the declaration from the statements it
sends, so it holds behind a transaction-mode pooler that never applies a
session `SET`; a transaction's `SET LOCAL` ends with it, `RESET` restores the
pool's budget. An operation that must run longer declares its own timeout that
way; `GBRAIN_STATEMENT_TIMEOUT` raises it for every read-pool statement. The
line names the pool, `reason`, `age_ms`, `budget_ms` (that statement's own
cap), `queued` (statements that failed with it) and the statement by first
keyword and table (`sql=SELECT_pages`), never its text or parameters. `getPoolDiagnostics().stuckDiscards` counts retirements per
engine; `/health?deep=1` reports them as `stuck_discards`. Retry the failed
call; if the line repeats, run `gbrain doctor --json` and report the warn lines
with the operations that preceded them.

<a id="postgres-outage"></a>**When Postgres can't be reached.** The vendored
driver keeps one state per address for every pool in the process. After a dial
failed and with no connection left, one dial at a time looks for the server and
statements wait for it: through the first 2 seconds of an outage, so a quick
restart is waited for, and after that only until the current dial fails, 2
seconds at most. When dials get no
answer at all, a statement within 500 ms of one is refused at once. A server
that is still starting counts as out of reach; one that refuses for another
reason ends the outage, and callers get its reason.
None of these was sent. The first dial that gets through ends the outage, with
no restart of `gbrain serve`. When the server dropped packets rather than
refusing, that can take until the dial in progress times out (10 seconds). A connection that goes silent without closing is
checked after 5 seconds: if the address answers no new connection in two tries
of 4 seconds, the driver gives the connection up (`pg_connection_stuck
reason=unreachable`). A slow statement on a server that still answers keeps its
budget, and so does one that declared a longer `statement_timeout`.

A write refused before anything of it was sent says `Nothing was saved` and
carries `not_admitted: true`. One whose statement may have reached the server
never says that: repeat it with the same `request_id`, which is saved once. On
PGLite every statement counts as sent.

Only an error the database raised is reported as a database outage: the driver
marks its errors where they are thrown, and a SQLSTATE counts too. A write that
saved something and then lost a model or another service names that failure
instead, whatever its text says, and tells you to read what it was to change
before you repeat it (`src/core/call-reach.ts`).

A stdio call that can't read which source it belongs to because the database is
gone is refused, not run against `default`.

<a id="pg-connection-desync"></a>**`pg_connection_desync`** (warn). A statement's
answer (columns, rows, a completion, a parse or bind acknowledgement, or a
statement error) arrived on a pooled connection with no statement waiting for
it, so the client and the server no longer agreed on which answer belonged to
which statement. The vendored driver retired that connection, statements
queued on it failed with a connection error, and the pool reconnected on its
own. The line names the pool, the message type, the driver's connection id and
the last statement written on it by first keyword and table, never its text or
parameters. Notices, notifications and parameter changes never trigger it.
`getPoolDiagnostics().desyncDiscards` counts retirements per engine;
`/health?deep=1` reports them as `desync_discards`.

<a id="pg-connection-recovery-failed"></a>**`pg_connection_recovery_failed`**
(warn). A connection the driver retired after an incident (stuck, desynced, or
closed under running statements, for example by `pg_terminate_backend` or a
pooler reap) could not reconnect; statements waiting for it failed with the
connect error, and the next statement retries. The line names the pool, the
driver's connection id, the incident (`cause=stuck|desync|closed`) and the
error code. `getPoolDiagnostics()` counts reconnects of retired connections as
`recovered` and failures as `recoveryFailed`; `/health?deep=1` reports them as
`recovered` and `recovery_failed` (#6543). A resident `gbrain serve` writes its
stuck, desync and recovery events to the pool-recovery audit
(`~/.gbrain/audit/pool-recovery-YYYY-Www.jsonl`), so
`gbrain doctor --only pool_reap_health` fails on a recovery failure and warns
on a stuck or desynced connection in the last hour.
Retry the failed call; if the line repeats, run `gbrain doctor --json` and
report the warn lines.

<a id="pg-statement-build-failed"></a>**`pg_statement_build_failed`** (warn). A
statement could not be built from its parameters (`error=UNDEFINED_VALUE`: a
parameter was `undefined`; `error=MAX_PARAMETERS_EXCEEDED`: more than 65534
parameters). It was answered in its place in the pipeline by a query the server
refuses, so only it failed and a transaction it was part of was aborted rather
than committed without it. Before #6383 the same failure, when the statement was
pipelined behind another on its connection, rejected that other statement with
its error, left the culprit queued with nothing on the wire, and delivered every
later reply one statement late until the process restarted (the
`null is not an object (evaluating 'query.statement.types')` line and a backend
stuck `active / ClientRead` were that desync). The line names the pool and the
statement by first keyword and table, and an `UNDEFINED_VALUE` line names the
parameter (`param=$2`, or `param=?` for an array element). Behind a
transaction-mode pooler (port 6543, `?prepare=false`) a build failure usually
means a misrouted answer: the statement bound a value read from a row that
belonged to another statement, so earlier reads on that pool are suspect too.
Check `/health?deep=1` `transport.max_pipeline` (gbrain sends `0` there since
v0.60.187.0; `PGMAX_PIPELINE=0` forces it) and audit the window with
[the pooler misroute audit](../guides/pooler-misroute-audit.md). Elsewhere the
call site that bound `undefined` is a gbrain bug, so report the line.
`getPoolDiagnostics().buildFailures` counts them.

<a id="pg-pool-stalled"></a>**`pg_pool_stalled`** (warn, resident processes).
`gbrain serve` reads its pool every 30 s; when connections are checked out or
statements are waiting for one across two ticks in a row and the pool completed
no statement in between, it logs this line once per tick with `checked_out`,
`max`, `waiters`, `inflight_oldest_ms` and `stalled_ms`, and one
`[gbrain] info code=pg_pool_recovered` line when statements complete again.
One slow statement is one quiet tick and is never reported. With the in-flight
watchdog on, a stall ends within `statement_timeout` plus grace and
`pg_connection_stuck` names the connection; with the watchdog off this line is
the only trace a wedged pool leaves. A line that keeps repeating with no
recovery means the database or pooler is unreachable from the process:
`gbrain doctor --json` from a fresh process, then restart the stalled one.

<a id="serve-deep-health"></a>**`/health?deep=1`** (`gbrain serve --http`). Plain `/health` stays the fast
liveness probe, and it runs its `SELECT 1` on a reserved connection, which the
driver only ever claims from idle connections; a wedged connection sits in the
busy queue where handler statements are routed, so `/health` answered 200
through the whole #6383 incident. `/health?deep=1` runs `SELECT 1` through the
ordinary pooled dispatch (no reservation, 3 s budget) and answers 503 when the
probe does not return in time, when a pooled statement is past its own
in-flight budget (the same per-statement budget the watchdog retires at, so a
transaction that declared a longer `statement_timeout` is measured against it;
the block's `inflight_over_budget_ms`), or when an earlier deep probe is still pending (one
deep probe per engine at a time). Its body carries the pool block:
`{ checked_out, max, waiters, inflight_oldest_ms, completed, poisoned_discards,
stuck_discards, build_failures, desync_discards, recovered, recovery_failed }`. It is cheap enough for a two-minute cron. The
same pool numbers ride the persistence consumer's heartbeat row, so
`gbrain sources writer status --json` shows `pool.inflight_oldest_ms` for the
owner process.

Every 503 body carries a stable `code` with `fix` and `docs` from the error
registry (#6543):

- `persistence_restart_required`: this serve's persistence consumer reports
  `restart_required` (an abandoned preparation or a publication past its
  deadline), so it claims no write until the process restarts. Restart serve.
- `pool_inflight_over_budget`: a pooled statement has run past its own
  in-flight budget without being retired (the watchdog is off, or the serve
  runs a driver without per-statement budgets). Restart serve; behind a transaction-mode pooler read
  `transport` first and set `PGMAX_PIPELINE=0` if `max_pipeline` is not `0`.
  No request id or statement text reaches either body: the endpoint is
  unauthenticated.
- `deep_health_probe_failed` with `reason` `pending`, `timeout` or `error`: the
  pooled `SELECT 1` did not answer. Retry; if it persists, `gbrain doctor --json`.
- `direct_database_mismatch`: `GBRAIN_DIRECT_DATABASE_URL` reaches a different
  Postgres database than `database_url` (#13130). The body names no host or
  database. Update or remove the variable and restart serve
  ([moving between Postgres servers](../guides/move-to-postgres.md#moving-between-postgres-servers)).

Both 200 and 503 bodies carry `transport`, read once at startup through the
read pool and logged as a `[gbrain serve] transport` line:
`{ pooler_mode, prepare, max_pipeline, max_pipeline_reason, statement_timeout,
session_timeouts_not_applied, fix?, application_name? }`. `prepare` and
`max_pipeline` are the live pool's options; `max_pipeline_reason` says why
(`transaction_pooler_port`, `url_prepare_false`, `gbrain_prepare_off`,
`url_max_pipeline`, `env_pgmax_pipeline` or `default`): gbrain builds the read
pools with `max_pipeline: 0` for a transaction-mode URL (port 6543 or
`?prepare=false`) or `GBRAIN_PREPARE=0` since v0.60.187.0, and a URL
`?max_pipeline=` or a non-empty `PGMAX_PIPELINE` always wins.
PgBouncer in transaction mode carries pipelined statements correctly, so a
PgBouncer deployment on port 6543 or with `?prepare=false` can opt back in with
`?max_pipeline=100`: on a 3-connection pool with 8 concurrent workers at about
40 ms round trip, pipelining off measured about 37% fewer statements per second
(1185 vs 1890 in 30 s); at localhost latency there was no measurable cost. Do
not opt back in behind Supavisor.
`application_name: "Supavisor"` appears when the backend names Supavisor.
`session_timeouts_not_applied: true` means gbrain configured a
`statement_timeout` but it reads `0` through the pool (a transaction-mode
pooler drops startup parameters), so no server-side timeout bounds an
autocommit statement; `fix` is the same `ALTER ROLE` the
doctor's `persistence_session_timeouts` check prints
([troubleshooting](../guides/troubleshooting.md#session-timeouts-not-applied)).
The endpoint is unauthenticated, so it only reports: it never retires a
connection or restarts anything.

<a id="serve-unhealthy-exit"></a>To let a supervisor recover a wedged serve
without a human, set `GBRAIN_SERVE_RESTART_REQUIRED_EXIT_SECONDS=<n>` (off by default;
`n` must be a whole number of at least `120`, and a smaller value refuses to
start with `invalid_params`). When `persistence_restart_required` has held
continuously for `n` seconds (read in-process; the hold restarts whenever the
stuck work settles and the flag clears), serve logs
`[gbrain serve] error code=serve_unhealthy_exit cause=persistence_restart_required`,
disconnects under a 5 s deadline (the consumer's stop waits on the stuck work,
so the exit never depends on it draining) and exits `69`.
`pool_inflight_over_budget` never triggers the exit (the variable is named for
its one trigger): restart serve yourself or from your health check. A loop
guard records each self-exit in `serve-self-exit.json` under the gbrain home;
after 3 self-exits within an hour serve stops exiting, logs
`serve_self_exit_suppressed`, and the deep-health 503 carries
`self_exit_suppressed: true` with a fix that asks for a manual restart and a
look at `gbrain sources writer status --json`.
The service `gbrain mcp expose` installs restarts it (systemd `Restart=always`,
launchd `KeepAlive`), so a fresh serve comes up; the floor keeps a restart loop
under the systemd unit's start limit (10 starts per 300 s). For the installed service put the variable
in `~/.gbrain/env`; for a foreground serve set it in the shell or your own
supervisor's environment. A foreground serve with no supervisor just exits.

<a id="backfill-rollback-failed"></a>**`backfill_rollback_failed`** (error).
A `gbrain backfill` batch failed, and its `ROLLBACK` failed too. The run stops
rather than retrying on a connection whose transaction state is unknown; the
driver discards that connection. Nothing from the batch was committed and the
checkpoint did not advance. The message names both errors (redacted, at most
200 characters each). Fix the cause they name, then run
`gbrain backfill <kind> --resume`.

<a id="backfill-commit-indeterminate"></a>**`backfill_commit_indeterminate`** (error).
A `gbrain backfill` batch sent its `COMMIT` and got no verdict from the
server (for example the connection dropped), so the batch may or may not have
committed. The run stops without bisecting or skipping anything, and the
checkpoint stays before the batch. Run `gbrain backfill <kind> --resume`:
rows that did commit no longer match the backfill and are not redone.

<a id="backfill-skipped-rows"></a>**Skipped backfill rows.** A row whose compute
or UPDATE fails on its own (a CHECK or type violation, a compute error) is
isolated by splitting its batch, each part in its own transaction, and recorded
in the config key `backfill.<kind>.skipped`; the checkpoint moves past it and
the other rows land. `gbrain backfill <kind>` prints each recorded row with
its code and the retry command, and every later run retries it first. A row
that fails with the same content error on 3 consecutive runs (same row, same
gbrain version) is held: it is reported but not retried until the row or the
gbrain version changes; `gbrain backfill <kind> --fresh` retries it now. When
most rows of a run fail, the run stops with `item_failures_systemic` and keeps
the skip record and checkpoint it began with.

<a id="persistence-consumer-log"></a>**`[persistence] phase=<phase> reason=<code>`**
(stderr). The resident write consumer could not finish a phase. `reason` is
the SQLSTATE (for example `53300` when a pooler's client limit is reached),
a write-error code, `storage_error`, or `deadline_exceeded` when the phase
overran its five-second budget. `message` is the redacted error text, one line,
at most 200 characters. When an unexpected exception in the owner failed a
write (`storage_error` with a generic public message; the class and frame stay owner-only),
the line also carries `class=`, `errno=` and `frame=` (the top gbrain source
frame, repo-relative, for example `src/core/persistence/page-prepare.ts:120`):
the owner diagnostics the receipt points at. For a database server error it
adds `error_text=`, `statement=` and `position=` (#7112): the server's primary
message with every quoted value replaced by `…` (an object name such as a
column, a relation or the token a syntax error stopped at is kept), the first
line of the failing statement with its literals replaced, never its
parameters, and the error's character position. A PL/pgSQL `RAISE` keeps no
text, because it can carry page values. The stored receipt keeps the same
identifiers (never an application error's message) owner-side in `error_detail`, with the
build that ran the attempt; on the brain host `gbrain write-request <id> --json`
prints that `error_detail`, and names an owner on another build than the CLI
(`owner_build`) and the restart to run. Connection-wait evidence follows on Postgres:
`first_conn_ms` is the time from phase start until the phase obtained a
connection; `checkout=not_observed conn_wait_ms=<n>` means it had not obtained
one after `n` milliseconds (a saturated pool or pooler, not a slow query); and
`loop_lag_ms` is the longest event-loop delay during the phase (a busy or
starved process). `phase_ms` and `phase_cpu_ms` tell those two apart: how long
the phase has run, and how much CPU this process's main thread used in that
time. Close to `phase_ms`, gbrain itself was computing. Far below it, the
thread was waiting: the host did not run the process (too many processes for
its CPUs, CPU throttling, memory pressure) or it sat in a blocking call. The
same fields appear in the consumer's status snapshot under `phase`. Unfinished work stays tracked and is retried; nothing is lost. Run `gbrain sources writer status --json` to see what is waiting.
A `deadline_exceeded` phase is also how a round-trip a transaction-mode pooler
(Supavisor port 6543, PgBouncer) never completed ends: the backend sits in
`ClientRead`, the cancel request the deadline sends may never reach it, so
`GBRAIN_CANCEL_SETTLE_MS` (default 2000) after the cancel the owner discards
that reserved connection, the statement settles client-side, and the next tick
runs. The connection end is not reported as `storage_error`; doctor's
`persistence_session_timeouts` names a transaction-mode URL, and the
session-mode URL of the same pooler (Supabase: port 5432) avoids the class.
`reason=schema_migration` means a tick statement waited on another gbrain
process that holds the schema migration lock, usually the first process of a new
version replaying the schema after an upgrade. Its table locks can make a tick
statement miss its deadline or lose a Postgres deadlock (`40P01`). That is no
consumer error: nothing is recorded, the line prints at most once a minute, and
the consumer backs off (doubling up to its idle delay) until the migration
commits. A deadlock counts only when Postgres names a session holding DDL locks
in it, so a deadlock with an ordinary session during a migration is still
reported under its SQLSTATE.
`phase=preparation` lines name a write whose preparation ran past its budget:
`reason=deadline_exceeded` (the claim is released with `blocked_reason`
`preparation_deadline` and one attempt is counted; the budget is
`persistence.sync_preparation_ms` for a managed sync member,
`persistence.maintenance_preparation_ms` for every other managed kind and 30 s
for `remember`, `put_page` and `edit_page`), `reason=preparation_stalled` (the
request reached `persistence.max_preparation_attempts` and was finished
`failed` instead of being claimed again) and `reason=ceiling_exceeded` (the
preparation ignored cancellation past `persistence.preparation_ceiling_ms`; the
message names the step and what it waited on, and ends `restart_required` when
this process holds as many such preparations as it tolerates and has stopped
claiming). The runbook is
[catch-up stuck](../guides/troubleshooting.md#catch-up-stuck). The
line is rate-limited (one per second, one per phase and code every 30 seconds).
An idle consumer keeps one ordinary-pool connection for its work probe and
never holds a direct or session-pooler connection, so a
`GBRAIN_DIRECT_DATABASE_URL` that points at a session pooler is not pinned by
idle `gbrain serve` processes.

<a id="persistence-claim-phase"></a>**Claim phases.** Each claim renewal also records the claimed write's phase
(`preparing` or `publishing`); `gbrain sources writer status --json` shows it as
`claim` on running blockers, and doctor `persistence_write_stall` warns past
`persistence.max_claim_ms` (default 600000, 60000 to 86400000). A running
claim also carries the preparation `step`, how long it has been in it, what it
waits on (`git`, `fs`, `db`, `pool` or `unknown`) and the owner process (kind,
pid, gbrain version); past its budget, `claim.stall` reads
`preparation_overdue`. Each request counts the cut-offs of its preparation in
`persistence_requests.preparation_attempts`. See
[troubleshooting](../guides/troubleshooting.md#persistence-write-stall).

## JSONB writes: never double-encode

Writing a JS value into a `jsonb` column has exactly two correct forms. Get this
wrong and the write succeeds on PGLite but stores a **jsonb string scalar** on
real Postgres — `col ->> 'k'` returns NULL, `jsonb_array_elements` throws, and a
`jsonb_typeof = 'array'` CHECK rejects the row (which aborts the sync that wrote it).

| Form | Verdict |
|---|---|
| Template tag: `` sql`... ${sql.json(obj)}` `` (postgres-engine only) | ✅ native jsonb serialization |
| Positional raw call, raw object: `executeRawJsonb(engine, sql, scalars, [obj])` | ✅ object reaches the wire as jsonb |
| engine-sql domain code: `` sqlFragment`... ${jsonbParam(obj)}` `` | ✅ bound as `sql.json` on Postgres, serialized for PGLite's native text→jsonb parse |
| Positional raw call, stringified: `executeRaw(\`... $N::text::jsonb\`, [JSON.stringify(x)])` | ✅ binds as text, the cast parses it |
| Positional raw call, BARE cast: `executeRaw(\`... $N::jsonb\`, [JSON.stringify(x)])` | ❌ **double-encodes** under postgres.js `.unsafe()` |
| Template literal interpolation: `` `... ${JSON.stringify(x)}::jsonb` `` | ❌ double-encodes |

**Why:** postgres.js `.unsafe(sql, params)` (the path behind `executeRaw` /
`executeRawDirect`) binds a JS **string** as a text param. A bare `$N::jsonb`
cast then wraps that already-JSON string into a jsonb scalar string instead of
parsing it. Casting through `$N::text::jsonb` forces a text→jsonb parse.
**PGLite's `db.query` parses text→jsonb natively, so it hides the bug** — which is
why the bug only shows up on Postgres (and why the parity test must run there).

**Two CI guards enforce this, both wired into `scripts/check-jsonb-pattern.sh`:**
- the template-tag grep (`${JSON.stringify(x)}::jsonb`), and
- `scripts/check-jsonb-params.mjs`, an AST-lite scanner for the positional
  `$N::jsonb` + `JSON.stringify` form the grep misses. Sanctioned escapes:
  `$N::text::jsonb`, `$N::text[]`, `executeRawJsonb`, `sql.json`, or an inline
  `jsonb-guard-ok` comment.

The real backstop is `test/e2e/op-checkpoint-jsonb-parity.test.ts` +
`test/e2e/jsonb-roundtrip.test.ts`, which round-trip writes through real Postgres
and assert `jsonb_typeof` — the assertion PGLite cannot make.

## The rust-next engine: a preview

`"engine": "rust-next"` in `~/.gbrain/config.json` answers `gbrain query`, `gbrain search`, `gbrain recall`, `gbrain list`, `gbrain backlinks`, `gbrain graph`, `gbrain entity`, `gbrain entity-timeline`, `gbrain salience`, `gbrain context-pack`, `gbrain delta`, `gbrain synthesize`, `gbrain whoami`, `gbrain serve`, `gbrain embed`, `gbrain auth`, `gbrain transcripts archive`, `gbrain autopilot`, `gbrain doctor`, `gbrain sources`, `gbrain sync`, `gbrain google`, `gbrain hook`, `gbrain config` for the settings of search and briefs, `gbrain pages move` and the commands that read and save single pages and facts
([below](#saving-on-the-rust-next-engine)) from GBrain v2's native Rust engine (`rust-next/stage1-integrated/`). `gbrain engine move` sets it when it moves
a brain over ([guide](../guides/move-to-rust-engine.md)); a new brain takes the same way: `gbrain init`, then `gbrain engine move`. PostgreSQL and PGLite stay the engines, and every other command refuses a `rust-next` brain with `engine_capability_missing`.

> **Not fully separate.** Pages a caller can't read are never shown or counted, but how long a search takes can depend on them. Keep what other people
> must not even suspect in a brain of its own.

`gbrain engine install rust-next` fetches the program of your release, for Mac and Linux, on Intel and ARM. Any command that needs it does the same. To use one that you built from a checkout of this repository, name it in the config:

```bash
cargo build --release --locked --manifest-path rust-next/stage1-integrated/Cargo.toml -p gbrain-query --bin gbrain-engine
```

```json
{
  "engine": "rust-next",
  "database_path": "/abs/brain",
  "rust_next_bin": "/abs/gbrain-engine",
  "embedding_model": "llama-server:bge-large-en-v1.5",
  "embedding_dimensions": 1024
}
```

- **The program.** `gbrain-engine` (crate `gbrain-query`) has the brain open and answers on `<database_path>/engine.sock`, which only the owner of
  the folder can open. GBrain starts it when a question needs it, and it stops after 90 seconds without use. While `gbrain serve` or
  `gbrain autopilot` runs, it stays open and holds the brain in memory: about 0.2 GB with 50,000 pages, and 2 to 3 GB with a million. If you stop it, it stays off until the next command or question. A brain of a million pages
  opens in 3 to 6 seconds on a machine with 8 processors, and a question that comes meanwhile waits for it. If it isn't ready after 50 seconds, the command says `rust_engine_starting` and the engine goes on: making the database of such a brain again from Git takes about 20 minutes.
  Once it's open, half of the questions to such a brain take a tenth of a second and nearly all of the rest half a second at most, also a whole paragraph that names several people. That's the engine alone, without the embedding model and the reranker, and with nobody else asking.
  `gbrain serve` answers after 3 seconds at the latest, and its tools wait or say the same until the engine is ready. `gbrain-engine create`, `load`, `serve`
  and `stop` do the same by hand. `load` also works while the brain is being served.
- **Where the program comes from.** It isn't in the gbrain download. Without `rust_next_bin` (or `GBRAIN_RUST_NEXT_BIN`) gbrain uses `~/.gbrain/engines/<release>/gbrain-engine`, and fetches it if it isn't there: 3 to 4 MB, from its own
  release on GitHub. Before anything of it is unpacked or started, GBrain checks the file against GitHub's record of what our release workflow built, as `gbrain upgrade` does for gbrain itself. Offline, a program that is there is enough.
  After an upgrade, `gbrain post-upgrade` or the first command fetches the new one, and an engine of the earlier release that still runs is stopped and replaced. If the new one can't be fetched, that one goes on. The program of the release before stays, older ones are deleted. A program that you named is never replaced.
- **What it says of itself.** `gbrain doctor` and `gbrain engine status` name the engine, its folder and its program. `gbrain init` leaves such a brain as it is, and `gbrain post-upgrade` has no database to migrate.
- **From Postgres.** `gbrain engine copy --to <folder>` fills a new folder from a Postgres brain and compares both, row by row ([guide](../guides/copy-to-rust-engine.md)).
  Each page that can have one gets a file: `files/<source>` is a repository without a remote, and what is private stays out of its commits, as below. The files are written and committed after the last row is saved, in one step that starts
  again if it was cut short, and nothing opens the folder before that. Each row that came with a page remembers what the page's file said of it, so a later change to the file leaves it alone unless it changes just that line.
  A row the file never had stays beside the page. `src/core/brain-copy/` reads Postgres and knows nothing about the
  engine. It sends one JSON line per page, with its file, versions, links, entries and takes, and one per fact, source and member, to `gbrain-engine copy` and then to `gbrain-engine compare`.
  A new table must be put in one list of `src/core/brain-copy/tables.ts`: until then a brain with rows in it is refused.
- **Moving there and back.** `gbrain engine move --to <folder>` copies and compares while everybody saves, closes the old brain for saves, brings over what changed meanwhile, and changes `config.json`; `gbrain engine back` brings back what was saved since ([guide](../guides/move-to-rust-engine.md)).
  What changed is found by a hash of the row versions (`ctid`, `xmin`) that each page and fact is made of (`src/core/brain-copy/changes.ts`). It's in the file `as-of` in the new folder until the move is done, so a move that was stopped goes on from there.
  A copy notes the number of every page and fact that isn't as it was copied, in the transaction that changes it. `gbrain-engine back <folder>` answers on its input and output with those, and with who reads what.
  `src/core/brain-copy/closed.ts` is the lock: triggers in the old brain that name the state (`closing`, `moved`, `returning`) in the comment of their function. `bring-back.ts` saves each noted page with `put_page` as the owner, in the database alone, then reads all of them again
  and compares. Its rule: a difference is `lost` (missing, or private there and open here), which always stops, or `text`, which the owner may accept. `bring-access.ts` narrows what was narrowed and only names what was opened.
  `limited.ts` has the pages that only certain readers may read (`move --limited-as-private`): it counts them and whom they are closed to, counts each changed one as private through all steps, and only then takes the mark off again. That last step
  goes by the row that was copied with the page, and only if the page is where it was, under all the rules it had, and with no reader who wasn't on its list.
  `closed-to-owner.ts` looks at every round whether the owner's agents would read more there than here: pages and facts that none of them may read, sources of other members that none of them reads, and keys with a list of sources. The first two always stop, the third needs `--leave-out source-limits`. `engine back` doesn't ask.
- **The format of the folder.** An engine opens the formats named in `gbrain-records/src/store.rs` (`OLDEST` to `FORMAT`) and raises an older one at once, in one transaction. An older engine refuses a newer folder (`brain_newer`) and changes nothing.
- **Purging.** A `purge` line in a file for `load` erases the page of that name, or if there is none, the deleted ones that had it (`were_deleted` says how many), without asking
  again. Pages the brain had made from its words are deleted for good with it, and are in no answer and no index from then on. `load` names them
  (`deleted_for_good`), because their own text stays in `records.redb` until they are purged by name too. Facts, takes, links and timeline entries taken from the purged page go from every other page
  as well, and `load` doesn't list those. At the end it says whether every file is
  clean (`purges.finished`). A purge that finds nothing
  fails and says that nothing was erased. That goes for `PurgeFact` too, which needs exactly the words the fact was saved with.
- **Rows inside a page.** On a brain that was loaded, the engine shows a page's text as it was saved: GBrain takes private fact rows and takes out before it cuts a page into passages.
  On one whose pages are files, the engine leaves them out itself, and a whole table if it can't be read.
- **What the indexes still lack.** A save is in the indexes before it returns. `gbrain-engine waiting <brain>` counts the pages and vectors that are saved,
  indexed and waiting. `gbrain-engine finish <brain>` puts in what it can, and fails with the pages' names if anything is still missing, such as
  the embedding of a page that was loaded without one.
- **A damaged index.** The keyword files are made again from the store. Embeddings aren't: if their files are damaged, the engine refuses to start and changes nothing. One case it can't tell: a
  `slots` file that was cut short, as by a copy that stopped halfway. Put the whole file back before anything opens the brain, or load those pages again with their embeddings. Page text is never at risk.
- **Who can ask.** `gbrain query` on the brain's machine reads everything. `gbrain query --as <member>`, `gbrain serve --stdio-member <member>` and a
  token over HTTP read as that member. Plain `gbrain serve` over stdio names nobody and reads what isn't private, in the sources that every member
  gets; whoever can start it on that machine can ask that way. It serves the brain it was told to: with `--brain` or in the folder of a mounted brain, that one's own engine answers.
- **Who reads what.** The owner adds each member with a line for `load`: `{"change": {"PutMember": {"id": "alice", "sources": ["team"]}}}`. She reads
  those sources, or without `sources` every one that isn't kept for the owner (`owner_only`) or belongs to another member (`owners`). Two things stay
  with one person: a page whose frontmatter says `visibility: private`, and a fact saved as private. They are for whoever their source belongs to, or
  for the brain's owner if it belongs to nobody. A source that is `archived` isn't searched, for anybody. A change of any of this counts from the next question on, and nobody can change it by asking.
- **One source only.** Without more, every source the caller may read is searched, and each result names its own. `source_id` or `source_ids` keeps `query`, `search` or `recall` to those named, and so does `--source` in the command
  line. `GBRAIN_SOURCE` or a `.gbrain-source` file does it for every call that names none, also in `gbrain serve` over stdio; `__all__` asks all of them. `get_page` isn't narrowed, and `entity` only looks there first. A source that the caller may not read, that is archived or
  that doesn't exist gets the same error, `unknown_source`. `gbrain serve --http` refuses to start with a pinned source, because each token has a source of its own.
- **Search and recall.** `search` is `query` with 20 results instead of 10, and `match: keyword` sends nothing to an embedding model. `recall` gives saved facts: about a person or thing (by page, title or alias), the newest, those with an exact text (`grep`),
  or those that share the most words with a `question`. With `query` or `question` it also gives the pages that `query` finds. If several people or things have the name, it gives no facts and lists them in `ambiguous_entity`. What
  somebody alone knows of a person in the shared source, in a source of his own, comes with the rest, only for him and the brain's owner.
- **Links.** `resolve_slugs` finds a page by a part of its name. `get_backlinks` says what links to it: now, on a day (`as_of`), or ever, with the dates (`status: "all"`). `traverse_graph` follows links step by step. `list_pages` gives the pages that changed last, or all of them by name or time.
  `entity` is the card of somebody or something: how its page begins, what is open, its relationships with their dates, its newest facts and the pages that link to it. It takes a name, an alias or a slug, or up to 50 of them. `entity_timeline` tells what happened to it, the oldest first, and `get_recent_salience` (`gbrain salience`) which pages changed lately.
  A link counts only if the caller may read the pages at both ends and the one that says it, and no count, type or notice tells of others. `whoami` says who the caller is to the brain, what he can read and where his saves go; `facts_source` is where `remember` puts facts, if that is another source.
- **Sessions.** `context_pack` is the brief at the start of one: the cards of up to 8 people or things, what is open with them, five facts about each, and the ten newest facts of all. `delta` gives the pages and facts that came since a time, a cursor, or the last call with the same `session_id`. The brain's owner gets his private notes in both,
  with his own token and on the brain's machine; `include_private: false` leaves them out of one call, and `gbrain config set context.private_notes false` out of all. Then nothing comes from a source that he alone reads either. A command that OpenClaw runs gets none, because other people read along there. Nobody else gets anything that is marked private, not even what is his; what isn't marked in a source of his own is in his brief. Where a session was is in a small file in `~/.gbrain/delta-sessions/`, not in the brain, and goes after a week. Each key has its own sessions, so two agents that both call theirs `main` miss nothing.
- **Broad questions.** `synthesize` finds up to 40 passages and 20 saved facts that the caller may read, and the chat model that is set up (`chat_model` in the config, or `GBRAIN_MODEL`) answers from them with the page of each claim. Each answer costs money. Without a model it refuses, and nothing is searched.
- **HTTP, with a key for each agent.** `gbrain serve --http` answers on 127.0.0.1. `gbrain auth create <name>` makes a key and shows it once. With `--member <id>` it reads and saves as that member; without, it reads and saves only what isn't private, as plain
  `gbrain serve` over stdio does. `--source <id>` is where it saves if a call names no source, and with `--scopes read` it can't save. The key's name is in Git with everything it saves. `gbrain auth list` shows them, and after `gbrain auth revoke <name>` the next request
  with it gets 401. Each stands by its SHA-256 in a file of its own, `http-keys/<name>.json` beside `config.json`. A key written by hand can stand in `config.json` instead: `"http_tokens": [{"sha256": "…", "member": "alice", "name": "alice-laptop", "source": "team", "read_only": false}]`, with `"member": null` for nobody's. Both are read again for each request.
  `/health` answers without a key and says nothing about the brain. Signing in with OAuth, the admin page and keys that read only some sources aren't there.
- **Who uses a key, from where.** `gbrain serve --http` writes down for every call it lets in the key's name, the tool, whether it worked, the address it came from and what the client calls itself, in `~/.gbrain/serve/request-log.sqlite`. Only the computer's own user can read that file, and it is in no backup. Start the server with `GBRAIN_ADMIN_BOOTSTRAP_TOKEN` (32 characters or more),
  and the owner can sign in at `POST /admin/login` and ask `GET /admin/api/requests` and `GET /admin/api/requests/addresses?agent=<name of the key>`, [as on the other engines](../mcp/ADMIN.md#who-uses-a-key-from-where). Without it nobody can sign in, and the log is still written. A key without a name is `no-name-` and the first 8 characters of its `sha256`. What a tool was asked isn't in it (`params` is always `null`), and what a stranger without a key tried isn't either. A key you took away is: who tries it stands there as `refused`, at most once a minute for each address, if the key was used before. `token_id` is the start of the key's `sha256`, and the `id` in `gbrain auth list --json`.
  Calls are deleted after 90 days; `gbrain config set cycle.purge.mcp_request_log_retention_days <30 to 3650, or off>` changes that, and a move takes that setting along, but not the old brain's log.
- **Who gets nothing.** An unknown or disabled member, also in a session that is already open: the error is `access_member_disabled`, and the question goes to no embedding model. A token that isn't listed gets 401. A request that names
  other people or a room (`on_behalf_of`, `room`, `guest`) is refused.
- **What changes meanwhile.** If a page the caller could read is made private, taken away or purged while a question is answered, or anything the answer rests on is
  edited, the question starts over. After four times the answer is empty, with `changed_during_query` and `finished: false`: ask again.
- **What comes back.** Each result has a `citation`: source, slug, revision, chunk, and the bytes of the passage in the page's text. `_meta.retrieval` says
  which searches ran (`mode`, `arm_statuses`), whether they ran to their end (`finished`, `degraded`) and which engine and commit answered.
- **Types and dates are arguments.** `types` takes exact page types. `since` and `until` take a day, a moment or an age such as `7d`, and count the day a page is
  about in the brain's time zone. As on PostgreSQL and PGLite that is `event_date`, `date`, `published`, a date at the start of its name (first of all under
  `daily/` and `meetings/`) or `created`. A page without any counts by the day it was made, not by its last change, and its row says
  `effective_date_source: fallback`. In lists it comes after the pages that say their day. The engine reads neither from the
  question: "last year" is only words to it. The agent turns them into arguments.
- **Lists.** Without `query`, the answer is every page of the given types and dates, newest first. Whenever types or dates are given, `list` in `_meta.retrieval` names
  the set, how many pages it has (`total`) and how many of them are here (`shown`). `complete` is true only if all of them are. Otherwise `list.why` says what is
  in the way: `best_only`, `limit`, `offset`, `token_budget`, `no_such_type`, `undated_pages`, `not_finished` or `other_parts`. The
  `list_coverage` notice says the same in words, as a text block over MCP and on stderr in the command line. Paging with `offset` reaches
  1,100 pages.
- **Answers that a client shows whole.** Over MCP, `search`, `query` and `recall` answer with up to 24,000 bytes, and with up to 45,000 if the call names a size, as on PostgreSQL and PGLite. The best rows come first. A line says how many are here, with the whole call for
  the next part (`cursor: "rows:<n>"`). `list.why` then has `other_parts`, and notices speak only of the rows that are here. Other long answers keep to 45,000 bytes: `get_backlinks` gives fewer rows and its own cursor, `traverse_graph` the nearest links, `entity_timeline` the newest events, `context_pack` the first cards,
  and `delta` leaves the rest for its next call. Each names the call that gives more, if there is one. `get_page` with `include_content` gives the text once, in `content`, and declares that it can be up to 500,000 characters long; a longer page comes as its first lines, with the call for the next ones. Commands on the brain's machine print everything.
  `mcp.answer_bytes` and `mcp.result_rows` change nothing here.
- **A title alone.** A question that is exactly a page's title puts that page first, whatever the ranking and the reranker say. Capitals, spaces and quotes around it don't count, accents and signs do, as on PostgreSQL and PGLite. A page that another one `supersedes` isn't put first,
  and if more than three pages have the title, none is; there the first three are. Only pages that the caller may read count. `GBRAIN_SEARCH_STAGES=none` turns this off too.
- **Other names.** The engine also looks for notes that use only another name of what the question names; `_meta.retrieval.names` has each name with the
  page that has both, as title or in `aliases`. It rates them as if the question had used the name the note uses, and every second result is the next of them. A handle such as `"@alice"` in `aliases` counts with and without its `@` and in any capitals, but not inside an e-mail address. A sentence that says two names are one isn't read. `GBRAIN_SEARCH_STAGES=none` or `search_stages` turns it off. It follows no links and takes no question apart: an agent that needs a second step
  searches again.
- **Replaced facts.** If a page in the results has saved facts, written on it or about it, that another fact replaced, `_meta.retrieval.saved_facts` gives each with
  what holds now and since when (`superseded_by`), five at most for each page. `saved_facts_more` names the pages that have more. The `replaced_facts` notice says the same in words. Which fact
  replaced which is what was saved, never read from wording: two notes that disagree aren't recognised as a change. A fact that was only ended isn't
  listed, nor one whose replacement the caller can't read. `query` and `search` don't look for a question's words in saved facts; `recall` does.
- **Switching a search off.** `GBRAIN_SEARCH_ARMS` or `search_arms` in the config: `hybrid`, `keyword` or `vector`.
- **Reranking.** A model reads the first passages again and sorts them, with the same settings, providers and time limit as on Postgres: on in `balanced` and `tokenmax` once the
  model's key is there (`voyage:rerank-3-lite` unless you name another), off in `conservative`. It gets the question and the first 25 passages (50 in `tokenmax`, and up to 50 for a higher `limit`), and only
  what this caller's search found, so for the owner private pages too, but no page that you marked `embed_skip`: that one keeps its place. A provider that is down, slow or refuses costs only the sorting: the answer keeps its order, and `degraded` and
  `_meta.retrieval.rerank` say why. A page that is closed or changed meanwhile isn't shown for its old text. `search` with `match: keyword`, lists and a brain without embeddings send nothing. Results that are there for another name keep their places
  between the others.
- **Search settings.** They have the names they have on Postgres and are in config.json, set with `gbrain config set`: `search.mode`, `search.reranker.enabled`, `search.reranker.model`, `search.reranker.top_n_in`,
  `search.reranker.timeout_ms`, `search.contextual_retrieval` and `search.contextual_retrieval_disabled`. A value that means nothing is an error, never a default. `GBRAIN_SEARCH_RERANK` or `search_rerank`
  stands above them: `none`, or a model such as `llama-server-reranker:<model>`. `gbrain engine copy` says which of them your Postgres brain has. A running `gbrain serve` keeps to a changed one from the next call on.

What it does differently from the PostgreSQL engine today:

| PostgreSQL and PGLite | rust-next |
|---|---|
| Keyword search asks for all words first, then for any. Words are cut to their English stem | Any word counts, weighed by BM25+ over the pages the caller may read, times the share of the question's words that the passage has. So a long passage with all of them usually comes before a short one with most. Only a final s goes: "needs" finds "need" |
| Titles are searched on their own, as a list beside keywords and vectors | Every passage is found by the words of its page's title too, and the title alone is one more entry in the keyword list. A result says when it matched |
| Ranks are added up, and mixed with the cosine (0.7 and 0.3) | How well a page fits is added up, not its rank: where its score lies between that of any page and the best one. Keyword points only count for the share of the question's words that the passage has |
| Title, backlink, salience, recency and intent boosts | None yet |
| A year or a month in a question ranks pages of that time higher, and a question with a word such as "last week" gets the notice `search_filter_hint` with the call that has `since` | Neither: the agent passes `since` and `until` itself |
| `since: 1d` is 24 hours back, and a day is one in UTC | A span is whole days in the `timezone` of config.json (UTC without it), so `1d` begins with yesterday. A move doesn't bring `brain.timezone` along |
| The reranker also gets more passages of the same conversation and of rare words, and `search.reranker.top_n_out` can cut the answer after it | It gets the first passages as they are, and `top_n_out` isn't there: with `offset` every result would no longer come exactly once |
| In `tokenmax`, a passage is embedded with its page's title and an outline that a model writes for it | With the title only, also in `balanced`; no call is paid for an outline. Embeddings that are there stay as they are: a new title alone embeds nothing again |
| At most 60% of the results from one page type | No such limit, for lists or anything else |
| Rows carry `page_id` and `chunk_id` | They don't: gaps in the numbers would tell a caller about pages it can't see |
| `recall` ranks facts for a question by words and by meaning | By words only: a fact needs more than a third of the question's words, so two of three or four. Its `facts_degraded` says `keyword_only` |
| A fact's `created_at` is when it was first saved | It is that too, but after a rebuild it is the time of the last commit to its page |
| A page's `created_at` and `updated_at` are when it was saved in this brain | The same for `updated_at`, also of what a pull brings; `created_at` is the time of the first commit to its file. After a rebuild both are the times of the commits, the first and the last, renames included. A page made again under an old name is as old as the first file of that name |
| `list_pages` ignores a `sort` it doesn't know, and takes `include_deleted` | It refuses both by name. Pages of the same time come in the order of their names, not of their numbers. A page whose time isn't known comes as the oldest, with `updated_at: null` and the notice `page_times_unknown` |
| `recall` answers with `evidence` and `create_safety` for pages, and `source_session`, `effective_confidence` and what was consolidated for facts | None of them. Facts name their `page`, pages their `citation` |
| `gbrain recall` has `--watch`, `--since-last-run`, `--supersessions`, `--pending`, `--rollup`, `--as-context` and `--session-id` | It refuses them by name |
| `get_backlinks` lists links in the order they were saved | By the name of the page they come from. A cursor holds names, not numbers, and is good for the same list on this engine only |
| The kind of a link in the text can be worked out from the words around it, and the text around it is kept | It is always `mentions`, and only its own line is kept. `works_at`, `attended` and others come from a page's fields and from its links table |
| `[[source:page]]` is a link to a page of another source | It is no link. Links lead to pages of the same source. Only a page in somebody's private source can also link to others that he reads |
| `status: "all"` says when a relationship was `recorded_at` and `retired_at` | It says from when to when it held, but not when that was noted: after a rebuild nobody knows. `status: "ended"` and `during` are refused |
| `group: "page"` also lists pages that only name the page in their text. `origin` says which way it came in | Pages with a link only, and the notice `mention_index` says so. `origin` is `unrecorded` |
| `traverse_graph` takes `hops`. A walk is as long as it has to be | It refuses `hops`. A walk stops after 5,000 links or 20,000 pages, nearest first, and over MCP at 45,000 bytes, and says so (`graph_walk_truncated`) |
| A page type that no page has is accepted if the schema pack has it | Only types of pages that the caller can read |
| `entity` gives `aka` in small letters, and with `include_meta` also `aka_sources`, `identity_excerpt`, `identity_siblings`, `possible_duplicates`, `records` and `text_mentions` | Names as they are written, and none of the others. If other pages have the name too, or none has it and some are called nearly so, they are in `suggestions` |
| `entity` lists in `newer_mentions` what other pages said since the page last changed | It doesn't. `get_backlinks` has them, and `delta` what changed since a time |
| A fact's `confidence` in `context_pack` falls with its age | It is what was saved |
| Over MCP, text that an agent wrote comes back between lines that call it source material | It comes back as it is. `trust_tier` says who wrote it |
| `entity` with `variants` guesses other spellings of a name | It refuses `variants: true`. The three names that are most alike are in `suggestions` |
| `last_retrieved_at` says when a page was last read | It is `null`: reading a page writes nothing |
| `entity_timeline` has the paragraph and the number of each entry, and entries of every page that names somebody | `paragraph_id`, `anchor` and `timeline_id` are `null`. An entry on another page counts if it names him and one of the two pages links to the other |
| `get_recent_salience` has an `emotional_weight` that a nightly job works out, and `recency_bias: "on"` | The weight is always 0, and only `flat` is taken. Pages are ranked by how lately they changed and how many takes they have |
| `context_pack` looks for a name's words if no page has it, and takes `min_trust`, `include_quarantined`, `counterparty`, `intent`, `profile`, `include_rules` and, from a prompt hook, `window`. With `memory.core.enabled` a pack begins with the core memory | It says which names it didn't find and what is most alike (`entity_not_found`), and refuses those arguments by name. There is no core memory. Facts have a `fact_id`, and no number |
| `delta` takes `since_slug`, `at_risk`, `project` and `beliefs`, says in `cursor_arms` how far it read, and keeps a session's place in the database | It refuses them by name, and has no `cursor_arms`. A cursor is good on this engine only: after a move, pass `since` once |
| `synthesize` also reads takes and what a metric did over time, and keeps the answer for `gbrain feedback` | It reads pages and saved facts. Nothing of the question or the answer is kept |
| `synthesize` finds its pages with several searches and by the names in a question | With one, the same as `query`, and with `recall` for the facts |
| `whoami` lists every capability that needs setting up, and has the features `room` and `known_names_v1` | Embeddings only, and neither feature |
| `correct` takes `checks` and `resume`, asks at the terminal for a short code, and puts approved rules in front of a session. `gbrain correct` has `--scoped`, `explain` and `--question` | It refuses them by name. A rule is a page that `query` finds, and no session starts with it yet. The answer says so |
| A rule for a team that a member states is saved as his proposal, and the owner approves it with `gbrain rules approve` | The owner approves it by saving the same rule with `correct`; the proposal's answer has the whole call in `next` |
| `memory_conversation_mode` with `brain` goes back to the setting of the brain | There is no such setting. `brain` is the same as `off`: only what the user asks to save |
| `gbrain capture` streams a file that is larger than a page may be | It refuses it |
| `capture` refuses the same text on the same day, and a page type that the schema pack doesn't have | It answers with the page that is there and `noop: true` if the text is still on it, and takes any type |
| A correction that is sent again without its `request_id` is refused, because the old fact is gone | It gets the same answer |
| `search` takes `mode`, `salience`, `recency`, `where` and others | It refuses them by name, and takes only the `cursor` of its own "Next part" line |
| `find_conflicts` lists what notes and facts say differently about somebody or something | There is no such tool: it rests on values that GBrain works out of the text. `recall` with an `entity` gives the saved facts to compare |
| A page that is made private takes along what was made from it: atoms, events, pages with `derived_from`, facts | The same, whenever it was saved and whatever the page is called by then, and it all opens again with that page. A fact that was private at the move, or that was saved as private, stays so. If the page is purged, or one of the two goes to another source, what was made from it gets the mark itself |

### Saving on the rust-next engine

`gbrain get`, `put`, `capture`, `timeline-add`, `edit`, `delete`, `restore`, `remember`, `correct`, `forget`, `write-request`, `write-conflicts` and `cancel-write-request`, and the MCP tools
behind them, have today's names and answers. They take fewer options, and refuse any other by name.

- **A brain with repositories.** `gbrain-engine create <dir> --columns '{"voyage_voyage_4_2048":2048}' --sources sources.json` makes one whose pages are the files in Git repositories, and reads what is
  there. `sources.json` lists them: `[{"source": "team", "root": "/home/me/brain", "branch": "main", "push": "never"}]`. The brain keeps its own copy of the list. In one that was loaded instead, nothing can be saved by these commands.
- **One more repository.** `gbrain sources add <id> --path <folder>` follows it from now on, also while `gbrain serve` runs; `--url <https-url>` clones it first, and with neither it is a new, empty one in the brain's folder. The folder has to be a Git
  repository or inside one, with a branch checked out. Only the brain's owner and the command line read a new source until `gbrain sources federate <id>` opens it to everybody in the brain. Who reads a source that you limited by name doesn't change that way.
  `list`, `status`, `archive`, `restore` and `unfederate` work too, and `status` names the files that can't be read. The other `gbrain sources` commands, `remove` among them, are refused by name; `gbrain sources help` lists the ones there are.
- **`gbrain sync` takes in everything now.** The engine looks for new commits by itself while `gbrain serve` or a command runs. `gbrain sync` also takes in what is new in each remote, and returns once a search finds it. Without `--source` it does that for every source that isn't archived.
  Only commits are read, and it says how many pages are changed and not committed. If both sides changed the same lines, it changes nothing and names the file. A folder that is gone is named, the others go on, and the exit code is 1.
- **A folder that was lost.** `gbrain sources add <id> --path <folder>` says where it is now. If that repository lacks the commit the brain is at, as a backup or an earlier clone does, it is refused as `older_copy` and the brain keeps its pages; the same goes for one that is put back at the old place. Use `git pull` there from a newer copy. If there is none, `--older-copy` goes on from the older one, and what was saved since goes from the brain.
  Flags that only set the pace, a lock or a deadline make no difference here, and it says so. `--dry-run`, `--watch`, `--working-tree` and those that choose files are refused.
- **Git is the record.** A save is on disk in a queue before it is confirmed. Everybody who may read the page reads it from then on, and it is committed within seconds with who
  saved it, with which program or key, and the `reason`. The commit's author and committer are whom Git names in that repository, if any of it is the owner's or GBrain's own; what only members saved has their name, and GBrain as committer. `persistence.git_state` says how far it is: `queued`, `private`, `committed`, `pushed`, `conflict`,
  `undone` or `superseded`. What others commit is read within seconds. The database can be deleted: the next start makes it again from the repositories and the small file beside it.
- **Folders that stay out of Git.** The engine reads `storage.db_only` in `gbrain.yml` for every save and before every commit, in the source's folder and, if that is a part of a repository, at its top too. What is saved in such a folder stays in the brain and in its backup, also a change of a page that Git has. A deletion of one that Git has is committed. When `forget` takes a fact off such a page and off others, the others and the withdrawal go to Git. When a fact on such a page takes the place of one elsewhere, Git hears that the old one ended, not where the new one is. Not so in a source with `private_to`: there the whole save stays on this machine.
  If the file can't be read, names a folder in both tiers or has a `db_only` that isn't a plain list, saves of that source wait with `db_only_unclear` until it's put right. A page stays when somebody takes its file out of Git there, also in a merge or a rewritten history. One that a gbrain save took away is gone, also if another brain did it. If a file is gone while `gbrain.yml` is unclear, the engine follows Git no further until it's put right. When a folder is no longer listed, new pages go to Git, and what was kept out stays out.
- **A crash, a power cut or a full disk loses nothing that was confirmed.** When the disk is full, a save is refused and says so, reading goes on, and no model is paid for embeddings that couldn't be kept. Once there is room, the engine starts
  itself again and saves as before; ask again with the same `request_id`. If it was stopped meanwhile, it starts again only when there is room.
- **A backup is the whole brain.** `gbrain engine backup` writes one into a folder of backups, also while the brain is in use, and `gbrain autopilot` does it once a day and keeps seven. `gbrain engine restore <folder> --from <backups>` makes the brain again on any machine, and `--replace` puts it in the place of the one that is there, in which what was purged, forgotten or
  made private since stays so. [What is in it, and how to get it back](../guides/rust-engine-backups.md). `gbrain-engine backup <dir> --to <folder>`, `backups <folder>` and `restore <dir> --from <folder>` do the same without gbrain's settings and the agents' keys.
  The store is copied row by row as it was between two saves, cut into pieces of about 64 KB by the keys of its rows, and a piece that an earlier backup has isn't written again. `<time>.backup` lists the pieces with their hashes, `<time>.pieces` has the new ones, and `git/` has the commits of the repositories. A backup is there once its list is in place; what one that was cut short has left is removed by the next.
  Before it is written, `git fsck` reads `git/`. If that is damaged, it stays as `damaged-<time>_<n>/` for the backups up to that time, and a new one is made from the repositories. A source whose commits couldn't be taken is in the list under `without`, with the reason and the newest backup that has them, which isn't removed while that is so. A restore makes its pages and facts again; `get_page` reads them from the store, says `no_repository`, and the source takes no saves until `add_source` names its folder.
  Each run reads a thirtieth of the old pieces again, so a damaged one is found within a month and written anew. Two brains made from one backup each keep their own seven, also in one folder.
  Don't back up by copying `not-in-git` or the running brain's folder: the newest saves can be only in the log. If `--to` names a file that an earlier version wrote, `gbrain-engine backup` still writes that kind, which has only what the repositories lack, and `restore --from <file> --columns <as in create> --sources sources.json` still reads it.
- **An older program leaves a newer brain alone.** If a newer version of GBrain wrote the brain's folder, an older one says so, changes nothing and doesn't open it.
- **Pushing is up to you.** Commits stay on this machine unless the source's `push` in `sources.json` is `"usual"` (the repository's own remote; `gbrain sources add --push` sets it) or `{"to": "name"}`. Until then every answer about a committed save says
  that it's only on this machine, and why if a push fails. `gbrain-engine status <dir>` says it for each source, with what waits for a person and which of the repository's hooks don't run for these commits.
  If the remote's branch doesn't have commits any more that it had (its history was replaced, or the branch is gone), that source sends and takes in nothing (`remote_replaced`). Saves go on in the folder, and the answer to a
  save, `gbrain sources status` and `gbrain doctor` give the command for either way out: take over the new history, or put the old one back. GBrain never chooses. `remote_unknown` means that it can't tell, because it has no record of that remote. That stays so until the remote has the commit that was here then, or the folder doesn't have it any more.
- **Found by meaning.** A save never waits for the embedding model and never fails because of it: until its embedding is there, a page is found by its words, and a search that lacks any says `[gbrain degraded: …]`.
  GBrain then has the passages embedded with the `embedding_model` of the config, each with its page's title before it: after a save on the command line in a process of its own, and in `gbrain serve` as it runs, once a minute at least. An edit pays only for the passages it changed, and one GBrain at a time
  does it. All passages go to that model, those of private pages too, except pages with `embed_skip: true` between the `---` lines. If the model doesn't answer, everything stays as it is and is tried again.
  `gbrain embed` does it now, `gbrain embed --dry-run` says what is missing, what it would cost at most, why the last try failed and which passages the model refuses. Above $0.50, or 10,000 passages at an unknown price, nothing starts by itself: `gbrain embed` asks,
  and `--yes` answers. The brain must have been made with a column for this model: its name and width in small letters with `_` between them, as in `voyage_voyage_4_2048` for 2048 numbers from `voyage:voyage-4`. `gbrain embed` says which ones it has.
- **Repeating is safe.** The same `request_id` with the same arguments saves once and gets the same answer. With other arguments it is refused (`idempotency_conflict`). If the engine
  stops before it answers, `gbrain` asks again by itself and otherwise names the id to ask with.
- **Your own edits.** What you have changed in a file and not committed is never overwritten: a save to that page waits until you commit. If you save the file while GBrain replaces it, your edit goes back into its place. If you or an agent have saved it once more by then, the newer text stays and your edit is in `.git/gbrain/kept` in that repository.
- **Nothing else changes.** An edit leaves every other byte of the file as it is, and `gbrain get` prints the file itself. A page that is there already is only replaced with its
  `expected_revision`, or with `force`. `put_page` and `capture` refuse both together.
- **A long page, or an empty text.** Of a long page an agent may have got only a part, and by sending that back as the page he would delete the rest. So `put_page` and `capture` replace a page of more than 256 KB only with its `expected_revision`, also with `force`,
  and a text of less than half its size is refused with `page_shrink_refused` unless `put_page` has `allow_shrink: true`. The sizes are of what that agent may read, and `edit_page` changes a part of any page. The command line reads pages whole, so this isn't asked of it.
  An empty text in place of one that says something needs `allow_empty: true`, on the command line `--allow-empty`. These are the rules of the other engines, but there `mcp.inline_body_bytes` can lower the 256 KB.
- **Who saves where.** The command line on the brain's machine saves anywhere; `--source`, GBRAIN_SOURCE or `.gbrain-source` names the usual source. A member saves to the source of his key and to those that belong to him.
  `gbrain serve` over stdio saves to the source that `--save-to` names. Without it, GBRAIN_SOURCE or `.gbrain-source` does. If it names no member, it can save to every source that belongs to nobody, and nothing private.
  A source needs a line for `load` before anybody but the command line can use it: `{"change": {"PutSource": {"id": "team"}}}`, with `"owners": ["alice"]` if it's a member's own.
  With `"readers": ["bob"]` it's shared: they read and save what is open there, nobody else does, and what is private there is for the brain's owner alone. A source that Postgres binds to a member is one in a copy.
  With `"all_private": true` whatever is saved there gets the private mark, and nothing takes it off.
- **Private is for the owner of the source.** Only a source with `owners` or `private_to` belongs to a member, and what is private there is for him and his agents, not for the brain's owner's agents. The command line may still save or move something private there: the notice `private_for_others`, also in the preview of `gbrain pages move`, says who reads it.
- **Private pages.** `visibility: private` between the `---` lines keeps a page to the owner of its source. A person or his agent sets it. A later save without the line keeps it, and only `visibility: world` lifts it.
  Whoever doesn't own the source can't save anything private there, because he couldn't read it himself. A private page stays on this machine and in no commit, unless its source is for private pages (`"private_to": "alice"`,
  or `"owner"` for the brain's owner). Everything in such a source is private and is committed in its own repository. If the page was open before, its older text stays in Git's history, and the notice `still_in_git` says so.
  What was made from a private page is closed with it: an atom by its `source_slug`, an event of the chronicle by `event.depth`, any page by `derived_from` (a slug or [one link](../guides/access-designations.md)), and a concept by the atoms it was made from. The engine works that out with every change and writes no mark, so it opens again with that page. An event that doesn't say where it was read is for the owner alone. A page that gets the name of a deleted private one doesn't open what was made from that.
  An atom, a question or a concept that gbrain made is for the owner alone until it says `visibility: world`. A page that is closed only so goes into commits like an open one.
  A deleted private page keeps its name until it's restored or purged, because nothing else has its text.
- **Folder rules and lists of readers.** The engine has neither, and closes what has one. In a source that was copied with folder rules, a page in such a folder is private, however it got there: by a save, a move or a commit.
  `visibility: world` is refused there with `visibility_not_applied`. A page with `readable_by` between the `---` lines is private too. The rules can't be changed here: go back with `gbrain engine back`, or move the page to another folder.
- **Private facts on an open page.** Only the source's owner sees such a row that is there already. A new one is refused, because it would be in Git for everybody: `remember` with `visibility: private` keeps it apart. Whoever
  doesn't own the source can't change the facts table of a page with `put` or `edit`, whether or not something in it is hidden from him: he sends it back as he read it, and uses `remember` and `forget` for facts. Rows he can't see stay where they are.
- **A page saved without its tables or its timeline.** If the new text has no facts, takes or links table, the page keeps the one it had, as on the other engines, and the notice `facts_kept`, `takes_kept` or `links_kept` says so. It goes back where it was, or before the timeline.
  A table in the new text counts: the source's owner takes one fact away by leaving out its row, and all of them with a table without rows. A table that can't be read any more, such as one with a marker missing, is refused with `invalid_fence`, and nothing is saved.
  The dated entries stay too if the new text has no timeline: they go to its end, and the notice `timeline_kept` says so. A text with `## Timeline`, with the heading the old ones stood under or with one of them counts as it is, so a bare `## Timeline` takes them all away.
  Everything from the marker down belongs to the timeline, in whatever form, and each section there stays unless the new text has its heading or one of its dated lines. So a new `## Address` replaces the old one. On a page without a marker only the sections `## Timeline` and `## History` count, the second one if GBrain reads entries in it or if it has nothing but dated lines. `edit_page` takes away what it names, and keeps the timeline when it replaces a section above it.
  If the new text has no place for them, the save is refused with `timeline_rows_would_be_removed`.
  A commit made outside GBrain counts as it is, also without its table. If a private page is opened with a text that leaves a table out, the save is refused with `visibility_not_applied`: send the rows that everybody may read, or the table without rows. The same goes for a timeline, and for a page that only another one closes.
- **Who wrote a page.** A save by an agent adds `trust_tier: agent_written` to the page's fields, as today. An agent can't take the line away or raise it.
- **Names.** A page is called what its file is called: `Notes/Café` is saved as `notes/cafe.md`. A name whose file wouldn't be read as a page, such as `log` or `build/plan`, is refused.
  Whoever changes a page uses the name it has now. With an older one he is told the new name. Reading works with both.
- **The same name in two sources.** Whoever changes a page without `source_id`, and can read one of that name only in another source, is told which. Nothing is saved, so that no second page appears by accident.
- **Facts.** `remember` writes one row in the facts table of the page it is about, if that page is in the same source. Otherwise it goes to `memory/unattributed`, with whom it is about in the
  `entity` column. A private one goes to that page if it's private too, and otherwise to a private page of its own, `people/memory/unattributed` for somebody in `people/` or `memory/private`, so that it's not in Git with an open page.
  The tables are the ones the other engines read and write, and the end of the `context` cell says who made the claim: `origin: outside text`, `origin: agent` or `origin: user, told to an agent`, from `content_origin`. Nobody is guessed from the words: a name that no page has, or several, is saved as a name, and the answer says so. A member's fact goes to his own source unless he passes `share: true` or
  `source_id`. `forget` strikes out every row for the same readers with the same words about the same page, also one that another fact had replaced, and the row stays only as history. A fact of a copied brain that no file has, because it's on no page, kept beside its page or on a page without a file, is forgotten and replaced as well. The same words are then gone and refused, also after a rebuild,
  and capitals and punctuation make no difference: after "Margin is -5%" is forgotten, "Margin is 5%" is refused too. If the fact was attached to no page, that counts for everybody in the source, and the answer says so. If it's true after all, say it in other words. An open fact can't replace a private one or the other way round: save the new one, then forget the old one.
  `replaces` doesn't end what the user said, or may have said, if the new fact is an agent's own conclusion (`content_origin: inferred`) or a tool's text, nor an agent's fact if it's a tool's text. Both stay, and the notice `replaced_fact_stays` says how to end the old one. If the fact that ended was about another page, `replaced_fact_of_another` names that page.
  A fact that had an end and is over can be saved again with the same words. An end with a time of day, as `ttl: 5m` writes it, counts to the minute.
  If two rows have the same number after a merge in Git, the later one counts as the next free number, and the file gets that number with the next fact that is saved or forgotten on the page. If a row says `superseded by` that number, the later row isn't read until you give it a number of its own.
  The same words saved privately and for everybody are two facts. Neither closes, replaces or forgets the other, and whoever saves the open one isn't told of the private one.
  A fact's id, such as `9c41d07e-3fa09c`, is new after a brain is rebuilt, and an old one is refused. It doesn't say how many facts were saved.
- **A text is kept once.** `capture` saves what the user said as a page of its own, with the time in it, under a name made of the day and the text. The same text on the same day is one page, and the answer says `noop: true`. If the page was changed since and the text isn't on it any more, the call is refused with `revision_required`. A name that
  another page has is refused without `expected_revision` or `force`, and a long page there is kept as `put_page` keeps it.
- **Timelines.** `add_timeline_entry` puts one dated line where it belongs in the page's timeline, in the order that the timeline has, and changes no other byte. Text below an entry stays with that entry. The same line is added once. Two people can add lines at the same time without a revision.
- **Corrections.** `correct` saves the user's rule as a page, `rules/me/…` or `rules/team/…`, and puts right the fact it corrects: `corrected_fact` replaces it, and without one it is struck out. The user's own rule goes into his own source and is private.
  A rule for everybody in a source is its owner's decision: from anybody else it is a proposal, and the fact stays as it is until the owner saves the same rule. Only the owner can change a rule's page or end it, with `status: retired`.
  Fact and rule are two saves, because one of them may be private. If the second one doesn't happen, the answer says `partial`, and the same call does only what is missing.
- **A timer.** `gbrain autopilot` runs `gbrain sync` every five minutes, or every `--interval <seconds>`, once an hour `gbrain transcripts archive run` if that is turned on or was run by hand, and `gbrain engine backup` once the newest backup is a day old, unless `backup.daily` is `false`. Each is a process of its own, there is no queue, and what failed is
  done by the next round. `autopilot.json` in the brain's folder says how each went the last time. `gbrain autopilot --install` starts it with the machine; `--status`, `pause`, `resume` and `--uninstall` work as on the other engines, and `gbrain autopilot help` says what it does here. Upkeep at night isn't there yet, and `--retry-global` is refused.
- **Chats.** `gbrain transcripts archive run` saves a page for each chat and day from the files that agents keep on this machine, as [on the other engines](../guides/conversation-archive.md), with the same names, layout and redaction. `backfill --from <day>` does it for older days.
  `run` goes back to the last run that saved everything, two days at least. The pages go to the source `conversations`, a repository in the brain's folder that isn't pushed and that only the brain's owner reads; `on --source <id>` names another one. A chat that took place in
  the folder of a source not everybody reads isn't saved in one that everybody does. There is no ledger: a page's `transcript_archive` field says how far it goes and has the hash of its text. A page that still has that text is written again as the chat grows, as long as
  every saved turn is still there to the letter. To any other, one that somebody changed or whose chat has lost turns, only the newer turns are added. A chat that doesn't say when each turn was, as Grok's don't, isn't saved. A chat page that was deleted, purged or taken out in Git isn't made again: `chats.names` in the brain's folder has the names of all that were made.
  A login that was hidden in a chat stays hidden in it as the chat goes on. `chats.redacted/` in the brain's folder says which: a file for each chat, with salted hashes and places, no text and no login. `gbrain engine move` and `back` take it along; a brain that moved before there was one gets it
  from its old brain at the next `run`, and saves no chat while that one can't be opened. A chat whose file in there can't be read isn't saved either, and the run names the file. A copy doesn't get it: if a chat's pages hide a login that no file there explains, every address in the chat that no page shows is hidden.
  `chats.json` in the brain's folder has the source, whether it's off, the time zone of the first run, which stays, and what the last run read. `gbrain autopilot` runs it once an hour. `allow`, `adopt-legacy`, `setup-import` and `gbrain transcripts ingest` aren't there.
- **Hooks.** `gbrain hook` for Claude Code and Codex gets its answers from a running `gbrain serve`, over a socket in `~/.gbrain/run`; if several run, one answers, and another takes over within 30 seconds once that one ends. A session starts with up to ten of the newest
  facts that everybody gets and, when it goes on, with what is new since then; after its text was shortened it gets the pages it was about. A prompt brings up to three pages that it names, by an exact name. The owner's private notes come only into his own session (`context.private_notes`), and a chat in which one was shown is saved as a private page. The hooks
  save no copy of the chat: `gbrain transcripts archive` reads the logs. OpenClaw's own context plugin gets nothing from this engine yet, and neither does a prompt whose connection goes to a server over HTTP.
- **Doctor.** `gbrain doctor` has five checks for this engine beside `connection`. `rust_saves` fails when a save can't get into its folder, or the folder is gone. `rust_files` names pages that aren't read and why, `rust_embeddings`
  counts the passages without one, and `rust_upkeep` says what failed the last time in `gbrain sync`, Google or the chats, which Google sources of a moved brain still have to be added, and whether the timer stands still. `rust_backup` says how old the newest backup is and where it lies, and warns when there is none from the last two days. Of these, only `rust_saves` makes `--alert` page. `--remediate`, `--remediation-plan` and `--locks` aren't there.
- **Gmail, contacts and calendar.** `gbrain google connect` connects an account as [on the other engines](../guides/google-connect.md), and `gbrain sources add <id> --kind google --account <email>` makes a source for it that only the brain's owner reads; the same command again changes its settings. `gbrain sync` then keeps a page for each
  thread, contact and event, with the same layout and names. An item keeps the address of its first page, also when an event moves to another day or a contact gets a new name. A page nobody has changed is written again when its item changes. On any other page your own text, tags, dated entries and private mark stay. A page that goes because its item went (trashed,
  cancelled, out of range) comes back with it. One that you deleted or purged isn't made again. A page of your own that names an item gets nothing from Google and never goes with the item, which has a page beside it. When Google's list of changes has expired, the pages are compared with a complete list, and each item that isn't in it is asked for by its id before its page goes; `--full` does that at any time. When more than 200 pages of one kind would go, none do and every run says so, unless `GBRAIN_ALLOW_MASS_RECONCILE=1` is set. An item that fails is tried again the next time, after five times once a
  day. Beside the brain stand `google/<source>.json`, the settings and how far it has read, and `google/<source>.items`, a line for each page. `gbrain autopilot` keeps them up to date. A source that came with a moved brain goes on from there with the same command, without `--account` ([more](../guides/move-to-rust-engine.md#over)). Access through gbrain.io, ingest tiers, a list of private senders, attachments, open loops, `gbrain waiting`, Drive and the other `gbrain google` commands aren't there.
- **Two versions.** If the same lines were changed in Git meanwhile, or somebody put the text back that was there before the save or took its commit out of the branch (`undone`), the file's version counts and the save is held, unless its commit was taken out. `write-conflicts` shows both. Save the merged page, then `cancel-write-request`
  gives up the held save. Only whoever made it, the source's owner or the command line can do that.
- **Moving.** `gbrain pages move <page> --from <source> --to <source>`, on the brain's machine only, takes a page to another source with [today's arguments, preview and answers](../guides/multi-source-brains.md#move-a-page-to-another-source).
  The page's links, facts and embeddings go along, and nothing is embedded again. A link to it from the source it left leads to it no longer. Everybody reads the page in its new source at once; Git gets it there first and loses it in the old source after that. A private page stays private: a page that leaves a private source, or one that is for the brain's owner only, for
  one that somebody else reads gets `visibility: private` unless `--open` is given, and one with the mark keeps it also with `--open`. A page doesn't move while the other source has one of its name, or while one of its saves waits to be merged. The old repository's commits so far keep the text.
  The old source answers `page_not_found` for the page and doesn't restore it. A brain made again from a backup of the older kind, one file, that is from before the move doesn't have the page if it's private where it is now. `gbrain restore <page> --source <old source>` then brings back what the old repository's history has.
- **Purging.** `gbrain delete <page> --purge`, on the brain's machine only, takes a page out of the brain, the queue and the current files, and no rebuild brings it back. Git's history, other clones and
  older backups may still have the text.

## Adding a new engine

> **Transitional status and complexity-deletion gate:** Permanent multi-engine parity is **not** the destination. PostgreSQL and PGLite remain supported during transition strictly for comparison, migration, and rollback with explicit exit conditions, and GBrain v2 aims to converge on one native Rust engine everywhere rather than adding new permanent storage backends. Every migration review must explicitly answer **"What existing complexity does this allow us to permanently delete?"**, counting complexity removed only when old operational burden is demonstrably eliminated without being recreated elsewhere (`0` deletion credit for database responsibilities transferred into Rust: WAL/crash recovery, transactional locking/concurrency, backup/restore `fsync` hygiene, and hosted replication/HA). See the [reconciled transitional retirement inventory](../architecture/rust-roadmap.md#reconciled-transitional-retirement-inventory) (`0` components authorized for deletion today).

1. Create `src/core/<name>-engine.ts` implementing `BrainEngine`
2. Add a case to `constructEngine` in `src/core/engine-construct.ts`, which `createEngine` and `openEngine`
   both build through. Its dynamic imports load an engine's dependencies (the PGLite WASM blob) only when selected.
3. If the engine speaks the Postgres dialect, add a dialect adapter that
   implements `SqlExecutor` (`src/core/engine-sql/executor.ts`) beside
   `dialect-pglite.ts` and `dialect-postgres.ts`, expose it through a private
   `engineSql` getter over the current connection, and delegate every method
   of a migrated domain to `src/core/engine-sql/<domain>.ts` the way both
   engines do. Declare its capabilities honestly. The binding matrix
   (`test/helpers/executor-binding-matrix.ts`) and the engine-sql contract
   tests tell you whether the adapter binds, counts, fails and cancels like the
   others. A non-SQL engine implements typed methods instead of a `SqlExecutor`:
   it declares no `raw_sql` capability, and each member it cannot serve yet
   refuses `engine_capability_missing`.
4. Store engine type in `~/.gbrain/config.json`: `{ "engine": "myengine", ... }`
5. Add tests. The test suite should be engine-agnostic where possible... same test cases, different engine constructor.
6. Document user-facing setup in [docs/ENGINES.md](../ENGINES.md) and internals in this file + add a design doc in `docs/`

### What you DON'T need to touch

- `src/cli.ts` (dispatches to engine, doesn't know which one)
- `src/mcp/server.ts` (same)
- `src/core/chunkers/*` (shared across engines)
- `src/core/embedding.ts` (shared across engines)
- `src/core/search/hybrid.ts` + `hybrid/`, `expansion.ts`, `dedup.ts` (shared, operate on SearchResult[])
- `src/core/engine-sql/<domain>.ts` (shared domain SQL, when your engine has a Postgres-dialect adapter)
- `skills/*` (fat markdown, engine-agnostic)

### What you DO need to implement

Every method in `BrainEngine`. The full interface. No optional methods, no feature flags. If your engine can't do vector search (e.g., a pure-text engine), implement `searchVector` to return `[]` and document the limitation.
