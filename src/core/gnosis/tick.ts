import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isSupportedGnosisEngine } from './authority.ts';
import { digest, jsonBytes } from '../persistence/digest.ts';
import { checkOutput, completed, Hold, parseReply, ratingInput, request, requested, type Recipe, type Reply, type Request } from './editor.ts';
import { ground, maxBytes, profile, validateIdea, verifyBundle, type Idea, type Proposal, type Receipt, type Stage } from './records.ts';
import { claim, dailyBudget, enabled, nextCandidate, phaseBudget, sourceBudget, withLease, type Candidate, type Lease, type Slot } from './work.ts';
import { maintenanceSummary, recordTrace, workCoverage } from './status.ts';

type Boundary = 'claimed' | 'reserving' | 'reserved' | 'sending' | 'dispatched' | 'settled' | 'replied' | 'proposed';
export interface SyntheticTick {
  recipe: Recipe;
  clock: () => number;
  window?: number;
  source?: string;
  send: (request: Request, signal: AbortSignal) => Promise<Reply>;
  reconcile?: (inputRef: string) => Promise<Reply | { state: 'not_charged'; input_ref: string } | null>;
  interrupt?: (point: Boundary, stage?: Stage) => boolean;
  report: (status: string, summary: ReturnType<typeof maintenanceSummary>) => void;
}

class Interrupted extends Error {
  constructor(readonly cancelled = false) { super(); }
}
class NotCharged extends Hold {
  constructor(readonly reference: string) { super('not_charged'); }
}
interface Attempt {
  input_ref: string;
  input_hash: string;
  state: string;
  receipt: Receipt | null;
  response: Record<string, unknown> | null;
}

function pause(runtime: SyntheticTick, point: Boundary, signal: AbortSignal, stage?: Stage) {
  const interrupted = !signal.aborted && runtime.interrupt?.(point, stage);
  if (signal.aborted || interrupted) throw new Interrupted(signal.aborted);
}

async function settle(engine: BrainEngine, slot: Lease, stage: Stage, target: string) {
  await engine.transaction(async tx => {
    await tx.executeRaw('SELECT 1 FROM gnosis_grants WHERE page_id=$1 FOR UPDATE', [slot.candidate.id]);
    const [attempt] = await tx.executeRaw(`UPDATE gnosis_attempts SET state='replied',updated_at=now()
      WHERE work_id=$1 AND stage=$2 AND target=$3 AND state='sent' RETURNING 1`, [slot.id, stage, target]);
    if (attempt) await tx.executeRaw(`UPDATE gnosis_grants SET reserved=reserved-1,spent=spent+1 WHERE page_id=$1`, [slot.candidate.id]);
  });
}

async function bounded<T>(signal: AbortSignal, call: () => Promise<T>) {
  signal.throwIfAborted();
  let stop: () => void;
  const aborted = new Promise<never>((_, reject) => { stop = () => reject(new Hold('send_unknown')); });
  signal.addEventListener('abort', stop!, { once: true });
  try { return await Promise.race([call(), aborted]); }
  finally { signal.removeEventListener('abort', stop!); }
}

async function reconcile(runtime: SyntheticTick, signal: AbortSignal, ref: string, hash: string, state: string) {
  const missing = new Hold(state === 'sent' ? 'send_unknown' : 'invalid_response');
  const found = await bounded(signal, async () => runtime.reconcile?.(ref)).catch(() => null);
  if (!found || typeof found !== 'object') throw missing;
  if ('state' in found) {
    if (state === 'sent' && found.state === 'not_charged' && found.input_ref === ref &&
        Object.keys(found).length === 2) throw new NotCharged(ref);
    throw missing;
  }
  let response;
  try { response = parseReply(found); } catch { throw missing; }
  if (response?.input_ref !== ref || response.input_sha256 !== hash) throw missing;
  return { reply: found, response };
}

async function stageResult(engine: BrainEngine, runtime: SyntheticTick, slot: Slot, signal: AbortSignal,
  stage: Stage, prior?: Proposal) {
  const target = prior?.key ?? 'page';
  const args = [slot.id, stage, target];
  const guarded = <T>(run: Parameters<typeof withLease<T>>[3]) => withLease(engine, slot, runtime.clock(), run);
  const prepared = await guarded(async ({ tx, text, origin }) => {
    const [old] = await tx.executeRaw<Attempt>(`SELECT input_ref,input_hash,state,response,receipt FROM gnosis_attempts
      WHERE work_id=$1 AND stage=$2 AND target=$3 FOR UPDATE`, args);
    const packet = request(stage, old?.input_ref ?? crypto.randomUUID(), text, prior, slot.rerate ? 'fixture-v2' : 'fixture-v1');
    if (old && old.input_hash !== packet.input_sha256) throw new Hold('stale_input');
    if (old?.state === 'completed' && old.receipt && old.response) {
      return { state: old.state, packet, saved: { output: checkOutput(packet, old.response, origin.head), receipt: old.receipt } };
    }
    if (old) return { state: old.state, packet };
    await tx.executeRaw(`SELECT pg_advisory_xact_lock(hashtext('gnosis:daily')::bigint)`);
    if ((await dailyBudget(tx)).exhausted) throw new Hold('daily_limit');
    if (!(await sourceBudget(tx, origin.incarnation)).remaining) throw new Hold('source_limit');
    if (!(await phaseBudget(tx, slot.id)).remaining) throw new Hold('phase_limit');
    const [budget] = await tx.executeRaw(`UPDATE gnosis_grants SET reserved=reserved+1
      WHERE page_id=$1 AND reserved+spent<budget RETURNING 1`, [slot.candidate.id]);
    if (!budget) throw new Hold('budget_exhausted');
    pause(runtime, 'reserving', signal, stage);
    await tx.executeRaw(`INSERT INTO gnosis_attempts(work_id,stage,target,input_ref,input_hash,state)
      VALUES($1,$2,$3,$4,$5,'reserved')`, [...args, packet.input_ref, packet.input_sha256]);
    return { state: 'reserved', packet };
  });
  if (prepared.saved) return prepared.saved;
  let reply: Reply;
  let recovered: Record<string, unknown> | undefined;
  if (prepared.state === 'sent' || prepared.state === 'replied') {
    ({ reply, response: recovered } = await reconcile(runtime, signal, prepared.packet.input_ref,
      prepared.packet.input_sha256, prepared.state));
  } else {
    if (prepared.state !== 'reserved') throw new Hold('send_unknown');
    pause(runtime, 'reserved', signal, stage);
    await guarded(async ({ tx }) => {
      const [sent] = await tx.executeRaw(`UPDATE gnosis_attempts SET state='sent',updated_at=now()
        WHERE work_id=$1 AND stage=$2 AND target=$3 AND state='reserved' RETURNING 1`, args);
      if (!sent) throw new Hold('lease_lost');
      await tx.executeRaw(`UPDATE gnosis_work SET state='sent' WHERE id=$1`, [slot.id]);
    });
    pause(runtime, 'sending', signal, stage);
    try {
      reply = await bounded(signal, () => runtime.send(structuredClone(prepared.packet), signal));
    } catch {
      throw new Hold('send_unknown');
    }
  }
  pause(runtime, 'dispatched', signal, stage);
  await settle(engine, slot, stage, target);
  pause(runtime, 'settled', signal, stage);
  const result = await guarded(async ({ tx, origin }) => {
    const response = recovered ?? parseReply(reply);
    const output = checkOutput(prepared.packet, response, origin.head);
    const receipt = completed(prepared.packet, response, reply.actual, runtime.clock());
    const [saved] = await tx.executeRaw(`UPDATE gnosis_attempts SET state='completed',receipt=$4::text::jsonb,
      response=$5::text::jsonb,updated_at=now() WHERE work_id=$1 AND stage=$2 AND target=$3 AND state='replied' RETURNING 1`,
      [...args, JSON.stringify(receipt), JSON.stringify(response)]);
    if (!saved) throw new Hold('lease_lost');
    await tx.executeRaw(`UPDATE gnosis_work SET state='leased' WHERE id=$1`, [slot.id]);
    return { output, receipt };
  });
  pause(runtime, 'replied', signal, stage);
  return result;
}

async function skipStage(engine: BrainEngine, runtime: SyntheticTick, slot: Slot, stage: Stage, prior: Proposal) {
  await withLease(engine, slot, runtime.clock(), async ({ tx }) => {
    await tx.executeRaw(`INSERT INTO gnosis_attempts(work_id,stage,target,input_hash,state,receipt)
      VALUES($1,$2,$3,$4,'skipped','{"status":"skipped"}'::jsonb) ON CONFLICT DO NOTHING`,
      [slot.id, stage, prior.key, digest(prior)]);
  });
  return { status: 'skipped' } as const;
}

async function produce(engine: BrainEngine, runtime: SyntheticTick, slot: Slot, signal: AbortSignal) {
  pause(runtime, 'claimed', signal);
  if (slot.rerate) {
    const original = slot.rerate;
    const rating = await stageResult(engine, runtime, slot, signal, 'rate', ratingInput(original));
    return withLease(engine, slot, runtime.clock(), async ({ tx, origin, text }) => {
      const idea = { ...original, generation_id: slot.id, score: rating.output.score!, stages: { ...original.stages, rate: rating.receipt } };
      validateIdea(idea, origin.head, text);
      if (jsonBytes([idea]) > maxBytes) throw new Hold('generation_overflow');
      await tx.executeRaw(`UPDATE gnosis_work SET state='proposed',payload=$2::text::jsonb,lease_token=NULL,lease_until=NULL WHERE id=$1`,
        [slot.id, JSON.stringify([idea])]);
      return 'proposed';
    });
  }
  const extraction = await stageResult(engine, runtime, slot, signal, 'extract');
  const candidates: { proposal: Proposal; score: Idea['score']; stages: Idea['stages'] }[] = [];
  for (const candidate of extraction.output.proposals!) {
    const rewrite = slot.recipe.rewrite
      ? await stageResult(engine, runtime, slot, signal, 'rewrite', candidate)
      : { receipt: await skipStage(engine, runtime, slot, 'rewrite', candidate), output: { rewritten: candidate } };
    const proposal = rewrite.output.rewritten!;
    const rating = slot.recipe.rate
      ? await stageResult(engine, runtime, slot, signal, 'rate', proposal)
      : { receipt: await skipStage(engine, runtime, slot, 'rate', proposal), output: {
        score: { status: 'skipped', components: null, reasons: null, total: null } as const } };
    candidates.push({ proposal, score: rating.output.score!,
      stages: { extract: extraction.receipt, rewrite: rewrite.receipt, rate: rating.receipt } });
  }
  const state = await withLease(engine, slot, runtime.clock(), async ({ tx, origin, text }) => {
    const records: Idea[] = [];
    for (const { proposal, stages, score } of candidates) {
      const [rule] = await tx.executeRaw<{ idea_id: string; policy_ref: string }>(
        `INSERT INTO gnosis_idea_policies(page_id) VALUES($1) RETURNING idea_id,policy_ref`, [slot.candidate.id]);
      const idea: Idea = {
        schema_version: '1', profile_version: profile, idea_id: rule.idea_id, generation_id: slot.id,
        title: proposal.title, claim: proposal.claim, idea_type: proposal.idea_type,
        ...ground(origin.head, text, proposal.evidence), score, stages, sensitivity: 'private', visibility: 'private',
        provenance: { origin_ref: origin.head.origin_ref, revision_sha256: slot.bodyHash },
        source_policy_ref: origin.head.source_policy_ref, idea_policy_ref: rule.policy_ref,
      };
      validateIdea(idea, origin.head, text);
      records.push(idea);
    }
    if (jsonBytes(records) > maxBytes) throw new Hold('generation_overflow');
    const status = records.length ? 'proposed' : 'complete_zero';
    await tx.executeRaw(`UPDATE gnosis_work SET state=$2,payload=$3::text::jsonb,lease_token=NULL,lease_until=NULL WHERE id=$1`,
      [slot.id, status, JSON.stringify(records)]);
    return status;
  });
  pause(runtime, 'proposed', signal);
  return state;
}

async function hold(engine: BrainEngine, slot: Lease, reason: string, notCharged?: string) {
  return engine.transaction(async tx => {
    await tx.executeRaw('SELECT 1 FROM gnosis_grants WHERE page_id=$1 FOR UPDATE', [slot.candidate.id]);
    const [owned] = await tx.executeRaw(`SELECT 1 FROM gnosis_work WHERE id=$1 AND lease_token=$2 FOR UPDATE`, [slot.id, slot.token]);
    if (!owned) return 'lease_lost';
    const [reserved] = await tx.executeRaw(`UPDATE gnosis_attempts SET state='failed' WHERE work_id=$1
      AND (state='reserved' OR (state='sent' AND input_ref=$2)) RETURNING 1`, [slot.id, notCharged ?? null]);
    if (reserved) await tx.executeRaw('UPDATE gnosis_grants SET reserved=reserved-1 WHERE page_id=$1', [slot.candidate.id]);
    const status = notCharged && !reserved ? 'invalid_response' : reason;
    await tx.executeRaw(`UPDATE gnosis_work SET state='held',reason=$2,lease_token=NULL,lease_until=NULL
      WHERE id=$1`, [slot.id, status]);
    await tx.executeRaw(`UPDATE gnosis_attempts SET state=CASE WHEN state='sent' THEN 'unknown' ELSE 'failed' END,
      receipt=$2::text::jsonb || jsonb_build_object('input_sha256',input_hash)
      WHERE work_id=$1 AND state IN ('sent','replied','failed')`, [slot.id, JSON.stringify({
      status: 'failed', requested, actual: null, output_sha256: null, schema_version: '1', profile_version: profile,
      recipe_version: 'fixture-v1', prompt_version: '1', rubric_version: '1', at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    })]);
    return status;
  });
}

export async function runSyntheticTick(engine: BrainEngine, runtime: SyntheticTick, signal: AbortSignal, acquireCycleLock = false) {
  let slot: Lease | undefined;
  let status = 'disabled';
  let page: Awaited<ReturnType<typeof nextCandidate>> = null;
  const correlation = crypto.randomUUID();
  const run = async (page: Candidate, signal: AbortSignal) => {
    if (signal.aborted) throw new Interrupted(true);
    const result = await claim(engine, page, { ...runtime.recipe }, runtime.clock());
    if (typeof result === 'string') { status = result; return; }
    slot = result;
    if ('discard' in result) {
      if (result.discard) {
        const { input_ref, input_hash, stage, target } = result.discard;
        await reconcile(runtime, signal, input_ref, input_hash, 'sent');
        await settle(engine, slot, stage, target);
      }
      throw new Hold(result.discardReason ?? 'stale_grant');
    }
    status = await produce(engine, runtime, result, signal);
  };
  try {
    if (!isSupportedGnosisEngine(engine.kind)) { status = 'unsupported'; return; }
    if (signal.aborted || !await enabled(engine)) return;
    await verifyBundle();
    page = await nextCandidate(engine, Math.min(50, runtime.window ?? 50), runtime.source);
    if (!page) { status = 'idle'; return; }
    if (!acquireCycleLock) return await run(page, signal);
    const { cycleLockIdFor } = await import('../cycle.ts');
    const { withRefreshingLock, LockUnavailableError } = await import('../db-lock.ts');
    const candidate = page;
    try {
      await withRefreshingLock(engine, cycleLockIdFor(candidate.source_id),
        lease => run(candidate, AbortSignal.any([signal, lease])), { ttlMinutes: 1 });
    } catch (error) {
      if (error instanceof LockUnavailableError) throw new Hold('busy');
      throw error;
    }
  } catch (e) {
    if (e instanceof Interrupted && e.cancelled) {
      status = 'cancelled';
      if (slot) {
        const [parked] = await engine.executeRaw(`UPDATE gnosis_work SET state='pending',lease_token=NULL,lease_until=NULL
          WHERE id=$1 AND lease_token=$2 AND (state='leased' OR (state='sent' AND NOT EXISTS (
            SELECT 1 FROM gnosis_attempts a WHERE a.work_id=gnosis_work.id AND a.state='sent'
          ))) RETURNING 1`, [slot.id, slot.token]);
        if (!parked) {
          const [current] = await engine.executeRaw<{ state: string }>(`SELECT state FROM gnosis_work WHERE id=$1`, [slot.id]);
          if (current && (current.state === 'proposed' || current.state === 'complete_zero')) {
            status = current.state;
          } else {
            status = await hold(engine, slot, 'send_unknown');
          }
        }
      }
    } else if (e instanceof Interrupted) status = 'interrupted';
    else {
      status = e instanceof Hold || e instanceof Error && e.message === 'schema_mismatch' ? e.message
        : (e as { code?: string })?.code === 'permission_denied' ? 'refused' : 'unexpected';
      if (slot) status = await hold(engine, slot, status, e instanceof NotCharged ? e.reference : undefined);
    }
  } finally {
    let summary = maintenanceSummary(status, page?.source_id ?? null, correlation);
    if (page) {
      try {
        summary = maintenanceSummary(status, page.source_id, correlation, await workCoverage(engine, page.id));
        await engine.executeRaw(`UPDATE gnosis_generation_heads SET last_tick=now(),last_result=$2,last_correlation=$3
          WHERE page_id=$1`, [page.id, summary.reason, correlation]);
      } catch (err) { rethrowCapabilityRefusal(err); summary = maintenanceSummary('unexpected', page.source_id, correlation); }
    }
    if (summary.reason === 'unexpected') recordTrace('unexpected', correlation);
    runtime.report(status, summary);
  }
}
