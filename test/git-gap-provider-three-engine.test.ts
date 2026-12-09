/**
 * Direct typed-provider regression for #11284. Run once per backend:
 * `GITGAP_BACKEND=pglite|postgres|rust bun test test/git-gap-provider-three-engine.test.ts`.
 *
 * The fixture keeps a visible and a needs_rederive page plus a hidden fenced fact.
 * Before the provider closure the paired census is the legacy scalar `2`; after it,
 * all three backends report `{ n: 1, hidden: 1 }`, filter reads before LIMIT, and
 * retain the first read-only census while a writer races.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { openRustBrain, removeBrainDir, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const backend = process.env.GITGAP_BACKEND ?? 'pglite';
const note = (title: string) => ({ type: 'note', title, compiled_truth: title, timeline: '' });
let engine: any;
let rust: RustBrainDir | undefined;
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  if (backend === 'rust') { rust = await openRustBrain(); engine = rust.engine; }
  else if (backend === 'postgres') { const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4, { collation: 'en_US' }); engine = isolated.engine; closePostgres = isolated.close; }
  else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  await engine.putPage('notes/visible', note('Visible'));
  await engine.putPage('notes/hidden', note('Hidden'));
  const hidden = await engine.getPage('notes/hidden');
  if (!hidden) throw new Error('hidden fixture absent');
  if (backend === 'rust') {
    await engine.insertFacts([{ fact: 'hidden fence fact', kind: 'fact', visibility: 'world', source: 'test', entity_slug: 'notes/hidden', source_markdown_slug: 'notes/hidden', row_num: 1 }], { source_id: 'default' });
    await engine.markNeedsRederive('pages', [String(hidden.id)], 'default', null, 'test', []);
  } else {
    await engine.executeRaw("INSERT INTO facts(source_id, fact, kind, visibility, source, entity_slug, source_markdown_slug, row_num) VALUES ('default','hidden fence fact','fact','world','test','notes/hidden','notes/hidden',1)");
    await engine.executeRaw("INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('pages',$1,'default','test')", [String(hidden.id)]);
  }
});
afterAll(async () => { if (closePostgres) await closePostgres(); else await engine?.disconnect(); if (rust) removeBrainDir(rust.dir); });

test(`direct Git-gap provider guard (${backend})`, async () => {
  await expect(engine.countGitGapLivePages('default')).resolves.toBe(2);
  await expect(engine.countGitGapLivePages('default', { includeRederiveHidden: true })).resolves.toEqual({ n: 1, hidden: 1 });
  await expect(engine.listGitGapNewestPages('default', 1)).resolves.toHaveLength(1);
  await expect(engine.readGitGapPageBatch('default', { after: '0' })).resolves.toMatchObject([{ slug: 'notes/visible' }]);
  await expect(engine.countGitGapUnreadFacts('default', [])).resolves.toBe(0);
});

test(`Git-gap read-only snapshot excludes a post-snapshot writer (${backend})`, async () => {
  let entered!: () => void, release!: () => void;
  const enteredP = new Promise<void>(r => { entered = r; });
  const releaseP = new Promise<void>(r => { release = r; });
  const tx = engine.transaction(async (read: any) => {
    await read.beginSnapshotRead({ readOnly: true });
    // This first query establishes the snapshot. The writer below may commit on another PostgreSQL connection,
    // but this transaction must continue to observe its already-established census.
    await expect(read.countGitGapLivePages('default', { includeRederiveHidden: true })).resolves.toEqual({ n: 1, hidden: 1 });
    entered(); await releaseP;
    await expect(read.countGitGapLivePages('default', { includeRederiveHidden: true })).resolves.toEqual({ n: 1, hidden: 1 });
  });
  await enteredP;
  let writerDone = false;
  const writer = engine.putPage('notes/writer-after-snapshot', note('Writer')).then(() => { writerDone = true; });
  if (backend === 'postgres') {
    await writer;
    // It committed before the held transaction's second census read; without REPEATABLE READ that second result is 2.
  } else {
    // Rust and the single-connection PGLite engine correctly hold this writer behind their open transaction.
    await Bun.sleep(20);
    expect(writerDone).toBe(false);
  }
  release(); await tx; await writer;
  await expect(engine.countGitGapLivePages('default', { includeRederiveHidden: true })).resolves.toEqual({ n: 2, hidden: 1 });
});
