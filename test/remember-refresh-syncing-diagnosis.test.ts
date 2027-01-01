/**
 * Remember refusal during a syncing worktree refresh, actionable
 * doctor diagnosis, slow-vs-abandoned distinction, ON_MAIN_NOT_INDEXED catch-up,
 * and exactly one durable searchable fact across PGLite and PostgreSQL.
 *
 * A refresh stops holding saves once it is syncing; these cases keep it holding (holdUntilCompleted), as an older process does.
 *
 * Preserves all 3 distinct outcomes:
 *   1. Write refused: 0 durable facts, 0 journal requests; retry once refresh clears.
 *   2. Write committed/on-main but not indexed (ON_MAIN_NOT_INDEXED): indexing catches
 *      up without another write and produces exactly one searchable fact.
 *   3. Abandoned refresh vs slow active refresh: recovery, refusal guidance, and
 *      doctor --json distinguish a dead owner (orphaned) from a live holder.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { checkWorktreeRefreshStuck } from '../src/commands/doctor/checks/worktree-refresh.ts';
import { computeDoctorReport } from '../src/commands/doctor.ts';
import { _setRefreshFenceWaitForTests } from '../src/core/persistence/admission-retry.ts';
import { getWriteRequestById } from '../src/core/persistence/journal.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { disposePersistenceConsumer, waitForWrite } from '../src/core/persistence/service.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { replayImportedRemembers } from '../src/core/repair/failed-writes.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { attachRefreshRefusalContext, enrichWorktreeRefreshingError, readRefreshSyncBudgetMs } from '../src/core/persistence/refresh-refusal-diagnosis.ts';
import { refreshWorktree, resumeWorktreeRefreshes } from '../src/core/persistence/worktree-refresh.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { holdUntilCompleted, page, setupRefreshFixture, type RefreshFixture } from './helpers/worktree-refresh-fixture.ts';

const backends = testBackends();
const dir = mkdtempSync(join(tmpdir(), 'gbrain-refresh-diag-'));
const cases: Array<{ engine: BrainEngine; database: GBrainConfig; close: () => Promise<void> }> = [];

beforeAll(async () => {
  if (backends.includes('pglite')) {
    const database = { engine: 'pglite', database_path: join(dir, 'brain.pglite') } as GBrainConfig;
    const engine = new PGLiteEngine();
    await engine.connect(database); await engine.initSchema();
    cases.push({ engine, database, close: () => engine.disconnect() });
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    cases.push({ engine: pg.engine, database: { engine: 'postgres', database_url: pg.databaseUrl } as GBrainConfig, close: pg.close });
  }
}, 120_000);

afterEach(() => { _setRefreshFenceWaitForTests(null); resetWriteSwitches(); });

afterAll(async () => {
  for (const item of cases) { await disposePersistenceConsumer(item.engine); await item.close(); }
  rmSync(dir, { recursive: true, force: true });
});

type Case = typeof cases[number];
type Row = { id: string; state: string; outcome: Record<string, any> };
const ENTITY_SLUG = 'people/alice-example';
const entityPage = (extra = '') => `---\ntitle: Alice Example\ntype: person\n---\nAlice Example works at Acme Example.\n${extra}`;

const call = async (f: RefreshFixture, tool: string, args: Record<string, unknown>, sourceId = f.alpha, transport: 'stdio' | 'http' = 'stdio') => {
  const result = await dispatchToolCall(f.engine, tool, args, {
    remote: true, transport, sourceId, admissionOrigin: 'interactive',
  });
  return { isError: result.isError === true, body: JSON.parse(result.content[0]!.text) as Record<string, any> };
};

async function seedEntity(f: RefreshFixture, sourceId = f.alpha): Promise<void> {
  await f.put(sourceId, ENTITY_SLUG, entityPage());
}

async function factRows(engine: BrainEngine, sourceId: string, token: string) {
  return engine.executeRaw<{ id: string; fact: string; source: string | null; entity_slug: string | null }>(
    `SELECT id::text, fact, source, entity_slug FROM facts WHERE source_id=$1 AND fact LIKE $2 AND expired_at IS NULL`,
    [sourceId, `%${token}%`],
  );
}

/** Verifies query, search, entity, recall, and the facts table all surface exactly one searchable fact with intact provenance. */
async function expectExactlyOneSearchableFact(f: RefreshFixture, sourceId: string, token: string, provenance: string): Promise<void> {
  const rows = await factRows(f.engine, sourceId, token);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.source).toBe(provenance);
  expect(rows[0]!.entity_slug).toBe(ENTITY_SLUG);

  const recall = await call(f, 'recall', { query: token, source_id: sourceId }, sourceId);
  expect(recall.isError).toBe(false);
  const recallHits = (recall.body.facts ?? []).filter((item: Record<string, any>) => String(item.claim ?? item.fact ?? '').includes(token));
  expect(recallHits).toHaveLength(1);
  expect(recallHits[0].provenance ?? recallHits[0].source).toBe(provenance);

  const entity = await call(f, 'entity', { name: ENTITY_SLUG, source_id: sourceId }, sourceId);
  expect(entity.isError).toBe(false);
  expect(entity.body.found).toBe(true);
  const entityFacts = (entity.body.card?.recent_facts ?? []).filter((item: Record<string, any>) => String(item.fact ?? '').includes(token));
  expect(entityFacts).toHaveLength(1);

  const search = await call(f, 'search', { query: token, match: 'keyword', source_id: sourceId }, sourceId);
  expect(search.isError).toBe(false);
  const searchResults = (Array.isArray(search.body) ? search.body : (search.body.results ?? [])) as Array<Record<string, any>>;
  const searchHits = searchResults.filter(r => r.slug === ENTITY_SLUG && String(r.chunk_text ?? '').includes(token));
  expect(searchHits, JSON.stringify(search.body)).toHaveLength(1);

  const query = await call(f, 'query', { query: token, source_id: sourceId, expand: false }, sourceId);
  expect(query.isError).toBe(false);
  const queryResults = (Array.isArray(query.body) ? query.body : (query.body.results ?? [])) as Array<Record<string, any>>;
  const queryHits = queryResults.filter(r => r.slug === ENTITY_SLUG && String(r.chunk_text ?? '').includes(token));
  expect(queryHits, JSON.stringify(query.body)).toHaveLength(1);
}

async function withKilledSyncingRefresh(
  item: Case,
  setupUpstream: (f: RefreshFixture) => string,
  fn: (k: { f: RefreshFixture; target: string; old: string; pid: number; orphan: Row }) => Promise<void>,
  opts: { seedUpstreamEntity?: boolean } = {},
): Promise<void> {
  const caseDir = mkdtempSync(join(dir, 'killed-'));
  const home = join(caseDir, 'home');
  await withEnv({ GBRAIN_HOME: home }, async () => {
    const f = await setupRefreshFixture(item.engine, caseDir);
    if (opts.seedUpstreamEntity) {
      f.push(`alpha/${ENTITY_SLUG}.md`, entityPage());
      expect((await refreshWorktree(f.engine, f.alpha)).status).toBe('completed');
    } else {
      await seedEntity(f);
    }
    await disposePersistenceConsumer(item.engine);
    const old = f.head();
    const target = setupUpstream(f);
    if (item.engine.kind === 'pglite') await item.engine.disconnect();
    const run = spawnSync(process.execPath, [join(import.meta.dir, 'helpers/worktree-refresh-child.ts')], {
      encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, GBRAIN_HOME: home, GBRAIN_TEST_REFRESH_CHILD: JSON.stringify({ database: item.database, sourceId: f.alpha, worktreeId: f.worktreeId, mode: 'kill-syncing' }) },
    });
    if (item.engine.kind === 'pglite') await item.engine.connect(item.database);
    const line = run.stdout.split('\n').find(row => row.startsWith('REFRESH_KILLED_IN_SYNCING '));
    expect(line, `${run.stdout}\n${run.stderr}`).toBeDefined();
    expect(run.signal).toBe('SIGKILL');
    const pid = Number(line!.split(' ')[1]);
    const rows = (await f.refreshRows() as Row[]).filter(row => row.state === 'syncing');
    expect(rows).toHaveLength(1);
    const orphan = rows[0]!;
    await holdUntilCompleted(item.engine);
    expect(orphan.outcome.holder).toMatchObject({ pid });
    expect(f.head()).toBe(target);
    expect(await f.lastCommit(f.alpha)).toBe(old);
    try { await fn({ f, target, old, pid, orphan }); }
    finally {
      await item.engine.executeRaw(`UPDATE persistence_worktree_refreshes SET state='aborted',completed_at=now(),updated_at=now() WHERE worktree_id=$1::uuid AND state IN ('draining','fenced','merged','syncing','recovery_required')`, [f.worktreeId]).catch(() => undefined);
      await disposePersistenceConsumer(item.engine);
      rmSync(caseDir, { recursive: true, force: true });
    }
  });
}

test('slow active syncing refresh: remember refuses without journaling, doctor distinguishes live active/slow from abandoned, and retry lands exactly one searchable fact', async () => {
  for (const item of cases) {
    const caseDir = mkdtempSync(join(dir, 'live-'));
    await withEnv({ GBRAIN_HOME: join(caseDir, 'home') }, async () => {
      const f = await setupRefreshFixture(item.engine, caseDir);
      try {
        await seedEntity(f);
        f.push('alpha/upstream-live.md', page('Upstream live', 'Incoming note during slow live refresh.'));
        _setRefreshFenceWaitForTests(0);
        let reached!: () => void, release!: () => void, refreshId = '';
        const atSyncing = new Promise<void>(resolve => { reached = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        const running = refreshWorktree(f.engine, f.alpha, {
          hooks: { boundary: async (point, row) => { if (point === 'syncing') { await holdUntilCompleted(f.engine); refreshId = row.id; reached(); await gate; } } },
        });
        await atSyncing;
        const token = `cobaltlive${randomUUID().replace(/-/g, '').slice(0, 8)}`;
        const provenance = 'refresh-diag-live-sync';
        try {
          const reqsBefore = await f.requestCount();
          const refused = await call(f, 'remember', { fact: `Alice Example tracks ${token}`, entity: ENTITY_SLUG, provenance });
          expect(refused.isError).toBe(true);
          expect(refused.body).toMatchObject({
            error: 'unavailable', code: 'worktree_refreshing', class: 'retryable', retryable: true, not_admitted: true,
          });
          expect(refused.body.detail).toMatch(/^retry_after_ms=\d+$/);
          expect(refused.body.fix).toMatchObject({ next: 'wait' });
          expect(String(refused.body.message)).toContain(`live pid ${process.pid}`);
          expect(String(refused.body.message)).not.toContain('--resume');
          expect(String(refused.body.message)).not.toContain('--abandon');
          expect(String(refused.body.message)).not.toContain('commit-push --push-only');
          expect(String(refused.body.suggestion ?? '')).not.toContain('--resume');
          expect(String(refused.body.suggestion ?? '')).not.toContain('--abandon');
          expect(String(refused.body.suggestion ?? '')).not.toContain('commit-push --push-only');
          // Outcome 1: write refused -> 0 durable facts, 0 new journal requests.
          expect(await f.requestCount()).toBe(reqsBefore);
          expect(await factRows(f.engine, f.alpha, token)).toHaveLength(0);

          // Owner recovery must NEVER prematurely reclaim a live refresh.
          expect(await resumeWorktreeRefreshes(f.engine)).toBe(0);

          // Doctor (< 5 min live): info check still surfaces actionable live refresh diagnosis (never invisible!).
          const youngCheck = await checkWorktreeRefreshStuck(f.engine);
          expect(youngCheck.status).toBe('ok');
          expect(youngCheck.severity).toBe('info');
          expect(youngCheck.details?.refreshes).toHaveLength(1);
          expect((youngCheck.details?.refreshes as Array<Record<string, any>>)[0]).toMatchObject({
            id: refreshId, state: 'syncing', liveness: 'live', orphaned: false, classification: 'active',
            holder: { pid: process.pid },
          });
          expect(youngCheck.message).toContain(refreshId);
          expect(youngCheck.message).not.toContain('--resume');

          // Doctor (> 5 min slow live): warns as slow_active with read-only writer status fix (never --resume on a live refresh!).
          await f.engine.executeRaw(`UPDATE persistence_worktree_refreshes SET created_at=now()-interval '6 minutes' WHERE id=$1::uuid`, [refreshId]);
          const slowCheck = await checkWorktreeRefreshStuck(f.engine);
          const slowReport = computeDoctorReport([slowCheck]);
          const rendered = slowReport.checks[0]!;
          expect(rendered.status).toBe('warn');
          expect(rendered.fix_unavailable_reason).toBeUndefined();
          expect(rendered.fix).toMatchObject({ next: 'run', actor: 'agent' });
          expect(String((rendered.fix as Record<string, any>).command)).toContain('sources writer status');
          expect(String((rendered.fix as Record<string, any>).command)).not.toContain('--resume');
          expect((rendered.details?.refreshes as Array<Record<string, any>>)[0]).toMatchObject({
            id: refreshId, state: 'syncing', liveness: 'live', orphaned: false, classification: 'slow_active',
            holder: { pid: process.pid },
          });
          expect(Number((rendered.details?.refreshes as Array<Record<string, any>>)[0].age_ms)).toBeGreaterThanOrEqual(300_000);

          // Retry after live refresh completes using the refused request_id.
          const retryId = refused.body.request_id as string | undefined;
          release();
          expect((await running).status).toBe('completed');

          const retried = await call(f, 'remember', {
            fact: `Alice Example tracks ${token}`, entity: ENTITY_SLUG, provenance,
            ...(retryId ? { request_id: retryId } : {}),
          });
          expect(retried.isError).toBe(false);
          await performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true });
          await expectExactlyOneSearchableFact(f, f.alpha, token, provenance);

          // Clean state preserves exact golden shape.
          const clean = await checkWorktreeRefreshStuck(f.engine);
          expect(clean).toEqual({ name: 'worktree_refresh_stuck', status: 'ok', message: 'No worktree refresh is stuck.', details: { refreshes: [] } });
        } finally { release(); await running.catch(() => undefined); }
      } finally { await disposePersistenceConsumer(item.engine); rmSync(caseDir, { recursive: true, force: true }); }
    });
  }
}, 300_000);

test('abandoned syncing refresh (< 15 min): remember and doctor --json diagnose orphaned refresh, --resume recovers safely, and retry lands exactly one searchable fact', async () => {
  for (const item of cases) {
    await withKilledSyncingRefresh(
      item,
      f => f.push('alpha/upstream-abandoned.md', page('Upstream abandoned', 'Committed before child refresh died.')),
      async ({ f, target, pid, orphan }) => {
        _setRefreshFenceWaitForTests(0);
        const token = `amberabandoned${randomUUID().replace(/-/g, '').slice(0, 8)}`;
        const provenance = 'refresh-diag-abandoned-resume';
        const reqsBefore = await f.requestCount();

        // Outcome 1 + Outcome 3: refused without journaling, naming orphaned refresh & safe recovery.
        const refused = await call(f, 'remember', { fact: `Alice Example tracks ${token}`, entity: ENTITY_SLUG, provenance });
        expect(refused.isError).toBe(true);
        expect(refused.body).toMatchObject({
          error: 'unavailable', code: 'worktree_refreshing', class: 'retryable', retryable: true, not_admitted: true,
        });
        expect(String(refused.body.message)).toContain('orphaned');
        expect(String(refused.body.message)).toContain('--resume');
        expect(String(refused.body.message)).not.toContain('commit-push --push-only');
        expect(String(refused.body.suggestion ?? '')).toContain('--resume');
        expect(String(refused.body.suggestion ?? '')).not.toContain('commit-push --push-only');
        expect(await f.requestCount()).toBe(reqsBefore);
        expect(await factRows(f.engine, f.alpha, token)).toHaveLength(0);

        // Doctor immediately warns on abandoned refresh even at < 15 min (no 15-min blind spot!).
        const docCheck = await checkWorktreeRefreshStuck(f.engine);
        const report = computeDoctorReport([docCheck]);
        const rendered = report.checks[0]!;
        expect(rendered.status).toBe('warn');
        expect(rendered.fix_unavailable_reason).toBeUndefined();
        expect(rendered.fix).toMatchObject({ next: 'run', actor: 'agent' });
        expect(String((rendered.fix as Record<string, any>).command)).toContain(`gbrain sources refresh ${f.alpha} --resume`);
        expect((rendered.details?.refreshes as Array<Record<string, any>>)[0]).toMatchObject({
          id: orphan.id, state: 'syncing', liveness: 'orphaned', orphaned: true, classification: 'abandoned',
          holder: { pid }, auto_recovery: 'next_refresh',
        });

        // Safe recovery via --resume completes the refresh cleanly.
        const resumed = await refreshWorktree(f.engine, f.alpha, { resume: true });
        expect(resumed).toMatchObject({ status: 'completed', refresh_id: orphan.id, target_head: target });

        // Retry after safe recovery commits exactly one searchable fact.
        const retried = await call(f, 'remember', {
          fact: `Alice Example tracks ${token}`, entity: ENTITY_SLUG, provenance,
          ...(refused.body.request_id ? { request_id: refused.body.request_id } : {}),
        });
        expect(retried.isError).toBe(false);
        await performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true });
        await expectExactlyOneSearchableFact(f, f.alpha, token, provenance);
      },
    );
  }
}, 300_000);

test('ON_MAIN_NOT_INDEXED after owner_reclaim: retry during sync_deferred lag and eventual indexing land exactly one searchable fact (untouched & upstream-edited entity)', async () => {
  for (const item of cases) {
    // Subcase A: upstream commit touched another file; entity page untouched.
    await withKilledSyncingRefresh(
      item,
      f => f.push('alpha/other-note.md', page('Other note', 'Unrelated upstream commit on main.')),
      async ({ f, target, old, orphan }) => {
        _setRefreshFenceWaitForTests(0);
        const token = `jadelaguntouched${randomUUID().replace(/-/g, '').slice(0, 8)}`;
        const provenance = 'refresh-diag-lag-untouched';

        const refused = await call(f, 'remember', { fact: `Alice Example tracks ${token}`, entity: ENTITY_SLUG, provenance });
        expect(refused.isError).toBe(true);
        expect(await factRows(f.engine, f.alpha, token)).toHaveLength(0);

        // Age past sync budget so owner_reclaim completes the abandoned refresh with lagging members sync_deferred.
        await f.engine.executeRaw(`UPDATE persistence_worktree_refreshes SET updated_at=now()-interval '1 hour' WHERE id=$1::uuid`, [orphan.id]);
        expect(await resumeWorktreeRefreshes(f.engine)).toBe(1);
        expect(f.head()).toBe(target);
        expect(await f.lastCommit(f.alpha)).toBe(old); // ON_MAIN_NOT_INDEXED window!

        // Retry during ON_MAIN_NOT_INDEXED window commits cleanly; eventual sync catches up without duplicating.
        const retried = await call(f, 'remember', {
          fact: `Alice Example tracks ${token}`, entity: ENTITY_SLUG, provenance,
          ...(refused.body.request_id ? { request_id: refused.body.request_id } : {}),
        });
        expect(retried.isError).toBe(false);
        await performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true });
        expect(await f.lastCommit(f.alpha)).toBe(f.head());
        await expectExactlyOneSearchableFact(f, f.alpha, token, provenance);
      },
    );

    // Subcase B: upstream commit edited the target entity page itself (true ON_MAIN_NOT_INDEXED pending_import!).
    await withKilledSyncingRefresh(
      item,
      f => f.push(`alpha/${ENTITY_SLUG}.md`, entityPage('Upstream note committed on main before indexing.\n')),
      async ({ f, target, old, orphan }) => {
        _setRefreshFenceWaitForTests(0);
        const token = `onyxlagedited${randomUUID().replace(/-/g, '').slice(0, 8)}`;
        const provenance = 'refresh-diag-lag-edited';

        await f.engine.executeRaw(`UPDATE persistence_worktree_refreshes SET updated_at=now()-interval '1 hour' WHERE id=$1::uuid`, [orphan.id]);
        expect(await resumeWorktreeRefreshes(f.engine)).toBe(1);
        expect(f.head()).toBe(target);
        expect(await f.lastCommit(f.alpha)).toBe(old); // ON_MAIN_NOT_INDEXED window!

        // State 4 (ON_MAIN_NOT_INDEXED): remember sees committed unindexed change to entity page (pending_import),
        // queues single automatic replay, and instructs caller to wait for indexing without repeating the write.
        const pending = await call(f, 'remember', { fact: `Alice Example tracks ${token}`, entity: ENTITY_SLUG, provenance });
        expect(pending.isError).toBe(true);
        expect(pending.body).toMatchObject({ error: 'scope_denied', detail: 'pending_import', write_error: 'source_changed' });
        expect(String(pending.body.suggestion ?? '').toLowerCase()).toContain('do not save it again');
        expect(pending.body.fix).toMatchObject({ next: 'wait' });
        expect(await factRows(f.engine, f.alpha, token)).toHaveLength(0);

        // Eventual managed sync imports the on-main commit AND replays the remember once (NO second remember call!).
        await performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true });
        const replayed = await replayImportedRemembers(f.ctx(f.alpha), f.alpha);
        expect(replayed.replayed).toBe(1);
        await performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true });
        expect(await f.lastCommit(f.alpha)).toBe(f.head());
        await expectExactlyOneSearchableFact(f, f.alpha, token, provenance);
      },
      { seedUpstreamEntity: true },
    );
  }
}, 300_000);

test('refresh_barrier=true during syncing refresh: remember defers pending, doctor reports deferred count, and recovery lands exactly one searchable fact', async () => {
  for (const item of cases) {
    await withKilledSyncingRefresh(
      item,
      f => f.push('alpha/upstream-barrier.md', page('Upstream barrier', 'Incoming note while refresh_barrier is on.')),
      async ({ f, orphan }) => {
        await withEnv({ GBRAIN_REFRESH_BARRIER: '1' }, async () => {
          resetWriteSwitches();
          const token = `quartzbarrier${randomUUID().replace(/-/g, '').slice(0, 8)}`;
          const provenance = 'refresh-diag-barrier';
          const deferred = await call(f, 'remember', { fact: `Alice Example tracks ${token}`, entity: ENTITY_SLUG, provenance });
          expect(deferred.isError).toBe(false);
          expect(deferred.body).toMatchObject({ status: 'pending', deferred: { refresh_id: orphan.id } });

          const docCheck = await checkWorktreeRefreshStuck(f.engine);
          expect(docCheck.status).toBe('warn');
          expect((docCheck.details?.refreshes as Array<Record<string, any>>)[0]).toMatchObject({
            id: orphan.id, classification: 'abandoned', deferred: { count: 1, refresh_id: orphan.id },
          });

          const [row] = await f.engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE request_id=$1::uuid', [deferred.body.request_id]);
          expect(row!.state).toBe('deferred');
          expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
          const done = await waitForWrite(f.engine, (await getWriteRequestById(f.engine, row!.id))!, { engine: f.engine.kind } as never, 30_000);
          expect(done.state).toBe('committed');
          await performManagedSync(f.engine, { sourceId: f.alpha, noPull: true, noEmbed: true });
          await expectExactlyOneSearchableFact(f, f.alpha, token, provenance);
        });
      },
    );
  }
}, 300_000);

test('doctor classifies recovery_required (< 15 min) and foreign-host refreshes accurately', async () => {
  for (const item of cases) {
    await withKilledSyncingRefresh(
      item,
      f => f.push('alpha/upstream-states.md', page('Upstream states', 'Testing recovery_required and remote host.')),
      async ({ f, orphan }) => {
        // State 3 (unknown liveness): foreign host -> active_remote (< 5 min) then unknown_liveness (> 1 h),
        // NEVER inferred abandoned from age alone, host_admin read-only inspection fix, remember reports uncertainty.
        _setRefreshFenceWaitForTests(0);
        const foreignHost = randomUUID();
        await f.engine.executeRaw(`UPDATE persistence_worktree_refreshes SET outcome=jsonb_set(outcome,'{holder,host_id}',to_jsonb($2::text)) WHERE id=$1::uuid`, [orphan.id, foreignHost]);
        const youngRemote = await checkWorktreeRefreshStuck(f.engine);
        expect(youngRemote.status).toBe('ok');
        expect(youngRemote.severity).toBe('info');
        expect((youngRemote.details?.refreshes as Array<Record<string, any>>)[0]).toMatchObject({
          id: orphan.id, liveness: 'unknown', orphaned: null, classification: 'active_remote',
        });

        await f.engine.executeRaw(`UPDATE persistence_worktree_refreshes SET created_at=now()-interval '1 hour',updated_at=now()-interval '1 hour' WHERE id=$1::uuid`, [orphan.id]);
        const staleRemote = await checkWorktreeRefreshStuck(f.engine);
        const staleReport = computeDoctorReport([staleRemote]);
        const staleRendered = staleReport.checks[0]!;
        expect(staleRendered.status).toBe('warn');
        expect((staleRendered.details?.refreshes as Array<Record<string, any>>)[0]).toMatchObject({
          id: orphan.id, liveness: 'unknown', orphaned: null, classification: 'unknown_liveness',
        });
        expect(staleRendered.message).toContain('unknown');
        expect(staleRendered.message).toContain('do not assume abandoned from age alone');
        expect(staleRendered.fix).toMatchObject({ actor: 'host_admin' });
        expect(String((staleRendered.fix as Record<string, any>).command)).toContain('sources writer status');
        expect(String((staleRendered.fix as Record<string, any>).command)).not.toContain('--resume');

        const remoteRefused = await call(f, 'remember', { fact: 'Alice Example uses unknown host check', entity: ENTITY_SLUG, provenance: 'refresh-diag-remote' });
        expect(remoteRefused.isError).toBe(true);
        expect(remoteRefused.body).toMatchObject({ error: 'unavailable', code: 'worktree_refreshing', retryable: true, not_admitted: true });
        expect(String(remoteRefused.body.message)).toContain('liveness is unknown');
        expect(String(remoteRefused.body.message)).toContain('do not assume abandoned from age alone');
        expect(String(remoteRefused.body.message)).not.toContain('--resume');

        // 2a. recovery_required on foreign host (< 1 min) -> immediate warn with host_admin inspection fix (never guesses --resume/--abandon off-host).
        const originalHostId = ((orphan.outcome as Record<string, any>).holder as { host_id: string }).host_id;
        await f.engine.executeRaw(`UPDATE persistence_worktree_refreshes SET state='recovery_required',created_at=now(),updated_at=now() WHERE id=$1::uuid`, [orphan.id]);
        const remoteRecCheck = await checkWorktreeRefreshStuck(f.engine);
        const remoteRecRendered = computeDoctorReport([remoteRecCheck]).checks[0]!;
        expect(remoteRecRendered.status).toBe('warn');
        expect((remoteRecRendered.details?.refreshes as Array<Record<string, any>>)[0]).toMatchObject({
          id: orphan.id, state: 'recovery_required', classification: 'recovery_required',
        });
        expect(remoteRecRendered.fix).toMatchObject({ actor: 'host_admin' });
        expect(String((remoteRecRendered.fix as Record<string, any>).command)).toContain('sources writer status');

        // 2b. recovery_required on owner host (< 1 min) -> immediate warn with concrete --resume recovery fix.
        await f.engine.executeRaw(`UPDATE persistence_worktree_refreshes SET outcome=jsonb_set(outcome,'{holder,host_id}',to_jsonb($2::text)) WHERE id=$1::uuid`, [orphan.id, originalHostId]);
        const localRecCheck = await checkWorktreeRefreshStuck(f.engine);
        const localRecRendered = computeDoctorReport([localRecCheck]).checks[0]!;
        expect(localRecRendered.status).toBe('warn');
        expect((localRecRendered.details?.refreshes as Array<Record<string, any>>)[0]).toMatchObject({
          id: orphan.id, state: 'recovery_required', classification: 'recovery_required',
        });
        expect(String((localRecRendered.fix as Record<string, any>).command)).toContain(`gbrain sources refresh ${f.alpha} --resume`);
      },
    );
  }
}, 300_000);

test('CLI: gbrain remember refusal and gbrain doctor --json surface actionable diagnosis on an abandoned syncing refresh', async () => {
  if (!backends.includes('pglite')) return;
  const cliDir = mkdtempSync(join(tmpdir(), 'gbrain-refresh-diag-cli-'));
  const home = join(cliDir, 'home');
  try {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const cfg = { engine: 'pglite' as const, database_path: join(home, '.gbrain', 'brain.pglite') };
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(cfg));
    let alpha = '', orphanId = '';
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const engine = await createEngine(cfg);
      await engine.connect(cfg); await engine.initSchema();
      try {
        const f = await setupRefreshFixture(engine, cliDir);
        alpha = f.alpha;
        await seedEntity(f);
        await disposePersistenceConsumer(engine);
        f.push('alpha/cli-abandoned.md', page('CLI abandoned', 'Abandoned before CLI remember + doctor.'));
        await engine.disconnect();
        const killed = spawnSync(process.execPath, [join(import.meta.dir, 'helpers/worktree-refresh-child.ts')], {
          encoding: 'utf8', timeout: 90_000,
          env: { ...process.env, GBRAIN_HOME: home, GBRAIN_TEST_REFRESH_CHILD: JSON.stringify({ database: cfg, sourceId: alpha, worktreeId: f.worktreeId, mode: 'kill-syncing' }) },
        });
        expect(killed.signal).toBe('SIGKILL');
        await engine.connect(cfg);
        const [row] = await engine.executeRaw<{ id: string }>('SELECT id FROM persistence_worktree_refreshes WHERE worktree_id=$1::uuid', [f.worktreeId]);
        orphanId = row!.id;
        await holdUntilCompleted(engine);
      } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
    });

    const runCli = (args: string[]) => spawnSync('bun', ['run', 'src/cli.ts', ...args], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, GBRAIN_HOME: home, DATABASE_URL: '', GBRAIN_DATABASE_URL: '', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_REFRESH_BARRIER: '0' },
    });

    const rem = runCli(['remember', 'Alice Example prefers oolong tea', '--entity', ENTITY_SLUG, '--provenance', 'cli-test', '--source-id', alpha, '--json']);
    expect(rem.status).toBe(1);
    const remEnv = JSON.parse(rem.stdout) as Record<string, any>;
    expect(remEnv).toMatchObject({ error: 'unavailable', code: 'worktree_refreshing', class: 'retryable', retryable: true, not_admitted: true });
    expect(String(remEnv.message)).toContain(orphanId);
    expect(String(remEnv.message)).toContain('orphaned');
    expect(String(remEnv.message)).toContain('--resume');
    expect(String(remEnv.message)).not.toContain('commit-push --push-only');
    expect(remEnv.fix).toMatchObject({ next: 'wait' });

    const doc = runCli(['doctor', '--only', 'worktree_refresh_stuck', '--json']);
    expect(doc.status).toBe(0);
    const docReport = JSON.parse(doc.stdout) as { checks: Array<Record<string, any>> };
    const check = docReport.checks.find(c => c.name === 'worktree_refresh_stuck')!;
    expect(check).toMatchObject({
      status: 'warn',
      fix: { next: 'run', actor: 'agent' },
    });
    expect(String(check.fix.command)).toContain(`gbrain sources refresh ${alpha} --resume`);
    expect(check.details.refreshes[0]).toMatchObject({
      id: orphanId, state: 'syncing', liveness: 'orphaned', classification: 'abandoned',
    });
  } finally { rmSync(cliDir, { recursive: true, force: true }); }
}, 240_000);

test('edge cases: corrupt host.json fallback, completed-before-probe race, HTTP redaction, put_pages batch refusal, multi-refresh priority, and invalid sync budget config', async () => {
  // 1. Invalid sources.refresh_sync_budget_ms values fall back safely to 300_000 ms.
  for (const bad of ['not-a-number', '-5', 'Infinity', 'NaN']) {
    expect(await readRefreshSyncBudgetMs({ getConfig: async () => bad })).toBe(300_000);
  }
  expect(await readRefreshSyncBudgetMs({ getConfig: async () => { throw new Error('boom'); } })).toBe(300_000);
  expect(await readRefreshSyncBudgetMs({ getConfig: async () => '120000' })).toBe(120_000);

  for (const item of cases) {
    await withKilledSyncingRefresh(
      item,
      f => f.push('alpha/upstream-edge.md', page('Upstream edge', 'Testing refusal edge cases.')),
      async ({ f, orphan }) => {
        _setRefreshFenceWaitForTests(0);
        const holder = (orphan.outcome as Record<string, any>).holder as { pid: number; hostname: string; host_id: string };
        const fakeHost = 'secret-internal-host.example.local';
        await f.engine.executeRaw(
          `UPDATE persistence_worktree_refreshes SET outcome=jsonb_set(outcome,'{holder,hostname}',to_jsonb($2::text)) WHERE id=$1::uuid`,
          [orphan.id, fakeHost],
        );

        // 2. HTTP transport redaction: never exposes internal hostname, host_id, or raw PID digits.
        const httpRefused = await call(f, 'remember', { fact: 'Alice Example HTTP check', entity: ENTITY_SLUG, provenance: 'refresh-diag-http' }, f.alpha, 'http');
        expect(httpRefused.isError).toBe(true);
        expect(httpRefused.body).toMatchObject({ error: 'unavailable', code: 'worktree_refreshing', retryable: true, not_admitted: true });
        const httpJson = JSON.stringify(httpRefused.body);
        expect(httpJson).toContain('orphaned');
        expect(httpJson).not.toContain(fakeHost);
        expect(httpJson).not.toContain(holder.host_id);
        expect(httpJson).not.toMatch(/\bpid\s+\d/i);
        expect(httpJson).toContain('pid <redacted>');

        // 3. put_pages batch refusal: enriched orphaned diagnosis + batch request_id (not child request_id).
        const batchReqId = `refresh-diag-batch-${randomUUID().slice(0, 8)}`;
        const batchRefused = await call(f, 'put_pages', {
          request_id: batchReqId,
          source_id: f.alpha,
          pages: [{ slug: 'notes/batch-edge', content: page('Batch edge', 'Should be refused cleanly.') }],
        });
        expect(batchRefused.isError).toBe(true);
        expect(batchRefused.body).toMatchObject({ error: 'worktree_refreshing', code: 'worktree_refreshing', retryable: true, not_admitted: true });
        expect(String(batchRefused.body.message)).toContain('orphaned');
        expect(String(batchRefused.body.message)).toContain(batchReqId);
        expect(String(batchRefused.body.suggestion)).toContain(batchReqId);
        expect(String(batchRefused.body.fix?.why)).toContain(batchReqId);
        expect(batchRefused.body.fix?.mcp?.arguments?.request_id).toBe(batchReqId);

        // 4. Corrupt GBRAIN_HOME/.gbrain/persistence/host.json: diagnostic failure in enrichWorktreeRefreshingError
        // must NOT throw or replace the original retryable worktree_refreshing refusal.
        const badHome = mkdtempSync(join(tmpdir(), 'gbrain-refresh-diag-badhost-'));
        try {
          mkdirSync(join(badHome, '.gbrain', 'persistence'), { recursive: true });
          writeFileSync(join(badHome, '.gbrain', 'persistence', 'host.json'), '{not-valid-json');
          await withEnv({ GBRAIN_HOME: badHome }, async () => {
            const origMsg = `Source ${f.alpha} is refreshing (${orphan.id}).`;
            const origSuggestion = 'Retry after retry_after_ms: 2000.';
            const fallbackErr = new OperationError('worktree_refreshing', origMsg, origSuggestion);
            attachRefreshRefusalContext(fallbackErr, {
              worktreeId: f.worktreeId,
              sourceId: f.alpha,
              refreshId: orphan.id,
              state: 'syncing',
              outcome: orphan.outcome as Record<string, unknown>,
              ownerHostId: holder.host_id,
              requestId: 'req-corrupt-host',
              retryAfterMs: 2000,
              progress: 'syncing worktree',
            });
            await enrichWorktreeRefreshingError(f.engine, fallbackErr);
            expect(fallbackErr.code).toBe('worktree_refreshing');
            expect(fallbackErr.message).toBe(origMsg);
            expect(fallbackErr.suggestion).toBe(origSuggestion);
            expect(fallbackErr.fix).toBeUndefined();
          });
        } finally { rmSync(badHome, { recursive: true, force: true }); }

        // 5. Multiple active refreshes: doctor sorts details.refreshes by priority (recovery_required/abandoned before healthy/remote).
        const secondWorktreeId = randomUUID();
        const secondRefreshId = randomUUID();
        await f.engine.executeRaw(
          `INSERT INTO persistence_worktrees (id,owner_host_id,owner_epoch,state)
           VALUES ($1::uuid,$2::uuid,1,'active')`,
          [secondWorktreeId, randomUUID()],
        );
        await f.engine.executeRaw(
          `INSERT INTO persistence_worktree_refreshes (id,worktree_id,source_ids,principal_id,owner_epoch,topology_generation,state,old_head,target_head,upstream_ref,outcome,created_at,updated_at)
           VALUES ($1::uuid,$2::uuid,ARRAY['beta-src'],$3::uuid,1,1,'syncing','aaa','bbb','refs/remotes/origin/main',$4::jsonb,now(),now())`,
          [secondRefreshId, secondWorktreeId, randomUUID(), JSON.stringify({ holder: { pid: 999999, host_id: randomUUID(), hostname: 'other-host', started_at: new Date().toISOString() } })],
        );
        try {
          const multi = await checkWorktreeRefreshStuck(f.engine);
          expect(multi.status).toBe('warn');
          const list = multi.details?.refreshes as Array<Record<string, any>>;
          expect(list).toHaveLength(2);
          // Abandoned (priority 1) sorts strictly ahead of active_remote (priority 5) and drives primary fix.
          expect(list[0]).toMatchObject({ id: orphan.id, classification: 'abandoned' });
          expect(list[1]).toMatchObject({ id: secondRefreshId, classification: 'active_remote' });
          expect(multi.message).toContain('1 of 2 active worktree refresh(es) need attention');
        } finally {
          await f.engine.executeRaw('DELETE FROM persistence_worktree_refreshes WHERE id=$1::uuid', [secondRefreshId]);
          await f.engine.executeRaw('DELETE FROM persistence_worktrees WHERE id=$1::uuid', [secondWorktreeId]);
        }

        // 6. Completed-before-lock-probe race: after refresh transitions to completed, enrichWorktreeRefreshingError
        // must NOT misclassify the free lock as orphaned or suggest --resume.
        expect((await refreshWorktree(f.engine, f.alpha, { resume: true })).status).toBe('completed');
        const raceErr = new OperationError('worktree_refreshing', `Source ${f.alpha} is refreshing.`, 'Retry later.');
        attachRefreshRefusalContext(raceErr, {
          worktreeId: f.worktreeId,
          sourceId: f.alpha,
          refreshId: orphan.id,
          state: 'syncing',
          outcome: orphan.outcome as Record<string, unknown>,
          ownerHostId: holder.host_id,
          requestId: 'req-race-1',
          retryAfterMs: 2000,
          progress: 'syncing worktree',
        });
        await enrichWorktreeRefreshingError(f.engine, raceErr);
        expect(raceErr.message).toContain('finished while this write was being checked');
        expect(raceErr.message).not.toContain('orphaned');
        expect(raceErr.message).not.toContain('--resume');
      },
    );
  }
}, 300_000);
