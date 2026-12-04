/**
 * BrainEngine parity: the graph reads a remote caller's operations reach, over the served wire: the pages no live link
 * touches (findOrphanPages: find_orphans and the orphan counts) and the walks along links (traverseGraph and
 * traversePathsDetailed: traverse_graph, which a remote caller reaches through traversePathsDetailed with direction both).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller: from an open, a private, a readers-only, another-source, a soft-deleted and a missing root; in each
 *    direction, depth and link type; in one source or across a list; with and without the privacy flag.
 *  - Regression: a served answer that differs from the in-process one (a hidden page named as an orphan or walked into, a
 *    link followed from or to a page the caller may not read, a node or edge of another source dropped or added, a layer cut
 *    in another order) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: links, collate-engine-sql and the served-remote links case call these members on the
 *    arm's own engine or no graph member at all; none calls them with a remote caller
 *    (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages and links are written with typed members (putPage, sealChunks, addLink, softDeletePage); the reads
 *    run inside withRemoteCaller with the options their production callers pass (src/commands/orphans.ts,
 *    src/core/ops/links.ts: excludePrivate, sourceId or sourceIds, mode, scopeInbound; depth, linkType, direction,
 *    frontierCap). Page ids are per arm and no answer carries one; the answers name pages by slug and source.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

/** The seeded entity brain plus pages of each kind that no link, or only a hidden link, touches, a second source and a deleted page. */
async function seedGraph(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const note = (slug: string, frontmatter: Record<string, unknown> = {}, sourceId?: string) =>
    engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.`, timeline: '', frontmatter }, sourceId ? { sourceId } : undefined);
  // Orphans: open, private, readers-only and another source; one page only a private page links to; one that a deleted page links to.
  await note('orph/open');
  await note('orph/zqprivmark', { visibility: 'private' });
  await note('orph/zqreadersmark', { readable_by: ['alice-example'] });
  await note('orph/second', {}, 'second');
  await note('orph/by-private');
  await note('orph/by-deleted');
  await note('orph/gone');
  // A chain across the sources: open -> mid -> far (second) -> farther (second), and a private branch off the open page.
  await note('chain/open');
  await note('chain/mid');
  await note('chain/far', {}, 'second');
  await note('chain/farther', {}, 'second');
  await note('chain/zqprivmark', { visibility: 'private' });
  await note('chain/zqreadersmark', { readable_by: ['alice-example'] });
  await note('chain/beyond-private');
  await note('chain/beyond-readers');
  await engine.addLink('chain/open', 'chain/mid', 'step one', 'cites', 'manual');
  await engine.addLink('chain/mid', 'chain/far', 'step two', 'mentions', 'markdown', undefined, undefined, { toSourceId: 'second' });
  await engine.addLink('chain/far', 'chain/farther', 'step three', 'cites', 'manual', undefined, undefined, { fromSourceId: 'second', toSourceId: 'second' });
  await engine.addLink('chain/open', 'chain/zqprivmark', 'to private', 'cites', 'manual');
  await engine.addLink('chain/zqprivmark', 'chain/beyond-private', 'past private', 'cites', 'manual');
  await engine.addLink('chain/open', 'chain/zqreadersmark', 'to readers', 'cites', 'manual');
  await engine.addLink('chain/zqreadersmark', 'chain/beyond-readers', 'past readers', 'cites', 'manual');
  await engine.addLink('chain/farther', 'chain/open', 'back to the start', 'cites', 'manual', undefined, undefined, { fromSourceId: 'second' });
  await engine.addLink('orph/zqprivmark', 'orph/by-private', 'private links out', 'cites', 'manual');
  await engine.addLink('orph/gone', 'orph/by-deleted', 'deleted links out', 'cites', 'manual');
  await engine.softDeletePage('orph/gone');
}

const nodeName = (n: { source_id: string; slug: string; depth: number; links: Array<{ to_slug: string; link_type: string }> }) =>
  `${n.source_id}:${n.slug}@${n.depth}[${n.links.map(l => `${l.to_slug}:${l.link_type}`).sort().join(',')}]`;

parityTest('a remote caller reads the orphan pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'softDeletePage', 'findOrphanPages'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedGraph(engine, backend);
  const view = async (as: As, opts?: Parameters<BrainEngine['findOrphanPages']>[0]) =>
    sorted((await as(() => engine.findOrphanPages(opts))).map(r => JSON.stringify([r.source_id ?? 'default', r.slug, r.title, r.domain, r.type ?? null, r.quarantined ?? false])));
  const read = async (as: As) => ({
    plain: await view(as),
    privacy: await view(as, { excludePrivate: true }),
    inbound: await view(as, { excludePrivate: true, mode: 'inbound' }),
    islanded: await view(as, { excludePrivate: true, mode: 'islanded' }),
    scoped: await view(as, { excludePrivate: true, sourceId: 'default' }),
    scopedSecond: await view(as, { excludePrivate: true, sourceId: 'second' }),
    scopedInbound: await view(as, { excludePrivate: true, sourceId: 'default', scopeInbound: true, mode: 'inbound' }),
    federated: await view(as, { excludePrivate: true, sourceIds: ['default', 'second'] }),
    federatedInbound: await view(as, { sourceIds: ['default', 'second'], mode: 'inbound' }),
    absent: await view(as, { excludePrivate: true, sourceId: 'absent' }),
    emptyList: await view(as, { excludePrivate: true, sourceIds: [] }),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const slugsOf = (rows: string[]) => rows.map(r => `${JSON.parse(r)[0]}:${JSON.parse(r)[1]}`);
  expect(slugsOf(answer.world.privacy)).toContain('default:orph/open');
  expect(slugsOf(answer.world.federated)).toContain('second:orph/second');
  expect(slugsOf(answer.world.privacy)).not.toContain('default:orph/gone');
  expect(JSON.stringify(answer.world.privacy)).not.toContain('orph/zqprivmark');
  return answer;
});

parityTest('a remote caller walks the graph from open, private, readers-only, other-source and missing roots as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'softDeletePage', 'traverseGraph', 'traversePathsDetailed'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedGraph(engine, backend);
  const roots = ['chain/open', 'chain/mid', 'chain/zqprivmark', 'chain/zqreadersmark', 'companies/acme', 'people/jane-doe', 'people/jane-zqprivmark', 'orph/gone', 'chain/nowhere'];
  const walk = async (as: As, slug: string) => ({
    nodes: sorted((await as(() => engine.traverseGraph(slug, 3, { excludePrivate: true }))).map(nodeName)),
    nodesPlain: sorted((await as(() => engine.traverseGraph(slug, 2))).map(nodeName)),
    nodesDefault: sorted((await as(() => engine.traverseGraph(slug, 4, { excludePrivate: true, sourceId: 'default' }))).map(nodeName)),
    nodesFederated: sorted((await as(() => engine.traverseGraph(slug, 4, { excludePrivate: true, sourceIds: ['default', 'second'] }))).map(nodeName)),
    nodesCut: (await as(() => engine.traverseGraph(slug, 3, { excludePrivate: true, frontierCap: 1 }))).length,
    // The edge order is part of the contract (depth, then slugs), so the lists keep it.
    out: await as(() => engine.traversePathsDetailed(slug, { depth: 3, direction: 'out', excludePrivate: true })),
    in: await as(() => engine.traversePathsDetailed(slug, { depth: 3, direction: 'in', excludePrivate: true })),
    both: await as(() => engine.traversePathsDetailed(slug, { depth: 2, direction: 'both', excludePrivate: true })),
    bothPlain: await as(() => engine.traversePathsDetailed(slug, { depth: 2, direction: 'both' })),
    typed: await as(() => engine.traversePathsDetailed(slug, { depth: 3, direction: 'both', linkType: 'cites', excludePrivate: true })),
    typedNone: await as(() => engine.traversePathsDetailed(slug, { depth: 3, linkType: 'no-such-type', excludePrivate: true })),
    scoped: await as(() => engine.traversePathsDetailed(slug, { depth: 4, direction: 'both', sourceId: 'default', excludePrivate: true })),
    federated: await as(() => engine.traversePathsDetailed(slug, { depth: 4, direction: 'both', sourceIds: ['default', 'second'], excludePrivate: true })),
    secondOnly: await as(() => engine.traversePathsDetailed(slug, { depth: 4, direction: 'both', sourceIds: ['second'], excludePrivate: true })),
    shallow: await as(() => engine.traversePathsDetailed(slug, { depth: 1, excludePrivate: true })),
  });
  const read = async (as: As) => {
    const out: Record<string, unknown> = {};
    for (const slug of roots) out[slug] = await walk(as, slug);
    return out;
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const world = answer.world as Record<string, Awaited<ReturnType<typeof walk>>>;
  expect(world['chain/open']!.nodes.map(n => n.split('@')[0])).toContain('default:chain/mid');
  expect(world['chain/open']!.federated.paths.map(p => `${p.from_slug}>${p.to_slug}`)).toContain('chain/far>chain/farther');
  expect(world['chain/open']!.federated.truncated).toBe(false);
  expect(JSON.stringify(world['chain/open']!.both)).not.toContain('zqprivmark');
  return answer;
});
