import type { EpisodeObservation, EpisodeQuery } from './types.ts';
import type { EpisodeItem, EpisodeProjectionResult } from './projection-types.ts';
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
  EpisodeEvidenceStatus,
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

function matchesIndexedTerm(item: EpisodeItem, term: string): boolean {
  const fields: (string | number | null | undefined)[] = [
    item.event_id,
    item.run_id,
    item.parent_run_id,
    item.session_id,
    item.turn_id,
    item.task_id,
    item.worker_id,
    item.call_id,
    item.tool,
    item.error_code,
    item.model,
    item.runtime,
    item.skill_id,
    item.revision,
    item.step_id,
    item.artifact_ref,
    item.artifact_hash,
    item.test_id,
    item.variant,
    item.before_commit,
    item.after_commit,
    item.pr_number,
    item.experiment_id,
    item.objective,
    item.hypothesis,
    item.alternative,
    item.setup,
    item.control,
    item.variable,
    item.unit,
    item.reason,
    item.target_id,
    item.verifier_id,
    item.verdict,
    item.applicability,
    item.kind,
    item.status,
    item.origin,
    item.producer,
    item.producer_stream,
  ];
  for (const field of fields) {
    if (field === undefined || field === null) continue;
    if (String(field) === term) return true;
  }
  return item.reconciled_event_ids.includes(term);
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
    if (query.term !== undefined && !matchesIndexedTerm(item, query.term)) continue;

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
  const reconciled = reconcileObservations(rows, query.source_id, query.project);
  const gaps: Record<string, number> = { ...reconciled.gaps };
  let partial = reconciled.partial;

  const verified = verifyAndEnrichItems(reconciled.items, reconciled.aliases, now, gaps);
  if (verified.partial) partial = true;

  let viewItems: EpisodeItem[];

  if (query.view === 'event') {
    if (query.event === undefined) {
      addGap(gaps, 'missing_event_filter');
      return { items: [], partial: true, gaps: sortGaps(gaps) };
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

  viewItems.sort(compareTotalSort);
  return {
    items: viewItems,
    partial,
    gaps: sortGaps(gaps),
  };
}
