import type { EpisodeObservation, EpisodeQuery } from './types.ts';
import type {
  EpisodeCompactItem,
  EpisodeDisputeSummary,
  EpisodeExcludedCounts,
  EpisodeItem,
  EpisodeProjectionResult,
} from './projection-types.ts';
import { MAX_TRAVERSAL_DEPTH, MAX_TRAVERSAL_VISITED } from './projection-types.ts';
import {
  addGap,
  compareCodeUnit,
  compareTotalSort,
  parseIsoMs,
  partitionKey,
  reconcileObservations,
} from './projection-reconcile.ts';
import { verifyAndEnrichItems } from './projection-verify.ts';
import { projectRecurrenceView } from './projection-recurrence.ts';

export type {
  EpisodeApplicabilityStatus,
  EpisodeCompactItem,
  EpisodeDisputeSummary,
  EpisodeEvidenceEligibility,
  EpisodeEvidenceStatus,
  EpisodeExcludedCounts,
  EpisodeExperimentGroup,
  EpisodeItem,
  EpisodeMeasurementSummary,
  EpisodeOutcomeSummary,
  EpisodeProjectionResult,
  EpisodeReasonEvidence,
  EpisodeRecurrenceClass,
  EpisodeRecurrenceGroup,
  EpisodeReconciliationStatus,
  EpisodeSkillEvidence,
  EpisodeVerificationState,
  EpisodeVerifierInfo,
} from './projection-types.ts';
export { MAX_TRAVERSAL_DEPTH, MAX_TRAVERSAL_VISITED } from './projection-types.ts';

function splitSubtokens(value: string): string[] {
  const lower = value.toLowerCase();
  const parts = lower.split(/[^a-z0-9]+/).filter(Boolean);
  if (parts.length === 0) return [];
  return parts.length > 1 ? [lower, ...parts] : [parts[0]!];
}

function extractItemTokens(item: EpisodeItem): { primary: Set<string>; all: Set<string> } {
  const primary = new Set<string>();
  const all = new Set<string>();
  const add = (target: Set<string>, v: string | number | boolean | null | undefined) => {
    if (v === undefined || v === null) return;
    const s = String(v).toLowerCase();
    if (!s) return;
    target.add(s);
    all.add(s);
    for (const tok of splitSubtokens(s)) {
      target.add(tok);
      all.add(tok);
    }
  };

  const primaryFields: (string | number | null | undefined)[] = [
    item.domain,
    item.subject,
    item.tool,
    item.test_id,
    item.error_code,
    item.reason,
    item.applicability,
    item.counterexample,
    item.skill_id,
    item.experiment_id,
    item.objective,
    item.hypothesis,
    item.alternative,
    item.setup,
    item.control,
    item.variable,
    item.unit,
    item.variant,
    item.artifact_ref,
    item.kind,
    item.status,
    item.verdict,
  ];
  for (const field of primaryFields) add(primary, field);

  const secondaryFields: (string | number | null | undefined)[] = [
    item.event_id,
    item.run_id,
    item.parent_run_id,
    item.session_id,
    item.turn_id,
    item.task_id,
    item.worker_id,
    item.call_id,
    item.model,
    item.runtime,
    item.revision,
    item.step_id,
    item.artifact_hash,
    item.before_commit,
    item.after_commit,
    item.pr_number,
    item.target_id,
    item.verifier_id,
    item.voice_ref,
    item.origin,
    item.producer,
    item.producer_stream,
    ...item.reconciled_event_ids,
    ...item.cited_event_ids,
    ...item.reversal_reasons,
  ];
  for (const field of secondaryFields) add(all, field);

  for (const map of [item.args, item.result]) {
    if (!map) continue;
    for (const [key, val] of Object.entries(map)) {
      add(all, key);
      add(all, key + '=' + String(val));
      add(all, val);
    }
  }

  return { primary, all };
}

function scoreIndexedTerm(item: EpisodeItem, term: string): number {
  const clauses = term.trim().split(/\s+/).filter(Boolean);
  if (clauses.length === 0) return 0;
  const { primary, all } = extractItemTokens(item);
  let score = 0;

  for (const raw of clauses) {
    const lower = raw.toLowerCase();
    if (all.has(lower)) {
      score += primary.has(lower) ? 4 : 2;
      continue;
    }
    const sub = lower.split(/[^a-z0-9]+/).filter(Boolean);
    if (sub.length < 2 || !sub.every((tok) => all.has(tok))) {
      return 0;
    }
    for (const tok of sub) {
      score += primary.has(tok) ? 2 : 1;
    }
  }

  return score;
}

export function toCompactEpisodeItem(item: EpisodeItem, includeRecurrence = false): EpisodeCompactItem {
  const compact: EpisodeCompactItem = {
    event_id: item.event_id,
    kind: item.kind,
    status: item.status,
    provenance: item.provenance,
    occurred_at: item.occurred_at,
    run_id: item.run_id,
    domain: item.domain ?? null,
    subject: item.subject ?? null,
    tool: item.tool ?? null,
    applicability_status: item.applicability_status,
    verification_state: item.verification_state,
    evidence_eligibility: item.evidence_eligibility,
    disputed: item.disputed,
    dispute_citations: item.dispute_citations,
    cited_event_ids: item.cited_event_ids,
  };
  if (item.test_id !== undefined) compact.test_id = item.test_id;
  if (item.error_code !== undefined) compact.error_code = item.error_code;
  if (item.skill_id !== undefined) compact.skill_id = item.skill_id;
  if (item.revision !== undefined) compact.revision = item.revision;
  if (item.before_commit !== undefined) compact.before_commit = item.before_commit;
  if (item.after_commit !== undefined) compact.after_commit = item.after_commit;
  if (item.artifact_ref !== undefined) compact.artifact_ref = item.artifact_ref;
  if (item.artifact_hash !== undefined) compact.artifact_hash = item.artifact_hash;
  if (item.pr_number !== undefined) compact.pr_number = item.pr_number;
  if (item.experiment_id !== undefined) compact.experiment_id = item.experiment_id;
  if (item.reason !== undefined) compact.reason = item.reason;
  if (item.applicability !== undefined) compact.applicability = item.applicability;
  if (item.valid_until !== undefined) compact.valid_until = item.valid_until;
  if (item.counterexample !== undefined) compact.counterexample = item.counterexample;
  if (item.voice_ref !== undefined) compact.voice_ref = item.voice_ref;
  if (item.reverted) {
    compact.reverted = true;
    compact.reverted_by_event_ids = item.reverted_by_event_ids;
    compact.reversal_reasons = item.reversal_reasons;
  }
  if (item.target_id !== undefined) compact.target_id = item.target_id;
  if (includeRecurrence && item.recurrence_group !== null) {
    compact.recurrence_group = item.recurrence_group;
  }
  return compact;
}

function toDisputeSummary(item: EpisodeItem): EpisodeDisputeSummary {
  const summary: EpisodeDisputeSummary = {
    event_id: item.event_id,
    kind: item.kind,
    status: item.status,
    domain: item.domain ?? null,
    subject: item.subject ?? null,
    tool: item.tool ?? null,
    disputed: true,
    verification_state: item.verification_state,
    evidence_eligibility: item.evidence_eligibility,
    dispute_citations: item.dispute_citations,
    contradicting_event_ids: item.contradicting_event_ids,
    cited_event_ids: item.cited_event_ids,
  };
  if (item.test_id !== undefined) summary.test_id = item.test_id;
  if (item.after_commit !== undefined) summary.after_commit = item.after_commit;
  if (item.revision !== undefined) summary.revision = item.revision;
  if (item.counterexample !== undefined) summary.counterexample = item.counterexample;
  return summary;
}

function emptyExcludedCounts(): EpisodeExcludedCounts {
  return { failed: 0, reverted: 0, disputed: 0, expired: 0, unverified: 0 };
}

interface FilterOptions {
  skipRun?: boolean;
  skipEvent?: boolean;
}

function filterItems(
  items: EpisodeItem[],
  query: EpisodeQuery,
  gaps: Record<string, number>,
  opts: FilterOptions = {},
): { items: EpisodeItem[]; partial: boolean } {
  let partial = false;
  const sinceMs = query.since !== undefined ? parseIsoMs(query.since) : null;
  const untilMs = query.until !== undefined ? parseIsoMs(query.until) : null;

  if (query.since !== undefined && sinceMs === null) {
    addGap(gaps, 'invalid_query_since');
    return { items: [], partial: true };
  }
  if (query.until !== undefined && untilMs === null) {
    addGap(gaps, 'invalid_query_until');
    return { items: [], partial: true };
  }

  const timeBounded = sinceMs !== null || untilMs !== null;
  const filtered: EpisodeItem[] = [];

  for (const item of items) {
    if (!opts.skipRun && query.run !== undefined && item.run_id !== query.run) continue;
    if (
      !opts.skipEvent &&
      query.event !== undefined &&
      item.event_id !== query.event &&
      !item.reconciled_event_ids.includes(query.event)
    ) {
      continue;
    }
    if (query.tool !== undefined && item.tool !== query.tool) continue;
    if (query.skill !== undefined && item.skill_id !== query.skill) continue;
    if (query.revision !== undefined) {
      const revMatch =
        item.revision === query.revision ||
        (query.skill === undefined && (item.after_commit === query.revision || item.before_commit === query.revision));
      if (!revMatch) continue;
    }
    if (query.outcome !== undefined && item.status !== query.outcome) continue;
    if (query.experiment !== undefined && item.experiment_id !== query.experiment) continue;
    if (query.domain !== undefined && item.domain !== query.domain) continue;
    if (query.subject !== undefined && item.subject !== query.subject) continue;
    if (query.voice_ref !== undefined && item.voice_ref !== query.voice_ref) continue;
    if (query.term !== undefined && scoreIndexedTerm(item, query.term) <= 0) continue;

    if (timeBounded) {
      const itemMs = parseIsoMs(item.occurred_at);
      if (itemMs === null) {
        addGap(gaps, 'null_occurred_at_excluded');
        partial = true;
        continue;
      }
      if (sinceMs !== null && itemMs < sinceMs) continue;
      if (untilMs !== null && itemMs > untilMs) continue;
    }

    filtered.push(item);
  }

  return { items: filtered, partial };
}

function resolvePartitionId(aliases: Map<string, Map<string, string>>, pKey: string, rawId: string): string {
  return aliases.get(pKey)?.get(rawId) ?? rawId;
}

function isAncestor(node: EpisodeItem, candidateAncestor: EpisodeItem, parentOf: Map<EpisodeItem, EpisodeItem>): boolean {
  let cur: EpisodeItem | undefined = node;
  let hops = 0;
  while (cur && hops <= MAX_TRAVERSAL_DEPTH + 1) {
    if (cur === candidateAncestor) return true;
    cur = parentOf.get(cur);
    hops += 1;
  }
  return false;
}

function isExplicitDelegation(item: EpisodeItem): boolean {
  return item.kind === 'delegation' || item.kind === 'handoff';
}

function collectDelegatedRuns(
  partitionItems: EpisodeItem[],
  rootRunId: string,
  pKey: string,
  aliases: Map<string, Map<string, string>>,
): Set<string> {
  const admitted = new Set<string>([rootRunId]);
  const runByEventId = new Map<string, string>();
  for (const item of partitionItems) {
    if (item.run_id) runByEventId.set(item.event_id, item.run_id);
  }

  let changed = true;
  let rounds = 0;
  while (changed && rounds < MAX_TRAVERSAL_DEPTH) {
    changed = false;
    rounds += 1;
    for (const item of partitionItems) {
      if (!isExplicitDelegation(item) || !item.run_id || admitted.has(item.run_id)) continue;
      const viaParentRun = item.parent_run_id !== null && item.parent_run_id !== undefined && admitted.has(item.parent_run_id);
      const parentRun = item.parent_event_id ? runByEventId.get(resolvePartitionId(aliases, pKey, item.parent_event_id)) : undefined;
      const viaParentEvent = parentRun !== undefined && admitted.has(parentRun);
      if (viaParentRun || viaParentEvent) {
        admitted.add(item.run_id);
        changed = true;
      }
    }
  }
  return admitted;
}

function traverseTreePartition(
  partitionItems: EpisodeItem[],
  pKey: string,
  aliases: Map<string, Map<string, string>>,
  query: EpisodeQuery,
  gaps: Record<string, number>,
): { items: EpisodeItem[]; partial: boolean; foundRoot: boolean } {
  const admittedRuns =
    query.run !== undefined
      ? collectDelegatedRuns(partitionItems, query.run, pKey, aliases)
      : null;

  const scopedItems =
    admittedRuns !== null
      ? partitionItems.filter((item) => item.run_id !== null && admittedRuns.has(item.run_id))
      : partitionItems;

  const byId = new Map<string, EpisodeItem[]>();
  const childrenByParentEvent = new Map<string, EpisodeItem[]>();
  const delegationByParentRun = new Map<string, EpisodeItem[]>();

  const pushMap = (map: Map<string, EpisodeItem[]>, key: string, item: EpisodeItem) => {
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  };

  for (const item of scopedItems) {
    pushMap(byId, item.event_id, item);
  }

  for (const item of scopedItems) {
    if (item.parent_event_id) {
      const parentId = resolvePartitionId(aliases, pKey, item.parent_event_id);
      const parents = byId.get(parentId) ?? [];
      const sameRun = parents.some((p) => p.run_id === item.run_id);
      if (sameRun || isExplicitDelegation(item) || (admittedRuns !== null && item.run_id !== null && admittedRuns.has(item.run_id))) {
        pushMap(childrenByParentEvent, parentId, item);
      }
    } else if (isExplicitDelegation(item) && item.parent_run_id) {
      pushMap(delegationByParentRun, item.parent_run_id, item);
    }
  }

  let roots: EpisodeItem[] = [];
  if (query.event !== undefined) {
    const resolved = resolvePartitionId(aliases, pKey, query.event);
    roots = scopedItems.filter(
      (item) => item.event_id === resolved || item.reconciled_event_ids.includes(query.event!),
    );
  } else if (query.run !== undefined) {
    const runItems = scopedItems.filter((item) => item.run_id === query.run);
    const nonChildRoots = runItems.filter(
      (r) => !r.parent_event_id || !byId.has(resolvePartitionId(aliases, pKey, r.parent_event_id)),
    );
    roots = nonChildRoots.length > 0 ? nonChildRoots : runItems;
  } else {
    roots = scopedItems.filter((item) => {
      const hasParentEvent =
        item.parent_event_id !== null &&
        item.parent_event_id !== undefined &&
        byId.has(resolvePartitionId(aliases, pKey, item.parent_event_id));
      return !hasParentEvent;
    });
    if (roots.length === 0 && scopedItems.length > 0) {
      roots = [scopedItems[0]!];
    }
  }

  if (roots.length === 0) {
    return { items: [], partial: false, foundRoot: false };
  }

  roots.sort(compareTotalSort);

  const visited = new Set<EpisodeItem>();
  const parentOf = new Map<EpisodeItem, EpisodeItem>();
  const queue: { item: EpisodeItem; depth: number }[] = [];
  let partial = false;

  for (const root of roots) {
    if (visited.size >= MAX_TRAVERSAL_VISITED) {
      partial = true;
      addGap(gaps, 'tree_visited_exceeded');
      break;
    }
    if (visited.has(root)) continue;
    visited.add(root);
    root.tree_depth = 0;
    queue.push({ item: root, depth: 0 });
  }

  let head = 0;
  while (head < queue.length) {
    const { item: current, depth } = queue[head++]!;
    const childSet = new Set<EpisodeItem>();

    for (const c of childrenByParentEvent.get(current.event_id) ?? []) childSet.add(c);
    if (current.run_id && current.kind === 'run') {
      for (const d of delegationByParentRun.get(current.run_id) ?? []) childSet.add(d);
    }

    childSet.delete(current);
    const children = Array.from(childSet).sort(compareTotalSort);

    for (const child of children) {
      if (visited.has(child)) {
        if (isAncestor(current, child, parentOf)) {
          partial = true;
          addGap(gaps, 'tree_cycle');
        }
        continue;
      }
      if (depth + 1 > MAX_TRAVERSAL_DEPTH) {
        partial = true;
        current.tree_truncated = true;
        addGap(gaps, 'tree_depth_exceeded');
        continue;
      }
      if (visited.size >= MAX_TRAVERSAL_VISITED) {
        partial = true;
        current.tree_truncated = true;
        addGap(gaps, 'tree_visited_exceeded');
        continue;
      }
      visited.add(child);
      child.tree_depth = depth + 1;
      parentOf.set(child, current);
      queue.push({ item: child, depth: depth + 1 });
    }
  }

  return { items: Array.from(visited), partial, foundRoot: true };
}

function projectTreeView(
  activeItems: EpisodeItem[],
  aliases: Map<string, Map<string, string>>,
  query: EpisodeQuery,
  gaps: Record<string, number>,
): { items: EpisodeItem[]; partial: boolean } {
  const byPartition = new Map<string, EpisodeItem[]>();
  for (const item of activeItems) {
    const pKey = partitionKey(item);
    const list = byPartition.get(pKey);
    if (list) list.push(item);
    else byPartition.set(pKey, [item]);
  }

  const collected: EpisodeItem[] = [];
  let partial = false;
  let foundAnyRoot = false;

  for (const pKey of Array.from(byPartition.keys()).sort(compareCodeUnit)) {
    const res = traverseTreePartition(byPartition.get(pKey)!, pKey, aliases, query, gaps);
    if (res.partial) partial = true;
    if (res.foundRoot) foundAnyRoot = true;
    collected.push(...res.items);
  }

  if ((query.event !== undefined || query.run !== undefined) && !foundAnyRoot) {
    addGap(gaps, 'missing_root');
    partial = true;
  }

  const filtered = filterItems(collected, query, gaps, { skipRun: true, skipEvent: true });
  return { items: filtered.items, partial: partial || filtered.partial };
}

function sortGaps(gaps: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of Object.keys(gaps).sort(compareCodeUnit)) {
    const val = gaps[key];
    if (val !== undefined && val > 0) out[key] = val;
  }
  return out;
}

export function projectEpisodes(
  rows: EpisodeObservation[],
  query: EpisodeQuery,
  now: string,
): EpisodeProjectionResult {
  const untilMs = query.until !== undefined ? parseIsoMs(query.until) : null;
  if (query.until !== undefined && untilMs === null) {
    return { items: [], disputes: [], excluded_counts: emptyExcludedCounts(), partial: true, gaps: { invalid_query_until: 1 } };
  }
  const cutoffRows = untilMs === null
    ? rows
    : rows.filter((row) => {
        if (row.occurred_at === null) return true;
        const ms = parseIsoMs(row.occurred_at);
        return ms !== null && ms <= untilMs;
      });

  const reconciled = reconcileObservations(cutoffRows, query.source_id, query.project);
  const gaps: Record<string, number> = { ...reconciled.gaps };
  let partial = reconciled.partial;

  const effectiveNow = untilMs !== null ? query.until! : now;
  const verified = verifyAndEnrichItems(reconciled.items, reconciled.aliases, effectiveNow, gaps, untilMs);
  if (verified.partial) partial = true;

  let viewItems: EpisodeItem[];

  if (query.view === 'event') {
    if (query.event === undefined) {
      addGap(gaps, 'missing_event_filter');
      return { items: [], disputes: [], excluded_counts: emptyExcludedCounts(), partial: true, gaps: sortGaps(gaps) };
    }
    const filtered = filterItems(verified.items, query, gaps);
    if (filtered.partial) partial = true;
    if (filtered.items.length === 0) {
      addGap(gaps, 'missing_event');
      partial = true;
    }
    viewItems = filtered.items;
  } else if (query.view === 'tree') {
    const treeRes = projectTreeView(verified.items, reconciled.aliases, query, gaps);
    if (treeRes.partial) partial = true;
    viewItems = treeRes.items;
  } else if (query.view === 'recurrence') {
    const recRes = projectRecurrenceView(verified.items, reconciled.aliases, query.event, gaps);
    if (recRes.partial) partial = true;
    const filtered = filterItems(recRes.items, query, gaps, { skipEvent: true });
    if (filtered.partial) partial = true;
    viewItems = filtered.items;
  } else {
    const filtered = filterItems(verified.items, query, gaps);
    if (filtered.partial) partial = true;
    viewItems = filtered.items;
  }

  if (query.view === 'search' && query.term !== undefined) {
    const scores = new Map<EpisodeItem, number>();
    for (const item of viewItems) scores.set(item, scoreIndexedTerm(item, query.term));
    viewItems.sort((a, b) => {
      const diff = (scores.get(b) ?? 0) - (scores.get(a) ?? 0);
      return diff !== 0 ? diff : compareTotalSort(a, b);
    });
  } else {
    viewItems.sort(compareTotalSort);
  }

  const excludedCounts = emptyExcludedCounts();
  const disputes: EpisodeDisputeSummary[] = [];
  for (const item of viewItems) {
    if (item.evidence_eligibility !== 'eligible') {
      excludedCounts[item.evidence_eligibility] += 1;
    }
    if (item.disputed && item.evidence_eligibility === 'disputed') {
      disputes.push(toDisputeSummary(item));
    }
  }

  const finalItems = query.eligibility === 'eligible'
    ? viewItems.filter((item) => item.evidence_eligibility === 'eligible')
    : viewItems;

  return {
    items: finalItems,
    disputes,
    excluded_counts: excludedCounts,
    partial,
    gaps: sortGaps(gaps),
  };
}
