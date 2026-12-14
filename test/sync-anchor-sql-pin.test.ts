/**
 * The per-source sync anchor (src/core/sync-anchor.ts: readSyncAnchor, the anchor guards ownsSourceSyncAnchor and
 * sourceCommitAnchorAllowed, writeSyncAnchor, readChunkerVersion, writeChunkerVersion) reaches the source row through
 * typed members: engine-sql/sync-anchor.ts (anchor read, guard read, directory write) and the existing
 * advanceSourceCommit, readSourceChunkerVersion and setSourceChunkerVersion. On PGLite and Postgres those members send
 * the statements and binds the helpers sent through `executeRaw` before they were members. A drift here changes a
 * query plan or a result on one engine alone, which parity cannot see.
 *
 * Protects: every anchor statement equals the old raw statement byte for byte, with the same binds (newest_content_at
 * as ISO text or null; the 2-column commit write when no content time is given), and the helpers send them in the old
 * order (each guard read before its write). Fails when a member reorders a clause, renumbers a placeholder, changes
 * whitespace or binds a value differently. Postgres runs on the recording fake (no database); PGLite runs a real engine
 * with its `executeRaw` and statement executor recorded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { readChunkerVersion, readSyncAnchor, writeChunkerVersion, writeSyncAnchor } from '../src/core/sync-anchor.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

const OLD_ANCHOR_PATH = `SELECT local_path AS value FROM sources WHERE id = $1`;
const OLD_ANCHOR_COMMIT = `SELECT last_commit AS value FROM sources WHERE id = $1`;
const OLD_GUARD_DIR = `SELECT local_path FROM sources WHERE id = $1`;
const OLD_ADVANCE_3 = `UPDATE sources SET last_commit = $1, last_sync_at = now(), newest_content_at = $3 WHERE id = $2`;
const OLD_ADVANCE_2 = `UPDATE sources SET last_commit = $1, last_sync_at = now() WHERE id = $2`;
const OLD_SET_PATH = `UPDATE sources SET local_path = $1 WHERE id = $2`;
const OLD_CHUNKER_READ = `SELECT chunker_version FROM sources WHERE id = $1`;
const OLD_CHUNKER_WRITE = `UPDATE sources SET chunker_version = $1 WHERE id = $2`;
const OLD = new Set([OLD_ANCHOR_PATH, OLD_ANCHOR_COMMIT, OLD_GUARD_DIR, OLD_ADVANCE_3, OLD_ADVANCE_2, OLD_SET_PATH, OLD_CHUNKER_READ, OLD_CHUNKER_WRITE]);

const CONTENT_MS = 1_700_000_000_000;
const CONTENT_ISO = new Date(CONTENT_MS).toISOString();
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

/** The helper calls a sync of a registered folder makes, in a sync's order. */
async function anchorRound(engine: BrainEngine, dir: string): Promise<unknown[]> {
  return [
    await readSyncAnchor(engine, 'notes', 'repo_path'),
    await readSyncAnchor(engine, 'notes', 'last_commit'),
    await readChunkerVersion(engine, 'notes'),
    await writeSyncAnchor(engine, 'notes', 'last_commit', A, CONTENT_MS, dir),
    await writeSyncAnchor(engine, 'notes', 'last_commit', B, null, dir),
    await writeSyncAnchor(engine, 'notes', 'last_commit', A),
    await writeSyncAnchor(engine, 'notes', 'repo_path', dir),
    await writeChunkerVersion(engine, 'notes', 'v-pin'),
    await readSyncAnchor(engine, 'notes', 'last_commit'),
    await readChunkerVersion(engine, 'notes'),
  ];
}

/** The statements anchorRound sends, with their binds (each guard read finds no directory, so every write runs). */
function expected(dir: string) {
  return [
    { text: OLD_ANCHOR_PATH, params: ['notes'] },
    { text: OLD_ANCHOR_COMMIT, params: ['notes'] },
    { text: OLD_CHUNKER_READ, params: ['notes'] },
    { text: OLD_GUARD_DIR, params: ['notes'] },
    { text: OLD_ADVANCE_3, params: [A, 'notes', CONTENT_ISO] },
    { text: OLD_GUARD_DIR, params: ['notes'] },
    { text: OLD_ADVANCE_3, params: [B, 'notes', null] },
    { text: OLD_ADVANCE_2, params: [A, 'notes'] },
    { text: OLD_GUARD_DIR, params: ['notes'] },
    { text: OLD_SET_PATH, params: [dir, 'notes'] },
    { text: OLD_CHUNKER_WRITE, params: ['v-pin', 'notes'] },
    { text: OLD_ANCHOR_COMMIT, params: ['notes'] },
    { text: OLD_CHUNKER_READ, params: ['notes'] },
  ];
}

let root = '';
let dir = '';
let pglite: PGLiteEngine;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-sync-anchor-pin-'));
  dir = join(root, 'notes');
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 120_000);
afterAll(async () => {
  await pglite.disconnect();
  if (root) rmSync(root, { recursive: true, force: true });
});

test('Postgres: the anchor helpers send the old statements with the old binds, in the old order', async () => {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  await anchorRound(engine, dir);
  expect(fake.statements().filter(s => OLD.has(s.text)).map(s => ({ text: s.text, params: s.params }))).toEqual(expected(dir));
});

test('PGLite: the anchor helpers send the old statements with the old binds and read back what they wrote', async () => {
  await pglite.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('notes', 'notes', NULL, '{}'::jsonb)`);
  const sent: Array<{ text: string; params: unknown[] }> = [];
  const record = (text: string, params?: unknown[]) => { if (OLD.has(text)) sent.push({ text, params: params ?? [] }); };
  // The new members send through the engine's `executeRaw`; advanceSourceCommit and the chunker members send through
  // its private `engineSql` executor. Both are recorded on this instance only, and removed afterwards.
  const proto = PGLiteEngine.prototype as unknown as Record<string, unknown>;
  const engineSqlGetter = Object.getOwnPropertyDescriptor(proto, 'engineSql')!.get!;
  const target = pglite as unknown as Record<string, unknown>;
  const executeRaw = pglite.executeRaw.bind(pglite);
  target.executeRaw = (text: string, params?: unknown[], opts?: unknown) => { record(text, params); return executeRaw(text, params, opts as never); };
  Object.defineProperty(target, 'engineSql', { configurable: true, get() {
    const exec = engineSqlGetter.call(this) as { executeRaw: (t: string, p?: unknown[], o?: unknown) => Promise<unknown[]> };
    return new Proxy(exec, { get(next, prop, receiver) {
      if (prop === 'executeRaw') return (text: string, params?: unknown[], opts?: unknown) => { record(text, params); return next.executeRaw(text, params, opts); };
      return Reflect.get(next, prop, receiver);
    } });
  } });
  let round: unknown[];
  try { round = await anchorRound(pglite, dir); } finally { delete target.executeRaw; delete target.engineSql; }
  expect(sent).toEqual(expected(dir));
  // A fresh source has no anchors; after the round the last commit write and the chunker stamp read back.
  expect([round[0], round[1], round[2], round[8], round[9]]).toEqual([null, null, null, A, 'v-pin']);
  expect(await pglite.readSourceSyncAnchor('notes', 'repo_path')).toBe(dir);
  expect(await pglite.readSourceAnchorPath('notes')).toBe(dir);
  // An unknown source reads null and a directory write to it changes nothing.
  await pglite.setSourceAnchorPath('missing', dir);
  expect(await pglite.readSourceSyncAnchor('missing', 'repo_path')).toBeNull();
  expect(await pglite.readSourceAnchorPath('missing')).toBeNull();
}, 60_000);
