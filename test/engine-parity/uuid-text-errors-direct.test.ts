/** Contract: every native UUID adapter reports PostgreSQL's populated 22P02 error. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const BAD = 'not-a-uuid';
const COLUMNS = { source_grant: 'scalar', source_id: 'default', federated_read: null, allowed_operations: null, takes_holders: null };
const WRITE = { columns: COLUMNS, scopes: null, permissions: {} };

function invalid(run: () => Promise<unknown>) {
  return run().then(
    () => ({ code: null, message: null }),
    error => ({ code: (error as { code?: unknown }).code, message: error instanceof Error ? error.message : String(error) }),
  );
}

parityTest('UUID-taking adapter callers preserve PostgreSQL invalid UUID fields', {
  methods: ['readAccessTokenMemberGrant', 'revokeAccessToken', 'readAccessTokenReceiptGrant', 'readActiveAccessTokenGrant', 'setAccessTokenReadSharedRevision', 'lockActiveAccessTokens', 'touchAccessTokenLastUsed', 'convertLegacyAccessTokenGrant', 'writeAccessTokenGrant', 'writeAccessTokenPrivateGrant', 'listLocalWriters', 'readIncompleteSyncReceipt', 'readOpenPassWork', 'readIncompleteSyncReceiptRows'],
}, async engine => {
  const receipt = { worktreeId: BAD, runId: 'fixture', superseded: [], ranges: [] };
  const outcomes = await Promise.all([
    invalid(() => engine.readAccessTokenMemberGrant(BAD)),
    invalid(() => engine.revokeAccessToken(BAD)),
    invalid(() => engine.readAccessTokenReceiptGrant(BAD)),
    invalid(() => engine.readActiveAccessTokenGrant(BAD, 'permissions')),
    invalid(() => engine.setAccessTokenReadSharedRevision(BAD, 1)),
    invalid(() => engine.lockActiveAccessTokens({ id: BAD })),
    invalid(() => engine.touchAccessTokenLastUsed(BAD, true)),
    invalid(() => engine.convertLegacyAccessTokenGrant(BAD, COLUMNS)),
    invalid(() => engine.writeAccessTokenGrant(BAD, WRITE)),
    invalid(() => engine.writeAccessTokenPrivateGrant(BAD, 'private_pages', 'none')),
    invalid(() => engine.listLocalWriters({ before: BAD, limit: 1 })),
    invalid(() => engine.readIncompleteSyncReceipt(receipt)),
    invalid(() => engine.readOpenPassWork({ worktreeId: BAD, selfRequestId: BAD, ownRecovery: false })),
    invalid(() => engine.readIncompleteSyncReceiptRows(receipt)),
  ]);
  for (const outcome of outcomes) {
    expect(outcome).toEqual({ code: '22P02', message: 'invalid input syntax for type uuid: "not-a-uuid"' });
  }
  return outcomes;
});
