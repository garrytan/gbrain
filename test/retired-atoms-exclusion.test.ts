/**
 * GST-4658 Item 1: exclude retired/staging underscore atom folders
 * (atoms/_culled/, atoms/_merged/, atoms/_review/, atoms/_extraction-*, and
 * nested underscore folders under atoms/) from default retrieval, gbrain find, lsd/brainstorm
 * far-bank sampling, and future sync/import walks — non-destructively, on both
 * git-backed and repo-less brains.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { DEFAULT_HARD_EXCLUDES, resolveHardExcludes } from '../src/core/search/source-boost.ts';
import { hiddenPrefixesFor, parseFindPattern } from '../src/core/page-find.ts';
import { fetchFar, _resetPrefixCacheForTests } from '../src/core/brainstorm/domain-bank.ts';
import { unsyncableReason, isPathPruned, isSyncable } from '../src/core/sync.ts';
import { planReconcileDeletes } from '../src/core/sync-reconcile.ts';
import { selectionEligible } from '../src/core/persistence/sync-pass-episode.ts';
import { checkHiddenBySearchPolicy } from '../src/commands/doctor/checks/calibration.ts';
import { absentRecordedFile } from '../src/core/persistence/detached-pages.ts';
import { buildRelationalArm } from '../src/core/search/relational-recall.ts';
import { collectSyncableFiles } from '../src/commands/import.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import type { ChunkInput } from '../src/core/types.ts';

let engine: PGLiteEngine;

function makeCtx(remote = false): OperationContext {
  return {
    engine,
    config: {} as never,
    logger: { info() {}, warn() {}, error() {} } as never,
    dryRun: false,
    remote,
    sourceId: 'default',
    ...(remote ? { sourceId: undefined, auth: { token: 't', clientId: 'c1', scopes: ['read'], allowedSources: ['default'] } } : {}),
  } as unknown as OperationContext;
}

async function seedPage(
  slug: string,
  opts: { type?: string; title?: string; body?: string; withChunk?: boolean } = {},
): Promise<void> {
  const body = opts.body ?? `Content for ${slug}`;
  await engine.putPage(slug, {
    type: opts.type ?? 'atom',
    title: opts.title ?? slug,
    compiled_truth: body,
    timeline: '',
    frontmatter: { visibility: 'world' },
  });
  if (opts.withChunk !== false) {
    const chunk: ChunkInput = {
      chunk_index: 0,
      chunk_text: body,
      chunk_source: 'compiled_truth',
      token_count: 8,
    };
    await installFixtureChunks(engine, slug, [chunk]);
  }
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  _resetPrefixCacheForTests();
  await resetPgliteState(engine);
});

describe('retired/staging underscore atom exclusion (GST-4658)', () => {
  test('DEFAULT_HARD_EXCLUDES includes atoms/_ and supports opt-back-in', () => {
    expect(DEFAULT_HARD_EXCLUDES).toContain('atoms/_');
    expect(resolveHardExcludes()).toContain('atoms/_');
    expect(resolveHardExcludes(undefined, ['atoms/_'])).not.toContain('atoms/_');
  });

  test('find_pages hides direct and nested retired/staging atom paths by default on local and remote, reveals on explicit target, and keeps getPage non-destructive', async () => {
    await seedPage('atoms/active-signal', { title: 'Active Signal' });
    await seedPage('atoms/my_active_signal', { title: 'Underscore Inside Segment Signal' });
    await seedPage('atoms/2026-04-01/real-atom', { title: 'Nested Active Signal' });
    await seedPage('atoms/_culled/2026-04-01/dropped-signal', { title: 'Culled Signal' });
    await seedPage('atoms/_merged/2026-04-01/absorbed-signal', { title: 'Merged Signal' });
    await seedPage('atoms/_review/2026-04-01/staging-signal', { title: 'Review Signal' });
    await seedPage('atoms/_extraction-2026-04-01', { title: 'Extraction Index Stub' });
    await seedPage('atoms/2026-04-01/_culled/nested-dropped', { title: 'Nested Culled Signal' });
    await seedPage('people/_draft-person', { type: 'person', title: 'Draft Person Outside Atoms' });

    const findOp = operationsByName.find_pages!;
    for (const remote of [false, true]) {
      const atomFind = await findOp.handler(makeCtx(remote), { pattern: 'atoms/*', types: ['atom'] }) as { pages: Array<{ slug: string }> };
      expect(atomFind.pages.map(p => p.slug).sort()).toEqual([
        'atoms/2026-04-01/real-atom',
        'atoms/active-signal',
        'atoms/my_active_signal',
      ]);

      const nameFind = await findOp.handler(makeCtx(remote), { pattern: 'Signal' }) as { pages: Array<{ slug: string }> };
      expect(nameFind.pages.map(p => p.slug).sort()).toEqual([
        'atoms/2026-04-01/real-atom',
        'atoms/active-signal',
        'atoms/my_active_signal',
      ]);

      // Outside atoms/, underscore-prefixed slugs are untouched
      const peopleFind = await findOp.handler(makeCtx(remote), { pattern: 'people/*' }) as { pages: Array<{ slug: string }> };
      expect(peopleFind.pages.map(p => p.slug)).toEqual(['people/_draft-person']);
    }

    // Explicit target reveals retired/staging atoms
    const explicitCulled = await findOp.handler(makeCtx(false), { pattern: 'atoms/_culled/*' }) as { pages: Array<{ slug: string }> };
    expect(explicitCulled.pages.map(p => p.slug)).toEqual(['atoms/_culled/2026-04-01/dropped-signal']);

    const explicitNested = await findOp.handler(makeCtx(false), { pattern: 'atoms/2026-04-01/_culled/*' }) as { pages: Array<{ slug: string }> };
    expect(explicitNested.pages.map(p => p.slug)).toEqual(['atoms/2026-04-01/_culled/nested-dropped']);

    // Direct getPage remains non-destructive
    const direct = await engine.getPage('atoms/_culled/2026-04-01/dropped-signal');
    expect(direct?.slug).toBe('atoms/_culled/2026-04-01/dropped-signal');
  });

  test('default keyword search and search_exact exclude retired/staging atoms (direct + nested); include_slug_prefixes opts back in', async () => {
    await seedPage('atoms/live-quantum', { body: 'quantum widgets live production signal' });
    await seedPage('atoms/my_live_quantum', { body: 'quantum widgets live underscore segment signal' });
    await seedPage('atoms/_culled/2026-04-01/dropped', { body: 'quantum widgets culled duplicate note' });
    await seedPage('atoms/_merged/absorbed', { body: 'quantum widgets merged note' });
    await seedPage('atoms/_review/staging', { body: 'quantum widgets review staging note' });
    await seedPage('atoms/_extraction-2026-04-01', { body: 'quantum widgets extraction stub' });
    await seedPage('atoms/2026-04-01/_culled/nested', { body: 'quantum widgets nested culled note' });

    const defaultHits = await engine.searchKeyword('quantum widgets', { type: 'atom', limit: 20 });
    expect(defaultHits.map(r => r.slug).sort()).toEqual([
      'atoms/live-quantum',
      'atoms/my_live_quantum',
    ]);

    const optInHits = await engine.searchKeyword('quantum widgets', {
      type: 'atom',
      limit: 20,
      include_slug_prefixes: ['atoms/_'],
    });
    expect(optInHits.map(r => r.slug).sort()).toEqual([
      'atoms/2026-04-01/_culled/nested',
      'atoms/_culled/2026-04-01/dropped',
      'atoms/_extraction-2026-04-01',
      'atoms/_merged/absorbed',
      'atoms/_review/staging',
      'atoms/live-quantum',
      'atoms/my_live_quantum',
    ]);

    const exactOp = operationsByName.search_exact!;
    const exactRes = await exactOp.handler(makeCtx(false), { phrase: 'quantum widgets', types: ['atom'] }) as { matches: Array<{ slug: string }> };
    expect(exactRes.matches.map(m => m.slug).sort()).toEqual([
      'atoms/live-quantum',
      'atoms/my_live_quantum',
    ]);
  });

  test('lsd/brainstorm fetchFar excludes retired/staging underscore atom prefixes and fallback corpus samples even under staleBias', async () => {
    await seedPage('concepts/systems-thinking/feedback', { type: 'concept', body: 'Feedback loops in complex systems' });
    await seedPage('companies/acme-example/memo', { type: 'company', body: 'Acme company strategy memo' });
    await seedPage('atoms/2026-04-01/real-atom', { type: 'atom', body: 'Real atom note' });
    // Seed a nested retired atom inside the same 2-segment prefix atoms/2026-04-01
    await seedPage('atoms/2026-04-01/_culled/stale-stub', { type: 'atom', body: 'Nested culled stub' });
    // Seed 25 distinct retired/staging underscore atom prefixes with NULL last_retrieved_at
    await seedPage('atoms/_culled/2026-04-01/c1', { body: 'Culled atom 1' });
    await seedPage('atoms/_merged/2026-04-01/m1', { body: 'Merged atom 1' });
    await seedPage('atoms/_review/2026-04-01/r1', { body: 'Review atom 1' });
    for (let i = 1; i <= 25; i++) {
      await seedPage(`atoms/_extraction-2026-04-${String(i).padStart(2, '0')}`, { body: `Extraction stub ${i}` });
    }
    // Give the real atom a recent retrieval so staleBias would strongly prefer the NULL-retrieved nested _culled stub if not filtered
    await engine.executeRaw(`UPDATE pages SET last_retrieved_at = now() WHERE slug = 'atoms/2026-04-01/real-atom'`);

    // m = 12 forces BOTH prefix-stratified AND corpus-sample fallback to run
    const far = await fetchFar(engine, {
      m: 12,
      closeSet: [],
      questionEmbedding: null,
      staleBias: true,
    });
    const slugs = far.pages.map(p => p.slug).sort();
    expect(slugs).toEqual([
      'atoms/2026-04-01/real-atom',
      'companies/acme-example/memo',
      'concepts/systems-thinking/feedback',
    ]);
    expect(far.total_prefixes).toBe(3);
  });

  test('hiddenPrefixesFor keeps atoms/_ hidden on wildcard globs and reveals it on targeted leads', () => {
    const excluded = ['test/', 'attachments/', '.raw/', 'atoms/_'];
    expect(hiddenPrefixesFor(parseFindPattern('*_culled*'), excluded)).toContain('atoms/_');
    expect(hiddenPrefixesFor(parseFindPattern('atoms/*'), excluded)).toContain('atoms/_');
    expect(hiddenPrefixesFor(parseFindPattern('atoms/_culled/*'), excluded)).not.toContain('atoms/_');
    expect(hiddenPrefixesFor(parseFindPattern('atoms/2026-04-01/_culled/*'), excluded)).not.toContain('atoms/_');
  });

  test('sync classifier and non-git import walker prune retired/staging underscore atom paths as pruned-dir (waivable via includeHidden)', () => {
    const retiredPaths = [
      'atoms/_culled/2026-04-01/dropped.md',
      'atoms/_merged/absorbed.md',
      'atoms/_review/draft.md',
      'atoms/_extraction-2026-04-01.md',
      'atoms/2026-04-01/_culled/nested.md',
    ];
    for (const p of retiredPaths) {
      expect(isPathPruned(p)).toBe(true);
      expect(isSyncable(p)).toBe(false);
      expect(unsyncableReason(p)).toBe('pruned-dir');
    }

    // Active atoms and non-atom underscore files remain syncable
    for (const p of ['atoms/real-atom.md', 'atoms/my_atom.md', 'atoms/2026-04-01/good_atom.md', 'people/_draft.md']) {
      expect(isPathPruned(p)).toBe(false);
      expect(isSyncable(p)).toBe(true);
    }

    // Waivable via includeHidden
    expect(isPathPruned('atoms/_review/draft.md', ['atoms/_review/**'])).toBe(false);
    expect(isSyncable('atoms/_review/draft.md', { includeHidden: ['atoms/_review/**'] })).toBe(true);

    // Non-git filesystem walker agrees with git fast path
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-atoms-walk-'));
    try {
      mkdirSync(join(tmp, 'atoms', '_culled', '2026-04-01'), { recursive: true });
      mkdirSync(join(tmp, 'atoms', '_merged'), { recursive: true });
      mkdirSync(join(tmp, 'atoms', '_review'), { recursive: true });
      mkdirSync(join(tmp, 'atoms', '2026-04-01', '_culled'), { recursive: true });
      mkdirSync(join(tmp, 'people'), { recursive: true });
      writeFileSync(join(tmp, 'atoms', 'real-atom.md'), '# Real\n');
      writeFileSync(join(tmp, 'atoms', 'my_atom.md'), '# My Atom\n');
      writeFileSync(join(tmp, 'atoms', '_extraction-2026-04-01.md'), '# Stub\n');
      writeFileSync(join(tmp, 'atoms', '_culled', '2026-04-01', 'dropped.md'), '# Culled\n');
      writeFileSync(join(tmp, 'atoms', '_merged', 'absorbed.md'), '# Merged\n');
      writeFileSync(join(tmp, 'atoms', '_review', 'draft.md'), '# Review\n');
      writeFileSync(join(tmp, 'atoms', '2026-04-01', '_culled', 'nested.md'), '# Nested Culled\n');
      writeFileSync(join(tmp, 'people', '_draft.md'), '# Person Draft\n');

      const collected = collectSyncableFiles(tmp, { strategy: 'markdown', includeGitignored: true })
        .map(f => f.slice(tmp.length + 1).replace(/\\/g, '/'))
        .sort();
      expect(collected).toEqual([
        'atoms/my_atom.md',
        'atoms/real-atom.md',
        'people/_draft.md',
      ]);

      // includeHidden waives retired atom pruning in the non-git FS walker too
      const withReview = collectSyncableFiles(tmp, {
        strategy: 'markdown',
        includeGitignored: true,
        includeHidden: ['atoms/_review/**'],
      })
        .map(f => f.slice(tmp.length + 1).replace(/\\/g, '/'))
        .sort();
      expect(withReview).toEqual([
        'atoms/_review/draft.md',
        'atoms/my_atom.md',
        'atoms/real-atom.md',
        'people/_draft.md',
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Subpath-scoped git sources evaluate retired-atom pruning on scope-relative paths
    const scopeRel = (p: string) => (p.startsWith('notes/') ? p.slice('notes/'.length) : p);
    expect(isSyncable('notes/atoms/_culled/old.md', { scopeRel })).toBe(false);
    expect(unsyncableReason('notes/atoms/_culled/old.md', { scopeRel })).toBe('pruned-dir');
    expect(isSyncable('notes/atoms/real-atom.md', { scopeRel })).toBe(true);
  });

  test('lsd/brainstorm fetchFar never calls executeRaw when prefixListOverride is given (RustEngine + RLS parity)', async () => {
    await seedPage('atoms/live/signal-a', { title: 'Live Signal A' });
    await seedPage('atoms/live/_staging/draft-a', { title: 'Nested Staging A' });
    await seedPage('atoms/_culled/old-a', { title: 'Culled A' });
    await seedPage('wiki/biology/cell-a', { title: 'Cell A' });

    let rawCalled = false;
    const wrappedEngine = Object.create(engine) as PGLiteEngine;
    wrappedEngine.executeRaw = (async () => {
      rawCalled = true;
      throw new Error('engine_capability_missing: executeRaw');
    }) as PGLiteEngine['executeRaw'];

    const res = await fetchFar(wrappedEngine, {
      questionEmbedding: null,
      closeSet: [],
      m: 4,
      staleBias: true,
      prefixListOverride: ['atoms/live', 'atoms/_culled', 'wiki/biology'],
    });
    expect(rawCalled).toBe(false);
    const slugs = res.pages.map(p => p.slug);
    expect(slugs.some(s => s.includes('/_'))).toBe(false);
    expect(slugs).toContain('atoms/live/signal-a');
    expect(slugs).toContain('wiki/biology/cell-a');
  });

  test('scoped managed selectionEligible and scoped full-sync reconcile never import or soft-delete subpath atoms/_* pages', () => {
    const scope = 'brain';
    const eligible = selectionEligible(
      { exclude: [], includeHidden: [], strategy: 'markdown', srcSubpath: null, mode: 'committed' },
      scope,
      'source-root',
    );
    expect(eligible('brain/atoms/_culled/old.md')).toBe(false);
    expect(eligible('brain/atoms/topic/_staging/draft.md')).toBe(false);
    expect(eligible('brain/atoms/live.md')).toBe(true);

    // Scoped full-sync reconcile (git-root source_path values with scopeRel) spares retired-atom rows instead of soft-deleting them
    const scopeRel = (p: string) => (p.startsWith('brain/') ? p.slice('brain/'.length) : p);
    const plan = planReconcileDeletes(
      [
        { slug: 'brain/atoms/_culled/old', source_path: 'brain/atoms/_culled/old.md' },
        { slug: 'brain/atoms/live', source_path: 'brain/atoms/live.md' },
        { slug: 'brain/atoms/deleted-live', source_path: 'brain/atoms/deleted-live.md' },
      ],
      ['brain/atoms/live.md'],
      p => isSyncable(p, { scopeRel }),
    );
    expect(plan.staleSlugs).toEqual(['brain/atoms/deleted-live']);
    expect(plan.reconcilableCount).toBe(2);

    // Repo-relative sync.include_hidden waivers (e.g. 'brain/.decisions/**') keep working alongside scopeRel
    expect(isSyncable('brain/.decisions/001.md', { scopeRel, includeHidden: ['brain/.decisions/**'] })).toBe(true);
    expect(isSyncable('brain/.decisions/001.md', { scopeRel, includeHidden: ['.decisions/**'] })).toBe(true);
    expect(isSyncable('brain/.decisions/001.md', { scopeRel })).toBe(false);
  });

  test('checkHiddenBySearchPolicy counts direct and nested retired atoms and absentRecordedFile spares scoped atoms/_*', async () => {
    await seedPage('atoms/_culled/old');
    await seedPage('atoms/2026-04-01/_culled/nested');
    await seedPage('atoms/2026-04-01/real_atom');
    const check = await checkHiddenBySearchPolicy(engine);
    const counts = (check.details?.counts ?? {}) as Record<string, number>;
    expect(check.status).toBe('ok');
    expect(counts['atoms/_']).toBe(2);

    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-scoped-absent-'));
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    const scopeDir = join(tmp, 'brain');
    mkdirSync(scopeDir, { recursive: true });
    try {
      await engine.executeRaw(
        "INSERT INTO sources (id, name, local_path) VALUES ('scoped-absent', 'scoped-absent', $1) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path",
        [scopeDir],
      );
      await engine.putPage(
        'brain/atoms/_culled/old',
        { type: 'note', title: 'Culled', compiled_truth: 'Culled', timeline: '', source_path: 'brain/atoms/_culled/old.md' },
        { sourceId: 'scoped-absent' },
      );
      const absent = await absentRecordedFile(engine, 'scoped-absent', {
        slug: 'brain/atoms/_culled/old',
        source_path: 'brain/atoms/_culled/old.md',
      });
      expect(absent).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('relational recall excludes retired atoms without starving live neighbors and honors includeSlugPrefixes', async () => {
    await seedPage('companies/acme-example', { type: 'company', title: 'Acme Example' });
    await seedPage('people/alice-example', { type: 'person', title: 'Alice Example' });
    for (let i = 0; i < 10; i++) {
      const slug = `atoms/_culled/ret-${String(i).padStart(2, '0')}`;
      await seedPage(slug, { type: 'atom', title: `Retired ${i}` });
      await engine.addLink(slug, 'companies/acme-example', '', 'works_at', 'manual');
    }
    await engine.addLink('people/alice-example', 'companies/acme-example', '', 'works_at', 'manual');

    const live = await buildRelationalArm(engine, 'Who works at Acme Example?', { limit: 5 });
    expect(live.map(r => r.slug)).toEqual(['people/alice-example']);

    const included = await buildRelationalArm(engine, 'Who works at Acme Example?', {
      limit: 5,
      includeSlugPrefixes: ['atoms/_'],
    });
    expect(included.some(r => r.slug.startsWith('atoms/_culled/'))).toBe(true);
  });
});
