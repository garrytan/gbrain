import type { BrainEngine } from '../engine.ts';
import { isValidSourceId } from '../source-id.ts';
import {
  VOICE_REF_RAW_SOURCE,
  isVoiceRef,
  type VoiceIdentityField,
} from './identity.ts';
import {
  assessVoiceRefCoverage,
  type ArchivedTranscriptTurnRef,
  type HistoricalVoiceOriginal,
  type VoiceRefCoverageReport,
} from './reconcile.ts';

const MAX_PREVIOUS_TURN_IDS = 64;
const TURN_ID_RE = /^[^\s\u0000-\u001f\u007f\u2028\u2029]{1,128}$/;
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
  existing_voice_ref: string;
  reason: 'turn_claimed_by_other_voice_ref';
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
    if (typeof entry.turn_id !== 'string' || !TURN_ID_RE.test(entry.turn_id)) continue;
    const version = typeof entry.turn_version === 'number' && Number.isSafeInteger(entry.turn_version) && entry.turn_version >= 1
      ? entry.turn_version
      : 1;
    const prev = Array.isArray(entry.previous_turn_ids)
      ? entry.previous_turn_ids.filter((id): id is string => typeof id === 'string' && TURN_ID_RE.test(id)).slice(-MAX_PREVIOUS_TURN_IDS)
      : [];
    const channel = typeof entry.channel === 'string' && CHANNEL_RE.test(entry.channel) ? entry.channel : undefined;
    const identity_fields = Array.isArray(entry.identity_fields)
      ? normalizeIdentityFields(entry.identity_fields.filter((f): f is string => typeof f === 'string'))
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
 * - Same voice_ref, new turn_id (transcript text edited/corrected): preserves voice_ref,
 *   increments turn_version, and records prior turn_id in previous_turn_ids.
 * - Different voice_ref claiming an already-bound turn_id: recorded as conflict, never overwritten.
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
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const conflicts: VoiceRefLinkConflict[] = [];

  for (const item of incoming) {
    if (!isVoiceRef(item.voice_ref) || typeof item.turn_id !== 'string' || !TURN_ID_RE.test(item.turn_id)) {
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

    // Transcript correction: preserve original voice_ref and retain prior turn_id history.
    if (ownerByTurn.get(cur.turn_id) === cur.voice_ref) {
      ownerByTurn.delete(cur.turn_id);
    }
    if (!cur.previous_turn_ids.includes(cur.turn_id)) {
      cur.previous_turn_ids.push(cur.turn_id);
      if (cur.previous_turn_ids.length > MAX_PREVIOUS_TURN_IDS) {
        cur.previous_turn_ids = cur.previous_turn_ids.slice(-MAX_PREVIOUS_TURN_IDS);
      }
    }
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

export async function upsertPageVoiceRefLinks(
  engine: Pick<BrainEngine, 'getRawData' | 'putRawData'>,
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
  const existingRows = await engine.getRawData(opts.slug, VOICE_REF_RAW_SOURCE, { sourceId: opts.sourceId });
  const existing = existingRows[0] ? parseVoiceRefPageRawData(existingRows[0].data) : null;
  const merged = mergeVoiceRefPageLinks(existing, opts.links);
  if (merged.created > 0 || merged.updated > 0) {
    await engine.putRawData(opts.slug, VOICE_REF_RAW_SOURCE, merged.payload, { sourceId: opts.sourceId });
  }
  return merged;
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
  if (!opts.turnId) return parsed.links;
  return parsed.links.filter(
    (link) => link.turn_id === opts.turnId || link.previous_turn_ids.includes(opts.turnId!),
  );
}

/**
 * Read-only scan of stored voice-ref/v1 raw_data rows on a single active source.
 * Scoped strictly to non-deleted pages on `sourceId`; never touches shared/world search
 * indexes or raw transcript content.
 */
export async function collectStoredVoiceRefLinks(
  engine: Pick<BrainEngine, 'getAllSlugs' | 'getRawData'>,
  sourceId: string,
): Promise<Array<{ slug: string; link: VoiceRefTurnLink }>> {
  if (!isValidSourceId(sourceId)) {
    throw new Error(`Invalid source_id for voice_ref scan: ${sourceId}`);
  }
  const slugs = Array.from(await engine.getAllSlugs({ sourceId })).sort(compareCodeUnit);
  const out: Array<{ slug: string; link: VoiceRefTurnLink }> = [];
  for (const slug of slugs) {
    const rows = await engine.getRawData(slug, VOICE_REF_RAW_SOURCE, { sourceId });
    if (rows.length === 0) continue;
    const parsed = parseVoiceRefPageRawData(rows[0]!.data);
    for (const link of parsed.links) {
      out.push({ slug, link });
    }
  }
  return out;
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
  if (opts.project !== undefined) {
    const epSource = opts.episodeSourceId ?? opts.sourceId;
    const { queryEpisodes } = await import('../episodes/service.ts');
    const res = await queryEpisodes(engine, {
      view: 'timeline',
      source_id: epSource,
      project: opts.project,
      voice_ref: opts.voiceRef,
      format: 'compact',
      limit: 100,
    });
    const items = Array.isArray(res.items) ? (res.items as Array<{ event_id?: unknown }>) : [];
    episode_event_ids = items
      .map((item) => item.event_id)
      .filter((id): id is string => typeof id === 'string');
  }

  const status = transcripts.length === 0 ? 'unmatched' : transcripts.length === 1 ? 'unique' : 'ambiguous';
  return {
    voice_ref: opts.voiceRef,
    source_id: opts.sourceId,
    status,
    transcripts,
    ...(episode_event_ids !== undefined ? { episode_event_ids } : {}),
  };
}

/**
 * Idempotent, zero-inference backfill for historical voice custody records.
 * Classifies every original into the 4 mutually exclusive coverage buckets first,
 * and writes links ONLY for `Exact unique association` items (never inferred, never
 * overwriting a voice_ref already bound to a different page slug).
 */
export async function backfillVoiceRefLinks(
  engine: Pick<BrainEngine, 'getAllSlugs' | 'getRawData' | 'putRawData'>,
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
  const coverage = assessVoiceRefCoverage({
    originals: opts.originals,
    archivedTurns: opts.archivedTurns,
  });

  // Check existing links across pages in this source so we never bind one voice_ref to two different pages.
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

  const bySlug = new Map<string, VoiceRefLinkInput[]>();
  const conflicts: Array<{ voice_ref: string; slug: string; turn_id: string; reason: string }> = [];

  for (const match of coverage.buckets.exact_unique_association) {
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
    const existingRows = await engine.getRawData(slug, VOICE_REF_RAW_SOURCE, { sourceId: opts.sourceId });
    const existing = existingRows[0] ? parseVoiceRefPageRawData(existingRows[0].data) : null;
    const merged = mergeVoiceRefPageLinks(existing, links);
    created += merged.created;
    updated += merged.updated;
    unchanged += merged.unchanged;
    for (const c of merged.conflicts) {
      conflicts.push({ voice_ref: c.voice_ref, slug, turn_id: c.turn_id, reason: c.reason });
    }
    if (!dryRun && (merged.created > 0 || merged.updated > 0)) {
      await engine.putRawData(slug, VOICE_REF_RAW_SOURCE, merged.payload, { sourceId: opts.sourceId });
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
}
