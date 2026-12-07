/**
 * Served-wire pins: the shared-skill membership operations (join_brain, leave_brain, sync_brain_skills) stay refused for a
 * remote caller on a multi-user served brain, on both routes (GBRAIN_TEST_RUST_MU_ARM=env and config), whether the caller is a
 * legacy token or an OAuth client.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote caller whose legacy token holds read and skills_member_self and lists the three operations (and the
 *    catalog reads join_brain makes) joins, syncs and leaves on a process that owns the brain. On a served client of a
 *    multi-user brain each of the three ends on a typed engine_capability_missing refusal that names the member it stopped
 *    at (readSharedSkillServingEpoch: the member authority's epoch read, which is not a remote read), and nothing ran: the
 *    membership the owner holds is intact (the owner's sync of it still answers, and its enrollment epoch is unchanged).
 *  - OAuth-client path: the same three operations as an OAuth client principal (kind oauth_client, remote, http) whose client row
 *    the owner registered with read, skills_member_self and the operations. memberAuthority reads the client's grant through
 *    readOAuthClientMemberGrant (served at in-process parity) and passes it, then ends on the same typed refusal at
 *    readSharedSkillServingEpoch for all three; on a process that owns the brain they succeed. The served wire's own bearer
 *    check admits only an owner token until lane L4, so this runs through the MCP dispatch in process on the served client's
 *    engine, not over the wire.
 *  - Regression: the refusal is the wire's by design until a membership operation gets its own ruling (join_brain,
 *    leave_brain and sync_brain_skills are mutating, not whole operations). Each operation stops at
 *    readSharedSkillServingEpoch, a read that is not served remotely, after the principal-keyed grant reads
 *    (readAccessTokenMemberGrant, readOAuthClientMemberGrant) that are; this
 *    pin fails if either of the two later became a way past the refusal. The OAuth-client case also fails if the grant read stops
 *    being served (the refusal would move back to readOAuthClientMemberGrant) or if the client path got past the epoch read.
 *  - Why existing coverage misses it: test/shared-skills-membership.test.ts runs on PGLite as the owner; no served test calls
 *    a membership operation as a remote caller.
 *  - Seam: GBRAIN_HOME through withEnv (the local writer registration lives under it); the control join runs on the arm's owner.
 *  - S5 makes no per-user security claim; per-user access must not lift while a1-arg-guards.tsv has rows.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parityArms } from './harness.ts';
import { rustServedRequested, servedOwnerOf } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { readSharedSkillPolicy, setSharedSkillPolicy } from '../../src/core/shared-skills/policy.ts';
import { registerServeLocalWriters } from '../../src/core/persistence/provider.ts';
import { randomUUID } from 'node:crypto';

const { arms } = parityArms(testBackends());
const OPERATIONS = ['join_brain', 'leave_brain', 'sync_brain_skills'];

function local(engine: BrainEngine): OperationContext {
  return { engine, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
}

type Reply = { ok: boolean; code: string | null; member: string | null; body: any };

/** One remote MCP call over http as the minted token: the refusal's code and the member it names, or the parsed answer. */
async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth: Record<string, unknown>): Promise<Reply> {
  const result = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', sourceId: 'default', admissionOrigin: 'interactive',
    takesHoldersAllowList: ['world'], auth } as never);
  const text = result.content[0]!.text;
  const body = JSON.parse(text);
  if (result.isError !== true) return { ok: true, code: null, member: null, body };
  return { ok: false, code: String(body.code ?? body.error), member: /^(\w+) cannot run from a second process/.exec(String(body.message))?.[1] ?? null, body };
}

describe('remote membership operations on the served wire', () => {
  test('join_brain, leave_brain and sync_brain_skills refuse as a typed refusal on a served client and leave the owner\'s membership intact', async () => {
    let served = 0;
    for (const arm of arms()) {
      const engine = arm.engine;
      const owner = (servedOwnerOf(engine) ?? engine) as BrainEngine;
      const isServed = arm.backend === 'rust' && rustServedRequested();
      const home = mkdtempSync(join(tmpdir(), 'gbrain-parity-skills-membership-'));
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          await registerServeLocalWriters(engine);
          const policy = { version: 1 as const, enabled: true, classes: ['prose' as const], audiences: ['readers'], requirements: [], allow_follow: true };
          await setSharedSkillPolicy(local(engine), 'default', policy, null);
          await engine.setConfig('mcp.publish_skills', 'true');
          const operations = [...OPERATIONS, 'list_skills', 'get_skill'];
          const minted = await mintLegacyToken(engine, { name: 'member-alice-example', scopes: ['read', 'skills_member_self'], sourceGrant: ['default'], takesHolders: ['world'], allowedOperations: operations });
          const auth = { token: '', clientId: minted.id, principal: { kind: 'legacy_token', id: minted.id }, sourceId: 'default', allowedSources: ['default'],
            scopes: ['read', 'skills_member_self'], issuedScopes: ['read', 'skills_member_self'], allowedOperations: operations, readsUnscoped: false, createdAt: null };
          const joinParams = { adapter: 'generic', follow_policy: { approved: true } };

          // The control: the process that owns the brain joins this principal, so there is a membership to refuse a call on.
          const joined = await call(owner, 'join_brain', joinParams, auth);
          expect(joined.ok).toBe(true);
          const member = { installation_id: joined.body.installation_id as string, enrollment_epoch: joined.body.enrollment_epoch as number };

          const sync = await call(engine, 'sync_brain_skills', member, auth);
          const leave = await call(engine, 'leave_brain', member, auth);
          const rejoin = await call(engine, 'join_brain', joinParams, auth);
          if (isServed) {
            const refusal = { ok: false, code: 'engine_capability_missing', member: 'readSharedSkillServingEpoch' };
            expect({ sync: { ok: sync.ok, code: sync.code, member: sync.member }, leave: { ok: leave.ok, code: leave.code, member: leave.member }, rejoin: { ok: rejoin.ok, code: rejoin.code, member: rejoin.member } })
              .toEqual({ sync: refusal, leave: refusal, rejoin: refusal });
            // Nothing ran: the membership is still active at the epoch the owner issued.
            const after = await call(owner, 'sync_brain_skills', member, auth);
            expect({ ok: after.ok, installation_id: after.body.installation_id, enrollment_epoch: after.body.enrollment_epoch }).toEqual({ ok: true, ...member });
            served++;
          } else {
            expect({ sync: sync.ok, leave: leave.ok, rejoin: rejoin.ok }).toEqual({ sync: true, leave: true, rejoin: true });
          }
        });
      } finally { rmSync(home, { recursive: true, force: true }); }
    }
    if (rustServedRequested() && arms().some(a => a.backend === 'rust')) expect(served).toBe(1);
  }, 240_000);

  test('join_brain, leave_brain and sync_brain_skills as an OAuth client refuse as a typed refusal on a served client and leave the owner\'s membership intact', async () => {
    let served = 0;
    for (const arm of arms()) {
      const engine = arm.engine;
      const owner = (servedOwnerOf(engine) ?? engine) as BrainEngine;
      const isServed = arm.backend === 'rust' && rustServedRequested();
      const home = mkdtempSync(join(tmpdir(), 'gbrain-parity-skills-membership-oauth-'));
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          await registerServeLocalWriters(engine);
          const policy = { version: 1 as const, enabled: true, classes: ['prose' as const], audiences: ['readers'], requirements: [], allow_follow: true };
          // The arm's brain is shared with the legacy-token case, which already published a policy: review its current epoch first.
          const source = await owner.readSourceMembership('default');
          const current = await readSharedSkillPolicy(owner, 'default', source!.incarnation, false);
          await setSharedSkillPolicy(local(engine), 'default', policy, current.epoch);
          await engine.setConfig('mcp.publish_skills', 'true');
          const operations = [...OPERATIONS, 'list_skills', 'get_skill'];
          const scopes = ['read', 'skills_member_self'];
          // The owner registers the client with its grant (no raw SQL: the Rust store has none).
          const clientId = `member-alice-example-${randomUUID()}`;
          await owner.insertOauthClientGrant({ client_id: clientId, client_name: clientId, client_secret_hash: null, redirect_uris: [], grant_types: ['client_credentials'],
            token_endpoint_auth_method: 'client_secret_post', client_id_issued_at: 0, scope: scopes.join(' '), source_id: 'default', federated_read: [], bound_slug_prefixes: null,
            allowed_operations: operations, bound_tools: null, bound_source_id: null, bound_brain_id: null, delegated_slug_prefixes: null, delegated_namespace: 'prefixes',
            bound_max_concurrent: 0, budget_usd_per_day: null, surface: null, surface_set_by: null, token_ttl: null, grant_profile: null, grant_revision: 1, grant_repair_reasons: [],
            audit: { actor: 'alice-example', after_grant: '{}' } });
          const auth = { token: '', clientId, principal: { kind: 'oauth_client', id: clientId }, sourceId: 'default', allowedSources: ['default'],
            scopes, issuedScopes: scopes, allowedOperations: operations, readsUnscoped: false, createdAt: null };
          const joinParams = { adapter: 'generic', follow_policy: { approved: true } };

          // The control: the process that owns the brain joins this client, so there is a membership to refuse a call on.
          const joined = await call(owner, 'join_brain', joinParams, auth);
          expect(joined.ok).toBe(true);
          const member = { installation_id: joined.body.installation_id as string, enrollment_epoch: joined.body.enrollment_epoch as number };

          const sync = await call(engine, 'sync_brain_skills', member, auth);
          const leave = await call(engine, 'leave_brain', member, auth);
          const rejoin = await call(engine, 'join_brain', joinParams, auth);
          if (isServed) {
            const refusal = { ok: false, code: 'engine_capability_missing', member: 'readSharedSkillServingEpoch' };
            expect({ sync: { ok: sync.ok, code: sync.code, member: sync.member }, leave: { ok: leave.ok, code: leave.code, member: leave.member }, rejoin: { ok: rejoin.ok, code: rejoin.code, member: rejoin.member } })
              .toEqual({ sync: refusal, leave: refusal, rejoin: refusal });
            // Nothing ran: the membership is still active at the epoch the owner issued.
            const after = await call(owner, 'sync_brain_skills', member, auth);
            expect({ ok: after.ok, installation_id: after.body.installation_id, enrollment_epoch: after.body.enrollment_epoch }).toEqual({ ok: true, ...member });
            served++;
          } else {
            expect({ sync: sync.ok, leave: leave.ok, rejoin: rejoin.ok }).toEqual({ sync: true, leave: true, rejoin: true });
          }
        });
      } finally { rmSync(home, { recursive: true, force: true }); }
    }
    if (rustServedRequested() && arms().some(a => a.backend === 'rust')) expect(served).toBe(1);
  }, 240_000);
});
