/**
 * A resumed `gbrain migrate` (#13314, #13345). The manifest of an interrupted
 * run used to be trusted by page name alone, so a target that was gone, or a
 * page edited or deleted since, still counted as copied and the brain switched
 * to an incomplete or outdated copy.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const note = (body: string) => ({ type: 'note', title: 'Note', compiled_truth: body, timeline: '', frontmatter: {} });
const originalGetRawData = PGLiteEngine.prototype.getRawData;

describe('gbrain migrate resumes only what the target really holds', () => {
  let root: string, home: string, targetPath: string, manifestPath: string, source: PGLiteEngine;
  let output: string[], spies: Array<{ mockRestore(): void }>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-migrate-resume-'));
    home = join(root, 'home');
    targetPath = join(root, 'target', 'brain.pglite');
    manifestPath = join(home, '.gbrain', 'migrate-manifest.json');
    source = new PGLiteEngine();
    await source.connect({});
    await source.initSchema();
    for (const slug of ['notes/kept', 'notes/edited', 'notes/deleted']) await source.putPage(slug, note(`first ${slug}`));
    await source.addTag('notes/edited', 'old-tag');
    await source.putPage('notes/fails-once', note('fails once'));
    output = [];
    const keep = (...parts: unknown[]) => { output.push(parts.join(' ')); };
    spies = [spyOn(console, 'log').mockImplementation(keep), spyOn(console, 'error').mockImplementation(keep), spyOn(console, 'warn').mockImplementation(keep)];
  }, 120_000);

  afterEach(async () => {
    for (const spy of spies) spy.mockRestore();
    PGLiteEngine.prototype.getRawData = originalGetRawData;
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    await source.disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  const migrate = (...extra: string[]) => withEnv({ GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    if (!existsSync(join(home, '.gbrain', 'config.json'))) saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' });
    _resetCliExitVerdictForTests();
    await runMigrateEngine(source, ['--to', 'pglite', '--path', targetPath, ...extra]);
    return { exit: currentExitCode(), engine: loadConfigFileOnly()?.engine };
  });

  /** A first run in which one page fails: the others are copied, the manifest stays, the brain does not switch. */
  async function interruptedRun() {
    PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, slug: string, ...rest: [string?, { sourceId?: string }?]) {
      if (slug === 'notes/fails-once') throw new Error('simulated interruption');
      return originalGetRawData.call(this, slug, ...rest);
    } as typeof originalGetRawData;
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    PGLiteEngine.prototype.getRawData = originalGetRawData;
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).completed_slugs.sort()).toEqual(['notes/deleted', 'notes/edited', 'notes/kept']);
    output.length = 0;
  }

  async function onTarget<T>(use: (target: PGLiteEngine) => Promise<T>): Promise<T> {
    const target = new PGLiteEngine();
    await target.connect({ database_path: targetPath });
    try { return await use(target); } finally { await target.disconnect(); }
  }
  const targetSlugs = () => onTarget(async (target) => (await target.listAllPageRefs()).map((page) => page.slug).sort());

  test('a target that is gone is copied again in full', async () => {
    await interruptedRun();
    rmSync(join(root, 'target'), { recursive: true, force: true });
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    expect(await targetSlugs()).toEqual(['notes/deleted', 'notes/edited', 'notes/fails-once', 'notes/kept']);
    expect(existsSync(manifestPath)).toBe(false);
  }, 180_000);

  test('pages edited, retagged or deleted since the interruption arrive as they are now, and unchanged ones are not copied again', async () => {
    await interruptedRun();
    await source.putPage('notes/edited', note('second version'));
    await source.removeTag('notes/edited', 'old-tag');
    await source.addTag('notes/edited', 'new-tag');
    await source.softDeletePage('notes/deleted');
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    expect(output.join('\n')).toContain('Migrating 2 pages (3 total, 1 already done)');
    await onTarget(async (target) => {
      expect((await target.getPage('notes/edited'))?.compiled_truth).toBe('second version');
      expect(await target.getTags('notes/edited')).toEqual(['new-tag']);
      expect(await target.getPage('notes/deleted')).toBeNull();
      expect((await target.getPage('notes/kept'))?.compiled_truth).toBe('first notes/kept');
    });
  }, 180_000);

  test('a tag added since the interruption, with nothing else changed, arrives', async () => {
    await interruptedRun();
    await source.addTag('notes/kept', 'added-later');
    await source.addTimelineEntry('notes/edited', { date: '2026-01-02', source: 'test', summary: 'Added later', detail: '' });
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    await onTarget(async (target) => {
      expect(await target.getTags('notes/kept')).toEqual(['added-later']);
      expect((await target.getTimeline('notes/edited')).map((entry) => entry.summary)).toEqual(['Added later']);
    });
  }, 180_000);

  test('a manifest from an older version, which recorded only names, copies every page again', async () => {
    await interruptedRun();
    const { page_versions: _dropped, ...older } = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify(older));
    await source.putPage('notes/edited', note('second version'));
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    expect(await onTarget(async (target) => (await target.getPage('notes/edited'))?.compiled_truth)).toBe('second version');
  }, 180_000);

  test('another brain at the same path is refused and keeps its notes', async () => {
    await interruptedRun();
    rmSync(join(root, 'target'), { recursive: true, force: true });
    await onTarget(async (target) => { await target.initSchema(); await target.putPage('diary/other-brain', note('not from this migration')); });
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    expect(await targetSlugs()).toEqual(['diary/other-brain']);
  }, 180_000);

  test('a note written into the half-copied target is never removed: the run refuses and names it', async () => {
    await interruptedRun();
    await onTarget((target) => target.putPage('notes/written-there', note('only here')));
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    expect(output.join('\n')).toContain('notes/written-there');
    expect(await onTarget(async (target) => (await target.getPage('notes/written-there'))?.compiled_truth)).toBe('only here');
  }, 180_000);

  test('a page that appears on the source during the copy keeps the brain where it is; the next run brings it over', async () => {
    let added = false;
    PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, slug: string, ...rest: [string?, { sourceId?: string }?]) {
      if (!added) { added = true; await source.putPage('notes/late', note('written during the copy')); }
      return originalGetRawData.call(this, slug, ...rest);
    } as typeof originalGetRawData;
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    expect(output.join('\n')).toContain('notes/late');
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    expect(await targetSlugs()).toContain('notes/late');
  }, 180_000);

  test('settings the source changed or dropped since the interruption do not block the attachments', async () => {
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       SELECT source_id, slug, id, 'scan.pdf', 'notes/kept/scan.pdf', 'application/pdf', 10, 'sha256:synthetic', '{}'::jsonb FROM pages WHERE slug = 'notes/kept'`);
    await source.setConfig('visibility.example_changed', 'before');
    await source.setConfig('visibility.example_dropped', 'before');
    await interruptedRun();
    expect(await onTarget((target) => target.getConfig('visibility.example_changed'))).toBe('before');
    await source.setConfig('visibility.example_changed', 'after');
    await source.unsetConfig('visibility.example_dropped');
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    await onTarget(async (target) => {
      expect(await target.getConfig('visibility.example_changed')).toBe('after');
      expect(await target.getConfig('visibility.example_dropped')).toBeNull();
      expect(await target.executeRaw<{ storage_path: string; page_slug: string }>('SELECT f.storage_path, p.slug AS page_slug FROM files f JOIN pages p ON p.id = f.page_id')).toEqual([{ storage_path: 'notes/kept/scan.pdf', page_slug: 'notes/kept' }]);
    });
  }, 180_000);
});
