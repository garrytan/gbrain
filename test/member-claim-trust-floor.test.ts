/**
 * The credential trust floor a member claim carries (multi-user trunk follow-up D; ruling EMBER-mu2-startD:1150-PST).
 *
 * 1. Protects: a claim built for a credential with `minTrust` carries it, one without carries none; the frame parser
 *    accepts a claim with a trust tier and refuses one whose floor names no tier (never read as no floor); the server
 *    raises a remote caller's fact-read floor to the claim's, keeps a stricter one the arguments name, and leaves a local
 *    caller's call and a member off the table unchanged; every member of the floor table is a read a remote caller reaches;
 *    the table is exactly the pinned members, each raised where its floor lives; a floored call whose floor argument is
 *    missing or names no tier is refused, never run without the floor.
 * 2. Fails on: a claim that drops the credential's floor, a parser that reads a bad floor as none, a floor taken from
 *    the arguments alone, a dropped table entry or wrong adapter, or a malformed floor argument run unfloored.
 * 3. Seam: none. Pure functions and the member table.
 */
import { describe, expect, test } from 'bun:test';
import { memberClaimOf, parseMemberClaim, withMemberClaim } from '../src/core/member-claim.ts';
import { credentialFloor, remoteTrustFloor, TRUST_FLOOR_MEMBERS } from '../src/core/rust-engine/served/remote-trust-floor.ts';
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
    expect(remoteTrustFloor('getPage', target, () => true)).toBe(target);
  });

  test('every member of the floor table is a read a remote caller reaches', () => {
    expect(TRUST_FLOOR_MEMBERS.filter(m => !OWNER_IPC_REMOTE_READS.has(m))).toEqual([]);
  });

  // The table is pinned member by member, with where each one's floor lives, so a dropped entry or a wrong adapter fails.
  const IN_FIRST = ['listPooledFactRows', 'listPoolEntityPairs', 'listPoolUnbackedKeys', 'listSlotRows', 'listCallOffCueFacts', 'readEntityNewestFacts'];
  const IN_SCOPE = ['listFactsForRelevance', 'listNearestFacts', 'countUncomparableFacts'];

  test('the floor table is exactly the pinned fact reads, each raised where its floor lives', async () => {
    expect([...TRUST_FLOOR_MEMBERS].sort()).toEqual([...IN_FIRST, ...IN_SCOPE].sort());
    const seen: Record<string, unknown> = {};
    await withMemberClaim({ ...BASE, minTrust: 'agent_written' }, async () => {
      for (const m of IN_FIRST) await remoteTrustFloor(m, async (...a) => { seen[m] = (a[0] as { minTrust?: unknown }).minTrust; }, () => true)({ sourceId: 'default' });
      for (const m of IN_SCOPE) await remoteTrustFloor(m, async (...a) => { seen[m] = (a[0] as { scope: { minTrust?: unknown } }).scope.minTrust; }, () => true)({ scope: { sourceId: 'default' } });
    });
    expect(seen).toEqual(Object.fromEntries([...IN_FIRST, ...IN_SCOPE].map(m => [m, 'agent_written'])));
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
      // An absent floor is the credential's.
      await tryCall('listPooledFactRows', { sourceId: 'default' });
    });
    // With no credential floor the wrapper leaves the call alone (the member keeps refusing what it refuses today).
    await withMemberClaim(BASE, () => tryCall('listPooledFactRows', undefined));
    const denied = 'permission_denied:read_out_of_scope';
    expect({ codes, ran }).toEqual({ codes: [denied, denied, denied, denied, denied, denied, denied, denied, denied, 'ran', 'ran'], ran: 2 });
  });
});
