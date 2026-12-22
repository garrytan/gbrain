/**
 * #6865: files an older gbrain refused before refusals became holds are on disk, committed and unchanged, with no page and
 * no hold, so incremental discovery never visits them. The detector finds them (in source-path space, both slug modes),
 * `sources retry-held --unindexed` schedules them, the next plain sync imports or holds each one, and doctor
 * `unindexed_files` walks argv -> then -> verify to ok. A bounded scan that stops early is never reported clean.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Action } from '../src/core/agent-output.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { discoverManagedSync, loadSyncEligibility, resolveManagedSyncContext } from '../src/core/persistence/sync-discovery.ts';
import { readGitHoldRetryPaths, readGitSourceHolds, requestGitHoldRetry, writeGitHold } from '../src/core/persistence/sync-holds.ts';
import { originMarkerFingerprint } from '../src/core/persistence/sync-markers.ts';
import { SYNC_ORIGIN_DELETED_OP } from '../src/core/persistence/sync-pass-row.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { findUnindexedFiles, judgeUnindexedFiles, readUnindexedFiles, refreshUnindexedFiles } from '../src/core/persistence/unindexed-files.ts';
import { gitFollowUpSync, retryUnindexed, runRetryHeld } from '../src/commands/sources-retry-held.ts';
import { unindexedFilesEntry } from '../src/commands/doctor/checks/unindexed-files.ts';
import { runUnindexedFilesPhase } from '../src/core/cycle/unindexed-files.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { SYNC_METAFILE_PAGES_KEY } from '../src/core/sync.ts';
import { withEnv } from './helpers/with-env.ts';

const backends = testBackends();
const home = mkdtempSync(join(tmpdir(), 'gbrain-unindexed-'));
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
const env = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'content'); return git(root, 'rev-parse', 'HEAD'); };
const note = (title: string) => `---\ntitle: ${title}\n---\nA synthetic observation.\n`;
const STRAY_SLUG = '---\ntitle: Fund A\nslug: fund-a\n---\nA synthetic fund page.\n';

beforeAll(async () => {
  if (backends.includes('pglite')) { const engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); engines.push(engine); }
  if (backends.includes('postgres')) { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engines.push(pg.engine); closePostgres = pg.close; }
}, 120_000);

afterAll(async () => {
  for (const engine of engines) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  await closePostgres?.(); rmSync(home, { recursive: true, force: true });
});

/** Fixture writes the managed writer guard would refuse (the state an older gbrain left), made with persistence briefly off. */
async function unmanaged<T>(engine: BrainEngine, run: () => Promise<T>): Promise<T> {
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  try { return await run(); } finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
}

async function source(engine: BrainEngine, files: Record<string, string>, opts: { subdir?: string; mode?: 'git-root' | 'source-root' } = {}) {
  const id = `unidx-${randomUUID().replace(/-/g, '').slice(0, 20)}`, repo = join(home, id), root = opts.subdir ? join(repo, opts.subdir) : repo;
  const write = (path: string, content: string) => { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), content); };
  mkdirSync(root, { recursive: true }); git(repo, 'init', '-q');
  for (const [path, content] of Object.entries(files)) write(path, content);
  commit(repo);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, root, JSON.stringify(opts.mode ? { slug_root_mode: opts.mode } : {})]);
  await claimWorktree(engine, id, root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const sync = (extra: Partial<SyncOpts> = {}) => performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true, ...extra });
  /** An older gbrain refused these files without recording a hold: committed, and the source's cursor moved past them. */
  const legacy = async (added: Record<string, string>) => {
    for (const [path, content] of Object.entries(added)) write(path, content);
    await unmanaged(engine, () => engine.executeRaw('UPDATE sources SET last_commit=$2 WHERE id=$1', [id, commit(repo)]));
  };
  const doctor = async (): Promise<Check> => (await unindexedFilesEntry.run({ engine, sourceIds: [id] } as unknown as DoctorContext) as Check[])[0]!;
  const holds = async () => (await readGitSourceHolds(engine, { sourceIds: [id] }))[0]?.holds ?? [];
  return { id, repo, root, sync, legacy, doctor, holds };
}

async function each(run: (engine: BrainEngine) => Promise<void>) {
  await withEnv(env, async () => {
    for (const engine of engines) {
      try { await run(engine); } finally { await disposePersistenceConsumer(engine); }
    }
  });
}

/** Runs a fix's sync step the way an agent would: the argv must be the plain follow-up sync of the source. */
async function runSyncStep(engine: BrainEngine, sourceId: string, step: Action, sync: () => Promise<unknown>) {
  expect(step.argv).toEqual(await gitFollowUpSync(engine, sourceId, []));
  expect(step.argv).toEqual(['gbrain', 'sync', '--source', sourceId, '--no-pull']);
  await sync();
}

test('a legacy refused file is found, scheduled by retry-held --unindexed, then imported or held by a plain sync; doctor argv -> then -> verify ends ok', () => each(async engine => {
  const s = await source(engine, { 'notes/a.md': note('A') });
  await s.sync();
  await s.legacy({ 'notes/clean.md': note('Clean'), 'investors/fund-a.md': STRAY_SLUG });
  expect(await engine.getPage('notes/clean', { sourceId: s.id })).toBeNull();
  expect(await s.holds()).toEqual([]);

  const scan = await findUnindexedFiles(engine, s.id);
  expect(scan).toMatchObject({ complete: true, cursor: null, scanned: 3, unindexed: 2, slug_taken: 0, scheduled: 0, target: git(s.repo, 'rev-parse', 'HEAD'),
    by_code: { clean: 1, frontmatter_slug_conflict: 1 } });
  expect(scan.files.map(file => [file.path, file.code]).sort()).toEqual([['investors/fund-a.md', 'frontmatter_slug_conflict'], ['notes/clean.md', 'clean']]);

  const dry = await retryUnindexed(engine, s.id, { dryRun: true });
  expect(dry).toMatchObject({ kind: 'git', dry_run: true, scheduled: 0, fix: { argv: ['gbrain', 'sources', 'retry-held', s.id, '--unindexed'] } });
  expect(dry.items.map(item => [item.key, item.reason, item.action]).sort()).toEqual([['investors/fund-a.md', 'unindexed', 'would_retry'], ['notes/clean.md', 'unindexed', 'would_retry']]);
  expect(await readGitHoldRetryPaths(engine, s.id, (await incarnationOf(engine, s.id)))).toEqual([]);
  expect((await readUnindexedFiles(engine, [s.id])).size).toBe(0);

  const before = await s.doctor();
  expect(before).toMatchObject({ status: 'ok', severity: 'info', readiness_state: 'unknown' });
  const fix = before.fix as Action;
  expect(fix.argv).toEqual(['gbrain', 'sources', 'retry-held', s.id, '--unindexed']);
  expect(fix.verify).toEqual({ argv: ['gbrain', 'doctor', '--only', 'unindexed_files', '--json'] });
  expect(fix.then!.verify).toEqual({ argv: ['gbrain', 'doctor', '--only', 'unindexed_files', '--json'] });

  const receipt = await retryUnindexed(engine, s.id);
  expect(receipt).toMatchObject({ scheduled: 2, unindexed: { complete: true, unindexed: 2 } });
  expect(receipt.fix!.argv).toEqual(fix.then!.argv);
  expect(receipt.items.map(item => [item.key, item.code, item.reason])).toEqual(expect.arrayContaining([['notes/clean.md', 'clean', 'unindexed'],
    ['investors/fund-a.md', 'frontmatter_slug_conflict', 'unindexed']]));
  const waiting = await s.doctor();
  expect(waiting).toMatchObject({ status: 'warn', details: { sources: [{ source_id: s.id, state: 'scheduled', waiting: 2, unscheduled: 0 }] } });
  expect((waiting.fix as Action).argv).toEqual(fix.then!.argv);

  await runSyncStep(engine, s.id, fix.then!, () => s.sync());
  expect((await engine.getPage('notes/clean', { sourceId: s.id }))?.title).toBe('Clean');
  expect((await s.holds()).map(hold => [hold.path, hold.code])).toEqual([['investors/fund-a.md', 'frontmatter_slug_conflict']]);

  const verified = await s.doctor();
  expect(verified).toMatchObject({ status: 'ok', details: { sources: [{ source_id: s.id, state: 'ok', still_unindexed: 0, waiting: 0 }] } });
  expect(verified.severity).toBeUndefined();
  expect((await findUnindexedFiles(engine, s.id))).toMatchObject({ complete: true, unindexed: 0, scheduled: 0 });
  const empty = await retryUnindexed(engine, s.id);
  expect(empty).toMatchObject({ scheduled: 0, items: [], next_action: `No unindexed files for ${s.id}.` });
}), 240_000);

async function incarnationOf(engine: BrainEngine, id: string): Promise<string> {
  return (await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [id]))[0]!.incarnation;
}

test('files a pass could not schedule warn with retry-held --unindexed; argv -> then -> verify ends ok', () => each(async engine => {
  const s = await source(engine, { 'notes/a.md': note('A') });
  await s.sync();
  await s.legacy({ 'notes/b.md': note('B'), 'notes/c.md': note('C') });
  const first = await refreshUnindexedFiles(engine, s.id, { keep: 1 });
  expect(first.scheduled).toEqual(['notes/b.md']);
  const check = await s.doctor();
  expect(check).toMatchObject({ status: 'warn', details: { sources: [{ state: 'unindexed', unscheduled: 1, waiting: 1 }] } });
  expect(check.message).toContain('notes/b.md [clean]');
  const fix = check.fix as Action;
  expect(fix.argv).toEqual(['gbrain', 'sources', 'retry-held', s.id, '--unindexed']);
  const receipt = await retryUnindexed(engine, s.id);
  expect(receipt.items.map(item => item.key)).toEqual(['notes/c.md']);
  expect(receipt.unindexed).toMatchObject({ already_scheduled: 1, unindexed: 1 });
  await runSyncStep(engine, s.id, fix.then!, () => s.sync());
  expect((await engine.getPage('notes/c', { sourceId: s.id }))?.title).toBe('C');
  expect(await s.doctor()).toMatchObject({ status: 'ok', details: { sources: [{ state: 'ok' }] } });
}), 240_000);

test('a file whose path slug belongs to a database-only page is not indexed: it is reported as slug_taken', () => each(async engine => {
  const s = await source(engine, { 'notes/a.md': note('A') });
  await s.sync();
  await s.legacy({ 'notes/db-only.md': note('Db only') });
  await unmanaged(engine, () => engine.putPage('notes/db-only', { type: 'note', title: 'Db only', compiled_truth: 'Written database-only.' }, { sourceId: s.id }));
  const [page] = await engine.executeRaw<{ source_path: string | null }>('SELECT source_path FROM pages WHERE source_id=$1 AND slug=$2', [s.id, 'notes/db-only']);
  expect(page!.source_path).toBeNull();
  const scan = await findUnindexedFiles(engine, s.id);
  expect(scan).toMatchObject({ unindexed: 1, slug_taken: 1, samples: [{ path: 'notes/db-only.md', code: 'clean', slug_taken: true }] });
}), 240_000);

test('under sync.metafile_pages off, a titled file named like folder scaffolding is reported as metafile_skipped, never scheduled, and only an info finding with a user fix', () => each(async engine => {
  // GBRA-150: the default (typed) imports such a file; off keeps the old skip, which this report names.
  await engine.setConfig(SYNC_METAFILE_PAGES_KEY, 'off');
  try { await titledScaffoldingSkipped(engine); } finally { await engine.executeRaw('DELETE FROM config WHERE key=$1', [SYNC_METAFILE_PAGES_KEY]); }
}), 240_000);

async function titledScaffoldingSkipped(engine: BrainEngine) {
  const s = await source(engine, { 'notes/a.md': note('A') });
  await s.sync();
  await s.legacy({ 'investors/fund-a/index.md': '---\ntitle: Fund A\ntype: company\n---\nA synthetic fund overview.\n', 'notes/README.md': 'Plain scaffolding, no frontmatter.\n' });
  const scan = await findUnindexedFiles(engine, s.id);
  expect(scan).toMatchObject({ complete: true, scanned: 1, unindexed: 0, metafile_skipped: 1, metafile_samples: ['investors/fund-a/index.md'] });
  const receipt = await retryUnindexed(engine, s.id);
  expect(receipt).toMatchObject({ scheduled: 0, items: [], unindexed: { metafile_skipped: 1 }, next_action: `No unindexed files for ${s.id}.` });
  expect(await readGitHoldRetryPaths(engine, s.id, await incarnationOf(engine, s.id))).toEqual([]);
  const check = await s.doctor();
  expect(check).toMatchObject({ status: 'ok', severity: 'info', details: { sources: [{ state: 'ok', metafile_skipped: 1, metafile_samples: ['investors/fund-a/index.md'] }] } });
  const fix = check.fix as Action;
  expect(fix).toMatchObject({ actor: 'user', argv: ['gbrain', 'sync', '--source', s.id, '--no-pull'] });
  expect(fix.user_message).toContain('investors/fund-a/index.md -> investors/fund-a.md');
  expect(fix.user_message).toContain('on purpose');
  git(s.repo, 'mv', 'investors/fund-a/index.md', 'investors/fund-a.md');
  commit(s.repo);
  await runSyncStep(engine, s.id, fix, s.sync);
  expect(await engine.getPage('investors/fund-a', { sourceId: s.id })).not.toBeNull();
}

test('under the default sync.metafile_pages typed, a titled nested index.md is an unindexed file a sync imports, not metafile_skipped', () => each(async engine => {
  const s = await source(engine, { 'notes/a.md': note('A') });
  await s.sync();
  await s.legacy({ 'investors/fund-a/index.md': '---\ntitle: Fund A\ntype: company\n---\nA synthetic fund overview.\n', 'notes/README.md': 'Plain scaffolding, no frontmatter.\n' });
  const scan = await findUnindexedFiles(engine, s.id);
  expect(scan).toMatchObject({ complete: true, scanned: 2, unindexed: 1, metafile_skipped: 0, metafile_samples: [] });
  expect(scan.files.map(file => file.path)).toEqual(['investors/fund-a/index.md']);
  expect(await retryUnindexed(engine, s.id)).toMatchObject({ scheduled: 1 });
  await s.sync();
  expect(await engine.getPage('investors/fund-a/index', { sourceId: s.id })).not.toBeNull();
  expect(await engine.getPage('notes/readme', { sourceId: s.id })).toBeNull();
}), 240_000);

test('a bounded scan that stops early is incomplete and never clean; later passes resume and cover the late paths', () => each(async engine => {
  const s = await source(engine, { 'notes/a.md': note('A'), 'notes/b.md': note('B'), 'notes/c.md': note('C') });
  await s.sync();
  await s.legacy({ 'notes/z.md': note('Z') });
  const head = await findUnindexedFiles(engine, s.id, { batch: 1, maxScanned: 1 });
  expect(head).toMatchObject({ complete: false, cursor: 'notes/a.md', scanned: 1, unindexed: 0 });
  const first = await refreshUnindexedFiles(engine, s.id, { batch: 1, maxScanned: 1 });
  expect(first.record).toMatchObject({ complete: false, cursor: 'notes/a.md', unindexed: 0 });
  const partial = await s.doctor();
  expect(partial).toMatchObject({ status: 'ok', severity: 'info', readiness_state: 'unknown', details: { sources: [{ state: 'partial' }] } });
  expect(partial.message).toContain('incomplete');
  let passes = 1, record = first.record;
  while (!record.complete && passes < 10) { record = (await refreshUnindexedFiles(engine, s.id, { batch: 1, maxScanned: 1 })).record; passes++; }
  expect(passes).toBe(5);
  expect(record).toMatchObject({ complete: true, cursor: null, scanned: 4, unindexed: 1, scheduled_now: 1, pending: ['notes/z.md'] });
  expect((await s.doctor()).details).toMatchObject({ sources: [{ state: 'scheduled', waiting: 1 }] });
}), 240_000);

test('slug collisions and deleted pages are reported for a person, never scheduled; syncs keep working and doctor does not warn', () => each(async engine => {
  const s = await source(engine, { 'notes/a-b.md': note('AB'), 'notes/Case.md': note('Case'), 'notes/gone.md': note('Gone') });
  await s.sync();
  await unmanaged(engine, () => engine.executeRaw("UPDATE pages SET deleted_at=now() WHERE source_id=$1 AND slug='notes/gone'", [s.id]));
  await s.legacy({ 'notes/a b.md': note('A space B'), 'notes/case.md': note('Lower case') });
  const scan = await findUnindexedFiles(engine, s.id);
  expect(scan).toMatchObject({ complete: true, unindexed: 3, slug_taken: 2, deleted_page: 1 });
  const phase = await runUnindexedFilesPhase(engine, { dryRun: false });
  expect(phase.details).toMatchObject({ scheduled_now: 0 });
  expect(await readGitHoldRetryPaths(engine, s.id, await incarnationOf(engine, s.id))).toEqual([]);
  expect((await retryUnindexed(engine, s.id)).scheduled).toBe(0);
  writeFileSync(join(s.repo, 'notes/new.md'), note('New'));
  commit(s.repo);
  await s.sync();
  expect(await engine.getPage('notes/new', { sourceId: s.id })).not.toBeNull();
  const [gone] = await engine.executeRaw<{ deleted_at: string | null }>("SELECT deleted_at FROM pages WHERE source_id=$1 AND slug='notes/gone'", [s.id]);
  expect(gone!.deleted_at).not.toBeNull();
  const check = await s.doctor();
  expect(check).toMatchObject({ status: 'ok', severity: 'info', details: { sources: [{ state: 'ok', slug_taken: 2, deleted_page: 1 }] } });
  expect((check.fix as Action).actor).toBe('user');
  expect(check.message).toContain('3 committed file(s) cannot be imported as they are');
}), 240_000);

test('a stored incomplete scan whose target commit moved starts over instead of continuing its cursor', () => each(async engine => {
  const s = await source(engine, { 'notes/m.md': note('M'), 'notes/z.md': note('Z') });
  await s.sync();
  const first = await refreshUnindexedFiles(engine, s.id, { batch: 1, maxScanned: 1 });
  expect(first.record).toMatchObject({ complete: false, cursor: 'notes/m.md' });
  await s.legacy({ 'notes/a.md': note('A') });
  const second = await refreshUnindexedFiles(engine, s.id);
  expect(second.record).toMatchObject({ complete: true, scanned: 3, unindexed: 1, target: git(s.repo, 'rev-parse', 'HEAD') });
  expect(second.record.pending).toEqual(['notes/a.md']);
}), 240_000);

test('a pass past its deadline reads no more blobs: found files count as unscreened and the scan is incomplete', () => each(async engine => {
  const s = await source(engine, { 'notes/a.md': note('A') });
  await s.sync();
  await s.legacy({ 'notes/b.md': note('B') });
  const scan = await findUnindexedFiles(engine, s.id, { deadlineAt: 0 });
  expect(scan).toMatchObject({ complete: false, unindexed: 1, by_code: { unscreened: 1 } });
}), 240_000);

for (const mode of ['git-root', 'source-root'] as const) {
  test(`a subdirectory source in ${mode} mode: discovery and the detector share one eligibility, compared in source-path space`, () => each(async engine => {
    const s = await source(engine, { 'brain/notes/a.md': note('A'), 'brain/notes/b.md': note('B'), 'brain/.hidden/h.md': note('H'), 'other/x.md': note('X') },
      { subdir: 'brain', mode });
    const opts = { sourceId: s.id, noPull: true, dryRun: true } as SyncOpts;
    const context = await resolveManagedSyncContext(engine, opts);
    const eligibility = await loadSyncEligibility(engine, context, opts);
    expect(eligibility).toMatchObject({ scope: 'brain', slugMode: mode });
    const listed = git(s.repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter(eligibility.eligible).map(eligibility.sourcePath).sort();
    const discovered = (await discoverManagedSync(engine, opts)).entries.filter(entry => entry.action === 'import').map(entry => entry.sourcePath).sort();
    expect(discovered).toEqual(listed);
    expect(listed).toEqual(mode === 'git-root' ? ['brain/notes/a.md', 'brain/notes/b.md'] : ['notes/a.md', 'notes/b.md']);
    await s.sync();
    await s.legacy({ 'brain/notes/c.md': note('C'), 'other/y.md': note('Y') });
    const scan = await findUnindexedFiles(engine, s.id);
    expect(scan).toMatchObject({ complete: true, scanned: 3, unindexed: 1 });
    expect(scan.files).toEqual([{ path: 'notes/c.md', source_path: mode === 'git-root' ? 'brain/notes/c.md' : 'notes/c.md', code: 'clean', slug_taken: false, deleted_page: false }]);
  }), 240_000);
}

test('the maintenance phase stores the result and schedules the paths; a dry run reports without writing', () => each(async engine => {
  const s = await source(engine, { 'notes/a.md': note('A') });
  await s.sync();
  await s.legacy({ 'notes/b.md': note('B') });
  const dry = await runUnindexedFilesPhase(engine, { dryRun: true });
  expect(dry.details).toMatchObject({ mode: 'dry_run', scheduled_now: 0 });
  expect((dry.details.sources as Array<{ source_id: string; unindexed: number }>).find(entry => entry.source_id === s.id)).toMatchObject({ unindexed: 1 });
  expect((await readUnindexedFiles(engine, [s.id])).size).toBe(0);
  const live = await runUnindexedFilesPhase(engine, { dryRun: false });
  expect(live.status).toBe('ok');
  expect(live.summary).not.toContain('notes/b.md');
  expect((live.details.sources as Array<{ source_id: string; scheduled_now: number }>).find(entry => entry.source_id === s.id)).toMatchObject({ scheduled_now: 1 });
  expect((await readUnindexedFiles(engine, [s.id])).get(s.id)).toMatchObject({ complete: true, unindexed: 1, pending: ['notes/b.md'] });
  await s.sync();
  expect((await engine.getPage('notes/b', { sourceId: s.id }))?.title).toBe('B');
}), 240_000);

test('plain-directory source is skipped as sync_not_applicable without warning or error in unindexed_files phase', () => each(async engine => {
  const id = `unidx-plain-${randomUUID().replace(/-/g, '').slice(0, 12)}`, root = join(home, id);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'note.md'), note('Plain Dir Note'));
  await unmanaged(engine, async () => {
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, root, '{}']);
    await claimWorktree(engine, id, root);
  });
  try {
    await expect(resolveManagedSyncContext(engine, { sourceId: id, noPull: true } as SyncOpts)).rejects.toMatchObject({ code: 'sync_not_applicable' });
    const phase = await runUnindexedFilesPhase(engine, { dryRun: false });
    expect(phase.details.skipped).toContainEqual({ source_id: id, reason: 'sync_not_applicable' });
    expect(phase.details.errors).toEqual([]);
    expect(phase.details.complete).toBe(true);
    expect(phase.status).toBe('ok');
  } finally {
    await unmanaged(engine, async () => {
      await engine.executeRaw('DELETE FROM persistence_source_bindings WHERE source_id=$1', [id]);
      await engine.executeRaw('DELETE FROM sources WHERE id=$1', [id]);
    });
  }
}), 240_000);

test('a previously synced Git source that lost its .git directory still reports an error and warn status in unindexed_files phase', () => each(async engine => {
  const s = await source(engine, { 'notes/a.md': note('Lost Git') });
  try {
    await s.sync();
    rmSync(join(s.repo, '.git'), { recursive: true, force: true });
    const phase = await runUnindexedFilesPhase(engine, { dryRun: false });
    expect(phase.status).toBe('warn');
    expect(phase.details.complete).toBe(false);
    expect(phase.details.errors).toContainEqual({ source_id: s.id, code: 'sync_not_applicable' });
    expect(phase.details.skipped).not.toContainEqual({ source_id: s.id, reason: 'sync_not_applicable' });
  } finally {
    await unmanaged(engine, async () => {
      await engine.executeRaw('DELETE FROM persistence_source_bindings WHERE source_id=$1', [s.id]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id=$1', [s.id]);
      await engine.executeRaw('DELETE FROM sources WHERE id=$1', [s.id]);
    });
  }
}), 240_000);

test('retry-held --unindexed refuses a connector source with invalid_params', () => each(async engine => {
  const id = `unidx-conn-${randomUUID().slice(0, 8)}`;
  await unmanaged(engine, () => engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES($1,$1,'{"kind":"github"}'::jsonb)`, [id]));
  await expect(retryUnindexed(engine, id)).rejects.toMatchObject({ code: 'invalid_params' });
  await unmanaged(engine, () => engine.executeRaw('DELETE FROM sources WHERE id=$1', [id]));
  await expect(runRetryHeld(engine, [id, '--unindexed', '--all'])).rejects.toMatchObject({ code: 'invalid_params', message: 'Unknown option: --all.' });
}), 60_000);

test('#8887: a source whose scan errors leaves the phase incomplete, so the run never reads as a full scan', () => each(async engine => {
  const s = await source(engine, { 'notes/a.md': note('A') });
  await s.sync();
  writeFileSync(join(s.repo, '.git', 'HEAD'), 'not a ref\n');
  const phase = await runUnindexedFilesPhase(engine, { dryRun: false });
  expect(phase.status).toBe('warn');
  expect(phase.details.errors).toEqual([{ source_id: s.id, code: expect.any(String) }]);
  expect(phase.details.complete).toBe(false);
}), 240_000);

test('#9546/#8886: doctor omits plain-directory sources and retry-held --unindexed refuses plain_directory without checkpoints', () => each(async engine => {
  const id = `unidx-plain-doc-${randomUUID().replace(/-/g, '').slice(0, 12)}`, root = join(home, id);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'note.md'), note('Plain Dir'));
  await unmanaged(engine, async () => {
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, root, '{}']);
    await claimWorktree(engine, id, root);
  });
  try {
    const [check] = await unindexedFilesEntry.run({ engine, sourceIds: [id] } as unknown as DoctorContext) as Check[];
    expect(check).toMatchObject({ name: 'unindexed_files', status: 'ok', severity: 'info', readiness_state: 'not_applicable' });
    await expect(retryUnindexed(engine, id, { dryRun: true })).rejects.toMatchObject({ code: 'sync_not_applicable', reason: 'plain_directory' });
    await expect(retryUnindexed(engine, id, { dryRun: false })).rejects.toMatchObject({ code: 'sync_not_applicable', reason: 'plain_directory' });
    expect((await readUnindexedFiles(engine, [id])).size).toBe(0);
    const [row] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [id]);
    expect(await readGitHoldRetryPaths(engine, id, row.incarnation)).toEqual([]);
  } finally {
    await unmanaged(engine, async () => {
      await engine.executeRaw('DELETE FROM persistence_source_bindings WHERE source_id=$1', [id]);
      await engine.executeRaw('DELETE FROM sources WHERE id=$1', [id]);
    });
  }
}), 240_000);

test('#9546/#8886: never-synced broken .git directory or missing root stays on the error/unknown path (never treated as plain_directory)', () => each(async engine => {
  const brokenId = `unidx-broken-git-${randomUUID().replace(/-/g, '').slice(0, 12)}`, brokenRoot = join(home, brokenId);
  const missingId = `unidx-missing-root-${randomUUID().replace(/-/g, '').slice(0, 12)}`, missingRoot = join(home, missingId);
  mkdirSync(join(brokenRoot, '.git'), { recursive: true });
  writeFileSync(join(brokenRoot, 'note.md'), note('Broken Git'));
  mkdirSync(missingRoot, { recursive: true });
  await unmanaged(engine, async () => {
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [brokenId, brokenRoot, '{}']);
    await claimWorktree(engine, brokenId, brokenRoot);
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [missingId, missingRoot, '{}']);
    await claimWorktree(engine, missingId, missingRoot);
  });
  rmSync(missingRoot, { recursive: true, force: true });
  try {
    const [docBroken] = await unindexedFilesEntry.run({ engine, sourceIds: [brokenId] } as unknown as DoctorContext) as Check[];
    expect(docBroken.readiness_state).toBe('unknown');
    expect((docBroken.details as { sources: Array<{ source_id: string }> }).sources.map(s => s.source_id)).toEqual([brokenId]);

    const [docMissing] = await unindexedFilesEntry.run({ engine, sourceIds: [missingId] } as unknown as DoctorContext) as Check[];
    expect(docMissing.readiness_state).toBe('unknown');
    expect((docMissing.details as { sources: Array<{ source_id: string }> }).sources.map(s => s.source_id)).toEqual([missingId]);

    const phase = await runUnindexedFilesPhase(engine, { dryRun: true });
    expect(phase.status).toBe('warn');
    expect(phase.details.complete).toBe(false);
    expect((phase.details.errors as Array<{ source_id: string }>).map(e => e.source_id)).toEqual(expect.arrayContaining([brokenId, missingId]));
  } finally {
    await unmanaged(engine, async () => {
      await engine.executeRaw('DELETE FROM persistence_source_bindings WHERE source_id IN ($1,$2)', [brokenId, missingId]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1,$2)', [brokenId, missingId]);
    });
  }
}), 240_000);
test('#12197: sync-origin-deleted legacy and purge markers are classified as deleted_page and never scheduled, while changed or unproven legacy markers still schedule and import', () => each(async engine => {
  const s = await source(engine, {
    'notes/live.md': note('Live'),
    'notes/legacy-del.md': note('Legacy Deleted'),
    'notes/purged.md': note('Purged'),
    'notes/legacy-edited.md': note('Legacy Edited'),
    'notes/legacy-no-proof.md': note('Legacy No Proof'),
  });
  await s.sync();
  await s.legacy({ 'notes/truly-unindexed.md': note('Truly Unindexed') });
  const inc = await incarnationOf(engine, s.id);
  const blobOid = (path: string) => git(s.repo, 'rev-parse', 'HEAD:' + path);
  await unmanaged(engine, async () => {
    await engine.executeRaw("DELETE FROM pages WHERE source_id=$1 AND slug IN ('notes/legacy-del','notes/purged','notes/legacy-edited','notes/legacy-no-proof')", [s.id]);
    const writeMarker = (origin: string, value: Record<string, unknown>) => engine.executeRaw(
      'INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES($1,$2,jsonb_build_array($3::text::jsonb),now()) ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys, updated_at=now()',
      [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(s.id, inc, origin), JSON.stringify({ source_id: s.id, incarnation: inc, at: new Date().toISOString(), ...value })]);
    await writeMarker('notes/legacy-del.md', { kind: 'legacy', blob_oids: [blobOid('notes/legacy-del.md')], deletion: 'req-legacy-1' });
    await writeMarker('notes/purged.md', { kind: 'deleted', blob_oids: [blobOid('notes/purged.md')], page_id: 99, slug: 'notes/purged' });
    await writeMarker('notes/legacy-edited.md', { kind: 'legacy', blob_oids: ['0000000000000000000000000000000000000000'], deletion: 'req-legacy-2' });
    await writeMarker('notes/legacy-no-proof.md', { kind: 'legacy', blob_oids: [blobOid('notes/legacy-no-proof.md')], deletion: null });
  });

  const scan = await findUnindexedFiles(engine, s.id);
  expect(scan).toMatchObject({ complete: true, unindexed: 5, slug_taken: 0, deleted_page: 2, scheduled: 0 });
  const byPath = new Map(scan.files.map(file => [file.path, file]));
  expect(byPath.get('notes/legacy-del.md')?.deleted_page).toBe(true);
  expect(byPath.get('notes/purged.md')?.deleted_page).toBe(true);
  expect(byPath.get('notes/legacy-edited.md')?.deleted_page).toBe(false);
  expect(byPath.get('notes/legacy-no-proof.md')?.deleted_page).toBe(false);
  expect(byPath.get('notes/truly-unindexed.md')?.deleted_page).toBe(false);

  const receipt = await retryUnindexed(engine, s.id);
  expect(receipt.scheduled).toBe(3);
  expect(receipt.unindexed).toMatchObject({ unindexed: 5, deleted_page: 2 });
  expect(receipt.items.map(item => item.key).sort()).toEqual(['notes/legacy-edited.md', 'notes/legacy-no-proof.md', 'notes/truly-unindexed.md']);
  expect((await readGitHoldRetryPaths(engine, s.id, inc)).sort()).toEqual(['notes/legacy-edited.md', 'notes/legacy-no-proof.md', 'notes/truly-unindexed.md']);

  await s.sync();
  expect((await engine.getPage('notes/legacy-edited', { sourceId: s.id }))?.title).toBe('Legacy Edited');
  expect((await engine.getPage('notes/legacy-no-proof', { sourceId: s.id }))?.title).toBe('Legacy No Proof');
  expect((await engine.getPage('notes/truly-unindexed', { sourceId: s.id }))?.title).toBe('Truly Unindexed');
  expect(await engine.getPage('notes/legacy-del', { sourceId: s.id })).toBeNull();
  expect(await engine.getPage('notes/purged', { sourceId: s.id })).toBeNull();
  expect(await readGitHoldRetryPaths(engine, s.id, inc)).toEqual([]);

  const check = await s.doctor();
  expect(check).toMatchObject({ status: 'ok', severity: 'info', details: { sources: [{ source_id: s.id, state: 'ok', deleted_page: 2, still_unindexed: 0, waiting: 0 }] } });
  expect(check.message).toContain('2 committed file(s) cannot be imported as they are');

  const again = await retryUnindexed(engine, s.id);
  expect(again).toMatchObject({ scheduled: 0, items: [], unindexed: { unindexed: 2, deleted_page: 2 } });
  expect(again.fix).toBeUndefined();
  expect(again.next_action).not.toContain('scheduled for a re-screen');
}), 240_000);

test('#12197: unheld sync-hold-retry holds legacy spelling twins naming the live twin and imports unproven retries while never silently resurrecting proven legacy or purged deletions', () => each(async engine => {
  const s = await source(engine, {
    'notes/live.md': note('Live'),
    'notes/unproven-clean.md': note('Unproven Clean'),
    'notes/unproven-bad.md': STRAY_SLUG,
    'notes/proven-del.md': note('Proven Deleted'),
    'notes/purged.md': note('Purged'),
    'notes/casetwin.md': note('Case Twin Lower'),
  });
  await s.sync();
  await s.legacy({ 'notes/CaseTwin.md': note('Case Twin Upper') });
  const inc = await incarnationOf(engine, s.id);
  const blobOid = (path: string) => git(s.repo, 'rev-parse', 'HEAD:' + path);
  await unmanaged(engine, async () => {
    await engine.executeRaw("DELETE FROM pages WHERE source_id=$1 AND slug IN ('notes/unproven-clean','notes/unproven-bad','notes/proven-del','notes/purged')", [s.id]);
    await engine.executeRaw("DELETE FROM op_checkpoints WHERE op='sync-hold' AND fingerprint LIKE $1", [s.id + ':' + inc + ':%']);
    const writeMarker = (origin: string, value: Record<string, unknown>) => engine.executeRaw(
      'INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES($1,$2,jsonb_build_array($3::text::jsonb),now()) ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys, updated_at=now()',
      [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(s.id, inc, origin), JSON.stringify({ source_id: s.id, incarnation: inc, at: new Date().toISOString(), ...value })]);
    await writeMarker('notes/unproven-clean.md', { kind: 'legacy', blob_oids: [blobOid('notes/unproven-clean.md')], deletion: null });
    await writeMarker('notes/unproven-bad.md', { kind: 'legacy', blob_oids: [blobOid('notes/unproven-bad.md')], deletion: null });
    await writeMarker('notes/proven-del.md', { kind: 'legacy', blob_oids: [blobOid('notes/proven-del.md')], deletion: 'req-proven-del' });
    await writeMarker('notes/purged.md', { kind: 'deleted', blob_oids: [blobOid('notes/purged.md')], page_id: 101, slug: 'notes/purged' });
  });

  await requestGitHoldRetry(engine, s.id, inc, ['notes/unproven-clean.md', 'notes/unproven-bad.md', 'notes/proven-del.md', 'notes/CaseTwin.md', 'notes/purged.md']);
  await s.sync();

  expect((await engine.getPage('notes/unproven-clean', { sourceId: s.id }))?.title).toBe('Unproven Clean');
  expect(await engine.getPage('notes/proven-del', { sourceId: s.id })).toBeNull();
  const [provenMarker] = await engine.executeRaw('SELECT 1 FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(s.id, inc, 'notes/proven-del.md')]);
  expect(provenMarker).toBeDefined();
  const holds = await s.holds();
  const heldByPath = new Map(holds.map(hold => [hold.path, hold]));
  expect(heldByPath.get('notes/unproven-bad.md')?.code).toBe('frontmatter_slug_conflict');
  expect(heldByPath.get('notes/CaseTwin.md')?.code).toBe('page_identity_changed');
  expect(heldByPath.get('notes/CaseTwin.md')?.meta.identity_paths).toContain('notes/casetwin.md');
  expect(await engine.getPage('notes/purged', { sourceId: s.id })).toBeNull();
  expect(heldByPath.has('notes/purged.md')).toBe(false);
  expect(heldByPath.has('notes/proven-del.md')).toBe(false);
  expect(await readGitHoldRetryPaths(engine, s.id, inc)).toEqual([]);
}), 240_000);

test('#12197: purged marker with reused slug is not double-counted in blocked, blocked markers never starve later schedulable files, and maintenance reports deleted_page', () => each(async engine => {
  const s = await source(engine, {
    'notes/a-purged.md': note('Purged Reused'),
    'notes/b-purged.md': note('Purged B'),
    'notes/c-purged.md': note('Purged C'),
    'notes/live.md': note('Live'),
  });
  await s.sync();
  await s.legacy({ 'notes/z-missing.md': note('Z Missing') });
  const inc = await incarnationOf(engine, s.id);
  const blobOid = (path: string) => git(s.repo, 'rev-parse', 'HEAD:' + path);
  await unmanaged(engine, async () => {
    await engine.executeRaw("DELETE FROM pages WHERE source_id=$1 AND slug IN ('notes/a-purged','notes/b-purged','notes/c-purged')", [s.id]);
    // Reuse purged slug with a live database-only page (source_path NULL)
    await engine.putPage('notes/a-purged', { type: 'note', title: 'Reused DB Only', compiled_truth: 'DB only replacement.' }, { sourceId: s.id });
    const writeMarker = (origin: string, pageId: number, slug: string) => engine.executeRaw(
      'INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES($1,$2,jsonb_build_array($3::text::jsonb),now()) ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys, updated_at=now()',
      [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(s.id, inc, origin), JSON.stringify({ source_id: s.id, incarnation: inc, kind: 'deleted', blob_oids: [blobOid(origin)], page_id: pageId, slug, at: new Date().toISOString() })]);
    await writeMarker('notes/a-purged.md', 301, 'notes/a-purged');
    await writeMarker('notes/b-purged.md', 302, 'notes/b-purged');
    await writeMarker('notes/c-purged.md', 303, 'notes/c-purged');
  });

  // 3 blocked deleted_page files sort before notes/z-missing.md, with keep=2: blocked entries must not starve z-missing.md,
  // and notes/a-purged.md must count once as deleted_page (not also slug_taken).
  const noSchedule = await refreshUnindexedFiles(engine, s.id, { schedule: false, keep: 2 });
  expect(noSchedule.scan).toMatchObject({ complete: true, unindexed: 4, deleted_page: 3, slug_taken: 0 });
  expect(noSchedule.scan.files.filter(f => !f.slug_taken && !f.deleted_page).map(f => f.path)).toEqual(['notes/z-missing.md']);
  expect((await judgeUnindexedFiles(engine, [{ id: s.id, incarnation: inc }]))[0]).toMatchObject({ state: 'unindexed', unscheduled: 1, blocked: 3, record: { deleted_page: 3, slug_taken: 0 } });

  const scheduled = await refreshUnindexedFiles(engine, s.id, { keep: 2 });
  expect(scheduled.scheduled).toEqual(['notes/z-missing.md']);
  expect((await judgeUnindexedFiles(engine, [{ id: s.id, incarnation: inc }]))[0]).toMatchObject({ state: 'scheduled', unscheduled: 0, blocked: 3, record: { deleted_page: 3, slug_taken: 0 } });

  const phase = await withEnv(env, () => runUnindexedFilesPhase(engine, { dryRun: true }));
  const phaseSources = (phase.details?.sources as Array<{ source_id: string; deleted_page: number }> | undefined) ?? [];
  expect(phaseSources.find(entry => entry.source_id === s.id)?.deleted_page).toBe(3);
  expect(Number(phase.details?.deleted_page)).toBeGreaterThanOrEqual(3);
  expect(phase.summary).toContain('are deleted pages');
}), 240_000);

test('#12197: held retried legacy-marked file keeps its hold and marker; unbatched collision and concurrent round-2 retries handle sync-hold-retry safely', () => each(async engine => {
  const s = await source(engine, {
    'notes/live.md': note('Live'),
    'notes/held-legacy.md': note('Held Legacy'),
    'notes/concurrent-b.md': note('Concurrent B'),
  });
  await s.sync();
  await s.legacy({ 'notes/import-a.md': note('Import A'), 'notes/live-.md': note('Path Slug Collision') });
  const inc = await incarnationOf(engine, s.id);
  const blobOid = (path: string) => git(s.repo, 'rev-parse', 'HEAD:' + path);
  await unmanaged(engine, async () => {
    await engine.executeRaw("DELETE FROM pages WHERE source_id=$1 AND slug IN ('notes/held-legacy','notes/concurrent-b')", [s.id]);
    const writeMarker = (origin: string, value: Record<string, unknown>) => engine.executeRaw(
      'INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES($1,$2,jsonb_build_array($3::text::jsonb),now()) ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys, updated_at=now()',
      [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(s.id, inc, origin), JSON.stringify({ source_id: s.id, incarnation: inc, at: new Date().toISOString(), ...value })]);
    await writeMarker('notes/held-legacy.md', { kind: 'legacy', blob_oids: [blobOid('notes/held-legacy.md')], deletion: 'req-held-legacy' });
    await writeGitHold(engine, { source_id: s.id, incarnation: inc, path: 'notes/held-legacy.md', source_path: 'notes/held-legacy.md', slug: 'notes/held-legacy', page_id: null,
      code: 'frontmatter_slug_conflict', message: 'held at level', upstream_version: null, observed_at: new Date().toISOString(), run_id: 'seed', mode: 'managed',
      meta: { blob_oid: blobOid('notes/held-legacy.md'), recovery_version: 1 } });
    // Hold concurrent-b at level with a valid file so only an explicit retry re-screens and imports it.
    await writeGitHold(engine, { source_id: s.id, incarnation: inc, path: 'notes/concurrent-b.md', source_path: 'notes/concurrent-b.md', slug: 'notes/concurrent-b', page_id: null,
      code: 'frontmatter_slug_conflict', message: 'held before concurrent retry', upstream_version: null, observed_at: new Date().toISOString(), run_id: 'seed', mode: 'managed',
      meta: { blob_oid: blobOid('notes/concurrent-b.md'), recovery_version: 1 } });
  });

  // Schedule held-legacy (held + proven legacy marker), notes/live-.md (unbatched path-slug collision with notes/live.md), and import-a (imports in round 1).
  // When round 2 starts, schedule notes/concurrent-b.md concurrently: round 1's settled paths must NOT suppress it.
  await requestGitHoldRetry(engine, s.id, inc, ['notes/held-legacy.md', 'notes/live-.md', 'notes/import-a.md']);
  let triggeredRound2 = false;
  let retryBeforeRound2: string[] | undefined;
  let syncRes: Awaited<ReturnType<typeof s.sync>>;
  installFaultHook(async (point, detail) => {
    if (point === 'sync:round_start' && detail.sourceId === s.id && detail.round === 2 && !triggeredRound2) {
      triggeredRound2 = true;
      retryBeforeRound2 = await readGitHoldRetryPaths(engine, s.id, inc);
      await requestGitHoldRetry(engine, s.id, inc, ['notes/concurrent-b.md']);
    }
  });
  try { syncRes = await s.sync(); } finally { installFaultHook(undefined); }

  expect(triggeredRound2).toBe(true);
  // All pinned retries (held-legacy, notes/live-.md unbatched collision, import-a) were consumed before round 2 / before stamp
  expect(retryBeforeRound2).toEqual([]);
  // held-legacy kept its hold and marker and never resurrected
  expect(await engine.getPage('notes/held-legacy', { sourceId: s.id })).toBeNull();
  const [heldLegacyMarker] = await engine.executeRaw('SELECT 1 FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(s.id, inc, 'notes/held-legacy.md')]);
  expect(heldLegacyMarker).toBeDefined();
  const holdsAfter = await s.holds();
  expect(holdsAfter.some(h => h.path === 'notes/held-legacy.md')).toBe(true);
  // notes/live-.md settled via unbatched path-slug collision (slugCollisions, no hold written, live page intact)
  expect(syncRes!.slugCollisions).toEqual([{ slug: 'notes/live', kept: 'notes/live.md', skipped: ['notes/live-.md'] }]);
  expect(holdsAfter.some(h => h.path === 'notes/live-.md')).toBe(false);
  expect((await engine.getPage('notes/live', { sourceId: s.id }))?.title).toBe('Live');
  // concurrent-b scheduled at round 2 start was NOT suppressed by round 1's consumed set and imported cleanly;
  // all pinned retries (held-legacy, notes/live-.md unbatched collision, import-a) cleared immediately.
  expect((await engine.getPage('notes/concurrent-b', { sourceId: s.id }))?.title).toBe('Concurrent B');
  expect(await readGitHoldRetryPaths(engine, s.id, inc)).toEqual(['notes/concurrent-b.md']);
  await s.sync();
  expect(await readGitHoldRetryPaths(engine, s.id, inc)).toEqual([]);
}), 240_000);

test('#12197: subdirectory source-root source scopes deleted lookups by origin/slug and checks blob OID on purged markers', () => each(async engine => {
  const s = await source(engine, {
    'brain/notes/live.md': note('Live'),
    'brain/notes/origin-del.md': note('Origin Del'),
    'brain/notes/purged-edited.md': note('Purged Edited'),
    'brain/brain/notes/nested.md': note('Nested'),
  }, { subdir: 'brain', mode: 'source-root' });
  await s.sync();
  await s.legacy({ 'brain/notes/nested.md': note('Outer Unindexed') });
  const inc = await incarnationOf(engine, s.id);
  const blobOid = (path: string) => git(s.repo, 'rev-parse', 'HEAD:' + path);
  await unmanaged(engine, async () => {
    // Soft-delete brain/brain/notes/nested.md (origin='brain/notes/nested.md', slug='brain/notes/nested'):
    // must NOT falsely match unrelated brain/notes/nested.md (root='notes/nested.md', legacy='brain/notes/nested.md', slug='notes/nested').
    await engine.executeRaw("UPDATE pages SET deleted_at=now() WHERE source_id=$1 AND slug='brain/notes/nested'", [s.id]);
    await engine.executeRaw("DELETE FROM pages WHERE source_id=$1 AND slug IN ('notes/origin-del','notes/purged-edited')", [s.id]);
    const writeMarker = (origin: string, value: Record<string, unknown>) => engine.executeRaw(
      'INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES($1,$2,jsonb_build_array($3::text::jsonb),now()) ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys, updated_at=now()',
      [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(s.id, inc, origin), JSON.stringify({ source_id: s.id, incarnation: inc, at: new Date().toISOString(), ...value })]);
    await writeMarker('notes/origin-del.md', { kind: 'legacy', blob_oids: [blobOid('brain/notes/origin-del.md')], deletion: 'req-sub-1' });
    // Purged marker whose blob no longer matches the committed file: must stay schedulable so sync writes purged_differs hold
    await writeMarker('notes/purged-edited.md', { kind: 'deleted', blob_oids: ['0000000000000000000000000000000000000000'], page_id: 202, slug: 'notes/purged-edited' });
    // Marker on nested brain/notes/nested.md must NOT leak onto outer notes/nested.md
    await writeMarker('brain/notes/nested.md', { kind: 'deleted', blob_oids: [blobOid('brain/notes/nested.md')], page_id: 203, slug: 'brain/notes/nested' });
  });
  const scan = await findUnindexedFiles(engine, s.id);
  const byPath = new Map(scan.files.map(file => [file.path, file]));
  expect(byPath.get('notes/origin-del.md')?.deleted_page).toBe(true);
  expect(byPath.get('brain/notes/nested.md')?.deleted_page).toBe(true);
  expect(byPath.get('notes/nested.md')?.deleted_page).toBe(false);
  expect(byPath.get('notes/purged-edited.md')?.deleted_page).toBe(false);
  expect(scan).toMatchObject({ complete: true, unindexed: 4, deleted_page: 2, slug_taken: 0 });
  const receipt = await retryUnindexed(engine, s.id);
  expect(receipt.scheduled).toBe(2);
  expect(receipt.items.map(i => i.key).sort()).toEqual(['notes/nested.md', 'notes/purged-edited.md']);
}), 240_000);

