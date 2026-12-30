/**
 * On a strict source (`sources.config.canonical = "git"`) Git wins: when a commit takes a written page back to the file it had
 * before (`git revert`, a merge that keeps the older file), the next sync indexes that file, whether or not a sync had already
 * seen the write. A write the commit read does not hold yet stays as the database has it. On every source, the import record a
 * sync adopts for a later write names that write's file, not the one imported before it.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
import { previewReindex } from '../src/commands/sources-reindex.ts';
import { classifySyncPath, type SyncPathState } from '../src/core/persistence/sync-classify.ts';
import { readShadowLevel } from '../src/core/persistence/sync-pass.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const note = (slug: string, body: string) => `---\ntype: concept\ntitle: ${slug}\n---\n\n${body}\n`;
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const SLUGS = ['notes/roof', 'notes/plan', 'notes/kept'];
const FIRST = 'The roof is quoted at 4,000.', WRITTEN = 'The roof is quoted at 9,000.';
const putPage = operations.find(op => op.name === 'put_page')!;

const snapshot = async (engine: BrainEngine, slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
const body = async (engine: BrainEngine, slug: string) => (await snapshot(engine, slug)).page.compiled_truth.trim();
const strict = (engine: BrainEngine) => engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
const sync = async (engine: BrainEngine, more: { full?: boolean } = {}) => (await performManagedSync(engine, { ...OPTS, ...more })).status;
/** How many pages `gbrain sources reindex --from-git` says Git would replace. */
const replaced = async (engine: BrainEngine) => { const preview = await previewReindex(engine, 'default'); return preview.overwrites.length + preview.imports; };
/** A page write as an agent makes it; the state of its receipt, or the refusal's code. */
const write = async (ctx: OperationContext, slug: string, text: string): Promise<string> => {
  const revision = (await snapshot(ctx.engine, slug)).revision;
  return (putPage.handler(ctx, { slug, content: note(slug, text), request_id: randomUUID(), wait_ms: 30_000, expected_revision: revision }) as Promise<{ state: string }>)
    .then(done => done.state, (error: { code?: string; detail?: string }) => `${error.code} ${error.detail ?? ''}`.trim());
};

for (const backend of testBackends()) describe(`[${backend}] a write undone in Git`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const setup = ({ root }: { root: string }) => {
    mkdirSync(join(root, 'notes'), { recursive: true }); git(root, 'init', '-q');
    git(root, 'config', 'user.name', 'Example Writer'); git(root, 'config', 'user.email', 'writer@example.invalid');
    writeFileSync(join(root, '.gitignore'), '\n');
    for (const slug of SLUGS) writeFileSync(join(root, `${slug}.md`), note(slug, FIRST));
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'notes');
  };

  test('reverted after a sync had seen the write: the page follows Git, and takes the next write', () => managedBrain(async ({ engine, ctx, root }) => {
    expect(await sync(engine)).toBe('first_sync');
    await strict(engine);
    for (const slug of ['notes/roof', 'notes/plan']) expect(await write(ctx, slug, WRITTEN)).toBe('committed');
    await settleManagedGitEffects(engine);
    await sync(engine);
    expect(await body(engine, 'notes/roof')).toBe(WRITTEN);
    git(root, 'revert', '--no-edit', 'HEAD~2..HEAD');
    expect(readFileSync(join(root, 'notes/roof.md'), 'utf8')).toContain(FIRST);
    const reindex = await replaced(engine), status = await sync(engine), page = await body(engine, 'notes/roof'), next = await write(ctx, 'notes/roof', 'The roof is quoted at 5,000.');
    await sync(engine, { full: true });
    expect({ status, page, next, reindex, afterFull: await body(engine, 'notes/plan') }).toEqual({ status: 'synced', page: FIRST, next: 'committed', reindex: 2, afterFull: FIRST });
  }, { databaseUrl, setup }), 180_000);

  test('reverted before any sync saw the write: the page follows Git', () => managedBrain(async ({ engine, ctx, root }) => {
    expect(await sync(engine)).toBe('first_sync');
    await strict(engine);
    expect(await write(ctx, 'notes/plan', WRITTEN)).toBe('committed');
    await settleManagedGitEffects(engine);
    git(root, 'revert', '--no-edit', 'HEAD');
    const reindex = await replaced(engine), status = await sync(engine), page = await body(engine, 'notes/plan');
    await sync(engine, { full: true });
    expect({ status, page, reindex, afterFull: await body(engine, 'notes/plan') }).toEqual({ status: 'synced', page: FIRST, reindex: 1, afterFull: FIRST });
  }, { databaseUrl, setup }), 180_000);

  test('a write nobody undid stays, also when sync reads the commit before it', () => managedBrain(async ({ engine, ctx, root }) => {
    expect(await sync(engine)).toBe('first_sync');
    await strict(engine);
    const before = git(root, 'rev-parse', 'HEAD');
    expect(await write(ctx, 'notes/kept', WRITTEN)).toBe('committed');
    await settleManagedGitEffects(engine);
    const level = await readShadowLevel(engine, { sourceId: 'default', pass: { episodeFullId: null, at: before } });
    expect(level!.paths.find(entry => entry.path === 'notes/kept.md')!.result).toMatchObject({ cls: 'db_ahead', sub: 'pending', settled: true, action: 'none' });
    for (let i = 0; i < 2; i++) { await sync(engine); expect(await body(engine, 'notes/kept')).toBe(WRITTEN); }
  }, { databaseUrl, setup }), 180_000);

  test('a source that is not strict: the record adopted for a write names the file that write left', () => managedBrain(async ({ engine, ctx, root }) => {
    expect(await sync(engine)).toBe('first_sync');
    expect(await write(ctx, 'notes/roof', WRITTEN)).toBe('committed');
    await settleManagedGitEffects(engine);
    if (git(root, 'status', '--porcelain', '--', 'notes/roof.md')) { git(root, 'add', 'notes/roof.md'); git(root, 'commit', '-qm', 'the write'); }
    await sync(engine);
    const [{ record }] = await engine.executeRaw<{ record: Record<string, string> }>(
      "SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='sync-import-provenance' AND completed_keys->0->>'origin'='notes/roof.md'");
    const bytes = readFileSync(join(root, 'notes/roof.md')), hash = createHash('sha256').update(bytes).digest('hex'), blob = git(root, 'rev-parse', 'HEAD:notes/roof.md');
    expect(bytes.toString('utf8')).toContain(WRITTEN);
    expect(record).toMatchObject({ revision: (await snapshot(engine, 'notes/roof')).revision, blob_oid: blob, disk_blob_oid: blob, raw_sha256: hash, disk_sha256: hash });
  }, { databaseUrl, setup }), 180_000);
});

test('the strict verdict: a write the commit read holds no longer proves other bytes there; one it may not hold yet does', () => {
  const written: SyncPathState = { mode: 'committed', tree: 'A', level: 'A', present: true, dirty: 'clean', diskOid: null, page: { live: true, revision: 'R2', originMatches: true },
    record: { blobOids: ['A'], revision: 'R1', parserSame: true }, attested: { hash: 'sha-B', arm1: false }, levelSha256: 'sha-A', published: false, hold: null, marker: null, baseline: null,
    spelling: false, episodeUnsatisfied: false, keepDb: false, openWork: false };
  const inHead = { ...written, writesInHead: true as const }, waits = { cls: 'db_ahead', sub: 'pending', settled: true, action: 'none' };
  expect(classifySyncPath(inHead, { strict: true })).toMatchObject({ cls: 'import', settled: false, action: 'import' });
  expect(classifySyncPath(written, { strict: true })).toMatchObject(waits);
  expect(classifySyncPath({ ...inHead, openWork: true }, { strict: true })).toMatchObject(waits);
  expect(classifySyncPath(inHead).action).not.toBe('import');
  expect(classifySyncPath({ ...inHead, level: 'B', tree: 'B', levelSha256: 'sha-B' }, { strict: true })).toMatchObject({ cls: 'adopt', settled: true });
});
