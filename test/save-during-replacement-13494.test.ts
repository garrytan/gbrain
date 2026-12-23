/**
 * #13494 through the write operations: another program saves a page's file in the instant gbrain replaces or removes it.
 * The save stays on disk, nothing is committed over it, and the write waits as a conflict. Local and remote callers, on
 * PGLite and, with DATABASE_URL, on Postgres.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import type { Principal, WriteRequest } from '../src/core/persistence/model.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { replaceFileSeams } from '../src/core/persistence/replace-file.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const CASES = ['update', 'create', 'delete', 'crash', 'crash_delete', 'crash_untouched'] as const;
const CALLERS = ['local', 'remote'] as const;
const SLUG = 'notes/example';
const page = (body: string) => `---\ntype: note\ntitle: Example\n---\n\n${body}\n`;
const quiet = { info() {}, warn() {}, error() {} };

interface Brain { engine: BrainEngine; sourceId: string; file: string; ctx: OperationContext }
const brains = new Map<string, Brain>();
const engines: BrainEngine[] = [];
let home: string, closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13494-')));
  await withEnv({ GBRAIN_HOME: home }, async () => {
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engines.push(lite);
    if (process.env.DATABASE_URL) { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL); engines.push(pg.engine); closePostgres = pg.close; }
    for (const engine of engines) {
      for (const caller of CALLERS) for (const name of CASES) {
        const sourceId = `save-${caller}-${name.replace('_', '-')}`, root = join(home, `${engine.kind}-${sourceId}`);
        mkdirSync(root);
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
        await claimWorktree(engine, sourceId, root, localHostId());
        const base = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId, dryRun: false, logger: quiet };
        let ctx = { ...base, remote: false };
        if (caller === 'remote') {
          const minted = await mintLegacyToken(engine, { name: `token-${sourceId}`, scopes: ['read', 'write'], sourceGrant: [sourceId], takesHolders: ['world'] });
          ctx = { ...base, remote: true, transport: 'http', takesHoldersAllowList: ['world'], auth: { token: '', clientId: minted.id,
            principal: { kind: 'legacy_token', id: minted.id } as Principal, sourceId, allowedSources: [sourceId], scopes: ['read', 'write'] } } as typeof ctx;
        }
        brains.set(`${engine.kind}:${caller}:${name}`, { engine, sourceId, file: join(root, `${SLUG}.md`), ctx: ctx as unknown as OperationContext });
      }
      await registerLocalWriter(engine, 'cli');
      await activatePersistence(engine, { confirmQuiesced: true });
    }
  });
}, 180_000);
afterEach(() => { delete replaceFileSeams.before; delete replaceFileSeams.swapped; });
afterAll(async () => {
  await Promise.all(waiting);
  resetGateway();
  for (const engine of engines) await disposePersistenceConsumer(engine);
  for (const engine of engines.filter(engine => engine.kind === 'pglite')) await engine.disconnect();
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

const waiting: Promise<unknown>[] = [];
/** Submits the operation against the page as it is now, and returns once its request is settled or waits for its owner. */
async function run(b: Brain, op: 'put_page' | 'delete_page', params: { content?: string } = {}) {
  const current = await b.engine.readPageSnapshot(SLUG, { sourceId: b.sourceId }), request = randomUUID();
  waiting.push(operationsByName[op]!.handler(b.ctx, { request_id: request, slug: SLUG, ...(current ? { expected_revision: current.revision } : {}), ...params }).catch(() => undefined));
  for (let i = 0; i < 400; i++, await Bun.sleep(25)) {
    const row = await last(b);
    if (row?.request_id === request && (row.blocked_reason === 'unexpected_file_bytes' || ['committed', 'conflict', 'failed'].includes(row.state))) return;
  }
  throw new Error(`${op} did not settle`);
}
const stored = async (b: Brain) => (await b.engine.getPage(SLUG, { sourceId: b.sourceId }))?.compiled_truth ?? null;
const last = async (b: Brain) => (await b.engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE source_id=$1 ORDER BY created_at DESC, id LIMIT 1', [b.sourceId]))[0]!;
const leftovers = (b: Brain) => readdirSync(dirname(b.file)).filter(name => name.includes('.tmp.'));
const SAVED = page('Saved by an editor.');

async function each(name: typeof CASES[number], check: (b: Brain) => Promise<void>) {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [key, b] of brains) {
      if (!key.endsWith(`:${name}`)) continue;
      delete replaceFileSeams.before; delete replaceFileSeams.swapped;
      if (name !== 'create') {
        await run(b, 'put_page', { content: page('First version.') });
        expect(readFileSync(b.file, 'utf8')).toContain('First version.');
      }
      await check(b);
    }
  });
}
/** The write did not land, its request waits on the edited file, and the save is what the disk holds. */
async function expectSaveKept(b: Brain, database: string | null, staged: string[] = []) {
  expect(readFileSync(b.file, 'utf8')).toBe(SAVED);
  expect(await stored(b)).toBe(database);
  expect(await last(b)).toMatchObject({ state: 'recovering', blocked_reason: 'unexpected_file_bytes' });
  expect(leftovers(b).map(name => readFileSync(join(dirname(b.file), name), 'utf8'))).toEqual(staged.map(body => expect.stringContaining(body)));
}

test('a page is updated while someone saves its file', () => each('update', async b => {
  replaceFileSeams.before = () => writeFileSync(b.file, SAVED);
  await run(b, 'put_page', { content: page('Second version.') });
  await expectSaveKept(b, 'First version.');
}), 120_000);

test('a new page is written while someone creates its file', () => each('create', async b => {
  replaceFileSeams.before = () => writeFileSync(b.file, SAVED);
  await run(b, 'put_page', { content: page('First version.') });
  await expectSaveKept(b, null);
}), 120_000);

test('a page is deleted while someone saves its file', () => each('delete', async b => {
  replaceFileSeams.before = () => writeFileSync(b.file, SAVED);
  await run(b, 'delete_page');
  await expectSaveKept(b, 'First version.');
}), 120_000);

test('gbrain stops right behind the swap that took a save out: recovery puts the save back', () => each('crash', async b => {
  replaceFileSeams.before = () => { delete replaceFileSeams.before; writeFileSync(b.file, SAVED); };
  replaceFileSeams.swapped = () => { delete replaceFileSeams.swapped; throw new Error('stopped'); };
  await run(b, 'put_page', { content: page('Second version.') });
  // The version that didn't land waits under its staging name until someone decides.
  await expectSaveKept(b, 'First version.', ['Second version.']);
}), 120_000);

test('gbrain stops while it deletes a page whose file someone just saved: recovery puts the save back', () => each('crash_delete', async b => {
  replaceFileSeams.before = () => { delete replaceFileSeams.before; writeFileSync(b.file, SAVED); };
  replaceFileSeams.swapped = () => { delete replaceFileSeams.swapped; throw new Error('stopped'); };
  await run(b, 'delete_page');
  await expectSaveKept(b, 'First version.');
}), 120_000);

test('gbrain stops right behind the swap of an untouched file: file and page agree again, and the next write lands', () => each('crash_untouched', async b => {
  replaceFileSeams.swapped = () => { delete replaceFileSeams.swapped; throw new Error('stopped'); };
  await run(b, 'put_page', { content: page('Second version.') });
  // Rolled back, or published again by the retry.
  expect(['First version.', 'Second version.']).toContain((await stored(b))!);
  expect(readFileSync(b.file, 'utf8')).toContain((await stored(b))!);
  expect(leftovers(b)).toEqual([]);
  await run(b, 'put_page', { content: page('Third version.') });
  expect(await stored(b)).toBe('Third version.');
  expect(readFileSync(b.file, 'utf8')).toContain('Third version.');
}), 120_000);
