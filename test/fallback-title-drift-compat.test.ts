/**
 * Regression tests for fallback-title compatibility across page-prepare drift checks,
 * reconcile/git-gap, company-brain verification, generation adapters, and repair/frontmatter
 * pageDamage after Unicode word-boundary + .mdx title inference.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { markdownItem, pageIdentityHash } from '../src/core/generations/adapters/page.ts';
import { inspectCompanyBrain } from '../src/core/company-brain/inspection.ts';
import { connectCompanyBrain } from '../src/core/company-brain/runtime.ts';
import { verifyCompanyBrain } from '../src/core/company-brain/verification.ts';
import { loadResolvedPackByName } from '../src/core/schema-pack/load-active.ts';
import {
  fileSnapshotDifference,
  frontmatterDriftWrite,
  labelEditFit,
  protectedLocalEdit,
  segmentedFileMatches,
} from '../src/core/persistence/page-prepare.ts';
import { compareInlineExportFile } from '../src/core/persistence/git-gap.ts';
import { readCanonicalFileText } from '../src/core/persistence/reconcile-state.ts';
import { importStreamedMarkdownFile } from '../src/core/page-body/streamed-import.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('fallback title upgrade compatibility — page-prepare, reconcile/git-gap, company-brain & repair/frontmatter', () => {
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

  test('fileSnapshotDifference accepts untouched pre-upgrade non-ASCII and legacy .mdx-suffixed slugs while detecting deleted explicit titles on accented filenames', async () => {
    const bodyText = 'Plain body without frontmatter title or H1.';
    const titleless = `---\ntype: note\n---\n\n${bodyText}\n`;

    const cyrillic = await seedPage('notes/привет-мир', 'привет мир', bodyText, { sourcePath: 'notes/привет-мир.md' });
    expect(await fileSnapshotDifference(engine, 'notes/привет-мир', titleless, cyrillic, 'notes/привет-мир.md')).toEqual([]);

    const legacyMdxSlug = await seedPage('notes/report.mdx', 'Report.Mdx', bodyText, { sourcePath: 'notes/report.mdx.md' });
    expect(await fileSnapshotDifference(engine, 'notes/report.mdx', titleless, legacyMdxSlug, 'notes/report.mdx.md')).toEqual([]);

    // GST-1601: inline accented filename whose explicit title matches source_path MUST detect title deletion as drift
    const accented = await seedPage('notes/resume', 'Résumé', bodyText, { sourcePath: 'notes/résumé.md' });
    expect(await fileSnapshotDifference(engine, 'notes/resume', titleless, accented, 'notes/résumé.md')).toContain('title');
    expect(await protectedLocalEdit(engine, 'notes/resume', titleless, accented)).toBe(true);
    const titleDeletedWithBodyEdit = `---\ntype: note\n---\n\n${bodyText} Edited.\n`;
    expect(await protectedLocalEdit(engine, 'notes/resume', titleDeletedWithBodyEdit, accented)).toBe(true);

    // Real title edits MUST still report title drift
    const addedH1 = `---\ntype: note\n---\n\n# Привет Мир\n\n${bodyText}\n`;
    expect(await fileSnapshotDifference(engine, 'notes/привет-мир', addedH1, cyrillic, 'notes/привет-мир.md')).toContain('title');

    const addedFmTitle = `---\ntype: note\ntitle: Привет Мир\n---\n\n${bodyText}\n`;
    expect(await fileSnapshotDifference(engine, 'notes/привет-мир', addedFmTitle, cyrillic, 'notes/привет-мир.md')).toContain('title');

    const custom = await seedPage('notes/custom-nonascii-привет', 'Custom Title', bodyText, { sourcePath: 'notes/custom-nonascii-привет.md' });
    expect(await fileSnapshotDifference(engine, 'notes/custom-nonascii-привет', titleless, custom, 'notes/custom-nonascii-привет.md')).toContain('title');
  });

  test('frontmatterDriftWrite splices title-preserving writes safely while refusing title-mutating writes and protectedLocalEdit upholds GST-1601', async () => {
    const slug = 'notes/øresund-drift';
    const snapshot = await seedPage(slug, 'øResund Drift', 'Stored body text.', {
      sourcePath: `${slug}.md`,
      frontmatter: { custom_key: 'old' },
    });

    const driftedFile = '---\ntype: note\ncustom_key: new\n---\n\nStored body text.\n';
    const incomingWithTitle = '---\ntype: note\ntitle: øResund Drift\ncustom_key: old\n---\n\nUpdated body text.\n';
    const splicedExplicit = await frontmatterDriftWrite(engine, slug, driftedFile, snapshot, incomingWithTitle);
    expect(splicedExplicit).not.toBeNull();
    expect(splicedExplicit!).toContain('custom_key: new');
    expect(splicedExplicit!).toContain('Updated body text.');

    // A titleless incoming write would mutate pages.title via importFromContent ('øResund Drift' -> 'Øresund Drift'), so splice must refuse
    const incomingTitleless = '---\ntype: note\ncustom_key: old\n---\n\nUpdated body text.\n';
    expect(await frontmatterDriftWrite(engine, slug, driftedFile, snapshot, incomingTitleless)).toBeNull();

    // If fileText carried an explicit body H1 matching the legacy title, stripping it must NOT splice
    const h1Snapshot = await seedPage('notes/øresund-h1', 'øResund H1', '# øResund H1\n\nStored body text.', {
      sourcePath: 'notes/øresund-h1.md',
      frontmatter: { custom_key: 'old' },
    });
    const h1DriftedFile = '---\ntype: note\ncustom_key: new\n---\n\n# øResund H1\n\nStored body text.\n';
    const strippedH1Incoming = '---\ntype: note\ntitle: øResund H1\ncustom_key: old\n---\n\nUpdated body without heading.\n';
    expect(await frontmatterDriftWrite(engine, 'notes/øresund-h1', h1DriftedFile, h1Snapshot, strippedH1Incoming)).toBeNull();

    // GST-1601: protectedLocalEdit MUST refuse adoption when importFromContent would change pages.title
    const untouchedFile = '---\ntype: note\ncustom_key: old\n---\n\nStored body text.\n';
    expect(await protectedLocalEdit(engine, slug, untouchedFile, snapshot)).toBe(true);

    const editedTitleFile = '---\ntype: note\ntitle: Øresund Drift\ncustom_key: old\n---\n\nStored body text.\n';
    expect(await protectedLocalEdit(engine, slug, editedTitleFile, snapshot)).toBe(true);

    const labeledExpected = '---\ntype: note\ntitle: øResund Drift\ncustom_key: old\nvisibility: private\n---\n\nStored body text.\n';
    const labeled = labelEditFit(slug, Buffer.from(untouchedFile, 'utf8'), labeledExpected, { set: { visibility: 'private' }, remove: [] }, snapshot);
    expect(typeof labeled).toBe('string');
  });

  test('reconcile, git-gap, and generation adapter match inline fallback-title contract including negative accented checks', async () => {
    const bodyText = 'Unchanged body text.';
    const titleless = `---\ntype: note\n---\n\n${bodyText}\n`;
    const cyrillic = await seedPage('notes/привет-рекон', 'привет рекон', bodyText, { sourcePath: 'notes/привет-рекон.md' });

    expect(compareInlineExportFile(Buffer.from(titleless, 'utf8'), 'notes/привет-рекон.md', { page: cyrillic.page, tags: cyrillic.tags })).toEqual({ state: 'equal' });
    expect(readCanonicalFileText({ importPath: 'notes/привет-рекон.md', snapshot: cyrillic }, 'notes/привет-рекон', titleless).title).toBe('привет рекон');

    // Negative check: accented filename whose explicit title was deleted MUST report /title drift in git-gap and reconcile
    const accented = await seedPage('notes/resume-reconcile', 'Résumé Reconcile', bodyText, { sourcePath: 'notes/résumé-reconcile.md' });
    expect(compareInlineExportFile(Buffer.from(titleless, 'utf8'), 'notes/résumé-reconcile.md', { page: accented.page, tags: accented.tags })).toEqual({ state: 'differs', paths: ['/title'] });
    expect(readCanonicalFileText({ importPath: 'notes/résumé-reconcile.md', snapshot: accented }, 'notes/resume-reconcile', titleless).title).toBe('Resume Reconcile');

    // Bare .mdx-suffixed slug parity with importFromContent (`${slug}.md`)
    const mdxSlug = 'docs/guide.mdx';
    const parsedWithExt = parseMarkdown(titleless, `${mdxSlug}.md`);
    expect(markdownItem(mdxSlug, titleless).identityHash).toBe(
      pageIdentityHash({
        type: parsedWithExt.type,
        title: parsedWithExt.title,
        compiled_truth: parsedWithExt.compiled_truth,
        timeline: parsedWithExt.timeline,
        frontmatter: parsedWithExt.frontmatter,
        tags: parsedWithExt.tags,
      }),
    );
  });

  test('verifyCompanyBrain accepts untouched pre-upgrade titleless non-ASCII pages without wedging VERIFY', async () => {
    const cbEngine = new PGLiteEngine();
    await cbEngine.connect({});
    await cbEngine.initSchema();
    try {
      await withEnv(env, async () => {
        const repoRoot = join(home, 'cb-legacy-nonascii');
        mkdirSync(join(repoRoot, 'notes'), { recursive: true });
        git(repoRoot, 'init', '-q');
        git(repoRoot, 'config', 'user.name', 'Example');
        git(repoRoot, 'config', 'user.email', 'example@example.invalid');
        writeFileSync(join(repoRoot, 'notes', 'øresund.md'), '---\ntype: note\n---\n\nUntouched legacy note.\n');
        writeFileSync(join(repoRoot, 'notes', 'other.md'), '---\ntype: note\ntitle: Other\n---\n\nOther note.\n');
        git(repoRoot, 'add', '-A');
        git(repoRoot, 'commit', '-qm', 'initial');

        const sourceId = 'cb-legacy-nonascii';
        const plan = await inspectCompanyBrain({ path: repoRoot, profile: 'company-brain' });
        expect(plan.ready).toBe(true);
        const connected = await connectCompanyBrain(cbEngine, {
          sourceId,
          brainId: 'test-brain',
          path: repoRoot,
          plan,
          remote: false,
          requestId: randomUUID(),
        });
        expect(connected.ok).toBe(true);

        // Simulate pre-upgrade stored fallback title on untouched titleless non-ASCII page
        await cbEngine.executeRaw("UPDATE pages SET title = $1 WHERE source_id = $2 AND slug = 'notes/øresund'", ['øResund', sourceId]);
        const pack = await loadResolvedPackByName('company-brain');
        const verified = await verifyCompanyBrain(cbEngine, sourceId, plan, pack);
        expect(verified.failures).toBe(0);
      });
    } finally {
      await cbEngine.disconnect();
    }
  });

  test('segmentedFileMatches exercises useSourcePath for accented and legacy .mdx segmented files while rejecting explicit or custom title mismatches', async () => {
    const segDir = join(home, 'seg-src');
    mkdirSync(join(segDir, 'notes'), { recursive: true });
    const bodyText = 'Segmented body line without heading.\n';

    // 1) Accented segmented file: streamed-import derives title from relativePath ('Ελλάδα Seg'), slug strips tone ('notes/ελλαδα-seg')
    const accentedRel = 'notes/ελλάδα-seg.md';
    const accentedAbs = join(segDir, accentedRel);
    writeFileSync(accentedAbs, bodyText, 'utf8');
    const accentedRes = await importStreamedMarkdownFile(engine, accentedAbs, accentedRel, { noEmbed: true, inferFrontmatter: false }, statSync(accentedAbs), {
      mode: 'segmented',
      segmented: true,
      maxInlineBytes: 0,
      maxBodyBytes: 1024 * 1024,
    } as never);
    expect(accentedRes.status).toBe('imported');
    const rawBytes = Buffer.from(bodyText, 'utf8');
    const freshSnapshot = (await engine.readPageSnapshot(accentedRes.slug, { sourceId: 'default', includeDeleted: true }))!;
    expect(freshSnapshot.page.title).toBe('Ελλάδα Seg');
    expect(await segmentedFileMatches(engine, accentedRes.slug, rawBytes, freshSnapshot, async () => accentedRel)).toBe(true);

    // Pre-upgrade legacy title on accented segmented file
    await engine.executeRaw("UPDATE pages SET title = $1 WHERE source_id = 'default' AND slug = $2", ['ελλάδα Seg', accentedRes.slug]);
    const legacySnapshot = (await engine.readPageSnapshot(accentedRes.slug, { sourceId: 'default', includeDeleted: true }))!;
    expect(await segmentedFileMatches(engine, accentedRes.slug, rawBytes, legacySnapshot, async () => accentedRel)).toBe(true);

    // Explicit title edit MUST reject
    const editedBytes = Buffer.from(`# Ελλαδα Seg\n\n${bodyText}`, 'utf8');
    expect(await segmentedFileMatches(engine, accentedRes.slug, editedBytes, legacySnapshot, async () => accentedRel)).toBe(false);

    // Custom title mismatch MUST reject
    await engine.executeRaw("UPDATE pages SET title = $1 WHERE source_id = 'default' AND slug = $2", ['Custom Segmented Title', accentedRes.slug]);
    const customSnapshot = (await engine.readPageSnapshot(accentedRes.slug, { sourceId: 'default', includeDeleted: true }))!;
    expect(await segmentedFileMatches(engine, accentedRes.slug, rawBytes, customSnapshot, async () => accentedRel)).toBe(false);

    // 2) Legacy .mdx segmented file ('Foo Bar.Mdx' stored before .mdx stripping)
    const mdxRel = 'notes/foo-bar-seg.mdx';
    const mdxAbs = join(segDir, mdxRel);
    writeFileSync(mdxAbs, bodyText, 'utf8');
    const mdxRes = await importStreamedMarkdownFile(engine, mdxAbs, mdxRel, { noEmbed: true, inferFrontmatter: false }, statSync(mdxAbs), {
      mode: 'segmented',
      segmented: true,
      maxInlineBytes: 0,
      maxBodyBytes: 1024 * 1024,
    } as never);
    expect(mdxRes.status).toBe('imported');
    await engine.executeRaw("UPDATE pages SET title = $1 WHERE source_id = 'default' AND slug = $2", ['Foo Bar Seg.Mdx', mdxRes.slug]);
    const mdxSnapshot = (await engine.readPageSnapshot(mdxRes.slug, { sourceId: 'default', includeDeleted: true }))!;
    expect(await segmentedFileMatches(engine, mdxRes.slug, rawBytes, mdxSnapshot, async () => mdxRel)).toBe(true);
  });

  test('repair frontmatter pageDamage flags mismatched slug fallback titles and skips healthy Unicode-slug or empty/body-title files', async () => {
    await withEnv(env, async () => {
      const root = join(home, 'repair-repo');
      mkdirSync(join(root, 'notes'), { recursive: true });
      git(root, 'init', '-q');
      git(root, 'config', 'user.name', 'Example');
      git(root, 'config', 'user.email', 'example@example.invalid');
      writeFileSync(join(root, 'notes', 'привет-мир.md'), '---\ntitle: Real Unicode Title\n---\n\nBody text.\n');
      writeFileSync(join(root, 'notes', 'привет-дом.md'), '---\ntitle: Real Legacy Title\n---\n\nBody text.\n');
      writeFileSync(join(root, 'notes', 'привет-тест.md'), '---\ntitle: Привет Тест\n---\n\nBody text.\n');
      writeFileSync(join(root, 'notes', 'привет-пусто.md'), '---\ntitle: ""\n---\n\nBody text.\n');
      writeFileSync(join(root, 'notes', 'привет-код.md'), '---\ntype: note\n---\n\n```yaml\ntitle: Code Sample\n```\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'seed');

      const sourceId = 'repair-fallback-title';
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`,
        [sourceId, root],
      );
      await seedPage('notes/привет-мир', 'Привет Мир', 'Body text.', { sourceId, sourcePath: 'notes/привет-мир.md' });
      await seedPage('notes/привет-дом', 'привет дом', 'Body text.', { sourceId, sourcePath: 'notes/привет-дом.md' });
      await seedPage('notes/привет-тест', 'Привет Тест', 'Body text.', { sourceId, sourcePath: 'notes/привет-тест.md' });
      await seedPage('notes/привет-пусто', 'Привет Пусто', 'Body text.', { sourceId, sourcePath: 'notes/привет-пусто.md' });
      await seedPage('notes/привет-код', 'привет код', '```yaml\ntitle: Code Sample\n```', { sourceId, sourcePath: 'notes/привет-код.md' });

      const scope = await resolveRepairScope(engine, sourceId);
      const runner = await repairRunner(engine, { apply: false, logger: { info() {}, warn() {}, error() {} } });
      const res = await runner.run('frontmatter', scope, { explicit: true, sourceFlag: sourceId, includeAmbiguous: true } as never) as {
        listing?: Array<{ item: string; detail?: string }>;
      };
      const byItem = new Map((res.listing ?? []).map(l => [l.item, l.detail ?? '']));
      expect(byItem.get(`${sourceId}:notes/привет-мир.md`)).toContain('title was derived from the slug');
      expect(byItem.get(`${sourceId}:notes/привет-дом.md`)).toContain('title was derived from the slug');
      expect(byItem.has(`${sourceId}:notes/привет-тест.md`)).toBe(false);
      expect(byItem.has(`${sourceId}:notes/привет-пусто.md`)).toBe(false);
      expect(byItem.has(`${sourceId}:notes/привет-код.md`)).toBe(false);
    });
  });
});
