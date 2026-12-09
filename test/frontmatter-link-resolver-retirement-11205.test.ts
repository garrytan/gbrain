/**
 * #11205 (GST-5957): Frontmatter link resolver follows merged_into and superseded_by
 * redirect chains (with cycle and hop-limit guards) and refuses dead-end retired targets.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { extractFrontmatterLinks, makeResolver, type LinkExtractionPack } from '../src/core/link-extraction.ts';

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
    ['people/alice-example', ''],
    ['people/alice-old', 'merged_into: people/alice-example'],
  ];
  for (const [slug, extra] of defaultPages) {
    const type = slug.startsWith('people/') ? 'person' : 'concept';
    const title = slug === 'teams/dead-end-copy'
      ? 'Dead End'
      : slug === 'people/alice-example' || slug === 'people/alice-old'
        ? 'Alice Example'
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
});
