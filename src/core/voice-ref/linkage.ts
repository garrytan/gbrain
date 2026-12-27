import type { BrainEngine } from '../engine.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { isValidSourceId } from '../source-id.ts';
import {
  VOICE_REF_RAW_SOURCE,
  VOICE_TURN_ID_RE,
  isVoiceRef,
  voiceOriginIdentityFields,
  type VoiceIdentityField,
  type VoiceOriginatingEvent,
} from './identity.ts';
import {
  assessVoiceRefCoverage,
  type ArchivedTranscriptTurnRef,
  type HistoricalVoiceOriginal,
  type VoiceRefCoverageReport,
} from './reconcile.ts';

const MAX_PREVIOUS_TURN_IDS = 64;
const MAX_EPISODE_LOOKUP_PAGES = 20;
const CHANNEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ALLOWED_IDENTITY_FIELDS = new Set<string>(['channel', 'chat_id', 'topic_id', 'message_id']);

export interface VoiceRefTurnLink {
  voice_ref: string;
  turn_id: string;
  turn_version: number;
  previous_turn_ids: string[];
  channel?: string;
  identity_fields?: VoiceIdentityField[];
}

export interface VoiceRefPageRawData {
  schema_version: 'voice-ref/v1';
  links: VoiceRefTurnLink[];
}

export interface VoiceRefLinkInput {
  voice_ref: string;
  turn_id: string;
  channel?: string;
  identity_fields?: readonly string[];
}

export interface VoiceRefLinkConflict {
  voice_ref: string;
  turn_id: string;
  existing_voice_ref?: string;
  reason: 'turn_claimed_by_other_voice_ref' | 'ambiguous_voice_ref_in_batch' | 'target_page_missing_or_deleted';
}

export interface MergeVoiceRefResult {
  payload: VoiceRefPageRawData;
  created: number;
  updated: number;
  unchanged: number;
  conflicts: VoiceRefLinkConflict[];
}

export interface VoiceRefTranscriptMatch {
  slug: string;
  turn_id: string;
  turn_version: number;
  previous_turn_ids: string[];
  channel?: string;
  identity_fields?: VoiceIdentityField[];
}

export interface VoiceRefForwardLookup {
  voice_ref: string;
  source_id: string;
  status: 'unmatched' | 'unique' | 'ambiguous';
  transcripts: VoiceRefTranscriptMatch[];
  episode_event_ids?: string[];
  episode_event_ids_truncated?: boolean;
}

export interface VoiceRefBackfillResult {
  source_id: string;
  dry_run: boolean;
  created: number;
  updated: number;
  unchanged: number;
  skipped_non_unique: number;
  conflicts: Array<{ voice_ref: string; slug: string; turn_id: string; reason: string }>;
  coverage: VoiceRefCoverageReport;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeIdentityFields(fields?: readonly string[]): VoiceIdentityField[] | undefined {
  if (!fields || fields.length === 0) return undefined;
  const out: VoiceIdentityField[] = [];
  for (const f of fields) {
    if (ALLOWED_IDENTITY_FIELDS.has(f) && !out.includes(f as VoiceIdentityField)) {
      out.push(f as VoiceIdentityField);
    }
  }
  return out.length > 0 ? out : undefined;
}

export function parseVoiceRefPageRawData(raw: unknown): VoiceRefPageRawData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { schema_version: 'voice-ref/v1', links: [] };
  }
  const rec = raw as Record<string, unknown>;
  if (rec.schema_version !== 'voice-ref/v1' || !Array.isArray(rec.links)) {
    return { schema_version: 'voice-ref/v1', links: [] };
  }
  const links: VoiceRefTurnLink[] = [];
  for (const item of rec.links) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (!isVoiceRef(entry.voice_ref)) continue;
    if (typeof entry.turn_id !== 'string' || !VOICE_TURN_ID_RE.test(entry.turn_id)) continue;
    const version = typeof entry.turn_version === 'number' && Number.isSafeInteger(entry.turn_version) && entry.turn_version >= 1
      ? entry.turn_version
      : 1;
    const prev = Array.isArray(entry.previous_turn_ids)
      ? entry.previous_turn_ids
        .filter((id): id is string => typeof id === 'string' && VOICE_TURN_ID_RE.test(id) && id !== entry.turn_id)
        .slice(-MAX_PREVIOUS_TURN_IDS)
      : [];
    const channel = typeof entry.channel === 'string' && CHANNEL_RE.test(entry.channel) ? entry.channel : undefined;
    const identity_fields = Array.isArray(entry.identity_fields)
      ? normalizeIdentityFields(entry.identity_fields.filter((v): v is string => typeof v === 'string'))
      : undefined;
    links.push({
      voice_ref: entry.voice_ref,
      turn_id: entry.turn_id,
      turn_version: version,
      previous_turn_ids: prev,
      ...(channel ? { channel } : {}),
      ...(identity_fields ? { identity_fields } : {}),
    });
  }
  links.sort((a, b) => compareCodeUnit(a.voice_ref, b.voice_ref));
  return { schema_version: 'voice-ref/v1', links };
}

/**
 * Pure, idempotent, correction-preserving merge of verified voice_ref -> turn links
 * for a single transcript page.
 *
 * - Same (voice_ref, turn_id): no-op (unchanged).
 * - Same voice_ref appearing with multiple distinct turn_ids in the same batch:
 *   recorded as conflict (`ambiguous_voice_ref_in_batch`), never flip-flopped.
 * - Same voice_ref, new turn_id across runs (transcript text edited/corrected):
 *   preserves voice_ref, increments turn_version, retains prior turn_id in
 *   previous_turn_ids, and keeps historical turn_ids reserved to this voice_ref.
 * - Different voice_ref claiming a current or historical turn_id: recorded as
 *   conflict (`turn_claimed_by_other_voice_ref`), never overwritten.
 */
export function mergeVoiceRefPageLinks(
  existing: VoiceRefPageRawData | null,
  incoming: readonly VoiceRefLinkInput[],
): MergeVoiceRefResult {
  const base = existing ? parseVoiceRefPageRawData(existing) : { schema_version: 'voice-ref/v1' as const, links: [] };
  const byRef = new Map<string, VoiceRefTurnLink>();
  const ownerByTurn = new Map<string, string>();
  for (const link of base.links) {
    byRef.set(link.voice_ref, { ...link, previous_turn_ids: [...link.previous_turn_ids] });
    ownerByTurn.set(link.turn_id, link.voice_ref);
    for (const prevId of link.previous_turn_ids) {
      if (!ownerByTurn.has(prevId)) ownerByTurn.set(prevId, link.voice_ref);
    }
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const conflicts: VoiceRefLinkConflict[] = [];

  // Collapse incoming links per voice_ref first so multiple distinct turn_ids in
  // one batch fail closed as ambiguity instead of churning turn_version on every run.
  const batchTurnsByRef = new Map<string, Map<string, VoiceRefLinkInput>>();
  for (const item of incoming) {
    if (!isVoiceRef(item.voice_ref) || typeof item.turn_id !== 'string' || !VOICE_TURN_ID_RE.test(item.turn_id)) {
      continue;
    }
    let turns = batchTurnsByRef.get(item.voice_ref);
    if (!turns) {
      turns = new Map();
      batchTurnsByRef.set(item.voice_ref, turns);
    }
    const prior = turns.get(item.turn_id);
    if (!prior) {
      turns.set(item.turn_id, item);
    } else {
      turns.set(item.turn_id, {
        voice_ref: item.voice_ref,
        turn_id: item.turn_id,
        channel: prior.channel ?? item.channel,
        identity_fields: prior.identity_fields ?? item.identity_fields,
      });
    }
  }

  // Also detect 2-to-1 intra-batch collisions where multiple distinct voice_refs
  // claim the same unowned turn_id in one batch (including refs claiming multiple
  // turns), failing closed for every claimant.
  const batchRefsByTurn = new Map<string, Set<string>>();
  for (const [voiceRef, turns] of batchTurnsByRef.entries()) {
    for (const turnId of turns.keys()) {
      let refs = batchRefsByTurn.get(turnId);
      if (!refs) {
        refs = new Set();
        batchRefsByTurn.set(turnId, refs);
      }
      refs.add(voiceRef);
    }
  }

  for (const voiceRef of Array.from(batchTurnsByRef.keys()).sort(compareCodeUnit)) {
    const turns = batchTurnsByRef.get(voiceRef)!;
    if (turns.size > 1) {
      const sortedTurnIds = Array.from(turns.keys()).sort(compareCodeUnit);
      for (const turnId of sortedTurnIds) {
        conflicts.push({
          voice_ref: voiceRef,
          turn_id: turnId,
          existing_voice_ref: voiceRef,
          reason: 'ambiguous_voice_ref_in_batch',
        });
      }
      continue;
    }

    const item = Array.from(turns.values())[0]!;
    const batchClaimants = batchRefsByTurn.get(item.turn_id);
    const priorOwner = ownerByTurn.get(item.turn_id);
    if (!priorOwner && batchClaimants && batchClaimants.size > 1) {
      conflicts.push({
        voice_ref: item.voice_ref,
        turn_id: item.turn_id,
        existing_voice_ref: item.voice_ref,
        reason: 'ambiguous_voice_ref_in_batch',
      });
      continue;
    }
    const channel = item.channel && CHANNEL_RE.test(item.channel.toLowerCase()) ? item.channel.toLowerCase() : undefined;
    const identityFields = normalizeIdentityFields(item.identity_fields);

    const turnOwner = ownerByTurn.get(item.turn_id);
    if (turnOwner && turnOwner !== item.voice_ref) {
      conflicts.push({
        voice_ref: item.voice_ref,
        turn_id: item.turn_id,
        existing_voice_ref: turnOwner,
        reason: 'turn_claimed_by_other_voice_ref',
      });
      continue;
    }

    const cur = byRef.get(item.voice_ref);
    if (!cur) {
      const next: VoiceRefTurnLink = {
        voice_ref: item.voice_ref,
        turn_id: item.turn_id,
        turn_version: 1,
        previous_turn_ids: [],
        ...(channel ? { channel } : {}),
        ...(identityFields ? { identity_fields: identityFields } : {}),
      };
      byRef.set(item.voice_ref, next);
      ownerByTurn.set(item.turn_id, item.voice_ref);
      created++;
      continue;
    }

    if (cur.turn_id === item.turn_id) {
      const nextChannel = cur.channel ?? channel;
      const nextFields = cur.identity_fields ?? identityFields;
      const metadataAdded = nextChannel !== cur.channel || (nextFields !== undefined && cur.identity_fields === undefined);
      if (metadataAdded) {
        cur.channel = nextChannel;
        if (nextFields) cur.identity_fields = nextFields;
        updated++;
      } else {
        unchanged++;
      }
      continue;
    }

    // Transcript correction: preserve original voice_ref, retain prior turn_id history,
    // keep historical turn_ids reserved to this voice_ref, and deduplicate on edit revert.
    const nextPrev = cur.previous_turn_ids.filter((id) => id !== item.turn_id && id !== cur.turn_id);
    nextPrev.push(cur.turn_id);
    cur.previous_turn_ids = nextPrev.slice(-MAX_PREVIOUS_TURN_IDS);
    cur.turn_id = item.turn_id;
    cur.turn_version += 1;
    if (!cur.channel && channel) cur.channel = channel;
    if (!cur.identity_fields && identityFields) cur.identity_fields = identityFields;
    ownerByTurn.set(cur.turn_id, cur.voice_ref);
    updated++;
  }

  const links = Array.from(byRef.values()).sort((a, b) => compareCodeUnit(a.voice_ref, b.voice_ref));
  return {
    payload: { schema_version: 'voice-ref/v1', links },
    created,
    updated,
    unchanged,
    conflicts,
  };
}

async function findLivePageSlugs(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  slugs: readonly string[],
  lockForUpdate = false,
): Promise<Set<string>> {
  const unique = [...new Set(slugs)].sort(compareCodeUnit);
  if (unique.length === 0) return new Set();
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT p.slug
     FROM pages p
     WHERE p.source_id = $1
       AND p.slug = ANY($2::text[])
       AND p.deleted_at IS NULL
       AND ${rederiveHiddenSql('pages', 'p')}${lockForUpdate ? ' FOR UPDATE' : ''}`,
    [sourceId, unique],
  );
  return new Set(rows.map((row) => row.slug));
}

export async function upsertPageVoiceRefLinks(
  engine: Pick<BrainEngine, 'executeRaw' | 'getRawData' | 'putRawData'> & Partial<Pick<BrainEngine, 'transaction'>>,
  opts: { sourceId: string; slug: string; links: readonly VoiceRefLinkInput[] },
): Promise<MergeVoiceRefResult> {
  if (!isValidSourceId(opts.sourceId)) {
    throw new Error(`Invalid source_id for voice_ref linkage: ${opts.sourceId}`);
  }
  if (opts.links.length === 0) {
    return {
      payload: { schema_version: 'voice-ref/v1', links: [] },
      created: 0,
      updated: 0,
      unchanged: 0,
      conflicts: [],
    };
  }
  const apply = async (
    tx: Pick<BrainEngine, 'executeRaw' | 'getRawData' | 'putRawData'>,
    lockForUpdate: boolean,
  ): Promise<MergeVoiceRefResult> => {
    const liveSlugs = await findLivePageSlugs(tx, opts.sourceId, [opts.slug], lockForUpdate);
    if (!liveSlugs.has(opts.slug)) {
      const missingConflicts: VoiceRefLinkConflict[] = [];
      for (const link of opts.links) {
        if (isVoiceRef(link.voice_ref) && typeof link.turn_id === 'string' && VOICE_TURN_ID_RE.test(link.turn_id)) {
          missingConflicts.push({
            voice_ref: link.voice_ref,
            turn_id: link.turn_id,
            reason: 'target_page_missing_or_deleted',
          });
        }
      }
      return {
        payload: { schema_version: 'voice-ref/v1', links: [] },
        created: 0,
        updated: 0,
        unchanged: 0,
        conflicts: missingConflicts,
      };
    }
    const existingRows = await tx.getRawData(opts.slug, VOICE_REF_RAW_SOURCE, { sourceId: opts.sourceId });
    const existing = existingRows[0] ? parseVoiceRefPageRawData(existingRows[0].data) : null;
    const merged = mergeVoiceRefPageLinks(existing, opts.links);
    if (merged.created > 0 || merged.updated > 0) {
      await tx.putRawData(opts.slug, VOICE_REF_RAW_SOURCE, merged.payload, { sourceId: opts.sourceId });
    }
    return merged;
  };
  if (typeof engine.transaction === 'function') {
    return await engine.transaction((tx) => apply(tx, true));
  }
  return await apply(engine, false);
}

/**
 * Reverse owner-private lookup: given a transcript page (and optional turnId, matching
 * either current turn_id or any historical pre-correction turn_id), return its opaque
 * voice_ref links without ever reading or returning raw audio or transcript text.
 */
export async function lookupPageVoiceRefs(
  engine: Pick<BrainEngine, 'getRawData'>,
  opts: { sourceId: string; slug: string; turnId?: string },
): Promise<VoiceRefTurnLink[]> {
  if (!isValidSourceId(opts.sourceId)) {
    throw new Error(`Invalid source_id for voice_ref lookup: ${opts.sourceId}`);
  }
  const rows = await engine.getRawData(opts.slug, VOICE_REF_RAW_SOURCE, { sourceId: opts.sourceId });
  if (!rows.length) return [];
  const parsed = parseVoiceRefPageRawData(rows[0]!.data);
  if (opts.turnId === undefined) return parsed.links;
  return parsed.links.filter(
    (link) => link.turn_id === opts.turnId || link.previous_turn_ids.includes(opts.turnId!),
  );
}

/**
 * Single-query read-only scan of stored voice-ref/v1 raw_data rows on one active source.
 * Scoped strictly to live, non-rederive-hidden pages on `sourceId`; never touches
 * shared/world search indexes or raw transcript content.
 */
export const STORED_VOICE_REF_SCAN_CAP = 500;

async function scanStoredVoiceRefLinks(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  voiceRefs?: readonly string[],
  maxPages?: number,
): Promise<{ links: Array<{ slug: string; link: VoiceRefTurnLink }>; truncated: boolean }> {
  if (!isValidSourceId(sourceId)) {
    throw new Error(`Invalid source_id for voice_ref scan: ${sourceId}`);
  }
  const filterRefs = voiceRefs !== undefined ? [...new Set(voiceRefs.filter((r) => isVoiceRef(r)))] : null;
  if (filterRefs && filterRefs.length === 0) return { links: [], truncated: false };
  const cap = maxPages !== undefined
    ? (Number.isFinite(maxPages) ? Math.max(1, Math.min(STORED_VOICE_REF_SCAN_CAP, Math.trunc(maxPages))) : STORED_VOICE_REF_SCAN_CAP)
    : null;
  const filterClause = filterRefs
    ? ` AND jsonb_typeof(r.data->'links') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.data->'links') elem WHERE elem->>'voice_ref' = ANY($3::text[]))`
    : '';
  const limitClause = cap !== null ? ` LIMIT ${cap + 1}` : '';
  const params: unknown[] = filterRefs ? [sourceId, VOICE_REF_RAW_SOURCE, filterRefs] : [sourceId, VOICE_REF_RAW_SOURCE];
  const rows = await engine.executeRaw<{ slug: string; data: unknown }>(
    `SELECT p.slug, r.data
     FROM raw_data r
     JOIN pages p ON p.id = r.page_id
     WHERE p.source_id = $1
       AND r.source = $2
       AND p.deleted_at IS NULL
       AND ${rederiveHiddenSql('pages', 'p')}${filterClause}
     ORDER BY p.slug COLLATE "C"${limitClause}`,
    params,
  );
  const truncated = cap !== null && rows.length > cap;
  const kept = truncated ? rows.slice(0, cap!) : rows;
  const refSet = filterRefs ? new Set(filterRefs) : null;
  const links: Array<{ slug: string; link: VoiceRefTurnLink }> = [];
  for (const row of kept) {
    const parsed = parseVoiceRefPageRawData(row.data);
    for (const link of parsed.links) {
      if (refSet && !refSet.has(link.voice_ref)) continue;
      links.push({ slug: row.slug, link });
    }
  }
  return { links, truncated };
}

export async function collectStoredVoiceRefLinksBounded(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  voiceRefs: readonly string[],
  maxPages = STORED_VOICE_REF_SCAN_CAP,
): Promise<{ links: Array<{ slug: string; link: VoiceRefTurnLink }>; truncated: boolean }> {
  return scanStoredVoiceRefLinks(engine, sourceId, voiceRefs, maxPages);
}

export async function collectStoredVoiceRefLinks(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  voiceRefs?: readonly string[],
): Promise<Array<{ slug: string; link: VoiceRefTurnLink }>> {
  return (await scanStoredVoiceRefLinks(engine, sourceId, voiceRefs, voiceRefs !== undefined ? STORED_VOICE_REF_SCAN_CAP : undefined)).links;
}

/**
 * Forward owner-private two-way lookup: resolve an exact `voice:v1:<sha256>` reference
 * to its linked transcript page(s)/turn(s)/version(s) within one source (and optionally
 * to matching enrolled episode event_ids when `project` is supplied).
 */
export async function lookupVoiceRefOnSource(
  engine: BrainEngine,
  opts: { sourceId: string; voiceRef: string; episodeSourceId?: string; project?: string },
): Promise<VoiceRefForwardLookup> {
  if (!isValidSourceId(opts.sourceId)) {
    throw new Error(`Invalid source_id for voice_ref lookup: ${opts.sourceId}`);
  }
  if (!isVoiceRef(opts.voiceRef)) {
    throw new Error('voiceRef must be a canonical opaque voice:v1:<64-hex> reference');
  }
  const stored = await collectStoredVoiceRefLinks(engine, opts.sourceId);
  const transcripts: VoiceRefTranscriptMatch[] = stored
    .filter(({ link }) => link.voice_ref === opts.voiceRef)
    .map(({ slug, link }) => ({
      slug,
      turn_id: link.turn_id,
      turn_version: link.turn_version,
      previous_turn_ids: [...link.previous_turn_ids],
      ...(link.channel ? { channel: link.channel } : {}),
      ...(link.identity_fields ? { identity_fields: [...link.identity_fields] } : {}),
    }))
    .sort((a, b) => compareCodeUnit(a.slug + '\u0000' + a.turn_id, b.slug + '\u0000' + b.turn_id));

  let episode_event_ids: string[] | undefined;
  let episode_event_ids_truncated: boolean | undefined;
  if (opts.project !== undefined) {
    const epSource = opts.episodeSourceId ?? opts.sourceId;
    const { queryEpisodes } = await import('../episodes/service.ts');
    const seenIds = new Set<string>();
    const collectedIds: string[] = [];
    let cursor: string | undefined;
    let truncated = false;
    for (let page = 0; page < MAX_EPISODE_LOOKUP_PAGES; page++) {
      const res = await queryEpisodes(engine, {
        view: 'timeline',
        source_id: epSource,
        project: opts.project,
        voice_ref: opts.voiceRef,
        format: 'compact',
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      const items = Array.isArray(res.items) ? (res.items as Array<{ event_id?: unknown }>) : [];
      for (const item of items) {
        if (typeof item.event_id === 'string' && !seenIds.has(item.event_id)) {
          seenIds.add(item.event_id);
          collectedIds.push(item.event_id);
        }
      }
      if (typeof res.cursor !== 'string' || res.cursor.length === 0) {
        truncated = false;
        break;
      }
      cursor = res.cursor;
      truncated = true;
    }
    episode_event_ids = collectedIds;
    if (truncated) episode_event_ids_truncated = true;
  }

  const status = transcripts.length === 0 ? 'unmatched' : transcripts.length === 1 ? 'unique' : 'ambiguous';
  return {
    voice_ref: opts.voiceRef,
    source_id: opts.sourceId,
    status,
    transcripts,
    ...(episode_event_ids !== undefined ? { episode_event_ids } : {}),
    ...(episode_event_ids_truncated ? { episode_event_ids_truncated: true } : {}),
  };
}

/**
 * Idempotent, zero-inference backfill for historical voice custody records.
 * Classifies every original into the 4 mutually exclusive coverage buckets first,
 * verifies target slugs are live (never overwriting soft-deleted pages or crashing
 * mid-batch on missing slugs), and writes links ONLY for `Exact unique association`
 * items (never inferred, never overwriting a voice_ref bound to another page slug).
 */
export async function backfillVoiceRefLinks(
  engine: BrainEngine,
  opts: {
    sourceId: string;
    originals: readonly HistoricalVoiceOriginal[];
    archivedTurns: readonly ArchivedTranscriptTurnRef[];
    dryRun?: boolean;
  },
): Promise<VoiceRefBackfillResult> {
  if (!isValidSourceId(opts.sourceId)) {
    throw new Error(`Invalid source_id for voice_ref backfill: ${opts.sourceId}`);
  }
  const dryRun = opts.dryRun === true;
  const runBody = async (signal?: AbortSignal): Promise<VoiceRefBackfillResult> => {
    const coverage = assessVoiceRefCoverage({
      originals: opts.originals,
      archivedTurns: opts.archivedTurns,
    });

    // Check existing links across live pages in this source so we never bind one voice_ref to two different pages.
    const existingStored = await collectStoredVoiceRefLinks(engine, opts.sourceId);
    const existingSlugsByRef = new Map<string, Set<string>>();
    for (const { slug, link } of existingStored) {
      let set = existingSlugsByRef.get(link.voice_ref);
      if (!set) {
        set = new Set();
        existingSlugsByRef.set(link.voice_ref, set);
      }
      set.add(slug);
    }

    const candidateSlugs = [...new Set(coverage.buckets.exact_unique_association.map((m) => m.slug))].sort(compareCodeUnit);
    const liveSlugs = await findLivePageSlugs(engine, opts.sourceId, candidateSlugs);

    const bySlug = new Map<string, VoiceRefLinkInput[]>();
    const conflicts: Array<{ voice_ref: string; slug: string; turn_id: string; reason: string }> = [];

    for (const match of coverage.buckets.exact_unique_association) {
      if (!liveSlugs.has(match.slug)) {
        conflicts.push({
          voice_ref: match.voice_ref,
          slug: match.slug,
          turn_id: match.turn_id,
          reason: 'target_page_missing_or_deleted',
        });
        continue;
      }
      const existingSlugs = existingSlugsByRef.get(match.voice_ref);
      if (existingSlugs && (!existingSlugs.has(match.slug) || existingSlugs.size > 1)) {
        conflicts.push({
          voice_ref: match.voice_ref,
          slug: match.slug,
          turn_id: match.turn_id,
          reason: 'voice_ref_already_linked_to_other_page',
        });
        continue;
      }
      let list = bySlug.get(match.slug);
      if (!list) {
        list = [];
        bySlug.set(match.slug, list);
      }
      list.push({
        voice_ref: match.voice_ref,
        turn_id: match.turn_id,
        ...(match.channel ? { channel: match.channel } : {}),
        identity_fields: match.identity_fields,
      });
    }

    let created = 0;
    let updated = 0;
    let unchanged = 0;

    for (const [slug, links] of Array.from(bySlug.entries()).sort(([a], [b]) => compareCodeUnit(a, b))) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('voice_ref backfill lock lost');
      }
      let merged: MergeVoiceRefResult;
      if (dryRun) {
        const existingRows = await engine.getRawData(slug, VOICE_REF_RAW_SOURCE, { sourceId: opts.sourceId });
        const existing = existingRows[0] ? parseVoiceRefPageRawData(existingRows[0].data) : null;
        merged = mergeVoiceRefPageLinks(existing, links);
      } else {
        merged = await upsertPageVoiceRefLinks(engine, { sourceId: opts.sourceId, slug, links });
      }
      created += merged.created;
      updated += merged.updated;
      unchanged += merged.unchanged;
      for (const c of merged.conflicts) {
        conflicts.push({ voice_ref: c.voice_ref, slug, turn_id: c.turn_id, reason: c.reason });
      }
    }

    const skipped_non_unique =
      coverage.counts.missing_originating_event_metadata +
      coverage.counts.ambiguous_association +
      coverage.counts.verified_original_without_archived_transcript;

    return {
      source_id: opts.sourceId,
      dry_run: dryRun,
      created,
      updated,
      unchanged,
      skipped_non_unique,
      conflicts,
      coverage,
    };
  };

  if (dryRun) return await runBody();
  const { withRefreshingLock } = await import('../db-lock.ts');
  return await withRefreshingLock(engine, 'transcripts-archive:' + opts.sourceId, (signal) => runBody(signal));
}

export interface DayVoiceMessageInput {
  role: 'user' | 'assistant';
  voiceRef?: string;
  voiceRefConflict?: boolean;
  voiceRefConflictRefs?: readonly string[];
  originatingEvent?: VoiceOriginatingEvent;
}

export function collectDayVoiceLinks<T extends DayVoiceMessageInput>(
  raw: readonly T[],
  indexes: readonly number[],
  turnIdOf: (msg: T) => string,
): VoiceRefLinkInput[] {
  const byTurn = new Map<string, VoiceRefLinkInput>();
  const conflictedTurns = new Set<string>();
  const conflictedRefs = new Set<string>();
  for (const i of indexes) {
    const msg = raw[i]!;
    if (msg.role !== 'user') continue;
    const turnId = turnIdOf(msg);
    if (msg.voiceRefConflict) {
      conflictedTurns.add(turnId);
      const prev = byTurn.get(turnId);
      if (prev) conflictedRefs.add(prev.voice_ref);
      if (msg.voiceRef) conflictedRefs.add(msg.voiceRef);
      for (const ref of msg.voiceRefConflictRefs ?? []) {
        if (isVoiceRef(ref)) conflictedRefs.add(ref);
      }
      byTurn.delete(turnId);
      continue;
    }
    if (!msg.voiceRef) continue;
    if (conflictedTurns.has(turnId)) {
      conflictedRefs.add(msg.voiceRef);
      continue;
    }
    const existing = byTurn.get(turnId);
    if (existing) {
      if (existing.voice_ref !== msg.voiceRef) {
        conflictedTurns.add(turnId);
        conflictedRefs.add(existing.voice_ref);
        conflictedRefs.add(msg.voiceRef);
        byTurn.delete(turnId);
      } else if (!existing.channel && msg.originatingEvent) {
        byTurn.set(turnId, {
          ...existing,
          channel: msg.originatingEvent.channel,
          identity_fields: voiceOriginIdentityFields(msg.originatingEvent),
        });
      }
      continue;
    }
    byTurn.set(turnId, {
      voice_ref: msg.voiceRef,
      turn_id: turnId,
      ...(msg.originatingEvent ? {
        channel: msg.originatingEvent.channel,
        identity_fields: voiceOriginIdentityFields(msg.originatingEvent),
      } : {}),
    });
  }
  return [...byTurn.values()].filter((entry) => !conflictedRefs.has(entry.voice_ref));
}
