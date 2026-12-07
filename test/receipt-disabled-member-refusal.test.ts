/**
 * Receipt reads and cancels name the disabled member when the credential's member is disabled.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote get_write_request, list_write_requests or cancel_write_request over http from a legacy token or
 *    an OAuth client bound to a member that was disabled after its credential was verified refuses permission_denied
 *    with the receipt refusal that names the member ("The member this credential is bound to is disabled or removed.").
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
  message: 'The member this credential is bound to is disabled or removed.',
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
  // The verified AuthInfo the http verifier issued while the member was live: stale once the member is disabled.
  const auth = { token: '', clientId: id, principal: { kind: kind === 'token' ? 'legacy_token' : 'oauth_client', id }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read', 'write'], readsUnscoped: false, createdAt: null };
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
    test(`${kind}: get, list and cancel refuse with the member refusal`, async () => {
      const auth = await disabledCredential(kind);
      const requestId = randomUUID();
      const out = {
        get: await refusal('get_write_request', { request_id: requestId }, auth),
        list: await refusal('list_write_requests', {}, auth),
        cancel: await refusal('cancel_write_request', { request_id: requestId }, auth),
      };
      const expected = { isError: true, ...MEMBER_REFUSAL };
      expect(out).toEqual({ get: expected, list: expected, cancel: expected });
    }, 60_000);
  }
});
