/**
 * Cat 40 Hard F2 fixture: a keyword corpus both engines can seed, plus a
 * keyword-mode walk through the real `search` op (cursor encoding included).
 * Shared by test/search-keyword-paging.test.ts (PGLite) and
 * test/e2e/search-keyword-paging-parity.test.ts (PGLite + Postgres).
 *
 * Corpus (term "quasar"): one dominant page whose body repeats the term in
 * DOMINANT_CHUNKS chunks, MANY_PAGES short notes, MIXED_TYPES pages of type
 * `meeting`, plus an OR-only pair (each page holds one of two words, never
 * both). All names are placeholders.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/operations.ts';
import { operations } from '../../src/core/operations.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { serializeMarkdown } from '../../src/core/markdown.ts';
import { withTrustPromotion } from '../../src/core/persistence/context.ts';
import type { TrustTier } from '../../src/core/trust/tier.ts';
import { dispatchToolCall, type ToolResult } from '../../src/mcp/dispatch.ts';
import { allowedOpNames, type McpSurface } from '../../src/mcp/surface.ts';

export const TERM = 'quasar';
export const FILTER_TERM = 'parsec';
export const DOMINANT_SLUG = 'ledgers/widget-co-ledger';
export const DOMINANT_CHUNKS = 300;
export const MANY_PAGES = 23;
export const MIXED_TYPES = 4;

export async function seedPage(engine: BrainEngine, slug: string, body: string, opts: { type?: string; title?: string; frontmatter?: Record<string, unknown>; sourceId?: string; trustTier?: TrustTier } = {}): Promise<void> {
  const sourceId = opts.sourceId ?? 'default';
  await importFromContent(engine, slug, serializeMarkdown(opts.frontmatter ?? {}, body, '', { type: opts.type ?? 'note', title: opts.title ?? slug, tags: [] }),
    { noEmbed: true, forceRechunk: true, ...(opts.sourceId ? { sourceId } : {}) });
  if (opts.trustTier) {
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed',
      () => tx.executeRaw('UPDATE pages SET trust_tier = $1 WHERE id = $2', [opts.trustTier, row!.id])));
  }
}

export interface FilteredSeed {
  sourceId: 'default' | 'other';
  slug: string;
  type: 'note' | 'meeting';
  status: 'active' | 'retired';
  cycle: number | string;
  flag: boolean | string;
  trustTier: TrustTier;
  body: string;
}

/**
 * Interleaved multi-source, multi-frontmatter, multi-trust corpus for FILTER_TERM ("parsec").
 * Interleaving ensures dropping any filter on page 2 immediately leaks non-matching rows and shifts totals.
 */
export const FILTERED_SEEDS: readonly FilteredSeed[] = [
  { sourceId: 'other',   slug: 'notes/parsec-0',    type: 'note',    status: 'active',  cycle: 2024,   flag: true,   trustTier: 'user_confirmed',     body: `The ${FILTER_TERM} milestone review for acme-example.` },
  { sourceId: 'default', slug: 'notes/parsec-1',    type: 'note',    status: 'retired', cycle: '2024', flag: 'true', trustTier: 'external_untrusted', body: `The ${FILTER_TERM} milestone review for acme-example.` },
  { sourceId: 'other',   slug: 'meetings/parsec-2', type: 'meeting', status: 'active',  cycle: 2024,   flag: true,   trustTier: 'agent_written',      body: `The ${FILTER_TERM} milestone review for acme-example.` },
  { sourceId: 'default', slug: 'notes/parsec-3',    type: 'note',    status: 'active',  cycle: 2024,   flag: true,   trustTier: 'operator_curated',   body: `The ${FILTER_TERM} milestone review for acme-example.` },
  { sourceId: 'other',   slug: 'notes/parsec-4',    type: 'note',    status: 'retired', cycle: 2025,   flag: false,  trustTier: 'operator_curated',   body: `The ${FILTER_TERM} milestone review for acme-example.` },
  { sourceId: 'default', slug: 'meetings/parsec-5', type: 'meeting', status: 'active',  cycle: '2024', flag: 'true', trustTier: 'agent_written',      body: `The ${FILTER_TERM} milestone review for acme-example.` },
  { sourceId: 'other',   slug: 'notes/parsec-6',    type: 'note',    status: 'active',  cycle: 2025,   flag: true,   trustTier: 'operator_curated',   body: `The ${FILTER_TERM} milestone review for acme-example.` },
  { sourceId: 'default', slug: 'notes/parsec-7',    type: 'note',    status: 'retired', cycle: 2024,   flag: false,  trustTier: 'external_untrusted', body: `The ${FILTER_TERM} milestone review for acme-example.` },
];

export async function seedFilteredKeywordCorpus(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('other', 'Other', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
  for (const s of FILTERED_SEEDS) {
    await seedPage(engine, s.slug, s.body, {
      type: s.type,
      sourceId: s.sourceId,
      trustTier: s.trustTier,
      frontmatter: { status: s.status, cycle: s.cycle, flag: s.flag },
    });
  }
}

export async function cleanupFilteredKeywordCorpus(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE '%/parsec-%'`);
}

export function federatedMcpOpts(opts: { surface?: McpSurface; allowedSources?: string[]; minTrust?: TrustTier; transport?: 'stdio' | 'http' } = {}) {
  const surface = opts.surface ?? 'full';
  const allowedSources = opts.allowedSources ?? ['default', 'other'];
  return {
    remote: true,
    transport: opts.transport ?? ('http' as const),
    sourceId: 'default',
    surface,
    allowedOps: allowedOpNames(operations, surface),
    auth: {
      token: 'tok-test',
      clientId: 'client-test',
      scopes: ['read'],
      sourceId: 'default',
      allowedSources,
      ...(opts.minTrust ? { minTrust: opts.minTrust } : {}),
    } as never,
  };
}

export function visibleNextFromMcp(res: ToolResult): Record<string, unknown> | undefined {
  const line = res.content.map(c => c.text).find(t => t.startsWith('[gbrain search] ')) ?? '';
  const at = line.indexOf('next = ');
  return at < 0 ? undefined : JSON.parse(line.slice(at + 'next = '.length)) as Record<string, unknown>;
}

/** Walks match: "keyword" over MCP using only the visible count-line `next` object; returns keys (`source:slug`), totals, and raw results. */
export async function walkKeywordMcp(
  engine: BrainEngine,
  first: Record<string, unknown>,
  optsForPage: (pageIndex: number) => ReturnType<typeof federatedMcpOpts>,
  maxPages = 20,
): Promise<{ results: ToolResult[]; keys: string[]; totals: Array<number | null | undefined>; shownRanges: Array<[unknown, unknown]> }> {
  const results: ToolResult[] = [];
  const keys: string[] = [];
  const totals: Array<number | null | undefined> = [];
  const shownRanges: Array<[unknown, unknown]> = [];
  let args: Record<string, unknown> | undefined = { ...first, match: 'keyword' };
  let pageIndex = 0;
  while (args && pageIndex < maxPages) {
    const res = await dispatchToolCall(engine, 'search', args, optsForPage(pageIndex));
    results.push(res);
    if (res.isError) break;
    const rows = JSON.parse(res.content[0]!.text) as Array<{ slug: string; source_id?: string }>;
    keys.push(...rows.map(r => `${r.source_id ?? 'default'}:${r.slug}`));
    const ret = (res._meta as { retrieval?: Record<string, unknown> } | undefined)?.retrieval;
    totals.push(ret?.total as number | null | undefined);
    const line = res.content.map(c => c.text).find(t => t.startsWith('[gbrain search] ')) ?? '';
    const shownMatch = /showing (\d+)-(\d+),/.exec(line);
    shownRanges.push(shownMatch ? [Number(shownMatch[1]), Number(shownMatch[2])] : [undefined, undefined]);
    args = visibleNextFromMcp(res);
    pageIndex++;
  }
  return { results, keys, totals, shownRanges };
}

/** Seeds the corpus; returns every slug that matches TERM. */
export async function seedKeywordCorpus(engine: BrainEngine): Promise<string[]> {
  const slugs: string[] = [];
  await seedPage(engine, DOMINANT_SLUG, `The ${TERM} ledger for widget-co. Every entry below cites the ${TERM} invoice.`);
  // Hundreds of matching chunks on one page: copies of its first chunk (the chunk trigger indexes each row).
  await engine.executeRaw(
    `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality)
     SELECT cc.page_id, cc.chunk_index + g, cc.chunk_text || ' entry ' || g, cc.chunk_source, cc.modality
     FROM content_chunks cc JOIN pages p ON p.id = cc.page_id, generate_series(1, ${DOMINANT_CHUNKS - 1}) g
     WHERE p.slug = $1 AND cc.chunk_index = 0`, [DOMINANT_SLUG]);
  slugs.push(DOMINANT_SLUG);
  for (let i = 0; i < MANY_PAGES; i++) {
    const slug = `notes/acme-example-${String(i).padStart(2, '0')}`;
    await seedPage(engine, slug, `Note ${i} for acme-example mentions the ${TERM} rollout once.`);
    slugs.push(slug);
  }
  for (let i = 0; i < MIXED_TYPES; i++) {
    const slug = `meetings/alice-example-${i}`;
    await seedPage(engine, slug, `Meeting ${i} with alice-example about the ${TERM} budget.`, { type: 'meeting' });
    slugs.push(slug);
  }
  await seedPage(engine, 'notes/or-only-a', 'The zephyrine report is filed.');
  await seedPage(engine, 'notes/or-only-b', 'The obsidianite report is filed.');
  return slugs;
}

export interface Captured { rows: Array<Record<string, unknown>>; retrieval: Record<string, unknown> }

export function searchCtx(engine: BrainEngine, remote: boolean): OperationContext & { captured: Record<string, unknown> } {
  const captured: Record<string, unknown> = {};
  return {
    engine: engine as never, config: {} as never, logger: console as never, dryRun: false, remote, sourceId: 'default',
    ...(remote ? { transport: 'http' } : {}),
    emitResponseMeta: (key: string, value: unknown) => { captured[key] = value; },
    emitNotice: () => {},
    captured,
  } as unknown as OperationContext & { captured: Record<string, unknown> };
}

const searchOp = operations.find(o => o.name === 'search')!;

export async function callSearch(engine: BrainEngine, params: Record<string, unknown>, remote = true): Promise<Captured> {
  const ctx = searchCtx(engine, remote);
  const rows = await searchOp.handler(ctx, params) as Array<Record<string, unknown>>;
  return { rows, retrieval: (ctx.captured.retrieval ?? {}) as Record<string, unknown> };
}

/** Follows `next` until it is absent (or `maxPages`); returns every page and its slugs in order. */
export async function walkKeyword(engine: BrainEngine, first: Record<string, unknown>, remote = true, maxPages = 50,
  between?: (page: number) => Promise<void>): Promise<{ pages: Captured[]; slugs: string[] }> {
  const pages: Captured[] = [];
  let args: Record<string, unknown> | undefined = { ...first, match: 'keyword' };
  while (args && pages.length < maxPages) {
    const page = await callSearch(engine, args, remote);
    pages.push(page);
    if (between) await between(pages.length);
    args = page.retrieval.next as Record<string, unknown> | undefined;
  }
  return { pages, slugs: pages.flatMap(p => p.rows.map(r => String(r.slug))) };
}
