import { expect, test } from 'bun:test';
import { remoteArgScope } from '../src/core/rust-engine/served/remote-arg-scope.ts';
import { withMemberClaim } from '../src/core/member-claim.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';

for (const member of ['readWriteRequest', 'listWriteRequestRows', 'readMemoryProposal']) {
  for (const revoke of ['never', 'before', 'during'] as const) test(`${member}: owner socket checks stdio registration ${revoke}`, async () => {
    let live = revoke !== 'before';
    let reads = 0;
    const engine = { getConfig: async () => null, readLocalWriterRow: async () => ({ lane: 'stdio', revoked_at: live ? null : 'revoked' }) };
    const plain = async () => { reads++; if (revoke === 'during') live = false; return member === 'listWriteRequestRows' ? [] : null; };
    const scoped = remoteArgScope(engine, member, plain, () => true, 'socket')!;
    const run = () => withCallerAccess({ identity: [], hidePrivate: true }, () => withMemberClaim({ clientId: 'local', sourceId: 'default', allowedSources: null }, () => scoped('local_stdio', 'registered-writer', 'default', {})));
    if (revoke === 'never') expect(await run()).toEqual(member === 'listWriteRequestRows' ? [] : null);
    else await expect(run()).rejects.toMatchObject({ code: 'permission_denied', reason: 'principal_not_caller' });
    expect(reads).toBe(revoke === 'before' ? 0 : 1);
  });
}
