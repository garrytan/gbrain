/**
 * The credential trust floor a member claim carries (multi-user trunk follow-up D; ruling EMBER-mu2-startD:1150-PST).
 *
 * 1. Protects: a claim built for a credential with `minTrust` carries it, one without carries none; the frame parser
 *    accepts a claim with a trust tier and refuses one whose floor names no tier (never read as no floor); the server
 *    raises a remote caller's fact-read floor to the claim's, keeps a stricter one the arguments name, and leaves a local
 *    caller's call and a member off the table unchanged; every member of the floor table is a read a remote caller reaches;
 *    the fact reads follow-up D floored keep their floors; a floor in an options argument the caller left out, or in a
 *    nested scope, is raised in place; a floored call whose required scope is missing, whose scope is not an object, or
 *    whose floor names no tier is refused, never run without the floor; under a credential floor a remote read the
 *    server cannot filter by it is refused before it runs, and a filtered read, a guarded read, a read with no memory
 *    text, a side write, a local call and a call with no floor run; every such refusal has one error shape, the same
 *    for a CLI and an MCP caller; a refused read reads nothing from the engine (the gate runs before every guard).
 * 2. Fails on: a claim that drops the credential's floor, a parser that reads a bad floor as none, a floor taken from
 *    the arguments alone, a dropped table entry or wrong path, a left-out options argument run unfloored, or a malformed
 *    floor argument run unfloored, a read the server cannot filter run under a floor, or a refusal whose shape differs
 *    by caller.
 * 3. Seam: none. Pure functions and the member table.
 */
import { describe, expect, test } from 'bun:test';
import { memberClaimOf, parseMemberClaim, withMemberClaim } from '../src/core/member-claim.ts';
import { credentialFloor, remoteTrustFloor, remoteTrustFloorGate, trustFloorRefusal, TRUST_FLOOR_MEMBERS } from '../src/core/rust-engine/served/remote-trust-floor.ts';
import { cliRenderContext, toAgentError } from '../src/core/agent-output.ts';
import { remoteMemberPolicy } from '../src/core/rust-engine/served/remote-member-policy.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { OWNER_IPC_REMOTE_READS } from '../src/core/rust-engine/owner-ipc/routes.ts';

const BASE = { clientId: 'client-a', sourceId: 'default', allowedSources: null };

describe('a member claim\'s trust floor', () => {
  test('a claim built for a credential with a floor carries it; one without carries none', () => {
    expect(memberClaimOf({ auth: { clientId: 'client-a', minTrust: 'agent_written' }, sourceId: 'default' })).toEqual({ ...BASE, minTrust: 'agent_written' });
    expect(memberClaimOf({ auth: { clientId: 'client-a', allowedSources: ['default', 'team'], minTrust: 'tool_observed' } }))
      .toEqual({ ...BASE, allowedSources: ['default', 'team'], minTrust: 'tool_observed' });
    const none = memberClaimOf({ auth: { clientId: 'client-a' }, sourceId: 'default' });
    expect({ claim: none, keys: Object.keys(none).sort() }).toEqual({ claim: BASE, keys: ['allowedSources', 'clientId', 'sourceId'] });
  });

  test('the frame parser accepts a trust tier and refuses a floor that names none', () => {
    expect(parseMemberClaim({ ...BASE, minTrust: 'agent_written' })).toEqual({ ...BASE, minTrust: 'agent_written' });
    expect(parseMemberClaim(BASE)).toEqual(BASE);
    expect([parseMemberClaim({ ...BASE, minTrust: 'nope' }), parseMemberClaim({ ...BASE, minTrust: null }), parseMemberClaim({ ...BASE, minTrust: 3 })])
      .toEqual([null, null, null]);
  });

  test('the server raises a remote fact read\'s floor to the claim\'s and keeps a stricter one', async () => {
    const seen: unknown[][] = [];
    const target = async (...args: unknown[]) => { seen.push(args); return null; };
    const pooled = remoteTrustFloor('listPooledFactRows', target, () => true);
    const relevance = remoteTrustFloor('listFactsForRelevance', target, () => true);
    const local = remoteTrustFloor('listPooledFactRows', target, () => false);
    const scope = { sourceId: 'default', worldOnly: true, excludePrivate: true };
    await withMemberClaim({ ...BASE, minTrust: 'agent_written' }, async () => {
      expect(credentialFloor()).toBe('agent_written');
      await pooled(scope, undefined, [1]);
      await pooled({ ...scope, minTrust: 'external_untrusted' }, undefined, [1]);
      await pooled({ ...scope, minTrust: 'user_confirmed' }, undefined, [1]);
      await relevance({ arm: 'keyword', scope, limit: 5 });
      await local(scope, undefined, [1]);
    });
    await withMemberClaim(BASE, () => pooled(scope, undefined, [1]));
    expect(seen.map(a => (a[0] as { minTrust?: unknown; scope?: { minTrust?: unknown } }).minTrust ?? (a[0] as { scope?: { minTrust?: unknown } }).scope?.minTrust ?? null))
      .toEqual(['agent_written', 'agent_written', 'user_confirmed', 'agent_written', null, null]);
    expect(remoteTrustFloor('getConfig', target, () => true)).toBe(target);
  });

  test('every member of the floor table is a read a remote caller reaches', () => {
    expect(TRUST_FLOOR_MEMBERS.filter(m => !OWNER_IPC_REMOTE_READS.has(m))).toEqual([]);
  });

  // The fact reads follow-up D floored keep their floors where they were (the whole table is pinned to the BrainEngine
  // types by test/rust-served-trust-floor-inventory.test.ts).
  const IN_FIRST = ['listPooledFactRows', 'listPoolEntityPairs', 'listPoolUnbackedKeys', 'listSlotRows', 'listCallOffCueFacts', 'readEntityNewestFacts'];
  const IN_SCOPE = ['listFactsForRelevance', 'listNearestFacts', 'countUncomparableFacts'];

  test('the fact reads follow-up D floored keep their floors where they were', async () => {
    const seen: Record<string, unknown> = {};
    await withMemberClaim({ ...BASE, minTrust: 'agent_written' }, async () => {
      for (const m of IN_FIRST) await remoteTrustFloor(m, async (...a) => { seen[m] = (a[0] as { minTrust?: unknown }).minTrust; }, () => true)({ sourceId: 'default' });
      for (const m of IN_SCOPE) await remoteTrustFloor(m, async (...a) => { seen[m] = (a[0] as { scope: { minTrust?: unknown } }).scope.minTrust; }, () => true)({ scope: { sourceId: 'default' } });
    });
    expect(seen).toEqual(Object.fromEntries([...IN_FIRST, ...IN_SCOPE].map(m => [m, 'agent_written'])));
  });

  test('a floor in an options argument the caller left out, or in a nested scope, is raised in place', async () => {
    const seen: Record<string, unknown[]> = {};
    const run = (m: string, ...args: unknown[]) => remoteTrustFloor(m, async (...a) => { seen[m] = a; }, () => true)(...args);
    await withMemberClaim({ ...BASE, minTrust: 'agent_written' }, async () => {
      await run('searchTitles', 'notes');
      await run('searchKeyword', 'term', null);
      await run('listTakes');
      await run('getTimeline', 'notes/a');
      await run('searchTakes', 'q', { limit: 3, eligibility: { suppressFlagged: true }, minTrust: 'user_confirmed' });
      await run('listFactsByEntity', 'default', 'people/a', { limit: 2 });
      await run('findPages', { patterns: [] });
      await run('listOwnerTierFacts', { ids: [1], floor: 'user_confirmed' });
    });
    expect(seen).toEqual({
      searchTitles: ['notes', { minTrust: 'agent_written' }],
      searchKeyword: ['term', { minTrust: 'agent_written' }],
      // A take read's floor is its eligibility floor; the engine does not read its `minTrust`, so it is left alone.
      listTakes: [{ eligibility: { floor: 'agent_written' } }],
      getTimeline: ['notes/a', { eligibility: { floor: 'agent_written' } }],
      searchTakes: ['q', { limit: 3, eligibility: { suppressFlagged: true, floor: 'agent_written' }, minTrust: 'user_confirmed' }],
      listFactsByEntity: ['default', 'people/a', { limit: 2, eligibility: { floor: 'agent_written' } }],
      findPages: [{ patterns: [], untrusted: { minTrust: 'agent_written' } }],
      listOwnerTierFacts: [{ ids: [1], floor: 'user_confirmed' }],
    });
  });

  test('a floored call whose floor argument is malformed is refused, never run without the floor', async () => {
    let ran = 0;
    const target = async () => { ran++; return null; };
    const codes: string[] = [];
    const tryCall = async (member: string, ...args: unknown[]) => {
      try { await remoteTrustFloor(member, target, () => true)(...args); codes.push('ran'); }
      catch (e) { codes.push(`${(e as { code?: string }).code}:${(e as { reason?: string }).reason}`); }
    };
    await withMemberClaim({ ...BASE, minTrust: 'agent_written' }, async () => {
      await tryCall('listPooledFactRows', undefined, undefined, [1]);
      await tryCall('listPooledFactRows', { sourceId: 'default', minTrust: 'nope' });
      await tryCall('listFactsForRelevance', { arm: 'keyword', limit: 5 });
      await tryCall('listFactsForRelevance', 'not-a-query');
      await tryCall('listNearestFacts', { scope: { sourceId: 'default', minTrust: 7 } });
      // An explicit null or empty floor names no trust tier either (no caller sends one; the wire keeps undefined apart).
      await tryCall('listPooledFactRows', { sourceId: 'default', minTrust: null });
      await tryCall('listPooledFactRows', { sourceId: 'default', minTrust: '' });
      await tryCall('listNearestFacts', { scope: { sourceId: 'default', minTrust: null } });
      await tryCall('listNearestFacts', { scope: { sourceId: 'default', minTrust: '' } });
      // A required scope left out, or a nested scope that is not an object, is refused too.
      await tryCall('matchSavedFacts', undefined);
      await tryCall('readLongPageSizes', ['notes/a'], undefined);
      await tryCall('getTimeline', 'notes/a', { eligibility: 'all' });
      await tryCall('searchKeyword', 'term', { minTrust: null });
      // An absent floor is the credential's.
      await tryCall('listPooledFactRows', { sourceId: 'default' });
    });
    // With no credential floor the wrapper leaves the call alone (the member keeps refusing what it refuses today).
    await withMemberClaim(BASE, () => tryCall('listPooledFactRows', undefined));
    const denied = 'permission_denied:read_out_of_scope';
    expect({ codes, ran }).toEqual({ codes: [...Array(13).fill(denied), 'ran', 'ran'], ran: 2 });
  });

  test('under a credential floor a remote read the server cannot filter is refused before it runs; the others run', async () => {
    let ran = 0;
    const target = async () => { ran++; return 'ran'; };
    const call = async (member: string, remote = true) => {
      try { return await remoteTrustFloorGate(member, target, () => remote)(); }
      catch (e) { return `${(e as { code?: string }).code}:${(e as { reason?: string }).reason}`; }
    };
    const denied = 'permission_denied:read_out_of_scope';
    const got = await withMemberClaim({ ...BASE, minTrust: 'agent_written' }, async () => ({
      getPage: await call('getPage'), getVersions: await call('getVersions'), getStats: await call('getStats'), listPages: await call('listPages'),
      searchKeyword: await call('searchKeyword'), readFactWrittenDates: await call('readFactWrittenDates'), getConfig: await call('getConfig'),
      sideWrite: await call('bumpPageRetrievals'), local: await call('getPage', false),
    }));
    const unfloored = await withMemberClaim(BASE, () => call('getPage'));
    expect({ got, unfloored, ran }).toEqual({
      got: { getPage: denied, getVersions: denied, getStats: denied, listPages: denied, searchKeyword: 'ran', readFactWrittenDates: 'ran', getConfig: 'ran', sideWrite: 'ran', local: 'ran' },
      unfloored: 'ran', ran: 6,
    });
  });

  test('every refusal under a credential floor has one shape, the same for a CLI and an MCP caller', () => {
    const shape = (e: unknown, transport: 'cli' | 'stdio' | 'http') => {
      const env = toAgentError(e, { transport, op: 'search', mutating: false, idempotent: true, outcome: 'failed', render: cliRenderContext() });
      return { code: env.code, reason: env.reason, message: env.message, suggestion: env.suggestion, why: env.why, detail: env.detail, class: env.class, retryable: env.retryable };
    };
    const refusal = trustFloorRefusal('getPage', 'the Rust engine refuses a floor');
    const expected = {
      code: 'permission_denied', reason: 'read_out_of_scope',
      message: 'getPage was refused under the credential\'s trust floor: the Rust engine refuses a floor, so nothing was read.',
      suggestion: 'A key with a trust floor reads only what the brain server can filter by that floor. Use a read that filters by it, or ask the brain owner to change the key\'s floor.',
      why: 'the Rust engine refuses a floor', detail: 'member=getPage via=served floor=credential read=nothing',
    };
    const cli = shape(refusal, 'cli');
    expect({ ...cli, class: undefined }).toEqual({ ...expected, class: undefined, retryable: false });
    expect([shape(refusal, 'stdio'), shape(refusal, 'http')]).toEqual([cli, cli]);
  });

  test('a refused read touches the engine not at all: the gate runs before every guard', async () => {
    const touched: string[] = [];
    const engine = new Proxy({}, { get: (_t, key) => { touched.push(String(key)); return async () => []; } });
    let ran = 0;
    const method = async () => { ran++; return null; };
    const outcome = await withRemoteCaller(true, () => withMemberClaim({ ...BASE, minTrust: 'agent_written' }, () =>
      remoteMemberPolicy(engine, 'getPage', method)('notes/a', {}).then(() => 'ran', (e: { code?: string }) => e.code)));
    const touchedRefused = touched.splice(0);
    const plain = await withRemoteCaller(true, () => withMemberClaim(BASE, () =>
      remoteMemberPolicy(engine, 'getPage', method)('notes/a', {}).then(() => 'ran', (e: { code?: string }) => e.code)));
    // The control: the same call with no floor runs, after the guard read the brain's policy from the engine.
    expect({ outcome, touchedRefused, plain, plainTouched: touched.length > 0, ran }).toEqual({ outcome: 'permission_denied', touchedRefused: [], plain: 'ran', plainTouched: true, ran: 1 });
  });
});
