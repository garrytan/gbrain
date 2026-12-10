import { servedConnectionOf } from '../../src/core/rust-engine/served/store-returning.ts';
import { OWNER_RUN_OPERATION } from '../../src/core/rust-engine/owner-ipc/forwarded-names.ts';
/**
 * A verifier's member snapshot must not remain authoritative after a credential
 * is disabled or rebound before dispatch.
 */
import { expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential, disableMember } from '../../src/core/access/members.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { createSource, parityArms } from './harness.ts';
import { servedOwnerOf } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const SOURCE = 'work';
const ALICE = 'alice-example';
const BOB = 'bob-example';
const TOKEN = 'stale-binding-token';
const CANARY = 'canarystalecredentialbinding';

type StaleAuth = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

async function staleAuth(engine: BrainEngine): Promise<StaleAuth> {
  await createSource(engine, engine.kind as never, SOURCE);
  await addMember(engine, ALICE);
  await addMember(engine, BOB);
  const minted = await mintLegacyToken(engine, { name: TOKEN, scopes: ['read', 'write'], sourceGrant: [SOURCE], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: TOKEN, principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] }, sourceId: SOURCE,
    allowedSources: [SOURCE], scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as StaleAuth;
}

async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth: StaleAuth) {
  const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: SOURCE, takesHoldersAllowList: ['world'] });
  return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
}

parityTest('a disabled credential snapshot is still requester-scoped before an open read runs', {
  methods: ['readAccessTokenMemberGrant', 'readAccessMembers', 'setAccessMemberDisabled'],
}, async engine => {
  const auth = await staleAuth(engine);
  await engine.putPage('notes/open', { type: 'note', title: 'Open', compiled_truth: CANARY, timeline: '', frontmatter: {} } as never, { sourceId: SOURCE });
  await engine.setConfig('access.serves', 'several');
  await engine.setConfig('access.serves_since', new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString());
  await disableMember(engine, ALICE);
  const out = await call(engine, 'get_page', { slug: 'notes/open' }, auth);
  expect(out).toEqual({ isError: true, text: expect.stringContaining('requester_scope_required') });
  return { code: JSON.parse(out.text).code };
});

parityTest('a rebound credential snapshot cannot read as its former member', {
  methods: ['readAccessTokenMemberGrant', 'readAccessMembers', 'writeCredentialBinding'],
}, async engine => {
  const auth = await staleAuth(engine);
  await engine.putPage('notes/alice', { type: 'note', title: 'Alice', compiled_truth: CANARY, timeline: '', frontmatter: { readable_by: [ALICE] } } as never, { sourceId: SOURCE });
  await bindCredential(engine, { kind: 'token', id: auth.principal.id }, { member: BOB });
  const out = await call(engine, 'get_page', { slug: 'notes/alice' }, auth);
  expect(out.isError).toBe(true);
  expect(out.text).toContain('requester_scope_required');
  expect(out.text).not.toContain(CANARY);
  return { hidden: !out.text.includes(CANARY) };
});

parityTest('a rebound credential snapshot cannot validate readers as its replacement member', {
  methods: ['readAccessTokenMemberGrant', 'readAccessMembers', 'writeCredentialBinding'],
}, async engine => {
  const auth = await staleAuth(engine);
  await ensureMember(engine, BOB);
  await bindCredential(engine, { kind: 'token', id: auth.principal.id }, { member: BOB });
  const out = await call(engine, 'put_page', { slug: 'notes/for-bob', content: '---\ntitle: Bob\nreadable_by: [bob-example]\n---\nBody.' }, auth);
  expect(out.text).toContain('member_mismatch');
  expect(out.text).toContain('The call claimed a member other than the one its credential is bound to, so nothing ran.');
  expect(out).toEqual({ isError: true, text: expect.not.stringContaining(BOB) });
  return { refused: out.isError };
});

parityTest('a rebind between dispatch identity and reader admission cannot name its replacement', {
  methods: ['readAccessMembers', 'writeCredentialBinding'],
}, async engine => {
  const auth = await staleAuth(engine);
  let rebound = false;
  const hooked = new Proxy(engine, { get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver);
    if (prop === Symbol.for('gbrain.served-connection') && value) return new Proxy(value, { get(connection, key) {
      const method = Reflect.get(connection, key);
      if (key !== 'request') return typeof method === 'function' ? method.bind(connection) : method;
      return async (...args: unknown[]) => {
        if (args[1] === OWNER_RUN_OPERATION && !rebound) { rebound = true; await bindCredential((servedOwnerOf(engine) as BrainEngine | undefined) ?? engine, { kind: 'token', id: auth.principal.id }, { member: BOB }); }
        return method.apply(connection, args);
      };
    } });
    if (prop !== 'readAccessMembers' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
    return async (...args: unknown[]) => {
      const result = await value.apply(target, args);
      if (!servedConnectionOf(engine) && !rebound && (args[0] as { id?: string })?.id === ALICE) { rebound = true; await bindCredential(engine, { kind: 'token', id: auth.principal.id }, { member: BOB }); }
      return result;
    };
  } }) as BrainEngine;
  await ensureMember(engine, BOB);
  const out = await call(hooked, 'put_page', { slug: 'notes/race', content: '---\ntitle: Race\nreadable_by: [bob-example]\n---\nBody.' }, auth);
  expect(rebound).toBe(true);
  expect(out.text).toContain('member_mismatch');
  expect(out.text).toContain('The call claimed a member other than the one its credential is bound to, so nothing ran.');
  expect(out).toEqual({ isError: true, text: expect.not.stringContaining(BOB) });
  return { refused: out.isError };
});

parityTest('a rebound labelled-only replacement cannot broaden a stale writer snapshot', {
  methods: ['readAccessTokenMemberGrant', 'readAccessMembers', 'writeCredentialBinding', 'setAccessMemberLabelledOnly'],
}, async engine => {
  const auth = await staleAuth(engine);
  await ensureMember(engine, BOB);
  await engine.setAccessMemberLabelledOnly(BOB, true);
  await bindCredential(engine, { kind: 'token', id: auth.principal.id }, { member: BOB });
  const out = await call(engine, 'put_page', { slug: 'notes/labelled-replacement', content: '---\ntitle: Replacement\nreadable_by: [bob-example]\n---\nBody.' }, auth);
  expect(out.text).toContain('member_mismatch');
  expect(out.text).toContain('The call claimed a member other than the one its credential is bound to, so nothing ran.');
  expect(out).toEqual({ isError: true, text: expect.not.stringContaining(BOB) });
  return { refused: out.isError };
});



/** One member per id per arm: the parity harness shares its engine across this file's cases. */
async function ensureMember(engine: BrainEngine, id: string) {
  try { await addMember(engine, id, {}); } catch (error) {
    if (!(error instanceof OperationError) || (error as { reason?: string }).reason !== 'exists') throw error;
  }
}
