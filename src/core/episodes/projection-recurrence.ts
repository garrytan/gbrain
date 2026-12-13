import type { EpisodeItem, EpisodeRecurrenceClass, EpisodeRecurrenceGroup } from './projection-types.ts';
import { MAX_TRAVERSAL_DEPTH, MAX_TRAVERSAL_VISITED } from './projection-types.ts';
import { addGap, compareCodeUnit, compareTotalSort, parseIsoMs, partitionKey, sortedUnique } from './projection-reconcile.ts';

const FAILURE_STATUSES = new Set(['failed', 'error', 'timeout', 'crashed', 'discarded']);
const PASS_STATUSES = new Set(['passed', 'ok', 'completed']);

interface FailureTuple {
  partition: string;
  subject_kind: 'test' | 'experiment';
  subject_id: string;
  tool: string;
  error_code: string;
  variant: string | null;
  unit: string | null;
  variable: string | null;
  key: string;
}

interface CommitInterval {
  start: string;
  end: string;
  strictTransition: boolean;
}

interface ExplicitEdge {
  targetId: string;
  laterId: string;
  linkEventId: string;
  cited: string[];
}

interface PartitionGraphs {
  commitNext: Map<string, Set<string>>;
  lineageNext: Map<string, Set<string>>;
  runNext: Map<string, Set<string>>;
  regressionEdges: Map<string, ExplicitEdge[]>;
  skillRevsByRun: Map<string, Map<string, Set<string>>>;
  items: EpisodeItem[];
  byId: Map<string, EpisodeItem[]>;
}

interface OrderVerdict {
  relation: 'prior' | 'later' | 'unordered';
  basis: 'commit_ancestry' | 'explicit_lineage' | 'serial_stream' | 'conflict' | 'unknown';
  conflict: boolean;
}

export interface RecurrenceOutput {
  items: EpisodeItem[];
  partial: boolean;
  gaps: Record<string, number>;
}

function resolveId(aliases: Map<string, Map<string, string>>, pKey: string, rawId: string): string {
  return aliases.get(pKey)?.get(rawId) ?? rawId;
}

function isExplicitEdgeKind(item: EpisodeItem): boolean {
  return item.kind === 'regression_link' || item.kind === 'recurrence';
}

function isFailureItem(item: EpisodeItem): boolean {
  if ((item.origin === 'openclaw-file' || item.origin === 'openclaw-gateway') &&
      (item.kind === 'tool_result' || item.kind === 'tool_call') &&
      (!item.session_id || !item.call_id || item.conflict || item.reconciliation_status === 'ambiguous')) return false;
  if (
    item.kind === 'correction' ||
    item.kind === 'verification' ||
    item.kind === 'skill_event' ||
    isExplicitEdgeKind(item)
  ) {
    return false;
  }
  if (FAILURE_STATUSES.has(item.status)) return true;
  if (item.tool_exit_ok === false || item.task_verified_ok === false) return true;
  return false;
}

function commitIntervalOf(item: EpisodeItem): CommitInterval | null {
  const before = typeof item.before_commit === 'string' && item.before_commit.length > 0 ? item.before_commit : null;
  const after =
    typeof item.after_commit === 'string' && item.after_commit.length > 0
      ? item.after_commit
      : typeof item.revision === 'string' && item.revision.length > 0 && !item.skill_id && item.kind !== 'skill_event'
        ? item.revision
        : null;

  if (before && after) {
    return { start: before, end: after, strictTransition: before !== after };
  }
  if (after) {
    return { start: after, end: after, strictTransition: false };
  }
  if (before) {
    return { start: before, end: before, strictTransition: false };
  }
  return null;
}

function codeRevisionOf(item: EpisodeItem): string | null {
  const iv = commitIntervalOf(item);
  return iv ? iv.end : null;
}

function commitStrictlyPrecedes(
  a: CommitInterval | null,
  b: CommitInterval | null,
  commitNext: Map<string, Set<string>>,
): boolean {
  if (!a || !b) return false;
  if (a.end !== b.end && reaches(commitNext, a.end, b.end)) return true;
  if (a.end !== b.start && reaches(commitNext, a.end, b.start)) return true;
  if (a.strictTransition && a.end === b.start && !b.strictTransition) return true;
  return false;
}

function extractFailureTuple(item: EpisodeItem): FailureTuple | null {
  if (!isFailureItem(item)) return null;
  if (!item.run_id) return null;

  let subjectKind: 'test' | 'experiment' | null = null;
  let subjectId: string | null = null;
  if (typeof item.test_id === 'string' && item.test_id.length > 0) {
    subjectKind = 'test';
    subjectId = item.test_id;
  } else if (typeof item.experiment_id === 'string' && item.experiment_id.length > 0) {
    subjectKind = 'experiment';
    subjectId = item.experiment_id;
  }
  if (!subjectKind || !subjectId) return null;

  const tool =
    typeof item.tool === 'string' && item.tool.length > 0
      ? item.tool
      : item.origin === 'junit'
        ? 'junit'
        : null;
  const errorCode =
    typeof item.error_code === 'string' && item.error_code.length > 0
      ? item.error_code
      : item.origin === 'junit' && item.status === 'failed'
        ? 'test_failed'
        : null;
  if (!tool || !errorCode) return null;

  const pKey = partitionKey(item);
  const variant = typeof item.variant === 'string' && item.variant.length > 0 ? item.variant : null;
  const unit = typeof item.unit === 'string' && item.unit.length > 0 ? item.unit : null;
  const variable = typeof item.variable === 'string' && item.variable.length > 0 ? item.variable : null;

  const key = JSON.stringify([pKey, subjectKind, subjectId, tool, errorCode, variant, unit, variable]);
  return {
    partition: pKey,
    subject_kind: subjectKind,
    subject_id: subjectId,
    tool,
    error_code: errorCode,
    variant,
    unit,
    variable,
    key,
  };
}

function addEdge(graph: Map<string, Set<string>>, from: string, to: string): void {
  if (from === to) return;
  let set = graph.get(from);
  if (!set) {
    set = new Set<string>();
    graph.set(from, set);
  }
  set.add(to);
}

function reaches(graph: Map<string, Set<string>>, start: string, goal: string): boolean {
  if (start === goal) return false;
  const visited = new Set<string>([start]);
  const queue: { node: string; depth: number }[] = [{ node: start, depth: 0 }];
  let head = 0;

  while (head < queue.length) {
    const cur = queue[head++]!;
    if (cur.depth >= MAX_TRAVERSAL_DEPTH) continue;
    const neighbors = graph.get(cur.node);
    if (!neighbors) continue;
    for (const next of Array.from(neighbors).sort(compareCodeUnit)) {
      if (next === goal) return true;
      if (visited.has(next)) continue;
      if (visited.size >= MAX_TRAVERSAL_VISITED) continue;
      visited.add(next);
      queue.push({ node: next, depth: cur.depth + 1 });
    }
  }
  return false;
}

function buildPartitionGraphs(
  partitionItems: EpisodeItem[],
  pKey: string,
  aliases: Map<string, Map<string, string>>,
): PartitionGraphs {
  const commitNext = new Map<string, Set<string>>();
  const lineageNext = new Map<string, Set<string>>();
  const runNext = new Map<string, Set<string>>();
  const regressionEdges = new Map<string, ExplicitEdge[]>();
  const skillRevsByRun = new Map<string, Map<string, Set<string>>>();
  const byId = new Map<string, EpisodeItem[]>();

  for (const item of partitionItems) {
    const list = byId.get(item.event_id);
    if (list) list.push(item);
    else byId.set(item.event_id, [item]);

    if (item.before_commit && item.after_commit && item.before_commit !== item.after_commit) {
      addEdge(commitNext, item.before_commit, item.after_commit);
    }
    if (item.parent_event_id) {
      addEdge(lineageNext, resolveId(aliases, pKey, item.parent_event_id), item.event_id);
    }
    if (item.parent_run_id && item.run_id) {
      addEdge(runNext, item.parent_run_id, item.run_id);
    }
    if (item.kind === 'correction' && item.target_id) {
      const targetId = resolveId(aliases, pKey, item.target_id);
      if (partitionItems.some((x) => x.event_id === targetId)) {
        addEdge(lineageNext, targetId, item.event_id);
      }
    }
    if (item.run_id && item.skill_id && item.revision) {
      let runSkills = skillRevsByRun.get(item.run_id);
      if (!runSkills) {
        runSkills = new Map<string, Set<string>>();
        skillRevsByRun.set(item.run_id, runSkills);
      }
      let revs = runSkills.get(item.skill_id);
      if (!revs) {
        revs = new Set<string>();
        runSkills.set(item.skill_id, revs);
      }
      revs.add(item.revision);
    }
  }

  for (const item of partitionItems) {
    if (!isExplicitEdgeKind(item)) continue;
    const rawTarget = item.target_id ?? item.parent_event_id;
    if (!rawTarget) continue;
    const targetId = resolveId(aliases, pKey, rawTarget);
    const targetItems = byId.get(targetId);
    if (!targetItems || targetItems.length === 0) continue;

    const laterIds = new Set<string>();
    for (const cite of item.cited_event_ids) {
      const resolved = resolveId(aliases, pKey, cite);
      if (resolved === targetId || resolved === item.event_id) continue;
      const citedItems = byId.get(resolved) ?? [];
      if (citedItems.some((ci) => isFailureItem(ci) && ci.run_id !== null && ci.run_id !== targetItems[0]!.run_id)) {
        laterIds.add(resolved);
      }
    }
    if (laterIds.size === 0 && item.parent_event_id) {
      const parentResolved = resolveId(aliases, pKey, item.parent_event_id);
      const parentItems = byId.get(parentResolved) ?? [];
      if (parentItems.some((pi) => isFailureItem(pi) && pi.run_id !== null && pi.run_id !== targetItems[0]!.run_id)) {
        laterIds.add(parentResolved);
      }
    }
    if (laterIds.size === 0 && item.run_id) {
      for (const other of partitionItems) {
        if (other.run_id === item.run_id && isFailureItem(other) && other.event_id !== targetId) {
          laterIds.add(other.event_id);
        }
      }
    }

    for (const laterId of Array.from(laterIds).sort(compareCodeUnit)) {
      addEdge(lineageNext, targetId, laterId);
      const edge: ExplicitEdge = {
        targetId,
        laterId,
        linkEventId: item.event_id,
        cited: item.cited_event_ids,
      };
      const pairKey = targetId + '\0' + laterId;
      const existing = regressionEdges.get(pairKey);
      if (existing) existing.push(edge);
      else regressionEdges.set(pairKey, [edge]);
    }
  }

  return { commitNext, lineageNext, runNext, regressionEdges, skillRevsByRun, items: partitionItems, byId };
}

function compareOrder(
  anchor: EpisodeItem,
  candidate: EpisodeItem,
  graphs: PartitionGraphs,
): OrderVerdict {
  const dirs = new Set<'before' | 'after'>();
  const bases = new Set<'commit_ancestry' | 'explicit_lineage' | 'serial_stream'>();

  const ivA = commitIntervalOf(anchor);
  const ivB = commitIntervalOf(candidate);
  const commitAToB = (candidate.origin !== 'junit' || ivB?.strictTransition === true) && commitStrictlyPrecedes(ivA, ivB, graphs.commitNext);
  const commitBToA = (anchor.origin !== 'junit' || ivA?.strictTransition === true) && commitStrictlyPrecedes(ivB, ivA, graphs.commitNext);

  if (commitAToB) {
    dirs.add('after');
    bases.add('commit_ancestry');
  }
  if (commitBToA) {
    dirs.add('before');
    bases.add('commit_ancestry');
  }

  const linAToB =
    reaches(graphs.lineageNext, anchor.event_id, candidate.event_id) ||
    (anchor.run_id !== null && candidate.run_id !== null && reaches(graphs.runNext, anchor.run_id, candidate.run_id));
  const linBToA =
    reaches(graphs.lineageNext, candidate.event_id, anchor.event_id) ||
    (anchor.run_id !== null && candidate.run_id !== null && reaches(graphs.runNext, candidate.run_id, anchor.run_id));

  if (linAToB) {
    dirs.add('after');
    bases.add('explicit_lineage');
  }
  if (linBToA) {
    dirs.add('before');
    bases.add('explicit_lineage');
  }

  const commitA = ivA?.end ?? null;
  const commitB = ivB?.end ?? null;
  const hasDistinctRevision = commitA !== null && commitB !== null && commitA !== commitB;

  if (
    anchor.origin === 'junit' && candidate.origin === 'junit' &&
    anchor.args?.certified_serial === true && candidate.args?.certified_serial === true &&
    anchor.producer_stream === candidate.producer_stream &&
    typeof anchor.seq === 'number' &&
    typeof candidate.seq === 'number' &&
    anchor.seq !== candidate.seq &&
    hasDistinctRevision
  ) {
    const msA = parseIsoMs(anchor.occurred_at);
    const msB = parseIsoMs(candidate.occurred_at);
    if (anchor.seq < candidate.seq) {
      const lateHistoricalArrival = commitBToA && msA !== null && msB !== null && msB < msA;
      if (!lateHistoricalArrival) {
        dirs.add('after');
        bases.add('serial_stream');
        if (msA !== null && msB !== null && msA > msB) {
          dirs.add('before');
        }
      }
    } else {
      const lateHistoricalArrival = commitAToB && msA !== null && msB !== null && msA < msB;
      if (!lateHistoricalArrival) {
        dirs.add('before');
        bases.add('serial_stream');
        if (msA !== null && msB !== null && msB > msA) {
          dirs.add('after');
        }
      }
    }
  }

  if (dirs.has('before') && dirs.has('after')) {
    return { relation: 'unordered', basis: 'conflict', conflict: true };
  }
  if (dirs.has('after')) {
    const basis = bases.has('commit_ancestry')
      ? 'commit_ancestry'
      : bases.has('explicit_lineage')
        ? 'explicit_lineage'
        : 'serial_stream';
    return { relation: 'later', basis, conflict: false };
  }
  if (dirs.has('before')) {
    const basis = bases.has('commit_ancestry')
      ? 'commit_ancestry'
      : bases.has('explicit_lineage')
        ? 'explicit_lineage'
        : 'serial_stream';
    return { relation: 'prior', basis, conflict: false };
  }
  return { relation: 'unordered', basis: 'unknown', conflict: false };
}

function collectIntermediateEvents(
  earlier: EpisodeItem,
  later: EpisodeItem,
  tuple: FailureTuple | null,
  graphs: PartitionGraphs,
  pKey: string,
  aliases: Map<string, Map<string, string>>,
): string[] {
  const result = new Set<string>();
  const cEarly = codeRevisionOf(earlier);
  const cLate = codeRevisionOf(later);

  for (const item of graphs.items) {
    if (item.event_id === earlier.event_id || item.event_id === later.event_id) continue;

    if (item.kind === 'correction') {
      const targetsEarlier =
        (item.target_id !== undefined && resolveId(aliases, pKey, item.target_id) === earlier.event_id) ||
        item.cited_event_ids.some((c) => resolveId(aliases, pKey, c) === earlier.event_id);
      const cItem = codeRevisionOf(item);
      const betweenCommits =
        cEarly !== null &&
        cLate !== null &&
        cItem !== null &&
        (cItem === cLate || (reaches(graphs.commitNext, cEarly, cItem) && reaches(graphs.commitNext, cItem, cLate)));
      if (targetsEarlier || betweenCommits) {
        result.add(item.event_id);
      }
      continue;
    }

    if (tuple && PASS_STATUSES.has(item.status) && (item.kind === 'test' || item.kind === 'experiment_attempt')) {
      const sameSubject =
        (tuple.subject_kind === 'test' && item.test_id === tuple.subject_id) ||
        (tuple.subject_kind === 'experiment' && item.experiment_id === tuple.subject_id);
      const sameVariant = (item.variant ?? null) === tuple.variant;
      if (!sameSubject || !sameVariant) continue;
      const cItem = codeRevisionOf(item);
      const betweenCommits =
        cEarly !== null &&
        cLate !== null &&
        cItem !== null &&
        reaches(graphs.commitNext, cEarly, cItem) &&
        reaches(graphs.commitNext, cItem, cLate);
      const betweenSerial =
        earlier.producer_stream === item.producer_stream &&
        later.producer_stream === item.producer_stream &&
        typeof earlier.seq === 'number' &&
        typeof item.seq === 'number' &&
        typeof later.seq === 'number' &&
        earlier.seq < item.seq &&
        item.seq < later.seq &&
        cItem !== null &&
        cItem !== cEarly &&
        cItem !== cLate;
      if (betweenCommits || betweenSerial) {
        result.add(item.event_id);
      }
    }
  }

  const edges = graphs.regressionEdges.get(earlier.event_id + '\0' + later.event_id) ?? [];
  for (const edge of edges) {
    for (const cite of edge.cited) {
      const resolved = resolveId(aliases, pKey, cite);
      const found = graphs.byId.get(resolved) ?? [];
      if (found.some((f) => f.kind === 'correction' || PASS_STATUSES.has(f.status))) {
        result.add(resolved);
      }
    }
  }

  return sortedUnique(result);
}

function collectSkillContextChanges(a: EpisodeItem, b: EpisodeItem, graphs: PartitionGraphs): string[] {
  const mapA = new Map<string, Set<string>>();
  const mapB = new Map<string, Set<string>>();

  const addSkill = (target: Map<string, Set<string>>, skillId: string, rev: string) => {
    let set = target.get(skillId);
    if (!set) {
      set = new Set<string>();
      target.set(skillId, set);
    }
    set.add(rev);
  };

  if (a.skill_id && a.revision) addSkill(mapA, a.skill_id, a.revision);
  if (b.skill_id && b.revision) addSkill(mapB, b.skill_id, b.revision);

  if (a.run_id) {
    const runSkills = graphs.skillRevsByRun.get(a.run_id);
    if (runSkills) {
      for (const [sid, revs] of runSkills.entries()) {
        for (const r of revs) addSkill(mapA, sid, r);
      }
    }
  }
  if (b.run_id) {
    const runSkills = graphs.skillRevsByRun.get(b.run_id);
    if (runSkills) {
      for (const [sid, revs] of runSkills.entries()) {
        for (const r of revs) addSkill(mapB, sid, r);
      }
    }
  }

  const changes: string[] = [];
  for (const sid of Array.from(mapA.keys()).sort(compareCodeUnit)) {
    const revsA = Array.from(mapA.get(sid)!).sort(compareCodeUnit);
    const revsB = mapB.has(sid) ? Array.from(mapB.get(sid)!).sort(compareCodeUnit) : [];
    for (const ra of revsA) {
      for (const rb of revsB) {
        if (ra !== rb) {
          changes.push('skill_revision:' + sid + ':' + ra + '->' + rb);
        }
      }
    }
  }
  return sortedUnique(changes);
}

function resolveAnchorFailure(
  anchor: EpisodeItem,
  graphs: PartitionGraphs,
  pKey: string,
  aliases: Map<string, Map<string, string>>,
): EpisodeItem | null {
  if (extractFailureTuple(anchor) !== null) return anchor;
  if (anchor.kind !== 'correction') return null;

  const refIds: string[] = [];
  if (anchor.target_id) refIds.push(resolveId(aliases, pKey, anchor.target_id));
  if (anchor.parent_event_id) refIds.push(resolveId(aliases, pKey, anchor.parent_event_id));
  for (const cite of anchor.cited_event_ids) refIds.push(resolveId(aliases, pKey, cite));

  for (const rid of refIds) {
    const targets = graphs.byId.get(rid) ?? [];
    for (const t of targets) {
      if (extractFailureTuple(t) !== null) return t;
    }
  }
  return null;
}

function isExcludedCandidate(anchorFailure: EpisodeItem, anchorEvent: EpisodeItem, cand: EpisodeItem): boolean {
  if (cand.event_id === anchorEvent.event_id || cand.event_id === anchorFailure.event_id) return true;
  if (cand.run_id === null) return true;
  if (anchorFailure.run_id !== null && cand.run_id === anchorFailure.run_id) return true;
  if (cand.retry_of === anchorFailure.event_id || anchorFailure.retry_of === cand.event_id) return true;
  if (anchorFailure.reconciled_event_ids.includes(cand.event_id)) return true;
  return false;
}

function deduplicateCandidatesByRun(candidates: EpisodeItem[]): EpisodeItem[] {
  const byRun = new Map<string, EpisodeItem[]>();
  for (const cand of candidates) {
    const key = cand.run_id ?? cand.event_id;
    const list = byRun.get(key);
    if (list) list.push(cand);
    else byRun.set(key, [cand]);
  }

  const deduped: EpisodeItem[] = [];
  for (const runKey of Array.from(byRun.keys()).sort(compareCodeUnit)) {
    const group = byRun.get(runKey)!;
    const groupIds = new Set(group.map((g) => g.event_id));
    const nonRetries = group.filter((g) => !g.retry_of || !groupIds.has(g.retry_of));
    const pool = nonRetries.length > 0 ? nonRetries : group;
    pool.sort(compareTotalSort);
    deduped.push(pool[0]!);
  }
  return deduped;
}

function classifyForAnchor(
  anchorEvent: EpisodeItem,
  graphs: PartitionGraphs,
  pKey: string,
  aliases: Map<string, Map<string, string>>,
  gaps: Record<string, number>,
): EpisodeItem[] {
  const anchorFailure = resolveAnchorFailure(anchorEvent, graphs, pKey, aliases);
  const anchorTuple = anchorFailure ? extractFailureTuple(anchorFailure) : null;

  const priorIds: string[] = [];
  const laterIds: string[] = [];
  const unorderedIds: string[] = [];
  const allIntermediates = new Set<string>();
  const allExplicitEdges = new Set<string>();
  const allContextChanges = new Set<string>();
  const matchedItems: EpisodeItem[] = [anchorEvent];
  let anyOrderConflict = false;
  let anchorMatchType: EpisodeRecurrenceGroup['match_type'] = 'none';
  let anchorOrderBasis: EpisodeRecurrenceGroup['order_basis'] = 'unknown';

  if (anchorEvent.kind === 'correction' && anchorFailure && anchorFailure.event_id !== anchorEvent.event_id) {
    allIntermediates.add(anchorEvent.event_id);
  }

  const rawCandidates: EpisodeItem[] = [];
  for (const cand of graphs.items) {
    if (cand.event_id === anchorEvent.event_id) continue;
    if (isExplicitEdgeKind(cand)) continue;
    if (!anchorFailure) continue;

    const isLinkedOriginalFailure =
      anchorEvent.kind === 'correction' && cand.event_id === anchorFailure.event_id;

    if (!isLinkedOriginalFailure && isExcludedCandidate(anchorFailure, anchorEvent, cand)) {
      continue;
    }

    const candTuple = extractFailureTuple(cand);
    const exactTupleMatch = anchorTuple !== null && candTuple !== null && candTuple.key === anchorTuple.key;

    const fwdRegEdges = graphs.regressionEdges.get(anchorFailure.event_id + '\0' + cand.event_id) ?? [];
    const revRegEdges = graphs.regressionEdges.get(cand.event_id + '\0' + anchorFailure.event_id) ?? [];
    const anchorDirectFwd = graphs.regressionEdges.get(anchorEvent.event_id + '\0' + cand.event_id) ?? [];
    const explicitEdgeMatch = fwdRegEdges.length > 0 || revRegEdges.length > 0 || anchorDirectFwd.length > 0;

    if (!exactTupleMatch && !explicitEdgeMatch && !isLinkedOriginalFailure) continue;
    rawCandidates.push(cand);
  }

  const candidates = deduplicateCandidatesByRun(rawCandidates);

  for (const cand of candidates) {
    if (!anchorFailure) continue;
    const candTuple = extractFailureTuple(cand);
    const exactTupleMatch = anchorTuple !== null && candTuple !== null && candTuple.key === anchorTuple.key;
    const fwdRegEdges = graphs.regressionEdges.get(anchorFailure.event_id + '\0' + cand.event_id) ?? [];
    const revRegEdges = graphs.regressionEdges.get(cand.event_id + '\0' + anchorFailure.event_id) ?? [];
    const anchorDirectFwd = graphs.regressionEdges.get(anchorEvent.event_id + '\0' + cand.event_id) ?? [];
    const allCandEdges = [...fwdRegEdges, ...revRegEdges, ...anchorDirectFwd];
    const explicitEdgeMatch = allCandEdges.length > 0;
    const candEdgeIds = sortedUnique(allCandEdges.map((e) => e.linkEventId));
    for (const eid of candEdgeIds) allExplicitEdges.add(eid);

    const verdict = compareOrder(anchorEvent, cand, graphs);
    if (verdict.conflict) {
      anyOrderConflict = true;
      addGap(gaps, 'order_conflict');
    }

    const matchType: EpisodeRecurrenceGroup['match_type'] =
      exactTupleMatch && explicitEdgeMatch
        ? 'both'
        : exactTupleMatch
          ? 'exact_tuple'
          : 'explicit_regression_edge';

    if (anchorMatchType === 'none') anchorMatchType = matchType;
    else if (anchorMatchType !== matchType) anchorMatchType = 'both';

    if (verdict.conflict) anchorOrderBasis = 'conflict';
    else if (anchorOrderBasis === 'unknown' && verdict.basis !== 'unknown') anchorOrderBasis = verdict.basis;

    const earlier = verdict.relation === 'prior' ? cand : anchorFailure;
    const later = verdict.relation === 'prior' ? anchorFailure : cand;
    const intermediates =
      verdict.relation === 'unordered'
        ? []
        : collectIntermediateEvents(earlier, later, anchorTuple, graphs, pKey, aliases);
    if (anchorEvent.kind === 'correction') {
      if (!intermediates.includes(anchorEvent.event_id)) intermediates.push(anchorEvent.event_id);
      intermediates.sort(compareCodeUnit);
    }
    for (const mid of intermediates) allIntermediates.add(mid);

    const contextChanges = collectSkillContextChanges(earlier, later, graphs);
    for (const cc of contextChanges) allContextChanges.add(cc);

    if (verdict.relation === 'prior') priorIds.push(cand.event_id);
    else if (verdict.relation === 'later') laterIds.push(cand.event_id);
    else unorderedIds.push(cand.event_id);

    const candCitations = sortedUnique([
      anchorEvent.event_id,
      anchorFailure.event_id,
      cand.event_id,
      ...intermediates,
      ...candEdgeIds,
    ]);

    cand.recurrence_class = verdict.relation as EpisodeRecurrenceClass;
    cand.recurrence_group = {
      anchor_event_id: anchorEvent.event_id,
      tuple_key: anchorTuple?.key ?? null,
      match_type: matchType,
      order_basis: verdict.basis,
      order_conflict: verdict.conflict,
      prior_event_ids: verdict.relation === 'prior' ? [cand.event_id] : [],
      later_event_ids: verdict.relation === 'later' ? [cand.event_id] : [],
      unordered_event_ids: verdict.relation === 'unordered' ? [cand.event_id] : [],
      intermediate_event_ids: intermediates,
      explicit_edge_ids: candEdgeIds,
      cited_event_ids: candCitations,
      context_changes: contextChanges,
    };

    matchedItems.push(cand);
  }

  const anchorCitations = sortedUnique([
    anchorEvent.event_id,
    ...(anchorFailure ? [anchorFailure.event_id] : []),
    ...priorIds,
    ...laterIds,
    ...unorderedIds,
    ...allIntermediates,
    ...allExplicitEdges,
  ]);

  anchorEvent.recurrence_class = 'anchor';
  anchorEvent.recurrence_group = {
    anchor_event_id: anchorEvent.event_id,
    tuple_key: anchorTuple?.key ?? null,
    match_type: anchorMatchType,
    order_basis: anchorOrderBasis,
    order_conflict: anyOrderConflict,
    prior_event_ids: sortedUnique(priorIds),
    later_event_ids: sortedUnique(laterIds),
    unordered_event_ids: sortedUnique(unorderedIds),
    intermediate_event_ids: sortedUnique(allIntermediates),
    explicit_edge_ids: sortedUnique(allExplicitEdges),
    cited_event_ids: anchorCitations,
    context_changes: sortedUnique(allContextChanges),
  };

  return matchedItems;
}

export function projectRecurrenceView(
  activeItems: EpisodeItem[],
  aliases: Map<string, Map<string, string>>,
  anchorEventId: string | undefined,
  gaps: Record<string, number>,
): RecurrenceOutput {
  const byPartition = new Map<string, EpisodeItem[]>();
  for (const item of activeItems) {
    const pKey = partitionKey(item);
    const list = byPartition.get(pKey);
    if (list) list.push(item);
    else byPartition.set(pKey, [item]);
  }

  const out: EpisodeItem[] = [];
  let partial = false;

  if (anchorEventId !== undefined) {
    let foundAnchor = false;
    for (const pKey of Array.from(byPartition.keys()).sort(compareCodeUnit)) {
      const pItems = byPartition.get(pKey)!;
      const resolvedAnchor = resolveId(aliases, pKey, anchorEventId);
      const anchors = pItems.filter(
        (item) => item.event_id === resolvedAnchor || item.reconciled_event_ids.includes(anchorEventId),
      );
      if (anchors.length === 0) continue;
      foundAnchor = true;
      const graphs = buildPartitionGraphs(pItems, pKey, aliases);
      for (const anchor of anchors) {
        out.push(...classifyForAnchor(anchor, graphs, pKey, aliases, gaps));
      }
    }
    if (!foundAnchor) {
      addGap(gaps, 'missing_anchor');
      partial = true;
    }
    return { items: Array.from(new Set(out)), partial, gaps };
  }

  for (const pKey of Array.from(byPartition.keys()).sort(compareCodeUnit)) {
    const pItems = byPartition.get(pKey)!;
    const graphs = buildPartitionGraphs(pItems, pKey, aliases);
    const byTuple = new Map<string, EpisodeItem[]>();

    for (const item of pItems) {
      const tuple = extractFailureTuple(item);
      if (!tuple) continue;
      const list = byTuple.get(tuple.key);
      if (list) list.push(item);
      else byTuple.set(tuple.key, [item]);
    }

    const handledAnchors = new Set<string>();
    for (const tupleKey of Array.from(byTuple.keys()).sort(compareCodeUnit)) {
      const group = byTuple.get(tupleKey)!;
      const distinctRuns = new Set(group.map((g) => g.run_id).filter((r): r is string => r !== null));
      if (distinctRuns.size < 2) continue;

      let chosenAnchor = group[0]!;
      for (const candidate of group) {
        const isMinimal = group.every(
          (other) => other === candidate || compareOrder(candidate, other, graphs).relation !== 'prior',
        );
        if (isMinimal) {
          chosenAnchor = candidate;
          break;
        }
      }
      handledAnchors.add(chosenAnchor.event_id);
      out.push(...classifyForAnchor(chosenAnchor, graphs, pKey, aliases, gaps));
    }

    for (const edges of graphs.regressionEdges.values()) {
      for (const edge of edges) {
        if (handledAnchors.has(edge.targetId)) continue;
        const targets = graphs.byId.get(edge.targetId) ?? [];
        if (targets.length === 0) continue;
        handledAnchors.add(edge.targetId);
        out.push(...classifyForAnchor(targets[0]!, graphs, pKey, aliases, gaps));
      }
    }
  }

  return { items: Array.from(new Set(out)), partial, gaps };
}
