/**
 * #6841: a save cut off by a kill never blocks later syncs. Between the kill and the recovery someone edits (or edits and
 * commits) the page's file, so it matches neither version the recovery record knows. Recovery used to park that request
 * for a person for ever, and every later sync of the source stopped behind it. The save is given back now: its request
 * ends `conflict`/`source_changed`, the file stays as it is, and both versions and the save's own text are kept in the
 * private backup folder. A staging file the kill cut short settles the same way. Synthetic content only.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { FileRecoveryRecord, WriteRequest } from '../src/core/persistence/model.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { recoverPublication } from '../src/core/persistence/coordinator.ts';
import { recoveryStagingFile } from '../src/core/persistence/staging.ts';
import { getWriteRequestById } from '../src/core/persistence/journal.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { writeStallCheck } from '../src/commands/doctor/checks/persistence-requests.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { AFTER, EDITED, PRIOR, stuckRecoveryFixture, type Stuck } from './helpers/stuck-recovery-fixture.ts';
import { markGitDurable } from './helpers/git-fixture.ts';
import { settleManagedGitEffects } from './helpers/managed-brain.ts';
import { withEnv } from './helpers/with-env.ts';

const LATER = 'line one\nline two, edited by hand\nline three\nand once more\n';
const home = mkdtempSync(join(tmpdir(), 'gbrain-cut-off-write-'));
const roots: string[] = [];
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function commit(root: string, message = 'synthetic content'): string {
  git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message);
  return git(root, 'rev-parse', 'HEAD');
}
const inHome = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, fn);
/** Runs `fn` with this process's clock `ms` ahead. */
async function later<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now.bind(Date);
  const clock = spyOn(Date, 'now').mockImplementation(() => real() + ms);
  try { return await fn(); } finally { clock.mockRestore(); }
}
/** Every file kept for one request, by name. */
function kept(requestId: string): Record<string, string> {
  const dir = join(home, '.gbrain', 'backups', 'stuck-recovery', requestId);
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir).flatMap(state => readdirSync(join(dir, state)).map(name => [name, readFileSync(join(dir, state, name), 'utf8')])));
}

const kinds = ['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : [])] as const;
for (const kind of kinds) describe(`a save cut off by a kill (${kind})`, () => {
  let engine: BrainEngine;
  let close = async () => {};
  let databaseUrl = '';
  let fx: ReturnType<typeof stuckRecoveryFixture>;
  beforeAll(async () => {
    if (kind === 'postgres') { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; close = pg.close; databaseUrl = pg.databaseUrl; }
    else { const lite = new PGLiteEngine(); await lite.connect({ database_path: join(home, 'db') }); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    await inHome(() => registerLocalWriter(engine, 'cli'));
    fx = stuckRecoveryFixture(engine, roots);
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); });

  async function gitSource(files: Record<string, string>): Promise<{ sourceId: string; root: string }> {
    const sourceId = `cutoff-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const root = join(home, sourceId); mkdirSync(root); git(root, 'init', '-q'); markGitDurable(root);
    for (const [path, body] of Object.entries(files)) writeFileSync(join(root, path), body);
    commit(root);
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, root]);
    await claimWorktree(engine, sourceId, root);
    return { sourceId, root };
  }
  /** A `put_page` in a process of its own, killed (`kill -9`) at `point`; returns its request id. */
  async function killedPut(sourceId: string, point: string): Promise<string> {
    const requestId = randomUUID(), src = resolve(import.meta.dir, '..', 'src'), script = join(home, `${requestId}.ts`);
    await disposePersistenceConsumer(engine);
    const config = kind === 'postgres' ? { engine: 'postgres', database_url: databaseUrl } : { engine: 'pglite', database_path: join(home, 'db') };
    if (kind === 'pglite') await engine.disconnect();
    writeFileSync(script, `
      const { createEngine } = await import(${JSON.stringify(join(src, 'core/engine-factory.ts'))});
      const { operations } = await import(${JSON.stringify(join(src, 'core/operations.ts'))});
      const { installFaultHook } = await import(${JSON.stringify(join(src, 'core/persistence/fault-points.ts'))});
      const config = ${JSON.stringify(config)}; const engine = await createEngine(config); await engine.connect(config);
      const sourceId = ${JSON.stringify(sourceId)}, revision = (await engine.readPageSnapshot('page', { sourceId })).revision;
      const ctx = { engine, sourceId, remote: false, dryRun: false, config: { ...config, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} } };
      installFaultHook(async (point, detail) => { if (point === ${JSON.stringify(point)} && detail.requestId === ${JSON.stringify(requestId)}) process.kill(process.pid, 'SIGKILL'); });
      await operations.find(op => op.name === 'put_page').handler(ctx, { slug: 'page', content: ${JSON.stringify(AFTER)}, expected_revision: revision, request_id: ${JSON.stringify(requestId)} });
    `);
    const child = spawnSync('bun', ['run', script], { env: { ...process.env, GBRAIN_HOME: home, DATABASE_URL: '', GBRAIN_DATABASE_URL: '' }, encoding: 'utf8', timeout: 90_000 });
    if (kind === 'pglite') await engine.connect(config as never);
    expect({ signal: child.signal, stderr: child.signal ? '' : child.stderr }).toEqual({ signal: 'SIGKILL', stderr: '' });
    return requestId;
  }
  const freed = async (s: Stuck) => {
    const [counter] = await engine.executeRaw<{ recovery_bytes: string }>(
      'SELECT c.recovery_bytes::text FROM persistence_counters c JOIN persistence_requests r ON c.key=\'worktree:\'||r.worktree_id::text WHERE r.id=$1::uuid', [s.id]);
    return Number(counter.recovery_bytes);
  };
  function expectGivenBack(row: WriteRequest, s: Stuck, disk: string | null) {
    expect(row).toMatchObject({ state: 'conflict', error_code: 'source_changed', recovery: null });
    expect(existsSync(s.path) ? readFileSync(s.path, 'utf8') : null).toBe(disk);
    const files = kept(s.requestId);
    expect(files['write.md']).toBe(AFTER);
    expect(files['0.prior']).toBe(PRIOR);
    expect(files['0.disk']).toBe(disk ?? undefined as never);
  }
  const blocked = { state: 'recovering', blocked_reason: 'unexpected_file_bytes' };

  test('an edit committed in Git gives the save back at once and frees the source', () => inHome(async () => {
    const at = await gitSource({ 'page.md': PRIOR });
    const s = await fx.stuck({ prior: PRIOR, after: AFTER, disk: EDITED, at });
    expect(await recoverPublication(engine, s.id)).toMatchObject(blocked);
    commit(at.root, 'the edit');
    expectGivenBack(await recoverPublication(engine, s.id), s, EDITED);
    expect(await freed(s)).toBe(0);
    expect(git(at.root, 'status', '--porcelain')).toBe('');
  }), 60_000);

  test('a sync a person runs in a folder without managed writing leaves them two minutes to put the file back, also after a commit', () => inHome(async () => {
    const at = await gitSource({ 'page.md': PRIOR });
    const s = await fx.stuck({ prior: PRIOR, after: AFTER, disk: EDITED, at });
    commit(at.root, 'the edit');
    const pass = () => recoverPublication(engine, s.id, undefined, false, undefined, false, { waitForQuiet: true });
    expect(await later(60_000, pass)).toMatchObject(blocked);
    expectGivenBack(await later(180_000, pass), s, EDITED);
  }), 60_000);

  test('a deletion committed in Git gives the save back at once', () => inHome(async () => {
    const at = await gitSource({ 'page.md': PRIOR, 'other.md': 'other\n' });
    const s = await fx.stuck({ prior: PRIOR, after: AFTER, disk: null, at });
    commit(at.root, 'the deletion');
    expectGivenBack(await recoverPublication(engine, s.id), s, null);
  }), 60_000);

  test('an uncommitted edit waits for a quiet file, then gives the save back', () => inHome(async () => {
    for (const at of [undefined, await gitSource({ 'page.md': PRIOR })]) {
      const s = await fx.stuck({ prior: PRIOR, after: AFTER, disk: EDITED, at });
      expect(await later(60_000, () => recoverPublication(engine, s.id))).toMatchObject(blocked);
      expect(kept(s.requestId)).toEqual({});
      // Still being edited: the wait starts again with the last change of the file.
      writeFileSync(s.path, LATER);
      expectGivenBack(await later(180_000, () => recoverPublication(engine, s.id)), s, LATER);
    }
  }), 60_000);

  test('a file put back on the version from before the save is finished, not given back', () => inHome(async () => {
    const s = await fx.stuck({ prior: PRIOR, after: AFTER, disk: EDITED });
    writeFileSync(s.path, PRIOR);
    expect(await later(180_000, () => recoverPublication(engine, s.id))).toMatchObject({ state: 'queued', recovery: null });
    expect(kept(s.requestId)).toEqual({});
  }), 60_000);

  test('two recovery passes at once give one save back once', () => inHome(async () => {
    const at = await gitSource({ 'page.md': PRIOR });
    const s = await fx.stuck({ prior: PRIOR, after: AFTER, disk: EDITED, at });
    commit(at.root, 'the edit');
    await Promise.all([recoverPublication(engine, s.id), recoverPublication(engine, s.id)]);
    expectGivenBack(await recoverPublication(engine, s.id), s, EDITED);
  }), 60_000);

  test('the next plain sync imports the committed edit and every other change, with no repair command', () => inHome(async () => {
    const at = await gitSource({ 'page.md': PRIOR, 'other.md': 'Other one.\n' });
    const opts = { sourceId: at.sourceId, noPull: true, noEmbed: true, noExtract: true };
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    try {
      expect((await performManagedSync(engine, opts)).status).toBe('first_sync');
      await settleManagedGitEffects(engine, at.sourceId);
      await disposePersistenceConsumer(engine);
      const before = readFileSync(join(at.root, 'page.md'), 'utf8');
      const s = await fx.stuck({ prior: before, after: AFTER, disk: EDITED, at });
      writeFileSync(join(at.root, 'other.md'), 'Other two.\n');
      const head = commit(at.root, 'round two');
      let synced = await performManagedSync(engine, opts);
      for (let i = 0; i < 8 && synced.status === 'partial'; i++) { await new Promise(done => setTimeout(done, 500)); synced = await performManagedSync(engine, opts); }
      expect(synced).toMatchObject({ status: 'synced', toCommit: head });
      expect((await engine.getPage('page', { sourceId: at.sourceId }))?.compiled_truth).toContain('line two, edited by hand');
      expect((await engine.getPage('other', { sourceId: at.sourceId }))?.compiled_truth).toContain('Other two.');
      expect(await getWriteRequestById(engine, s.id)).toMatchObject({ state: 'conflict', error_code: 'source_changed', recovery: null });
      expect(kept(s.requestId)['write.md']).toBe(AFTER);
    } finally { await disposePersistenceConsumer(engine); await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1'); }
  }), 120_000);

  test('a process killed right after it wrote the file: the edit committed over it is synced, and the save is given back', () => inHome(async () => {
    for (const point of ['publication:after_publication', 'publication:before_commit']) {
      const at = await gitSource({ 'page.md': PRIOR, 'other.md': 'Other one.\n' });
      const opts = { sourceId: at.sourceId, noPull: true, noEmbed: true, noExtract: true };
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      try {
        expect((await performManagedSync(engine, opts)).status).toBe('first_sync');
        await settleManagedGitEffects(engine, at.sourceId);
        const killed = await killedPut(at.sourceId, point);
        const path = join(at.root, 'page.md');
        expect(readFileSync(path, 'utf8')).toContain('appended by the write');
        writeFileSync(path, EDITED); writeFileSync(join(at.root, 'other.md'), 'Other two.\n');
        commit(at.root, 'the next round');
        let synced = await performManagedSync(engine, opts);
        for (let i = 0; i < 20 && synced.status === 'partial'; i++) { await new Promise(done => setTimeout(done, 1000)); synced = await performManagedSync(engine, opts); }
        expect(['synced', 'up_to_date']).toContain(synced.status);
        expect((await engine.getPage('page', { sourceId: at.sourceId }))?.compiled_truth).toContain('line two, edited by hand');
        expect((await engine.getPage('other', { sourceId: at.sourceId }))?.compiled_truth).toContain('Other two.');
        const rows = await engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE request_id=$1::uuid', [killed]);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ state: 'conflict', error_code: 'source_changed', recovery: null });
        expect(kept(killed)['write.md']).toContain('appended by the write');
        expect(readFileSync(path, 'utf8')).toBe(EDITED);
      } finally { await disposePersistenceConsumer(engine); await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1'); }
    }
  }), 180_000);

  describe('a staging file the kill cut short', () => {
    /** A live recovery whose reserved publication stage holds `bytes`; the page's file still holds the version before the save. */
    async function staged(bytes: string): Promise<{ s: Stuck; stage: string }> {
      const s = await fx.stuck({ prior: PRIOR, after: AFTER, disk: EDITED });
      writeFileSync(s.path, PRIOR);
      const record = (await getWriteRequestById(engine, s.id))!.recovery as FileRecoveryRecord;
      const publication = recoveryStagingFile(s.path, AFTER);
      await engine.executeRaw('UPDATE persistence_requests SET recovery=$2::text::jsonb WHERE id=$1::uuid', [s.id, JSON.stringify({ ...record, staging: { publication } })]);
      writeFileSync(publication.path, bytes);
      return { s, stage: publication.path };
    }
    for (const [name, bytes] of [['empty', ''], ['short', AFTER.slice(0, 9)], ['full length with other bytes', 'x'.repeat(AFTER.length)]] as const) {
      test(`${name}: kept while it is fresh, removed once it is quiet, and the save runs again`, () => inHome(async () => {
        const { s, stage } = await staged(bytes);
        expect(await recoverPublication(engine, s.id)).toMatchObject({ state: 'recovering', blocked_reason: 'unexpected_staging_bytes' });
        expect(readFileSync(stage, 'utf8')).toBe(bytes);
        expect(await later(180_000, () => recoverPublication(engine, s.id))).toMatchObject({ state: 'queued', recovery: null });
        expect(existsSync(stage)).toBe(false);
        expect(readFileSync(s.path, 'utf8')).toBe(PRIOR);
      }), 60_000);
    }
    test('longer than the save ever was: not ours to remove', () => inHome(async () => {
      const { s, stage } = await staged(`${AFTER}and more\n`);
      expect(await later(180_000, () => recoverPublication(engine, s.id))).toMatchObject({ state: 'recovering', blocked_reason: 'unexpected_staging_bytes' });
      expect(existsSync(stage)).toBe(true);
      unlinkSync(stage);
      expect(await recoverPublication(engine, s.id)).toMatchObject({ state: 'queued' });
    }), 60_000);
  });

  test('doctor names a save that is unfinished for more than a few minutes, with the command that settles it', () => inHome(async () => {
    const s = await fx.stuck({ prior: PRIOR, after: AFTER, disk: EDITED });
    const named = async () => (((await writeStallCheck(engine)).details as { unfinished?: Array<{ request_id: string }> }).unfinished ?? []).some(row => row.request_id === s.requestId);
    expect(await named()).toBe(false);
    await engine.executeRaw("UPDATE persistence_requests SET created_at=now()-interval '10 minutes' WHERE id=$1::uuid", [s.id]);
    expect(await named()).toBe(true);
    const check = await writeStallCheck(engine);
    expect(check.status).toBe('warn');
    expect(check.message).toContain(s.requestId);
    const argv = ['gbrain', 'repair', 'stuck-recovery', '--source', s.sourceId, '--request-id', s.requestId];
    expect(check.message).toContain(argv.join(' '));
    expect(check.fix).toMatchObject({ argv });
  }), 60_000);
});
afterAll(() => { for (const root of [...roots, home]) rmSync(root, { recursive: true, force: true }); });
