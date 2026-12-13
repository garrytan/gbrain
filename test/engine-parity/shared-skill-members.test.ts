/**
 * BrainEngine parity — shared-skill membership (engine-sql/shared-skill-members.ts): the follow-source and catalog
 * head reads, the member rows join_brain, sync_brain_skills and leave_brain read and write, the delivery batches they
 * issue and acknowledge, and the stored revision get_skill reads.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a member is enrolled once per principal and adapter under the persistent brain id, re-activates at the
 *    next epoch with its sequences reset, and a narrowed follow policy keeps its epoch; one batch is issued per view (a
 *    repeat issue reuses it), an acknowledgment records its evidence once, a batch reads only under its own
 *    installation and epoch, and leave ends the member. Every engine arm (PGLite always; Postgres with DATABASE_URL;
 *    the Rust arm through test/engine-parity/harness.ts) gives the same answers. A stored head is listed (a private
 *    one hidden), a new batch leases each revision it names, a refused issue changes nothing (its prune included), and
 *    a malformed uuid fails with 22P02.
 *  - Regression: these reads and writes ran through executeRaw, so on a Rust brain join_brain ended in
 *    engine_capability_missing at the brain-id lock, and sync_brain_skills and leave_brain could never reach a member.
 *    Each filter is an access cut: a case puts the row a dropped clause would let through (another principal's
 *    member, a batch from another epoch or another installation, an archived source, a private head) where the result
 *    shows it. The closing test pins that the Rust arm compares every case, refusing none (a plain parityTest passes
 *    on a typed refusal, so the tally is what proves these members are served).
 *  - Why existing coverage misses it: shared-skills tests run on PGLite only; access-grants.test.ts runs membership
 *    of an unknown installation, which stops before any member row.
 *  - Seam: GBRAIN_HOME through withEnv (the local writer registration of the end-to-end case lives under it). Generated
 *    values are normalised only where the run generates them: clock readings become 'instant' (checked to be near this process's
 *    clock), tokens this run supplied are compared by label, and the brain and source incarnation ids by equality with the
 *    brain's own; every other column of a returned row is compared as returned. The policy and revision rows
 *    the catalog reads are seeded with SQL on the SQL arms and with the native store on the Rust arm, because the
 *    publication writers are not engine members in this tree.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveSource, createSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { SharedSkillBatchIssue } from '../../src/core/engine-sql/shared-skill-members.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { getSharedSkill } from '../../src/core/shared-skills/catalog.ts';
import { brainMembershipOperations } from '../../src/core/ops/brain-membership.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const A = 'd0000000-0000-4000-8000-0000000000a1';
const B = 'd0000000-0000-4000-8000-0000000000b2';
const UNKNOWN = 'd0000000-0000-4000-8000-0000000000f9';
const POLICY = { source_ids: null, sources: {}, requirements: {} };
const SHARED_POLICY = { version: 1, enabled: true, classes: ['prose'], audiences: ['readers'], requirements: [], allow_follow: true };
const POLICY_EPOCH = 'f0000000-0000-4000-8000-0000000000e1';
const NO_QUERY = { sourceIds: null, limit: 101, sourceId: null, sourceIncarnation: null, packId: null, name: null };

async function inFreshHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-parity-shared-skill-members-'));
  try { return await withEnv({ GBRAIN_HOME: home }, fn); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

function local(engine: BrainEngine): OperationContext {
  return { engine, config: { engine: engine.kind }, remote: false, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
}

/** The handler's answer, or the code it refused with. */
async function answer(engine: BrainEngine, name: string, params: Record<string, unknown>): Promise<any> {
  const op = brainMembershipOperations.find(o => o.name === name)!;
  try { return { ok: await op.handler(local(engine), params) }; }
  catch (error) { return { code: (error as { code?: string }).code ?? String(error) }; }
}

/** A skill entry of a sync or join result, whole, with the ids that vary between runs reduced to whether they are what they must be. */
function skillShape(s: any) {
  return { ...s, brain_id: UUID.test(s.brain_id), source_incarnation: UUID.test(s.source_incarnation),
    qualified_id: s.qualified_id === `skill:${s.brain_id}:${s.source_id}:${s.source_incarnation}:${s.pack_id}:${s.name}` };
}

/** A sync or join result reduced to what does not vary between runs. The skill and blocked-skill entries are kept whole, not counted. */
function shape(r: any) {
  if (!r.ok) return r;
  const o = r.ok;
  return { status: o.status, complete: o.complete, epoch: o.enrollment_epoch, sequence: o.sequence, skills: o.skills.map(skillShape),
    blocked: o.blocked_skills, installation: o.delivery.installation, ack: o.acknowledgment ?? null,
    ids: UUID.test(o.installation_id) && UUID.test(o.batch_token) && UUID.test(o.brain_id) };
}

/**
 * A row as the engine returned it: every column kept, only what the run generates normalised. A Date is a database clock reading, so it
 * must be an instant within ten minutes of this process's clock (a wrong, zero or swapped time fails) and is then reduced to
 * 'instant'; a bigint is a number (a bigint column answers a bigint on Postgres); a column in `exact` is compared with its expected
 * value (a generated id this run knows) and reduced to whether it matches; a `token` is replaced by its label in `tokens` (a token
 * this run supplied, so it is compared exactly by name). Everything else is compared as returned.
 */
function wholeRow(row: Record<string, unknown>, exact: Record<string, unknown> = {}, tokens: Map<string, string> = new Map()): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
    value instanceof Date ? (Math.abs(value.getTime() - Date.now()) < 600_000 ? 'instant' : `out-of-range instant ${value.toISOString()}`)
      : typeof value === 'bigint' ? Number(value)
        : key in exact ? value === exact[key]
          : key === 'token' && typeof value === 'string' ? (tokens.get(value) ?? value) : value]));
}

/** Fixture: the arm reset empties the shared_skill_state singleton a brain gets at schema install; put it back. */
async function installSingletons(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  if (backend === 'rust') return;
  await engine.executeRaw('INSERT INTO trust_policy_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
  await engine.executeRaw('INSERT INTO shared_skill_state(singleton) VALUES(1) ON CONFLICT DO NOTHING');
}

async function enroll(engine: BrainEngine, installationId: string, principalId: string, adapter = 'generic'): Promise<void> {
  const brainId = (await engine.transaction(tx => tx.lockSharedSkillBrainId()))!;
  await engine.enrollSharedSkillMember({ installationId, principalKind: 'local_writer', principalId, adapter, brainId, followPolicy: POLICY });
}

const REVISION = 'e0000000-0000-4000-8000-0000000000c1';
const OTHER_REVISION = 'e0000000-0000-4000-8000-0000000000c3';
const PACK_REVISION = 'e0000000-0000-4000-8000-0000000000c4';
const REQUEST = 'e0000000-0000-4000-8000-0000000000c2';
const BODY = '---\nname: notes\ndescription: Take notes.\n---\nTake notes.\n';

function metadata(isPrivate: unknown) {
  return { description: 'Take notes.', triggers: [], requirements: [], private: isPrivate, audience: ['readers'], writes_pages: false, mutating: false,
    file_policy: [{ file_class: 'prose', audience: ['readers'] }], tools_declared: false };
}

function skillFiles() {
  return [{ path: 'skills/notes/SKILL.md', file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', size: Buffer.byteLength(BODY),
    sha256: createHash('sha256').update(BODY).digest('hex'), depends_on: [], content: Buffer.from(BODY).toString('base64') }];
}

/**
 * Fixture: store the source's publication policy, one revision and its head. The SQL arms insert the rows under replica
 * role (no arm here activates shared publication, whose guard trigger refuses the writes); the Rust arm writes them to
 * the native store.
 */
async function seedSkill(engine: BrainEngine, backend: ParityBackend, name: string, revision: string, isPrivate: unknown): Promise<string> {
  const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
  if (backend === 'rust') {
    const brain = (engine as unknown as RustEngine).openStore('seedSkill').brain;
    // Activation needs a live source with a checkout root.
    await createSource(engine, backend, 'seed-root', { role: 'checkout' }, '/srv/parity/seed-root');
    const activated = await brain.activateSharedSkillPublication(false);
    if (!(activated as { activated?: boolean } | null)?.activated) throw new Error(`fixture: publication did not activate: ${JSON.stringify(activated)}`);
    if (!(await brain.readSharedSkillPolicyRow('default', incarnation))) {
      await brain.writeSharedSkillPolicy({ sourceId: 'default', incarnation, epoch: POLICY_EPOCH, policy: SHARED_POLICY, principalKind: 'local_cli', principalId: 'parity', previousEpoch: 'consent-required' });
    }
    await brain.writeSharedSkillPack({ sourceId: 'default', incarnation, packId: 'pack', revision: PACK_REVISION, manifest: {}, manifestHash: 'parity-hash' });
    await brain.writeSharedSkillRevision({ sourceId: 'default', incarnation, packId: 'pack', name, revision, deleted: false, policyEpoch: POLICY_EPOCH, requestId: REQUEST,
      metadata: metadata(isPrivate), files: skillFiles() });
    return incarnation;
  }
  await engine.transaction(async tx => {
    await tx.executeRaw('SET LOCAL session_replication_role = replica');
    await tx.executeRaw(`INSERT INTO shared_skill_policies(source_id,source_incarnation,epoch,policy) VALUES($1,$2::uuid,$3::uuid,$4::text::jsonb)
      ON CONFLICT(source_id,source_incarnation) DO NOTHING`, ['default', incarnation, POLICY_EPOCH, JSON.stringify(SHARED_POLICY)]);
    await tx.executeRaw(`INSERT INTO shared_skill_packs(source_id,source_incarnation,pack_id,revision,manifest,manifest_hash) VALUES($1,$2::uuid,'pack',$3::uuid,'{}'::jsonb,'parity-hash')
      ON CONFLICT DO NOTHING`, ['default', incarnation, PACK_REVISION]);
    await tx.executeRaw(`INSERT INTO shared_skill_revisions(source_id,source_incarnation,pack_id,name,revision,metadata,files,deleted,policy_epoch,request_id)
      VALUES($1,$2::uuid,'pack',$3,$4::uuid,$5::text::jsonb,$6::text::jsonb,false,$7::uuid,$8::uuid)`,
    ['default', incarnation, name, revision, JSON.stringify(metadata(isPrivate)), JSON.stringify(skillFiles()), POLICY_EPOCH, REQUEST]);
    await tx.executeRaw(`INSERT INTO shared_skill_heads(source_id,source_incarnation,pack_id,name,revision,metadata,deleted,policy_epoch)
      VALUES($1,$2::uuid,'pack',$3,$4::uuid,$5::text::jsonb,false,$6::uuid)`,
    ['default', incarnation, name, revision, JSON.stringify(metadata(isPrivate)), POLICY_EPOCH]);
  });
  return incarnation;
}

function issueSpec(over: Partial<SharedSkillBatchIssue>): SharedSkillBatchIssue {
  return { installationId: A, epoch: 1, issuedSequence: 0, viewToken: 'v1', authorityDigest: 'auth', revisions: [], token: crypto.randomUUID(),
    retainedBatches: 32, ...over };
}

describe('engine parity: shared-skill membership', () => {
  parityTest('the catalog has no heads on an empty brain, and the brain id locks the same row the identity reads', {
    methods: ['readSharedSkillCatalogIdentity', 'readPersistenceBrainId', 'lockSharedSkillBrainId', 'listSharedSkillCatalogHeads', 'transaction'],
  }, async (engine, backend) => {
    await installSingletons(engine, backend);
    const first = await engine.readSharedSkillCatalogIdentity();
    const brainId = await engine.readPersistenceBrainId();
    const locked = await engine.transaction(tx => tx.lockSharedSkillBrainId());
    const result = {
      brain: first?.brain_id === brainId && UUID.test(String(brainId)) && locked === brainId,
      heads: await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: true }),
    };
    expect(result).toEqual({ brain: true, heads: [] });
    return result;
  });

  parityTest('the follow sources are the live sources in both lists, by id; an archived source never binds', {
    methods: ['listSharedSkillEnrollableSources', 'readSourceMembership'],
  }, async (engine, backend) => {
    for (const id of ['gamma', 'alpha', 'beta']) await createSource(engine, backend, id);
    await archiveSource(engine, backend, 'beta');
    const ids = async (allowed: string[] | null, sourceIds: string[] | null) => (await engine.listSharedSkillEnrollableSources(allowed, sourceIds)).map(r => r.id);
    const rows = await engine.listSharedSkillEnrollableSources(null, null);
    const result = {
      all: rows.map(r => r.id),
      incarnations: rows.every(r => UUID.test(r.incarnation)) && rows[0]!.incarnation === (await engine.readSourceMembership('alpha'))!.incarnation,
      allowed: await ids(['beta', 'default', 'alpha'], null),
      named: await ids(null, ['gamma', 'beta', 'missing']),
      both: await ids(['alpha', 'gamma'], ['gamma', 'default']),
      disjoint: await ids(['alpha'], ['gamma']),
    };
    expect(result).toEqual({ all: ['alpha', 'default', 'gamma'], incarnations: true, allowed: ['alpha', 'default'], named: ['gamma'], both: ['gamma'], disjoint: [] });
    return result;
  });

  parityTest('a member reads only under its own principal; a re-enroll moves to the next epoch with its sequences reset', {
    methods: ['lockSharedSkillBrainId', 'enrollSharedSkillMember', 'readSharedSkillMember', 'countSharedSkillMembers', 'rebindSharedSkillMember',
      'leaveSharedSkillMember', 'issueSharedSkillDeliveryBatch', 'readPersistenceBrainId', 'transaction'],
  }, async (engine) => {
    const empty = await engine.countSharedSkillMembers();
    await enroll(engine, A, 'writer-a');
    await enroll(engine, B, 'writer-b');
    const own = await engine.readSharedSkillMember({ installationId: A, principalKind: 'local_writer', principalId: 'writer-a' });
    // Every column of the member row; the persistent brain id is compared with the one the brain reports, the three clock readings as instants.
    const brainId = await engine.readPersistenceBrainId();
    const row = (m: any) => m && wholeRow(m, { brain_id: brainId });
    const writerA = { installation_id: A, principal_kind: 'local_writer', principal_id: 'writer-a', adapter: 'generic', brain_id: true,
      joined_at: 'instant', last_seen_at: 'instant', join_window: 'instant' };
    await engine.issueSharedSkillDeliveryBatch(issueSpec({}));
    const issued = await engine.readSharedSkillMember({ principalKind: 'local_writer', principalId: 'writer-a', adapter: 'generic' });
    await enroll(engine, A, 'writer-a');
    const rejoined = await engine.readSharedSkillMember({ installationId: A, principalKind: 'local_writer', principalId: 'writer-a' });
    await engine.rebindSharedSkillMember(A, { ...POLICY, source_ids: ['default'] }, 7);
    const rebound = await engine.readSharedSkillMember({ installationId: A, principalKind: 'local_writer', principalId: 'writer-a' });
    await engine.leaveSharedSkillMember(A);
    const left = await engine.readSharedSkillMember({ installationId: A, principalKind: 'local_writer', principalId: 'writer-a' });
    const result = {
      empty, count: await engine.countSharedSkillMembers(),
      own: row(own),
      // Access cuts: another principal's installation id, and the right principal on another adapter.
      otherPrincipal: await engine.readSharedSkillMember({ installationId: A, principalKind: 'local_writer', principalId: 'writer-b' }) ?? null,
      otherKind: await engine.readSharedSkillMember({ installationId: A, principalKind: 'oauth_client', principalId: 'writer-a' }) ?? null,
      otherAdapter: await engine.readSharedSkillMember({ principalKind: 'local_writer', principalId: 'writer-a', adapter: 'claude-code' }) ?? null,
      issued: row(issued), rejoined: row(rejoined), rebound: row(rebound), left: row(left),
    };
    expect(result).toEqual({
      empty: 0, count: 2,
      own: { ...writerA, epoch: 1, active: true, follow_policy: POLICY, issued_sequence: 0, acknowledged_sequence: 0, desired_view: null, acknowledged_view: null, join_count: 1 },
      otherPrincipal: null, otherKind: null, otherAdapter: null,
      // One batch issued: the sequence advances and the desired view is the issued one; nothing is acknowledged.
      issued: { ...writerA, epoch: 1, active: true, follow_policy: POLICY, issued_sequence: 1, acknowledged_sequence: 0, desired_view: 'v1', acknowledged_view: null, join_count: 1 },
      // A re-enroll starts the next epoch with the sequences and views reset.
      rejoined: { ...writerA, epoch: 2, active: true, follow_policy: POLICY, issued_sequence: 0, acknowledged_sequence: 0, desired_view: null, acknowledged_view: null, join_count: 2 },
      rebound: { ...writerA, epoch: 7, active: true, follow_policy: { ...POLICY, source_ids: ['default'] }, issued_sequence: 0, acknowledged_sequence: 0, desired_view: null, acknowledged_view: null, join_count: 2 },
      left: { ...writerA, epoch: 7, active: false, follow_policy: { ...POLICY, source_ids: ['default'] }, issued_sequence: 0, acknowledged_sequence: 0, desired_view: null, acknowledged_view: null, join_count: 2 },
    });
    return result;
  });

  parityTest('a batch is reused for the same view, advances for a new one, reads only under its installation and epoch, and keeps the newest', {
    methods: ['lockSharedSkillBrainId', 'enrollSharedSkillMember', 'issueSharedSkillDeliveryBatch', 'readSharedSkillDeliveryBatch',
      'acknowledgeSharedSkillDeliveryBatch', 'readSharedSkillMember', 'readPersistenceBrainId', 'transaction'],
  }, async (engine) => {
    await enroll(engine, A, 'writer-a');
    await enroll(engine, B, 'writer-b');
    // Every batch token is one this run supplied, so it is compared by its label (a reused batch answers the label of the first issue).
    const tokens = new Map<string, string>();
    const issue = (label: string, spec: SharedSkillBatchIssue) => { tokens.set(spec.token, label); return engine.issueSharedSkillDeliveryBatch(spec); };
    const issued = (r: Awaited<ReturnType<typeof issue>>) => ({ ...r, batch: wholeRow(r.batch as unknown as Record<string, unknown>, {}, tokens) });
    const batchRow = (b: any) => b && wholeRow(b, {}, tokens);
    const brainId = await engine.readPersistenceBrainId();
    const memberRow = (m: any) => m && wholeRow(m, { brain_id: brainId });
    const one = await issue('one', issueSpec({}));
    const again = await engine.issueSharedSkillDeliveryBatch(issueSpec({ issuedSequence: 1 }));
    const two = await issue('two', issueSpec({ issuedSequence: 1, viewToken: 'v2' }));
    const read = await engine.transaction(tx => tx.readSharedSkillDeliveryBatch(one.batch.token, A, 1));
    // Access cuts, read while the token is live (retention and the epoch prune below delete it): the right token under another
    // installation or another epoch is not readable, though the same token under its own installation and epoch is (`read`).
    const otherInstallation = await engine.readSharedSkillDeliveryBatch(one.batch.token, B, 1) ?? null;
    const otherEpoch = await engine.readSharedSkillDeliveryBatch(one.batch.token, A, 2) ?? null;
    await engine.acknowledgeSharedSkillDeliveryBatch({ token: two.batch.token, evidence: { stage: 'installed', revisions: [] }, installationId: A,
      advance: { sequence: 2, viewToken: 'v2' } });
    await engine.acknowledgeSharedSkillDeliveryBatch({ token: one.batch.token, evidence: { stage: 'fetched', revisions: [] }, installationId: A,
      advance: { sequence: 1, viewToken: 'v1' } });
    const acked = await engine.readSharedSkillDeliveryBatch(two.batch.token, A, 1);
    const member = await engine.readSharedSkillMember({ installationId: A, principalKind: 'local_writer', principalId: 'writer-a' });
    // Retention: two batches kept, so the third issue drops the oldest.
    const three = await issue('three', issueSpec({ issuedSequence: 2, viewToken: 'v3', retainedBatches: 2 }));
    const readable = async (token: string) => (await engine.readSharedSkillDeliveryBatch(token, A, 1)) !== undefined;
    const kept = [await readable(one.batch.token), await readable(two.batch.token), await readable(three.batch.token)];
    // A batch under the next epoch prunes every batch of the previous one.
    const next = await issue('next', issueSpec({ epoch: 2, issuedSequence: 0 }));
    let refused: unknown = null;
    // retainedBatches 1 would prune `next`; the refusal rolls the prune back with the batch.
    try { await engine.issueSharedSkillDeliveryBatch(issueSpec({ epoch: 2, issuedSequence: 1, viewToken: 'v9', retainedBatches: 1, revisions: ['brain/default/x/pack/skill@missing'] })); }
    catch (error) { refused = { code: (error as { code?: string }).code, retained: (error as Error).message.includes('revision_unavailable: delivery revision is no longer retained') }; }
    const kept2 = await engine.readSharedSkillDeliveryBatch(next.batch.token, A, 2);
    const after = await engine.readSharedSkillMember({ installationId: A, principalKind: 'local_writer', principalId: 'writer-a' });
    const afterRefusal = { batch: batchRow(kept2) ?? null, member: memberRow(after) };
    const result = {
      // The whole issue results (created, sequence and every column of the batch the issue returns).
      one: issued(one), again: issued(again), two: issued(two),
      read: batchRow(read),
      otherInstallation, otherEpoch,
      unknown: await engine.readSharedSkillDeliveryBatch(UNKNOWN, A, 1) ?? null,
      acked: batchRow(acked),
      member: memberRow(member),
      three: issued(three),
      kept,
      next: { issued: issued(next), previous: await engine.readSharedSkillDeliveryBatch(three.batch.token, A, 1) ?? null,
        // The live epoch-2 token: readable under its own installation and epoch only.
        own: (await engine.readSharedSkillDeliveryBatch(next.batch.token, A, 2))?.token === next.batch.token,
        otherInstallation: await engine.readSharedSkillDeliveryBatch(next.batch.token, B, 2) ?? null,
        otherEpoch: await engine.readSharedSkillDeliveryBatch(next.batch.token, A, 1) ?? null },
      refused, afterRefusal,
    };
    const issuedBatch = (token: string, epoch: number, sequence: number, view: string) => ({ token, epoch, sequence, view_token: view, authority_digest: 'auth', revisions: [],
      acknowledged_at: null, evidence: null });
    const readBatch = (token: string, epoch: number, sequence: number, view: string, over: Record<string, unknown> = {}) => ({ ...issuedBatch(token, epoch, sequence, view),
      installation_id: A, issued_at: 'instant', ...over });
    const writerA = { installation_id: A, principal_kind: 'local_writer', principal_id: 'writer-a', adapter: 'generic', brain_id: true,
      joined_at: 'instant', last_seen_at: 'instant', join_window: 'instant', follow_policy: POLICY, active: true, join_count: 1 };
    expect(result).toEqual({
      one: { created: true, issuedSequence: 1, batch: issuedBatch('one', 1, 1, 'v1') },
      // The same view again reuses the first batch and does not advance the sequence; the reused batch is the stored row, whole.
      again: { created: false, issuedSequence: 1, batch: readBatch('one', 1, 1, 'v1') },
      two: { created: true, issuedSequence: 2, batch: issuedBatch('two', 1, 2, 'v2') },
      read: readBatch('one', 1, 1, 'v1'),
      otherInstallation: null, otherEpoch: null, unknown: null,
      acked: readBatch('two', 1, 2, 'v2', { acknowledged_at: 'instant', evidence: { stage: 'installed', revisions: [] } }),
      // GREATEST keeps the higher acknowledged sequence; the view is the last one written.
      member: { ...writerA, epoch: 1, issued_sequence: 2, acknowledged_sequence: 2, desired_view: 'v2', acknowledged_view: 'v1' },
      three: { created: true, issuedSequence: 3, batch: issuedBatch('three', 1, 3, 'v3') },
      kept: [false, true, true],
      next: { issued: { created: true, issuedSequence: 1, batch: issuedBatch('next', 2, 1, 'v1') }, previous: null, own: true, otherInstallation: null, otherEpoch: null },
      refused: { code: '23503', retained: true },
      afterRefusal: { batch: readBatch('next', 2, 1, 'v1'), member: { ...writerA, epoch: 1, issued_sequence: 1, acknowledged_sequence: 2, desired_view: 'v1', acknowledged_view: 'v1' } },
    });
    return result;
  });

  parityTest('the migration rows list the members that follow a source, by adapter, with the approved incarnation and the acknowledged stage', {
    methods: ['lockSharedSkillBrainId', 'enrollSharedSkillMember', 'rebindSharedSkillMember', 'issueSharedSkillDeliveryBatch',
      'acknowledgeSharedSkillDeliveryBatch', 'leaveSharedSkillMember', 'listSharedMemberMigrationRows', 'transaction'],
  }, async (engine) => {
    const INC = 'c0000000-0000-4000-8000-0000000000d1';
    await enroll(engine, B, 'writer-b', 'zeta');
    await enroll(engine, A, 'writer-a', 'alpha');
    await enroll(engine, 'd0000000-0000-4000-8000-0000000000c3', 'writer-c', 'bravo');
    await engine.rebindSharedSkillMember(A, { source_ids: ['default'], sources: { default: INC }, requirements: {} }, 1);
    await engine.rebindSharedSkillMember(B, { source_ids: ['default'], sources: { default: INC }, requirements: {} }, 1);
    // The third member follows another source, so it is no row of `default`.
    await engine.rebindSharedSkillMember('d0000000-0000-4000-8000-0000000000c3', { source_ids: ['other'], sources: { other: INC }, requirements: {} }, 1);
    const batch = await engine.issueSharedSkillDeliveryBatch(issueSpec({ viewToken: 'v1' }));
    await engine.acknowledgeSharedSkillDeliveryBatch({ token: batch.batch.token, evidence: { stage: 'installed', revisions: [] }, installationId: A,
      advance: { sequence: 1, viewToken: 'v1' } });
    await engine.leaveSharedSkillMember(B);
    const rows = (await engine.listSharedMemberMigrationRows('default')).map(r => ({ installation: r.installation_id, adapter: r.adapter, epoch: Number(r.epoch), active: r.active,
      approved: r.approved_incarnation, desired: r.desired_view, acknowledged: r.acknowledged_view, stage: r.stage }));
    const none = await engine.listSharedMemberMigrationRows('nowhere');
    const result = { rows, none };
    expect(result).toEqual({
      rows: [
        { installation: A, adapter: 'alpha', epoch: 1, active: true, approved: INC, desired: 'v1', acknowledged: 'v1', stage: 'installed' },
        { installation: B, adapter: 'zeta', epoch: 1, active: false, approved: INC, desired: null, acknowledged: null, stage: null },
      ],
      none: [],
    });
    return result;
  });

  parityTest('a stored head is listed with its policy and hides a private one; get_skill reads the revision and a new batch leases it', {
    methods: ['listSharedSkillCatalogHeads', 'readSharedSkillRevision', 'lockSharedSkillBrainId', 'enrollSharedSkillMember', 'issueSharedSkillDeliveryBatch',
      'readSharedSkillDeliveryBatch', 'readPersistenceBrainId', 'readSourceMembership', 'transaction'],
  }, async (engine, backend) => {
    await installSingletons(engine, backend);
    const incarnation = await seedSkill(engine, backend, 'notes', REVISION, false);
    await seedSkill(engine, backend, 'secret', OTHER_REVISION, true);
    const heads = (hidePrivate: boolean) => engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate });
    const visible = await heads(false);
    const hidden = await heads(true);
    const key = { sourceId: 'default', incarnation, packId: 'pack', name: 'notes', revision: REVISION };
    const stored = await engine.readSharedSkillRevision(key);
    await enroll(engine, A, 'writer-a');
    const brainId = await engine.readPersistenceBrainId();
    const item = `${brainId}/default/${incarnation}/pack/notes@${REVISION}`;
    const leased = await engine.issueSharedSkillDeliveryBatch(issueSpec({ issuedSequence: 0, viewToken: 'v-leased', revisions: [item] }));
    let unknown: unknown = null;
    try { await engine.issueSharedSkillDeliveryBatch(issueSpec({ issuedSequence: 1, viewToken: 'v-unknown', revisions: [item.replace(REVISION, UNKNOWN)] })); }
    catch (error) { unknown = (error as { code?: string }).code; }
    const result = {
      visible: visible.map((h: any) => h.name),
      hidden: hidden.map((h: any) => h.name),
      // The whole head rows of both lists, not a projection of one.
      head: hidden.map((h: any) => wholeRow(h, { source_incarnation: incarnation })),
      headsAll: visible.map((h: any) => wholeRow(h, { source_incarnation: incarnation })),
      filtered: [
        (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: false, name: 'notes' })).map((h: any) => h.name),
        (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: false, name: 'missing' })).map((h: any) => h.name),
        (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: false, sourceId: 'other' })).map((h: any) => h.name),
        (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: false, sourceIds: ['other'] })).map((h: any) => h.name),
        (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: false, sourceIncarnation: UNKNOWN })).map((h: any) => h.name),
        (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: false, limit: 1 })).map((h: any) => h.name),
      ],
      stored: stored && wholeRow(stored as unknown as Record<string, unknown>, { source_incarnation: incarnation }),
      otherRevision: await engine.readSharedSkillRevision({ ...key, revision: UNKNOWN }) ?? null,
      otherSource: await engine.readSharedSkillRevision({ ...key, sourceId: 'missing' }) ?? null,
      leased: { created: leased.created, revisions: JSON.stringify((await engine.readSharedSkillDeliveryBatch(leased.batch.token, A, 1))?.revisions) === JSON.stringify([item]) },
      unknown,
    };
    expect(result.visible).toEqual(['notes', 'secret']);
    expect(result.hidden).toEqual(['notes']);
    expect(result.head).toHaveLength(1);
    expect(result.filtered).toEqual([['notes'], [], [], [], [], ['notes']]);
    expect(result.stored).toMatchObject({ revision: REVISION, deleted: false, request_id: REQUEST, source_incarnation: true });
    expect(result.unknown).toBe('23503');
    return result;
  });

  // Astra 6.3 P8-G5-12. The SQL reads the whole row: twelve columns, among them the request id, the creation time and the stored size.
  parityTest('the stored revision is the whole row the SQL reads', {
    methods: ['readSharedSkillRevision', 'readSourceMembership'],
  }, async (engine, backend) => {
    await installSingletons(engine, backend);
    const incarnation = await seedSkill(engine, backend, 'notes', REVISION, false);
    const stored: any = await engine.readSharedSkillRevision({ sourceId: 'default', incarnation, packId: 'pack', name: 'notes', revision: REVISION });
    const result = { ...stored, source_incarnation: stored.source_incarnation === incarnation, created_at: stored.created_at instanceof Date, stored_bytes: Number(stored.stored_bytes) };
    expect(Object.keys(stored).sort()).toEqual(['created_at', 'deleted', 'files', 'metadata', 'name', 'pack_id', 'policy_epoch', 'request_id', 'revision', 'source_id',
      'source_incarnation', 'stored_bytes']);
    expect(result.request_id).toBe(REQUEST);
    expect(result.created_at).toBe(true);
    expect(result.stored_bytes).toBeGreaterThan(0);
    return result;
  });

  parityTest('an archived source hides its heads from the catalog', {
    methods: ['listSharedSkillCatalogHeads', 'readSourceMembership'],
  }, async (engine, backend) => {
    await installSingletons(engine, backend);
    await seedSkill(engine, backend, 'notes', REVISION, false);
    const before = (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: false })).length;
    await archiveSource(engine, backend, 'default');
    const after = (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: false })).length;
    expect({ before, after }).toEqual({ before: 1, after: 0 });
    return { before, after };
  });

  // Astra 6.3 P8-G5-11. The SQL hides a head with COALESCE((metadata->>'private')::boolean, false): text and numbers read as
  // Postgres reads a boolean, a missing or null value is false, and any other text is 22P02 whatever the LIMIT.
  parityTest('hidePrivate casts metadata.private as Postgres casts text to boolean', {
    methods: ['listSharedSkillCatalogHeads', 'readSourceMembership'],
  }, async (engine, backend) => {
    await installSingletons(engine, backend);
    const values: Array<[string, unknown, boolean]> = [
      ['json-true', true, true], ['text-true', 'true', true], ['text-spaced', ' TRUE ', true], ['text-prefix', 'tr', true], ['text-y', 'y', true],
      ['text-on', 'on', true], ['text-one', '1', true], ['num-one', 1, true],
      ['json-false', false, false], ['text-false', 'false', false], ['text-of', 'of', false], ['text-n', 'n', false], ['num-zero', 0, false],
      ['null', null, false], ['missing', undefined, false],
    ];
    for (const [i, [name, value]] of values.entries()) await seedSkill(engine, backend, name, `e0000000-0000-4000-8000-${(0x200 + i).toString(16).padStart(12, '0')}`, value);
    const names = async (hidePrivate: boolean, limit = 101) => (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate, limit })).map((h: any) => h.name);
    const visible = await names(true);
    const result = { all: (await names(false)).length, visible, limited: await names(true, 3) };
    expect(visible).toEqual(values.filter(([, , hidden]) => !hidden).map(([name]) => name).sort());
    expect(result.limited).toEqual(visible.slice(0, 3));
    return result;
  });

  for (const [label, value] of [['text', 'maybe'], ['empty text', ''], ['number 2', 2], ['object', { a: 1 }]] as Array<[string, unknown]>) {
    parityTest(`hidePrivate refuses a private ${label} with 22P02, even past the limit`, {
      methods: ['listSharedSkillCatalogHeads', 'readSourceMembership'],
    }, async (engine, backend) => {
      await installSingletons(engine, backend);
      await seedSkill(engine, backend, 'a-ok', 'e0000000-0000-4000-8000-000000000301', false);
      await seedSkill(engine, backend, 'z-bad', 'e0000000-0000-4000-8000-000000000302', value);
      let hidden: unknown;
      try { hidden = (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: true, limit: 1 })).map((h: any) => h.name); }
      catch (error) { hidden = { code: (error as { code?: string }).code ?? null, boolean: /invalid input syntax for type boolean/.test((error as Error).message) }; }
      const result = { hidden, all: (await engine.listSharedSkillCatalogHeads({ ...NO_QUERY, hidePrivate: false })).map((h: any) => h.name) };
      expect(result).toEqual({ hidden: { code: '22P02', boolean: true }, all: ['a-ok', 'z-bad'] });
      return result;
    });
  }

  // Astra 6.3 P8-G5-13. LIMIT $3 with a negative count is 2201W in Postgres, and the whole issue rolls back.
  parityTest('a negative retainedBatches refuses with 2201W and rolls the issue back', {
    methods: ['lockSharedSkillBrainId', 'enrollSharedSkillMember', 'issueSharedSkillDeliveryBatch', 'readSharedSkillDeliveryBatch', 'readSharedSkillMember', 'transaction'],
  }, async (engine) => {
    await enroll(engine, A, 'writer-a');
    const one = await engine.issueSharedSkillDeliveryBatch(issueSpec({}));
    let outcome: unknown = 'issued';
    try { await engine.transaction(tx => tx.issueSharedSkillDeliveryBatch(issueSpec({ issuedSequence: 1, viewToken: 'v2', retainedBatches: -1 }))); }
    catch (error) { outcome = { code: (error as { code?: string }).code ?? null, message: (error as Error).message.split('\n')[0] }; }
    const member = await engine.readSharedSkillMember({ installationId: A, principalKind: 'local_writer', principalId: 'writer-a' });
    const result = { outcome, firstReadable: (await engine.readSharedSkillDeliveryBatch(one.batch.token, A, 1)) !== undefined, issued: Number(member?.issued_sequence), desired: member?.desired_view };
    expect(result).toEqual({ outcome: { code: '2201W', message: 'LIMIT must not be negative' }, firstReadable: true, issued: 1, desired: 'v1' });
    return result;
  });

  // Astra 6.3 P8-G5-18. A bigint a value cannot fit is 22003: a rebind to epoch 2**63 stays refused, the epoch unchanged.
  parityTest('a rebind epoch past bigint refuses with 22003 and keeps the epoch', {
    methods: ['lockSharedSkillBrainId', 'enrollSharedSkillMember', 'rebindSharedSkillMember', 'readSharedSkillMember', 'transaction'],
  }, async (engine) => {
    await enroll(engine, A, 'writer-a');
    const read = async () => await engine.readSharedSkillMember({ installationId: A, principalKind: 'local_writer', principalId: 'writer-a' });
    let rebind: unknown = 'rebound';
    try { await engine.rebindSharedSkillMember(A, POLICY, 2 ** 63); }
    catch (error) { rebind = { code: (error as { code?: string }).code ?? null, range: /out of range for type bigint/.test((error as Error).message) }; }
    const afterRebind = await read();
    await enroll(engine, A, 'writer-a');
    const result = { rebind, epochAfterRebind: String(afterRebind?.epoch), epochAfterEnroll: String((await read())?.epoch) };
    expect(result).toEqual({ rebind: { code: '22003', range: true }, epochAfterRebind: '1', epochAfterEnroll: '2' });
    return result;
  });

  parityTest('a malformed uuid fails with 22P02', {
    methods: ['readSharedSkillRevision', 'readSharedSkillDeliveryBatch', 'readSourceMembership'],
  }, async (engine, backend) => {
    await installSingletons(engine, backend);
    const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    const code = async (run: () => Promise<unknown>) => {
      try { await run(); return null; }
      catch (error) { return { code: (error as { code?: string }).code, message: (error as Error).message.split('\n')[0] }; }
    };
    const result = {
      revision: await code(() => engine.readSharedSkillRevision({ sourceId: 'default', incarnation, packId: 'pack', name: 'notes', revision: 'not-a-uuid' })),
      incarnation: await code(() => engine.readSharedSkillRevision({ sourceId: 'default', incarnation: 'not-a-uuid', packId: 'pack', name: 'notes', revision: REVISION })),
      batch: await code(() => engine.readSharedSkillDeliveryBatch('not-a-uuid', A, 1)),
      installation: await code(() => engine.readSharedSkillDeliveryBatch(UNKNOWN, 'not-a-uuid', 1)),
    };
    const malformed = { code: '22P02', message: 'invalid input syntax for type uuid: "not-a-uuid"' };
    expect(result).toEqual({ revision: malformed, incarnation: malformed, batch: malformed, installation: malformed });
    return result;
  });
});

/**
 * join_brain, sync_brain_skills and leave_brain end to end. The operations authorize through policy.ts and
 * publication.ts, which still read their own rows with raw SQL in this tree, so only the SQL arms run them; the
 * members they call are what the cases above compare on every arm.
 */
describe('shared-skill membership operations on the SQL arms', () => {
  test('join, sync with an acknowledgment, replay, leave and re-join run end to end', () => inFreshHome(async () => {
    for (const arm of arms().filter(a => a.backend !== 'rust')) {
      await resetArm(arm);
      const engine = arm.engine;
      await installSingletons(engine, arm.backend);
      await registerLocalWriter(engine, 'cli');
      await registerLocalWriter(engine, 'stdio');
      const join1 = await answer(engine, 'join_brain', { adapter: 'generic', follow_policy: { approved: true } });
      const id = join1.ok?.installation_id;
      const ack = (r: any, evidence: Record<string, unknown> = { stage: 'installed', revisions: [] }) =>
        ({ batch_token: r.ok.batch_token, view_token: r.ok.view_token, evidence });
      const sync = (epoch: number, acknowledgment?: unknown) => answer(engine, 'sync_brain_skills', { installation_id: id, enrollment_epoch: epoch, ...(acknowledgment ? { acknowledgment } : {}) });
      const sync1 = await sync(1, ack(join1));
      const replay = await sync(1, ack(join1));
      const downgrade = await sync(1, ack(join1, { stage: 'fetched', revisions: [] }));
      const unknown = await sync(1, { batch_token: UNKNOWN, view_token: join1.ok.view_token, evidence: { stage: 'installed', revisions: [] } });
      const wrongView = await sync(1, { ...ack(join1), view_token: 'not-the-view' });
      const unapproved = await answer(engine, 'join_brain', { adapter: 'generic', follow_policy: { approved: false } });
      const staleLeave = await answer(engine, 'leave_brain', { installation_id: id, enrollment_epoch: 2 });
      const leave = await answer(engine, 'leave_brain', { installation_id: id, enrollment_epoch: 1 });
      const afterLeave = await sync(1);
      const join2 = await answer(engine, 'join_brain', { adapter: 'generic', follow_policy: { approved: true } });
      // A batch from the left epoch never acknowledges under the new one.
      const oldBatch = await sync(2, ack(join1));
      const narrowed = await answer(engine, 'join_brain', { adapter: 'generic', follow_policy: { approved: true, source_ids: ['default'] } });
      const widened = await answer(engine, 'join_brain', { adapter: 'generic', follow_policy: { approved: true } });
      const visible = (epoch: number, sequence: number, installation: string, ackState: string | null) => ({ status: 'catalog_visible', complete: true, epoch, sequence,
        skills: [], blocked: [], installation, ack: ackState, ids: true });
      expect({
        join1: shape(join1), sync1: shape(sync1), sameBatch: sync1.ok?.batch_token === join1.ok.batch_token, replay: shape(replay),
        downgrade, unknown, wrongView, unapproved, staleLeave,
        leave: leave.ok && { status: leave.ok.status, epoch: leave.ok.enrollment_epoch, same: leave.ok.installation_id === id },
        afterLeave, join2: shape(join2), sameInstallation: join2.ok?.installation_id === id, newBatch: join2.ok?.batch_token !== join1.ok.batch_token,
        oldBatch, narrowed: shape(narrowed), widened,
      }, arm.backend).toEqual({
        join1: visible(1, 1, 'unverified', null), sync1: visible(1, 1, 'self_reported', 'recorded'), sameBatch: true, replay: visible(1, 1, 'self_reported', 'replayed'),
        downgrade: { code: 'invalid_acknowledgment' }, unknown: { code: 'acknowledgment_unavailable' }, wrongView: { code: 'invalid_acknowledgment' },
        unapproved: { code: 'follow_approval_required' }, staleLeave: { code: 'membership_inactive' },
        leave: { status: 'left', epoch: 1, same: true },
        afterLeave: { code: 'membership_inactive' }, join2: visible(2, 1, 'unverified', null), sameInstallation: true, newBatch: true,
        oldBatch: { code: 'acknowledgment_unavailable' }, narrowed: visible(3, 1, 'unverified', null), widened: { code: 'follow_approval_required' },
      });
    }
  }), 120_000);

  test('a published skill is followed by a join, read by get_skill and leased by the new batch', () => inFreshHome(async () => {
    const joined: Record<string, unknown> = {};
    for (const arm of arms().filter(a => a.backend !== 'rust')) {
      await resetArm(arm);
      const engine = arm.engine;
      await installSingletons(engine, arm.backend);
      await registerLocalWriter(engine, 'cli');
      await registerLocalWriter(engine, 'stdio');
      await seedSkill(engine, arm.backend, 'notes', REVISION, false);
      const join = await answer(engine, 'join_brain', { adapter: 'generic', follow_policy: { approved: true } });
      const detail = await getSharedSkill(local(engine), { source_id: 'default', name: 'notes' });
      expect(shape(join), arm.backend).toMatchObject({ status: 'catalog_visible', epoch: 1, sequence: 1, blocked: [], skills: [{ brain_id: true, source_id: 'default',
        source_incarnation: true, pack_id: 'pack', name: 'notes', private: false, audience: ['readers'], mutating: false, triggers: [], description: 'Take notes.',
        requirements: [], writes_pages: false, qualified_id: true, revision: REVISION, policy_epoch: POLICY_EPOCH, allow_follow: true, delivery: 'complete', usable: true,
        unavailable_tools: [], unavailable_requirements: [] }] });
      expect(join.ok.skills[0].usable_tools, arm.backend).toEqual([...join.ok.skills[0].usable_tools].sort());
      joined[arm.backend] = shape(join);
      expect(join.ok.skills.map((s: any) => `${s.source_id}/${s.pack_id}/${s.name}@${s.revision}`), arm.backend).toEqual([`default/pack/notes@${REVISION}`]);
      expect({ revision: (detail as any).revision, files: (detail as any).files.map((f: any) => f.path) }, arm.backend)
        .toEqual({ revision: REVISION, files: ['skills/notes/SKILL.md'] });
    }
    // The two SQL engines answer the whole join result alike, not only the fields pinned above.
    if (joined.pglite && joined.postgres) expect(joined.postgres).toEqual(joined.pglite);
  }), 120_000);

  test('a batch older than 24 hours is outside the replay window and the next issue drops it', async () => {
    for (const arm of arms().filter(a => a.backend !== 'rust')) {
      await resetArm(arm);
      const engine = arm.engine;
      await enroll(engine, A, 'writer-a');
      const old = await engine.issueSharedSkillDeliveryBatch(issueSpec({}));
      await engine.executeRaw(`UPDATE shared_skill_delivery_batches SET issued_at=now()-interval '25 hours' WHERE token=$1::uuid`, [old.batch.token]);
      const stale = await engine.readSharedSkillDeliveryBatch(old.batch.token, A, 1) ?? null;
      const fresh = await engine.issueSharedSkillDeliveryBatch(issueSpec({ issuedSequence: 1 }));
      const [left] = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM shared_skill_delivery_batches WHERE token=$1::uuid', [old.batch.token]);
      expect({ stale, reissued: fresh.created && fresh.issuedSequence === 2, pruned: Number(left!.n) === 0 }, arm.backend).toEqual({ stale: null, reissued: true, pruned: true });
    }
  });
});

// These members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/shared-skill-members.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 16, refused: 0, diverged: 0 });
});

// afterAll keeps the unused import honest on arms that run no Rust case.
afterAll(() => undefined);
