/**
 * BrainEngine parity — the access-control identity reads a remote caller is resolved through
 * (src/core/access/caller.ts, actor.ts, labelled-only.ts, members.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the live member a credential, the stdio config or a member id names (enabled and not removed, groups
 *    in byte order), the may_act_for list that bounds an asserted audience (revoked and deleted credentials answer
 *    nothing), the audience principals a shared agent asserts (enabled members, existing groups), the labelled-only
 *    flag (removed members keep it), the member rows the access CLI lists, the enabled member a trusted system's
 *    link names, and the applied folder rules with the prefixes that read as nobody, answer the same on every engine
 *    arm. A caller is resolved on every request, so a revoked credential, a disabled or removed member takes effect
 *    at once.
 *  - Regression: an engine that reads a revoked token as live, a disabled member as enabled, an unknown audience
 *    member as known, or drops a folder rule lets a caller read what the brain's policy hides.
 *  - Why existing coverage misses it: these statements ran through `executeRaw`, which the parity cases cannot call
 *    (D18), so no case compared them across engines.
 *  - Seam: none in the cases. Typed methods only (no executeRaw: D18); the fixtures no typed member writes (a
 *    labelled-only grant, a member link, a folder rule) go through the store on the Rust arm and one INSERT each on
 *    the SQL arms. Timestamps are normalized to their presence (a fresh brain per arm writes them at its own
 *    clock); every list is sorted in the case, because the SQL statements set no row order and the callers read sets.
 */
import { expect } from 'bun:test';
import { createSource, parityArms, restrictFolder } from './harness.ts';
import type { AccessMemberRow } from '../../src/core/engine-sql/access-control.ts';
import { labelledOnlyFor } from '../../src/core/access/labelled-only.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';

const { parityTest } = parityArms(testBackends());

const SPEC = { id: 'fixture-member', displayName: 'Fixture', email: 'fixture@example.test', kind: 'person' as const, groups: ['fixture-z', 'fixture-a'], bindTokenId: null };
const OTHER = { id: 'other-member', displayName: 'Other', email: 'other@example.test', kind: 'person' as const, groups: [], bindTokenId: null };

/** A fixture no typed member writes: the labelled-only grant. */
async function setLabelledOnly(engine: BrainEngine, backend: string, id: string, labelled: boolean): Promise<void> {
  if (backend === 'rust') await (engine as unknown as RustEngine).openStore('setAccessMemberLabelledOnly').brain.setAccessMemberLabelledOnly(id, labelled);
  else await engine.executeRaw('UPDATE access_members SET labelled_only = $2 WHERE id = $1', [id, labelled]);
}

/** A fixture no typed member writes: a trusted system's member link. */
async function insertLink(engine: BrainEngine, backend: string, system: string, externalId: string, memberId: string): Promise<void> {
  if (backend === 'rust') await (engine as unknown as RustEngine).openStore('insertAccessMemberLink').brain.insertAccessMemberLink(system, externalId, memberId);
  else await engine.executeRaw('INSERT INTO access_member_links (system, external_id, member_id) VALUES ($1, $2, $3)', [system, externalId, memberId]);
}

async function insertToken(engine: BrainEngine, name: string, memberId: string | null, mayActFor: string[] | null): Promise<string> {
  const { id } = await engine.insertAccessToken({
    name, token_hash: `hash-${name}`, scopes: null, permissions: {}, source_grant: null, source_id: null,
    federated_read: null, allowed_operations: null, takes_holders: null, member_id: memberId, may_act_for: mayActFor,
  });
  return id;
}

parityTest('readLiveMember names the live member a credential, the config or an id points at', { methods: ['readLiveMember', 'insertAccessMember', 'insertAccessToken', 'insertOauthClient', 'revokeAccessToken', 'softDeleteOauthClient', 'writeCredentialBinding', 'setAccessMemberDisabled', 'setConfig'] }, async engine => {
  await engine.insertAccessMember(SPEC);
  await engine.insertAccessMember(OTHER);
  await engine.setAccessMemberDisabled('other-member', true);
  const token = await insertToken(engine, 'fixture-token', 'fixture-member', null);
  const revoked = await insertToken(engine, 'fixture-revoked', 'fixture-member', null);
  await engine.revokeAccessToken(revoked);
  const unbound = await insertToken(engine, 'fixture-unbound', null, null);
  await engine.insertOauthClient({ client_id: 'fixture-client', client_name: 'Fixture' });
  await engine.insertOauthClient({ client_id: 'fixture-gone-client', client_name: 'Gone' });
  // Both clients are bound to the member first: a deleted client that names a member must read as no client at all.
  await engine.writeCredentialBinding({ kind: 'client', id: 'fixture-client' }, { member: 'fixture-member', mayActFor: null, attestActor: null, attestOps: null, attestSources: null, attestRead: null });
  await engine.writeCredentialBinding({ kind: 'client', id: 'fixture-gone-client' }, { member: 'fixture-member', mayActFor: null, attestActor: null, attestOps: null, attestSources: null, attestRead: null });
  await engine.softDeleteOauthClient('fixture-gone-client');
  const live = { id: 'fixture-member', groups: ['fixture-a', 'fixture-z'] };
  const answer = {
    byId: await engine.readLiveMember('member', 'fixture-member'),
    disabled: await engine.readLiveMember('member', 'other-member'),
    unknown: await engine.readLiveMember('member', 'nobody-member'),
    token: await engine.readLiveMember('legacy_token', token),
    tokenRevoked: await engine.readLiveMember('legacy_token', revoked),
    tokenUnbound: await engine.readLiveMember('legacy_token', unbound),
    tokenUnknown: await engine.readLiveMember('legacy_token', 'no-such-token'),
    client: await engine.readLiveMember('oauth_client', 'fixture-client'),
    clientDeleted: await engine.readLiveMember('oauth_client', 'fixture-gone-client'),
  };
  expect(answer).toEqual({
    byId: live, disabled: null, unknown: null,
    token: live, tokenRevoked: null, tokenUnbound: null, tokenUnknown: null,
    client: live, clientDeleted: null,
  });
  // The stdio config read trims its value (edgeTrimSql); an unset key names no member.
  await engine.setConfig('mcp.stdio_member', ' fixture-member ');
  const viaConfig = {
    named: await engine.readLiveMember('stdio_config', 'mcp.stdio_member'),
    unset: await engine.readLiveMember('stdio_config', 'mcp.stdio_may_act_for'),
  };
  expect(viaConfig).toEqual({ named: live, unset: null });
  return { answer, viaConfig };
});

parityTest('readMayActFor answers a live credential list and the stdio config text', { methods: ['readMayActFor', 'insertAccessMember', 'insertAccessToken', 'insertOauthClient', 'revokeAccessToken', 'softDeleteOauthClient', 'writeCredentialBinding', 'setConfig'] }, async engine => {
  await engine.insertAccessMember(SPEC);
  const token = await insertToken(engine, 'fixture-token', 'fixture-member', ['member:fixture-member']);
  const revoked = await insertToken(engine, 'fixture-revoked', 'fixture-member', ['member:fixture-member']);
  const empty = await insertToken(engine, 'fixture-empty', 'fixture-member', null);
  await engine.revokeAccessToken(revoked);
  await engine.insertOauthClient({ client_id: 'fixture-client', client_name: 'Fixture' });
  await engine.insertOauthClient({ client_id: 'fixture-gone-client', client_name: 'Gone' });
  await engine.writeCredentialBinding({ kind: 'client', id: 'fixture-client' }, { member: 'fixture-member', mayActFor: ['member:other-member'], attestActor: null, attestOps: null, attestSources: null, attestRead: null });
  // The gone client carries its own may_act_for before the soft delete, so a read that ignores the deletion answers with it.
  await engine.writeCredentialBinding({ kind: 'client', id: 'fixture-gone-client' }, { member: 'fixture-member', mayActFor: ['member:gone-list'], attestActor: null, attestOps: null, attestSources: null, attestRead: null });
  await engine.softDeleteOauthClient('fixture-gone-client');
  await engine.setConfig('mcp.stdio_may_act_for', 'member:fixture-member,member:other-member');
  const answer = {
    token: await engine.readMayActFor('legacy_token', token),
    tokenRevoked: await engine.readMayActFor('legacy_token', revoked),
    tokenNoList: await engine.readMayActFor('legacy_token', empty),
    client: await engine.readMayActFor('oauth_client', 'fixture-client'),
    clientDeleted: await engine.readMayActFor('oauth_client', 'fixture-gone-client'),
    config: await engine.readMayActFor('stdio_config', 'mcp.stdio_may_act_for'),
    configUnset: await engine.readMayActFor('stdio_config', 'mcp.stdio_member'),
  };
  expect(answer).toEqual({
    token: ['member:fixture-member'], tokenRevoked: null, tokenNoList: null,
    client: ['member:other-member'], clientDeleted: null, // and never member:gone-list
    config: 'member:fixture-member,member:other-member', configUnset: null,
  });
  return answer;
});

parityTest('readAudiencePrincipals names the enabled members and the existing groups', { methods: ['readAudiencePrincipals', 'insertAccessMember', 'setAccessMemberDisabled', 'tombstoneAccessMember'] }, async engine => {
  await engine.insertAccessMember(SPEC);
  await engine.insertAccessMember(OTHER);
  await engine.insertAccessMember({ ...OTHER, id: 'gone-member', email: 'gone@example.test', groups: [] });
  await engine.insertAccessMember({ ...OTHER, id: 'unrequested-group-holder', email: 'unrequested@example.test', groups: ['fixture-unrequested'] });
  await engine.setAccessMemberDisabled('other-member', true);
  await engine.tombstoneAccessMember('gone-member');
  const empty = await engine.readAudiencePrincipals([], []);
  const answer = await engine.readAudiencePrincipals(['fixture-member', 'other-member', 'gone-member', 'nobody-member'], ['fixture-a', 'fixture-z', 'no-such-group']);
  // The SQL sets no row order for the outer lists (the caller reads both as sets); each member's groups are SQL-ordered.
  const sorted = { members: [...answer.members].sort((a, b) => (a.id < b.id ? -1 : 1)).map(m => ({ id: m.id, groups: m.groups })), groups: [...answer.groups].sort() };
  expect(empty).toEqual({ members: [], groups: [] });
  // The group that exists but was not requested reads as no group at all.
  expect(sorted).toEqual({ members: [{ id: 'fixture-member', groups: ['fixture-a', 'fixture-z'] }], groups: ['fixture-a', 'fixture-z'] });
  expect(answer.groups).not.toContain('fixture-unrequested');
  return { empty, sorted };
});

parityTest('hasLabelledOnlyMember counts disabled and removed members and stays once set', { methods: ['hasLabelledOnlyMember', 'insertAccessMember', 'setAccessMemberDisabled', 'tombstoneAccessMember'] }, async (engine, backend) => {
  const before = await engine.hasLabelledOnlyMember();
  expect(before).toBe(false);
  await engine.insertAccessMember(SPEC);
  const stillNone = await engine.hasLabelledOnlyMember();
  expect(stillNone).toBe(false);
  await setLabelledOnly(engine, backend, 'fixture-member', true);
  expect(await engine.hasLabelledOnlyMember()).toBe(true);
  await engine.setAccessMemberDisabled('fixture-member', true);
  expect(await engine.hasLabelledOnlyMember()).toBe(true);
  await engine.tombstoneAccessMember('fixture-member');
  const afterRemoval = await engine.hasLabelledOnlyMember();
  expect(afterRemoval).toBe(true);
  return { before, stillNone, afterRemoval };
});

parityTest('readAccessMembers lists by id, by declared email, and all, removed ones only when asked', { methods: ['readAccessMembers', 'insertAccessMember', 'setAccessMemberDisabled', 'tombstoneAccessMember'] }, async engine => {
  await engine.insertAccessMember(SPEC);
  await engine.insertAccessMember(OTHER);
  await engine.setAccessMemberDisabled('other-member', true);
  await engine.insertAccessMember({ ...OTHER, id: 'removed-member', email: 'removed@example.test', groups: [] });
  await engine.tombstoneAccessMember('removed-member');
  // The whole row, compared in the SQL's own order (`by_id` one row, the others by id): every field, and timestamps
  // that are real Dates (the store speaks ISO text, the adapter revives them).
  const view = (rows: ReadonlyArray<AccessMemberRow>) => rows.map((row): Record<string, unknown> => {
    const r = row as unknown as Record<string, unknown>;
    for (const at of ['disabled_at', 'tombstoned_at', 'created_at']) {
      if (r[at] != null) expect(r[at]).toBeInstanceOf(Date);
    }
    const { disabled_at, tombstoned_at, created_at, ...rest } = r;
    return { ...rest, disabled_at: disabled_at != null, tombstoned_at: tombstoned_at != null, created_at: created_at != null };
  });
  const answer = {
    byId: view(await engine.readAccessMembers({ id: 'fixture-member' })),
    byEmail: view(await engine.readAccessMembers({ email: 'other@example.test' })),
    byEmailNone: view(await engine.readAccessMembers({ email: 'none@example.test' })),
    live: view(await engine.readAccessMembers({ includeRemoved: false })),
    all: view(await engine.readAccessMembers({ includeRemoved: true })),
  };
  const memberRow = { id: 'fixture-member', display_name: 'Fixture', email: 'fixture@example.test', kind: 'person', labelled_only: false, groups: ['fixture-a', 'fixture-z'], disabled_at: false, tombstoned_at: false, created_at: true };
  const otherRow = { id: 'other-member', display_name: 'Other', email: 'other@example.test', kind: 'person', labelled_only: false, groups: [], disabled_at: true, tombstoned_at: false, created_at: true };
  // The tombstone clears the member's email and keeps its disable time (the remove transaction's own writes).
  const removedRow = { id: 'removed-member', display_name: 'Other', email: null, kind: 'person', labelled_only: false, groups: [], disabled_at: true, tombstoned_at: true, created_at: true };
  expect(answer.byId).toEqual([memberRow]);
  expect(answer.byEmail).toEqual([otherRow]);
  expect(answer.byEmailNone).toEqual([]);
  expect(answer.live).toEqual([memberRow, otherRow]);
  expect(answer.all).toEqual([memberRow, otherRow, removedRow]);
  return { byId: answer.byId, byEmail: answer.byEmail, byEmailNone: answer.byEmailNone, live: answer.live, all: answer.all };
});

parityTest('readLinkedMember names the enabled member a trusted system link points at', { methods: ['readLinkedMember', 'insertAccessMember', 'setAccessMemberDisabled'] }, async (engine, backend) => {
  await engine.insertAccessMember(SPEC);
  await engine.insertAccessMember(OTHER);
  await engine.setAccessMemberDisabled('other-member', true);
  await insertLink(engine, backend, 'fixture-system', 'ext-1', 'fixture-member');
  await insertLink(engine, backend, 'fixture-system', 'ext-2', 'other-member');
  const answer = {
    live: await engine.readLinkedMember('fixture-system', 'ext-1'),
    disabled: await engine.readLinkedMember('fixture-system', 'ext-2'),
    unknown: await engine.readLinkedMember('fixture-system', 'ext-none'),
    otherSystem: await engine.readLinkedMember('other-system', 'ext-1'),
  };
  expect(answer).toEqual({
    live: { id: 'fixture-member', groups: ['fixture-a', 'fixture-z'] },
    disabled: null, unknown: null, otherSystem: null,
  });
  return answer;
});

parityTest('the labelled-only test keeps counting a removed member, and the owner is exempt', { methods: ['insertAccessMember', 'tombstoneAccessMember', 'setConfig'] }, async (engine, backend) => {
  await engine.insertAccessMember(SPEC);
  await setLabelledOnly(engine, backend, 'fixture-member', true);
  // The owner's own member never carries the grant, whatever its row says.
  await engine.setConfig('access.owner_member', 'fixture-member');
  expect(await labelledOnlyFor(engine, [['member:fixture-member']])).toBe(false);
  await engine.setConfig('access.owner_member', 'other-owner');
  expect(await labelledOnlyFor(engine, [['member:fixture-member']])).toBe(true);
  // A removed member keeps its grant: the flag narrows forever, and the read still says yes.
  await engine.tombstoneAccessMember('fixture-member');
  const afterRemoval = await labelledOnlyFor(engine, [['member:fixture-member']]);
  expect(afterRemoval).toBe(true);
  // An identity without a member is never labelled-only.
  expect(await labelledOnlyFor(engine, [[]])).toBe(false);
  return { afterRemoval };
});

parityTest('readFolderAccess lists the rules the readers meet and every prefix that reads as nobody', { methods: ['readFolderAccess', 'insertAccessMember'] }, async (engine, backend) => {
  await engine.insertAccessMember(SPEC);
  await createSource(engine, backend, 'other-source');
  const putRule = async (sourceId: string, ruleId: string, readers: string[]) => {
    if (backend === 'rust') {
      const brain = (engine as unknown as RustEngine).openStore('putAccessRule').brain;
      await brain.putAccessPolicyState(sourceId);
      await brain.putAccessRule({ source_id: sourceId, rule_id: ruleId, prefix: `${ruleId}/`, readable_by: readers, revision: 1 });
    } else {
      await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
      await engine.executeRaw(`INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, $2, $3, $4::text[], 1)`, [sourceId, ruleId, `${ruleId}/`, readers]);
    }
  };
  await putRule('default', 'fixture-rule', ['member:fixture-member', 'group:fixture-a']);
  await putRule('default', 'other-rule', ['member:nobody-member']);
  await putRule('other-source', 'cross-rule', ['group:fixture-z']);
  // A pending prefix reads as nobody: the coverage lists it under its source, whatever the readers.
  await restrictFolder(engine, backend, 'default', 'pending/', 'pending');
  const read = await engine.readFolderAccess(['member:fixture-member', 'group:fixture-z']);
  const rules = [...read.rules].sort((a, b) => (`${a.source_id}:${a.rule_id}` < `${b.source_id}:${b.rule_id}` ? -1 : 1));
  expect(rules).toEqual([
    { source_id: 'default', rule_id: 'fixture-rule', readable_by: ['member:fixture-member', 'group:fixture-a'] },
    { source_id: 'other-source', rule_id: 'cross-rule', readable_by: ['group:fixture-z'] },
  ]);
  expect(read.coverage).toEqual([{ source_id: 'default', prefix: 'pending/' }]);
  const none = await engine.readFolderAccess([]);
  expect(none.rules).toEqual([]);
  expect(none.coverage).toEqual([{ source_id: 'default', prefix: 'pending/' }]);
  const otherReaders = await engine.readFolderAccess(['member:nobody-member']);
  expect(otherReaders.rules.map(r => `${r.source_id}:${r.rule_id}`)).toEqual(['default:other-rule']);
  return { rules, coverage: read.coverage, noneCoverage: none.coverage, otherReaders: otherReaders.rules };
});
