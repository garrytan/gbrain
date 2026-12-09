/**
 * #11205 (GST-5957): Frontmatter link resolver follows merged_into and superseded_by
 * redirect chains (with cycle and hop-limit guards) and refuses dead-end retired targets.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { extractFrontmatterLinks, makeResolver, type LinkExtractionPack } from '../src/core/link-extraction.ts';
import { loadLinkPageMetadata, makeIndexedLinkResolver } from '../src/core/link-reconciliation.ts';
import { runBackfillAttended } from '../src/core/repair/backfill-attended.ts';
import { extractLinksFromFile } from '../src/commands/extract.ts';
import { loadFsPageTypesWithRetirement } from '../src/commands/extract-tree.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  const defaultPages: Array<[string, string]> = [
    ['teams/alpha', 'merged_into: teams/alpha-canonical'],
    ['teams/alpha-canonical', ''],
    ['teams/beta', 'superseded_by: "[[teams/beta-live|Beta]]"'],
    ['teams/beta-live', ''],
    ['teams/hop-1', 'merged_into: teams/hop-2'],
    ['teams/hop-2', 'superseded_by: teams/hop-3'],
    ['teams/hop-3', ''],
    ['teams/cycle-a', 'merged_into: teams/cycle-b'],
    ['teams/cycle-b', 'merged_into: teams/cycle-a'],
    ['teams/self-cycle', 'merged_into: teams/self-cycle'],
    ['teams/dead-end', 'merged_into: teams/does-not-exist'],
    ['teams/dead-end-copy', ''],
    ['teams/too-long-0', 'merged_into: teams/too-long-1'],
    ['teams/too-long-1', 'merged_into: teams/too-long-2'],
    ['teams/too-long-2', 'merged_into: teams/too-long-3'],
    ['teams/too-long-3', 'merged_into: teams/too-long-4'],
    ['teams/too-long-4', 'merged_into: teams/too-long-5'],
    ['teams/too-long-5', 'merged_into: teams/too-long-6'],
    ['teams/too-long-6', ''],
    ['teams/noncanonical-only', 'canonical: false'],
    ['teams/noncanonical-only-copy', ''],
    ['people/alice-example', ''],
    ['people/alice-old', 'merged_into: people/alice-example'],
    ['people/email-live', 'email: real@example.com'],
    ['people/email-alias', 'merged_into: people/email-live'],
    ['people/multi-a', ''],
    ['people/multi-a-old-1', 'merged_into: people/multi-a'],
    ['people/multi-a-old-2', 'merged_into: people/multi-a'],
    ['people/multi-a-old-3', 'merged_into: people/multi-a'],
    ['people/multi-a-old-4', 'merged_into: people/multi-a'],
    ['people/multi-b', ''],
  ];
  for (const [slug, extra] of defaultPages) {
    const type = slug.startsWith('people/') ? 'person' : 'concept';
    const title = slug === 'teams/dead-end-copy'
      ? 'Dead End'
      : slug === 'teams/noncanonical-only-copy'
        ? 'teams/noncanonical-only'
        : slug === 'people/alice-example' || slug === 'people/alice-old'
          ? 'Alice Example'
          : slug === 'people/email-live'
            ? 'Email Live'
            : slug === 'people/email-alias'
              ? 'Email Alias'
              : slug.startsWith('people/multi-')
                ? 'Sam Duplicate'
                : slug;
    await importFromContent(
      engine,
      slug,
      `---\ntype: ${type}\ntitle: ${title}\n${extra}\n---\n\nBody text.\n`,
      { noEmbed: true, sourceId: 'default' },
    );
  }

  await engine.executeRaw(
    "INSERT INTO sources (id, name, local_path, config) VALUES ('source-b', 'source-b', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
  );
  await importFromContent(
    engine,
    'teams/gamma',
    '---\ntype: concept\ntitle: Gamma\nmerged_into: teams/gamma-live\n---\n\nRetired.\n',
    { noEmbed: true, sourceId: 'source-b' },
  );
  await importFromContent(
    engine,
    'teams/gamma-live',
    '---\ntype: concept\ntitle: Gamma\n---\n\nLive.\n',
    { noEmbed: true, sourceId: 'source-b' },
  );
}, 120_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
}, 60_000);

describe('#11205 — frontmatter link resolver retirement redirect following', () => {
  test('bare name with dir hint follows merged_into to live page', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    expect(await resolver.resolve('Alpha', 'teams')).toBe('teams/alpha-canonical');
  });

  test('exact path-shaped slug follows superseded_by (including wikilink syntax)', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    expect(await resolver.resolve('teams/beta')).toBe('teams/beta-live');
  });

  test('multi-hop merged_into -> superseded_by chain resolves to final live page', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    expect(await resolver.resolve('teams/hop-1')).toBe('teams/hop-3');
    expect(await resolver.resolve('Hop 1', 'teams')).toBe('teams/hop-3');
  });

  test('live page resolves directly to itself', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    expect(await resolver.resolve('teams/alpha-canonical')).toBe('teams/alpha-canonical');
  });

  test('cycles, self-cycles, excessive chains, and dead-ends return null (never the retired page)', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    expect(await resolver.resolve('teams/cycle-a')).toBeNull();
    expect(await resolver.resolve('Cycle A', 'teams')).toBeNull();
    expect(await resolver.resolve('teams/self-cycle')).toBeNull();
    expect(await resolver.resolve('teams/dead-end')).toBeNull();
    expect(await resolver.resolve('Dead End', 'teams')).toBeNull();
    expect(await resolver.resolve('teams/too-long-0')).toBeNull();
  });

  test('resolveAttendance follows merged_into on retired person pages and collapses duplicates', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    expect(await resolver.resolveAttendance!('people/alice-old', 'people')).toBe('people/alice-example');
    expect(await resolver.resolveAttendance!('Alice Example', 'people')).toBe('people/alice-example');
  });

  test('follows redirect within the found page source when unscoped or source-qualified', async () => {
    const unscoped = makeResolver(engine, { mode: 'batch' });
    expect(await unscoped.resolve('Gamma', 'teams')).toBe('teams/gamma-live');
    expect(await unscoped.resolve('teams/gamma')).toBe('teams/gamma-live');
    expect(await unscoped.resolveQualified!('source-b', 'teams/gamma')).toBe('teams/gamma-live');
  });

  test('extractFrontmatterLinks emits link to live target when frontmatter names a retired page', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const pack: LinkExtractionPack = {
      link_types: [{ name: 'member_of', inference: { target_type: 'concept' } }],
      frontmatter_links: [{ fields: ['teams'], link_type: 'member_of', page_type: 'person' }],
      page_types: [{ name: 'concept', primitive: 'concept', path_prefixes: ['teams'], aliases: [], extractable: false, expert_routing: false }],
    };
    const res = await extractFrontmatterLinks(
      'people/alice-example',
      'person',
      { teams: ['Alpha'] },
      resolver,
      false,
      pack,
      () => 'concept',
    );
    expect(res.candidates).toEqual([
      expect.objectContaining({
        fromSlug: 'people/alice-example',
        targetSlug: 'teams/alpha-canonical',
        linkType: 'member_of',
        linkSource: 'frontmatter',
        originField: 'teams',
      }),
    ]);
  });

  test('target-less retired exact/dir-hint hit returns null and never fuzzy-matches sibling', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    expect(await resolver.resolve('teams/noncanonical-only')).toBeNull();
    expect(await resolver.resolve('noncanonical-only', 'teams')).toBeNull();
  });

  test('globalBasename never revives a dead-end or cyclic retired page while preserving raw basename matches for body links', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    // Raw basename lookup preserves authored slugs for body-link path-suffix checks
    expect(await resolver.resolveBasenameMatches!('alpha')).toEqual(['teams/alpha']);

    const pack: LinkExtractionPack = {
      link_types: [{ name: 'related_to', inference: { target_type: 'concept' } }],
      frontmatter_links: [{ fields: ['related'], link_type: 'related_to', page_type: 'concept' }],
    };
    const res = await extractFrontmatterLinks(
      'teams/beta-live',
      'concept',
      { related: ['[[dead-end]]', '[[cycle-a]]', '[[alpha]]'] },
      resolver,
      true,
      pack,
      () => 'concept',
    );
    expect(res.candidates.map(c => c.targetSlug)).toEqual(['teams/alpha-canonical']);
    expect(res.unresolved.map(u => u.name)).toEqual(['[[dead-end]]', '[[cycle-a]]']);
  });

  test('resolveAttendance checks uniqueness past 4 retired alias rows and verifies canonical email', async () => {
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    // 4 retired aliases of multi-a + 1 live multi-b => ambiguous, must NOT guess multi-a
    expect(await resolver.resolveAttendance!('Sam Duplicate', 'people')).toBeNull();

    // Alias has no email, canonical target has real@example.com => wrong email must be refused, matching email succeeds
    expect(await resolver.resolveAttendance!('Email Alias <wrong@example.com>', 'people')).toBeNull();
    expect(await resolver.resolveAttendance!('Email Alias <real@example.com>', 'people')).toBe('people/email-live');

    // Unique email hit among 50+ first-name prefix rows still resolves (truncation only blocks ambiguous/name-only branch)
    for (let i = 0; i < 55; i++) {
      await engine.putPage(`people/pat-prefix-${i}`, {
        type: 'person',
        title: `Pat Prefix${i}`,
        compiled_truth: 'profile',
        timeline: '',
        frontmatter: i === 7 ? { email: 'pat7@example.com' } : {},
      });
    }
    const resolver55 = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    expect(await resolver55.resolveAttendance!('Pat <pat7@example.com>', 'people')).toBe('people/pat-prefix-7');
  });

  test('indexed reconciliation, backfill-attended, and FS extraction agree on live canonical targets', async () => {
    // 1. makeIndexedLinkResolver (used by reconcileSourceLinks)
    const metadata = await loadLinkPageMetadata(engine);
    const indexed = makeIndexedLinkResolver(metadata, 'default');
    expect(await indexed.resolve('Alpha', 'teams')).toBe('teams/alpha-canonical');
    expect(await indexed.resolve('teams/beta')).toBe('teams/beta-live');
    expect(await indexed.resolve('teams/hop-1')).toBe('teams/hop-3');
    expect(await indexed.resolve('teams/dead-end')).toBeNull();
    expect(await indexed.resolve('teams/cycle-a')).toBeNull();
    expect(await indexed.resolveQualified!('source-b', 'teams/gamma')).toBe('teams/gamma-live');
    expect(await indexed.resolveAttendance!('people/alice-old', 'people')).toBe('people/alice-example');
    expect(await indexed.resolveAttendance!('Email Alias <wrong@example.com>', 'people')).toBeNull();
    expect(await indexed.resolveAttendance!('Email Alias <real@example.com>', 'people')).toBe('people/email-live');
    // Frontmatter globalBasename through indexed resolver also refuses dead-end retired pages
    const indexedFm = await extractFrontmatterLinks(
      'teams/beta-live',
      'concept',
      { related: ['[[dead-end]]', '[[alpha]]'] },
      indexed,
      true,
      {
        link_types: [{ name: 'related_to', inference: { target_type: 'concept' } }],
        frontmatter_links: [{ fields: ['related'], link_type: 'related_to', page_type: 'concept' }],
      },
      () => 'concept',
    );
    expect(indexedFm.candidates.map(c => c.targetSlug)).toEqual(['teams/alpha-canonical']);
    expect(indexedFm.unresolved.map(u => u.name)).toEqual(['[[dead-end]]']);

    // 2. repair backfill-attended resolves retired person alias to live canonical person
    await importFromContent(
      engine,
      'meetings/backfill-redirect-check',
      '---\ntype: meeting\ntitle: Redirect Check\nattendees:\n  - people/alice-old\n---\n\n## Attendees\n- people/alice-old\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await runBackfillAttended(engine, { sourceId: 'default', apply: true });
    const attRows = await engine.executeRaw<{ from_slug: string; to_slug: string }>(
      `SELECT pf.slug AS from_slug, pt.slug AS to_slug
       FROM links l
       JOIN pages pf ON pf.id = l.from_page_id
       JOIN pages pt ON pt.id = l.to_page_id
       WHERE l.link_type = 'attended' AND pt.slug = 'meetings/backfill-redirect-check'`,
    );
    expect(attRows).toEqual([{ from_slug: 'people/alice-example', to_slug: 'meetings/backfill-redirect-check' }]);

    // 3. FS extraction (extractLinksFromFile + loadFsPageTypesWithRetirement)
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-fs-retire-'));
    try {
      mkdirSync(join(dir, 'teams'), { recursive: true });
      mkdirSync(join(dir, 'people'), { recursive: true });
      const alphaPath = join(dir, 'teams/alpha.md');
      const alphaLivePath = join(dir, 'teams/alpha-canonical.md');
      const deadPath = join(dir, 'teams/dead-end.md');
      const alicePath = join(dir, 'people/alice-example.md');
      writeFileSync(alphaPath, '---\ntype: concept\ntitle: Alpha\nmerged_into: teams/alpha-canonical\n---\n');
      writeFileSync(alphaLivePath, '---\ntype: concept\ntitle: Alpha Canonical\n---\n');
      writeFileSync(deadPath, '---\ntype: concept\ntitle: Dead End\nmerged_into: teams/missing\n---\n');
      const aliceMd = '---\ntype: person\ntitle: Alice Example\nrelated:\n  - teams/alpha\n  - teams/dead-end\n---\n';
      writeFileSync(alicePath, aliceMd);
      const files = [
        { path: alphaPath, relPath: 'teams/alpha.md' },
        { path: alphaLivePath, relPath: 'teams/alpha-canonical.md' },
        { path: deadPath, relPath: 'teams/dead-end.md' },
        { path: alicePath, relPath: 'people/alice-example.md' },
      ];
      const allSlugs = new Set(['teams/alpha', 'teams/alpha-canonical', 'teams/dead-end', 'people/alice-example']);
      const pageTypes = loadFsPageTypesWithRetirement(files, null);
      const fsLinks = await extractLinksFromFile(aliceMd, 'people/alice-example.md', allSlugs, {
        includeFrontmatter: true,
        pageTypes,
      });
      expect(fsLinks.map(l => l.to_slug)).toEqual(['teams/alpha-canonical']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
