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
  collapseRetiredAttendancePeople,
  type PersonAttendanceIndex,
} from '../attendance-extraction.ts';
import { beliefCoveredSources, unmanagedBeliefPoint } from '../belief/projection-point.ts';
import {
  extractPageLinks,
  isGlobalBasenameEnabled,
  type LinkExtractionPack,
  type SlugResolver,
} from '../link-extraction.ts';
import { OperationError } from '../ops/contract.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { extractSegmentedPageLinks } from '../page-body/segment-links.ts';
import { pageSnapshotKey } from '../page-snapshot-batch.ts';
import { REVISION_BACKFILL_PENDING } from '../page-state/types.ts';
import { projectPageText } from '../page-window/document.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';
import { ownsAttendanceInference } from '../schema-pack/link-inference.ts';
import { buildSourceLocalReferenceIndex } from '../source-local-reference-index.ts';
import { withoutGuestSources } from '../guests/derived.ts';
import { isQuarantined } from '../quarantine.ts';
import { isValidSourceId } from '../source-id.ts';
import { attachCanonicalTargetResolver } from '../entities/resolve.ts';
import {
  listBackfillSources,
  loadAttendanceOriginBatch,
  loadExistingAttendedPairs,
  loadLivePersonEndpointKeys,
  loadSourcePeopleForBackfill,
  loadSourceRetiredRedirectsForBackfill,
  loadUnchangedOriginKeys,
  loadUnchangedRetiredPersonKeys,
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
  basenameMatches: (name: string) => string[];
  retiredToLive: Map<string, string | null>;
  retiredContributorsByLive: Map<string, Array<{ sourceId: string; slug: string; revision: string | null }>>;
  personSlugs: Set<string>;
  personRevisions: Map<string, string | null>;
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
  return attachCanonicalTargetResolver({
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
    async resolveBasenameMatches(name: string): Promise<string[]> {
      return ctx.basenameMatches(name);
    },
  }, async (slugs) => {
    const live = new Set<string>();
    const deadEnds: string[] = [];
    for (const s of slugs) {
      const target = ctx.retiredToLive.get(s) ?? null;
      if (target) live.add(target);
      else deadEnds.push(s);
    }
    return { live: [...live], hasDeadEnd: deadEnds.length > 0, deadEnds };
  });
}

async function loadSourceContext(engine: BrainEngine, sourceId: string): Promise<SourceBackfillContext> {
  const [peopleRows, retiredRedirectRows, resolvedPack] = await Promise.all([
    loadSourcePeopleForBackfill(engine, sourceId),
    loadSourceRetiredRedirectsForBackfill(engine, sourceId),
    loadActivePackForEngine(engine, { remote: false, sourceId }),
  ]);
  const pack = resolvedPack.manifest;
  const allPagesBySlug = new Map<string, { slug: string; type?: string; canonical?: unknown; status?: unknown; superseded_by?: unknown; merged_into?: unknown }>();
  for (const r of retiredRedirectRows) allPagesBySlug.set(r.slug, r);
  const personInputs = peopleRows.map(p => ({
    id: p.id,
    slug: p.slug,
    type: 'person',
    title: p.title,
    email: p.email,
    emails: p.emails,
    aliases: p.aliases,
    extraAliases: Array.isArray(p.page_aliases) ? p.page_aliases.filter((v): v is string => typeof v === 'string') : undefined,
    canonical: p.canonical,
    status: p.status,
    superseded_by: p.superseded_by,
    merged_into: p.merged_into,
  }));
  for (const p of personInputs) allPagesBySlug.set(p.slug, p);
  const collapsed = collapseRetiredAttendancePeople(personInputs, allPagesBySlug);
  const liveRows = peopleRows.filter(p => collapsed.retiredToLive.get(p.slug) === p.slug);
  const personSlugs = new Set(liveRows.map(p => p.slug));
  const allRevisions = new Map<string, string | null>();
  for (const r of retiredRedirectRows) allRevisions.set(r.slug, r.knowledge_revision ?? null);
  for (const p of peopleRows) allRevisions.set(p.slug, p.knowledge_revision ?? null);
  const personRevisions = new Map(liveRows.map(p => [p.slug, p.knowledge_revision ?? null]));
  const retiredContributorsByLive = new Map<string, Array<{ sourceId: string; slug: string; revision: string | null }>>();
  for (const [liveSlug, retiredSlugs] of collapsed.retiredContributorsByLive) {
    retiredContributorsByLive.set(
      liveSlug,
      retiredSlugs.map(slug => ({ sourceId, slug, revision: allRevisions.get(slug) ?? null })),
    );
  }
  const localRefIndex = buildSourceLocalReferenceIndex(peopleRows.map(p => ({
    slug: p.slug,
    source_id: sourceId,
    type: 'person',
    title: p.title,
    aliases: p.aliases,
    knowledge_revision: p.knowledge_revision ?? '',
  })));
  const index = buildPersonAttendanceIndex(collapsed.people);
  return {
    sourceId,
    index,
    basenameMatches: name => localRefIndex.basenameMatches(name),
    retiredToLive: collapsed.retiredToLive,
    retiredContributorsByLive,
    personSlugs,
    personRevisions,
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

function normalizeSnapRevision(rev: string | null | undefined): string | null {
  if (!rev || rev === REVISION_BACKFILL_PENDING) return null;
  return rev;
}

async function extractOriginAttendedRows(
  engine: BrainEngine,
  row: BackfillOriginRow,
  ctx: SourceBackfillContext,
  inlineSnapshots: ReadonlyMap<string, NonNullable<Awaited<ReturnType<BrainEngine['readPageSnapshot']>>>>,
  globalBasename: boolean,
  telemetry: ResolutionTelemetry,
): Promise<{ planned: Map<string, PlannedEdge>; segmented: boolean; revision: string | null; staleSnapshot: boolean }> {
  const resolver = makeBackfillResolver(ctx, telemetry);
  const targetType = (targetSlug: string, targetSourceId?: string) =>
    (!targetSourceId || targetSourceId === row.source_id) && ctx.personSlugs.has(targetSlug) ? 'person' : 'other';
  const segmented = isSegmentedPage(row);
  const expectedRev = row.knowledge_revision ?? null;

  let extracted: Awaited<ReturnType<typeof extractPageLinks>>;
  if (segmented) {
    extracted = await extractSegmentedPageLinks(
      engine,
      { id: row.id, slug: row.slug, source_id: row.source_id, type: row.type as PageType, frontmatter: row.frontmatter },
      resolver,
      { pack: ctx.pack, targetType, globalBasename },
    );
  } else {
    const snap = inlineSnapshots.get(pageSnapshotKey(row.source_id, row.slug));
    if (!snap || normalizeSnapRevision(snap.revision) !== expectedRev) {
      return { planned: new Map(), segmented: false, revision: expectedRev, staleSnapshot: true };
    }
    const snapFm = snap.page.frontmatter && typeof snap.page.frontmatter === 'object' ? snap.page.frontmatter : {};
    if (isQuarantined(snapFm)) {
      return { planned: new Map(), segmented: false, revision: expectedRev, staleSnapshot: true };
    }
    const bodyText = projectPageText(snap.page, true).text;
    extracted = await extractPageLinks(
      row.slug,
      bodyText,
      snapFm,
      snap.page.type as PageType,
      resolver,
      { pack: ctx.pack, targetType, globalBasename },
    );
  }

  const planned = new Map<string, PlannedEdge>();
  for (const cand of extracted.candidates) {
    if (cand.targetSourceId && cand.targetSourceId !== row.source_id) continue;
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
        resolution_type: 'unqualified',
        ...(originField ? { origin_field: originField } : {}),
      },
    });
  }

  return { planned, segmented, revision: expectedRev, staleSnapshot: false };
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
  const globalBasename = await isGlobalBasenameEnabled(engine);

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
    const batchOrigins = new Map<string, { sourceId: string; slug: string; revision: string | null }>();
    const batchPeople = new Map<string, { sourceId: string; slug: string; revision: string | null }>();
    const batchRedirectRefs = new Map<string, { sourceId: string; slug: string; revision: string | null }>();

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

      const { planned, segmented, revision, staleSnapshot } = await extractOriginAttendedRows(
        engine, row, ctx, inlineSnapshots, globalBasename, telemetry,
      );
      if (staleSnapshot) continue;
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
        batchOrigins.set(`${row.source_id}\0${row.slug}`, { sourceId: row.source_id, slug: row.slug, revision });
        batchPeople.set(`${row.source_id}\0${personSlug}`, {
          sourceId: row.source_id,
          slug: personSlug,
          revision: ctx.personRevisions.get(personSlug) ?? null,
        });
        for (const contrib of ctx.retiredContributorsByLive.get(personSlug) ?? []) {
          batchRedirectRefs.set(`${contrib.sourceId}\0${contrib.slug}`, contrib);
        }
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
      const beliefPoints: ReturnType<typeof unmanagedBeliefPoint>[] = [];
      const bySource = new Map<string, LinkBatchInput[]>();
      for (const r of batchInserts) {
        const sid = r.origin_source_id ?? 'default';
        const arr = bySource.get(sid) ?? [];
        arr.push(r);
        bySource.set(sid, arr);
      }
      const sortedSources = [...bySource.keys()].sort();
      const inserted = await engine.transaction(async tx => {
        const covered = await beliefCoveredSources(tx, sortedSources);
        let total = 0;
        for (const sid of sortedSources) {
          const rowsForSource = bySource.get(sid)!;
          const originsForSource = [...batchOrigins.values()].filter(o => o.sourceId === sid);
          const peopleForSource = [...batchPeople.values()].filter(p => p.sourceId === sid);
          const redirectRefsForSource = [...batchRedirectRefs.values()].filter(r => r.sourceId === sid);
          const ctxForSource = await getContext(sid);
          const validateAndInsert = async () => {
            const unchangedOrigins = await loadUnchangedOriginKeys(tx, originsForSource);
            const livePeople = await loadLivePersonEndpointKeys(tx, peopleForSource);
            const unchangedRedirects = redirectRefsForSource.length > 0
              ? await loadUnchangedRetiredPersonKeys(tx, redirectRefsForSource)
              : null;
            const verified = rowsForSource.filter(r => {
              const fromSid = r.from_source_id ?? 'default';
              const contribs = ctxForSource.retiredContributorsByLive.get(r.from_slug);
              return unchangedOrigins.has(`${r.origin_source_id ?? 'default'}\0${r.origin_slug ?? r.to_slug}`)
                && livePeople.has(`${fromSid}\0${r.from_slug}`)
                && (!contribs || contribs.every(c => unchangedRedirects?.has(`${c.sourceId}\0${c.slug}`)));
            });
            if (verified.length === 0) return 0;
            return tx.addLinksBatch(verified, { auditSite: 'addLinksBatch' });
          };
          if (covered.has(sid)) {
            // Acquire belief-point FOR UPDATE page guards BEFORE FOR SHARE validation to prevent lock-upgrade deadlock.
            const slugsForSource = [...new Set(rowsForSource.map(r => r.origin_slug ?? r.to_slug))].sort();
            const point = unmanagedBeliefPoint(sid, slugsForSource, 'backfill_attended');
            beliefPoints.push(point);
            total += await point.run(tx, validateAndInsert);
          } else {
            total += await validateAndInsert();
          }
        }
        return total;
      });
      for (const point of beliefPoints) await point.commit(engine);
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
