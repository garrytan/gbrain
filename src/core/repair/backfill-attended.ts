/**
 * Deterministic, zero-LLM, chunked, keyset-paginated backfill for canonical
 * person --attended--> meeting/transcript edges (GST-5469 / GST-5452 Item 1).
 *
 * Guarantees:
 * - Dry-run by default; mutates only when apply: true.
 * - Streams eligible pages via keyset cursor (pages.id > after) in bounded chunks.
 * - Uses short per-batch addLinksBatch transactions (no long table/row locks).
 * - Additive & idempotent: never deletes or overwrites existing edges, never mutates
 *   pages rows or markdown files on disk (safe on both git-backed and repo-less brains).
 * - Segmented large pages stream block-by-block through extractSegmentedPageLinks.
 * - Strict exact/unambiguous identity matching only; logs ambiguous hits without guessing.
 */
import type { BrainEngine, LinkBatchInput } from '../engine.ts';
import type { PageType } from '../types.ts';
import {
  buildPersonAttendanceIndex,
  type PersonAttendanceIndex,
} from '../attendance-extraction.ts';
import {
  extractPageLinks,
  type LinkExtractionPack,
  type SlugResolver,
} from '../link-extraction.ts';
import { OperationError } from '../ops/contract.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { extractSegmentedPageLinks } from '../page-body/segment-links.ts';
import { pageSnapshotKey } from '../page-snapshot-batch.ts';
import { projectPageText } from '../page-window/document.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';
import { ownsAttendanceInference } from '../schema-pack/link-inference.ts';
import { withoutGuestSources } from '../guests/derived.ts';
import { isQuarantined } from '../quarantine.ts';
import { isValidSourceId } from '../source-id.ts';
import {
  listBackfillSources,
  loadAttendanceOriginBatch,
  loadExistingAttendedPairs,
  loadLivePersonEndpointKeys,
  loadSourcePeopleForBackfill,
  loadUnchangedOriginKeys,
  type BackfillOriginRow,
} from '../engine-sql/attendance-backfill.ts';

export const DEFAULT_BACKFILL_BATCH_SIZE = 100;
export const MAX_BACKFILL_BATCH_SIZE = 500;
const MAX_SAMPLES = 25;

export interface BackfillAttendedOpts {
  apply?: boolean;
  sourceId?: string;
  batchSize?: number;
  limit?: number;
  after?: number;
  onBatch?: (info: { batch: number; pagesScanned: number; edgesPlanned: number; edgesInserted: number; lastId: number }) => void;
}

export interface BackfillAmbiguousSample {
  source_id: string;
  slug: string;
  raw: string;
  source: string;
}

export interface BackfillEdgeSample {
  source_id: string;
  from_slug: string;
  to_slug: string;
  link_source: string;
  origin_field: string | null;
}

export interface BackfillAttendedResult {
  kind: 'backfill-attended';
  mode: 'dry_run' | 'apply';
  source_ids: string[];
  batch_size: number;
  after: number;
  limit: number | null;
  pages_scanned: number;
  pages_matched: number;
  pages_with_missing_edges: number;
  segmented_pages_scanned: number;
  edges_already_present: number;
  edges_to_insert: number;
  edges_inserted: number;
  skipped_ambiguous: number;
  skipped_unmatched: number;
  batches: number;
  complete: boolean;
  next_after: number | null;
  pack_preserved_sources: string[];
  ambiguous_samples: BackfillAmbiguousSample[];
  sample_edges: BackfillEdgeSample[];
}

interface SourceBackfillContext {
  sourceId: string;
  index: PersonAttendanceIndex;
  personSlugs: Set<string>;
  pack: LinkExtractionPack | null;
  packOwnsAttendance: boolean;
}

interface ResolutionTelemetry {
  sourceId: string;
  slug: string;
  ambiguous: number;
  unmatched: number;
  ambiguousSamples: BackfillAmbiguousSample[];
  seenAmbiguous: Set<string>;
  seenUnmatched: Set<string>;
}

function makeBackfillResolver(ctx: SourceBackfillContext, telemetry: ResolutionTelemetry): SlugResolver {
  return {
    async resolveAttendance(name: string, dirHint?: string | string[]): Promise<string | null> {
      const res = ctx.index.resolve(name, dirHint, ctx.sourceId);
      if (res.status === 'matched') return res.slug;
      if (res.status === 'ambiguous') {
        const key = `${telemetry.slug}\0${name.trim().toLowerCase()}`;
        if (!telemetry.seenAmbiguous.has(key)) {
          telemetry.seenAmbiguous.add(key);
          telemetry.ambiguous++;
          if (telemetry.ambiguousSamples.length < MAX_SAMPLES) {
            telemetry.ambiguousSamples.push({
              source_id: telemetry.sourceId,
              slug: telemetry.slug,
              raw: name.slice(0, 120),
              source: res.reason,
            });
          }
        }
      } else if (res.status === 'unmatched') {
        const key = `${telemetry.slug}\0${name.trim().toLowerCase()}`;
        if (!telemetry.seenUnmatched.has(key)) {
          telemetry.seenUnmatched.add(key);
          telemetry.unmatched++;
        }
      }
      return null;
    },
    async resolve(name: string, dirHint?: string | string[]): Promise<string | null> {
      const res = ctx.index.resolve(name, dirHint, ctx.sourceId);
      return res.status === 'matched' ? res.slug : null;
    },
  };
}

async function loadSourceContext(engine: BrainEngine, sourceId: string): Promise<SourceBackfillContext> {
  const [peopleRows, resolvedPack] = await Promise.all([
    loadSourcePeopleForBackfill(engine, sourceId),
    loadActivePackForEngine(engine, { remote: false, sourceId }),
  ]);
  const pack = resolvedPack.manifest;
  const personSlugs = new Set(peopleRows.map(p => p.slug));
  const index = buildPersonAttendanceIndex(peopleRows.map(p => ({
    id: p.id,
    slug: p.slug,
    title: p.title,
    email: p.email,
    emails: p.emails,
    aliases: p.aliases,
    extraAliases: Array.isArray(p.page_aliases) ? p.page_aliases.filter((v): v is string => typeof v === 'string') : undefined,
  })));
  return {
    sourceId,
    index,
    personSlugs,
    pack,
    packOwnsAttendance: ownsAttendanceInference(pack),
  };
}

function validateBackfillOpts(opts: BackfillAttendedOpts): { batchSize: number; after: number; limit: number | null } {
  if (opts.sourceId !== undefined && !isValidSourceId(opts.sourceId)) {
    throw new OperationError('invalid_params', `Invalid source ID '${opts.sourceId}'.`, 'Pass a valid source ID from: gbrain sources list');
  }
  const batchSize = opts.batchSize ?? DEFAULT_BACKFILL_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BACKFILL_BATCH_SIZE) {
    throw new OperationError(
      'invalid_params',
      `--batch-size must be an integer between 1 and ${MAX_BACKFILL_BATCH_SIZE} (got ${String(opts.batchSize)}).`,
      'Pass --batch-size 100 (or any integer from 1 to 500).',
    );
  }
  const after = opts.after ?? 0;
  if (!Number.isSafeInteger(after) || after < 0) {
    throw new OperationError('invalid_params', `--after must be a non-negative page id (got ${String(opts.after)}).`, 'Pass the next_after id from the previous run.');
  }
  const limit = opts.limit ?? null;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new OperationError('invalid_params', `--limit must be a positive integer (got ${String(opts.limit)}).`, 'Pass --limit 250 or omit it to scan all pages.');
  }
  return { batchSize, after, limit };
}

interface PlannedEdge {
  row: LinkBatchInput;
  priority: number;
}

async function extractOriginAttendedRows(
  engine: BrainEngine,
  row: BackfillOriginRow,
  ctx: SourceBackfillContext,
  inlineSnapshots: ReadonlyMap<string, NonNullable<Awaited<ReturnType<BrainEngine['readPageSnapshot']>>>>,
  telemetry: ResolutionTelemetry,
): Promise<{ planned: Map<string, PlannedEdge>; segmented: boolean }> {
  const resolver = makeBackfillResolver(ctx, telemetry);
  const targetType = (targetSlug: string) => (ctx.personSlugs.has(targetSlug) ? 'person' : 'other');
  const segmented = isSegmentedPage(row);

  let extracted: Awaited<ReturnType<typeof extractPageLinks>>;
  if (segmented) {
    extracted = await extractSegmentedPageLinks(
      engine,
      { id: row.id, slug: row.slug, source_id: row.source_id, type: row.type as PageType, frontmatter: row.frontmatter },
      resolver,
      { pack: ctx.pack, targetType },
    );
  } else {
    const snap = inlineSnapshots.get(pageSnapshotKey(row.source_id, row.slug));
    const bodyText = snap ? projectPageText(snap.page, true).text : '';
    extracted = await extractPageLinks(
      row.slug,
      bodyText,
      row.frontmatter,
      row.type as PageType,
      resolver,
      { pack: ctx.pack, targetType },
    );
  }

  const planned = new Map<string, PlannedEdge>();
  for (const cand of extracted.candidates) {
    let personSlug: string | null = null;
    let linkSource = 'markdown';
    let originField: string | null = null;
    let priority = 1;

    if (cand.canonicalAttendance && cand.targetSlug !== row.slug && ctx.personSlugs.has(cand.targetSlug)) {
      personSlug = cand.targetSlug;
      linkSource = cand.linkSource ?? 'markdown';
      priority = 1;
    } else if (
      cand.linkType === 'attended'
      && cand.fromSlug
      && cand.targetSlug === row.slug
      && cand.fromSlug !== row.slug
      && ctx.personSlugs.has(cand.fromSlug)
    ) {
      personSlug = cand.fromSlug;
      linkSource = cand.linkSource ?? 'frontmatter';
      originField = cand.originField ?? null;
      priority = linkSource === 'frontmatter' ? 2 : 1;
    }

    if (!personSlug) continue;
    const prev = planned.get(personSlug);
    if (prev && prev.priority >= priority) continue;
    planned.set(personSlug, {
      priority,
      row: {
        from_slug: personSlug,
        to_slug: row.slug,
        from_source_id: row.source_id,
        to_source_id: row.source_id,
        link_type: 'attended',
        context: cand.context,
        link_source: linkSource,
        origin_slug: row.slug,
        origin_source_id: row.source_id,
        ...(originField ? { origin_field: originField } : {}),
      },
    });
  }

  return { planned, segmented };
}

/**
 * Run a deterministic, zero-LLM, keyset-chunked backfill of canonical attended edges.
 * Dry-run unless opts.apply === true.
 */
export async function runBackfillAttended(
  engine: BrainEngine,
  opts: BackfillAttendedOpts = {},
): Promise<BackfillAttendedResult> {
  const { batchSize, after, limit } = validateBackfillOpts(opts);
  const apply = opts.apply === true;
  const rawSourceIds = await listBackfillSources(engine, opts.sourceId);
  const sourceIds = await withoutGuestSources(engine, 'extract', rawSourceIds, id => id);

  const sourceContexts = new Map<string, SourceBackfillContext>();
  const packPreservedSources = new Set<string>();
  const ambiguousSamples: BackfillAmbiguousSample[] = [];
  const sampleEdges: BackfillEdgeSample[] = [];

  let cursor = after;
  let batches = 0;
  let pagesScanned = 0;
  let pagesMatched = 0;
  let pagesWithMissingEdges = 0;
  let segmentedPagesScanned = 0;
  let edgesAlreadyPresent = 0;
  let edgesToInsert = 0;
  let edgesInserted = 0;
  let skippedAmbiguous = 0;
  let skippedUnmatched = 0;
  let complete = false;

  const getContext = async (sourceId: string): Promise<SourceBackfillContext> => {
    const existing = sourceContexts.get(sourceId);
    if (existing) return existing;
    const loaded = await loadSourceContext(engine, sourceId);
    sourceContexts.set(sourceId, loaded);
    if (loaded.packOwnsAttendance) packPreservedSources.add(sourceId);
    return loaded;
  };

  while (true) {
    const remaining = limit === null ? batchSize : Math.min(batchSize, limit - pagesScanned);
    if (remaining <= 0) break;

    const batch = await loadAttendanceOriginBatch(engine, {
      sourceIds,
      afterId: cursor,
      batchSize: remaining,
    });
    if (batch.length === 0) {
      complete = true;
      break;
    }

    batches++;
    cursor = batch.at(-1)!.id;
    const existingPairs = await loadExistingAttendedPairs(engine, batch.map(r => r.id));

    const inlineRefs = batch
      .filter(r => !isSegmentedPage(r))
      .map(r => ({ slug: r.slug, sourceId: r.source_id }));
    const inlineSnapshots = new Map<string, NonNullable<Awaited<ReturnType<BrainEngine['readPageSnapshot']>>>>();
    for (let offset = 0; offset < inlineRefs.length;) {
      const part = await engine.readPageSnapshotsBatch(inlineRefs.slice(offset));
      for (const [k, snap] of part.snapshots) {
        if (snap) inlineSnapshots.set(k, snap);
      }
      if (part.covered === 0) {
        const ref = inlineRefs[offset]!;
        const single = await engine.readPageSnapshot(ref.slug, { sourceId: ref.sourceId });
        if (single) inlineSnapshots.set(pageSnapshotKey(ref.sourceId, ref.slug), single);
        offset++;
      } else {
        offset += part.covered;
      }
    }

    const batchInserts: LinkBatchInput[] = [];
    const batchOrigins = new Map<string, { sourceId: string; slug: string; revision: string }>();

    for (const row of batch) {
      pagesScanned++;
      if (isQuarantined(row.frontmatter)) continue;
      const ctx = await getContext(row.source_id);
      if (ctx.packOwnsAttendance) continue;

      const telemetry: ResolutionTelemetry = {
        sourceId: row.source_id,
        slug: row.slug,
        ambiguous: 0,
        unmatched: 0,
        ambiguousSamples,
        seenAmbiguous: new Set(),
        seenUnmatched: new Set(),
      };

      const { planned, segmented } = await extractOriginAttendedRows(engine, row, ctx, inlineSnapshots, telemetry);
      if (segmented) segmentedPagesScanned++;
      skippedAmbiguous += telemetry.ambiguous;
      skippedUnmatched += telemetry.unmatched;

      if (planned.size > 0) pagesMatched++;

      let missingForPage = 0;
      for (const [personSlug, { row: linkRow }] of planned) {
        if (existingPairs.has(`${row.id}\0${personSlug}`)) {
          edgesAlreadyPresent++;
          continue;
        }
        missingForPage++;
        edgesToInsert++;
        batchInserts.push(linkRow);
        const snapRev = inlineSnapshots.get(pageSnapshotKey(row.source_id, row.slug))?.revision ?? row.knowledge_revision;
        batchOrigins.set(`${row.source_id}\0${row.slug}`, { sourceId: row.source_id, slug: row.slug, revision: snapRev });
        if (sampleEdges.length < MAX_SAMPLES) {
          sampleEdges.push({
            source_id: row.source_id,
            from_slug: personSlug,
            to_slug: row.slug,
            link_source: linkRow.link_source ?? 'markdown',
            origin_field: linkRow.origin_field ?? null,
          });
        }
      }
      if (missingForPage > 0) pagesWithMissingEdges++;
    }

    if (apply && batchInserts.length > 0) {
      const inserted = await engine.transaction(async tx => {
        const unchangedOrigins = await loadUnchangedOriginKeys(tx, [...batchOrigins.values()]);
        const personKeys = [...new Map(batchInserts.map(r => [
          `${r.from_source_id ?? 'default'}\0${r.from_slug}`,
          { sourceId: r.from_source_id ?? 'default', slug: r.from_slug },
        ])).values()];
        const livePeople = await loadLivePersonEndpointKeys(tx, personKeys);
        const verified = batchInserts.filter(r =>
          unchangedOrigins.has(`${r.origin_source_id ?? 'default'}\0${r.origin_slug ?? r.to_slug}`)
          && livePeople.has(`${r.from_source_id ?? 'default'}\0${r.from_slug}`),
        );
        if (verified.length === 0) return 0;
        return tx.addLinksBatch(verified, { auditSite: 'addLinksBatch' });
      });
      edgesInserted += inserted;
    }

    opts.onBatch?.({
      batch: batches,
      pagesScanned,
      edgesPlanned: edgesToInsert,
      edgesInserted,
      lastId: cursor,
    });

    if (batch.length < remaining) {
      complete = true;
      break;
    }
    if (limit !== null && pagesScanned >= limit) {
      const probe = await loadAttendanceOriginBatch(engine, {
        sourceIds,
        afterId: cursor,
        batchSize: 1,
      });
      complete = probe.length === 0;
      break;
    }
  }

  return {
    kind: 'backfill-attended',
    mode: apply ? 'apply' : 'dry_run',
    source_ids: sourceIds,
    batch_size: batchSize,
    after,
    limit,
    pages_scanned: pagesScanned,
    pages_matched: pagesMatched,
    pages_with_missing_edges: pagesWithMissingEdges,
    segmented_pages_scanned: segmentedPagesScanned,
    edges_already_present: edgesAlreadyPresent,
    edges_to_insert: edgesToInsert,
    edges_inserted: edgesInserted,
    skipped_ambiguous: skippedAmbiguous,
    skipped_unmatched: skippedUnmatched,
    batches,
    complete,
    next_after: complete ? null : cursor,
    pack_preserved_sources: [...packPreservedSources].sort(),
    ambiguous_samples: ambiguousSamples,
    sample_edges: sampleEdges,
  };
}
