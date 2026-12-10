/**
 * Receipt reads and cancels refuse a credential whose member was disabled after it was verified.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote get_write_request, list_write_requests or cancel_write_request over http from a legacy token or
 *    an OAuth client whose member was disabled after the verifier issued its snapshot refuses permission_denied with
 *    reason member_mismatch before any receipt lookup — the same answer every engine gives a stale or disabled member
 *    binding, so an empty list or an unknown id never hides a stale caller. The specific "disabled or removed" message
 *    stays on the trusted local lane, which never carried a remote claim (receiptAccess's own member check).
 *  - Regression: receiptAccess (ops/persistence.ts) also checked member liveness inside each credential branch and threw
 *    the generic "This writer grant does not include the requested receipt operation." there, so the member refusal after
 *    the branches was unreachable and the liveness read ran twice.
 *  - Why existing coverage misses it: the receipt tests pin the code (permission_denied), never the message.
 *  - Seam: none. PGLite, the MCP dispatcher, the token mint and the member store.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { addMember, bindCredential, disableMember } from '../src/core/access/members.ts';

const MEMBER_REFUSAL = {
  code: 'permission_denied',
  message: 'The call claimed a member other than the one its credential is bound to, so nothing ran.',
};

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine?.disconnect(); });

type Kind = 'token' | 'client';

/** A credential of `kind` with read and write on `default`, bound to a member that is then disabled. */
async function disabledCredential(kind: Kind) {
  const member = `${kind}-receipt-example`;
  await addMember(engine, member, { name: `Receipt ${kind}` });
  let id: string;
  if (kind === 'token') {
    id = (await mintLegacyToken(engine, { name: `receipt-${kind}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] })).id;
  } else {
    id = 'receipt-client';
    await engine.insertOauthClient({ client_id: id, client_name: id, scope: 'read write', source_id: 'default' } as never);
  }
  await bindCredential(engine, { kind, id }, { member });
  // The verified AuthInfo the http verifier issued while the member was live: the snapshot it carried (member id and
  // groups) is stale once the member is disabled.
  const auth = { token: '', clientId: id, principal: { kind: kind === 'token' ? 'legacy_token' : 'oauth_client', id }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read', 'write'], readsUnscoped: false, createdAt: null,
    member: { id: member, groups: [] } as never };
  await disableMember(engine, member);
  return auth;
}

async function refusal(tool: string, params: Record<string, unknown>, auth: unknown) {
  const result = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', sourceId: 'default',
    admissionOrigin: 'interactive', takesHoldersAllowList: ['world'], auth } as never);
  const body = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  return { isError: result.isError === true, code: body.code ?? body.error, message: body.message };
}

describe('receipt access for a credential bound to a disabled member', () => {
  for (const kind of ['token', 'client'] as const) {
    test(`${kind}: get and list refuse with the member_mismatch snapshot answer, cancel with the disabled-member refusal`, async () => {
      const auth = await disabledCredential(kind);
      const requestId = randomUUID();
      const out = {
        get: await refusal('get_write_request', { request_id: requestId }, auth),
        list: await refusal('list_write_requests', {}, auth),
        cancel: await refusal('cancel_write_request', { request_id: requestId }, auth),
      };
      // get and list run the caller-snapshot check first: the stale claim (issued while the member was live) no longer
      // matches the disabled member's live identity, so they answer member_mismatch before any receipt lookup. cancel
      // checks the credential's own member liveness before that, so it keeps the disabled-member refusal.
      const snapshot = { isError: true, ...MEMBER_REFUSAL };
      const disabled = { isError: true, code: 'permission_denied', message: 'The member this credential is bound to is disabled or removed.' };
      expect(out).toEqual({ get: snapshot, list: snapshot, cancel: disabled });
    }, 60_000);
  }
});
