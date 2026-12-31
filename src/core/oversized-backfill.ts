/**
 * The Wave A oversized-page backfill (`gbrain reindex --oversized`, and a
 * time-boxed pass in `gbrain post-upgrade`).
 *
 * Before the 24 MiB page ceiling, the import gate stored any page over
 * `content_sanity.bytes_block` (500 KB) with a gate-written
 * `embed_skip: { reason: oversized }` marker and, for a while, zero chunks.
 * The embedding sweep takes such a marker off by itself once the page fits the
 * limit (embedding-release.ts); this pass does it at once for every page:
 *
 * - A page that has its chunks only loses the marker and its
 *   `content_flag: oversized`, in place, and no file is written. One whose last
 *   save sync has not recorded is rewritten like a chunkless page.
 * - A chunkless page is rewritten through the normal write path (the canonical
 *   owner on a managed brain, exactly like `gbrain quarantine clear`) with a
 *   forced re-chunk: import returns early on an unchanged content hash, so it
 *   would stay chunkless. When the rewrite is refused, for example because its
 *   file was edited since, the next stale run takes the marker off and its
 *   chunkless-page safety net chunks the page.
 *
 * It is CPU-only and runs with embeddings disabled: the chunks wait with NULL
 * vectors, keyword-searchable at once, and the embedding sweep fills them
 * under the limits every page has. It places no hold.
 *
 * Limits are preserved: a page still above the effective `bytes_block`
 * (env `GBRAIN_PAGE_BLOCK_BYTES`, file or DB `content_sanity.bytes_block`)
 * keeps its marker and gets no vectors, and only the gate-written marker shape
 * (`reason: oversized`) is touched. A chunkless one is still re-chunked with
 * the marker kept (#6722), so every page up to the ceiling is keyword-searchable.
 *
 * Idempotent and resumable: the work list is recomputed from the markers on
 * every run, so a page done is never redone and an interrupted run continues.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from './engine.ts';
import { EMBED_SKIP_KEY } from './embed-skip.ts';
import { CONTENT_FLAG_KEY } from './quarantine.ts';
import { serializeMarkdown } from './markdown.ts';
import { importFromContent } from './import-file.ts';
import { loadConfig } from './config.ts';
import type { OperationContext } from './ops/contract.ts';
import { managedPersistenceEnabled } from './persistence/ownership.ts';
import { submitPageMutation } from './persistence/page-mutations.ts';
import { resolveCliWriteWaitMs } from './persistence/write-wait.ts';
import { effectiveBytesBlock } from './import-screen.ts';
import { PAGE_MAX_BYTES } from './page-size-policy.ts';
import { estimatePageEmbedUsd } from './page-embedding-budget.ts';
import { currentEmbeddingSignature } from './embedding.ts';
import { clearOutdatedSizeMarks, queueUnmarkedPages, releaseForStaleRun, takeReleaseAskNotice } from './embedding-release.ts';
import { budgetLimitedReport } from './held-embedding.ts';
import type { PageType } from './types.ts';
import { materializedSnapshot } from './persistence/segmented-apply.ts';
import { verifiedContentAuthor } from './persistence/content-author-schema.ts';

/** The `page_embedding_budget.reason` large pages wait under when an older gbrain's backfill held them; nothing places it now. */
export const BACKFILL_HOLD_REASON = 'upgrade_backfill';

const OVERSIZED_MARKER_SQL = `p.deleted_at IS NULL AND p.frontmatter->'${EMBED_SKIP_KEY}'->>'reason' = 'oversized'`;
/** A segmented page (Wave B) has no body columns: its size is `body_bytes`. */
const PAGE_BYTES_SQL = `(CASE WHEN p.body_storage = 'segmented' THEN p.body_bytes ELSE octet_length(p.compiled_truth) + octet_length(COALESCE(p.timeline, '')) END)`;
/** Under the block (marker removed), or over it, under the ceiling and chunkless (re-chunked, marker kept). $1 is the block. */
const CANDIDATE_SQL = `(${PAGE_BYTES_SQL} <= $1 OR (${PAGE_BYTES_SQL} <= ${PAGE_MAX_BYTES} AND NOT EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.page_id = p.id)))`;

export interface OversizedBackfillReceipt {
  dry_run: boolean;
  /** The bytes_block in effect: pages at or under it (and the ceiling) are re-indexed. */
  block_bytes: number;
  /** Size-skipped pages under the block when the run started. */
  candidates: number;
  reindexed: number;
  /** Pages of this run whose embedding still waits for approval under an earlier hold. */
  held_for_approval: number;
  failed: Array<{ slug: string; source_id: string; error: string }>;
  /** Candidates this run did not reach (limit or time budget); the same command continues. */
  remaining: number;
  /** Size-skipped pages still over the block: they keep the marker and get no vectors. */
  over_block: number;
  /** Chunkless pages over the block this run re-chunked for keyword search, marker kept (#6722). */
  rechunked_over_block: number;
  chunks_pending_embedding: number;
  /** null when embeddings are off on this brain. */
  estimated_usd: number | null;
  embedding_enabled: boolean;
  /** Exact commands: finish the backfill; preview held embedding; approve it for the source with the most waiting chunks (null until a run holds pages). */
  commands: { finish: string[]; approve: string[] | null; preview: string[] };
  /** Every source's approve command (a concrete --max-usd ceiling), one approval per source (#6803). */
  approvals: string[];
}

interface PageRef { id: number; slug: string; source_id: string }
interface Candidate extends PageRef { bytes: number; chunked: boolean; held: boolean }

async function listCandidates(engine: BrainEngine, block: number, opts: { sourceId?: string; afterId: number; limit: number }): Promise<Candidate[]> {
  const params: unknown[] = [block, opts.afterId, opts.limit];
  const source = opts.sourceId ? ` AND p.source_id = $${params.push(opts.sourceId)}` : '';
  const rows = await engine.executeRaw<Candidate>(`-- chunk-visibility-ok: asks only whether the page has any chunk, never reads one
    SELECT p.id, p.slug, p.source_id, ${PAGE_BYTES_SQL}::bigint AS bytes,
      EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.page_id = p.id) AS chunked, EXISTS (SELECT 1 FROM page_embedding_budget b WHERE b.page_id = p.id AND b.state = 'held') AS held FROM pages p
    WHERE ${OVERSIZED_MARKER_SQL} AND ${CANDIDATE_SQL} AND p.id > $2${source} ORDER BY p.id LIMIT $3`, params);
  return rows.map(row => ({ ...row, id: Number(row.id), bytes: Number(row.bytes) }));
}

async function countMarked(engine: BrainEngine, block: number, sourceId: string | undefined): Promise<{ candidates: number; over: number }> {
  const params: unknown[] = [block];
  const source = sourceId ? ` AND p.source_id = $${params.push(sourceId)}` : '';
  const [row] = await engine.executeRaw<{ candidates: number; over: number }>(`SELECT
      COUNT(*) FILTER (WHERE ${CANDIDATE_SQL})::int AS candidates, COUNT(*) FILTER (WHERE ${PAGE_BYTES_SQL} > $1)::int AS over
    FROM pages p WHERE ${OVERSIZED_MARKER_SQL}${source}`, params);
  return { candidates: Number(row?.candidates ?? 0), over: Number(row?.over ?? 0) };
}

/** Takes the size-gate markers off a page under the block; a chunkless page is rewritten re-chunked with no embedding, over the block with the markers kept. */
async function reindexPage(engine: BrainEngine, page: Candidate, managed: boolean, block: number): Promise<void> {
  const overBlock = page.bytes > block;
  if (page.chunked && !overBlock && (await engine.transaction(tx => clearOutdatedSizeMarks(tx, [page], block))).length) return;
  await rewriteFromSnapshot(engine, page, managed, overBlock);
}

async function rewriteFromSnapshot(engine: BrainEngine, page: PageRef, managed: boolean, overBlock: boolean): Promise<void> {
  // Every candidate is within the single-string ceiling, so a segmented body is read back whole and rewritten through the segmented write path.
  const snapshot = await materializedSnapshot(engine, await engine.readPageSnapshot(page.slug, { sourceId: page.source_id }));
  if (!snapshot || snapshot.page.id !== page.id) return;
  const fm = { ...((snapshot.page.frontmatter ?? {}) as Record<string, unknown>) };
  if ((fm[EMBED_SKIP_KEY] as { reason?: unknown } | undefined)?.reason !== 'oversized') return;
  if (!overBlock) {
    delete fm[EMBED_SKIP_KEY];
    if ((fm[CONTENT_FLAG_KEY] as { reason?: unknown } | undefined)?.reason === 'oversized') delete fm[CONTENT_FLAG_KEY];
  }
  await rewritePage(engine, page, snapshot, fm, managed);
}

async function rewritePage(engine: BrainEngine, page: PageRef, snapshot: NonNullable<Awaited<ReturnType<typeof materializedSnapshot>>>, fm: Record<string, unknown>, managed: boolean): Promise<void> {
  const markdown = serializeMarkdown(fm, snapshot.page.compiled_truth ?? '', snapshot.page.timeline ?? '', {
    type: (snapshot.page.type as PageType) ?? 'note', title: snapshot.page.title ?? '', tags: snapshot.tags,
  });
  // GST-4056: only the oversized marker changes, so the page keeps the verified author of the snapshot's text, and the
  // rewrite lands only on that revision.
  const author = await verifiedContentAuthor(engine, page.id, snapshot.revision);
  if (!managed) {
    await importFromContent(engine, page.slug, markdown, { sourceId: page.source_id, noEmbed: true, forceRechunk: true, preserveGateMarkers: true, content_author: author,
      expectedBaseRevision: snapshot.revision });
    return;
  }
  const config = loadConfig() ?? { engine: engine.kind };
  const ctx = { engine, config, remote: false, dryRun: false, sourceId: page.source_id, writeWaitMs: resolveCliWriteWaitMs({ config }),
    logger: { info: () => {}, warn: (m: string) => console.error(m), error: (m: string) => console.error(m) } } as unknown as OperationContext;
  await submitPageMutation(ctx, { operation: 'put_page', managedFileImport: true, params: { slug: page.slug, source_id: page.source_id, content: markdown,
    kind: 'managed_quarantine_clear', expected_revision: snapshot.revision, request_id: randomUUID(), ...(author ? { content_author: author } : {}) } });
}

const SAVES_PER_RUN = 20;

/**
 * For the stale run: takes the outdated mark off pages that `clearOutdatedSizeMarks` leaves alone, by saving them again
 * without it. The save carries its own proof that page and file agree, so a file Git doesn't hold yet is no obstacle, and
 * it is refused when the file was edited since. Each page is tried once a day. Returns how many it saved.
 */
export async function saveWithoutSizeMark(engine: BrainEngine, pages: readonly PageRef[]): Promise<number> {
  const managed = await managedPersistenceEnabled(engine);
  let saved = 0, tried = 0;
  for (const page of pages) {
    if (tried >= SAVES_PER_RUN) break;
    const [recent] = await engine.executeRaw(`SELECT 1 AS n FROM persistence_requests WHERE source_id = $1 AND slug = $2 AND created_at > now() - interval '1 day'
      AND intent->>'kind' = 'managed_quarantine_clear' LIMIT 1`, [page.source_id, page.slug]);
    if (recent) continue;
    tried++;
    try {
      await rewriteFromSnapshot(engine, page, managed, false);
      await queueUnmarkedPages(engine, [page.id]);
      saved++;
    } catch (error) {
      process.stderr.write(`[embed] ${page.source_id}/${page.slug} keeps an old size mark: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 300)}\n`);
    }
  }
  return saved;
}

export async function runOversizedBackfill(engine: BrainEngine, opts: {
  dryRun?: boolean; sourceId?: string; limit?: number; deadlineMs?: number; now?: () => number;
  onPage?: (page: { slug: string; source_id: string; bytes: number }) => void;
} = {}): Promise<OversizedBackfillReceipt> {
  const now = opts.now ?? Date.now;
  const started = now();
  const block = await effectiveBytesBlock(engine);
  const before = await countMarked(engine, block, opts.sourceId);
  const embeddingEnabled = loadConfig()?.embedding_disabled !== true;
  const scope = opts.sourceId ? ['--source', opts.sourceId] : [];
  const receipt: OversizedBackfillReceipt = {
    dry_run: opts.dryRun === true, block_bytes: block, candidates: before.candidates, reindexed: 0, held_for_approval: 0, failed: [],
    remaining: before.candidates, over_block: before.over, rechunked_over_block: 0, chunks_pending_embedding: 0, estimated_usd: null, embedding_enabled: embeddingEnabled,
    commands: { finish: ['gbrain', 'reindex', '--oversized', ...scope], approve: null,
      preview: ['gbrain', 'embed', '--held', ...scope, '--dry-run'] }, approvals: [],
  };
  const managed = !receipt.dry_run && await managedPersistenceEnabled(engine);
  const touched: number[] = [];
  let pendingChars = 0;
  let afterId = 0;
  let attempted = 0;
  while (opts.limit === undefined || attempted < opts.limit) {
    const batch = await listCandidates(engine, block, { sourceId: opts.sourceId, afterId, limit: Math.min(100, (opts.limit ?? Infinity) - attempted) });
    if (batch.length === 0) break;
    for (const page of batch) {
      if (attempted > 0 && opts.deadlineMs !== undefined && now() - started >= opts.deadlineMs) break;
      afterId = page.id;
      attempted++;
      opts.onPage?.(page);
      const overBlock = page.bytes > block;
      if (receipt.dry_run) {
        if (overBlock) { receipt.rechunked_over_block++; continue; }
        if (page.held) receipt.held_for_approval++;
        pendingChars += page.bytes;
        continue;
      }
      try {
        await reindexPage(engine, page, managed, block);
        receipt.reindexed++;
        if (overBlock) { receipt.rechunked_over_block++; continue; }
        touched.push(page.id);
        await queueUnmarkedPages(engine, [page.id]);
        if (page.held) receipt.held_for_approval++;
      } catch (error) {
        receipt.failed.push({ slug: page.slug, source_id: page.source_id, error: (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300) });
      }
    }
    if (opts.deadlineMs !== undefined && now() - started >= opts.deadlineMs) break;
  }
  if (touched.length) {
    const [pending] = await engine.executeRaw<{ chunks: number; chars: number }>(`SELECT COUNT(*)::int AS chunks, COALESCE(SUM(length(chunk_text)), 0)::bigint AS chars
      FROM content_chunks WHERE page_id = ANY($1::int[]) AND embedded_at IS NULL`, [touched]);
    receipt.chunks_pending_embedding = Number(pending?.chunks ?? 0);
    pendingChars = Number(pending?.chars ?? 0);
  }
  receipt.remaining = receipt.dry_run ? before.candidates : (await countMarked(engine, block, opts.sourceId)).candidates;
  if (embeddingEnabled) receipt.estimated_usd = estimatePageEmbedUsd(pendingChars, currentEmbeddingSignature());
  const found = embeddingEnabled && receipt.held_for_approval && !receipt.dry_run
    ? await budgetLimitedReport(engine, { ...(opts.sourceId ? { sourceId: opts.sourceId } : {}), signature: currentEmbeddingSignature() }) : null;
  if (found) {
    receipt.commands.approve = found.report.by_source[0]!.fix.argv!;
    receipt.approvals = found.report.by_source.map(s => s.fix.command!);
  }
  return receipt;
}

/** Human lines for a receipt (stdout of `gbrain reindex --oversized` and post-upgrade). */
export function formatOversizedBackfillReceipt(r: OversizedBackfillReceipt): string[] {
  const lines = [`[reindex --oversized] ${r.dry_run ? 'Would re-index' : 'Re-indexed'} ${r.dry_run ? r.candidates : r.reindexed} size-skipped page(s)`
    + `${r.dry_run ? '' : `; ${r.chunks_pending_embedding} chunk(s) are keyword-searchable now and wait for embedding`}.`];
  if (r.failed.length) lines.push(`  ${r.failed.length} page(s) failed (first: ${r.failed[0].source_id}/${r.failed[0].slug}: ${r.failed[0].error}); rerun: ${r.commands.finish.join(' ')}`);
  if (!r.dry_run && r.remaining > r.failed.length) lines.push(`  ${r.remaining} page(s) remain; continue with: ${r.commands.finish.join(' ')}`);
  if (r.over_block) lines.push(`  ${r.over_block} page(s) get no vectors: they are over content_sanity.bytes_block (${r.block_bytes} bytes)`
    + `${r.rechunked_over_block ? `; ${r.rechunked_over_block} of them ${r.dry_run ? 'would be' : 'were'} re-chunked for keyword search` : ''}. Chunks keep them in keyword search.`);
  if (!r.embedding_enabled) lines.push('  Embeddings are off on this brain, so keyword search is the whole result; nothing is spent.');
  else if (r.held_for_approval) {
    lines.push(`  ${r.held_for_approval} large page(s) wait for approval before embedding (about $${(r.estimated_usd ?? 0).toFixed(2)} in total). `
      + `Preview: ${r.commands.preview.join(' ')}${r.approvals.length ? `; with the user's agreement, approve one source at a time: ${r.approvals.join('; ')}` : ''}`);
  } else if (r.estimated_usd !== null && r.chunks_pending_embedding) {
    lines.push(`  The embedding sweep embeds them under the existing caps (about $${r.estimated_usd.toFixed(2)}).`);
  }
  return lines;
}

/**
 * `gbrain post-upgrade`: a two-minute backfill pass, then the receipt, then the
 * first portion of what an older gbrain held for approval opens
 * (embedding-release.ts). Where that must ask, an [AGENT] block puts the amount
 * to the user once, before anything is spent. Best-effort: never blocks upgrade.
 */
export async function printOversizedBackfillUpgradeNotice(engine: BrainEngine): Promise<void> {
  try {
    const lines: string[] = [];
    if ((await countMarked(engine, await effectiveBytesBlock(engine), undefined)).candidates > 0) {
      lines.push('', ...formatOversizedBackfillReceipt(await runOversizedBackfill(engine, { deadlineMs: 120_000 })));
    }
    await releaseForStaleRun(engine);
    const ask = await takeReleaseAskNotice(engine, 'post-upgrade');
    if (ask) {
      const [{ directiveBlock }, { isHumanStdout }] = await Promise.all([import('./agent-markers.ts'), import('./interaction.ts')]);
      lines.push(...directiveBlock({
        ask: 'Embed the saved pages that wait for approval now?',
        why: ask.why,
        risk: 'Calls the paid embedding provider; each run is capped by --max-usd and each page by embed.max_usd_per_page (the lowest cap wins).',
        consent: 'paid',
        actor: 'user',
        next: 'ask_user',
        if_yes: 'Preview: gbrain embed --held --dry-run. Then, one source at a time, run the approve command the preview prints.',
        if_no: 'Nothing to do: the pages stay keyword-searchable and doctor lists them under partial_embedding.',
        verify: 'gbrain doctor --only partial_embedding --json',
      }, { showUser: ask.fix!.user_message!, human: isHumanStdout() }).trimEnd().split('\n'));
    }
    for (const line of lines) console.log(line);
  } catch (error) {
    console.error(`[gbrain] The oversized-page backfill did not finish (${error instanceof Error ? error.message.split('\n')[0] : String(error)}); run gbrain reindex --oversized.`);
  }
}
