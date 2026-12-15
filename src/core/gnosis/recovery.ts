import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { digest, sha256 } from '../persistence/digest.ts';
import { latest, reviewGrant, withPrivateOrigin, type Origin } from './decision.ts';
import { checkOutput, completed, Hold, parseReply, ratingInput, request, routePin, type Reply } from './editor.ts';
import { reviewAction, type ReviewScope } from './review.ts';
import { bundleIdentity, maxBytes, pins, profile, validateIdea, type Stage } from './records.ts';
import { dailyBudget, enabled, phaseBudget, requireRoom, sourceBudget } from './work.ts';
import { diagnostic, outcome, workCoverage } from './status.ts';
import { bindingPin, owner } from './authority.ts';
import { authorizeWrite } from '../persistence/authority.ts';

interface GrantInfo {
  enabled: boolean; expired: boolean; expires_at: string; ceiling: number; spent: number; reserved: number;
  remaining: number; grant_id: string; purpose: string; classification: string;
  schema_hash: string; vectors_hash: string; profile: string; route_hash: string; recipe_hash: string;
}

export function operatorStatus(engine: BrainEngine, scope: ReviewScope) {
  return withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot, origin) => {
    const [grant] = await tx.executeRaw<GrantInfo>(`SELECT enabled,expires_at,expires_at<=clock_timestamp() AS expired,
      budget AS ceiling,spent,reserved,budget-spent-reserved AS remaining,grant_id,purpose,classification,
      schema_hash,vectors_hash,profile,route_hash,recipe_hash FROM gnosis_grants WHERE page_id=$1`, [snapshot.page.id]);
    const jobs = await tx.executeRaw<{ id: string; state: string; reason: string | null; attempts: {reference: string; state: string; stage: string}[] | null }>(`SELECT w.id,w.state,w.reason,w.created_at,
      (SELECT jsonb_agg(jsonb_build_object('stage',stage,'state',state,'reference',input_ref) ORDER BY stage, input_ref)
         FROM gnosis_attempts WHERE work_id=w.id) AS attempts FROM gnosis_work w
      WHERE w.page_id=$1 ORDER BY created_at DESC,id LIMIT 50`, [snapshot.page.id]);
    const coverage = await workCoverage(tx, snapshot.page.id);
    const [tick] = await tx.executeRaw<{ last_tick: Date | null; last_result: string | null; last_correlation: string | null }>(
      `SELECT last_tick,last_result,last_correlation FROM gnosis_generation_heads WHERE page_id=$1`,
      [snapshot.page.id]);
    const expected = { ...pins, profile, route: routePin };
    const observed = { ...await bundleIdentity(), route: routePin };
    const authorized = grant ? { schema: grant.schema_hash, vectors: grant.vectors_hash, profile: grant.profile, route: grant.route_hash } : null;
    const matchesBuild = digest(expected) === digest(observed);
    const compatible = matchesBuild && (!authorized || digest(authorized) === digest(expected));
    const on = await enabled(tx);
    const daily = await dailyBudget(tx);
    const source = await sourceBudget(tx, origin.incarnation);
    const phase = await phaseBudget(tx, jobs[0]?.id);
    const bytes = Buffer.byteLength(snapshot.page.compiled_truth);
    const full = origin.head.annotation_current && bytes <= maxBytes && snapshot.page.compiled_truth.length >= 500;
    const gate = !on ? 'disabled' : !grant || !grant.enabled || grant.expired || grant.classification !== 'private' ||
      grant.purpose !== 'private_ideas' ? 'grant_missing' : !compatible ? 'schema_mismatch' : !full ? 'partial' :
      jobs[0]?.state === 'held' ? jobs[0].reason ?? 'held' :
      daily.exhausted || source.remaining < 1 || grant.remaining < 1 || phase.ceiling === 0 ? 'budget' : jobs[0]?.state ?? 'ready';
    const state = outcome(gate);
    const details = jobs.map(job => {
      const uncertain = job.attempts?.find(a => a.state === 'unknown');
      const result = outcome(job.reason ?? job.state);
      return { ...job, code: result.code, ...(result.degraded ? { recovery: diagnostic(result.reason, scope, uncertain?.reference) } : {}) };
    });
    const cap = daily.exhausted ? 'day' : !source.remaining ? 'source' : gate === 'phase_limit' || !phase.ceiling ? 'phase' : 'page';
    const budget = { cap, reset_at: daily.exhausted ? daily.reset_at : null,
      spent: grant?.spent ?? 0, reserved: grant?.reserved ?? 0, source, phase, daily, limit: grant?.ceiling ?? 0,
      remaining: Math.max(0, Math.min(grant?.remaining ?? 0, daily.limit - daily.used, source.remaining)) };
    const recovery = diagnostic(state.reason, scope, details[0]?.attempts?.find(a => a.state === 'unknown')?.reference);
    const readiness = { ...state, ...tick, next: state.degraded ? null : 'next_eligible_maintenance',
      ...(state.degraded ? { recovery: { ...recovery, ...(state.reason === 'budget' ? { budget,
        fix: daily.exhausted ? { ...recovery.fix, retry_after_seconds: Math.max(1, Math.ceil((Date.parse(daily.reset_at) - Date.now()) / 1000)) }
          : { ...recovery.fix, next: 'run' } } : {}) } } : {}) };
    return { generation: origin.head.generation, grant: grant ?? null, budget, readiness, enabled: on, capacity: origin.head.capacity,
      bundle: { expected, observed, authorized, compatible, matchesBuild }, coverage: { ...coverage, full, over_cap: bytes > maxBytes },
      jobs: details, truncated: coverage.total > jobs.length };
  });
}

export async function sourcePreview(engine: BrainEngine, source: string) {
  const { writer, binding } = await owner(engine, source);
  await authorizeWrite(engine, writer, 'submit_job', 'maintenance');
  const [config] = await engine.executeRaw<{ enabled: boolean; capacity: number; budget: number; actor: string; binding_hash: string }>(
    `SELECT enabled,capacity,budget,actor,binding_hash FROM gnosis_profiles WHERE incarnation=$1`, [writer.sourceIncarnation]);
  if (config && (config.actor !== writer.principal.id || config.binding_hash !== bindingPin(binding))) throw new Hold('refused');
  const on = !!config?.enabled && await enabled(engine);
  const pages = await engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM pages p
    JOIN gnosis_generation_heads h ON p.id=h.page_id WHERE p.source_id=$1 AND h.incarnation=$2
    AND h.reviewer=$3 AND h.process_allowed AND h.idea_allowed ORDER BY p.id LIMIT 51`,
    [source, writer.sourceIncarnation, writer.principal.id]);
  const selected: Array<Pick<Awaited<ReturnType<typeof operatorStatus>>, 'generation' | 'readiness' | 'coverage' | 'budget' | 'jobs' | 'truncated'> &
    { slug: string; compatible: boolean }> = [];
  const readPageStatus = async (slug: string) => {
    try {
      return await operatorStatus(engine, { source, slug });
    } catch (e) {
      if ((e as { code?: string })?.code === 'permission_denied') return null;
      throw e;
    }
  };
  for (const { slug } of pages.slice(0, 50)) {
    const pageStatus = await readPageStatus(slug);
    if (!pageStatus) continue;
    const { generation, readiness, coverage, budget, bundle, jobs, truncated } = pageStatus;
    selected.push({ slug, generation, readiness, coverage, budget, compatible: bundle.compatible, jobs: jobs.slice(0, 5),
      truncated: truncated || jobs.length > 5 });
  }
  const count = (key: 'pending' | 'blocked' | 'zero') => selected.reduce((n, page) => n + page.coverage[key], 0);
  const daily = await dailyBudget(engine);
  const shared = config ? await sourceBudget(engine, writer.sourceIncarnation) : null;
  const waiting = !on ? 'disabled' : !selected.length ? 'grant_missing' :
    selected.find(p => p.readiness.degraded)?.readiness.reason ?? 'ready';
  const summary = { selected, pending: count('pending'), blocked: count('blocked'), zero: count('zero'), truncated: pages.length > 50,
    capacity: config?.capacity ?? null, shared, ...outcome(waiting),
    next: waiting === 'ready' ? 'waiting_for_maintenance' : null,
    oldest_seconds: Math.max(0, ...selected.map(p => p.coverage.oldest_seconds ?? 0)),
    scope: 'first_50_tracked_pages', full: selected.filter(page => page.coverage.full).length,
    over_cap: selected.filter(page => page.coverage.over_cap).length,
    paused: selected.filter(page => page.readiness.reason === 'disabled').length,
    ceiling: on ? Math.min(Math.max(0, daily.limit - daily.used), shared?.remaining ?? 0, selected.reduce((n, page) => n + page.budget.remaining, 0)) : 0,
    effects: 'none' };
  return { ...summary, expect: digest(summary) };
}

async function uncertain(tx: BrainEngine, snapshot: PageSnapshot, origin: Origin, reference: string) {
  const grant = await reviewGrant(tx, origin);
  const [work] = await tx.executeRaw<{ id: string; target: string | null; base_digest: string; retry_of: string | null;
    available: number; input_hash: string; stage: Stage; candidate: string }>(
    `SELECT w.id,w.target,w.base_digest,w.retry_of,g.budget-g.reserved-g.spent AS available,a.input_hash,a.stage,a.target AS candidate
      FROM gnosis_work w JOIN gnosis_attempts a ON a.work_id=w.id JOIN gnosis_grants g ON g.page_id=w.page_id
      WHERE w.page_id=$1 AND w.epoch=$2 AND w.revision=$3 AND w.grant_pin=$4 AND w.expected_head=$5
        AND w.state='held' AND w.reason='send_unknown' AND a.input_ref=$6 AND a.state='unknown'
        AND (w.target IS NULL OR a.stage='rate')
        AND g.reserved>0 FOR UPDATE OF a,w`,
    [snapshot.page.id, origin.head.epoch, snapshot.revision, grant, origin.head.generation, reference]);
  if (!work) throw new Hold('stale_attempt');
  const target = work.target && (await latest(tx, origin.head))?.find(item => item.idea_id === work.target);
  if (work.target && (!target || digest(target) !== work.base_digest)) throw new Hold('stale_target');
  if (target) {
    validateIdea(target, origin.head, snapshot.page.compiled_truth);
    if (!(await tx.executeRaw('SELECT 1 FROM gnosis_idea_policies WHERE page_id=$1 AND idea_id=$2 AND permitted FOR SHARE',
      [snapshot.page.id, target.idea_id])).length) throw new Hold('stale_target');
  }
  const text = snapshot.page.compiled_truth;
  let prior = target ? ratingInput(target) : undefined;
  if (!target && work.stage !== 'extract') {
    const saved = async (stage: 'extract' | 'rewrite', candidate: string) => {
      const [row] = await tx.executeRaw<{ input_ref: string; state: string; response: Record<string, unknown> | null }>(
        `SELECT input_ref,state,response FROM gnosis_attempts WHERE work_id=$1 AND stage=$2 AND target=$3 FOR SHARE`,
        [work.id, stage, candidate]);
      if (row?.state === 'skipped' && stage === 'rewrite') return null;
      if (row?.state !== 'completed' || !row.response) throw new Hold('stale_input');
      return checkOutput(request(stage, row.input_ref, text, prior), row.response, origin.head);
    };
    prior = (await saved('extract', 'page'))?.proposals?.find(item => item.key === work.candidate);
    if (!prior) throw new Hold('stale_target');
    if (work.stage === 'rate') prior = (await saved('rewrite', work.candidate))?.rewritten ?? prior;
  }
  const packet = request(work.stage, reference, text, prior, target ? 'fixture-v2' : 'fixture-v1');
  if (packet.input_sha256 !== work.input_hash) throw new Hold('stale_input');
  const day = await dailyBudget(tx);
  const source = await sourceBudget(tx, origin.incarnation);
  const phase = await phaseBudget(tx);
  work.available = Math.min(work.available, source.remaining, phase.remaining);
  return { packet, work, grant, day, pin: digest([reference, grant, work, origin.reviewer, origin.head.generation, day, source, phase]) };
}

async function uncertainForAbandon(tx: BrainEngine, snapshot: PageSnapshot, origin: Origin, reference: string) {
  const [work] = await tx.executeRaw<{
    id: string; target: string | null; base_digest: string | null; retry_of: string | null;
    available: number; input_hash: string; stage: Stage; candidate: string;
    epoch: string | bigint; revision: string; grant_pin: string; expected_head: number;
  }>(
    `SELECT w.id,w.target,w.base_digest,w.retry_of,g.budget-g.reserved-g.spent AS available,a.input_hash,a.stage,a.target AS candidate,
            w.epoch,w.revision,w.grant_pin,w.expected_head
      FROM gnosis_work w JOIN gnosis_attempts a ON a.work_id=w.id JOIN gnosis_grants g ON g.page_id=w.page_id
      WHERE w.page_id=$1 AND w.state='held' AND w.reason='send_unknown'
        AND a.input_ref=$2 AND a.state='unknown'
        AND (w.target IS NULL OR a.stage='rate')
        AND g.reserved>0 FOR UPDATE OF a,w`,
    [snapshot.page.id, reference]);
  if (!work) throw new Hold('stale_attempt');
  const day = await dailyBudget(tx);
  const source = await sourceBudget(tx, origin.incarnation);
  const phase = await phaseBudget(tx);
  const available = Math.max(0, Math.min(work.available, source.remaining, phase.remaining));
  return {
    work: { ...work, available },
    day,
    pin: digest(['abandon', reference, work.id, work.grant_pin, String(work.epoch), work.revision, work.expected_head,
      origin.reviewer, origin.head.generation, day, source, phase]),
  };
}

async function canReconcileReply(tx: BrainEngine, snapshot: PageSnapshot, origin: Origin, reference: string, reply: Reply) {
  const [active] = await tx.executeRaw<{ enabled: boolean; process_allowed: boolean }>(
    `SELECT f.enabled,h.process_allowed FROM gnosis_generation_heads h JOIN gnosis_profiles f ON f.incarnation=h.incarnation WHERE h.page_id=$1`,
    [snapshot.page.id]);
  if (!active?.enabled || !active.process_allowed) return false;
  try {
    const { packet } = await uncertain(tx, snapshot, origin, reference);
    const response = parseReply(reply);
    checkOutput(packet, response, origin.head);
    return true;
  } catch {
    return false;
  }
}

type Recovery = 'abandon' | 'reconcile' | 'allow_one_duplicate';

export async function recoveryPreview(engine: BrainEngine, scope: ReviewScope, reference: string,
  lookup: (reference: string) => Promise<Reply | null>, choice: Recovery) {
  if (choice === 'abandon') {
    const { work, pin, day } = await withPrivateOrigin(engine, scope.source, scope.slug,
      (tx, snapshot, origin) => uncertainForAbandon(tx, snapshot, origin, reference), undefined, true);
    const reply = await lookup(reference);
    if (reply) {
      const reconcilable = await withPrivateOrigin(engine, scope.source, scope.slug,
        (tx, snapshot, origin) => canReconcileReply(tx, snapshot, origin, reference, reply), undefined, true);
      if (reconcilable) throw new Hold('reconcile_first');
    }
    return { reference, choice, charge: reply ? 'returned' : 'unknown', ceiling: 0,
      remaining: Math.min(work.available, Math.max(0, day.limit - day.used)), reset_at: day.reset_at, effects: 'none',
      expect: digest([choice, pin, reply]) };
  }
  const { work, pin, day } = await withPrivateOrigin(engine, scope.source, scope.slug,
    (tx, snapshot, origin) => uncertain(tx, snapshot, origin, reference));
  const reply = await lookup(reference);
  if (choice === 'allow_one_duplicate' && (work.retry_of || !work.target || work.available < 1 || day.exhausted)) throw new Hold('retry_unavailable');
  if (reply && choice !== 'reconcile') throw new Hold('reconcile_first');
  if (!reply && choice === 'reconcile') throw new Hold('send_unknown');
  return { reference, choice, charge: reply ? 'returned' : 'unknown', ceiling: choice === 'allow_one_duplicate' ? 1 : 0,
    remaining: Math.min(work.available, Math.max(0, day.limit - day.used)), reset_at: day.reset_at, effects: 'none',
    expect: digest([choice, pin, reply]) };
}

export async function resolveAttempt(engine: BrainEngine, scope: ReviewScope, reference: string,
  lookup: (reference: string) => Promise<Reply | null>, choice: Recovery, expect: string, requestId: string) {
  const allowInactive = choice === 'abandon';
  const prior = await withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot, origin) => {
    const [action] = await tx.executeRaw<{ work_id: string; kind: string; pin: string }>(`SELECT work_id,kind,pin FROM gnosis_actions
      WHERE actor=$1 AND request_id=$2 AND page_id=$3`, [origin.reviewer, requestId, snapshot.page.id]);
    if (action) {
      if (action.kind !== choice || action.pin !== digest([reference, expect])) throw new Hold('stale_attempt');
      return action.work_id;
    }
    if (choice === 'abandon') await uncertainForAbandon(tx, snapshot, origin, reference);
    else await uncertain(tx, snapshot, origin, reference);
    return null;
  }, undefined, allowInactive);
  if (prior) return prior;
  const reply = await lookup(reference);
  return reviewAction(engine, scope, requestId, choice, digest([reference, expect]), async (tx, snapshot, origin) => {
    if (choice === 'abandon') {
      const { work, pin } = await uncertainForAbandon(tx, snapshot, origin, reference);
      if (expect !== digest([choice, pin, reply])) throw new Hold('stale_attempt');
      if (reply && await canReconcileReply(tx, snapshot, origin, reference, reply)) throw new Hold('reconcile_first');
      await tx.executeRaw(`UPDATE gnosis_work SET reason='abandoned' WHERE id=$1`, [work.id]);
      return work.id;
    }
    const { work, packet, pin, grant, day } = await uncertain(tx, snapshot, origin, reference);
    if (expect !== digest([choice, pin, reply])) throw new Hold('stale_attempt');
    if (reply) {
      if (choice !== 'reconcile') throw new Hold('reconcile_first');
      const response = parseReply(reply);
      checkOutput(packet, response, origin.head);
      const receipt = completed(packet, response, reply.actual, Date.now());
      await tx.executeRaw(`UPDATE gnosis_attempts SET state='completed',receipt=$2::text::jsonb,response=$3::text::jsonb
        WHERE input_ref=$1`, [reference, JSON.stringify(receipt), JSON.stringify(response)]);
      await tx.executeRaw(`UPDATE gnosis_grants SET reserved=reserved-1,spent=spent+1 WHERE page_id=$1`, [snapshot.page.id]);
      await tx.executeRaw(`UPDATE gnosis_work SET state='pending',reason=NULL WHERE id=$1`, [work.id]);
      return work.id;
    }
    if (choice !== 'allow_one_duplicate' || work.retry_of || !work.target || work.available < 1 || day.exhausted) throw new Hold('retry_unavailable');
    await requireRoom(tx, origin);
    await tx.executeRaw(`UPDATE gnosis_work SET reason='duplicate_authorized' WHERE id=$1`, [work.id]);
    const [copy] = await tx.executeRaw<{ id: string }>(`INSERT INTO gnosis_work
      (page_id,work_key,epoch,revision,input_hash,grant_pin,expected_head,state,target,base_digest,retry_of)
      VALUES($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10) RETURNING id`,
      [snapshot.page.id, expect, origin.head.epoch, snapshot.revision, sha256(snapshot.page.compiled_truth), grant,
        origin.head.generation, work.target, work.base_digest, work.id]);
    return copy.id;
  }, allowInactive);
}
