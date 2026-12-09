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
  methods: ['insertSource', 'insertAccessToken', 'readAccessTokenMemberGrant', 'revokeAccessToken', 'readAccessTokenReceiptGrant', 'readActiveAccessTokenGrant', 'setAccessTokenReadSharedRevision', 'lockActiveAccessTokens', 'touchAccessTokenLastUsed', 'convertLegacyAccessTokenGrant', 'writeAccessTokenGrant', 'writeAccessTokenPrivateGrant', 'listLocalWriters', 'readIncompleteSyncReceipt', 'readOpenPassWork', 'readIncompleteSyncReceiptRows'],
}, async engine => {
  await engine.insertSource({ id: 'uuid-error-source', name: 'UUID error source', local_path: null, config: {} });
  await engine.insertAccessToken({ name: 'uuid-error-token', token_hash: 'uuid-error-token', source_id: 'uuid-error-source', source_grant: 'scalar', permissions: {}, scopes: null, federated_read: null, allowed_operations: null, takes_holders: null });
  const receipt = { worktreeId: BAD, runId: 'fixture', superseded: [], ranges: [] };
  const runs = [
    () => engine.readAccessTokenMemberGrant(BAD),
    () => engine.revokeAccessToken(BAD),
    () => engine.readAccessTokenReceiptGrant(BAD),
    () => engine.readActiveAccessTokenGrant(BAD, 'permissions'),
    () => engine.setAccessTokenReadSharedRevision(BAD, 1),
    () => engine.lockActiveAccessTokens({ id: BAD }),
    () => engine.touchAccessTokenLastUsed(BAD, true),
    () => engine.convertLegacyAccessTokenGrant(BAD, COLUMNS),
    () => engine.writeAccessTokenGrant(BAD, WRITE),
    () => engine.writeAccessTokenPrivateGrant(BAD, 'private_pages', 'none'),
    () => engine.listLocalWriters({ before: BAD, limit: 1 }),
    () => engine.readIncompleteSyncReceipt(receipt),
    () => engine.readOpenPassWork({ worktreeId: BAD, selfRequestId: BAD, ownRecovery: false }),
    () => engine.readIncompleteSyncReceiptRows(receipt),
  ];
  const outcomes = [];
  for (const run of runs) outcomes.push(await invalid(run));
  for (const outcome of outcomes) {
    expect(outcome).toEqual({ code: '22P02', message: 'invalid input syntax for type uuid: "not-a-uuid"' });
  }
  return outcomes;
});
