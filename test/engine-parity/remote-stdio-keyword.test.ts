/**
 * BrainEngine parity: the keyword reads of MCP stdio `query`, asked by a no-grant stdio caller.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1)
 *    an unrestricted stdio caller with no grant (the access src/mcp/dispatch.ts builds for a stdio read, private pages
 *    hidden) gets the same rows as on PGLite, with a matching private page kept hidden, from searchKeyword, searchTitles, resolveAliases and aliasCanonicalRefs,
 *    the keyword-path reads of `query` on a brain with no embeddings, and from searchVector, its vector arm. MCP stdio
 *    `query`, plain `search` and keyword `search` answer the same on PGLite and Postgres and record the returned pages'
 *    last_retrieved_at. On the Rust engine, which has no raw SQL for their ranking and coverage reads, each refuses
 *    with a typed raw_sql refusal before its first write: no bumpPageRetrievals call, no eval capture, no
 *    last_retrieved_at change, and only the pinned member refusals caught on the way (never one of the five reads).
 *    With embeddings off, stdio `query` and plain `search` for a term no page holds, or an alias, answer the same on
 *    PGLite and Postgres and refuse on Rust as on master. The empty answers Rust keeps (keyword `search`, and a trusted
 *    local caller's reads) catch member refusals, so they are pinned against master in rust-empty-keyless-read.test.ts.
 *  - Regression: on the Rust engine those five members built their store page policy without the caller tiers that
 *    searchKeywordPages passes, so the stdio caller record (member-access short form, private pages hidden) matched no
 *    callerless baseline and the read refused with "<member> (excludePrivate for a caller whose member pages, grants or
 *    lineage widen the policy)". MCP `query` refused on searchKeyword; the alias hop swallowed the resolveAliases
 *    refusal, so the aliases were lost silently. MCP `search` refused too, except with match "keyword", which reads
 *    through searchKeywordPages. Once those reads served, MCP `query` and `search` on Rust recorded last_retrieved_at
 *    for the returned pages, swallowed member refusals (the remaining ranking and coverage reads) and then stopped on
 *    countEmbeddingHeldPages, so a failed call wrote. A later fix refused both up front on Rust, which lost the empty
 *    answers master gave (keyword `search` for a term no page holds); they now refuse just before the first write.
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
import { awaitPendingEvalCaptures } from '../../src/core/eval-capture.ts';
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

/** The stdio options with eval capture on, so a capture written before a refusal shows as a logEvalCandidate call. */
function capturingStdioOpts(backend: ParityBackend) {
  const opts = stdioOpts(backend);
  return { ...opts, config: { ...opts.config, eval: { capture: true } } };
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

/** `member <- caller`: the first gbrain function outside the Rust engine that called the refusing member. */
function callSite(member: string, stack: string): string {
  const frames = stack.split('\n').map(line => /at (?:async )?(?:(\S+) \()?.*?\/(src\/[^:]+):\d+/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && !m[2]!.startsWith('src/core/rust-engine/'));
  const named = frames.find(m => m[2] === frames[0]?.[2] && m[1] && m[1] !== '<anonymous>') ?? frames[0];
  return `${member} <- ${named?.[1] ?? '?'}`;
}

/**
 * The engine, recording each `bumpPageRetrievals` and eval capture write (`writes`) and each typed refusal a member
 * raised, caught ones too, by its call site (`refusals`).
 */
function watched(engine: BrainEngine, writes: string[], refusals: string[]): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const stack = new Error().stack ?? '';
        if (prop === 'bumpPageRetrievals' || prop === 'logEvalCandidate' || prop === 'logEvalCaptureFailure') writes.push(prop);
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refusals.push(callSite(prop, stack));
          throw error;
        });
      };
    },
  });
}

/** The five reads this file fixes: on the stdio caller none of them may refuse, caught or not. */
const FIXED_READS = ['searchKeyword', 'searchTitles', 'resolveAliases', 'aliasCanonicalRefs', 'searchVector'];

/** Dispatches `tool` as the stdio caller with eval capture on and returns what it answered, wrote and caught. */
async function dispatchWatched(engine: BrainEngine, backend: ParityBackend, tool: string, args: object) {
  const writes: string[] = [];
  const refusals: string[] = [];
  const result = await dispatchToolCall(watched(engine, writes, refusals), tool, args as never, capturingStdioOpts(backend) as never);
  await awaitPendingLastRetrievedWrites();
  expect(await awaitPendingEvalCaptures()).toEqual({ unfinished: 0 });
  return { result, writes, refusals: [...new Set(refusals)].sort() };
}

/** Checks the Rust engine's typed raw_sql refusal for `tool`, then throws it so the harness counts the typed stop. */
function expectRustRefusal(result: unknown, tool: string): never {
  const { isError, content } = result as { isError?: boolean; content: Array<{ text: string }> };
  expect(isError).toBe(true);
  const envelope = JSON.parse(content[0]!.text) as { code?: string; reason?: string; message?: string };
  expect({ code: envelope.code, reason: envelope.reason, message: envelope.message })
    .toEqual({ code: 'engine_capability_missing', reason: 'raw_sql', message: capabilityMissing('raw_sql', tool).message });
  // The harness counts a typed refusal by its error; the envelope above is the one dispatch returned.
  throw capabilityMissing('raw_sql', tool);
}

/**
 * The member refusals the Rust engine catches before it refuses each read below (reads with no raw SQL behind them,
 * which master swallows the same way). A new or a missing one fails the case.
 */
const RUST_CAUGHT: Record<string, string[]> = {
  'query {"query":"sprockets","expand":false}': ['executeRaw <- namedEntity', 'getAdjacencyBoosts <- startRead', 'getBacklinkCounts <- startRead', 'getContentFlagsByPageIds <- stampContentFlags',
    'getUnverifiedExtractionPageIds <- stampUnverifiedExtractions', 'resolveCaseSensitiveAliases <- resolveQueryEntities'],
  'search {"query":"sprockets"}': ['getAdjacencyBoosts <- startRead', 'getBacklinkCounts <- startRead', 'getContentFlagsByPageIds <- stampContentFlags', 'getUnverifiedExtractionPageIds <- stampUnverifiedExtractions',
    'resolveCaseSensitiveAliases <- resolveQueryEntities'],
  'search {"query":"sprockets","match":"keyword"}': ['getContentFlagsByPageIds <- stampContentFlags', 'getUnverifiedExtractionPageIds <- stampUnverifiedExtractions', 'resolveCaseSensitiveAliases <- resolveQueryEntities'],
};

for (const [tool, args] of MCP_READS) {
  parityTest(`MCP stdio ${tool} ${JSON.stringify(args)} answers a no-grant stdio caller; on Rust it refuses before it writes`, {
    methods: ['putPage', 'sealChunks', 'updateSlug', 'setPageAliases', 'listPrefixSampledPages'], requires: 'raw_sql',
  }, async (engine, backend) => {
    return inHome(async () => {
      await seedNotes(engine);
      const before = await retrieved(engine);
      expect(before).toEqual({ 'notes/gears': false, 'notes/widgets': false });
      const { result, writes, refusals } = await dispatchWatched(engine, backend, tool, args);
      const after = await retrieved(engine);
      // None of the five reads may refuse the stdio caller, caught or not (the alias hop's catch once hid one).
      expect(refusals.filter(r => FIXED_READS.includes(r.split(' ')[0]!))).toEqual([]);
      if (backend === 'rust') {
        // No raw SQL for the answer's ranking and coverage reads: the call refuses before its first write, so no
        // page's last_retrieved_at moves and no eval capture is written.
        expect(refusals).toEqual(RUST_CAUGHT[`${tool} ${JSON.stringify(args)}`]!);
        expect(writes).toEqual([]);
        expect(after).toEqual(before);
        expectRustRefusal(result, tool);
      }
      expect(refusals).toEqual([]);
      const text = JSON.stringify(result);
      expect(text).not.toContain('engine_capability_missing');
      expect(text).toContain('notes/widgets');
      expect(text).not.toContain(PRIVATE);
      expect(writes).toContain('bumpPageRetrievals');
      expect(after).toEqual({ 'notes/gears': true, 'notes/widgets': true });
      return comparable(result);
    });
  });
}

/**
 * With embeddings off, stdio `query` and plain `search` for a term no page holds, a frontmatter alias, and a
 * case-sensitive declared alias in both cases. Keyword `search` and the trusted local caller's reads answer on Rust as
 * on master, with member refusals caught on the way, so they are pinned in rust-empty-keyless-read.test.ts instead.
 */
const KEYLESS_READS = ['zzyzxqat', 'sprocketworks', 'marko', 'Marko'].flatMap(q => [
  ['query', { query: q, expand: false }],
  ['search', { query: q }],
] as const);

/** The member refusals the Rust engine catches before it refuses each keyless read below; rows add the content flags. */
const RUST_KEYLESS_CAUGHT: Record<string, string[]> = {
  'query {"query":"zzyzxqat","expand":false}': ['executeRaw <- namedEntity', 'resolveCaseSensitiveAliases <- resolveQueryEntities'],
  'search {"query":"zzyzxqat"}': ['resolveCaseSensitiveAliases <- resolveQueryEntities'],
  'query {"query":"sprocketworks","expand":false}': ['executeRaw <- namedEntity', 'getContentFlagsByPageIds <- stampContentFlags', 'resolveCaseSensitiveAliases <- resolveQueryEntities'],
  'search {"query":"sprocketworks"}': ['getContentFlagsByPageIds <- stampContentFlags', 'resolveCaseSensitiveAliases <- resolveQueryEntities'],
  'query {"query":"marko","expand":false}': ['executeRaw <- namedEntity', 'resolveCaseSensitiveAliases <- resolveQueryEntities'],
  'search {"query":"marko"}': ['resolveCaseSensitiveAliases <- resolveQueryEntities'],
  'query {"query":"Marko","expand":false}': ['executeRaw <- namedEntity', 'resolveCaseSensitiveAliases <- resolveQueryEntities'],
  'search {"query":"Marko"}': ['resolveCaseSensitiveAliases <- resolveQueryEntities'],
};

for (const [tool, args] of KEYLESS_READS) {
  parityTest(`MCP stdio ${tool} ${JSON.stringify(args)} with embeddings off answers as on PGLite; on Rust it refuses as on master and writes nothing`, {
    methods: ['putPage', 'sealChunks', 'updateSlug', 'setPageAliases', 'replaceDerivedAliases', 'setConfig', 'listPrefixSampledPages'], requires: 'raw_sql',
  }, async (engine, backend) => {
    return inHome(async () => {
      await seedNotes(engine);
      // The Rust store cannot hold a derived alias row (replaceDerivedAliases needs the pages capability); the Rust
      // arm refuses before it reads, so only the SQL arms need the row.
      if (backend !== 'rust') {
        await engine.replaceDerivedAliases('notes/gears', 'default', [{ alias_norm: 'marko', alias_text: 'Marko', origin: 'declared', case_sensitive: true }] as never);
      }
      await engine.setConfig('embedding_disabled', 'true');
      const before = await retrieved(engine);
      const { result, writes, refusals } = await dispatchWatched(engine, backend, tool, args);
      expect(refusals.filter(r => FIXED_READS.includes(r.split(' ')[0]!))).toEqual([]);
      if (backend === 'rust') {
        // Master refused these on searchKeyword (the store page policy without the caller tiers).
        expect(refusals).toEqual(RUST_KEYLESS_CAUGHT[`${tool} ${JSON.stringify(args)}`]!);
        expect(writes).toEqual([]);
        expect(await retrieved(engine)).toEqual(before);
        expectRustRefusal(result, tool);
      }
      expect(refusals).toEqual([]);
      expect(JSON.stringify(result)).not.toContain('engine_capability_missing');
      return comparable(result);
    });
  });
}
