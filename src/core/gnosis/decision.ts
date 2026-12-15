import type { BrainEngine } from '../engine.ts';
import { generationKeyLock } from '../generations/publish.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { assertCoordinatedWrite } from '../persistence/context.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { digest } from '../persistence/digest.ts';
import { liveFileDrift } from '../persistence/drift-conflicts.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { getWorktreeBinding } from '../persistence/ownership.ts';
import { authorizePageVisibility } from '../persistence/page-visibility.ts';
import { bindingPin, checkSource, owner, primaryPage, refuse } from './authority.ts';

import { boundedSet, type Idea, type RecordOrigin, validateIdea, pins, profile } from './records.ts';
import { routePin } from './editor.ts';

async function authorizedOrigin(tx: BrainEngine, reviewer: string, source: string, incarnation: string, slug: string,
  worktree: string | null, processing = false, allowInactive = false) {
  const [head] = await tx.executeRaw<RecordOrigin & {
    idea_id: string; generation: number; epoch: string | bigint; policy_version: string | bigint;
    local_path: string | null; source_path: string | null; kind: string | null; revision: string; page_id: number;
    processing_actor: string | null; reader_epoch: string | bigint; reviewer: string | null; annotation_current: boolean;
    binding_hash: string; profile_version: string; capacity: number;
  }>(`SELECT h.idea_id,h.generation,p.body_change_epoch AS epoch,h.reader_epoch,h.policy_version,s.local_path,p.source_path,s.config->>'kind' AS kind,
         p.knowledge_revision AS revision,p.id AS page_id,h.origin_ref,h.source_policy_ref,h.attestation,h.processing_actor,h.reviewer,
         f.binding_hash,f.version AS profile_version,f.capacity,
         EXISTS(SELECT 1 FROM gnosis_annotations n WHERE n.page_id=p.id AND n.epoch=p.body_change_epoch AND n.revision=p.knowledge_revision
           AND n.pin=h.annotation_pin AND n.attestation=h.attestation AND n.actor=h.reviewer) AS annotation_current
      FROM gnosis_generation_heads h JOIN pages p ON p.id=h.page_id JOIN sources s ON s.id=p.source_id
      JOIN gnosis_profiles f ON f.incarnation=h.incarnation AND (f.enabled OR $7::boolean) AND f.actor=$4
      WHERE p.slug=$1 AND s.id=$2 AND h.incarnation=s.incarnation AND s.incarnation=$3
        AND ${primaryPage} AND NOT s.archived AND s.config->>'gnosis_profile'=$6 AND s.config->>'kind' IS NULL
        AND COALESCE(s.config->>'extract_atoms','true')<>'false'
        AND (h.process_allowed OR $7::boolean) AND CASE WHEN $5::boolean THEN h.processing_actor=$4 ELSE h.reviewer=$4 AND h.idea_allowed END
      FOR UPDATE OF h FOR SHARE OF p,s,f`,
    [slug, source, incarnation, reviewer, processing, profile, allowInactive]);
  if (!head) refuse();
  const binding = await getWorktreeBinding(tx, source);
  if (bindingPin(binding) !== head.binding_hash) refuse();
  if (worktree) {
    if (binding?.worktree_id !== worktree || binding.state !== 'active' || binding.source_incarnation !== incarnation ||
        !head.source_path) refuse();
  } else if (binding || head.local_path || head.source_path || head.kind || (source === 'default' && await tx.getConfig('sync.repo_path'))) {
    refuse();
  }
  return { head, binding, source, incarnation, reviewer, worktree };
}

export type Origin = Awaited<ReturnType<typeof authorizedOrigin>>;

async function verifySnapshot(tx: BrainEngine, snapshot: PageSnapshot, origin: Origin) {
  if (snapshot.page.id !== Number(origin.head.page_id) || snapshot.revision !== origin.head.revision ||
      !snapshot.page.compiled_truth || snapshot.page.deleted_at || snapshot.withdrawals.length) refuse();
  if (origin.worktree && (await liveFileDrift(tx, origin.source, snapshot.page.slug, snapshot)).reason !== 'agrees') refuse();
}

export async function latest(tx: BrainEngine, head: Origin['head']) {
  if (!head.generation) return [];
  const [live] = await tx.executeRaw<{ payload: Idea[] }>(`SELECT p.payload FROM gnosis_history g
    JOIN gnosis_previews p ON (p.page_id,p.pin)=(g.page_id,g.pin)
    WHERE g.page_id=$1 AND g.generation=$2 AND g.epoch=$3`, [head.page_id, head.generation, head.epoch]);
  return live?.payload ?? null;
}

async function validateSet(tx: BrainEngine, snapshot: PageSnapshot, head: Origin['head'], payload: Idea[]) {
  const members = payload.map(idea => idea.idea_id);
  const policies = await tx.executeRaw<{ idea_id: string; policy_ref: string; policy_version: string | bigint }>(
    `SELECT idea_id,policy_ref,policy_version FROM gnosis_idea_policies
     WHERE page_id=$1 AND idea_id=ANY($2::uuid[]) AND permitted ORDER BY idea_id FOR SHARE`,
    [head.page_id, members]);
  if (policies.length !== payload.length) refuse();
  for (const idea of payload) {
    if (!policies.some(row => row.idea_id === idea.idea_id && row.policy_ref === idea.idea_policy_ref)) refuse();
    try { validateIdea(idea, head, snapshot.page.compiled_truth); } catch { refuse(); }
  }
  return policies;
}

export async function reviewGrant(tx: BrainEngine, origin: Origin) {
  if (await tx.getConfig('cycle.gnosis.enabled') !== 'true') refuse();
  const [grant] = await tx.executeRaw<{ grant_id: string }>(`SELECT grant_id FROM gnosis_grants
    WHERE page_id=$1 AND enabled AND expires_at>clock_timestamp() AND profile=$2 AND schema_hash=$3
      AND vectors_hash=$4 AND route_hash=$5 AND profile_version=$6 AND classification='private' AND purpose='private_ideas' FOR UPDATE`,
    [origin.head.page_id, profile, pins.schema, pins.vectors, routePin, origin.head.profile_version]);
  if (!grant || !origin.head.processing_actor || !origin.head.annotation_current) refuse();
  return digest([grant.grant_id, origin.head.processing_actor, origin.incarnation, origin.worktree,
    origin.binding?.owner_epoch, origin.binding?.topology_generation, origin.head.policy_version]);
}

export async function reviewedWork(tx: BrainEngine, snapshot: PageSnapshot, origin: Origin, id: string) {
  const pin = await reviewGrant(tx, origin);
  const [work] = await tx.executeRaw<{ payload: Idea[]; target: string | null; base_digest: string | null }>(
    `SELECT payload,target,base_digest FROM gnosis_work WHERE id=$1 AND page_id=$2 AND state='proposed' AND revision=$3
     AND (expected_head=$4 OR target IS NOT NULL) AND epoch=$5 AND grant_pin=$6 FOR UPDATE`,
    [id, snapshot.page.id, snapshot.revision, origin.head.generation, origin.head.epoch, pin]);
  if (!work) refuse();
  if (work.target) {
    const previous = (await latest(tx, origin.head))?.find(idea => idea.idea_id === work.target);
    if (!previous || digest(previous) !== work.base_digest || work.payload.length !== 1 || work.payload[0].idea_id !== work.target) refuse();
  }
  for (const idea of work.payload) validateIdea(idea, origin.head, snapshot.page.compiled_truth);
  return work.payload;
}

export async function readPin(tx: BrainEngine, snapshot: PageSnapshot, origin: Origin, expected: number,
  restore: number | null, edits: Idea[], workId: string | null) {
  const { head, binding, source, incarnation, reviewer, worktree } = origin;
  const page = snapshot.page;
  if (head.generation !== expected) refuse();
  const grant = await reviewGrant(tx, origin);
  if (!workId && restore === null) refuse();
  const previous = await latest(tx, head);
  if (!previous && !workId) refuse();
  const payload = boundedSet(previous ?? [], edits, restore !== null);
  const policies = await validateSet(tx, snapshot, head, payload);
  if (workId) {
    const candidates = await reviewedWork(tx, snapshot, origin, workId);
    if (restore !== null || !candidates.length || payload.length < candidates.length ||
        digest(boundedSet(previous ?? [], payload.slice(0, candidates.length))) !== digest(payload)) refuse();
    const [base] = await tx.executeRaw<{ payload: Idea[] }>(`SELECT v.payload FROM gnosis_history h JOIN gnosis_previews v
      ON v.page_id=h.page_id AND v.pin=h.pin WHERE h.page_id=$1 AND h.generation=$2 AND v.reviewed`, [page.id, expected]);
    if (expected && !base) refuse();
    for (const [i, proposal] of candidates.entries()) {
      const { idea_id, idea_policy_ref } = payload[i];
      if (base?.payload.some(item => item.idea_id === proposal.idea_id) && idea_id !== proposal.idea_id) refuse();
      if ((idea_id !== proposal.idea_id || idea_policy_ref !== proposal.idea_policy_ref) &&
          !base?.payload.some(item => item.idea_id === idea_id && item.idea_policy_ref === idea_policy_ref)) refuse();
      if (digest({ ...proposal, idea_id, idea_policy_ref }) !== digest(payload[i])) refuse();
    }
  }
  if (restore !== null) {
    const [prior] = await tx.executeRaw<{ payload: Idea[] }>(`SELECT p.payload FROM gnosis_history g
      JOIN gnosis_previews p ON (p.page_id,p.pin)=(g.page_id,g.pin)
      WHERE g.page_id=$1 AND g.generation=$2 AND g.epoch=$3 AND g.generation<$4 AND p.reviewed=$5 FOR SHARE OF g,p`,
      [page.id, restore, head.epoch, expected, !!grant]);
    if (!prior || digest(prior.payload) !== digest(payload)) refuse();
  }
  return {
    pin: digest({ source, incarnation, page: page.id, revision: snapshot.revision, reviewer, policies, workId, grant,
      readers: String(head.reader_epoch), attestation: head.attestation,
      epoch: String(head.epoch), policy: String(head.policy_version), expected, restore, payload,
      worktree, owner: binding ? String(binding.owner_epoch) : null, topology: binding ? String(binding.topology_generation) : null }),
    epoch: String(head.epoch), payload, grant,
  };
}

export async function withPrivateOrigin<T>(engine: BrainEngine, source: string, slug: string,
  run: (tx: BrainEngine, snapshot: PageSnapshot, origin: Origin) => Promise<T>,
  beforeProcessing?: (tx: BrainEngine, origin: Origin) => Promise<void>, allowInactive = false) {
  const authority = await owner(engine, source);
  await checkSource(engine, source);
  return engine.transaction(async tx => {
    await authorizeWrite(tx, authority.writer, 'submit_job', slug, true);
    await tx.lockPageKeys([{ sourceId: source, slug }]);
    await authorizePageVisibility(tx, authority.writer, slug);
    const origin = await authorizedOrigin(tx, authority.writer.principal.id, source, authority.writer.sourceIncarnation,
      slug, authority.binding?.worktree_id ?? null, !!beforeProcessing, allowInactive);
    await beforeProcessing?.(tx, origin);
    const snapshot = await tx.readPageSnapshot(slug, { sourceId: source });
    if (!snapshot) refuse();
    await verifySnapshot(tx, snapshot, origin);
    return run(tx, snapshot, origin);
  });
}

export async function currentPrivateSet(engine: BrainEngine, source: string, slug: string) {
  return withPrivateOrigin(engine, source, slug, async (tx, snapshot, origin) => {
    const { head } = origin;
    if (!head.annotation_current) return null;
    const grant = await reviewGrant(tx, origin);
    const [active] = await tx.executeRaw(`SELECT 1 FROM gnosis_history g JOIN gnosis_previews v
      ON v.page_id=g.page_id AND v.pin=g.pin WHERE g.page_id=$1 AND g.generation=$2 AND v.grant_pin=$3`,
    [head.page_id, head.generation, grant]);
    if (!active) return null;
    const records = await latest(tx, head);
    if (!records?.length) return null;
    await validateSet(tx, snapshot, head, records);
    return records;
  });
}

export async function previewDecision(engine: BrainEngine, source: string, slug: string,
  edits: Idea[], expected: number, restore: number | null = null, workId: string | null = null) {
  return withPrivateOrigin(engine, source, slug, async (tx, snapshot, origin) => {
    const { pin, payload, grant } = await readPin(tx, snapshot, origin, expected, restore, edits, workId);
    await tx.executeRaw(`INSERT INTO gnosis_previews(pin,page_id,expected_head,restore_of,payload,revision,work_id,reviewed,grant_pin)
      VALUES($1,$2,$3,$4,$5::text::jsonb,$6,$7,true,$8) ON CONFLICT(pin) DO NOTHING`,
      [pin, snapshot.page.id, expected, restore, JSON.stringify(payload), snapshot.revision, workId, grant]);
    return { kind: 'gnosis_proof_decide', expected_revision: snapshot.revision, preview: pin };
  });
}

export function prepareDecision(row: WriteRequest): PreparedMutation {
  const intent = row.intent;
  if (row.operation !== 'submit_job' || intent?.kind !== 'gnosis_proof_decide' || Object.keys(intent).length !== 3 ||
      row.authority.remote !== false || row.authority.restrictedNamespace || row.authority.delegated || row.authority.slugPrefixes ||
      row.authority.operations || row.principal_kind !== 'local_cli' || row.authority.principal.kind !== 'local_cli' ||
      row.principal_id !== row.authority.principal.id || !row.page_id ||
      (!row.worktree_id && row.authority.databaseOnlyReason !== 'no_repo_configured') ||
      typeof intent.expected_revision !== 'string' || typeof intent.preview !== 'string' || !/^[a-f0-9]{64}$/.test(intent.preview)) refuse();
  return {
    observedRevision: intent.expected_revision,
    noop: true,
    apply: async (tx, snapshot) => {
      await assertCoordinatedWrite(tx, row.source_id);
      await checkSource(tx, row.source_id);
      if (!snapshot || snapshot.page.id !== row.page_id || snapshot.revision !== intent.expected_revision) refuse();
      const key = { sourceId: row.source_id, kind: 'gnosis', ownerKey: digest([row.source_incarnation, row.page_id]) };
      await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [generationKeyLock(key)]);
      const origin = await authorizedOrigin(tx, row.principal_id, row.source_id, row.source_incarnation, row.slug, row.worktree_id);
      await verifySnapshot(tx, snapshot, origin);
      const [preview] = await tx.executeRaw<{ payload: Idea[]; expected_head: number; restore_of: number | null; work_id: string | null }>(
        `SELECT payload,expected_head,restore_of,work_id FROM gnosis_previews WHERE page_id=$1 AND pin=$2 FOR SHARE`, [row.page_id, intent.preview]);
      if (!preview) refuse();
      const { pin, epoch } = await readPin(tx, snapshot, origin, preview.expected_head, preview.restore_of, preview.payload, preview.work_id);
      if (intent.preview !== pin) refuse();
      const [updated] = await tx.executeRaw<{ generation: number }>(
        `UPDATE gnosis_generation_heads h SET generation=h.generation+1 FROM pages p WHERE h.page_id=$1 AND h.generation=$2 AND p.id=h.page_id AND p.body_change_epoch=$3 RETURNING h.generation`,
        [row.page_id, preview.expected_head, epoch]);
      if (!updated) refuse();
      if (preview.work_id) await tx.executeRaw("UPDATE gnosis_work SET state='accepted' WHERE id=$1", [preview.work_id]);
      await tx.executeRaw(`INSERT INTO gnosis_history(page_id,generation,pin,epoch,actor,request_id) VALUES($1,$2,$3,$4,$5,$6)`,
        [row.page_id, updated.generation, pin, epoch, row.principal_id, row.request_id]);
      return { recorded: true };
    },
  };
}
