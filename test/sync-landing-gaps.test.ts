/**
 * GBRA-150: `gbrain sync status --detail` names, per page, what a managed sync committed more than the freshness target
 * ago that search still cannot fully see, with the reason and the fix: chunks with no vector (found by keyword only), a
 * page a write outside sync removed after it synced, and on a brain keyless by choice nothing for missing vectors. A plain
 * status does not read it and says so. Red on master: there is no `landing` block.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { readLandingGaps } from '../src/core/persistence/landing-gaps.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { StatementDeadlineError, withStatementDeadline } from '../src/core/statement-deadline.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const backends = testBackends();
const home = mkdtempSync(join(tmpdir(), 'gbrain-landing-'));
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'content'); };
const note = (title: string) => `---\ntitle: ${title}\n---\nA synthetic observation about ${title}.\n`;

beforeAll(async () => {
  if (backends.includes('pglite')) { const engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); engines.push(engine); }
  if (backends.includes('postgres')) { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engines.push(pg.engine); closePostgres = pg.close; }
}, 120_000);
afterAll(async () => {
  for (const engine of engines) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  await closePostgres?.(); rmSync(home, { recursive: true, force: true });
});

async function managedSource(engine: BrainEngine) {
  const id = `land-${randomUUID().replace(/-/g, '').slice(0, 20)}`, repo = join(home, id);
  mkdirSync(join(repo, 'notes'), { recursive: true }); git(repo, 'init', '-q');
  writeFileSync(join(repo, 'notes/a.md'), note('A'));
  commit(repo);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, repo]);
  await claimWorktree(engine, id, repo);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const sync = () => performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true });
  await sync();
  for (const name of ['b', 'c']) writeFileSync(join(repo, `notes/${name}.md`), note(name.toUpperCase()));
  commit(repo);
  await sync();
  return { id, repo, sync };
}

const each = (run: (engine: BrainEngine) => Promise<void>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, async () => {
  for (const engine of engines) { try { await run(engine); } finally { await disposePersistenceConsumer(engine); } }
});

test('pages synced past the target with no vectors are named per page with the paid catch-up fix; a page removed outside sync is page_missing; younger pages are not gaps', () => each(async engine => {
  await engine.setConfig('embedding_disabled', 'false');
  const s = await managedSource(engine);
  expect((await readLandingGaps(engine, s.id, { afterSeconds: 3600 }))).toMatchObject({ status: 'ok', gaps: 0, checked: 0 });
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  try { await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE source_id=$1 AND slug=$2', [s.id, 'notes/c']); }
  finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
  const gaps = await readLandingGaps(engine, s.id, { afterSeconds: 0 });
  expect(gaps).toMatchObject({ status: 'ok', complete: true, after_seconds: 0 });
  if (gaps.status !== 'ok') throw new Error('unreachable');
  const bySlug = Object.fromEntries(gaps.pages.map(page => [page.slug, page]));
  expect(bySlug['notes/b']).toMatchObject({ state: 'pending_embedding', searchable: 'keyword', fix: { argv: ['gbrain', 'embed', '--stale', '--catch-up', '--source', s.id, '--yes'], consent: ['paid'] } });
  expect(bySlug['notes/c']).toMatchObject({ state: 'page_missing', searchable: false, fix: null });
  expect(gaps.by_state).toMatchObject({ page_missing: 1 });
  expect(gaps.by_state.pending_embedding).toBeGreaterThanOrEqual(2);

  const detail = await readSyncStatus(engine, s.id);
  expect(detail.landing_read).toEqual({ status: 'read' });
  expect(detail.landing).toMatchObject({ status: 'ok', after_seconds: 300, gaps: 0 });
  const plain = await readSyncStatus(engine, s.id, { detail: false });
  expect(plain.landing).toBeNull();
  expect(plain.landing_read).toMatchObject({ status: 'not_read', fix: { argv: ['gbrain', 'sync', 'status', '--source', s.id, '--detail', '--json'] } });
}), 240_000);

test('on a brain keyless by choice, chunks without vectors are not gaps (keyword search is the configured retrieval)', () => each(async engine => {
  await engine.setConfig('embedding_disabled', 'true');
  try {
    const s = await managedSource(engine);
    expect(await readLandingGaps(engine, s.id, { afterSeconds: 0 })).toMatchObject({ status: 'ok', gaps: 0, pages: [] });
  } finally { await engine.setConfig('embedding_disabled', 'false'); }
}), 240_000);

test('a source with no managed binding is not applicable', () => each(async engine => {
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  try { await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES('land-classic-example','land-classic-example','{}') ON CONFLICT DO NOTHING"); }
  finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
  expect(await readLandingGaps(engine, 'land-classic-example')).toEqual({ status: 'not_applicable', reason: 'no_managed_binding' });
}), 60_000);

test('refused or timed-out second-stage reads return redacted unknown instead of escaping; active budget, request abort, and capability refusals still propagate', () => each(async engine => {
  await engine.setConfig('embedding_disabled', 'false');
  const s = await managedSource(engine);
  expect((await readLandingGaps(engine, s.id, { afterSeconds: 0 })).status).toBe('ok');
  const realList = engine.listEmbeddingStateRows.bind(engine);
  const realExec = engine.executeRaw.bind(engine);
  try {
    engine.listEmbeddingStateRows = async () => { throw new Error('permission denied for table embedding_budget'); };
    const refusedEmb = await readLandingGaps(engine, s.id, { afterSeconds: 0 });
    expect(refusedEmb).toMatchObject({ status: 'unknown' });
    if (refusedEmb.status !== 'unknown') throw new Error('unreachable');
    expect(refusedEmb.reason).toContain('permission denied for table embedding_budget');

    engine.listEmbeddingStateRows = async () => { throw 'password=secret-example host=10.20.30.40 ' + 'x'.repeat(200); };
    const redacted = await readLandingGaps(engine, s.id, { afterSeconds: 0 });
    expect(redacted).toMatchObject({ status: 'unknown' });
    if (redacted.status !== 'unknown') throw new Error('unreachable');
    expect(redacted.reason).not.toContain('secret-example');
    expect(redacted.reason).not.toContain('10.20.30.40');
    expect(redacted.reason.length).toBeLessThanOrEqual('landing measurement could not be read: '.length + 120);

    engine.listEmbeddingStateRows = async () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); };
    const timedOut = await readLandingGaps(engine, s.id, { afterSeconds: 0 });
    expect(timedOut).toMatchObject({ status: 'unknown' });
    if (timedOut.status !== 'unknown') throw new Error('unreachable');
    expect(timedOut.reason).toContain('statement timeout');

    await engine.setConfig('sync.freshness_target_seconds', '0.001');
    try {
      const status = await readSyncStatus(engine, s.id, { detail: true });
      expect(status.landing).toMatchObject({ status: 'unknown' });
    } finally {
      await engine.setConfig('sync.freshness_target_seconds', '');
    }

    engine.listEmbeddingStateRows = realList;
    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM pages')) return Promise.reject(new Error('permission denied for table pages'));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    const refusedPages = await readLandingGaps(engine, s.id, { afterSeconds: 0 });
    expect(refusedPages).toMatchObject({ status: 'unknown' });
    if (refusedPages.status !== 'unknown') throw new Error('unreachable');
    expect(refusedPages.reason).toContain('permission denied for table pages');

    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM pages')) return Promise.reject(Object.assign(new Error('raw sql unsupported'), { code: 'engine_capability_missing' }));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    await expect(readLandingGaps(engine, s.id, { afterSeconds: 0 })).rejects.toMatchObject({ code: 'engine_capability_missing' });

    engine.executeRaw = realExec;
    engine.listEmbeddingStateRows = async () => { throw new StatementDeadlineError(1); };
    await expect(readLandingGaps(engine, s.id, { afterSeconds: 0 })).rejects.toThrow(StatementDeadlineError);

    engine.listEmbeddingStateRows = async () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); };
    await expect(withStatementDeadline({ startedAt: Date.now() - 1000, deadlineAt: Date.now() - 1, expired: true }, () => readLandingGaps(engine, s.id, { afterSeconds: 0 }))).rejects.toMatchObject({ code: '57014' });

    const ac = new AbortController();
    ac.abort(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
    engine.listEmbeddingStateRows = async () => { throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }); };
    await expect(withRequestSignal(ac.signal, () => readLandingGaps(engine, s.id, { afterSeconds: 0 }))).rejects.toMatchObject({ name: 'AbortError' });

    engine.listEmbeddingStateRows = realList;
    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM persistence_source_bindings')) return Promise.reject(new Error('permission denied for table persistence_source_bindings'));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    const refusedBinding = await readLandingGaps(engine, s.id, { afterSeconds: 0 });
    expect(refusedBinding).toMatchObject({ status: 'unknown' });
    if (refusedBinding.status !== 'unknown') throw new Error('unreachable');
    expect(refusedBinding.reason).toContain('permission denied for table persistence_source_bindings');

    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM persistence_source_bindings')) return Promise.reject(Object.assign(new Error('relation "persistence_source_bindings" does not exist'), { code: '42P01' }));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    expect(await readLandingGaps(engine, s.id, { afterSeconds: 0 })).toEqual({ status: 'not_applicable', reason: 'no_managed_binding' });

    engine.executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
      if (sql.includes('FROM persistence_requests')) return Promise.reject(new Error('connect failed password=secret-example host=10.20.30.40'));
      return realExec(sql, params, opts as never);
    }) as typeof engine.executeRaw;
    const refusedReceipt = await readLandingGaps(engine, s.id, { afterSeconds: 0 });
    expect(refusedReceipt).toMatchObject({ status: 'unknown' });
    if (refusedReceipt.status !== 'unknown') throw new Error('unreachable');
    expect(refusedReceipt.reason).not.toContain('secret-example');
    expect(refusedReceipt.reason).not.toContain('10.20.30.40');
    await expect(withRequestSignal(ac.signal, () => readLandingGaps(engine, s.id, { afterSeconds: 0 }))).rejects.toThrow();
  } finally {
    engine.listEmbeddingStateRows = realList;
    engine.executeRaw = realExec;
  }
  expect((await readLandingGaps(engine, s.id, { afterSeconds: 0 })).status).toBe('ok');
}), 240_000);
