/**
 * C1 carry parity: the doc-to-code edges a Markdown import writes in a savepoint (import-file.ts importFromContent,
 * addCodeReferenceLinks), on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a page that cites a code path (`src/core/sync.ts:42`) gets a `documents` edge to the code page and a
 *    `documented_by` edge back, written in one statement inside a savepoint of the import transaction. When a store
 *    call inside that savepoint refuses, the savepoint rolls back alone: the page, its chunks, its tags and its other
 *    links commit, no write made inside the savepoint stays, and the import reports success. Every arm ends with the
 *    same rows.
 *  - Seam: a proxy over the engine that follows each transaction handle down; at savepoint depth the code-edge
 *    statement makes one typed link write through the savepoint handle, reads it back there, then throws the typed
 *    raw_sql refusal before the statement reaches the engine. The engines, the import and the savepoint are real. The injection count proves
 *    the refusal fired once on every arm.
 *  - Named limit (second test): with no injection, the SQL arms write both code edges. The Rust store does not serve
 *    raw SQL, the import's savepoint catch swallows the refusal, and the import reports success with neither edge: a
 *    Rust brain loses doc-to-code edges without a word. That test pins today's answer on each arm and the swallowed
 *    refusal, so a fix makes it fail.
 *  - Streamed path: c1-carry-code-ref-streamed.slow.test.ts runs the same savepoint through the streamed import.
 *  - Why existing coverage misses it: test/engine-sql-links-code-references.test.ts runs addCodeReferenceLinks on the
 *    SQL engines only, and no parity file imports a page that cites code.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { CODE, CONTENT, GUIDE, OTHER, fixture, refusingSavepoint } from './c1-carry-code-ref-fixture.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

/** Every row the import could have written, without engine-dependent ids and timestamps. */
async function endRows(engine: BrainEngine) {
  const page = await engine.getPage(GUIDE, { sourceId: 'default' });
  const temporal = { status: 'all' as const };
  const link = (l: { from_slug: string; to_slug: string; link_type: string; context: string; link_source?: string | null }) =>
    `${l.from_slug}->${l.to_slug}:${l.link_type}:${l.link_source ?? ''}:${l.context}`;
  return {
    page: page ? { slug: page.slug, type: page.type, title: page.title, compiled_truth: page.compiled_truth } : null,
    tags: (await engine.getTags(GUIDE, { sourceId: 'default' })).sort(),
    chunks: (await engine.getChunks(GUIDE, { sourceId: 'default' })).map(c => [c.chunk_index, c.chunk_source, c.chunk_text]),
    links: (await engine.getLinks(GUIDE, { temporal })).map(link).sort(),
    codeLinks: (await engine.getLinks(CODE, { temporal })).map(link).sort(),
    codeBacklinks: (await engine.getBacklinks(CODE, { temporal })).map(link).sort(),
  };
}

const IMPORTED = {
  page: { slug: GUIDE, type: 'guide', title: 'Amberline sync', compiled_truth: `The sync loop starts at src/core/sync.ts:42 and links to [[${OTHER}]].` },
  tags: ['amberline'],
};

parityTest('a refused store call inside the code-reference savepoint rolls back the savepoint alone; the rows end the same', {
  methods: ['putPage', 'addLink', 'transaction', 'getPage', 'getTags', 'getChunks', 'getLinks', 'getBacklinks'],
}, async (raw) => {
  await fixture(raw);
  const fired = { count: 0 };
  const result = await importFromContent(refusingSavepoint(raw, GUIDE, fired), GUIDE, CONTENT, { noEmbed: true });
  const rows = await endRows(raw);
  expect(fired.count).toBe(1);
  expect({ status: result.status, error: result.error ?? null }).toEqual({ status: 'imported', error: null });
  expect(rows.page).toEqual(IMPORTED.page);
  expect(rows.tags).toEqual(IMPORTED.tags);
  expect(rows.chunks.length).toBeGreaterThan(0);
  // Neither code edge, nor the link written inside the savepoint, stays.
  expect([...rows.links, ...rows.codeLinks, ...rows.codeBacklinks].filter(l => l.includes(CODE) || l.includes(':cites:'))).toEqual([]);
  return { status: result.status, chunks: result.chunks, rows };
});

/** The doc-to-code edges a plain import writes on the SQL arms. */
const CODE_EDGES = [
  `${GUIDE}->${CODE}:documents:markdown:cited at src/core/sync.ts:42`,
  `${CODE}->${GUIDE}:documented_by:markdown:src/core/sync.ts`,
];

/** The engine, recording each typed refusal a raw statement raised (on any transaction handle). */
function recordingRaw(engine: BrainEngine, refused: string[]): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      if (prop === 'transaction') {
        return (fn: (tx: BrainEngine) => unknown, ...rest: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, [(tx: BrainEngine) => fn(recordingRaw(tx, refused)), ...rest]);
      }
      return (...args: unknown[]) => {
        const out = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'executeRaw' || !(out instanceof Promise)) return out;
        return out.catch((error: { code?: unknown; message?: string }) => {
          if (error?.code === 'engine_capability_missing') refused.push(error.message ?? '');
          throw error;
        });
      };
    },
  });
}

test('named limit: a Rust import keeps the page but drops the doc-to-code edges, and no caller sees the refusal', async () => {
  const seen: Record<string, unknown> = {};
  for (const arm of arms()) {
    await resetArm(arm);
    await fixture(arm.engine);
    const refused: string[] = [];
    const result = await importFromContent(recordingRaw(arm.engine, refused), GUIDE, CONTENT, { noEmbed: true });
    const rows = await endRows(arm.engine);
    expect({ status: result.status, error: result.error ?? null }).toEqual({ status: 'imported', error: null });
    expect(rows.page).toEqual(IMPORTED.page);
    expect(rows.tags).toEqual(IMPORTED.tags);
    const codeEdges = [...rows.links, ...rows.codeLinks].filter(l => l.includes(CODE)).sort();
    seen[arm.backend] = { codeEdges, refused };
  }
  for (const [backend, got] of Object.entries(seen)) {
    expect({ backend, got }).toEqual({
      backend,
      got: backend === 'rust'
        ? { codeEdges: [], refused: ["This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran."] }
        : { codeEdges: [...CODE_EDGES].sort(), refused: [] },
    });
  }
});

test('the Rust arm compares the savepoint case', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-code-ref-savepoint.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
