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
import { loadLinkPageMetadata, makeIndexedLinkResolver, reconcileSourceLinks } from '../src/core/link-reconciliation.ts';
import { runBackfillAttended } from '../src/core/repair/backfill-attended.ts';
import { extractLinksFromFile } from '../src/commands/extract.ts';
import { indexMarkdownTree, loadFsPageTypesWithRetirement, withEndpointPageTypes } from '../src/commands/extract-tree.ts';
import { resolveLiveSlugsBatch } from '../src/core/entities/resolve.ts';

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

  test('Pass-3 #1: targetless retired attendee does not halt reconcileSourceLinks for the source', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-f1', 'src-f1', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/retired-solo', '---\ntype: person\ntitle: Retired Solo\ncanonical: false\n---\n\nRetired.\n', { noEmbed: true, sourceId: 'src-f1' });
    await importFromContent(engine, 'people/active-bob', '---\ntype: person\ntitle: Active Bob\n---\n\nActive.\n', { noEmbed: true, sourceId: 'src-f1' });
    await importFromContent(engine, 'meetings/a-retired-att', '---\ntype: meeting\ntitle: M1\nattendees:\n  - people/retired-solo\n---\n\nNotes.\n', { noEmbed: true, sourceId: 'src-f1' });
    await importFromContent(engine, 'meetings/z-live-att', '---\ntype: meeting\ntitle: M2\nattendees:\n  - people/active-bob\n---\n\nNotes.\n', { noEmbed: true, sourceId: 'src-f1' });

    const pack: LinkExtractionPack = {
      link_types: [{ name: 'attended', inference: { page_type: 'meeting', target_type: 'person' } }],
      frontmatter_links: [{ fields: ['attendees'], link_type: 'attended', page_type: 'meeting' }],
    };
    const res = await reconcileSourceLinks(engine, 'src-f1', { pack });
    expect(res.ok).toBe(true);
    expect(res.complete).toBe(true);
    expect(res.failures).toEqual([]);
    const rows = await engine.executeRaw<{ from_slug: string; to_slug: string }>(
      `SELECT pf.slug AS from_slug, pt.slug AS to_slug
       FROM links l JOIN pages pf ON pf.id = l.from_page_id JOIN pages pt ON pt.id = l.to_page_id
       WHERE pt.source_id = 'src-f1' AND l.link_type = 'attended'
       ORDER BY pt.slug`,
    );
    expect(rows).toEqual([{ from_slug: 'people/active-bob', to_slug: 'meetings/z-live-att' }]);
  });

  test('Pass-3 #2 + sync-hook: FS extraction excludes YAML frontmatter from body scan and withEndpointPageTypes follows lazy redirects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-fs-fm-mask-'));
    try {
      mkdirSync(join(dir, 'teams'), { recursive: true });
      mkdirSync(join(dir, 'people'), { recursive: true });
      const oldPath = join(dir, 'teams/old.md');
      const livePath = join(dir, 'teams/live.md');
      const personPath = join(dir, 'people/carol.md');
      writeFileSync(oldPath, '---\ntype: concept\ntitle: Old\nmerged_into: teams/live\n---\n');
      writeFileSync(livePath, '---\ntype: concept\ntitle: Live\n---\n');
      const carolMd = '---\ntype: person\ntitle: Carol\nrelated:\n  - "[[teams/old]]"\n---\n\nPlain body without links.\n';
      writeFileSync(personPath, carolMd);
      const files = [
        { path: oldPath, relPath: 'teams/old.md' },
        { path: livePath, relPath: 'teams/live.md' },
        { path: personPath, relPath: 'people/carol.md' },
      ];
      const allSlugs = new Set(['teams/old', 'teams/live', 'people/carol']);
      const pageTypes = loadFsPageTypesWithRetirement(files, null);
      const fsLinks = await extractLinksFromFile(carolMd, 'people/carol.md', allSlugs, {
        includeFrontmatter: true,
        pageTypes,
      });
      // Must NOT emit a duplicate body mentions -> teams/old from scanning YAML frontmatter
      expect(fsLinks.map(l => [l.to_slug, l.link_type])).toEqual([['teams/live', 'related_to']]);

      // Lazy sync-hook lookup (withEndpointPageTypes) must resolve across hops too
      const tree = await indexMarkdownTree(dir);
      const lazyLinks = await withEndpointPageTypes(dir, tree, null, lazyTypes =>
        extractLinksFromFile(carolMd, 'people/carol.md', allSlugs, { includeFrontmatter: true, pageTypes: lazyTypes }),
      );
      expect(lazyLinks.map(l => [l.to_slug, l.link_type])).toEqual([['teams/live', 'related_to']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Pass-3 #3: reconcileSourceLinks pins traversed redirect hop revisions in expectedEndpoints', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-f3', 'src-f3', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/hop-a', '---\ntype: person\ntitle: Hop A\n---\n', { noEmbed: true, sourceId: 'src-f3' });
    await importFromContent(engine, 'people/hop-b', '---\ntype: person\ntitle: Hop B\n---\n', { noEmbed: true, sourceId: 'src-f3' });
    await importFromContent(engine, 'people/hop-old', '---\ntype: person\ntitle: Hop Old\nmerged_into: people/hop-a\n---\n', { noEmbed: true, sourceId: 'src-f3' });
    await importFromContent(engine, 'meetings/hop-m', '---\ntype: meeting\ntitle: Hop M\nattendees:\n  - people/hop-old\n---\n', { noEmbed: true, sourceId: 'src-f3' });

    const origReplace = engine.replaceDerivedLinks.bind(engine);
    let mutated = false;
    (engine as any).replaceDerivedLinks = async (origin: any, rows: any, opts: any) => {
      if (origin.slug === 'meetings/hop-m' && !mutated) {
        mutated = true;
        await importFromContent(engine, 'people/hop-old', '---\ntype: person\ntitle: Hop Old\nmerged_into: people/hop-b\n---\n', { noEmbed: true, sourceId: 'src-f3' });
      }
      return origReplace(origin, rows, opts);
    };
    try {
      const pack: LinkExtractionPack = {
        link_types: [{ name: 'attended', inference: { page_type: 'meeting', target_type: 'person' } }],
        frontmatter_links: [{ fields: ['attendees'], link_type: 'attended', page_type: 'meeting' }],
      };
      const res = await reconcileSourceLinks(engine, 'src-f3', { pack });
      // Must fail with conflict instead of committing stale edge to people/hop-a
      expect(res.ok).toBe(false);
      const rows = await engine.executeRaw<{ from_slug: string }>(
        `SELECT pf.slug AS from_slug FROM links l JOIN pages pf ON pf.id = l.from_page_id JOIN pages pt ON pt.id = l.to_page_id
         WHERE pt.source_id = 'src-f3' AND pt.slug = 'meetings/hop-m' AND l.link_type = 'attended'`,
      );
      expect(rows).toEqual([]);
    } finally {
      (engine as any).replaceDerivedLinks = origReplace;
    }
  });

  test('Pass-3 #4: live SQL resolveAttendance checks differently-named retired alias email evidence before name fallback', async () => {
    await importFromContent(engine, 'people/jordan-live', '---\ntype: person\ntitle: Jordan Live\n---\n', { noEmbed: true, sourceId: 'default' });
    await importFromContent(engine, 'people/jordan-legacy', '---\ntype: person\ntitle: J. Legacy\nemail: jordan@example.com\nmerged_into: people/jordan-live\n---\n', { noEmbed: true, sourceId: 'default' });

    const sqlResolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const indexed = makeIndexedLinkResolver(await loadLinkPageMetadata(engine), 'default');
    expect(await indexed.resolveAttendance!('Jordan Live <wrong@example.com>', 'people')).toBeNull();
    expect(await sqlResolver.resolveAttendance!('Jordan Live <wrong@example.com>', 'people')).toBeNull();
    expect(await sqlResolver.resolveAttendance!('Jordan Live <jordan@example.com>', 'people')).toBe('people/jordan-live');
  });

  test('Pass-3 #5: makeResolver and makeIndexedLinkResolver agree on ambiguous live + dead-end basename', async () => {
    await importFromContent(engine, 'projects/shared-tail', '---\ntype: concept\ntitle: Shared Tail Live\n---\n', { noEmbed: true, sourceId: 'default' });
    await importFromContent(engine, 'teams/shared-tail', '---\ntype: concept\ntitle: Shared Tail Retired\ncanonical: false\n---\n', { noEmbed: true, sourceId: 'default' });

    const sqlResolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const indexed = makeIndexedLinkResolver(await loadLinkPageMetadata(engine), 'default');
    const a = await sqlResolver.resolve('shared-tail', undefined, { globalBasename: true, selfSlug: 'teams/beta-live' });
    const b = await indexed.resolve('shared-tail', undefined, { globalBasename: true, selfSlug: 'teams/beta-live' });
    expect(a).toBeNull();
    expect(b).toBeNull();
  });

  test('Pass-3 #6: backfill-attended follows multi-hop redirect through non-person page and fences hops on apply', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-f6', 'src-f6', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    await importFromContent(engine, 'people/p-final', '---\ntype: person\ntitle: Final Person\n---\n', { noEmbed: true, sourceId: 'src-f6' });
    await importFromContent(engine, 'notes/bridge-hop', '---\ntype: note\ntitle: Bridge\nsuperseded_by: people/p-final\n---\n', { noEmbed: true, sourceId: 'src-f6' });
    await importFromContent(engine, 'people/p-start', '---\ntype: person\ntitle: Start Person\nmerged_into: notes/bridge-hop\n---\n', { noEmbed: true, sourceId: 'src-f6' });
    await importFromContent(engine, 'meetings/m-hop', '---\ntype: meeting\ntitle: Hop Meeting\nattendees:\n  - people/p-start\n---\n', { noEmbed: true, sourceId: 'src-f6' });

    // 1. Concurrent mutation of intermediate non-person hop before apply must block stale insert
    const origTx = engine.transaction.bind(engine);
    (engine as any).transaction = async (fn: any) => {
      delete (engine as any).transaction;
      await importFromContent(engine, 'notes/bridge-hop', '---\ntype: note\ntitle: Bridge\nsuperseded_by: people/other-missing\n---\n', { noEmbed: true, sourceId: 'src-f6' });
      return origTx(fn);
    };
    try {
      const blocked = await runBackfillAttended(engine, { sourceId: 'src-f6', apply: true });
      expect(blocked.edges_inserted).toBe(0);
    } finally {
      delete (engine as any).transaction;
    }

    // 2. Restore valid redirect and re-run: must resolve through non-person hop to people/p-final
    await importFromContent(engine, 'notes/bridge-hop', '---\ntype: note\ntitle: Bridge\nsuperseded_by: people/p-final\n---\n', { noEmbed: true, sourceId: 'src-f6' });
    const applied = await runBackfillAttended(engine, { sourceId: 'src-f6', apply: true });
    expect(applied.edges_inserted).toBe(1);
    const rows = await engine.executeRaw<{ from_slug: string; to_slug: string }>(
      `SELECT pf.slug AS from_slug, pt.slug AS to_slug
       FROM links l JOIN pages pf ON pf.id = l.from_page_id JOIN pages pt ON pt.id = l.to_page_id
       WHERE pt.source_id = 'src-f6' AND l.link_type = 'attended'`,
    );
    expect(rows).toEqual([{ from_slug: 'people/p-final', to_slug: 'meetings/m-hop' }]);
  });

  test('Pass-3 #9: resolveLiveSlugsBatch batches per hop (O(hops) queries, not O(N) per slug)', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ('src-f9', 'src-f9', NULL, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    );
    const slugs: string[] = [];
    for (let i = 0; i < 40; i++) {
      const s = `dir-${i}/index`;
      slugs.push(s);
      await engine.putPage(s, { type: 'note', title: `Index ${i}`, compiled_truth: 'body', timeline: '', frontmatter: {} }, { sourceId: 'src-f9' });
    }
    const origRaw = engine.executeRaw.bind(engine);
    let calls = 0;
    (engine as any).executeRaw = (...args: any[]) => { calls++; return (origRaw as any)(...args); };
    try {
      const resolved = await resolveLiveSlugsBatch(engine, 'src-f9', slugs);
      expect(resolved.length).toBe(40);
      expect(calls).toBeLessThanOrEqual(2);
    } finally {
      (engine as any).executeRaw = origRaw;
    }
  });
});
