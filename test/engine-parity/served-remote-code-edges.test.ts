/**
 * BrainEngine parity: the code call graph a remote caller's code_callers and code_callees operations reach, over the
 * served wire: who calls a symbol (getCallersOf), what a symbol calls (getCalleesOf) and the edges that touch one chunk
 * (getEdgesByChunk, the two-pass retrieval expansion).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller: for symbols defined in an open, a private and a readers-only code page and in another source; resolved and
 *    unresolved edges; one source, every source and a missing source; the limit, the bare-name fallback, the chunk anchor, each
 *    direction and an edge type; and a symbol or chunk that does not exist.
 *  - Regression: a served answer that differs from the in-process one (an edge of another source added or dropped, a
 *    resolved edge turned into an unresolved one, a limit applied in another order, a bare name that no longer falls back, an
 *    edge of a private page shown to one arm only) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: code-eval-salience, refusal-swallow-health and repair-secret-spans call these members on
 *    the arm's own engine, and no served case calls them with a remote caller
 *    (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Code pages are written with putPage, upsertChunks and sealChunks, and edges with addCodeEdges; the reads run
 *    inside withRemoteCaller with the options code_callers and code_callees pass (limit, allSources, sourceId, bareFallback)
 *    and the options two-pass retrieval passes to getEdgesByChunk (direction, edgeType, limit). Chunk and edge ids are per
 *    arm and no answer carries one: an edge is named by the page and chunk index of its ends, its symbols and its type.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { CodeEdgeResult } from '../../src/core/types.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

parityTest('a remote caller reads callers, callees and the edges of a chunk as the in-process read does', {
  methods: ['putPage', 'upsertChunks', 'sealChunks', 'getChunks', 'addCodeEdges', 'getCallersOf', 'getCalleesOf', 'getEdgesByChunk'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'second');
  const labels = new Map<number, string>();
  const chunkIds = new Map<string, number>();
  const seed = async (slug: string, symbols: string[], frontmatter: Record<string, unknown> = {}, sourceId?: string) => {
    const opts = sourceId ? { sourceId } : undefined;
    await engine.putPage(slug, { type: 'code', page_kind: 'code', title: `${slug} (typescript)`, compiled_truth: symbols.map(s => `function ${s}() {}`).join('\n'), timeline: '', frontmatter } as never, opts);
    const inputs = symbols.map((s, i) => ({ chunk_index: i, chunk_text: `function ${s}() {}`, chunk_source: 'compiled_truth' as const,
      language: 'typescript', symbol_name: s.split('.').pop()!, symbol_type: 'function', symbol_name_qualified: s }));
    await engine.upsertChunks(slug, inputs, opts);
    await engine.sealChunks(slug, inputs, opts);
    for (const c of await engine.getChunks(slug, opts)) {
      const label = `${sourceId ?? 'default'}:${slug}#${c.chunk_index}`;
      labels.set(Number(c.id), label);
      chunkIds.set(label, Number(c.id));
    }
  };
  await seed('src/open-ts', ['app.run', 'app.main']);
  await seed('src/helper-ts', ['lib.helper', 'lib.util']);
  await seed('src/zqprivmark-ts', ['hidden.private'], { visibility: 'private' });
  await seed('src/zqreadersmark-ts', ['hidden.readers'], { readable_by: ['alice-example'] });
  await seed('src/other-ts', ['app.run', 'lib.helper'], {}, 'second');
  const id = (label: string) => chunkIds.get(label)!;
  const edge = (from: string, to: string | null, fromSymbol: string, toSymbol: string, edgeType: string, sourceId = 'default', metadata?: Record<string, unknown>) =>
    ({ from_chunk_id: id(from), to_chunk_id: to === null ? null : id(to), from_symbol_qualified: fromSymbol, to_symbol_qualified: toSymbol, edge_type: edgeType, source_id: sourceId,
      ...(metadata ? { edge_metadata: metadata } : {}) });
  await engine.addCodeEdges([
    edge('default:src/open-ts#0', 'default:src/helper-ts#0', 'app.run', 'lib.helper', 'calls'),
    edge('default:src/open-ts#0', null, 'app.run', 'external.fetch', 'calls'),
    edge('default:src/open-ts#1', 'default:src/open-ts#0', 'app.main', 'app.run', 'calls'),
    edge('default:src/open-ts#1', null, 'app.main', 'lib.helper', 'calls'),
    edge('default:src/open-ts#1', 'default:src/helper-ts#1', 'app.main', 'lib.util', 'imports'),
    edge('default:src/helper-ts#1', 'default:src/helper-ts#0', 'lib.util', 'lib.helper', 'calls'),
    edge('default:src/zqprivmark-ts#0', 'default:src/helper-ts#0', 'hidden.private', 'lib.helper', 'calls'),
    edge('default:src/open-ts#0', 'default:src/zqprivmark-ts#0', 'app.run', 'hidden.private', 'calls'),
    edge('default:src/zqreadersmark-ts#0', 'default:src/helper-ts#0', 'hidden.readers', 'lib.helper', 'calls'),
    edge('default:src/open-ts#1', 'default:src/zqreadersmark-ts#0', 'app.main', 'hidden.readers', 'calls'),
    edge('second:src/other-ts#0', 'second:src/other-ts#1', 'app.run', 'lib.helper', 'calls', 'second'),
    edge('second:src/other-ts#0', null, 'app.run', 'external.fetch', 'calls', 'second'),
    edge('second:src/other-ts#1', null, 'lib.helper', 'second.only', 'calls', 'second', { note: 'second source only' }),
  ] as never);
  const view = (rows: CodeEdgeResult[]) => sorted(rows.map(e => {
    const from = labels.get(Number(e.from_chunk_id)) ?? `?${e.from_chunk_id}`;
    const to = e.to_chunk_id == null ? 'null' : (labels.get(Number(e.to_chunk_id)) ?? `?${e.to_chunk_id}`);
    return `${from} -[${e.edge_type}]-> ${to} (${e.from_symbol_qualified} => ${e.to_symbol_qualified}) resolved=${e.resolved} source=${e.source_id ?? 'null'} meta=${JSON.stringify(e.edge_metadata ?? {})}`;
  }));
  const read = async (as: As) => {
    const callers: Record<string, unknown> = {};
    for (const symbol of ['lib.helper', 'app.run', 'hidden.private', 'hidden.readers', 'external.fetch', 'second.only', 'no.such.symbol', '']) {
      callers[symbol] = {
        all: view(await as(() => engine.getCallersOf(symbol, { allSources: true }))),
        // The default the operation passes: the caller's own source (the production caller always names one).
        scoped: view(await as(() => engine.getCallersOf(symbol, { sourceId: 'default' }))),
        second: view(await as(() => engine.getCallersOf(symbol, { sourceId: 'second' }))),
        absent: view(await as(() => engine.getCallersOf(symbol, { sourceId: 'absent' }))),
        limited: view(await as(() => engine.getCallersOf(symbol, { allSources: true, limit: 1 }))).length,
        plain: view(await as(() => engine.getCallersOf(symbol, { limit: 100 }))),
      };
    }
    const callees: Record<string, unknown> = {};
    for (const symbol of ['app.run', 'app.main', 'run', 'main', 'lib.helper', 'helper', 'hidden.private', 'hidden.readers', 'no.such.symbol']) {
      callees[symbol] = {
        all: view(await as(() => engine.getCalleesOf(symbol, { allSources: true, limit: 100, bareFallback: true }))),
        noFallback: view(await as(() => engine.getCalleesOf(symbol, { allSources: true, limit: 100 }))),
        scoped: view(await as(() => engine.getCalleesOf(symbol, { sourceId: 'default', limit: 100, bareFallback: true }))),
        second: view(await as(() => engine.getCalleesOf(symbol, { sourceId: 'second', limit: 100, bareFallback: true }))),
        limited: view(await as(() => engine.getCalleesOf(symbol, { allSources: true, limit: 1, bareFallback: true }))).length,
      };
    }
    const edges: Record<string, unknown> = {};
    for (const label of ['default:src/open-ts#0', 'default:src/open-ts#1', 'default:src/helper-ts#0', 'default:src/zqprivmark-ts#0', 'default:src/zqreadersmark-ts#0', 'second:src/other-ts#0', 'second:src/other-ts#1']) {
      const chunkId = id(label);
      edges[label] = {
        out: view(await as(() => engine.getEdgesByChunk(chunkId, { direction: 'out' }))),
        in: view(await as(() => engine.getEdgesByChunk(chunkId, { direction: 'in' }))),
        both: view(await as(() => engine.getEdgesByChunk(chunkId, { direction: 'both' }))),
        plain: view(await as(() => engine.getEdgesByChunk(chunkId))),
        imports: view(await as(() => engine.getEdgesByChunk(chunkId, { direction: 'both', edgeType: 'imports' }))),
        calls: view(await as(() => engine.getEdgesByChunk(chunkId, { direction: 'both', edgeType: 'calls', limit: 2 }))).length,
      };
    }
    return { callers, callees, edges, missingChunk: view(await as(() => engine.getEdgesByChunk(999_999, { direction: 'both' }))) };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const callersOfHelper = (answer.world.callers['lib.helper'] as { all: string[] }).all;
  expect(callersOfHelper.length).toBeGreaterThanOrEqual(3);
  expect((answer.world.callees['app.run'] as { scoped: string[] }).scoped.length).toBeGreaterThanOrEqual(2);
  expect((answer.world.callers['no.such.symbol'] as { all: string[] }).all).toEqual([]);
  expect((answer.world.edges['default:src/open-ts#0'] as { out: string[] }).out.length).toBeGreaterThanOrEqual(2);
  return answer;
});
