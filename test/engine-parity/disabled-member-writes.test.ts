/**
 * Engine parity: a credential bound to a member writes only while that member is enabled.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm) a remote add_tag over http from a legacy
 *    token or an OAuth client bound to an enabled member commits. When the member is disabled before the call, or after
 *    the call was accepted and before its write is published (the consumer:preparing fault point), the write refuses
 *    permission_denied and the page keeps no tag. The http verifier already refuses such a credential
 *    (access_member_disabled, docs/guides/write-refusals.md); this pins the write path in process.
 *  - Regression: authorizeWrite (persistence/authority.ts) checked only the credential row, and the caller identity read
 *    a disabled member as nobody, so a credential bound to a disabled member wrote as if it were bound to no member.
 *  - Why existing coverage misses it: credential-grant-writes.test.ts pins revoked and deleted credentials, never a
 *    disabled member; member tests pin the verifier, which a queued write does not pass through again.
 *  - Seam: the persistence fault hook (persistence/fault-points.ts), to disable the member while the write prepares.
 *    Real engines, the MCP dispatcher, the token mint and the member store otherwise.
 */
import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { addMember, bindCredential, disableMember } from '../../src/core/access/members.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'notes';
const SLUG = 'notes/bound-member';
const MEMBER = 'alice-example';

type Auth = { token: string; clientId: string; principal: { kind: 'oauth_client' | 'legacy_token'; id: string }; sourceId: string; allowedSources: string[]; scopes: string[];
  readsUnscoped: false; createdAt: null };

/** One MCP call over http. A refusal is in the tool result: its code. */
async function http(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth: Auth): Promise<{ ok: boolean; code?: string }> {
  const result = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', sourceId: auth.sourceId,
    admissionOrigin: 'interactive', takesHoldersAllowList: ['world'], auth } as never);
  const body = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  if (result.isError === true) {
    const code = String(body.code ?? body.error);
    if (code === 'engine_capability_missing') throw body;
    return { ok: false, code };
  }
  return { ok: true };
}

/** A source with one page, a member, and a credential of `kind` bound to that member. */
async function boundCredential(engine: BrainEngine, backend: string, kind: 'token' | 'client'): Promise<Auth> {
  await createSource(engine, backend as never, SOURCE);
  await engine.putPage(SLUG, { type: 'note', title: 'Bound member', compiled_truth: 'A page a bound credential tags.' } as never, { sourceId: SOURCE });
  await addMember(engine, MEMBER, { name: 'Alice Example' });
  let id: string;
  if (kind === 'token') {
    id = (await mintLegacyToken(engine, { name: 'bound-token', scopes: ['read', 'write'], sourceGrant: [SOURCE], takesHolders: ['world'] })).id;
  } else {
    id = 'bound-client';
    await engine.insertOauthClient({ client_id: id, client_name: id, scope: 'read write', source_id: SOURCE } as never);
  }
  await bindCredential(engine, { kind, id }, { member: MEMBER });
  return { token: '', clientId: id, principal: { kind: kind === 'token' ? 'legacy_token' : 'oauth_client', id }, sourceId: SOURCE, allowedSources: [SOURCE],
    scopes: ['read', 'write'], readsUnscoped: false, createdAt: null };
}

/** add_tag with the member disabled at `when`: never, before the call, or while the accepted write prepares. */
async function tagAs(engine: BrainEngine, backend: string, kind: 'token' | 'client', when: 'never' | 'before' | 'preparing') {
  const auth = await boundCredential(engine, backend, kind);
  if (when === 'before') await disableMember(engine, MEMBER);
  let fired = false;
  if (when === 'preparing') {
    installFaultHook(async (point, detail) => {
      if (point === 'consumer:preparing' && detail.operation === 'add_tag' && !fired) { fired = true; await disableMember(engine, MEMBER); }
    });
  }
  try {
    const add = await http(engine, 'add_tag', { slug: SLUG, tag: 'alpha' }, auth);
    const out = { add, tags: await engine.getTags(SLUG, { sourceId: SOURCE } as never), ...(when === 'preparing' ? { disabledWhilePreparing: fired } : {}) };
    expect(out).toEqual(when === 'never' ? { add: { ok: true }, tags: ['alpha'] }
      : { add: { ok: false, code: 'permission_denied' }, tags: [], ...(when === 'preparing' ? { disabledWhilePreparing: true } : {}) });
    return out;
  } finally { installFaultHook(undefined); }
}

// Methods: what authorizeWrite reads for a bound credential, plus the disable the refused cases run.
describe('a credential bound to a disabled member', () => {
  parityTest('a legacy token bound to an enabled member tags a page over http', { methods: ['readCredentialMemberId', 'readLiveMember'] },
    async (engine, backend) => tagAs(engine, backend, 'token', 'never'));
  parityTest('a legacy token bound to a member disabled before the call refuses permission_denied and writes nothing',
    { methods: ['readCredentialMemberId', 'readLiveMember', 'setAccessMemberDisabled'] }, async (engine, backend) => tagAs(engine, backend, 'token', 'before'));
  parityTest('a legacy token bound to a member disabled while its accepted write prepares refuses permission_denied and writes nothing',
    { methods: ['readCredentialMemberId', 'readLiveMember', 'setAccessMemberDisabled'] }, async (engine, backend) => tagAs(engine, backend, 'token', 'preparing'));
  parityTest('an OAuth client bound to an enabled member tags a page over http', { methods: ['readCredentialMemberId', 'readLiveMember'] },
    async (engine, backend) => tagAs(engine, backend, 'client', 'never'));
  parityTest('an OAuth client bound to a member disabled before the call refuses permission_denied and writes nothing',
    { methods: ['readCredentialMemberId', 'readLiveMember', 'setAccessMemberDisabled'] }, async (engine, backend) => tagAs(engine, backend, 'client', 'before'));
  parityTest('an OAuth client bound to a member disabled while its accepted write prepares refuses permission_denied and writes nothing',
    { methods: ['readCredentialMemberId', 'readLiveMember', 'setAccessMemberDisabled'] }, async (engine, backend) => tagAs(engine, backend, 'client', 'preparing'));
});
