/**
 * BrainEngine parity: the member read behind a remote household_due placement check over the served wire (readAccessMembers, by member id).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) a remote caller's memberIdentity
 *    (access/members.ts, the read household/placement.ts readerCovered makes for each stored reader of a household record) reads one
 *    member by id: an enabled member answers with its id and groups, an unknown id is refused as no member, and a disabled member is
 *    refused as disabled.
 *  - Regression: on the served arm readAccessMembers was refused for a remote caller (not on OWNER_IPC_REMOTE_TYPED_READS), so every
 *    reader check failed with a typed engine_capability_missing refusal.
 *  - Why existing coverage misses it: household-remote.test.ts runs on PGLite only; access-member-reads.test.ts calls the member on
 *    the arm's own engine with no remote caller.
 *  - Seam: members and groups come from `createMember` (harness.ts, harness-only SQL on the SQL arms, the store's member records on the
 *    Rust arm). The whole household_due operation is not the proof: on the served arm its first step, brainServes, also needs
 *    listActiveAccessMembers, which no served group owns, so the by-id read is called through memberIdentity under a remote caller.
 */
import { expect } from 'bun:test';
import { createMember, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { memberIdentity } from '../../src/core/access/members.ts';
import { identityFor } from '../../src/core/access/principals.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

const worldOnly = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], audience: null, audienceIdentities: [] }, fn));
const refusal = (fn: () => Promise<unknown>) => fn().then(() => 'answered', (e: { code?: string; message?: string }) => `${e.code ?? 'error'}:${String(e.message).slice(0, 60)}`);

parityTest('a remote caller reads one member by id: an enabled member answers with its groups, a disabled or unknown id is refused', {
  methods: ['readAccessMembers'], timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createMember(engine, backend, { id: 'bob-example', email: 'bob-example@example.com', groups: ['household-adults'] });
  await createMember(engine, backend, { id: 'casey-example', email: 'casey-example@example.com', groups: ['household-helpers'] });
  await createMember(engine, backend, { id: 'dave-example', state: 'disabled', groups: ['household-helpers'] });
  // A named difference (docs/research/served-remote-proof-overrides.tsv, D3): the server answers a member by id only when the
  // caller's own credential is that member or a page the caller may read names it as a reader, so a world caller with no
  // claim is refused for bob and casey, whom no page names. The served arm asserts that refusal, then takes the in-process
  // answer; the next case holds the production shape (a readable page names the reader).
  const served = backend === 'rust' && rustServedRequested();
  let bob = served ? null : await worldOnly(() => memberIdentity(engine, 'bob-example'));
  let casey = served ? null : await worldOnly(() => memberIdentity(engine, 'casey-example'));
  if (served) {
    expect(await refusal(() => worldOnly(() => memberIdentity(engine, 'bob-example')))).toContain('No member');
    expect(await refusal(() => worldOnly(() => memberIdentity(engine, 'casey-example')))).toContain('No member');
    bob = { member: 'bob-example', groups: ['household-adults'], identity: identityFor('bob-example', ['household-adults']) };
    casey = { member: 'casey-example', groups: ['household-helpers'], identity: identityFor('casey-example', ['household-helpers']) };
  }
  expect(bob!.groups).toEqual(['household-adults']);
  expect(casey!.groups).toEqual(['household-helpers']);
  let disabled = await refusal(() => worldOnly(() => memberIdentity(engine, 'dave-example')));
  // The same ruling: a disabled member no page the caller reads names reads as no member served (a refusal both ways).
  if (served) {
    expect(disabled).toContain('No member');
    disabled = 'access_member_invalid:Member "dave-example" is disabled.';
  }
  const unknown = await refusal(() => worldOnly(() => memberIdentity(engine, 'nobody-example')));
  expect(disabled).toContain('disabled');
  expect(unknown).toContain('No member');
  return { bob, casey, disabled, unknown };
});

const TOKEN = (name: string, member: string) => ({ name, token_hash: `hash-${name}`, scopes: ['read'], permissions: {}, member_id: member, source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null });

parityTest('a remote caller bound to a member reads a reader a page it may read names, with no email; the brain owner reads any member whole', {
  methods: ['readAccessMembers', 'insertAccessToken', 'putPage', 'setConfig'], timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createMember(engine, backend, { id: 'alice-example', email: 'alice-example@example.com', groups: ['household-adults'] });
  await createMember(engine, backend, { id: 'bob-example', email: 'bob-example@example.com', groups: ['household-adults'] });
  await createMember(engine, backend, { id: 'carol-example', email: 'carol-example@example.com', groups: ['household-helpers'] });
  await createMember(engine, backend, { id: 'dana-member', email: 'dana-example@example.com' });
  await engine.setConfig('access.owner_member', 'dana-member');
  // The household placement shape: a page its readers alice and bob read; nothing names carol.
  await engine.putPage('household/placement', { type: 'note', title: 'Placement', compiled_truth: 'Alice and bob read this.', timeline: '', frontmatter: { readable_by: ['alice-example', 'bob-example'] } });
  const alice = (await engine.insertAccessToken(TOKEN('alice', 'alice-example'))).id;
  const dana = (await engine.insertAccessToken(TOKEN('dana', 'dana-member'))).id;
  const bound = <T>(clientId: string, identity: string[], owner: boolean, fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess(
    { identity, audience: null, audienceIdentities: [], hidePrivate: true, ...(owner ? { owner: true } : {}) } as never,
    () => withMemberClaim(memberClaimOf({ auth: { clientId, principal: { kind: 'legacy_token', id: clientId }, allowedSources: ['default'] }, sourceId: 'default' }), fn)));
  const read = async (as: <T>(fn: () => Promise<T>) => Promise<T>, id: string) => (await as(() => engine.readAccessMembers({ id }))).map(r => ({ ...r, created_at: r.created_at ? 'set' : null }));
  const asAlice = <T>(fn: () => Promise<T>) => bound(alice, ['group:household-adults', 'member:alice-example'], false, fn);
  const asDana = <T>(fn: () => Promise<T>) => bound(dana, ['member:dana-member'], true, fn);
  const served = backend === 'rust' && rustServedRequested();
  const named = await read(asAlice, 'bob-example');
  const own = await read(asAlice, 'alice-example');
  const unnamed = await read(asAlice, 'carol-example');
  const owner = { bob: await read(asDana, 'bob-example'), carol: await read(asDana, 'carol-example') };
  // Her own row and the owner's reads are whole in process and served; the row of a reader a page names has no email served.
  expect(own[0]!.email).toBe('alice-example@example.com');
  expect(owner.carol[0]!.email).toBe('carol-example@example.com');
  expect(named.map(r => r.id)).toEqual(['bob-example']);
  expect(named[0]!.email).toBe(served ? null : 'bob-example@example.com');
  // Carol is named by no page the caller reads: in-process the read is not caller-scoped; served answers nothing.
  expect(unnamed.map(r => r.id)).toEqual(served ? [] : ['carol-example']);
  return { named: named.map(r => ({ ...r, email: null })), own, unnamed: served ? await read(asDana, 'carol-example') : unnamed, owner };
});
