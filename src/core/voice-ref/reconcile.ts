import {
  VOICE_TURN_ID_RE,
  extractExplicitVoiceIdentity,
  isVoiceRef,
  type VoiceOriginatingEvent,
} from './identity.ts';

/**
 * Exact 4 mutually exclusive historical coverage buckets (zero timestamp/text inference,
 * zero double-counting).
 */
export const VOICE_REF_COVERAGE_BUCKETS = {
  exact_unique_association: 'Exact unique association',
  missing_originating_event_metadata: 'Missing originating-event metadata',
  ambiguous_association: 'Ambiguous association',
  verified_original_without_archived_transcript: 'Verified original without a corresponding archived transcript',
} as const;

export type VoiceRefCoverageBucketKey = keyof typeof VOICE_REF_COVERAGE_BUCKETS;
export type VoiceRefCoverageBucketLabel = typeof VOICE_REF_COVERAGE_BUCKETS[VoiceRefCoverageBucketKey];

export interface HistoricalVoiceOriginal {
  original_id: string;
  originating_event?: Partial<VoiceOriginatingEvent> | null;
  voice_ref?: string | null;
}

export interface ArchivedTranscriptTurnRef {
  slug: string;
  turn_id: string;
  turn_version?: number;
  channel?: string;
  originating_event?: Partial<VoiceOriginatingEvent> | null;
  voice_ref?: string | null;
  voice_ref_conflict?: boolean;
  voice_ref_conflict_refs?: readonly string[];
}

export interface VoiceRefExactMatch {
  original_id: string;
  voice_ref: string;
  slug: string;
  turn_id: string;
  channel?: string;
  identity_fields: string[];
}

export interface VoiceRefMissingItem {
  original_id: string;
  reason: 'no_metadata' | 'partial_metadata' | 'invalid_metadata';
  present_fields?: string[];
}

export interface VoiceRefAmbiguousItem {
  original_id: string;
  voice_ref: string | null;
  reason:
    | 'conflicting_original_identity'
    | 'duplicate_original_id'
    | 'duplicate_original_identity'
    | 'multiple_archived_turns'
    | 'conflicting_archived_identity';
  candidate_slugs?: string[];
  candidate_turn_ids?: string[];
}

export interface VoiceRefUnmatchedOriginalItem {
  original_id: string;
  voice_ref: string;
  reason: 'no_archived_turn';
}

export interface VoiceRefCoverageReport {
  total_originals: number;
  disjoint_verified: true;
  inferred_joins: 0;
  synthetic_timestamps: 0;
  counts: Record<VoiceRefCoverageBucketKey, number>;
  counts_by_label: Record<VoiceRefCoverageBucketLabel, number>;
  buckets: {
    exact_unique_association: VoiceRefExactMatch[];
    missing_originating_event_metadata: VoiceRefMissingItem[];
    ambiguous_association: VoiceRefAmbiguousItem[];
    verified_original_without_archived_transcript: VoiceRefUnmatchedOriginalItem[];
  };
}

interface NormalizedTurnMatch {
  slug: string;
  turn_id: string;
  key: string;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Read-only zero-inference 4-bucket historical voice custody reconciliation.
 * Never infers joins from timestamps or transcript text; every input original lands
 * in exactly one of the four mutually exclusive buckets.
 */
export function assessVoiceRefCoverage(input: {
  originals: readonly HistoricalVoiceOriginal[];
  archivedTurns: readonly ArchivedTranscriptTurnRef[];
}): VoiceRefCoverageReport {
  // 1. Index archived transcript turns strictly by exact canonical voice_ref and enforce 1-to-1 (slug, turn_id) uniqueness.
  const turnsByRef = new Map<string, Map<string, NormalizedTurnMatch>>();
  const refsByTurnKey = new Map<string, Set<string>>();
  const conflictedArchivedRefs = new Set<string>();
  const conflictedTurnKeys = new Set<string>();

  for (const turn of input.archivedTurns) {
    const validSlug = typeof turn.slug === 'string' && turn.slug.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(turn.slug);
    const validTurnId = typeof turn.turn_id === 'string' && VOICE_TURN_ID_RE.test(turn.turn_id);
    const turnKey = validSlug && validTurnId ? turn.slug + '\u0000' + turn.turn_id : null;

    const extracted = extractExplicitVoiceIdentity({
      originating_event: turn.originating_event,
      voice_ref: turn.voice_ref,
    });
    if (turn.voice_ref_conflict === true || extracted.status === 'conflict') {
      if (turnKey) conflictedTurnKeys.add(turnKey);
      if (isVoiceRef(turn.voice_ref)) conflictedArchivedRefs.add(turn.voice_ref);
      for (const ref of turn.voice_ref_conflict_refs ?? []) {
        if (isVoiceRef(ref)) conflictedArchivedRefs.add(ref);
      }
      if (extracted.status === 'conflict') {
        for (const ref of extracted.conflictedVoiceRefs ?? []) conflictedArchivedRefs.add(ref);
      }
      const fromOrigin = extractExplicitVoiceIdentity({ originating_event: turn.originating_event });
      if (fromOrigin.status === 'ok') conflictedArchivedRefs.add(fromOrigin.value.voiceRef);
      else if (fromOrigin.status === 'conflict') {
        for (const ref of fromOrigin.conflictedVoiceRefs ?? []) conflictedArchivedRefs.add(ref);
      }
      continue;
    }
    if (extracted.status !== 'ok') continue;
    const ref = extracted.value.voiceRef;
    if (!turnKey) {
      conflictedArchivedRefs.add(ref);
      continue;
    }
    let bucket = turnsByRef.get(ref);
    if (!bucket) {
      bucket = new Map();
      turnsByRef.set(ref, bucket);
    }
    bucket.set(turnKey, { slug: turn.slug, turn_id: turn.turn_id, key: turnKey });

    let turnRefs = refsByTurnKey.get(turnKey);
    if (!turnRefs) {
      turnRefs = new Set();
      refsByTurnKey.set(turnKey, turnRefs);
    }
    turnRefs.add(ref);
  }

  for (const [turnKey, refs] of refsByTurnKey.entries()) {
    if (refs.size > 1 || conflictedTurnKeys.has(turnKey)) {
      for (const ref of refs) conflictedArchivedRefs.add(ref);
    }
  }

  // 2. Pre-extract each original strictly from explicit originating_event / voice_ref.
  const originalIdCounts = new Map<string, number>();
  const refOriginalCounts = new Map<string, number>();
  const conflictedOriginalRefs = new Set<string>();
  const parsedOriginals = input.originals.map((orig) => {
    originalIdCounts.set(orig.original_id, (originalIdCounts.get(orig.original_id) ?? 0) + 1);
    const extracted = extractExplicitVoiceIdentity({
      originating_event: orig.originating_event,
      voice_ref: orig.voice_ref,
    });
    if (extracted.status === 'ok') {
      refOriginalCounts.set(extracted.value.voiceRef, (refOriginalCounts.get(extracted.value.voiceRef) ?? 0) + 1);
    } else if (extracted.status === 'conflict') {
      if (isVoiceRef(orig.voice_ref)) conflictedOriginalRefs.add(orig.voice_ref);
      for (const ref of extracted.conflictedVoiceRefs ?? []) conflictedOriginalRefs.add(ref);
      const fromOrigin = extractExplicitVoiceIdentity({ originating_event: orig.originating_event });
      if (fromOrigin.status === 'ok') conflictedOriginalRefs.add(fromOrigin.value.voiceRef);
      else if (fromOrigin.status === 'conflict') {
        for (const ref of fromOrigin.conflictedVoiceRefs ?? []) conflictedOriginalRefs.add(ref);
      }
    }
    return { orig, extracted };
  });

  // 3. Classify every original into exactly one mutually exclusive bucket.
  const exact: VoiceRefExactMatch[] = [];
  const missing: VoiceRefMissingItem[] = [];
  const ambiguous: VoiceRefAmbiguousItem[] = [];
  const unmatched: VoiceRefUnmatchedOriginalItem[] = [];

  for (const { orig, extracted } of parsedOriginals) {
    if ((originalIdCounts.get(orig.original_id) ?? 0) > 1) {
      ambiguous.push({
        original_id: orig.original_id,
        voice_ref: extracted.status === 'ok' ? extracted.value.voiceRef : null,
        reason: 'duplicate_original_id',
      });
      continue;
    }

    if (extracted.status === 'absent') {
      missing.push({ original_id: orig.original_id, reason: 'no_metadata' });
      continue;
    }
    if (extracted.status === 'partial') {
      missing.push({
        original_id: orig.original_id,
        reason: 'partial_metadata',
        present_fields: [...extracted.presentFields],
      });
      continue;
    }
    if (extracted.status === 'invalid') {
      missing.push({ original_id: orig.original_id, reason: 'invalid_metadata' });
      continue;
    }
    if (extracted.status === 'conflict') {
      ambiguous.push({
        original_id: orig.original_id,
        voice_ref: null,
        reason: 'conflicting_original_identity',
      });
      continue;
    }

    const { voiceRef, channel, identityFields } = extracted.value;
    if (conflictedOriginalRefs.has(voiceRef)) {
      ambiguous.push({
        original_id: orig.original_id,
        voice_ref: voiceRef,
        reason: 'conflicting_original_identity',
      });
      continue;
    }
    if ((refOriginalCounts.get(voiceRef) ?? 0) > 1) {
      ambiguous.push({
        original_id: orig.original_id,
        voice_ref: voiceRef,
        reason: 'duplicate_original_identity',
      });
      continue;
    }

    if (conflictedArchivedRefs.has(voiceRef)) {
      ambiguous.push({
        original_id: orig.original_id,
        voice_ref: voiceRef,
        reason: 'conflicting_archived_identity',
      });
      continue;
    }

    const matchedTurns = Array.from(turnsByRef.get(voiceRef)?.values() ?? []).sort((a, b) =>
      compareCodeUnit(a.key, b.key),
    );
    if (matchedTurns.length === 0) {
      unmatched.push({
        original_id: orig.original_id,
        voice_ref: voiceRef,
        reason: 'no_archived_turn',
      });
      continue;
    }
    if (matchedTurns.length > 1) {
      ambiguous.push({
        original_id: orig.original_id,
        voice_ref: voiceRef,
        reason: 'multiple_archived_turns',
        candidate_slugs: [...new Set(matchedTurns.map((m) => m.slug))].sort(compareCodeUnit),
        candidate_turn_ids: matchedTurns.map((m) => m.turn_id),
      });
      continue;
    }

    const sole = matchedTurns[0]!;
    exact.push({
      original_id: orig.original_id,
      voice_ref: voiceRef,
      slug: sole.slug,
      turn_id: sole.turn_id,
      ...(channel ? { channel } : {}),
      identity_fields: [...identityFields],
    });
  }

  const counts: Record<VoiceRefCoverageBucketKey, number> = {
    exact_unique_association: exact.length,
    missing_originating_event_metadata: missing.length,
    ambiguous_association: ambiguous.length,
    verified_original_without_archived_transcript: unmatched.length,
  };

  const counts_by_label: Record<VoiceRefCoverageBucketLabel, number> = {
    [VOICE_REF_COVERAGE_BUCKETS.exact_unique_association]: counts.exact_unique_association,
    [VOICE_REF_COVERAGE_BUCKETS.missing_originating_event_metadata]: counts.missing_originating_event_metadata,
    [VOICE_REF_COVERAGE_BUCKETS.ambiguous_association]: counts.ambiguous_association,
    [VOICE_REF_COVERAGE_BUCKETS.verified_original_without_archived_transcript]: counts.verified_original_without_archived_transcript,
  };

  return {
    total_originals: input.originals.length,
    disjoint_verified: true,
    inferred_joins: 0,
    synthetic_timestamps: 0,
    counts,
    counts_by_label,
    buckets: {
      exact_unique_association: exact,
      missing_originating_event_metadata: missing,
      ambiguous_association: ambiguous,
      verified_original_without_archived_transcript: unmatched,
    },
  };
}
