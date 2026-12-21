/**
 * Regression tests for fallback-title compatibility across page-prepare drift checks
 * and repair/frontmatter pageDamage after Unicode word-boundary + .mdx title inference.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  fileSnapshotDifference,
  frontmatterDriftWrite,
  labelEditFit,
  protectedLocalEdit,
  segmentedFileMatches,
} from '../src/core/persistence/page-prepare.ts';
import { importStreamedMarkdownFile } from '../src/core/page-body/streamed-import.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('fallback title upgrade compatibility — page-prepare & repair/frontmatter', () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-fallback-title-compat-'));
  const env = {
    GBRAIN_HOME: home,
    GBRAIN_SYNC_FAILURES_DIR: home,
    OPENAI_API_KEY: undefined,
    VOYAGE_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  };
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  async function seedPage(slug: string, title: string, compiledTruth: string, opts?: { sourcePath?: string; sourceId?: string; frontmatter?: Record<string, unknown> }) {
    const sourceId = opts?.sourceId ?? 'default';
    await engine.putPage(slug, {
      title,
      type: 'note',
      compiled_truth: compiledTruth,
      timeline: '',
      frontmatter: opts?.frontmatter ?? {},
      source_path: opts?.sourcePath ?? `${slug}.md`,
    }, { sourceId });
    return (await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true }))!;
  }

  test('fileSnapshotDifference accepts untouched pre-upgrade non-ASCII, .mdx, accented, and legacy .mdx-suffixed fallback titles', async () => {
    const bodyText = 'Plain body without frontmatter title or H1.';
    const titleless = `---\ntype: note\n---\n\n${bodyText}\n`;

    const cyrillic = await seedPage('notes/привет-мир', 'привет мир', bodyText, { sourcePath: 'notes/привет-мир.md' });
    expect(await fileSnapshotDifference(engine, 'notes/привет-мир', titleless, cyrillic, 'notes/привет-мир.md')).toEqual([]);

    const legacyMdxFile = await seedPage('wiki/foo-bar', 'Foo Bar.Mdx', bodyText, { sourcePath: 'wiki/foo-bar.mdx' });
    expect(await fileSnapshotDifference(engine, 'wiki/foo-bar', titleless, legacyMdxFile, 'wiki/foo-bar.mdx')).toEqual([]);

    const legacyMdxSlug = await seedPage('notes/report.mdx', 'Report.Mdx', bodyText, { sourcePath: 'notes/report.mdx.md' });
    expect(await fileSnapshotDifference(engine, 'notes/report.mdx', titleless, legacyMdxSlug, 'notes/report.mdx.md')).toEqual([]);

    const accented = await seedPage('notes/uber-cool', 'Über Cool', bodyText, { sourcePath: 'notes/über-cool.md' });
    expect(await fileSnapshotDifference(engine, 'notes/uber-cool', titleless, accented, 'notes/über-cool.md')).toEqual([]);

    // Real title edits MUST still report title drift
    const addedH1 = `---\ntype: note\n---\n\n# Привет Мир\n\n${bodyText}\n`;
    expect(await fileSnapshotDifference(engine, 'notes/привет-мир', addedH1, cyrillic, 'notes/привет-мир.md')).toContain('title');

    const addedFmTitle = `---\ntype: note\ntitle: Привет Мир\n---\n\n${bodyText}\n`;
    expect(await fileSnapshotDifference(engine, 'notes/привет-мир', addedFmTitle, cyrillic, 'notes/привет-мир.md')).toContain('title');

    const custom = await seedPage('notes/custom-nonascii-привет', 'Custom Title', bodyText, { sourcePath: 'notes/custom-nonascii-привет.md' });
    expect(await fileSnapshotDifference(engine, 'notes/custom-nonascii-привет', titleless, custom, 'notes/custom-nonascii-привет.md')).toContain('title');
  });

  test('frontmatterDriftWrite and protectedLocalEdit accept pre-upgrade titleless non-ASCII files and still refuse explicit title edits', async () => {
    const slug = 'notes/øresund-drift';
    const snapshot = await seedPage(slug, 'øResund Drift', 'Stored body text.', {
      sourcePath: `${slug}.md`,
      frontmatter: { custom_key: 'old' },
    });

    const driftedFile = '---\ntype: note\ncustom_key: new\n---\n\nStored body text.\n';
    const incomingContent = '---\ntype: note\ntitle: øResund Drift\ncustom_key: old\n---\n\nUpdated body text.\n';
    const spliced = await frontmatterDriftWrite(engine, slug, driftedFile, snapshot, incomingContent);
    expect(spliced).not.toBeNull();
    expect(spliced!).toContain('custom_key: new');
    expect(spliced!).toContain('Updated body text.');

    const untouchedFile = '---\ntype: note\ncustom_key: old\n---\n\nStored body text.\n';
    expect(await protectedLocalEdit(engine, slug, untouchedFile, snapshot)).toBe(false);

    const editedTitleFile = '---\ntype: note\ntitle: Øresund Drift\ncustom_key: old\n---\n\nStored body text.\n';
    expect(await protectedLocalEdit(engine, slug, editedTitleFile, snapshot)).toBe(true);

    const labeledExpected = '---\ntype: note\ntitle: øResund Drift\ncustom_key: old\nvisibility: private\n---\n\nStored body text.\n';
    const labeled = labelEditFit(slug, Buffer.from(untouchedFile, 'utf8'), labeledExpected, { set: { visibility: 'private' }, remove: [] }, snapshot);
    expect(typeof labeled).toBe('string');
  });

  test('segmentedFileMatches accepts untouched pre-upgrade titleless non-ASCII segmented pages and rejects explicit title edits', async () => {
    const slug = 'notes/ελλάδα-seg';
    const relPath = `${slug}.md`;
    const bodyText = 'Segmented body line without heading.\n';
    const segDir = join(home, 'seg-src');
    mkdirSync(join(segDir, 'notes'), { recursive: true });
    const absPath = join(segDir, relPath);
    writeFileSync(absPath, bodyText, 'utf8');
    const st = statSync(absPath);
    const res = await importStreamedMarkdownFile(engine, absPath, relPath, { noEmbed: true, inferFrontmatter: false }, st, {
      mode: 'segmented',
      segmented: true,
      maxInlineBytes: 0,
      maxBodyBytes: 1024 * 1024,
    } as never);
    expect(res.status).toBe('imported');
    const storedSlug = res.slug;
    await engine.executeRaw("UPDATE pages SET title = $1 WHERE source_id = 'default' AND slug = $2", ['ελλαδα Seg', storedSlug]);
    const snapshot = (await engine.readPageSnapshot(storedSlug, { sourceId: 'default', includeDeleted: true }))!;

    const rawBytes = Buffer.from(bodyText, 'utf8');
    expect(await segmentedFileMatches(engine, storedSlug, rawBytes, snapshot, async () => relPath)).toBe(true);

    const editedBytes = Buffer.from(`# Ελλαδα Seg\n\n${bodyText}`, 'utf8');
    expect(await segmentedFileMatches(engine, storedSlug, editedBytes, snapshot, async () => relPath)).toBe(false);
  });

  test('repair frontmatter pageDamage detects both Unicode-capitalized and legacy ASCII slug fallback titles', async () => {
    await withEnv(env, async () => {
      const root = join(home, 'repair-repo');
      mkdirSync(join(root, 'notes'), { recursive: true });
      git(root, 'init', '-q');
      git(root, 'config', 'user.name', 'Example');
      git(root, 'config', 'user.email', 'example@example.invalid');
      writeFileSync(join(root, 'notes', 'привет-мир.md'), '---\ntitle: Real Unicode Title\n---\n\nBody text.\n');
      writeFileSync(join(root, 'notes', 'привет-дом.md'), '---\ntitle: Real Legacy Title\n---\n\nBody text.\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'seed');

      const sourceId = 'repair-fallback-title';
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`,
        [sourceId, root],
      );
      await seedPage('notes/привет-мир', 'Привет Мир', 'Body text.', { sourceId, sourcePath: 'notes/привет-мир.md' });
      await seedPage('notes/привет-дом', 'привет дом', 'Body text.', { sourceId, sourcePath: 'notes/привет-дом.md' });

      const scope = await resolveRepairScope(engine, sourceId);
      const runner = await repairRunner(engine, { apply: false, logger: { info() {}, warn() {}, error() {} } });
      const res = await runner.run('frontmatter', scope, { explicit: true, sourceFlag: sourceId, includeAmbiguous: true } as never) as {
        listing?: Array<{ item: string; detail?: string }>;
      };
      const byItem = new Map((res.listing ?? []).map(l => [l.item, l.detail ?? '']));
      expect(byItem.get(`${sourceId}:notes/привет-мир.md`)).toContain('title was derived from the slug');
      expect(byItem.get(`${sourceId}:notes/привет-дом.md`)).toContain('title was derived from the slug');
    });
  });
});
