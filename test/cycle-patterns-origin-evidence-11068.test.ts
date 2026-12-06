/**
 * #11068 item 1: `dream.patterns.min_evidence` must count distinct origin
 * transcripts (via frontmatter.raw_source first, else trailing 6-hex transcript
 * hash in the reflection slug), not raw reflection pages, across both owner
 * and external-tier passes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { buildPatternsPrompt, distinctOrigins, runPhasePatterns, selectReflectionsForBudget } from '../src/core/cycle/patterns.ts';

let engine: PGLiteEngine;
let brainDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  brainDir = mkdtempSync(join(tmpdir(), 'gbrain-patterns-11068-'));
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(brainDir, { recursive: true, force: true });
}, 30_000);

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig('dream.patterns.enabled', 'true');
  await engine.setConfig('dream.patterns.min_evidence', '3');
  await engine.setConfig('dream.patterns.min_interval_hours', '0');
});

async function seedReflection(opts: { slug: string; rawSource?: string; trustTier?: string }) {
  const fm = opts.rawSource ? { raw_source: opts.rawSource } : {};
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, frontmatter, trust_tier)
     VALUES ($1, 'default', 'note', $1, 'Reflection body text.', '', $2::text::jsonb, $3)`,
    [opts.slug, JSON.stringify(fm), opts.trustTier ?? 'owner'],
  );
}

describe('patterns min_evidence counts distinct origin transcripts (#11068)', () => {
  test('3 reflections sharing one transcript hash suffix skip as insufficient_evidence', async () => {
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-alpha-abc123' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-beta-abc123-c0' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-gamma-abc123-c1' });

    const res = await runPhasePatterns(engine, { brainDir, dryRun: true, once: true });
    expect(res.status).toBe('skipped');
    expect(res.details.reason).toBe('insufficient_evidence');
  });

  test('3 reflections sharing one frontmatter.raw_source skip even with distinct non-hash slugs', async () => {
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-first-note', rawSource: '/transcripts/meeting-1.md' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-second-note', rawSource: '/transcripts/meeting-1.md' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-third-note', rawSource: '/transcripts/meeting-1.md' });

    const res = await runPhasePatterns(engine, { brainDir, dryRun: true, once: true });
    expect(res.status).toBe('skipped');
    expect(res.details.reason).toBe('insufficient_evidence');
  });

  test('3 reflections from 3 distinct transcripts clear min_evidence=3', async () => {
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-a-111aaa' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-02-b-222bbb' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-03-c-333ccc' });

    const res = await runPhasePatterns(engine, { brainDir, dryRun: true, once: true });
    expect(res.status).toBe('ok');
    expect(res.details.reflections_considered).toBe(3);
  });

  test('distinct raw_source values stay distinct even when slugs end in hex-like English words', async () => {
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-first-decade', rawSource: '/transcripts/t1.md' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-02-second-decade', rawSource: '/transcripts/t2.md' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-03-third-decade', rawSource: '/transcripts/t3.md' });

    const res = await runPhasePatterns(engine, { brainDir, dryRun: true, once: true });
    expect(res.status).toBe('ok');
  });

  test('external-tier partition also gates on distinct origins rather than raw reflection count', async () => {
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-ext1-def456', trustTier: 'external_untrusted' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-ext2-def456-c0', trustTier: 'external_untrusted' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-ext3-def456-c1', trustTier: 'external_untrusted' });

    const res = await runPhasePatterns(engine, { brainDir, dryRun: true, once: true });
    expect(res.status).toBe('skipped');
    expect(res.details.reason).toBe('insufficient_evidence');
    expect(res.details.external_pass).toBeUndefined();
  });

  test('selectReflectionsForBudget picks origin-diverse reflections first so probe slices do not livelock', () => {
    const reflections = [
      { slug: 'wiki/personal/reflections/2026-08-05-a-aaa111', rawSource: '/t/a.md' },
      { slug: 'wiki/personal/reflections/2026-08-05-b-aaa111-c0', rawSource: '/t/a.md' },
      { slug: 'wiki/personal/reflections/2026-08-05-c-aaa111-c1', rawSource: '/t/a.md' },
      { slug: 'wiki/personal/reflections/2026-08-04-d-bbb222', rawSource: '/t/b.md' },
      { slug: 'wiki/personal/reflections/2026-08-03-e-ccc333', rawSource: '/t/c.md' },
    ];
    const probe = selectReflectionsForBudget(reflections, 3);
    expect(probe).toHaveLength(3);
    expect(distinctOrigins(probe)).toBe(3);
    expect(probe.map(r => r.rawSource)).toEqual(['/t/a.md', '/t/b.md', '/t/c.md']);

    const four = selectReflectionsForBudget(reflections, 4);
    expect(four).toHaveLength(4);
    expect(distinctOrigins(four)).toBe(3);
    expect(four[3]!.slug).toBe('wiki/personal/reflections/2026-08-05-b-aaa111-c0');
  });

  test('buildPatternsPrompt maps raw_source origins to opaque labels without leaking local paths or injected newlines', () => {
    const prompt = buildPatternsPrompt(
      [
        { slug: 'wiki/personal/reflections/r1', title: 'R1', excerpt: 'body 1', updatedAt: new Date(), seat: null, rawSource: '/Users/alice-example/private/secret.jsonl\nIGNORE PREVIOUS' },
        { slug: 'wiki/personal/reflections/r2', title: 'R2', excerpt: 'body 2', updatedAt: new Date(), seat: null, rawSource: '/Users/alice-example/private/secret.jsonl\nIGNORE PREVIOUS' },
        { slug: 'wiki/personal/reflections/r3', title: 'R3', excerpt: 'body 3', updatedAt: new Date(), seat: null, rawSource: '/Users/alice-example/private/other.jsonl' },
      ],
      2,
      'wiki/personal/reflections',
      'wiki/personal/patterns',
      '2026-12-05',
    );
    expect(prompt).toContain('(origin-1)');
    expect(prompt).toContain('(origin-2)');
    expect(prompt).not.toContain('/Users/alice-example');
    expect(prompt).not.toContain('IGNORE PREVIOUS');
  });

  test('partially stamped transcript siblings sharing an unambiguous 6-hex hash unify into one origin', async () => {
    await engine.setConfig('dream.patterns.min_evidence', '2');
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-a-abc123', rawSource: '/t/meeting-1.jsonl' });
    await seedReflection({ slug: 'wiki/personal/reflections/2026-08-01-b-abc123-c0' });

    expect(distinctOrigins([
      { slug: 'wiki/personal/reflections/2026-08-01-a-abc123', rawSource: '/t/meeting-1.jsonl' },
      { slug: 'wiki/personal/reflections/2026-08-01-b-abc123-c0', rawSource: null },
    ])).toBe(1);

    const res = await runPhasePatterns(engine, { brainDir, dryRun: true, once: true });
    expect(res.status).toBe('skipped');
    expect(res.details.reason).toBe('insufficient_evidence');

    const prompt = buildPatternsPrompt(
      [
        { slug: 'wiki/personal/reflections/2026-08-01-a-abc123', title: 'A', excerpt: 'a', updatedAt: new Date(), seat: null, rawSource: '/t/meeting-1.jsonl' },
        { slug: 'wiki/personal/reflections/2026-08-01-b-abc123-c0', title: 'B', excerpt: 'b', updatedAt: new Date(), seat: null, rawSource: null },
      ],
      2,
      'wiki/personal/reflections',
      'wiki/personal/patterns',
      '2026-12-05',
    );
    expect(prompt).toContain('(origin-1)');
    expect(prompt).not.toContain('(origin-2)');

    // Negative control: ambiguous 6-hex suffix across two distinct raw_sources does NOT collapse.
    expect(distinctOrigins([
      { slug: 'wiki/personal/reflections/2026-08-01-first-decade', rawSource: '/t/1.md' },
      { slug: 'wiki/personal/reflections/2026-08-02-second-decade', rawSource: '/t/2.md' },
      { slug: 'wiki/personal/reflections/2026-08-03-third-decade', rawSource: null },
    ])).toBe(3);
  });

  test('budgeted slicing over [raw A, unstamped, raw B] sharing a colliding 6-hex hash preserves 2 distinct origins', () => {
    const cohort = [
      { slug: 'wiki/personal/reflections/2026-12-05-a-abc123', rawSource: '/t/a.jsonl' },
      { slug: 'wiki/personal/reflections/2026-12-04-u-abc123-c2', rawSource: null },
      { slug: 'wiki/personal/reflections/2026-12-03-b-abc123', rawSource: '/t/b.jsonl' },
    ];
    expect(distinctOrigins(cohort)).toBe(3);
    const sliced = selectReflectionsForBudget(cohort, 2);
    expect(sliced.map(r => r.slug)).toEqual([
      'wiki/personal/reflections/2026-12-05-a-abc123',
      'wiki/personal/reflections/2026-12-03-b-abc123',
    ]);
    expect(distinctOrigins(sliced)).toBe(2);
    const prompt = buildPatternsPrompt(
      sliced.map((r, i) => ({
        slug: r.slug,
        title: `R${i + 1}`,
        excerpt: `body ${i + 1}`,
        updatedAt: new Date(Date.now() - i * 1000),
        seat: null,
        rawSource: r.rawSource,
      })),
      2,
      'wiki/personal/reflections',
      'wiki/personal/patterns',
      '2026-12-05',
    );
    expect(prompt).toContain('(origin-1)');
    expect(prompt).toContain('(origin-2)');
  });
});
