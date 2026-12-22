import type { EpisodeObservation, EpisodeOrigin, EpisodeScope } from './types.ts';
import type { EpisodeItem } from './projection-types.ts';

export interface ReconcileOutput {
  items: EpisodeItem[];
  aliases: Map<string, Map<string, string>>;
  partial: boolean;
  gaps: Record<string, number>;
}

const SAME_ID_COMPARE_KEYS: readonly (keyof EpisodeObservation)[] = [
  'kind',
  'status',
  'provenance',
  'occurred_at',
  'run_id',
  'parent_event_id',
  'parent_run_id',
  'session_id',
  'turn_id',
  'task_id',
  'worker_id',
  'call_id',
  'tool',
  'duration_ms',
  'tool_exit_ok',
  'task_verified_ok',
  'attempt',
  'retry_of',
  'model',
  'runtime',
  'args',
  'result',
  'error_code',
  'skill_id',
  'revision',
  'stage',
  'step_id',
  'artifact_ref',
  'artifact_hash',
  'test_id',
  'variant',
  'before_commit',
  'after_commit',
  'pr_number',
  'experiment_id',
  'objective',
  'hypothesis',
  'alternative',
  'setup',
  'control',
  'variable',
  'measurement',
  'unit',
  'reason',
  'target_id',
  'verifier_id',
  'verdict',
  'applicability',
  'valid_until',
  'domain',
  'subject',
  'counterexample',
  'voice_ref',
  'cited_event_ids',
  'unknown_fields',
  'redacted',
];

const CROSS_PRODUCER_CONFLICT_KEYS: readonly (keyof EpisodeObservation)[] = [
  'tool',
  'error_code',
  'tool_exit_ok',
  'task_verified_ok',
  'run_id',
  'parent_run_id',
  'worker_id',
  'turn_id',
  'task_id',
  'model',
  'runtime',
  'artifact_ref',
  'artifact_hash',
  'test_id',
  'variant',
  'experiment_id',
  'verdict',
  'measurement',
  'unit',
  'reason',
  'domain',
  'subject',
  'counterexample',
  'voice_ref',
];

export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortedUnique(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort(compareCodeUnit);
}

export function partitionKey(scope: EpisodeScope): string {
  return JSON.stringify([scope.source_id, scope.tenant, scope.project, scope.room]);
}

export function addGap(gaps: Record<string, number>, key: string, delta = 1): void {
  gaps[key] = (gaps[key] ?? 0) + delta;
}

export function parseIsoMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((v) => stableSerialize(v)).join(',') + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => compareCodeUnit(a, b));
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableSerialize(v)).join(',') + '}';
}

function canonicalFieldValue(obs: EpisodeObservation, key: keyof EpisodeObservation): unknown {
  const val = obs[key];
  if (key === 'cited_event_ids' || key === 'unknown_fields') {
    return Array.isArray(val) ? sortedUnique(val as string[]) : [];
  }
  return val === undefined ? null : val;
}

function structuralSignature(obs: EpisodeObservation): string {
  const parts: string[] = [];
  for (const key of SAME_ID_COMPARE_KEYS) {
    parts.push(key + '=' + stableSerialize(canonicalFieldValue(obs, key)));
  }
  return parts.join('|');
}

function isProvisionalObservation(obs: EpisodeObservation): boolean {
  return obs.result?.provisional === true;
}

function compareVariantMeta(a: EpisodeObservation, b: EpisodeObservation): number {
  const checks: [string, string][] = [
    [a.origin, b.origin],
    [a.producer, b.producer],
    [a.input_id, b.input_id],
    [a.principal, b.principal],
    [a.first_available_at, b.first_available_at],
    [a.producer_stream, b.producer_stream],
  ];
  for (const [x, y] of checks) {
    const cmp = compareCodeUnit(x, y);
    if (cmp !== 0) return cmp;
  }
  const seqA = a.seq ?? Number.POSITIVE_INFINITY;
  const seqB = b.seq ?? Number.POSITIVE_INFINITY;
  if (seqA !== seqB) return seqA - seqB;
  return compareCodeUnit(structuralSignature(a), structuralSignature(b));
}

export function compareTotalSort(a: EpisodeObservation, b: EpisodeObservation): number {
  const msA = parseIsoMs(a.occurred_at);
  const msB = parseIsoMs(b.occurred_at);
  if (msA !== null && msB !== null) {
    if (msA !== msB) return msA - msB;
    const isoCmp = compareCodeUnit(a.occurred_at ?? '', b.occurred_at ?? '');
    if (isoCmp !== 0) return isoCmp;
  } else if (msA !== null) {
    return -1;
  } else if (msB !== null) {
    return 1;
  }
  const streamCmp = compareCodeUnit(a.producer_stream, b.producer_stream);
  if (streamCmp !== 0) return streamCmp;
  const seqA = typeof a.seq === 'number' && Number.isFinite(a.seq) ? a.seq : null;
  const seqB = typeof b.seq === 'number' && Number.isFinite(b.seq) ? b.seq : null;
  if (seqA !== null && seqB !== null && seqA !== seqB) return seqA - seqB;
  if (seqA !== null && seqB === null) return -1;
  if (seqA === null && seqB !== null) return 1;
  const idCmp = compareCodeUnit(a.event_id, b.event_id);
  if (idCmp !== 0) return idCmp;
  return compareVariantMeta(a, b);
}

function cloneRecord(rec: Record<string, boolean | number> | undefined): Record<string, boolean | number> | undefined {
  if (!rec) return undefined;
  const out: Record<string, boolean | number> = {};
  for (const key of Object.keys(rec).sort(compareCodeUnit)) {
    const val = rec[key];
    if (val !== undefined) out[key] = val;
  }
  return out;
}

function makeBaseItem(obs: EpisodeObservation): EpisodeItem {
  return {
    ...obs,
    args: cloneRecord(obs.args),
    result: cloneRecord(obs.result),
    cited_event_ids: sortedUnique(obs.cited_event_ids),
    unknown_fields: sortedUnique(obs.unknown_fields),
    disputed: false,
    conflict: false,
    conflict_fields: [],
    applicability_status: 'unknown',
    applicability_conditions: obs.applicability ?? null,
    applicability_valid_until: obs.valid_until ?? null,
    verification_state: 'unknown',
    verified_by: [],
    supporting_event_ids: [],
    contradicting_event_ids: [],
    dispute_citations: [],
    disputed_via_event_ids: [],
    reverted: false,
    reverted_by_event_ids: [],
    reversal_reasons: [],
    evidence_eligibility: 'unverified',
    has_missing_evidence: false,
    evidence_status: 'complete',
    reason_evidence: 'unknown',
    skill_evidence: 'none',
    reconciliation_status: 'none',
    reconciled_event_ids: [obs.event_id],
    reconciled_origins: [obs.origin],
    provisional_superseded: false,
    recurrence_class: 'none',
    recurrence_group: null,
    experiment_group: null,
    tree_depth: null,
    tree_truncated: false,
  };
}

function mergeDisjointMap(
  a: Record<string, boolean | number> | undefined,
  b: Record<string, boolean | number> | undefined,
): { merged: Record<string, boolean | number> | undefined; conflict: boolean } {
  if (!a && !b) return { merged: undefined, conflict: false };
  if (!a) return { merged: cloneRecord(b), conflict: false };
  if (!b) return { merged: cloneRecord(a), conflict: false };
  const merged: Record<string, boolean | number> = {};
  const keys = sortedUnique([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const va = a[k];
    const vb = b[k];
    if (va !== undefined && vb !== undefined && va !== vb) {
      return { merged: undefined, conflict: true };
    }
    merged[k] = va !== undefined ? va : vb!;
  }
  return { merged, conflict: false };
}

function isCallStart(fileItem: EpisodeItem, gwItem: EpisodeItem): boolean {
  return fileItem.kind === 'tool_call' && fileItem.status === 'pending' && gwItem.status === 'running';
}

function detectCrossProducerConflicts(fileItem: EpisodeItem, gwItem: EpisodeItem): string[] {
  const conflicts: string[] = [];
  if (fileItem.status !== 'unknown' && gwItem.status !== 'unknown' && fileItem.status !== gwItem.status && !isCallStart(fileItem, gwItem)) {
    conflicts.push('status');
  }
  for (const key of CROSS_PRODUCER_CONFLICT_KEYS) {
    const fa = fileItem[key];
    const ga = gwItem[key];
    if (fa !== undefined && fa !== null && ga !== undefined && ga !== null && fa !== ga) {
      conflicts.push(key);
    }
  }
  if (
    !conflicts.includes('voice_ref') &&
    ((fileItem.unknown_fields.includes('voice_ref') && gwItem.voice_ref !== undefined) ||
      (gwItem.unknown_fields.includes('voice_ref') && fileItem.voice_ref !== undefined))
  ) {
    conflicts.push('voice_ref');
  }
  if (mergeDisjointMap(fileItem.args, gwItem.args).conflict) conflicts.push('args');
  if (mergeDisjointMap(fileItem.result, gwItem.result).conflict) conflicts.push('result');
  return conflicts.sort(compareCodeUnit);
}

function earliestIso(a: string | null, b: string | null): string | null {
  const ma = parseIsoMs(a);
  const mb = parseIsoMs(b);
  if (ma !== null && mb !== null) return ma <= mb ? a : b;
  if (ma !== null) return a;
  if (mb !== null) return b;
  return a ?? b;
}

function mergeFileAndGateway(fileItem: EpisodeItem, gwItem: EpisodeItem): EpisodeItem {
  const mergedArgs = mergeDisjointMap(fileItem.args, gwItem.args).merged;
  const mergedResult = mergeDisjointMap(fileItem.result, gwItem.result).merged;
  const reconciledIds = sortedUnique([fileItem.event_id, gwItem.event_id]);
  const origins: EpisodeOrigin[] = ['openclaw-file', 'openclaw-gateway'];
  const firstAvail = earliestIso(fileItem.first_available_at, gwItem.first_available_at) ?? fileItem.first_available_at;

  return {
    ...fileItem,
    occurred_at: earliestIso(fileItem.occurred_at, gwItem.occurred_at),
    first_available_at: firstAvail,
    status: fileItem.status === 'unknown' || isCallStart(fileItem, gwItem) ? gwItem.status : fileItem.status,
    run_id: fileItem.run_id ?? gwItem.run_id,
    parent_event_id: fileItem.parent_event_id ?? gwItem.parent_event_id,
    parent_run_id: fileItem.parent_run_id ?? gwItem.parent_run_id,
    turn_id: fileItem.turn_id ?? gwItem.turn_id,
    task_id: fileItem.task_id ?? gwItem.task_id,
    worker_id: fileItem.worker_id ?? gwItem.worker_id,
    tool: fileItem.tool ?? gwItem.tool,
    duration_ms: fileItem.duration_ms ?? gwItem.duration_ms,
    tool_exit_ok: fileItem.tool_exit_ok ?? gwItem.tool_exit_ok,
    task_verified_ok: fileItem.task_verified_ok ?? gwItem.task_verified_ok,
    model: fileItem.model ?? gwItem.model,
    runtime: fileItem.runtime ?? gwItem.runtime,
    args: mergedArgs,
    result: mergedResult,
    error_code: fileItem.error_code ?? gwItem.error_code,
    artifact_ref: fileItem.artifact_ref ?? gwItem.artifact_ref,
    artifact_hash: fileItem.artifact_hash ?? gwItem.artifact_hash,
    test_id: fileItem.test_id ?? gwItem.test_id,
    variant: fileItem.variant ?? gwItem.variant,
    experiment_id: fileItem.experiment_id ?? gwItem.experiment_id,
    reason: fileItem.reason ?? gwItem.reason,
    target_id: fileItem.target_id ?? gwItem.target_id,
    verifier_id: fileItem.verifier_id ?? gwItem.verifier_id,
    verdict: fileItem.verdict ?? gwItem.verdict,
    applicability: fileItem.applicability ?? gwItem.applicability,
    valid_until: fileItem.valid_until ?? gwItem.valid_until,
    domain: fileItem.domain ?? gwItem.domain,
    subject: fileItem.subject ?? gwItem.subject,
    voice_ref: fileItem.voice_ref ?? gwItem.voice_ref,
    counterexample: fileItem.counterexample ?? gwItem.counterexample,
    applicability_conditions: fileItem.applicability ?? gwItem.applicability ?? null,
    applicability_valid_until: fileItem.valid_until ?? gwItem.valid_until ?? null,
    redacted: fileItem.redacted || gwItem.redacted,
    cited_event_ids: sortedUnique([...fileItem.cited_event_ids, ...gwItem.cited_event_ids]),
    unknown_fields: sortedUnique([...fileItem.unknown_fields, ...gwItem.unknown_fields]),
    reconciliation_status: 'reconciled',
    reconciled_event_ids: reconciledIds,
    reconciled_origins: origins,
  };
}

function foldSameEventIdGroup(group: EpisodeObservation[], gaps: Record<string, number>): EpisodeItem[] {
  const sorted = [...group].sort(compareVariantMeta);
  const committed = sorted.filter((o) => !isProvisionalObservation(o));
  const hasProvisional = committed.length < sorted.length;
  const active = committed.length > 0 ? committed : sorted;
  const provisionalSuperseded = committed.length > 0 && hasProvisional;

  const bySignature = new Map<string, EpisodeObservation[]>();
  for (const row of active) {
    const sig = structuralSignature(row);
    const bucket = bySignature.get(sig);
    if (bucket) bucket.push(row);
    else bySignature.set(sig, [row]);
  }

  const distinct: EpisodeItem[] = [];
  for (const bucket of bySignature.values()) {
    bucket.sort(compareVariantMeta);
    const item = makeBaseItem(bucket[0]!);
    item.provisional_superseded = provisionalSuperseded;
    item.reconciled_origins = Array.from(new Set(bucket.map((b) => b.origin))).sort(compareCodeUnit) as EpisodeOrigin[];
    distinct.push(item);
  }

  distinct.sort(compareTotalSort);
  if (distinct.length <= 1) return distinct;

  const conflictFields: string[] = [];
  for (const key of SAME_ID_COMPARE_KEYS) {
    const values = new Set(distinct.map((d) => stableSerialize(canonicalFieldValue(d, key))));
    if (values.size > 1) conflictFields.push(key);
  }
  conflictFields.sort(compareCodeUnit);
  if (
    conflictFields.length === 1 &&
    conflictFields[0] === 'voice_ref' &&
    distinct.every((d) => !d.unknown_fields.includes('voice_ref'))
  ) {
    const definedVoiceRefs = new Set(
      distinct.map((d) => d.voice_ref).filter((v): v is string => typeof v === 'string' && v.length > 0),
    );
    if (definedVoiceRefs.size === 1) {
      const [singleVoiceRef] = definedVoiceRefs;
      const anchor = distinct[0]!;
      const mergedOrigins = Array.from(
        new Set(distinct.flatMap((d) => d.reconciled_origins ?? [d.origin])),
      ).sort(compareCodeUnit) as EpisodeOrigin[];
      const earliestAvailable = distinct
        .map((d) => d.first_available_at)
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .sort(compareCodeUnit)[0];
      anchor.voice_ref = singleVoiceRef;
      if (earliestAvailable) anchor.first_available_at = earliestAvailable;
      anchor.reconciled_origins = mergedOrigins;
      anchor.provisional_superseded = provisionalSuperseded;
      return [anchor];
    }
  }
  addGap(gaps, 'observation_conflict');

  for (const item of distinct) {
    item.conflict = true;
    item.disputed = true;
    item.conflict_fields = [...conflictFields];
    item.dispute_citations = [item.event_id];
  }
  return distinct;
}

export function reconcileObservations(
  rows: readonly EpisodeObservation[],
  sourceId: string,
  project: string,
): ReconcileOutput {
  const gaps: Record<string, number> = {};
  const aliases = new Map<string, Map<string, string>>();
  const byId = new Map<string, EpisodeObservation[]>();

  for (const row of rows) {
    if (row.source_id !== sourceId || row.project !== project) continue;
    const pKey = partitionKey(row);
    const groupKey = pKey + '\0' + row.event_id;
    const bucket = byId.get(groupKey);
    if (bucket) bucket.push(row);
    else byId.set(groupKey, [row]);
  }

  const afterIdFold: EpisodeItem[] = [];
  for (const groupKey of Array.from(byId.keys()).sort(compareCodeUnit)) {
    const group = byId.get(groupKey)!;
    afterIdFold.push(...foldSameEventIdGroup(group, gaps));
  }

  const pairBuckets = new Map<string, { file: EpisodeItem[]; gateway: EpisodeItem[] }>();
  for (const item of afterIdFold) {
    if (item.origin !== 'openclaw-file' && item.origin !== 'openclaw-gateway') continue;
    if (!item.producer || !item.session_id || !item.call_id) continue;
    const key = JSON.stringify([
      partitionKey(item),
      item.producer,
      item.session_id,
      item.call_id,
      item.kind,
      item.attempt ?? null,
    ]);
    let bucket = pairBuckets.get(key);
    if (!bucket) {
      bucket = { file: [], gateway: [] };
      pairBuckets.set(key, bucket);
    }
    if (item.origin === 'openclaw-file') bucket.file.push(item);
    else bucket.gateway.push(item);
  }

  const dropSet = new Set<EpisodeItem>();
  const mergedList: EpisodeItem[] = [];

  for (const key of Array.from(pairBuckets.keys()).sort(compareCodeUnit)) {
    const bucket = pairBuckets.get(key)!;
    if (bucket.file.length === 0 || bucket.gateway.length === 0) continue;

    if (bucket.file.length !== 1 || bucket.gateway.length !== 1 || bucket.file[0]!.conflict || bucket.gateway[0]!.conflict) {
      addGap(gaps, 'ambiguous_reconciliation');
      for (const item of [...bucket.file, ...bucket.gateway]) {
        item.reconciliation_status = 'ambiguous';
      }
      continue;
    }

    const fileItem = bucket.file[0]!;
    const gwItem = bucket.gateway[0]!;
    if (fileItem.event_id === gwItem.event_id) continue;

    const conflicts = detectCrossProducerConflicts(fileItem, gwItem);
    const pairIds = sortedUnique([fileItem.event_id, gwItem.event_id]);

    if (conflicts.length > 0) {
      addGap(gaps, 'reconciliation_conflict');
      for (const item of [fileItem, gwItem]) {
        item.conflict = true;
        item.disputed = true;
        item.conflict_fields = sortedUnique([...item.conflict_fields, ...conflicts]);
        item.reconciliation_status = 'conflict';
        item.reconciled_event_ids = pairIds;
        item.reconciled_origins = ['openclaw-file', 'openclaw-gateway'];
        item.dispute_citations = sortedUnique([...item.dispute_citations, ...pairIds]);
      }
      continue;
    }

    const merged = mergeFileAndGateway(fileItem, gwItem);
    dropSet.add(fileItem);
    dropSet.add(gwItem);
    mergedList.push(merged);

    const pKey = partitionKey(merged);
    let pAlias = aliases.get(pKey);
    if (!pAlias) {
      pAlias = new Map<string, string>();
      aliases.set(pKey, pAlias);
    }
    pAlias.set(gwItem.event_id, merged.event_id);
    pAlias.set(fileItem.event_id, merged.event_id);
  }

  const finalItems = [...afterIdFold.filter((item) => !dropSet.has(item)), ...mergedList];
  finalItems.sort(compareTotalSort);

  return {
    items: finalItems,
    aliases,
    partial: false,
    gaps,
  };
}
