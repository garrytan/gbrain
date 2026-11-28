/**
 * Served-wire pins: the shared-skill membership operations (join_brain, leave_brain, sync_brain_skills) stay refused for a
 * remote caller on a multi-user served brain, on both routes (GBRAIN_TEST_RUST_MU_ARM=env and config).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote caller whose legacy token holds read and skills_member_self and lists the three operations (and the
 *    catalog reads join_brain makes) joins, syncs and leaves on a process that owns the brain. On a served client of a
 *    multi-user brain each of the three ends on a typed engine_capability_missing refusal that names the member it stopped
 *    at (readSharedSkillServingEpoch: the member authority's epoch read, which is not a remote read), and nothing ran: the
 *    membership the owner holds is intact (the owner's sync of it still answers, and its enrollment epoch is unchanged).
 *  - Regression: the refusal is the wire's by design until a membership operation gets its own ruling (plan l3-s5:
 *    join_brain, leave_brain and sync_brain_skills are mutating, not whole operations). Serving the principal-keyed grant
 *    reads (readAccessTokenMemberGrant and its kin) moves the first refused member from the grant read to the epoch read; this
 *    pin fails if either of the two later became a way past the refusal.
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
import { setSharedSkillPolicy } from '../../src/core/shared-skills/policy.ts';
import { registerServeLocalWriters } from '../../src/core/persistence/provider.ts';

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
});
