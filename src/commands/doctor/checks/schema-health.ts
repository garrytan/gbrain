/**
 * Schema and extension health after a successful connection: pgvector and write-path shape checks, RLS, schema version + columns, the RLS event trigger and embedding coverage.
 *
 * Doctor registry entry module (refactor wave 1, W4 doctor). Each run*(ctx)
 * function holds one block of the former `buildChecks` body, moved
 * verbatim; the check order and the check-name categories are owned by
 * src/commands/doctor/registry.ts and src/core/doctor-categories.ts.
 */

import { embedBackfillFix } from '../../../core/embed-consent.ts';
import * as db from '../../../core/db.ts';
import { tryLoadConfig } from '../../../cli/safe-config.ts';
import { isSupabasePoolerUrl } from '../../../core/connection-manager.ts';
import { LATEST_VERSION } from '../../../core/migrate.ts';
import { schemaVersionHealth } from '../../../core/schema-version-health.ts';
import { pgvectorCheck, pagesUpsertArbiterCheck, linkSourceCheckConstraintCheck } from './core-health.ts';
import { pgliteScaleCheck } from './engine-fit.ts';
import { checkParkedEffects } from './parked-effects.ts';
import type { LostTableRule } from '../../../core/table-rules.ts';
import { checkManagedGuardSchemaDrift, checkPublicationRefusals } from './managed-guard.ts';
import { checkWorktreeRefreshStuck } from './worktree-refresh.ts';
import { checkPersistenceCounterDrift } from './persistence-compaction.ts';
import { checkPostgresCancellationDriver } from './postgres-cancellation.ts';
import { checkProjectionReadiness } from './projection-readiness.ts';
import type { Check } from '../../doctor.ts';
import type { BrainEngine } from '../../../core/engine.ts';
import { connectedEngine, entryChecks, type DoctorContext, type DoctorEntry, doctorHealth } from '../context.ts';
import { embeddingsDisabled } from '../../../core/embedding-disabled.ts';
import { readWaitingPassages, waitingPassagesLine } from '../../../core/embedding-waiting.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import { quoteIdentifier, resolveActiveEmbeddingColumnFromEngine } from '../../../core/search/embedding-column.ts';
import { agentFix, checkError, doctorVerify, infoCheck, keylessEnablementFix } from '../check-fix.ts';
import { embeddablePageFilter } from '../../../core/page-size-policy.ts';
import { readMigrationTimeout } from '../../../core/migration-timeout.ts';
import { migrationTimeoutAdvice } from '../../../core/migration-timeout-advice.ts';
import type { MissingTable, MissingTablesReport } from '../../../core/schema-missing-tables.ts';

const MISSING_TABLES_DOCS = 'docs/guides/repair.md#missing-tables';

async function runPgvector(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = entryChecks(ctx);

  // 4. pgvector extension
  progress.heartbeat('pgvector');
  checks.push(await pgvectorCheck(engine));
  const postgresCancellation = await checkPostgresCancellationDriver(engine);
  if (postgresCancellation) checks.push(postgresCancellation);

  // 4a-bis. #550: pages(source_id, slug) upsert arbiter — when missing, every
  // page write fails brain-wide and the version counter can't see the drift.
  progress.heartbeat('pages_upsert_arbiter');
  checks.push(await pagesUpsertArbiterCheck(engine));
  checks.push(await checkProjectionReadiness(engine));

  // 4a-bis. Parked postcommit effects (#5612) and receipt-bytes counter drift (#6696 A10); capacity and compaction are ops entries (checks/ops-sections.ts).
  progress.heartbeat('parked_effects');
  checks.push(await checkPersistenceCounterDrift(engine), await checkParkedEffects(engine), await checkWorktreeRefreshStuck(engine));
  // #5983/#5974: schema drift on guarded tables and writes the database refused.
  checks.push(await checkManagedGuardSchemaDrift(engine), await checkPublicationRefusals(engine));

  // 4a-ter. #4613: links_link_source_check shape — a ledger-current brain
  // whose CHECK reverted to the pre-v114 allowlist rejects every kebab
  // provenance write; the version counter can't see it.
  progress.heartbeat('links_link_source_check');
  checks.push(await linkSourceCheckConstraintCheck(engine));

  // 4b. pglite_scale — engine-fit signal: makes the init-time 1000-file
  // Supabase suggestion re-evaluable for the life of the brain.
  progress.heartbeat('pglite_scale');
  {
    const scale = await pgliteScaleCheck(engine);
    if (scale) checks.push(scale);
  }
  return checks;
}

export const pgvectorEntry: DoctorEntry = {
  name: 'pgvector',
  emits: [
    'pgvector',
    'postgres_cancellation_driver',
    'pages_upsert_arbiter',
    'text_projection_readiness',
    'persistence_counter_drift',
    'parked_effects',
    'worktree_refresh_stuck',
    'managed_guard_schema_drift',
    'publication_refusals',
    'links_link_source_check',
    'pglite_scale',
  ],
  run: runPgvector,
};

async function runRls(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // (pgbouncer_prepare moved ABOVE the connection check — URL-only, must
  // survive a dead DB.)

  // 5. RLS — check ALL public tables, not just gbrain's own.
  // Any table without RLS in the public schema is a security risk:
  // Supabase exposes the public schema via PostgREST, so tables without
  // RLS are readable/writable by anyone with the anon key.
  //
  // Escape hatch ("write it in blood"): if a user or plugin deliberately
  // wants a public-schema table readable by the anon key (analytics,
  // materialized views the anon key needs), they can exempt it with a
  // Postgres COMMENT whose value starts with:
  //
  //     GBRAIN:RLS_EXEMPT reason=<non-empty reason>
  //
  // The comment lives in pg_description, survives pg_dump, is visible in
  // schema diffs, and requires raw SQL in psql to set — there is no
  // `gbrain rls-exempt add` CLI on purpose. Doctor re-enumerates the
  // exemption list on every successful run so exempt tables never go
  // invisible. See docs/guides/rls-and-you.md.
  progress.heartbeat('rls');
  if (engine.kind === 'pglite') {
    // PGLite is embedded and single-user — no PostgREST exposure,
    // RLS is not a meaningful security boundary here.
    checks.push({
      name: 'rls',
      status: 'ok',
      message: 'Skipped (PGLite — no PostgREST exposure, RLS not applicable)',
    });
  } else {
    try {
      const sql = db.getConnection();
      // Left-join pg_description so we get the (optional) COMMENT ON TABLE
      // value alongside rowsecurity in a single round-trip. Filter to
      // base tables in the public schema.
      const tables = await sql`
        SELECT
          t.tablename,
          t.rowsecurity,
          COALESCE(
            obj_description(format('public.%I', t.tablename)::regclass, 'pg_class'),
            ''
          ) AS comment
        FROM pg_tables t
        WHERE t.schemaname = 'public'
      `;
      const EXEMPT_RE = /^GBRAIN:RLS_EXEMPT\s+reason=\S.{3,}/;
      const exempt: string[] = [];
      const gaps: string[] = [];
      for (const t of tables as Array<any>) {
        if (t.rowsecurity) continue;
        if (EXEMPT_RE.test(t.comment || '')) {
          exempt.push(t.tablename);
        } else {
          gaps.push(t.tablename);
        }
      }
      if (gaps.length === 0) {
        const suffix = exempt.length > 0
          ? ` (${exempt.length} explicitly exempt: ${exempt.join(', ')})`
          : '';
        checks.push({
          name: 'rls',
          status: 'ok',
          message: `RLS enabled on ${tables.length - exempt.length}/${tables.length} public tables${suffix}`,
        });
      } else {
        const exposure = await publicSchemaExposure(sql);
        const names = gaps.join(', ');
        // Double-escape " inside identifiers so a pathological table name
        // like `weird"table` renders as `"weird""table"` in the remediation
        // SQL (matches how Postgres parses quoted identifiers). Doubling
        // any existing " is the minimum needed to keep the output valid
        // copy-paste SQL. Extremely rare in practice but cheap to get right.
        const fixes = gaps
          .map(n => `ALTER TABLE "public"."${n.replace(/"/g, '""')}" ENABLE ROW LEVEL SECURITY;`)
          .join(' ');
        const exemptInfo = exempt.length > 0
          ? ` (${exempt.length} other table(s) explicitly exempt.)`
          : '';
        const fixTail = `Fix: ${fixes} ` +
          `If a table should stay readable by the anon key on purpose, see docs/guides/rls-and-you.md for the GBRAIN:RLS_EXEMPT comment escape hatch.`;
        const gapLine = `${gaps.length} table(s) WITHOUT Row Level Security: ${names}.${exemptInfo} `;
        checks.push(exposure
          ? { name: 'rls', status: 'fail', message: `${gapLine}The public schema may be served to the anon key (${exposure}). ${fixTail}` }
          : { name: 'rls', status: 'warn', message: `${gapLine}No PostgREST exposure detected (no anon, authenticated, authenticator or service_role role; not a Supabase URL), so this is a warning: enable RLS before putting PostgREST or a similar API in front of the public schema. ${fixTail}` });
      }
    } catch {
      checks.push(checkError('rls', 'check RLS status'));
    }
  }
  return checks;
}

export const rlsEntry: DoctorEntry = { name: 'rls', emits: ['rls'], run: runRls };

/** PostgREST role conventions or a Supabase host mean the public schema may be reachable with the anon key; null when neither is present. */
async function publicSchemaExposure(sql: ReturnType<typeof db.getConnection>): Promise<string | null> {
  const roles = await sql`SELECT rolname FROM pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'authenticator', 'service_role') ORDER BY rolname`;
  if (roles.length > 0) return `PostgREST role(s) present: ${(roles as unknown as Array<{ rolname: string }>).map(r => r.rolname).join(', ')}`;
  const url = tryLoadConfig()?.database_url ?? '';
  let host = '';
  try { host = new URL(url.replace(/^postgres(ql)?:\/\//, 'http://')).hostname; } catch { /* no parsable URL */ }
  return /(^|\.)supabase\.(co|com)$/i.test(host) || isSupabasePoolerUrl(url) ? 'Supabase database URL' : null;
}

async function runSchemaVersion(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = entryChecks(ctx);

  // 6. Schema version — also surfaces the #218 state: if schema_version is
  // 0/missing but the DB connected, migrations never ran. That's the same
  // class as a half-migrated install, just from a different root cause (an
  // interrupted install). Message is actionable either way.
  progress.heartbeat('schema_version');
  let schemaVersion = 0;
  try {
    const version = await engine.getConfig('version');
    schemaVersion = parseInt(version || '0', 10);
    const timeout = schemaVersion > 0 && schemaVersion < LATEST_VERSION ? await readMigrationTimeout(engine, schemaVersion) : null;
    if (timeout) {
      const advice = migrationTimeoutAdvice(timeout, doctorVerify('schema_version'));
      checks.push({ name: 'schema_version', status: 'warn', message: `Version ${schemaVersion}, latest is ${LATEST_VERSION}. ${advice.message}`, details: { migration_timeout: timeout }, fix: advice.fix });
    } else {
      checks.push({ name: 'schema_version', ...schemaVersionHealth(schemaVersion, LATEST_VERSION) });
    }

    // 6b. Schema columns — gbrain#4421/#4425. The ledger counter alone can
    // lie: a PgBouncer transaction-mode pooler can swallow an ALTER TABLE
    // while the migration runner still advances config.version, leaving the
    // ledger "current" over a physically narrower table. The read-only column
    // diff below does the same live-column check `gbrain init --migrate-only`
    // already self-heals with — but a plain diagnostic run never issues DDL.
    if (schemaVersion > LATEST_VERSION) {
      // Forward skew (schemaVersionHealth warns AHEAD above): an ahead DB is
      // a superset of this client's expected columns — the diff below would
      // only mislead. "Upgrade this client" is the real fix; skip the diff.
    } else if (schemaVersion >= LATEST_VERSION) {
      // Ledger-current branch. Dynamic import is deliberate: the positional
      // source guard in test/doctor-schema-column-diff.test.ts pins that the
      // diff consult lives INSIDE this branch (a behind DB is EXPECTED to
      // miss columns from unapplied migrations — schema_version's own warn
      // covers that already, so the diff would only mislead there too).
      progress.heartbeat('schema_columns');
      try {
        const { detectMissingColumns } = await import('../../../core/schema-verify.ts');
        const detected = await detectMissingColumns(engine);
        if (detected.missing.length === 0) {
          checks.push({ name: 'schema_columns', status: 'ok', message: `${detected.checked} column(s) verified against live schema` });
        } else {
          const cols = detected.missing.map(m => `${m.table}.${m.column}`).join(', ');
          checks.push({
            name: 'schema_columns',
            status: 'warn',
            message:
              `${detected.missing.length} column(s) missing despite schema_version reporting up to date: ${cols}. ` +
              `The migration ledger advanced past a swallowed ALTER TABLE (PgBouncer transaction-mode is the ` +
              `usual cause). Fix: gbrain init --migrate-only (runs the schema self-heal); if it persists, ` +
              `connect directly to Postgres (not the pooler) first.`,
          });
        }
      } catch {
        checks.push(checkError('schema_columns', 'verify live schema columns'));
      }
    }
    // 6c. #6911: tables the applied migrations created that the brain no longer has (the ledger cannot see a drop).
    // Below head too: a missing cache that a pending migration alters wedges apply-migrations with 42P01.
    progress.heartbeat('schema_missing_tables');
    try {
      const { readMissingTables } = await import('../../../core/schema-missing-tables.ts');
      checks.push({ name: 'schema_missing_tables', ...missingTablesFields(await readMissingTables(engine)) });
    } catch (error) {
      checks.push(checkError('schema_missing_tables', 'check for tables the applied migrations created', error));
    }
    progress.heartbeat('table_rules');
    try {
      const { lostTableRules } = await import('../../../core/table-rules.ts');
      const { setAsideRows } = await import('../../../core/set-aside.ts');
      checks.push({ name: 'table_rules', ...tableRulesFields(await lostTableRules(engine), await setAsideRows(engine)) });
    } catch (error) {
      checks.push(checkError('table_rules', 'check the keys, defaults and links of the main tables', error));
    }
  } catch {
    checks.push(checkError('schema_version', 'check schema version'));
  }
  ctx.schemaVersion = schemaVersion;
  return checks;
}

const TABLE_RULES_DOCS = 'docs/guides/repair.md#table-rules';

/** The table_rules verdict: which main table lost which rule, and what that stops. A lost key or number loses work, so it fails. */
export function tableRulesFields(lost: readonly LostTableRule[], setAside: number): Omit<Check, 'name'> {
  const kept = setAside ? ` ${setAside} row(s) an earlier repair could not keep in their table are in gbrain_repair.set_aside (${TABLE_RULES_DOCS}).` : '';
  if (!lost.length) return { status: 'ok', message: `The main tables have their keys, defaults and links.${kept}` };
  const tables = [...new Set(lost.map(rule => rule.table))];
  const numbered = lost.some(rule => rule.column === 'id'), links = lost.some(rule => rule.rule === 'link'), others = lost.some(rule => rule.column !== 'id' && rule.rule !== 'link');
  const of = (table: string) => lost.filter(rule => rule.table === table).map(rule => rule.rule === 'key' ? 'primary key' : rule.rule === 'link' ? `link ${rule.column} to ${rule.parent}` : `${rule.rule === 'default' ? 'default' : 'NOT NULL'} ${rule.column}`).join(', ');
  const message = `${tables.map(table => `${table} lacks: ${of(table)}`).join('. ')}. `
    + [numbered && 'A new row gets no number, so a save cannot find it again: an entry taken out of a page stays stored.',
      links && 'Rows of a deleted page stay.', others && 'A new row can lack its time or another value.'].filter(Boolean).join(' ')
    + ` The usual cause is a table that was copied and swapped by hand. Preview: gbrain repair table-rules; apply: gbrain repair table-rules --apply (no row is deleted; saving waits meanwhile).${kept}`;
  return { status: numbered ? 'fail' : 'warn', message, details: { code: 'table_rules', lost, fix: { kind: 'run_command', argv: ['gbrain', 'repair', 'table-rules'] }, docs: TABLE_RULES_DOCS, repair: 'table-rules' },
    fix: agentFix(['gbrain', 'repair', 'table-rules'], 'Previews which main tables get their key, defaults and links back; --apply repairs them, one transaction per table, and deletes no row.', 'table_rules', { docs: TABLE_RULES_DOCS }) };
}

/**
 * #6911: the schema_missing_tables verdict. A missing rebuildable cache warns with the repair preview; a missing
 * user-data table fails, because base-schema replays (init --migrate-only, upgrade, apply-migrations) recreate it
 * empty and clear this check while the rows stay lost; any other missing table warns.
 */
function missingTablesFields(report: MissingTablesReport): Omit<Check, 'name'> {
  if (report.status === 'skipped') {
    return { status: 'ok', message: `Skipped: the brain schema is v${report.version}, newer than this client (v${report.latest}); upgrade gbrain to check it.` };
  }
  if (!report.missing.length) {
    return { status: 'ok', message: report.scope === 'all_tables' ? `All ${report.checked} table(s) the applied migrations create exist.`
      : `All ${report.checked} rebuildable cache table(s) the applied migrations create exist.` };
  }
  const caches = report.missing.filter(m => m.recreatable);
  const userData = report.missing.filter(m => !m.recreatable && m.loss_kind === 'user_data');
  const other = report.missing.filter(m => !m.recreatable && m.loss_kind !== 'user_data');
  const names = (list: MissingTable[]) => list.map(m => m.table).join(', ');
  const sentences = [`${report.missing.length} table(s) the applied migrations create are missing, and apply-migrations will not recreate them from the migrations that already ran`];
  if (caches.length) sentences.push(`Rebuildable cache(s) ${names(caches)}: preview recreating them empty with gbrain repair missing-tables, then apply the printed command after the user agrees`);
  if (userData.length) sentences.push(`${names(userData)} hold user data: restore their rows from a backup before running gbrain init --migrate-only, gbrain upgrade or apply-migrations, which recreate a base-schema table empty and clear this check while the rows stay lost (see ${MISSING_TABLES_DOCS})`);
  if (other.length) sentences.push(`${names(other)} hold no user data: gbrain init --migrate-only recreates the ones the base schema defines; report any it does not (see ${MISSING_TABLES_DOCS})`);
  return { status: userData.length ? 'fail' : 'warn', message: `${sentences.join('. ')}.`,
    details: { missing: report.missing, checked: report.checked, scope: report.scope, docs: MISSING_TABLES_DOCS },
    ...(caches.length
      ? { fix: agentFix(['gbrain', 'repair', 'missing-tables', '--json'], 'Read-only preview: lists each rebuildable cache table it would recreate empty and prints the apply command with its hash. Apply only after the user agrees.',
        'schema_missing_tables', { docs: MISSING_TABLES_DOCS }) }
      : { fix_unavailable_reason: 'operator_judgement' as const }) };
}

export const schemaVersionEntry: DoctorEntry = {
  name: 'schema_version',
  emits: ['schema_version', 'schema_columns', 'schema_missing_tables', 'table_rules'],
  tier: 'quick',
  run: runSchemaVersion,
};

async function runRlsEventTrigger(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // Note: we intentionally DO NOT fail on "schema v7+ but no preferences.json".
  // That's a valid fresh-install state after `gbrain init` — the migration
  // orchestrator writes preferences, but `init` alone doesn't run it. The
  // partial-completed.jsonl check in the filesystem section (step 3) is
  // the canonical half-migration signal and fires when the stopgap ran
  // but `apply-migrations` didn't follow up.

  // 7. RLS event trigger (post-install drift detector for v35 auto-RLS).
  // Catches the case where an operator manually drops the trigger to debug
  // something and forgets to recreate it. Does NOT catch install-time silent
  // failure — runMigrations rethrows on SQL failure and only bumps
  // config.version after success, so a failed v35 install means version
  // stays at 34 and check #6 (schema_version) fires loudly.
  //
  // Healthy evtenabled values: 'O' (origin) and 'A' (always). 'R' is
  // replica-only and would NOT fire in normal origin sessions; 'D' is
  // disabled. Both of those are warn states.
  progress.heartbeat('rls_event_trigger');
  if (engine.kind === 'pglite') {
    checks.push({
      name: 'rls_event_trigger',
      status: 'ok',
      message: 'Skipped (PGLite — no event trigger support)',
    });
  } else {
    try {
      const sql = db.getConnection();
      const rows = await sql`
        SELECT evtname, evtenabled FROM pg_event_trigger
        WHERE evtname = 'auto_rls_on_create_table'
      `;
      if (rows.length === 0) {
        checks.push({
          name: 'rls_event_trigger',
          status: 'warn',
          message:
            'Auto-RLS event trigger missing. New tables created outside gbrain may not get RLS. ' +
            'Fix: recreate it with the SQL in docs/guides/rls-and-you.md ("What if the trigger gets dropped?").',
        });
      } else if (rows[0].evtenabled !== 'O' && rows[0].evtenabled !== 'A') {
        checks.push({
          name: 'rls_event_trigger',
          status: 'warn',
          message:
            `Auto-RLS event trigger present but evtenabled=${rows[0].evtenabled} ` +
            `(not origin/always). Trigger will not fire in normal sessions. ` +
            `Fix: ALTER EVENT TRIGGER auto_rls_on_create_table ENABLE;`,
        });
      } else {
        checks.push({
          name: 'rls_event_trigger',
          status: 'ok',
          message: 'Auto-RLS event trigger installed',
        });
      }
    } catch {
      checks.push(checkError('rls_event_trigger', 'check RLS event trigger'));
    }
  }
  return checks;
}

export const rlsEventTriggerEntry: DoctorEntry = {
  name: 'rls_event_trigger',
  emits: ['rls_event_trigger'],
  run: runRlsEventTrigger,
};

/**
 * A backlog warns only when it is both large (over 1,000 chunks or 1% of
 * embeddable chunks) and old: its oldest pending chunk has waited longer than
 * this. A fresh brain draining its first embed, an edited page and a model
 * swap re-embed all start their wait at the moment the vector went missing
 * (`content_chunks.embedding_pending_since`), so they stay `ok` while they
 * drain inside the window.
 */
export const EMBEDDING_BACKLOG_MAX_AGE_S = 24 * 60 * 60;
const EMBEDDING_BACKLOG_MIN_CHUNKS = 1_000;
const EMBEDDING_BACKLOG_MIN_SHARE = 0.01;

interface BacklogAge { oldest_pending_age_s: number; backfilled: boolean }

/**
 * Age of the oldest chunk the health counters call missing (live, on a page
 * an embed run may send, registry-active vector NULL). Null when it cannot be read: the
 * column is absent, or a pending chunk carries no pending-since stamp.
 */
async function readBacklogAge(engine: BrainEngine): Promise<BacklogAge | null> {
  try {
    const column = quoteIdentifier((await resolveActiveEmbeddingColumnFromEngine(engine, { fallbackToLegacy: true })).name);
    const [row] = await engine.executeRaw<{ age_s: number | null; unaged: number; backfilled: boolean | null }>(
      `SELECT EXTRACT(EPOCH FROM now() - min(cc.embedding_pending_since))::float8 AS age_s,
              count(*) FILTER (WHERE cc.embedding_pending_since IS NULL)::int AS unaged,
              min(cc.embedding_pending_since) <= (SELECT value::timestamptz FROM config
                WHERE key = 'embedding_pending_since_backfilled_at') AS backfilled
         FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
        WHERE cc.${column} IS NULL AND p.deleted_at IS NULL
          AND ${embeddablePageFilter('p')}`);
    if (!row || row.age_s === null || Number(row.unaged) > 0) return null;
    return { oldest_pending_age_s: Math.max(0, Math.round(Number(row.age_s))), backfilled: row.backfilled === true };
  } catch {
    return null;
  }
}

function formatWait(seconds: number): string {
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 172_800) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

async function runEmbeddings(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // 8. Embedding health
  progress.heartbeat('embeddings');
  try {
    // A keyless brain has no embedding backlog to drain: recommending a paid
    // catch-up there would send the agent into a refusal.
    if (await embeddingsDisabled(engine)) {
      checks.push(infoCheck('embeddings', 'Not applicable: embeddings are disabled on this brain (keyword search keeps working).', 'disabled_by_choice', keylessEnablementFix()));
      return checks;
    }
    const health = await doctorHealth(ctx);
    const pct = (health.embed_coverage * 100).toFixed(0);
    // Coverage + missing now share one source (the stored vector over
    // eligible chunks), so the two numbers can no longer contradict each
    // other. When the READ path rides a custom active column, say so — this
    // check reports the default write-side column; the active-column truth
    // lives in embedding_column_registry.
    let carveOut = '';
    try {
      const activeCol = await engine.getConfig('search_embedding_column');
      if (activeCol && activeCol !== 'embedding') {
        carveOut = ` (read path uses '${activeCol}'; see embedding_column_registry)`;
      }
    } catch {
      // Config read is best-effort; the coverage numbers stand alone.
    }
    const backlog = health.missing_embeddings;
    const age = backlog > 0 ? await readBacklogAge(engine) : null;
    const ageDetails = {
      backlog,
      oldest_pending_age_s: age?.oldest_pending_age_s ?? null,
      age_threshold_s: EMBEDDING_BACKLOG_MAX_AGE_S,
      ...(age?.backfilled ? { age_source: 'created_at_backfill' } : {}),
    };
    let waiting: Awaited<ReturnType<typeof readWaitingPassages>> = null, waitingText = '';
    try {
      waiting = await readWaitingPassages(engine);
      if (waiting) waitingText = ` ${waitingPassagesLine(waiting)}`;
    } catch (err) {
      rethrowCapabilityRefusal(err);
      waitingText = ' Passages waiting longer than two days could not be counted.';
    }
    if (backlog === 0) {
      checks.push({ name: 'embeddings', status: waiting?.needs_repair ? 'warn' : 'ok', message: `${pct}% coverage, ${backlog} missing${carveOut}${waitingText ? `.${waitingText}` : ''}`,
        details: { ...ageDetails, ...(waiting ? { code: 'embedding_waiting', waiting } : {}) },
        ...(waiting?.needs_repair ? { fix: embedBackfillFix({ backlog: waiting.passages, verifyCheck: 'embeddings' }) } : {}) });
      return checks;
    }
    // The backlog's fix is the catch-up drain: a plain `embed --stale` stops
    // at its 30-minute budget, which on a large brain leaves most of the
    // backlog behind (52k documents: 51,910 chunks after one run).
    const fix = 'gbrain embed --stale --catch-up';
    const details = { code: 'embedding_backlog', ...ageDetails, fix, requires_user_approval: 'paid embedding calls',
      docs: 'docs/operations/backfill-pacing.md#large-brain-deadlines' };
    const fixText = `Fix: ${fix} (runs until the backlog is empty; a plain gbrain embed --stale stops after its 30-minute budget). ` +
      'It makes paid embedding calls: confirm with the user unless embedding spend is already approved.';
    // Without a readable age (pre-migration schema, unstamped rows) the
    // coverage rule decides: warn below 90%.
    const stale = age
      ? (backlog > EMBEDDING_BACKLOG_MIN_CHUNKS || 1 - health.embed_coverage > EMBEDDING_BACKLOG_MIN_SHARE)
        && age.oldest_pending_age_s > EMBEDDING_BACKLOG_MAX_AGE_S
      : health.embed_coverage < 0.9;
    const waited = age
      ? ` Oldest pending chunk has waited ${formatWait(age.oldest_pending_age_s)}${age.backfilled ? ' (backfilled from its creation time)' : ''}; a large backlog warns after ${formatWait(EMBEDDING_BACKLOG_MAX_AGE_S)}.`
      : '';
    const summary = health.embed_coverage > 0 ? `${pct}% coverage, ${backlog} missing` : 'No embeddings yet';
    checks.push({ name: 'embeddings', status: stale || waiting?.needs_repair ? 'warn' : 'ok',
      message: `${summary}${carveOut}. Backlog: ${backlog} chunk(s) without embeddings.${waited}${waitingText} ${fixText}`,
      details: waiting ? { ...details, waiting } : details, fix: embedBackfillFix({ backlog, verifyCheck: 'embeddings' }) });
  } catch {
    checks.push(checkError('embeddings', 'check embedding health'));
  }
  return checks;
}

export const embeddingsEntry: DoctorEntry = { name: 'embeddings', emits: ['embeddings'], run: runEmbeddings };
