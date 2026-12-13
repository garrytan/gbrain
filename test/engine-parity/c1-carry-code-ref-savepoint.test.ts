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
 *  - Plain import (second case): with no injection, every arm writes both code edges, and no store call refuses. The
 *    engines without raw SQL (Rust) write them through typed addLink calls after a typed same-source existence read
 *    (src/core/code-reference-links.ts); the SQL engines run the shared statement unchanged.
 *  - Skips (third case): a cited code page that is missing, or that lives only in another source, gets no edge; the
 *    other cited page still gets both. A guide imported into that other source links to the page there.
 *  - Soft-deleted code page (fourth case): the statement resolves it, so the typed path reads it too.
 *  - Re-import (fifth case): a second import that cites a new line keeps one edge per pair and takes the new context.
 *  - Streamed path: c1-carry-code-ref-streamed.slow.test.ts runs the same savepoint through the streamed import.
 *  - Why existing coverage misses it: test/engine-sql-links-code-references.test.ts runs addCodeReferenceLinks on the
 *    SQL engines only, and no parity file imports a page that cites code.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { CODE, CONTENT, GUIDE, OTHER, fixture, refusingSavepoint } from './c1-carry-code-ref-fixture.ts';
import { slugifyCodePath } from '../../src/core/sync.ts';

const { parityTest } = parityArms(testBackends());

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

/** The engine, recording each typed refusal a store call raised (on any transaction handle). */
function recordingRefusals(engine: BrainEngine, refused: string[]): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      if (prop === 'transaction') {
        return (fn: (tx: BrainEngine) => unknown, ...rest: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, [(tx: BrainEngine) => fn(recordingRefusals(tx, refused)), ...rest]);
      }
      return (...args: unknown[]) => {
        const out = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(out instanceof Promise)) return out;
        return out.catch((error: { code?: unknown; message?: string }) => {
          if (error?.code === 'engine_capability_missing') refused.push(`${prop}: ${error.message ?? ''}`);
          throw error;
        });
      };
    },
  });
}

/** The code edges of `rows`, sorted. */
const codeEdgesOf = (rows: Awaited<ReturnType<typeof endRows>>, code = CODE) =>
  [...new Set([...rows.links, ...rows.codeLinks, ...rows.codeBacklinks])].filter(l => l.includes(code)).sort();

parityTest('a plain import writes both doc-to-code edges on every arm, and no store call refuses', {
  methods: ['putPage', 'transaction', 'getPage', 'getTags', 'getChunks', 'getLinks', 'getBacklinks'],
}, async (raw) => {
  await fixture(raw);
  const refused: string[] = [];
  const result = await importFromContent(recordingRefusals(raw, refused), GUIDE, CONTENT, { noEmbed: true });
  const rows = await endRows(raw);
  expect({ status: result.status, error: result.error ?? null }).toEqual({ status: 'imported', error: null });
  expect(rows.page).toEqual(IMPORTED.page);
  expect(rows.tags).toEqual(IMPORTED.tags);
  expect({ codeEdges: codeEdgesOf(rows), refused }).toEqual({ codeEdges: [...CODE_EDGES].sort(), refused: [] });
  return { status: result.status, chunks: result.chunks, rows };
});

const ELSEWHERE_SOURCE = 'widgetsrc';
const ELSEWHERE = slugifyCodePath('src/core/elsewhere.ts');
const MISSING = slugifyCodePath('src/core/missing.ts');
const SKIPS = `---\ntype: guide\ntitle: Amberline skips\n---\n\nSee src/core/sync.ts:7, src/core/missing.ts:3 and src/core/elsewhere.ts:9.\n`;

parityTest('a missing code page and a code page in another source get no edge; the same-source code page gets both', {
  methods: ['putPage', 'transaction', 'getPage', 'getLinks', 'getBacklinks'],
}, async (raw, backend) => {
  await fixture(raw);
  await createSource(raw, backend, ELSEWHERE_SOURCE);
  await raw.putPage(ELSEWHERE, { type: 'code' as never, title: 'src/core/elsewhere.ts', compiled_truth: 'export const x = 1;', timeline: '' },
    { sourceId: ELSEWHERE_SOURCE });
  const refused: string[] = [];
  const here = await importFromContent(recordingRefusals(raw, refused), GUIDE, SKIPS, { noEmbed: true });
  // The same guide in the other source links to the code page there, and to nothing in the default source.
  const there = await importFromContent(recordingRefusals(raw, refused), GUIDE, SKIPS, { noEmbed: true, sourceId: ELSEWHERE_SOURCE });
  const temporal = { status: 'all' as const };
  const edge = (l: { from_slug: string; to_slug: string; link_type: string; context: string }) => `${l.from_slug}->${l.to_slug}:${l.link_type}:${l.context}`;
  const out = {
    statuses: [here.status, there.status],
    refused,
    defaultLinks: (await raw.getLinks(GUIDE, { temporal, sourceId: 'default' })).map(edge).sort(),
    defaultBack: (await raw.getBacklinks(GUIDE, { temporal, sourceId: 'default' })).map(edge).sort(),
    otherLinks: (await raw.getLinks(GUIDE, { temporal, sourceId: ELSEWHERE_SOURCE })).map(edge).sort(),
    otherBack: (await raw.getBacklinks(GUIDE, { temporal, sourceId: ELSEWHERE_SOURCE })).map(edge).sort(),
    missingPage: await raw.getPage(MISSING, { sourceId: 'default' }),
  };
  expect(out).toEqual({
    statuses: ['imported', 'imported'],
    refused: [],
    defaultLinks: [`${GUIDE}->${CODE}:documents:cited at src/core/sync.ts:7`],
    defaultBack: [`${CODE}->${GUIDE}:documented_by:src/core/sync.ts`],
    otherLinks: [`${GUIDE}->${ELSEWHERE}:documents:cited at src/core/elsewhere.ts:9`],
    otherBack: [`${ELSEWHERE}->${GUIDE}:documented_by:src/core/elsewhere.ts`],
    missingPage: null,
  });
  return out;
});

parityTest('a soft-deleted code page in the same source still gets both edges, as the statement resolves it', {
  methods: ['putPage', 'softDeletePage', 'restorePage', 'transaction', 'getPage', 'getLinks', 'getBacklinks'],
}, async (raw) => {
  await fixture(raw);
  await raw.softDeletePage(CODE, { sourceId: 'default' });
  const refused: string[] = [];
  const result = await importFromContent(recordingRefusals(raw, refused), GUIDE, CONTENT, { noEmbed: true });
  // Link reads hide a soft-deleted endpoint; the restore shows the edges the import wrote while it was deleted.
  expect(await raw.restorePage(CODE, { sourceId: 'default' })).toBe(true);
  const rows = await endRows(raw);
  expect({ status: result.status, refused, codeEdges: codeEdgesOf(rows) }).toEqual({ status: 'imported', refused: [], codeEdges: [...CODE_EDGES].sort() });
  return { status: result.status, rows };
});

const REIMPORT = CONTENT.replace('src/core/sync.ts:42', 'src/core/sync.ts:99');

parityTest('a re-import keeps one edge per pair and takes the new context', {
  methods: ['putPage', 'transaction', 'getPage', 'getTags', 'getChunks', 'getLinks', 'getBacklinks'],
}, async (raw) => {
  await fixture(raw);
  const refused: string[] = [];
  const first = await importFromContent(recordingRefusals(raw, refused), GUIDE, CONTENT, { noEmbed: true });
  const again = await importFromContent(recordingRefusals(raw, refused), GUIDE, CONTENT, { noEmbed: true, forceRechunk: true });
  const second = await importFromContent(recordingRefusals(raw, refused), GUIDE, REIMPORT, { noEmbed: true });
  const rows = await endRows(raw);
  expect({ refused, codeEdges: codeEdgesOf(rows) }).toEqual({
    refused: [],
    codeEdges: [`${CODE}->${GUIDE}:documented_by:markdown:src/core/sync.ts`, `${GUIDE}->${CODE}:documents:markdown:cited at src/core/sync.ts:99`].sort(),
  });
  return { statuses: [first.status, again.status, second.status], rows };
});

test('the Rust arm compares every case of this file', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-code-ref-savepoint.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 5, refused: 0, diverged: 0 });
});
