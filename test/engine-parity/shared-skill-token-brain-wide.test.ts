/**
 * BrainEngine parity — a delivery batch token is unique across the brain (engine-sql/shared-skill-members.ts,
 * issueSharedSkillDeliveryBatch; schema `shared_skill_delivery_batches.token UUID PRIMARY KEY`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: an issue that names a token another installation's batch already holds refuses with 23505 on
 *    shared_skill_delivery_batches_pkey, in any letter case, and changes nothing: the issuing member's sequence and
 *    desired view stay, and the holder keeps its batch. A fresh token then issues.
 *  - Regression: the Rust store keyed batches by installation and token and checked only the issuing installation's key,
 *    so a second installation could store a batch under a token another installation held.
 *  - Why existing coverage misses it: shared-skill-members.test.ts issues a fresh random token for every batch, so no
 *    case reuses one across installations.
 *  - Seam: the shared_skill_state and trust_policy_state singletons are seeded with SQL on the SQL arms, as in
 *    shared-skill-members.test.ts. Generated values are reduced to their shape. The closing test pins that the Rust arm
 *    compares the case instead of stopping on a typed refusal.
 */
import { expect, test } from 'bun:test';
import { parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SharedSkillBatchIssue } from '../../src/core/engine-sql/shared-skill-members.ts';

const { parityTest } = parityArms(testBackends());

const A = 'd0000000-0000-4000-8000-0000000000a1';
const B = 'd0000000-0000-4000-8000-0000000000b2';
const TOKEN = 'c0000000-0000-4000-8000-0000000000d1';
const FRESH = 'c0000000-0000-4000-8000-0000000000d2';
const POLICY = { source_ids: null, sources: {}, requirements: {} };

async function installSingletons(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  if (backend === 'rust') return;
  await engine.executeRaw('INSERT INTO trust_policy_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
  await engine.executeRaw('INSERT INTO shared_skill_state(singleton) VALUES(1) ON CONFLICT DO NOTHING');
}

async function enroll(engine: BrainEngine, installationId: string, principalId: string): Promise<void> {
  const brainId = (await engine.transaction(tx => tx.lockSharedSkillBrainId()))!;
  await engine.enrollSharedSkillMember({ installationId, principalKind: 'local_writer', principalId, adapter: 'generic', brainId, followPolicy: POLICY });
}

const issueSpec = (over: Partial<SharedSkillBatchIssue>): SharedSkillBatchIssue => ({ installationId: A, epoch: 1, issuedSequence: 0, viewToken: 'v1',
  authorityDigest: 'auth', revisions: [], token: TOKEN, retainedBatches: 32, ...over });

const memberState = async (engine: BrainEngine, principalId: string) => {
  const m = await engine.readSharedSkillMember({ principalKind: 'local_writer', principalId, adapter: 'generic' });
  return m ? { issued_sequence: Number(m.issued_sequence), desired_view: m.desired_view } : null;
};

parityTest('an issue that names a token another installation holds refuses as the brain-wide primary key and changes nothing', {
  methods: ['lockSharedSkillBrainId', 'enrollSharedSkillMember', 'issueSharedSkillDeliveryBatch', 'readSharedSkillDeliveryBatch', 'readSharedSkillMember', 'transaction'],
}, async (engine, backend) => {
  await installSingletons(engine, backend);
  await enroll(engine, A, 'writer-a');
  await enroll(engine, B, 'writer-b');
  const held = await engine.issueSharedSkillDeliveryBatch(issueSpec({}));
  const refusals: Record<string, unknown> = {};
  for (const [name, token] of [['same', TOKEN], ['upper', TOKEN.toUpperCase()]] as const) {
    refusals[name] = await engine.issueSharedSkillDeliveryBatch(issueSpec({ installationId: B, viewToken: 'v-b', token })).then(
      (value) => ({ value }),
      (error: { code?: unknown; constraint?: unknown; constraint_name?: unknown }) => ({ code: error?.code ?? null, constraint: error?.constraint_name ?? error?.constraint ?? null }));
  }
  const out = {
    held: { created: held.created, sequence: Number(held.batch.sequence) },
    refusals,
    after: { b: await memberState(engine, 'writer-b'), holder: (await engine.readSharedSkillDeliveryBatch(TOKEN, A, 1))?.token ?? null },
    fresh: (await engine.issueSharedSkillDeliveryBatch(issueSpec({ installationId: B, viewToken: 'v-b', token: FRESH }))).created,
  };
  expect(out).toEqual({
    held: { created: true, sequence: 1 },
    refusals: { same: { code: '23505', constraint: 'shared_skill_delivery_batches_pkey' }, upper: { code: '23505', constraint: 'shared_skill_delivery_batches_pkey' } },
    after: { b: { issued_sequence: 0, desired_view: null }, holder: TOKEN },
    fresh: true,
  });
  return out;
});

test.skipIf(!rustArmRequested())('the Rust arm compares the case of this file, refusing none', () => {
  expect(rustArmTally('test/engine-parity/shared-skill-token-brain-wide.test.ts')).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
