import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { maintenancePreflight, submitMaintenanceIntent } from '../persistence/prepared-maintenance.ts';
import { authorizeStoredRequest } from '../persistence/authority.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { digest, sha256 } from '../persistence/digest.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { latest, previewDecision, readPin, reviewedWork, reviewGrant, withPrivateOrigin, type Origin } from './decision.ts';
import { ground, Hold, validateIdea, verifyAttestation, type Attestation, type Idea } from './records.ts';
import { rerate } from './editor.ts';
import { requireRoom, retireStaleUpgrades } from './work.ts';

export interface ReviewScope { source: string; slug: string }

function changed(): never {
  throw opError('revision_conflict', 'The private review does not match the current proposal.',
    'Inspect its current source, permissions and candidate assignments. Preview again before accepting.');
}

export function annotate(engine: BrainEngine, scope: ReviewScope, attestation: Attestation,
  confirm?: { requestId: string; expect: string }) {
  return withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot, origin) => {
    const { head, reviewer } = origin;
    verifyAttestation(attestation, snapshot.page.compiled_truth);
    const pin = digest([origin.incarnation, snapshot.page.id, snapshot.revision, String(head.epoch), reviewer,
      String(head.policy_version), head.generation, attestation]);
    if (!confirm) return { revision: snapshot.revision, expect: pin, applied: false };
    const [prior] = await tx.executeRaw<{ page_id: number; pin: string; attestation: Attestation; revision: string }>(
      `SELECT page_id,pin,attestation,revision FROM gnosis_annotations WHERE actor=$1 AND request_id=$2`, [reviewer, confirm.requestId]);
    if (prior) {
      if (Number(prior.page_id) !== snapshot.page.id || prior.pin !== confirm.expect || digest(attestation) !== digest(prior.attestation)) changed();
      return { revision: prior.revision, expect: prior.pin, applied: true };
    }
    if (pin !== confirm.expect) changed();
    await tx.executeRaw(`INSERT INTO gnosis_annotations(page_id,actor,request_id,pin,epoch,revision,attestation)
      VALUES($1,$2,$3,$4,$5,$6,$7::text::jsonb)`, [snapshot.page.id, reviewer, confirm.requestId, pin, head.epoch,
      snapshot.revision, JSON.stringify(attestation)]);
    await tx.executeRaw(`UPDATE gnosis_generation_heads SET annotation_pin=$1,attestation=$2::text::jsonb WHERE page_id=$3`,
      [pin, JSON.stringify(attestation), snapshot.page.id]);
    await retireStaleUpgrades(tx, snapshot.page.id);
    return { revision: snapshot.revision, expect: pin, applied: true };
  });
}

export function rebind(engine: BrainEngine, scope: ReviewScope, annotation: string, requestId: string) {
  return reviewAction(engine, scope, requestId, 'rebind', annotation, async (tx, snapshot, origin) => {
    const pin = await reviewGrant(tx, origin);
    await requireRoom(tx, origin);
    const previous = await latest(tx, origin.head);
    const text = snapshot.page.compiled_truth;
    if (!previous?.length || !(await tx.executeRaw(`SELECT 1 FROM gnosis_generation_heads WHERE page_id=$1 AND annotation_pin=$2`,
      [snapshot.page.id, annotation])).length) changed();
    const [existing] = await tx.executeRaw(
      `SELECT 1 FROM gnosis_work WHERE page_id=$1 AND epoch=$2 AND revision=$3 AND grant_pin=$4 AND expected_head=$5 AND target IS NULL AND state='proposed' LIMIT 1`,
      [snapshot.page.id, origin.head.epoch, snapshot.revision, pin, origin.head.generation]);
    if (existing) changed();
    const id = crypto.randomUUID();
    const payload = previous.map(item => {
      if (item.provenance.revision_sha256 !== sha256(text)) changed();
      try {
        const updated = { ...item, ...ground(origin.head, text, item.evidence), generation_id: id };
        validateIdea(updated, origin.head, text);
        return updated;
      } catch (error) {
        if (error instanceof Error && /^(invalid_(role|span|record|speaker|citation|grounding|score)|stale_attestation|ambiguous_turn|origin_mismatch|unsupported_receipt)$/.test(error.message)) {
          throw new Hold('invalid_labels');
        }
        throw error;
      }
    });
    await tx.executeRaw(`INSERT INTO gnosis_work(id,page_id,work_key,epoch,revision,input_hash,grant_pin,expected_head,state,payload)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'proposed',$9::text::jsonb)`, [id, snapshot.page.id,
      digest(['rebind', annotation, origin.head.generation, id]), origin.head.epoch, snapshot.revision, sha256(text), pin,
      origin.head.generation, JSON.stringify(payload)]);
    return id;
  });
}

export function reviewQueue(engine: BrainEngine, scope: ReviewScope) {
  return withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot) =>
    tx.executeRaw(`SELECT id,state,reason,created_at FROM gnosis_work WHERE page_id=$1
      ORDER BY created_at DESC,id LIMIT 50`, [snapshot.page.id]));
}

async function proposalRejectPin(tx: BrainEngine, snapshot: PageSnapshot, origin: Origin, id: string) {
  const grant = await reviewGrant(tx, origin);
  const proposals = await reviewedWork(tx, snapshot, origin, id);
  const pin = digest({
    kind: 'reject_proposal', source: origin.source, incarnation: origin.incarnation, page: snapshot.page.id,
    revision: snapshot.revision, reviewer: origin.reviewer, work: id, grant, generation: origin.head.generation,
    epoch: String(origin.head.epoch), policy: String(origin.head.policy_version),
    readers: String(origin.head.reader_epoch), attestation: origin.head.attestation, proposals,
    worktree: origin.worktree, owner: origin.binding ? String(origin.binding.owner_epoch) : null,
    topology: origin.binding ? String(origin.binding.topology_generation) : null,
  });
  return { proposals, pin };
}

export async function inspectProposal(engine: BrainEngine, scope: ReviewScope, id: string) {
  return withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot, origin) => {
    const { proposals, pin: expect } = await proposalRejectPin(tx, snapshot, origin, id);
    const [previous] = await tx.executeRaw<{ payload: Idea[] }>(`SELECT p.payload FROM gnosis_history h
      JOIN gnosis_previews p ON (p.pin,p.page_id)=(h.pin,h.page_id)
      WHERE h.page_id=$1 AND h.generation=$2`, [snapshot.page.id, origin.head.generation]);
    return { proposals, previous: previous?.payload ?? [], generation: origin.head.generation, revision: snapshot.revision,
      attestation: origin.head.attestation, expect };
  });
}

async function policyPreview(tx: BrainEngine, snapshot: PageSnapshot, origin: Origin, work: string) {
  const proposals = await reviewedWork(tx, snapshot, origin, work);
  const rules = await tx.executeRaw<{ idea_id: string; policy_ref: string; permitted: boolean; version: string }>(
    `SELECT idea_id,policy_ref,permitted,policy_version::text AS version FROM gnosis_idea_policies
      WHERE page_id=$1 AND idea_id=ANY($2::uuid[]) ORDER BY idea_id FOR UPDATE`,
    [snapshot.page.id, proposals.map(p => p.idea_id)]);
  if (rules.length !== proposals.length || rules.some(rule => rule.version !== '1' || rule.permitted ||
      !proposals.some(p => p.idea_id === rule.idea_id && p.idea_policy_ref === rule.policy_ref))) changed();
  const selection = rules.map(r => r.idea_id);
  const expect = digest([work, origin.reviewer, origin.head.generation, origin.head.policy_version, snapshot.revision, proposals, rules]);
  return { selection, expect, effects: 'none', proposals };
}

export function previewPrivatePolicy(engine: BrainEngine, scope: ReviewScope, work: string) {
  return withPrivateOrigin(engine, scope.source, scope.slug, (tx, snapshot, origin) => policyPreview(tx, snapshot, origin, work));
}

export function permitPrivate(engine: BrainEngine, scope: ReviewScope, work: string, expect: string, requestId: string) {
  return reviewAction(engine, scope, requestId, 'permit_private', digest([work, expect]), async (tx, snapshot, origin) => {
    const preview = await policyPreview(tx, snapshot, origin, work);
    if (preview.expect !== expect) changed();
    await tx.executeRaw(`UPDATE gnosis_idea_policies SET permitted=true WHERE page_id=$1 AND idea_id=ANY($2::uuid[])`,
      [snapshot.page.id, preview.selection]);
    return work;
  });
}

export async function previewProposal(engine: BrainEngine, scope: ReviewScope, id: string,
  assignments: Record<string, string>) {
  const diff = await inspectProposal(engine, scope, id);
  if (Object.keys(assignments).length !== diff.proposals.length) changed();
  const mapped = diff.proposals.map(idea => {
    const target = assignments[idea.idea_id];
    if (target === 'new') return idea;
    const match = diff.previous.find(item => item.idea_id === target);
    if (!match) changed();
    return { ...idea, idea_id: match.idea_id, idea_policy_ref: match.idea_policy_ref };
  });
  if (new Set(mapped.map(idea => idea.idea_id)).size !== mapped.length) changed();
  const decision = await previewDecision(engine, scope.source, scope.slug, mapped, diff.generation, null, id);
  if (decision.expected_revision !== diff.revision) changed();
  return { ...diff, mapped, expect: decision.preview };
}

export async function previewRestore(engine: BrainEngine, scope: ReviewScope, generation: number) {
  const { current, records } = await withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot, origin) => {
    const [prior] = await tx.executeRaw<{ payload: Idea[] }>(`SELECT p.payload FROM gnosis_history h
      JOIN gnosis_previews p ON (h.page_id,h.pin)=(p.page_id,p.pin)
      WHERE h.page_id=$1 AND h.epoch=$2 AND h.generation=$3 AND p.reviewed`, [snapshot.page.id, origin.head.epoch, generation]);
    if (!prior) changed();
    return { current: origin.head.generation, records: prior.payload };
  });
  const decision = await previewDecision(engine, scope.source, scope.slug, records, current, generation);
  return { generation, current, records, expect: decision.preview };
}

export async function acceptPreview(engine: BrainEngine, scope: ReviewScope, target: { work: string } | { restore: number },
  expect: string, requestId: string) {
  if (!/^[a-f0-9]{64}$/.test(expect)) changed();
  const intent = await withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot) => {
    const [preview] = await tx.executeRaw<{ revision: string; work_id: string | null; restore_of: number | null }>(
      `SELECT revision,work_id,restore_of FROM gnosis_previews WHERE page_id=$1 AND pin=$2 AND reviewed`, [snapshot.page.id, expect]);
    if (!preview || preview.revision !== snapshot.revision ||
        ('work' in target ? !preview.work_id || preview.work_id !== target.work : preview.restore_of !== target.restore)) changed();
    return { kind: 'gnosis_proof_decide', expected_revision: preview.revision, preview: expect };
  });
  const authority = await maintenancePreflight(engine, scope.source);
  if (!authority) changed();
  return submitMaintenanceIntent(engine, authority, scope.slug, intent, requestId);
}

export function decisionStatus(engine: BrainEngine, scope: ReviewScope, requestId: string, expect: string) {
  return withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot, origin) => {
    const principal = { kind: 'local_cli' as const, id: origin.reviewer };
    const row = await getWriteRequest(tx, principal, requestId);
    if (!row || row.source_id !== scope.source || row.source_incarnation !== origin.incarnation ||
        row.page_id !== snapshot.page.id || row.intent?.kind !== 'gnosis_proof_decide' || row.intent.preview !== expect) changed();
    await authorizeStoredRequest(tx, row, true, { pageVisibility: true });
    const [event] = await tx.executeRaw<{ generation: number }>(`SELECT generation FROM gnosis_history
      WHERE request_id=$1 AND actor=$2 AND pin=$3 AND page_id=$4`, [requestId, origin.reviewer, expect, snapshot.page.id]);
    if (row.state === 'committed' && !event) changed();
    return { requestId, status: row.state, generation: event?.generation ?? null };
  });
}

type Action = (tx: BrainEngine, snapshot: PageSnapshot, origin: Origin) => Promise<string>;

export function reviewAction(engine: BrainEngine, scope: ReviewScope, requestId: string, kind: string, pin: string, run: Action,
  allowInactive = false) {
  return withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot, origin) => {
    const args = [origin.reviewer, requestId];
    const [old] = await tx.executeRaw<{ page_id: number; kind: string; pin: string; work_id: string }>(
      `SELECT page_id,kind,pin,work_id FROM gnosis_actions WHERE actor=$1 AND request_id=$2`, args);
    if (old) {
      if (Number(old.page_id) !== snapshot.page.id || old.kind !== kind || old.pin !== pin) changed();
      return old.work_id;
    }
    const id = await run(tx, snapshot, origin);
    await tx.executeRaw(`INSERT INTO gnosis_actions(actor,request_id,page_id,kind,pin,work_id) VALUES($1,$2,$3,$4,$5,$6)`,
      [...args, snapshot.page.id, kind, pin, id]);
    return id;
  }, undefined, allowInactive);
}

export function rejectProposal(engine: BrainEngine, scope: ReviewScope, work: string, expect: string, requestId: string) {
  return reviewAction(engine, scope, requestId, 'reject', digest([work, expect]), async (tx, snapshot, origin) => {
    const [preview] = await tx.executeRaw<{ payload: Idea[]; expected_head: number }>(`SELECT payload,expected_head
      FROM gnosis_previews WHERE page_id=$1 AND work_id=$2 AND pin=$3 AND reviewed`, [snapshot.page.id, work, expect]);
    if (preview) {
      if ((await readPin(tx, snapshot, origin, preview.expected_head, null, preview.payload, work)).pin !== expect) changed();
    } else {
      const direct = await proposalRejectPin(tx, snapshot, origin, work);
      if (direct.pin !== expect) changed();
    }
    const [rejectedWork] = await tx.executeRaw<{ payload: Idea[] | null; target: string | null }>(
      `UPDATE gnosis_work SET state='rejected' WHERE id=$1 RETURNING payload,target`, [work]);
    if (!rejectedWork?.target && rejectedWork?.payload?.length) {
      const candidates = rejectedWork.payload.map(item => item.idea_id);
      await tx.executeRaw(`UPDATE gnosis_idea_policies p SET permitted=false
        WHERE p.page_id=$1 AND p.idea_id=ANY($2::uuid[]) AND p.permitted
          AND NOT EXISTS (
            SELECT 1 FROM gnosis_history h JOIN gnosis_previews v ON (v.page_id,v.pin)=(h.page_id,h.pin)
            WHERE h.page_id=$1 AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(v.payload) elem WHERE elem->>'idea_id'=p.idea_id::text
            )
          )`, [snapshot.page.id, candidates]);
    }
    return work;
  });
}

async function selection(tx: BrainEngine, snapshot: PageSnapshot, origin: Origin, target: string) {
  const grant = await reviewGrant(tx, origin);
  const base = (await latest(tx, origin.head))?.find(idea => idea.idea_id === target);
  if (!base || base.stages.rate.status === 'completed' && digest(base.stages.rate.actual) === digest(rerate)) changed();
  validateIdea(base, origin.head, snapshot.page.compiled_truth);
  const [current] = await tx.executeRaw<{ policy_version: string; attempt: number; available: number; pending: boolean }>(
    `SELECT p.policy_version,g.budget-g.spent-g.reserved AS available,
       (SELECT COUNT(*)::int FROM gnosis_work WHERE target=p.idea_id) AS attempt,
       EXISTS(SELECT 1 FROM gnosis_work WHERE page_id=$1 AND target=p.idea_id AND epoch=$4
         AND (state IN ('pending','leased','sent','proposed') OR reason IN ('send_unknown','abandoned','duplicate_authorized'))) AS pending
     FROM gnosis_idea_policies p JOIN gnosis_grants g ON g.page_id=p.page_id
     WHERE p.page_id=$1 AND p.idea_id=$2 AND p.policy_ref=$3 AND p.permitted FOR SHARE OF p`,
    [snapshot.page.id, target, base.idea_policy_ref, origin.head.epoch]);
  if (!current || current.pending || current.available < 1) changed();
  const spec = { grant, target, base: digest(base), stage: 'rate', route: rerate, revision: snapshot.revision,
    epoch: String(origin.head.epoch), policy: String(current.policy_version), reviewer: origin.reviewer,
    readerEpoch: String(origin.head.reader_epoch), attempt: current.attempt + 1, generation: origin.head.generation, ceiling: 1 };
  return { ...spec, expect: digest(spec) };
}

export function previewUpgrade(engine: BrainEngine, scope: ReviewScope, target: string) {
  return withPrivateOrigin(engine, scope.source, scope.slug, async (tx, snapshot, origin) => {
    const { stage, route, expect, generation, ceiling } = await selection(tx, snapshot, origin, target);
    return { target, count: 1, stage, route, expect, generation, ceiling };
  });
}

export function stageUpgrade(engine: BrainEngine, scope: ReviewScope, target: string, expect: string, requestId: string) {
  return reviewAction(engine, scope, requestId, 'upgrade', digest([target, expect]), async (tx, snapshot, origin) => {
    const spec = await selection(tx, snapshot, origin, target);
    if (spec.expect !== expect) changed();
    await requireRoom(tx, origin);
    const [row] = await tx.executeRaw<{ id: string }>(`INSERT INTO gnosis_work
      (page_id,work_key,epoch,revision,input_hash,grant_pin,expected_head,state,target,base_digest)
      VALUES($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9) RETURNING id`,
      [snapshot.page.id, expect, spec.epoch, spec.revision, sha256(snapshot.page.compiled_truth), spec.grant, spec.generation, target, spec.base]);
    return row.id;
  });
}
