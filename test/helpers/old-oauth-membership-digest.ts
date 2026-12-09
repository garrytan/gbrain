import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { joinBrain, syncBrain } from '../../src/core/shared-skills/membership.ts';
import type { MembershipSnapshot } from '../../src/core/shared-skills/membership-types.ts';

/** Simulate the pre-upgrade named-column projection, including transaction engines. No live credential changes. */
function oldProjection(engine: BrainEngine): BrainEngine {
  return new Proxy(engine, {
    get(target, key) {
      if (key === 'readOAuthClientMemberGrant') return async (...args: Parameters<BrainEngine['readOAuthClientMemberGrant']>) => {
        const row = await target.readOAuthClientMemberGrant(...args);
        if (!row) return row;
        const { member_id: _oldMissingColumn, ...legacy } = row;
        return legacy;
      };
      if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => target.transaction(tx => fn(oldProjection(tx)));
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export async function proveOldOAuthDigest(ctx: OperationContext) {
  const old = await joinBrain({ ...ctx, engine: oldProjection(ctx.engine) }, { adapter: 'generic', follow_policy: { approved: true } });
  const params = { installation_id: old.installation_id, enrollment_epoch: old.enrollment_epoch };
  const ack = (batch: MembershipSnapshot) => ({ ...params, acknowledgment: { batch_token: batch.batch_token, view_token: batch.view_token,
    evidence: { stage: 'installed' as const, revisions: batch.skills } } });
  const progress = async () => {
    const row = await ctx.engine.readSharedSkillMember({ installationId: old.installation_id,
      principalKind: ctx.auth!.principal!.kind, principalId: ctx.auth!.principal!.id });
    expect(row).toBeDefined();
    return { issued: Number(row!.issued_sequence), acknowledged: Number(row!.acknowledged_sequence), view: row!.acknowledged_view };
  };
  const before = await progress();
  await expect(syncBrain(ctx, ack(old))).rejects.toMatchObject({ code: 'invalid_acknowledgment' });
  expect(await progress()).toEqual(before);
  const oldBatch = await ctx.engine.readSharedSkillDeliveryBatch(old.batch_token, old.installation_id, old.enrollment_epoch);
  expect(oldBatch!.acknowledged_at).toBeNull();
  const fresh = await syncBrain(ctx, params);
  expect(fresh.batch_token).not.toBe(old.batch_token);
  const freshBatch = await ctx.engine.readSharedSkillDeliveryBatch(fresh.batch_token, fresh.installation_id, fresh.enrollment_epoch);
  expect(typeof oldBatch!.authority_digest).toBe('string');
  expect(typeof freshBatch!.authority_digest).toBe('string');
  expect(freshBatch!.authority_digest).not.toBe(oldBatch!.authority_digest);
  const accepted = await syncBrain(ctx, ack(fresh));
  expect(accepted.acknowledgment).toBe('recorded');
  expect((await progress()).acknowledged).toBe(fresh.sequence);
  return { staleRefused: true, staleProgressUnchanged: true, newBatch: true, freshRecorded: accepted.acknowledgment };
}
