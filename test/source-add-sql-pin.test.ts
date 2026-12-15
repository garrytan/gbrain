/**
 * `sources add` on a brain without managed storage (src/core/sources-ops.ts addSource) and the client-usage read of its
 * default-search choice (src/core/mcp-usage.ts readClientOpUsage) reach the source rows and the MCP request log through
 * typed members (src/core/engine-sql/source-add.ts). On PGLite and Postgres those members send the statements and binds
 * the callers sent through `executeRaw` before they were members. A drift here changes a query plan or a result on one
 * engine alone, which parity cannot see.
 *
 * Protects: the id check, the overlap check, Path B's insert (config as JSON text into `::text::jsonb`), the #3903 attach
 * UPDATE, the printed-row read and the client-usage read equal the old raw statements byte for byte, with the same binds,
 * and addSource sends them in the old order. Fails when a member reorders a clause, renumbers a placeholder, changes
 * whitespace, drops a cast or binds a value differently. Postgres runs on the recording fake (no database); PGLite runs
 * a real engine with `executeRaw` recorded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { readClientOpUsage } from '../src/core/mcp-usage.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

const OLD_ID_PATH = `SELECT id, local_path FROM sources WHERE id = $1`;
const OLD_OTHER_PATHS = `SELECT id, local_path FROM sources WHERE local_path IS NOT NULL AND id != $1`;
const OLD_INSERT = `INSERT INTO sources (id, name, local_path, config)
             VALUES ($1, $2, $3, $4::text::jsonb)`;
const OLD_ATTACH = `UPDATE sources
            SET local_path = $2,
                name = COALESCE($3, name),
                config = CASE WHEN $4::boolean IS NULL THEN config
                              ELSE COALESCE(config, '{}'::jsonb)
                                   || jsonb_build_object('federated', $4::boolean) END
          WHERE id = $1`;
const OLD_ROW = `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at
       FROM sources WHERE id = $1`;
const OLD_USAGE = `SELECT token_name, operation, count(*)::int AS n, max(created_at) AS last_seen
       FROM mcp_request_log
      WHERE created_at > now() - ($1::int * interval '1 day')
        AND token_name IS NOT NULL
        AND status IN ('success', 'success_with_warnings', 'accepted_pending')
      GROUP BY token_name, operation`;
const OLD = new Set([OLD_ID_PATH, OLD_OTHER_PATHS, OLD_INSERT, OLD_ATTACH, OLD_ROW, OLD_USAGE]);

test('Postgres: each member sends its old statement with the old binds', async () => {
  const fake = makeFakeSql(stmt => (stmt.text === OLD_USAGE
    ? [{ token_name: 'client-a', operation: 'query', n: 2, last_seen: new Date('2026-01-02T00:00:00Z') }]
    : undefined));
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  await engine.readSourceIdAndPath('notes');
  await engine.listOtherSourcePaths('notes');
  await engine.insertPathSource({ id: 'notes', name: 'Notes', local_path: '/work/notes', config: { federated: true } });
  await engine.attachSourceLocalPath('notes', '/work/notes', null, false);
  await engine.readAddedSourceRow('notes');
  const usage = await readClientOpUsage(engine, { days: 30 });
  expect(fake.statements().filter(s => OLD.has(s.text)).map(s => ({ text: s.text, params: s.params }))).toEqual([
    { text: OLD_ID_PATH, params: ['notes'] },
    { text: OLD_OTHER_PATHS, params: ['notes'] },
    { text: OLD_INSERT, params: ['notes', 'Notes', '/work/notes', '{"federated":true}'] },
    { text: OLD_ATTACH, params: ['notes', '/work/notes', null, false] },
    { text: OLD_ROW, params: ['notes'] },
    { text: OLD_USAGE, params: [30] },
  ]);
  expect(usage.map(u => [u.token_name, u.total_calls, u.last_seen])).toEqual([['client-a', 2, '2026-01-02T00:00:00.000Z']]);
});

let pglite: PGLiteEngine;
let root = '';
let dir = '';
const sent: Array<{ text: string; params: unknown[] }> = [];
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-source-add-pin-'));
  dir = join(root, 'notes');
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'alpha.md'), '---\ntitle: Alpha\n---\nAlpha.\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.email=a@example.com', '-c', 'user.name=Example', 'commit', '-qm', 'init']);
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 120_000);
afterAll(async () => {
  await pglite.disconnect();
  if (root) rmSync(root, { recursive: true, force: true });
});

/** The engine with every `executeRaw` recorded, transactions included. */
function recorded(engine: BrainEngine): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      if (prop === 'executeRaw') return (text: string, params: unknown[] = []) => { sent.push({ text, params }); return next.executeRaw(text, params); };
      if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => next.transaction(tx => fn(wrap(tx)));
      const value = Reflect.get(next, prop, receiver);
      // Members run with the proxy as `this`, so the statements they send through `this.executeRaw` are recorded.
      return typeof value === 'function' ? (...args: unknown[]) => value.apply(receiver, args) : value;
    },
  });
  return wrap(engine);
}

test('PGLite: sources add, with no path and then attaching one, sends the old statements in the old order', async () => {
  const engine = recorded(pglite);
  await addSource(engine, { id: 'nopath', federated: false });
  const pathless = sent.filter(s => OLD.has(s.text) && s.text !== OLD_USAGE);
  sent.length = 0;
  await addSource(engine, { id: 'nopath', localPath: dir, name: 'Notes', federated: true });
  const attach = sent.filter(s => OLD.has(s.text) && s.text !== OLD_USAGE);
  expect(pathless).toEqual([
    { text: OLD_ID_PATH, params: ['nopath'] },
    { text: OLD_INSERT, params: ['nopath', 'nopath', null, '{"federated":false}'] },
    { text: OLD_ROW, params: ['nopath'] },
  ]);
  expect(attach).toEqual([
    { text: OLD_ID_PATH, params: ['nopath'] },
    { text: OLD_OTHER_PATHS, params: ['nopath'] },
    { text: OLD_ATTACH, params: ['nopath', dir, 'Notes', true] },
    { text: OLD_ROW, params: ['nopath'] },
  ]);
  const row = await pglite.readAddedSourceRow('nopath');
  expect({ name: row?.name, local_path: row?.local_path, created: row?.created_at instanceof Date }).toEqual({ name: 'Notes', local_path: dir, created: true });
}, 60_000);

test('PGLite: the default-search choice reads client usage through the old statement', async () => {
  sent.length = 0;
  const engine = recorded(pglite);
  await addSource(engine, { id: 'chosen', localPath: join(root, 'missing') }).catch(() => undefined);
  expect(sent.filter(s => s.text === OLD_USAGE)).toEqual([{ text: OLD_USAGE, params: [30] }]);
  // The member itself: an empty request log has no usage.
  expect(await pglite.readClientOpUsageRows(30)).toEqual([]);
}, 60_000);
