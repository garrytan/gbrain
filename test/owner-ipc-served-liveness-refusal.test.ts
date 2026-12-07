import { expect, test } from 'bun:test';
import { ownerRemoteRefusal } from '../src/core/rust-engine/owner-ipc/remote-check.ts';

test('served-wire callers cannot use either owner-socket receipt liveness read', () => {
  const engine = { openStoreIfOpen: () => ({ multiuser: true }) };
  for (const member of ['readCredentialMemberId', 'readLiveMember']) {
    const frame = { t: 'call', remote: true, member, args: [] };
    const refusal = ownerRemoteRefusal(engine, frame, member, true, true);
    expect(refusal).toMatchObject({ code: 'engine_capability_missing' });
    expect(ownerRemoteRefusal(engine, frame, member, true, false)).toBeNull();
  }
});
