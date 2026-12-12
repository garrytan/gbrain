/**
 * BrainEngine parity: the keyword reads of MCP stdio `query`, asked by a no-grant stdio caller.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1)
 *    an unrestricted stdio caller with no grant (the access src/mcp/dispatch.ts builds for a stdio read, private pages
 *    hidden) gets the same rows as on PGLite, with a matching private page kept hidden, from searchKeyword, searchTitles, resolveAliases and aliasCanonicalRefs,
 *    the keyword-path reads of `query` on a brain with no embeddings, and from searchVector, its vector arm. MCP stdio
 *    `query`, plain `search` and keyword `search` answer the same on PGLite and Postgres and record the returned pages'
 *    last_retrieved_at; on the Rust engine, which has no raw SQL for their coverage reads, each refuses up front with a
 *    typed raw_sql refusal: no member refusal swallowed, no bumpPageRetrievals call, no last_retrieved_at change.
 *  - Regression: on the Rust engine those five members built their store page policy without the caller tiers that
 *    searchKeywordPages passes, so the stdio caller record (member-access short form, private pages hidden) matched no
 *    callerless baseline and the read refused with "<member> (excludePrivate for a caller whose member pages, grants or
 *    lineage widen the policy)". MCP `query` refused on searchKeyword; the alias hop swallowed the resolveAliases
 *    refusal, so the aliases were lost silently. MCP `search` refused too, except with match "keyword", which reads
 *    through searchKeywordPages. Once those reads served, MCP `query` and `search` on Rust recorded last_retrieved_at
 *    for the returned pages, swallowed member refusals (the remaining ranking and coverage reads) and then stopped on
 *    countEmbeddingHeldPages, so a failed call wrote; they now refuse before any read or write.
 *  - Why existing coverage misses it: the keyword and alias parity cases call the engine without a caller record in
 *    scope, and the MCP dispatch cases run as a trusted local caller or never reach searchKeyword.
 *  - Seam: the pages and chunks `gbrain import <dir> --no-embed` writes are seeded with putPage and sealChunks, because
 *    the import command still stops on replaceDerivedAliases on the Rust engine (import-command.test.ts KNOWN_STOPS).
 *    Real engines, the caller access the stdio dispatcher builds, and the MCP dispatcher with the stdio server's options.
 */
import { afterAll, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { awaitPendingLastRetrievedWrites } from '../../src/core/last-retrieved.ts';
import { basisEmbedding, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** A private page that matches every read below: it must stay hidden from the no-grant stdio caller. */
const PRIVATE = 'notes/private-widgets';
const PRIVATE_RENAMED = 'notes/private-gears';

/**
 * Two notes and a company page renamed from an old slug, with one frontmatter alias, as an import leaves them, plus a
 * private page with its own alias whose title and text match the same queries.
 */
async function seedNotes(engine: BrainEngine): Promise<void> {
  await seedPage(engine, { slug: 'notes/widgets', input: { type: 'note', title: 'Widgets', compiled_truth: 'Widgets Inc makes sprockets and gears.', timeline: '' },
    chunks: [chunk(0, 'Widgets Inc makes sprockets and gears.')] });
  await seedPage(engine, { slug: 'notes/gears', input: { type: 'note', title: 'Gears', compiled_truth: 'Gears turn sprockets. Widgets Inc sells them.', timeline: '' },
    chunks: [chunk(0, 'Gears turn sprockets. Widgets Inc sells them.')] });
  await seedPage(engine, { slug: 'companies/old-widget-co', input: { type: 'company', title: 'Widget Co', compiled_truth: 'Widget Co, known as sprocketworks, makes sprockets.', timeline: '' },
    chunks: [chunk(0, 'Widget Co, known as sprocketworks, makes sprockets.')] });
  await engine.updateSlug('companies/old-widget-co', 'companies/widget-co');
  await engine.setPageAliases('companies/widget-co', 'default', ['sprocketworks']);
  await seedPage(engine, { slug: PRIVATE, input: { type: 'note', title: 'Widgets Private', compiled_truth: 'Private widgets plan for sprockets.', timeline: '', frontmatter: { visibility: 'private' } },
    chunks: [chunk(0, 'Private widgets plan for sprockets.')] });
  await engine.setPageAliases(PRIVATE, 'default', ['sprocketvault']);
}

/** Runs `read` as the no-grant stdio caller: the access src/mcp/dispatch.ts builds for a stdio read with no auth. */
async function asStdioCaller<T>(engine: BrainEngine, member: string, read: () => Promise<T>): Promise<T> {
  const access = await withEngineScope(engine, () => remoteCallerAccess(engine, undefined, undefined, 'stdio', null, undefined, true));
  try {
    return await withEngineScope(engine, () => withCallerAccess(access, read));
  } catch (e) {
    // A refusal must fail the case on every arm, never count as the Rust arm's typed stop.
    throw new Error(`${member} refused a no-grant stdio caller: ${(e as Error).message}`);
  }
}

/** The stdio server's dispatch options (src/mcp/server.ts) without the session plumbing a bare dispatch does not need. */
function stdioOpts(backend: ParityBackend) {
  return { remote: true, admissionOrigin: 'interactive', transport: 'stdio' as const, takesHoldersAllowList: ['world'], sourceId: 'default', config: { engine: backend } };
}

/**
 * The compared answer: without the degraded-recall notice, which names each arm's own brain config (engine, database
 * path under the temp home) and is emitted once per process, and with each arm's own row ids (chunk_id) masked.
 */
function comparable(result: unknown): unknown {
  return JSON.parse(JSON.stringify(result, (key, value) => {
    if (key === 'gbrain_notices') return undefined;
    if (key === 'text' && typeof value === 'string') return value.replace(/"chunk_id":\d+/g, '"chunk_id":"<id>"');
    if (Array.isArray(value)) return value.filter(v => !(v && typeof v === 'object' && typeof v.text === 'string' && v.text.startsWith('[gbrain notice degraded_recall')));
    return value;
  }));
}

async function inHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-remote-stdio-keyword-home-'));
  roots.push(home);
  return withEnv({ GBRAIN_BACKUP_CHECK: 'off', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_HOME: home }, fn);
}

const rowsOf = (rows: Array<{ slug: string; title: string; source_id?: string; chunk_text?: string; score?: number }>) =>
  rows.map(({ slug, title, source_id, chunk_text, score }) => ({ slug, title, source_id, chunk_text, score }));

parityTest('a no-grant stdio caller\'s keyword search answers as on PGLite', { methods: ['putPage', 'sealChunks', 'updateSlug', 'setPageAliases', 'searchKeyword'] }, async (engine) => {
  await seedNotes(engine);
  const rows = await asStdioCaller(engine, 'searchKeyword', () => engine.searchKeyword('sprockets', { excludePrivate: true, sourceId: 'default', limit: 10 }));
  expect(rows.map(r => r.slug)).toContain('notes/widgets');
  expect(rows.map(r => r.slug)).not.toContain(PRIVATE);
  // Control: the private page does match, so its absence above is the caller's policy at work.
  expect((await engine.searchKeyword('sprockets', { sourceId: 'default', limit: 10 })).map(r => r.slug)).toContain(PRIVATE);
  return rowsOf(rows);
});

parityTest('a no-grant stdio caller\'s title search answers as on PGLite', { methods: ['putPage', 'sealChunks', 'updateSlug', 'setPageAliases', 'searchTitles'] }, async (engine) => {
  await seedNotes(engine);
  const rows = await asStdioCaller(engine, 'searchTitles', () => engine.searchTitles('widgets', { excludePrivate: true, sourceId: 'default' }));
  expect(rows.map(r => r.slug)).toContain('notes/widgets');
  expect(rows.map(r => r.slug)).not.toContain(PRIVATE);
  expect((await engine.searchTitles('widgets', { sourceId: 'default' })).map(r => r.slug)).toContain(PRIVATE);
  return rowsOf(rows);
});

parityTest('a no-grant stdio caller\'s alias reads answer as on PGLite', { methods: ['putPage', 'sealChunks', 'updateSlug', 'setPageAliases', 'resolveAliases', 'aliasCanonicalRefs'] }, async (engine) => {
  await seedNotes(engine);
  // A private page renamed from an old slug: its canonical ref must stay hidden like its alias.
  await seedPage(engine, { slug: 'notes/old-private-gears', input: { type: 'note', title: 'Gears Private', compiled_truth: 'Private gears.', timeline: '', frontmatter: { visibility: 'private' } } });
  await engine.updateSlug('notes/old-private-gears', PRIVATE_RENAMED);
  // The alias hop hands over its identity-tier bag (alias-hop.ts); hybrid search passes its option bag as the policy.
  const aliases = await asStdioCaller(engine, 'resolveAliases', () => engine.resolveAliases(['sprocketworks', 'widget co', 'sprocketvault'], { sourceId: 'default', excludePrivate: true, tokenHop: true } as never));
  const refs = [{ slug: 'companies/widget-co', source_id: 'default' }, { slug: 'notes/widgets', source_id: 'default' }, { slug: PRIVATE_RENAMED, source_id: 'default' }];
  const canonical = await asStdioCaller(engine, 'aliasCanonicalRefs', () => engine.aliasCanonicalRefs(refs, { sourceId: 'default', excludePrivate: true }));
  const flat = [...aliases].map(([k, v]) => `${k} -> ${v.map(r => `${r.source_id}:${r.slug}`).join(', ')}`).sort();
  expect(flat).toEqual(['sprocketworks -> default:companies/widget-co']);
  expect(canonical).toEqual([{ source_id: 'default', canonical_slug: 'companies/widget-co' }]);
  // Control: without the policy the private page's alias and renamed slug do resolve.
  expect([...(await engine.resolveAliases(['sprocketvault'], { sourceId: 'default', tokenHop: true } as never)).keys()]).toEqual(['sprocketvault']);
  expect((await engine.aliasCanonicalRefs(refs, { sourceId: 'default' })).map(r => r.canonical_slug)).toContain(PRIVATE_RENAMED);
  return { flat, canonical };
});

parityTest('a no-grant stdio caller\'s vector search answers as on PGLite', { methods: ['putPage', 'sealChunks', 'searchVector'] }, async (engine) => {
  // The vector arm of `query` on a brain with embeddings (hybrid search passes excludePrivate for this caller too).
  await seedPage(engine, { slug: 'notes/vectors', input: { type: 'note', title: 'Vectors', compiled_truth: 'Sprockets on the seventh axis.', timeline: '' },
    chunks: [chunk(0, 'Sprockets on the seventh axis.', { embedding: basisEmbedding(7) })] });
  await seedPage(engine, { slug: PRIVATE, input: { type: 'note', title: 'Vectors Private', compiled_truth: 'Private sprockets on the seventh axis.', timeline: '', frontmatter: { visibility: 'private' } },
    chunks: [chunk(0, 'Private sprockets on the seventh axis.', { embedding: basisEmbedding(7) })] });
  const rows = await asStdioCaller(engine, 'searchVector', () => engine.searchVector(basisEmbedding(7), { excludePrivate: true, sourceId: 'default', limit: 5 }));
  expect(rows.map(r => r.slug)).toEqual(['notes/vectors']);
  expect((await engine.searchVector(basisEmbedding(7), { sourceId: 'default', limit: 5 })).map(r => r.slug).sort()).toEqual([PRIVATE, 'notes/vectors']);
  return rowsOf(rows);
});

/** The MCP reads that stamp `last_retrieved_at` on the pages they return (src/core/last-retrieved.ts). */
const MCP_READS = [
  ['query', { query: 'sprockets', expand: false }],
  ['search', { query: 'sprockets' }],
  ['search', { query: 'sprockets', match: 'keyword' }],
] as const;

/** The two pages every MCP read above returns. */
const RETURNED = ['notes/gears', 'notes/widgets'];

/** Whether each returned page has a `last_retrieved_at`, read back through the engine. */
async function retrieved(engine: BrainEngine): Promise<Record<string, boolean>> {
  const rows = await engine.listPrefixSampledPages({ prefixes: RETURNED, sourceId: 'default' });
  return Object.fromEntries(rows.map(r => [r.slug, r.last_retrieved_at !== null]));
}

/** The engine, recording each `bumpPageRetrievals` call and each typed refusal a member raised (caught ones too). */
function watched(engine: BrainEngine, bumps: number[][], refusals: string[]): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if (prop === 'bumpPageRetrievals') bumps.push([...(args[0] as number[])]);
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refusals.push(`${prop}: ${(error as Error).message}`);
          throw error;
        });
      };
    },
  });
}

for (const [tool, args] of MCP_READS) {
  parityTest(`MCP stdio ${tool} ${JSON.stringify(args)} answers a no-grant stdio caller; on Rust it refuses before it reads or writes`, {
    methods: ['putPage', 'sealChunks', 'updateSlug', 'setPageAliases', 'listPrefixSampledPages'], requires: 'raw_sql',
  }, async (engine, backend) => {
    return inHome(async () => {
      await seedNotes(engine);
      const before = await retrieved(engine);
      expect(before).toEqual({ 'notes/gears': false, 'notes/widgets': false });
      const bumps: number[][] = [];
      const refusals: string[] = [];
      const result = await dispatchToolCall(watched(engine, bumps, refusals), tool, args as never, stdioOpts(backend) as never);
      await awaitPendingLastRetrievedWrites();
      const after = await retrieved(engine);
      const text = JSON.stringify(result);
      // No member refusal may be swallowed on the way (the alias hop's catch once hid the resolveAliases refusal).
      expect(refusals).toEqual([]);
      if (backend === 'rust') {
        // The Rust engine has no raw SQL, which the answer's coverage reads need: the call refuses before any read or
        // write, so no page's last_retrieved_at moves.
        const { isError, content } = result as { isError?: boolean; content: Array<{ text: string }> };
        expect(isError).toBe(true);
        const envelope = JSON.parse(content[0]!.text) as { code?: string; reason?: string; message?: string };
        expect({ code: envelope.code, reason: envelope.reason }).toEqual({ code: 'engine_capability_missing', reason: 'raw_sql' });
        expect(envelope.message).toBe(capabilityMissing('raw_sql', tool).message);
        expect(bumps).toEqual([]);
        expect(after).toEqual(before);
        // The harness counts a typed refusal by its error; the envelope above is the one dispatch returned.
        throw capabilityMissing('raw_sql', tool);
      }
      expect(text).not.toContain('engine_capability_missing');
      expect(text).toContain('notes/widgets');
      expect(text).not.toContain(PRIVATE);
      expect(bumps.length).toBeGreaterThan(0);
      expect(after).toEqual({ 'notes/gears': true, 'notes/widgets': true });
      return comparable(result);
    });
  });
}
