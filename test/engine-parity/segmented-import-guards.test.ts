/**
 * BrainEngine parity — the import guards and edge cleanup of part 5b-06: listOriginClaims, listGlobalPurgeWithdrawals
 * and clearCodeEdgesLeavingChunks.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: listOriginClaims answers the live pages of one source that record any asked origin spelling, other than
 *    the excluded page, in slug order (deleted pages and other sources never hold an origin). listGlobalPurgeWithdrawals
 *    answers a source's every-subject ('*') purges of the asked claim fingerprints as withdrawals, one per (visibility,
 *    fingerprint), world rows only when asked, in (visibility, fingerprint) order; a purge filed on one subject is not
 *    an every-subject purge. clearCodeEdgesLeavingChunks drops the edges leaving the named chunks from both edge tables
 *    and keeps the edges pointing at them, so a code import that installs a file's edges twice, or over edges a former
 *    version left, holds each extracted edge once and no stale one.
 *  - Regression: an engine that answers one of these differently lets two pages claim one file, shows a purged fact
 *    again on a segmented read or an import, or keeps a removed call site (or a duplicate) in the code graph.
 *  - Seam: none on the SQL arms. The Rust arm seeds the purge ledger through its store (its engine does not serve
 *    insertFactPurge yet), as page-purge-reads-direct.test.ts does. Ids and times are generated per arm, so observables
 *    map them to labels or to their shape.
 *  - Not covered on Rust: the overlay's fence-line normalization still runs one `executeRaw` statement, so the overlay
 *    case stops on the typed raw-SQL refusal there (logged in internal/docs/research/rust-engine/c1b-gaps.tsv).
 *  - Origin slugs sort alike in byte order and in a Postgres en_US collation, so the slug order compared is the same.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { installCodeChunkEdges, prepareCodeChunks } from '../../src/core/code-chunks.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { overlayCanonicalBodies } from '../../src/core/page-state/snapshot.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, setPageOrigin, type ParityBackend } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const REQ = 'a0000000-0000-4000-8000-0000000000b1';
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?(Z|[+-]\d\d:\d\d)$/;
const note = (title: string, body = `${title} body.`) =>
  ({ type: 'note', title, compiled_truth: body, timeline: '', frontmatter: {} }) as never;

async function originPages(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, 'acme-b');
  const ids: Record<string, number> = {};
  for (const [slug, path, sourceId] of [['notes/a', 'notes/a.md', 'default'], ['notes/b', 'a.md', 'default'], ['notes/c', 'c.md', 'default'],
    ['notes/gone', 'gone.md', 'default'], ['notes/a', 'notes/a.md', 'acme-b'], ['notes/d', 'notes/d.md', 'default']] as const) {
    const page = await engine.putPage(slug, note(slug), { sourceId });
    if (sourceId === 'default') ids[slug] = page.id;
    await setPageOrigin(engine, backend, slug, { sourceId, sourcePath: path });
    if (slug === 'notes/gone') await engine.softDeletePage(slug, { sourceId });
  }
  return ids;
}

/** Facts filed on notes/purged (every subject, both visibilities; one on a subject), then the page's fact purges. */
async function purgedFacts(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, 'acme-b');
  await engine.putPage('notes/purged', note('Purged'));
  let row = 0;
  const fenced = (fact: string, extra: Record<string, unknown> = {}, sourceId = 'default') =>
    engine.insertFacts([{ fact, entity_slug: null, kind: 'fact', visibility: 'world', source: 'fence', row_num: ++row,
      source_markdown_slug: 'notes/purged', ...extra }] as never, { source_id: sourceId });
  await fenced('The harbor ledger closed in winter');
  await fenced('The harbor keeps a private log', { visibility: 'private' });
  await fenced('Alice keeps the harbor keys', { entity_slug: 'people/alice-example' });
  const store = backend === 'rust' ? (engine as unknown as RustEngine).openStore('listGlobalPurgeWithdrawals').brain : engine;
  await engine.insertPageFactPurges('default', 'notes/purged', REQ, 'parity');
  // The every-subject purge of the private claim, filed again later on another request: the earlier time is the answer.
  await store.insertFactPurge({ sourceId: 'default', visibility: 'private', subject: '*', factHash: (await engine.computeFactFingerprints(['The harbor keeps a private log']))[0]!,
    requestId: 'a0000000-0000-4000-8000-0000000000b2', actor: 'parity', reason: 'page purge' });
  await store.insertFactPurge({ sourceId: 'acme-b', visibility: 'world', subject: '*', factHash: (await engine.computeFactFingerprints(['Only in acme-b']))[0]!,
    requestId: 'a0000000-0000-4000-8000-0000000000b3', actor: 'parity', reason: 'page purge' });
}

const CODE_V1 = `export function bar(n: number): number {\n  return n + 1;\n}\n\nexport function foo(n: number): number {\n  return bar(n) * 2;\n}\n`;

describe('engine parity: import guards and code edge cleanup', () => {
  parityTest('listOriginClaims lists the live holders of any asked spelling in one source, by slug, without the excluded page', {
    methods: ['listOriginClaims', 'putPage', 'softDeletePage'],
  }, async (engine, backend) => {
    const ids = await originPages(engine, backend);
    const holders = (spellings: string[], opts: { lockKeys: string[]; excludePageId?: number | null }, sourceId = 'default') =>
      engine.transaction(tx => tx.listOriginClaims(sourceId, spellings, opts));
    const out = {
      both: await holders(['a.md', 'notes/a.md'], { lockKeys: ['a.md', 'notes/a.md'] }),
      excluded: await holders(['a.md', 'notes/a.md'], { lockKeys: ['notes/a.md'], excludePageId: ids['notes/a']! }),
      excludedNull: await holders(['notes/a.md'], { lockKeys: [], excludePageId: null }),
      several: await holders(['c.md', 'notes/a.md', 'a.md', 'notes/d.md', 'gone.md'], { lockKeys: ['c.md'] }),
      otherSource: await holders(['notes/a.md'], { lockKeys: ['notes/a.md'] }, 'acme-b'),
      none: await holders(['notes/zz.md'], { lockKeys: ['notes/zz.md'] }),
      empty: await holders([], { lockKeys: [] }),
      outsideTransaction: await engine.listOriginClaims('default', ['c.md'], { lockKeys: ['c.md'] }),
    };
    expect(out.excluded.map(r => r.slug)).toEqual(['notes/b']);
    expect(out.several.map(r => r.slug)).toEqual(['notes/a', 'notes/b', 'notes/c', 'notes/d']);
    return out;
  });

  parityTest("listGlobalPurgeWithdrawals answers a source's every-subject purges of the asked fingerprints, world rows only when asked", {
    methods: ['listGlobalPurgeWithdrawals', 'insertFacts', 'insertPageFactPurges', 'computeFactFingerprints'],
  }, async (engine, backend) => {
    await purgedFacts(engine, backend);
    const claims = ['The harbor ledger closed in winter', 'The harbor keeps a private log', 'Alice keeps the harbor keys', 'Never purged', 'Only in acme-b'];
    const hashes = await engine.computeFactFingerprints(claims);
    const label = (hash: string) => claims[hashes.indexOf(hash)] ?? '<unknown-hash>';
    const read = async (sourceId: string, asked: string[], worldOnly: boolean) =>
      (await engine.listGlobalPurgeWithdrawals(sourceId, asked, worldOnly)).map(w => ({ ...w, fact_hash: label(w.fact_hash),
        withdrawn_at: typeof w.withdrawn_at === 'string' && ISO.test(w.withdrawn_at) }));
    const out = {
      all: await read('default', hashes, false),
      worldOnly: await read('default', hashes, true),
      oneAsked: await read('default', [hashes[1]!], false),
      otherSource: await read('acme-b', hashes, false),
      unknownSource: await read('no-such-source', hashes, false),
      empty: await read('default', [], false),
      inTransaction: (await engine.transaction(tx => tx.listGlobalPurgeWithdrawals('default', hashes, false))).length,
    };
    expect(out.all.map(w => [w.visibility, w.fact_hash, w.purged, w.withdrawn_at])).toEqual([
      ['private', 'The harbor keeps a private log', true, true], ['world', 'The harbor ledger closed in winter', true, true]]);
    return out;
  });

  parityTest("a fenced body read overlays a source's every-subject purges through listGlobalPurgeWithdrawals", {
    methods: ['listGlobalPurgeWithdrawals', 'executeRaw'],
  }, async (engine, backend) => {
    await purgedFacts(engine, backend);
    const fence = renderFactsTable(['The harbor ledger closed in winter', 'The harbor keeps a private log', 'Never purged'].map((claim, i) =>
      ({ rowNum: i + 1, claim, kind: 'fact', confidence: 1, visibility: i === 1 ? 'private' : 'world', notability: 'medium', active: true, context: '' }) as never));
    const body = `Incoming notes.\n\n${fence}\n`;
    const overlay = (worldOnly: boolean) => overlayCanonicalBodies(engine.executeRaw.bind(engine), body, '', [],
      { sourceId: 'default', marker: { count: 2, latest: null, world_only: worldOnly } },
      (sourceId, hashes, only) => engine.listGlobalPurgeWithdrawals(sourceId, hashes, only));
    const all = (await overlay(false)).compiled_truth;
    const world = (await overlay(true)).compiled_truth;
    const shows = (text: string) => ['The harbor ledger closed in winter', 'The harbor keeps a private log', 'Never purged'].map(c => text.includes(c));
    expect(shows(all)).toEqual([false, false, true]);
    return { all, world, shows: { all: shows(all), world: shows(world) } };
  });

  parityTest('clearCodeEdgesLeavingChunks drops the edges leaving the named chunks and keeps the edges pointing at them', {
    methods: ['clearCodeEdgesLeavingChunks', 'addCodeEdges', 'getEdgesByChunk', 'upsertChunks'],
  }, async (engine) => {
    await engine.putPage('code/a', note('A'));
    await engine.putPage('code/b', note('B'));
    await engine.upsertChunks('code/a', [{ chunk_index: 0, chunk_text: 'function a() {}', chunk_source: 'compiled_truth', symbol_name_qualified: 'a', start_line: 1, end_line: 1 },
      { chunk_index: 1, chunk_text: 'function a2() {}', chunk_source: 'compiled_truth', symbol_name_qualified: 'a2', start_line: 2, end_line: 2 }] as never);
    await engine.upsertChunks('code/b', [{ chunk_index: 0, chunk_text: 'function b() {}', chunk_source: 'compiled_truth', symbol_name_qualified: 'b', start_line: 1, end_line: 1 }] as never);
    const [a, a2] = (await engine.getChunks('code/a', { includeUnsealed: true })).map(c => c.id);
    const [b] = (await engine.getChunks('code/b', { includeUnsealed: true })).map(c => c.id);
    const name = new Map([[a!, 'a'], [a2!, 'a2'], [b!, 'b']]);
    await engine.addCodeEdges([
      { from_chunk_id: a!, to_chunk_id: b!, from_symbol_qualified: 'a', to_symbol_qualified: 'b', edge_type: 'calls', source_id: 'default' },
      { from_chunk_id: a!, from_symbol_qualified: 'a', to_symbol_qualified: 'lib.missing', edge_type: 'calls', source_id: 'default' },
      { from_chunk_id: b!, to_chunk_id: a!, from_symbol_qualified: 'b', to_symbol_qualified: 'a', edge_type: 'calls', source_id: 'default' },
      { from_chunk_id: a2!, from_symbol_qualified: 'a2', to_symbol_qualified: 'lib.other', edge_type: 'calls', source_id: 'default' },
    ]);
    const edges = async (id: number) => (await engine.getEdgesByChunk(id, { direction: 'both' }))
      .map(e => `${name.get(e.from_chunk_id)}->${e.to_chunk_id === null ? e.to_symbol_qualified : name.get(e.to_chunk_id)}:${e.resolved}`).sort();
    const before = { a: await edges(a!), b: await edges(b!), a2: await edges(a2!) };
    await engine.clearCodeEdgesLeavingChunks([]);
    const afterEmpty = { a: await edges(a!), a2: await edges(a2!) };
    await engine.transaction(tx => tx.clearCodeEdgesLeavingChunks([a!, 987654]));
    const after = { a: await edges(a!), b: await edges(b!), a2: await edges(a2!) };
    expect(after.a).toEqual(['b->a:true']);
    expect(afterEmpty).toEqual({ a: before.a, a2: before.a2 });
    return { before, after };
  });

  parityTest('a code import that installs a file\'s edges again holds each extracted edge once and drops the stale one', {
    methods: ['clearCodeEdgesLeavingChunks', 'addCodeEdges', 'getEdgesByChunk', 'getChunks', 'upsertChunks'],
  }, async (engine) => {
    const prepared = await prepareCodeChunks({ compiled_truth: CODE_V1 }, 'src/math.ts');
    expect(prepared.edges.length).toBeGreaterThan(0);
    await engine.putPage('code/math', { type: 'code', title: 'src/math.ts', compiled_truth: CODE_V1, timeline: '', frontmatter: {} } as never);
    await engine.upsertChunks('code/math', prepared.chunks);
    const stored = await engine.getChunks('code/math', { includeUnsealed: true });
    const name = new Map(stored.map(c => [c.id, c.symbol_name_qualified ?? `#${c.chunk_index}`]));
    const graph = async () => (await Promise.all(stored.map(c => engine.getEdgesByChunk(c.id, { direction: 'out' })))).flat()
      .map(e => `${name.get(e.from_chunk_id)}->${e.to_symbol_qualified}:${e.edge_type}`).sort();
    // A former version's call site that the file no longer has.
    await engine.addCodeEdges([{ from_chunk_id: stored[0]!.id, from_symbol_qualified: String(name.get(stored[0]!.id)), to_symbol_qualified: 'removed.call',
      edge_type: 'calls', source_id: 'default' }]);
    const stale = await graph();
    await installCodeChunkEdges(engine, 'code/math', 'default', prepared);
    const once = await graph();
    await installCodeChunkEdges(engine, 'code/math', 'default', prepared);
    const twice = await graph();
    expect(stale.some(e => e.includes('removed.call'))).toBe(true);
    expect(once.some(e => e.includes('removed.call'))).toBe(false);
    expect(twice).toEqual(once);
    expect(new Set(twice).size).toBe(twice.length);
    return { stale, once, twice };
  });
});
