/**
 * C1 F (ruling -18 F): `brainServes` (src/core/access/serves.ts) reads the enabled access members through the typed
 * `listActiveAccessMembers` member on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts), so a Rust brain answers "one or several people" instead of refusing.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: brainServes names the members neither disabled nor removed, by id, and decides `one`/`several` from
 *    config (access.serves, else access.serves_derived), with `since` set once the brain first served several people.
 *    It sends no `executeRaw`. On the SQL engines the member sends the exact statement brainServes sent before (frozen
 *    below as the 72b90fae27 literal, with its sha256), with no parameters, and its ids equal that raw statement's rows.
 *    On a one-person Rust brain implicit placement, the default-search choice of a new source and the doctor
 *    unscoped-token check give the one-person answer. A seeded Rust copy refuses the member: the seed copies no access
 *    members, so its list could read a several-people brain as a one-person brain.
 *  - Regression: on a Rust brain brainServes sent the statement through `executeRaw`, which the Rust engine never serves
 *    (engine_capability_missing, raw_sql). Every caller that swallowed the refusal took the fail-closed answer:
 *    withImplicitPlacement dropped the placement silently, a new source stayed out of default search on a personal
 *    brain, and the doctor check did not say "not applicable".
 *  - Why existing coverage misses it: write-misc-sql-pin pins the member's text on the SQL engines only; no case ran
 *    brainServes on the Rust arm, and the callers' tests run on PGLite.
 *  - Seam: the SQL capture wraps the SQL engine's own executor slot (`engineSql`) and is restored after the case; the
 *    seeded-copy case gives the adapter a store handle that answers a seed id. Everything else is real engines.
 *
 * Strict: a typed `engine_capability_missing` from any parity call fails the case. The several-people case names what
 * still refuses on Rust (whoCanRead's raw page read) as a limit.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { brainServes } from '../../src/core/access/serves.ts';
import { implicitPlacement } from '../../src/core/access/implicit-placement.ts';
import { newSourceJoinsDefaultSearch } from '../../src/core/source-default-search.ts';
import { unscopedMultiUserTokenEntry } from '../../src/commands/doctor/checks/unscoped-multi-user-token.ts';
import type { DoctorContext } from '../../src/commands/doctor/context.ts';
import * as accessIdentity from '../../src/core/rust-engine/store-members/access-identity.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

/** The statement brainServes sent through `engine.executeRaw` at 72b90fae27 (access/serves.ts:30). */
const LEGACY_SQL = 'SELECT id FROM access_members WHERE disabled_at IS NULL AND tombstoned_at IS NULL ORDER BY id';
const LEGACY_SQL_SHA256 = '0fca862e2d58f5f4b7f3b9f2c2d3561c997276a13a41a956e5203b6d68330e61';

const member = (id: string) => ({ id, displayName: id, email: `${id}@example.test`, kind: 'person' as const, groups: [], bindTokenId: null });
/** `since` is written at each arm's own clock; the cases compare its presence. */
const view = (v: Awaited<ReturnType<typeof brainServes>>) => ({ ...v, since: v.since === null ? null : 'set' });

/** Runs `fn` with every `executeRaw` statement sent through `engine` recorded; restores the slot after. */
async function rawSites<T>(engine: BrainEngine, fn: () => Promise<T>): Promise<{ value: T; sites: string[] }> {
  const raw = engine.executeRaw; const sites: string[] = [];
  engine.executeRaw = (async function (this: BrainEngine, ...args: unknown[]) { sites.push(String(args[0])); return raw.apply(this, args as never); }) as typeof raw;
  try { return { value: await fn(), sites }; } finally { engine.executeRaw = raw; }
}

const outcome = async (fn: () => Promise<unknown>) => fn().then(value => ({ value }), (error: unknown) => {
  const e = error as { code?: unknown; message?: unknown };
  return { code: e.code ?? null, message: String(e.message ?? error) };
});

test('the frozen statement is the 72b90fae27 literal', () => {
  expect(createHash('sha256').update(LEGACY_SQL).digest('hex')).toBe(LEGACY_SQL_SHA256);
});

parityTest('brainServes: enabled members by id, one then several, disabled and removed members left out, no executeRaw',
  { methods: ['listActiveAccessMembers', 'insertAccessMember', 'setAccessMemberDisabled', 'tombstoneAccessMember'] }, async engine => {
    // No executeRaw: the Rust arm refuses any raw statement (strict), and the SQL byte cases below count the raw sites.
    const empty = view(await brainServes(engine));
    await engine.insertAccessMember(member('zeta-member'));
    const one = view(await brainServes(engine));
    await engine.insertAccessMember(member('alpha-member'));
    const several = view(await brainServes(engine));
    await engine.insertAccessMember(member('beta-disabled'));
    await engine.insertAccessMember(member('gamma-removed'));
    await engine.setAccessMemberDisabled('beta-disabled', true);
    await engine.tombstoneAccessMember('gamma-removed');
    const filtered = view(await brainServes(engine));
    const value = { empty, one, several, filtered };
    expect(value).toEqual({
      empty: { serves: 'one', from: 'members', enabled_members: [], since: null },
      one: { serves: 'one', from: 'members', enabled_members: ['zeta-member'], since: null },
      several: { serves: 'several', from: 'members', enabled_members: ['alpha-member', 'zeta-member'], since: 'set' },
      filtered: { serves: 'several', from: 'members', enabled_members: ['alpha-member', 'zeta-member'], since: 'set' },
    });
    return value;
  });

parityTest('brainServes: an explicit access.serves wins over the member count', { methods: ['listActiveAccessMembers', 'insertAccessMember', 'setConfig'] }, async engine => {
  await engine.insertAccessMember(member('solo-member'));
  await engine.setConfig('access.serves', 'several');
  // `since` is left out here: the Rust store sets it only on a member write (RUST-SERVES-SINCE-1, pinned below).
  const { since: _s1, ...several } = await brainServes(engine);
  await engine.insertAccessMember(member('second-member'));
  await engine.setConfig('access.serves', 'one');
  const { since: _s2, ...one } = await brainServes(engine);
  expect(several).toEqual({ serves: 'several', from: 'config', enabled_members: ['solo-member'] });
  expect(one).toEqual({ serves: 'one', from: 'config', enabled_members: ['second-member', 'solo-member'] });
  return { several, one };
});

test('RUST-SERVES-SINCE-1 (named limit): an explicit access.serves several sets since on the SQL arms (config trigger), not on Rust', async () => {
  const since: Record<string, string | null> = {};
  for (const arm of arms()) {
    await resetArm(arm);
    await arm.engine.insertAccessMember(member('solo-member'));
    await arm.engine.setConfig('access.serves', 'several');
    since[arm.backend] = view(await brainServes(arm.engine)).since;
  }
  for (const backend of testBackends()) expect(since[backend]).toBe('set');
  // When the Rust store sets access.serves_since on a config write too, this pin flips and the case above can compare `since`.
  if ('rust' in since) expect(since.rust).toBeNull();
}, 60_000);

parityTest('one-person brain: implicit placement adds nothing and does not throw', { methods: ['listActiveAccessMembers', 'insertAccessMember'] }, async engine => {
  const before = await implicitPlacement(engine, 'default', 'notes/unplaced');
  await engine.insertAccessMember(member('owner-member'));
  const after = await implicitPlacement(engine, 'default', 'notes/unplaced');
  expect({ before, after }).toEqual({ before: null, after: null });
  return { before, after };
});

parityTest('one-person brain: a new source joins default search on a declared personal brain', { methods: ['listActiveAccessMembers', 'setConfig'] }, async engine => {
  await engine.setConfig('brain.audience', 'personal');
  const joins = await newSourceJoinsDefaultSearch(engine);
  await engine.setConfig('access.serves', 'several');
  const severalJoins = await newSourceJoinsDefaultSearch(engine);
  expect({ joins, severalJoins }).toEqual({ joins: true, severalJoins: false });
  return { joins, severalJoins };
});

parityTest('one-person brain: the doctor unscoped-token check says not applicable', { methods: ['listActiveAccessMembers', 'insertAccessMember'] }, async engine => {
  const run = async () => (await unscopedMultiUserTokenEntry.run({ engine, args: [] } as unknown as DoctorContext) as Array<{ name: string; status: string; message: string }>)
    .map(c => ({ name: c.name, status: c.status, message: c.message }));
  const empty = await run();
  await engine.insertAccessMember(member('owner-member'));
  const one = await run();
  expect(empty).toHaveLength(1);
  expect(empty[0]).toMatchObject({ name: 'unscoped_multi_user_token', status: 'ok' });
  expect(empty[0]!.message).toContain('Not applicable: this brain serves one person (0 enabled member(s))');
  expect(one[0]!.message).toContain('Not applicable: this brain serves one person (1 enabled member(s))');
  return { empty, one };
});

for (const backend of testBackends()) {
  test(`brainServes SQL ${backend}: the typed read sends the 72b90fae27 statement with no parameters, and its ids match the raw statement`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    for (const id of ['zeta-member', 'alpha-member', 'beta-disabled', 'gamma-removed']) await engine.insertAccessMember(member(id));
    await engine.setAccessMemberDisabled('beta-disabled', true);
    await engine.tombstoneAccessMember('gamma-removed');
    // Both SQL engines answer the member on `engineSql` (write-misc reads: PGLite unscoped, Postgres refuseWrites/refuseAborted over it).
    const slot = 'engineSql';
    const own = Object.getOwnPropertyDescriptor(engine, slot);
    const base = (engine as unknown as Record<string, unknown>)[slot] as Record<string, (...args: never[]) => unknown>;
    const seen: Array<{ sql: string; params: unknown }> = [];
    const wrapped = new Proxy(base, { get(target, key) {
      if (key === 'executeRaw') return (sql: string, ...rest: never[]) => { seen.push({ sql, params: rest[0] }); return target.executeRaw(sql as never, ...rest); };
      const v = Reflect.get(target, key); return typeof v === 'function' ? v.bind(target) : v;
    } });
    Object.defineProperty(engine, slot, { configurable: true, get: () => wrapped });
    let served: Awaited<ReturnType<typeof brainServes>>;
    let sites: string[];
    try {
      ({ value: served, sites } = await rawSites(engine, () => brainServes(engine)));
    } finally { if (own) Object.defineProperty(engine, slot, own); else delete (engine as unknown as Record<string, unknown>)[slot]; }
    expect(sites).toEqual([]);
    expect(seen.filter(s => s.sql.includes('access_members'))).toEqual([{ sql: LEGACY_SQL, params: undefined }]);
    const raw = await engine.executeRaw<{ id: string }>(LEGACY_SQL);
    expect(served.enabled_members).toEqual(raw.map(r => r.id));
    expect(served.enabled_members).toEqual(['alpha-member', 'zeta-member']);
  }, 60_000);
}

test('several-people brain: implicit placement names its readers on the SQL arms; on Rust whoCanRead still refuses (named limit)', async () => {
  const answers: Record<string, unknown> = {};
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    await engine.insertAccessMember(member('alpha-member'));
    await engine.insertAccessMember(member('zeta-member'));
    await engine.transaction(async tx => { await tx.putPage('notes/placed', { type: 'note', title: 'Placed', compiled_truth: 'Placed.', timeline: '' }); });
    expect((await brainServes(engine)).serves).toBe('several');
    answers[arm.backend] = await outcome(() => implicitPlacement(engine, 'default', 'notes/placed'));
  }
  for (const backend of testBackends()) expect(answers[backend]).toMatchObject({ value: { source_id: 'default', picked_by: 'seed_default' } });
  if (answers.rust) expect(answers.rust).toMatchObject({ code: 'engine_capability_missing' });
}, 120_000);

describe('the Rust adapter on a seeded copy', () => {
  /** A store handle that records every method the adapter reads; a seed id makes it a seeded copy. */
  const fakeBrain = (seedId: string | null, calls: string[]) => new Proxy({}, {
    get: (_t, prop) => typeof prop !== 'string' || prop === 'then' ? undefined : async () => {
      calls.push(prop);
      if (prop === 'storedSeedId') return seedId;
      return ['member-a'];
    },
  }) as never;
  test('a seeded copy refuses engine_capability_missing before the member read', async () => {
    const calls: string[] = [];
    const answer = await outcome(() => accessIdentity.listActiveAccessMembers(fakeBrain('seed-1', calls)));
    expect(answer).toMatchObject({ code: 'engine_capability_missing' });
    expect((answer as { message: string }).message).toContain('listActiveAccessMembers');
    expect(calls).toEqual(['storedSeedId']);
  });
  test('a native store reads the member list', async () => {
    const calls: string[] = [];
    expect(await accessIdentity.listActiveAccessMembers(fakeBrain(null, calls))).toEqual(['member-a']);
    expect(calls).toEqual(['storedSeedId', 'listActiveAccessMembers']);
  });
});
