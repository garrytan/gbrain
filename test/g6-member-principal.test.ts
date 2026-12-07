import { expect, test } from 'bun:test';
import { memberClaimOf, parseMemberClaim, withMemberClaim } from '../src/core/member-claim.ts';
import { grantedSources, remoteArgScope } from '../src/core/rust-engine/served/remote-arg-scope.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';

test('a verified receipt principal survives the claim wire without using its token name', () => {
  const principal = { kind: 'legacy_token' as const, id: 'credential-id' };
  const claim = memberClaimOf({ auth: { clientId: 'local', principal, minTrust: 'operator_curated' }, sourceId: 'team' });
  const parsed = parseMemberClaim(JSON.parse(JSON.stringify(claim)));
  expect(parsed?.principal).toEqual(principal);
  expect(parsed?.minTrust).toBe('operator_curated');
});
test('an explicit empty source grant stays deny-all', () => {
  const claim = memberClaimOf({ auth: { clientId: 'alice-example', allowedSources: [] }, sourceId: 'default' });
  expect(claim.allowedSources).toEqual([]);
  expect(withMemberClaim(claim, () => [...grantedSources()!])).toEqual([]);
});
for (const name of ['local', 'other-credential-id']) test(`a token named ${name} never owns that named principal`, async () => {
  const claim = memberClaimOf({ auth: { clientId: name, principal: { kind: 'legacy_token', id: 'actual-credential-id' } } });
  const read = remoteArgScope({} as any, 'readWriteRequest', async () => ({ source_id: 'default' }), () => true, 'served')!;
  await expect(withCallerAccess({ identity: [], hidePrivate: true }, () => withMemberClaim(claim, () => read('legacy_token', name, 'request')))).rejects.toMatchObject({ code: 'permission_denied', reason: 'principal_not_caller' });
});

test('proposal and batch receipts cannot escape the source grant in the policy seam', async () => {
  const claim = memberClaimOf({ auth: { clientId: 'alice-example', principal: { kind: 'legacy_token', id: 'credential-id' }, allowedSources: ['team'] } });
  const rows = [{ source_id: 'default', slug: 'notes/hidden' }, { source_id: 'team', slug: 'notes/open' }];
  const execute = async () => {
    const proposal = remoteArgScope({} as any, 'readMemoryProposal', async () => rows[0], () => true, 'served')!;
    const batch = remoteArgScope({} as any, 'readWriteRequestsByRequestIds', async () => rows, () => true, 'served')!;
    expect(await proposal('legacy_token', 'credential-id', 'request')).toBeNull();
    expect(await batch('legacy_token', 'credential-id', ['request'])).toEqual([rows[1]]);
  };
  await withCallerAccess({ identity: [], hidePrivate: true }, () => withMemberClaim(claim, execute));
});

test('the receipt principal parser refuses malformed identities without weakening the trust floor', () => {
  const valid = { clientId: 'display-name', sourceId: 'default', allowedSources: [], minTrust: 'operator_curated' as const, principal: { kind: 'oauth_client' as const, id: 'verified-client' } };
  expect(parseMemberClaim(valid)).toEqual(valid);
  for (const principal of [null, { kind: 'other', id: 'verified-client' }, { kind: 'oauth_client', id: '' }, { kind: 'oauth_client', id: 'verified-client', extra: true }]) {
    expect(parseMemberClaim({ ...valid, principal })).toBeNull();
  }
});
