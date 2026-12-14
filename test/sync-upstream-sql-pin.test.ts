/**
 * The upstream observation a sync records (src/core/sync-upstream.ts recordUpstreamObservation) writes through the
 * typed member writeSourceUpstreamObservation (engine-sql/sources-part6a.ts) and reads its source through getSource
 * (engine-sql/sources.ts). On PGLite and Postgres the write sends the UPDATE the helper sent through `executeRaw`
 * before it was a member, byte for byte, with the same binds. The read is the one named text change: getSource's
 * single-row statement replaces `SELECT local_path,last_commit FROM sources WHERE id=$1`; only those two columns are used.
 *
 * Protects: the UPDATE text (whitespace included) and its binds (source id, ISO check time, upstream commit, behind
 * count or null), the read text and bind, and the call order (read, then write). Postgres runs on the recording fake
 * (no database); PGLite runs a real engine with its handle's statements recorded and a real fetched clone.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { recordUpstreamObservation } from '../src/core/sync-upstream.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

/** The statement master's recordUpstreamObservation sent (src/core/sync-upstream.ts:81 at 1081b910f0), verbatim. */
const OLD_UPDATE = `UPDATE sources SET upstream_checked_at = CASE WHEN upstream_commit = $3 AND upstream_checked_at > $2::timestamptz THEN upstream_checked_at ELSE $2::timestamptz END,
        upstream_commit=$3,upstream_behind=$4 WHERE id=$1`;
/** getSource's statement (engine-sql/sources.ts), the read the observation now sends. */
const READ = `SELECT id, name, local_path, last_commit, last_sync_at, config, created_at,
            contextual_retrieval_mode, trust_frontmatter_overrides
     FROM sources WHERE id = $1`;

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let dir = '';
let work = '';
let upstream = '';
let synced = '';
let pglite: PGLiteEngine;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gb-upstream-pin-'));
  const remote = join(dir, 'remote.git');
  const seed = join(dir, 'seed');
  work = join(dir, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'a.md'), 'a\n');
  git(seed, 'add', 'a.md');
  git(seed, 'commit', '-q', '-m', 'one');
  git(seed, 'push', '-q', remote, 'main');
  execFileSync('git', ['clone', '-q', remote, work]);
  synced = git(work, 'rev-parse', 'HEAD');
  writeFileSync(join(seed, 'b.md'), 'b\n');
  git(seed, 'add', 'b.md');
  git(seed, 'commit', '-q', '-m', 'two');
  git(seed, 'push', '-q', remote, 'main');
  git(work, 'fetch', '-q');
  upstream = git(work, 'rev-parse', 'origin/main');
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 120_000);
afterAll(async () => {
  await pglite.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

/** The observation's statements, in order, with the check time bind replaced by its shape. */
function shape(sent: Array<{ text: string; params: unknown[] }>) {
  return sent.filter(s => s.text === READ || s.text === OLD_UPDATE || s.text.includes('local_path,last_commit') || s.text.includes('upstream_checked_at = CASE'))
    .map(s => ({ text: s.text, params: s.text === OLD_UPDATE ? [s.params[0], typeof s.params[1] === 'string' && !Number.isNaN(Date.parse(s.params[1] as string)) ? 'iso' : s.params[1], s.params[2], s.params[3]] : s.params }));
}

test('Postgres: the observation reads the source with getSource and writes the old UPDATE with the old binds', async () => {
  const fake = makeFakeSql(stmt => (stmt.text === READ ? [{ id: 'notes', name: 'notes', local_path: work, last_commit: synced, config: {} }] : undefined));
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  await recordUpstreamObservation(engine, 'notes');
  expect(shape(fake.statements().map(s => ({ text: s.text, params: s.params })))).toEqual([
    { text: READ, params: ['notes'] },
    { text: OLD_UPDATE, params: ['notes', 'iso', upstream, 1] },
  ]);
});

test('PGLite: the observation reads the source with getSource and writes the old UPDATE with the old binds', async () => {
  await pglite.executeRaw('INSERT INTO sources (id, name, local_path, last_commit) VALUES ($1, $1, $2, $3)', ['notes', work, synced]);
  const sent: Array<{ text: string; params: unknown[] }> = [];
  // Every statement reaches the PGLite handle's query, whether sent through executeRaw or a typed member's executor.
  const db = (pglite as unknown as { _db: { query: (text: string, params?: unknown[], opts?: unknown) => Promise<unknown> } })._db;
  const original = db.query.bind(db);
  db.query = (text: string, params?: unknown[], opts?: unknown) => {
    sent.push({ text, params: params ?? [] });
    return original(text, params, opts);
  };
  try {
    await recordUpstreamObservation(pglite, 'notes');
  } finally {
    delete (db as { query?: unknown }).query;
  }
  expect(shape(sent)).toEqual([
    { text: READ, params: ['notes'] },
    { text: OLD_UPDATE, params: ['notes', 'iso', upstream, 1] },
  ]);
  const [row] = await pglite.executeRaw<{ upstream_commit: string; upstream_behind: number }>('SELECT upstream_commit, upstream_behind FROM sources WHERE id = $1', ['notes']);
  expect(row).toEqual({ upstream_commit: upstream, upstream_behind: 1 });
});
