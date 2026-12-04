/**
 * The credential trust floor a member claim carries (multi-user trunk follow-up D; ruling EMBER-mu2-startD:1150-PST).
 *
 * 1. Protects: a claim built for a credential with `minTrust` carries it, one without carries none; the frame parser
 *    accepts a claim with a trust tier and refuses one whose floor names no tier (never read as no floor); the server
 *    raises a remote caller's fact-read floor to the claim's, keeps a stricter one the arguments name, and leaves a local
 *    caller's call and a member off the table unchanged; every member of the floor table is a read a remote caller reaches.
 * 2. Fails on: a claim that drops the credential's floor, a parser that reads a bad floor as none, or a floor taken from
 *    the arguments alone.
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
});
