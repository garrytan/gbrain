/**
 * BrainEngine parity: the folder-rule reads a remote caller's page policy rides on, over the served wire: whether a slug
 * sits under a folder rule or a pending prefix (isFolderRestricted) and the folder rules and coverage a reader set meets
 * (readFolderAccess), and whoami's shared check, whether anyone besides the owner holds access (hasNonOwnerAccessHolder).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller. On the served arm the call crosses owner IPC with the caller's access, so the brain server answers it.
 *  - Regression: a served answer that differs from the in-process one (a rule dropped, a restricted slug read as open, or
 *    a refusal) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: write-misc, import-path, access-policy and access-sort-order call these members on
 *    the arm's own engine, hasNonOwnerAccessHolder has no parity case (whoami-shared-owner-change scripts the engine),
 *    and no served case calls them with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Rules and pending prefixes are written with the harness's restrictFolder, and members with
 *    insertAccessMember and setAccessMemberDisabled, outside the remote caller; the reads run inside withRemoteCaller as
 *    the production callers call them.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { createMember, createSource, parityArms, restrictFolder } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example; privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

parityTest('a remote caller reads folder restriction and folder access as the in-process read does', {
  methods: ['putPage', 'isFolderRestricted', 'readFolderAccess', 'insertAccessMember', 'setAccessMemberDisabled', 'hasNonOwnerAccessHolder'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'work');
  await restrictFolder(engine, backend, 'work', 'private/', 'rule', { ruleId: 'rule-alice', readers: ['member:alice-example'] });
  await restrictFolder(engine, backend, 'work', 'team/', 'rule', { ruleId: 'rule-team', readers: ['member:alice-example', 'member:bob-example'] });
  await restrictFolder(engine, backend, 'default', 'held/', 'pending');
  await engine.putPage('private/diary', { type: 'note', title: 'Diary', compiled_truth: 'zqfolderprivate', timeline: '' }, { sourceId: 'work' });
  const read = async () => {
    const access = async (readers: string[]) => {
      const rows = await engine.readFolderAccess(readers);
      return {
        rules: rows.rules.map(r => ({ ...r, readable_by: [...(r.readable_by ?? [])].sort(byBytes) }))
          .sort((a, b) => byBytes(`${a.source_id}:${a.rule_id}`, `${b.source_id}:${b.rule_id}`)),
        coverage: rows.coverage.map(c => `${c.source_id}:${c.prefix}`).sort(byBytes),
      };
    };
    return {
      restricted: {
        underRule: await engine.isFolderRestricted('work', 'private/diary'),
        underTeamRule: await engine.isFolderRestricted('work', 'team/plan'),
        prefixOnly: await engine.isFolderRestricted('work', 'private'),
        sibling: await engine.isFolderRestricted('work', 'privateer/log'),
        pending: await engine.isFolderRestricted('default', 'held/note'),
        otherSource: await engine.isFolderRestricted('default', 'private/diary'),
        unknownSource: await engine.isFolderRestricted('no-such-source', 'private/diary'),
      },
      none: await access([]),
      alice: await access(['member:alice-example']),
      bob: await access(['member:bob-example']),
      stranger: await access(['member:carol-example']),
    };
  };
  const answer = { world: await asWorld(read), alice: await asAlice(read) };
  if (backend === 'rust' && rustServedRequested()) {
    // A named difference (docs/research/served-remote-proof-overrides.tsv, F reader pin): these two callers carry no member
    // claim (the world caller no identity, the second one a record the server does not trust), so the server reads the
    // readers they name as nobody's and answers no rule, with the unreadable-rulebook coverage row that covers everything.
    // The served arm asserts that, then takes the in-process answer; the next case holds the bound credential's reads.
    const closed = { rules: [], coverage: ['!unreadable:'] };
    const inProcess = (ids: Record<string, string[]>) => (readers: string) => ({
      rules: (ids[readers] ?? []).map(id => ({ source_id: 'work', rule_id: id, readable_by: id === 'rule-alice' ? ['member:alice-example'] : ['member:alice-example', 'member:bob-example'] })),
      coverage: ['default:held/'],
    });
    const open = inProcess({ none: [], alice: ['rule-alice', 'rule-team'], bob: ['rule-team'], stranger: [] });
    for (const who of ['world', 'alice'] as const) for (const readers of ['none', 'alice', 'bob', 'stranger'] as const) {
      expect(answer[who][readers]).toEqual(closed);
      answer[who][readers] = open(readers);
    }
  }
  expect(answer.world.restricted).toMatchObject({ underRule: true, underTeamRule: true, prefixOnly: false, sibling: false, otherSource: false, unknownSource: false });
  expect(answer.world.alice.rules.map(r => r.rule_id)).toEqual(['rule-alice', 'rule-team']);
  expect(answer.world.bob.rules.map(r => r.rule_id)).toEqual(['rule-team']);
  expect(answer.world.stranger.rules).toEqual([]);
  // whoami's shared check (access/serves.ts brainShared) as each member write lands; an empty owner counts every enabled member.
  const member = (id: string) => ({ id, displayName: null, email: null, kind: 'person' as const, groups: [], bindTokenId: null });
  const holders = async () => {
    const one = async () => ({ owner: await engine.hasNonOwnerAccessHolder('owner-example'), noOwner: await engine.hasNonOwnerAccessHolder('') });
    return { world: await asWorld(one), alice: await asAlice(one) };
  };
  const shared = { none: await holders() } as Record<string, Awaited<ReturnType<typeof holders>>>;
  await engine.insertAccessMember(member('owner-example'));
  shared.ownerOnly = await holders();
  await engine.insertAccessMember(member('alice-example'));
  shared.withAlice = await holders();
  await engine.setAccessMemberDisabled('alice-example', true);
  shared.aliceDisabled = await holders();
  expect(shared).toEqual(Object.fromEntries(Object.entries({
    none: { owner: false, noOwner: false }, ownerOnly: { owner: false, noOwner: true },
    withAlice: { owner: true, noOwner: true }, aliceDisabled: { owner: false, noOwner: true },
  }).map(([k, v]) => [k, { world: v, alice: v }])));
  return { ...answer, shared };
});

const TOKEN = (name: string, member: string) => ({ name, token_hash: `hash-${name}`, scopes: ['read'], permissions: {}, member_id: member, source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null });

parityTest('a remote caller bound to a member reads the folder rules its own identity meets; the brain owner reads them as in process', {
  methods: ['readFolderAccess', 'insertAccessToken', 'setConfig'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'work');
  await createMember(engine, backend, { id: 'alice-example', groups: ['team-a'] });
  await createMember(engine, backend, { id: 'bob-example' });
  await createMember(engine, backend, { id: 'dana-member' });
  await engine.setConfig('access.owner_member', 'dana-member');
  await restrictFolder(engine, backend, 'work', 'private/', 'rule', { ruleId: 'rule-alice', readers: ['member:alice-example'] });
  await restrictFolder(engine, backend, 'work', 'team/', 'rule', { ruleId: 'rule-team', readers: ['member:alice-example', 'member:bob-example'] });
  await restrictFolder(engine, backend, 'default', 'held/', 'pending');
  const alice = (await engine.insertAccessToken(TOKEN('alice', 'alice-example'))).id;
  const dana = (await engine.insertAccessToken(TOKEN('dana', 'dana-member'))).id;
  const bound = <T>(clientId: string, identity: string[], owner: boolean, fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess(
    { identity, audience: null, audienceIdentities: [], hidePrivate: true, ...(owner ? { owner: true } : {}) } as never,
    () => withMemberClaim(memberClaimOf({ auth: { clientId, principal: { kind: 'legacy_token', id: clientId }, allowedSources: ['default', 'work'] }, sourceId: 'default' }), fn)));
  const access = async (as: <T>(fn: () => Promise<T>) => Promise<T>, readers: string[]) => {
    const rows = await as(() => engine.readFolderAccess(readers));
    return {
      rules: rows.rules.map(r => ({ ...r, readable_by: [...(r.readable_by ?? [])].sort(byBytes) })).sort((a, b) => byBytes(`${a.source_id}:${a.rule_id}`, `${b.source_id}:${b.rule_id}`)),
      coverage: rows.coverage.map(c => `${c.source_id}:${c.prefix}`).sort(byBytes),
    };
  };
  const asAliceBound = <T>(fn: () => Promise<T>) => bound(alice, ['group:team-a', 'member:alice-example'], false, fn);
  const asDana = <T>(fn: () => Promise<T>) => bound(dana, ['member:dana-member'], true, fn);
  const served = backend === 'rust' && rustServedRequested();
  // Alice's own credential reads the rules her identity meets: the same rules in process and served. A rule shows every
  // reader it names in process; served shows only the readers the caller holds (a named difference, F reader pin).
  const own = await access(asAliceBound, ['group:team-a', 'member:alice-example']);
  expect(own.rules.map(r => r.rule_id)).toEqual(['rule-alice', 'rule-team']);
  expect(own.rules.find(r => r.rule_id === 'rule-team')!.readable_by).toEqual(served ? ['member:alice-example'] : ['member:alice-example', 'member:bob-example']);
  // The readers the client names are the caller's own: another member's id is no reader of hers served; in process it is.
  const other = await access(asAliceBound, ['member:bob-example']);
  expect(other.rules.map(r => r.rule_id)).toEqual(served ? [] : ['rule-team']);
  // The brain owner's credential reads any readers' rules, whole, as in process.
  const owner = { alice: await access(asDana, ['member:alice-example']), bob: await access(asDana, ['member:bob-example']), none: await access(asDana, []) };
  expect(owner.alice.rules.map(r => r.rule_id)).toEqual(['rule-alice', 'rule-team']);
  expect(owner.bob.rules.map(r => r.rule_id)).toEqual(['rule-team']);
  return {
    own: { ruleIds: own.rules.map(r => r.rule_id), coverage: own.coverage },
    other: served ? await access(asDana, ['member:bob-example']) : other,
    owner,
  };
});
