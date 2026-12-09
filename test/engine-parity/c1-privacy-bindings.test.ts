import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { credentialScopeFor } from '../../src/core/access/requester-scope.ts';
import { labelGuardTier } from '../../src/core/trust/page-write.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const grant = { source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null };

async function seedLabelGuard(engine: BrainEngine, backend: string, id: number): Promise<void> {
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('readLabelGuardTiers').brain.writePageLabelGuard(id, 'operator_curated');
    return;
  }
  await engine.executeRaw('INSERT INTO page_label_guards(page_id, tier) VALUES ($1, $2)', [id, 'operator_curated']);
}

parityTest('C1 requester scope reads a live token and fails closed for revoked or missing credentials', {
  methods: ['insertAccessToken', 'writeCredentialReadsUnscoped', 'readLiveAccessTokenScope', 'revokeAccessToken'],
}, async (engine) => {
  const { id } = await engine.insertAccessToken({ name: 'scope-fixture', token_hash: 'scope-fixture-hash', scopes: ['read'], permissions: {}, ...grant } as never);
  await engine.writeCredentialReadsUnscoped({ kind: 'token', id }, true);
  const live = await credentialScopeFor(engine, { clientName: 'scope-fixture', scopes: ['read'], principal: { kind: 'legacy_token', id } });
  await engine.revokeAccessToken(id);
  const revoked = await credentialScopeFor(engine, { scopes: ['read'], principal: { kind: 'legacy_token', id } });
  const missing = await credentialScopeFor(engine, { scopes: ['read'], principal: { kind: 'legacy_token', id: '00000000-0000-4000-8000-000000000042' } });
  expect(live.readsUnscoped).toBe(true);
  expect(live.createdAt).not.toBeNull();
  expect(revoked).toMatchObject({ readsUnscoped: false, createdAt: null });
  expect(missing).toMatchObject({ readsUnscoped: false, createdAt: null });
  return {
    live: { readsUnscoped: live.readsUnscoped, hasCreatedAt: live.createdAt !== null },
    revoked: { readsUnscoped: revoked.readsUnscoped, createdAt: revoked.createdAt },
    missing: { readsUnscoped: missing.readsUnscoped, createdAt: missing.createdAt },
  };
});

parityTest('C1 label guard reads owner-set tiers through the local write guard', {
  methods: ['putPage', 'readLabelGuardTiers'],
}, async (engine, backend) => {
  const page = await engine.putPage('notes/c1-private', { type: 'note', title: 'Private fixture', compiled_truth: 'private fixture', timeline: '', frontmatter: { visibility: 'private' } });
  await seedLabelGuard(engine, backend, Number(page.id));
  const stored = await engine.readLabelGuardTiers(Number(page.id));
  const tier = await labelGuardTier(engine, { tier: 'agent_written', origin: { channel: 'agent', detail: 'test' } } as never, page, 'agent_written');
  expect(stored).toEqual({ owner_set: 'operator_curated', priors: [] });
  expect(tier).toBe('operator_curated');
  return { stored, tier };
});
