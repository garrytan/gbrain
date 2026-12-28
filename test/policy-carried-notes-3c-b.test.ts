/**
 * GST-4183 PR 3c-B, the items carried from PR 3c-A (#10776).
 *
 * 1. Protects: a settle whose page write went pending clears the open-hold index on the retry that finds it committed;
 *    an ask reservation is never marked dispatched; the open-hold index is bounded and pruned; a purge approval binds the
 *    soft-delete time to the microsecond; an empty enforcement record fails closed; an enqueue that fails gives the
 *    owner's approval back; a failed usage read asks; a malformed approval time never reads as valid; an approval in the
 *    millisecond form from before this change fails closed.
 * 2. Fails when: any of those regress (each test was red before its fix).
 * 3. Real seams: PGLite and Postgres engines (repo-less, keyless), the ledger's reserve and log, reserved config, the
 *    purge guard and the purge job handler.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { PolicyRule } from '../src/core/policy/fence.ts';
import { readEnforcement, setEnforcement } from '../src/core/policy/enforcement.ts';
import { approveAction, claimApproval, createApprovalRequest, readApprovalRequest, type ApprovalBinding } from '../src/core/policy/approvals.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import { checkPolicy } from '../src/core/policy/check.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { withReservedConfigWrite } from '../src/core/config-snapshot.ts';
import { ledgerReader, logAction, policyReserve, scanActions } from '../src/core/ledger/store.ts';
import { ownerWriteAgentMarker } from '../src/core/interaction.ts';
import { approvedPurgeFilter, enqueueGuardedPurge, purgeTargetOf } from '../src/core/persistence/purge-deleted.ts';
import { makePurgeHandler } from '../src/core/minions/handlers/purge.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { caught } from './helpers/agent-envelope.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null };
const localCtx = (engine: BrainEngine) => ({ engine, config: { engine: 'pglite' }, remote: false, dryRun: false, sourceId: 'default',
  logger: { info: () => {}, warn: () => {}, error: () => {} } }) as unknown as OperationContext;
const op = (name: string) => operations.find(o => o.name === name)!;
const code = (e: unknown) => (e as { code?: string }).code;
const approvalIdOf = (e: unknown) => /approval_id=([0-9a-f-]+)/.exec((e as { detail?: string }).detail ?? '')?.[1] ?? '';

function ownerEnv(): Record<string, string | undefined> {
  const env = { ...process.env } as Record<string, string | undefined>;
  const cleared: Record<string, string | undefined> = {};
  for (let m = ownerWriteAgentMarker(env as NodeJS.ProcessEnv); m; m = ownerWriteAgentMarker(env as NodeJS.ProcessEnv)) { cleared[m] = undefined; delete env[m]; }
  return cleared;
}
const asAgent = <T,>(fn: () => Promise<T>) => withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, fn);
const asOwner = <T,>(fn: () => Promise<T>) => withEnv(ownerEnv(), fn);

describe('purge targets bind the microsecond (item 4) and old millisecond targets fail closed (item 9)', () => {
  test('two soft-deletes in the same millisecond are different targets', () => {
    const a = purgeTargetOf({ source_id: 'default', slug: 'notes/x', deleted_us: '1700000000123456' });
    const b = purgeTargetOf({ source_id: 'default', slug: 'notes/x', deleted_us: '1700000000123999' });
    expect(a).toBe('default/notes/x@2023-11-14T22:13:20.123456Z');
    expect(b).not.toBe(a);
    const only = approvedPurgeFilter([a!]);
    expect(only({ source_id: 'default', slug: 'notes/x', deleted_us: '1700000000123456' })).toBe(true);
    expect(only({ source_id: 'default', slug: 'notes/x', deleted_us: '1700000000123999' })).toBe(false);
    expect(only({ source_id: 'default', slug: 'notes/x', deleted_at: new Date(1700000000123) })).toBe(true);
  });

  test('a millisecond-form target from before the change matches no page', () => {
    const only = approvedPurgeFilter(['default/notes/x@2023-11-14T22:13:20.123Z']);
    expect(only({ source_id: 'default', slug: 'notes/x', deleted_us: '1700000000123456' })).toBe(false);
    expect(only({ source_id: 'default', slug: 'notes/x', deleted_at: new Date(1700000000123) })).toBe(false);
  });
});

for (const kind of testBackends()) describe('3c-B carried items (' + kind + ', repo-less, keyless)', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  const setRules = (rules: PolicyRule[]) => applyPolicyChange(engine, { scope: 'owner', rules, change: 'test', probe: owner });
  const revisionOf = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision;
  const putAndDelete = (slug: string) => asOwner(async () => {
    await op('put_page').handler(localCtx(engine), { slug, request_id: randomUUID(), content: '---\ntitle: ' + slug + '\ntype: note\n---\nA note to purge.' });
    await op('delete_page').handler(localCtx(engine), { slug, expected_revision: await revisionOf(slug), request_id: randomUUID() });
  });
  const rows = async (slug: string) => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE slug = $1', [slug]))[0]!.n);
  const indexKeys = () => engine.listConfigKeys('ledger.dispatched.');

  test('item 1: a settle that answered write_pending clears the open-hold index on the retry that finds it committed', async () => {
    await setRules([{ id: 'nib-day', verb: 'spend', decision: 'allow', merchant: 'nib-example', limit: { amount: 100, currency: 'USD' }, window: 'day' }]);
    const before = new Set(await indexKeys());
    const held = await policyReserve(localCtx(engine), { verb: 'spend', amount: { amount: 5, currency: 'USD' }, merchant: 'nib-example', summary: 'Buy nibs', request_id: randomUUID(), dispatch: true });
    const key = (await indexKeys()).find(k => !before.has(k))!;
    expect(key).toBeDefined();
    const settle = { verb: 'spend' as const, action_id: held.reservation!.action_id, status: 'done' as const, request_id: randomUUID() };
    await logAction(localCtx(engine), settle);
    // The state a settle leaves when its write answered write_pending and committed later: the page is settled, the key stays.
    await withReservedConfigWrite(() => engine.setConfig(key, held.reservation!.action_id), ['ledger.dispatched.']);
    expect((await logAction(localCtx(engine), settle)).replayed).toBe(true);
    expect(await engine.getConfig(key)).toBeNull();
    await setRules([]);
  });

  test('item 2: a dispatched reservation the policy asks about is not marked dispatched, so it ages out on time', async () => {
    await setRules([{ id: 'spend-ask', verb: 'spend', decision: 'ask' }]);
    const before = new Set(await indexKeys());
    const held = await policyReserve(localCtx(engine), { verb: 'spend', amount: { amount: 5, currency: 'USD' }, merchant: 'quire-example', summary: 'Buy quires', request_id: randomUUID(), dispatch: true });
    expect(held.decision).toBe('ask');
    expect(held.reservation).not.toBeNull();
    expect(held.reservation!.dispatched_at).toBeUndefined();
    expect((await indexKeys()).filter(k => !before.has(k))).toEqual([]);
    await setRules([]);
  });

  test('item 3: the open-hold index is bounded (more keys than a scan may read reads as partial) and settled keys are pruned', async () => {
    await setRules([{ id: 'wax-day', verb: 'spend', decision: 'allow', merchant: 'wax-example', limit: { amount: 100, currency: 'USD' }, window: 'day' }]);
    const reserve = () => policyReserve(localCtx(engine), { verb: 'spend', amount: { amount: 1, currency: 'USD' }, merchant: 'wax-example', summary: 'Buy wax', request_id: randomUUID(), dispatch: true });
    const holds = [await reserve(), await reserve(), await reserve()];
    const now = new Date();
    const keys = (await indexKeys()).length;
    const scan = await scanActions(engine, ledgerReader(false), new Date(now.getTime() - 3600_000), new Date(now.getTime() + 1), keys - 1, now);
    expect(scan.partial).toBe(true);
    for (const h of holds) await logAction(localCtx(engine), { verb: 'spend', action_id: h.reservation!.action_id, status: 'done', request_id: randomUUID() });
    const orphan = 'ledger.dispatched.' + 'e'.repeat(32);
    await withReservedConfigWrite(() => engine.setConfig(orphan, holds[0]!.reservation!.action_id), ['ledger.dispatched.']);
    await reserve();
    expect(await engine.getConfig(orphan)).toBeNull();
    await setRules([]);
  });

  test('item 5: an empty enforcement record is never a silent advisory', async () => {
    try {
      await withReservedConfigWrite(() => engine.setConfig('policy.enforcement', ''));
      const read = await readEnforcement(engine);
      expect(read.mode).toBe('enforced');
      expect(read.unverified?.code).toBe('policy_upgrade_reapproval');
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('item 6: a purge enqueue that fails gives the owner approval back, so the next submit can use it', async () => {
    await setRules([{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      await putAndDelete('notes/enqueue-fails');
      const data = { scope: 'pages', olderThanHours: 0 };
      const asked = await caught(() => asAgent(() => op('submit_job').handler(localCtx(engine), { name: 'purge', data })));
      expect(code(asked)).toBe('policy_approval_required');
      const id = approvalIdOf(asked);
      await approveAction(engine, id, { probe: owner });
      const failed = await caught(() => asAgent(() => enqueueGuardedPurge(engine, { ...data, approval_id: id }, async () => { throw new Error('queue refused'); })));
      expect((failed as Error).message).toBe('queue refused');
      expect((await readApprovalRequest(engine, id))!.state).toBe('approved');
      const job = await asAgent(() => op('submit_job').handler(localCtx(engine), { name: 'purge', data: { ...data, approval_id: id } })) as { id: number; name: string };
      expect(job.name).toBe('purge-approved');
      expect((await readApprovalRequest(engine, id))!.state).toBe('claimed');
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); await setRules([]); }
  });

  test('item 7: a usage read that fails answers ask instead of an error', async () => {
    await setRules([{ id: 'spend-week', verb: 'spend', decision: 'allow', limit: { amount: 100, currency: 'USD' }, window: 'week' }]);
    const answer = await checkPolicy(engine, { verb: 'spend', amount: { amount: 5, currency: 'USD' } }, ['owner', 'company'], { usage: async () => { throw new Error('ledger read failed'); } });
    expect(answer.decision).toBe('ask');
    expect(answer.reason).toContain('could not be read');
    await setRules([]);
  });

  test('item 8: a malformed claimed_at or valid_until never reads as still valid', async () => {
    const binding: ApprovalBinding = { brain: null, op: 'delete_page', principal: 'agent|cli', effect: { verb: 'delete' }, params_digest: 'b'.repeat(64), request_id: 'r-8' };
    const edit = async (id: string, patch: Record<string, unknown>) => {
      const stored = await readApprovalRequest(engine, id);
      await withReservedConfigWrite(() => engine.setConfig('policy.approval.' + id, JSON.stringify({ ...stored, ...patch })), ['policy.approval.']);
    };
    const claimed = await createApprovalRequest(engine, binding);
    await approveAction(engine, claimed.id, { probe: owner });
    expect((await claimApproval(engine, claimed.id, binding)).outcome).toBe('claimed');
    await edit(claimed.id, { claimed_at: 'not a date' });
    expect((await caught(() => claimApproval(engine, claimed.id, binding)) as { reason?: string }).reason).toBe('expired');
    const approved = await createApprovalRequest(engine, { ...binding, params_digest: 'c'.repeat(64) });
    await approveAction(engine, approved.id, { probe: owner });
    await edit(approved.id, { valid_until: 'soon' });
    expect((await caught(() => claimApproval(engine, approved.id, { ...binding, params_digest: 'c'.repeat(64) })) as { reason?: string }).reason).toBe('expired');
  });

  test('item 9: a purge-approved job carrying a millisecond-form target from before the change purges nothing', async () => {
    await putAndDelete('notes/legacy-target');
    const ms = (await engine.executeRaw<{ deleted_at: string }>("SELECT deleted_at::text AS deleted_at FROM pages WHERE slug = 'notes/legacy-target'"))[0]!.deleted_at;
    const legacy = 'default/notes/legacy-target@' + new Date(ms).toISOString();
    const job = await new MinionQueue(engine).add('purge-approved', { scope: 'pages', olderThanHours: 0, purge_targets: [legacy] });
    await makePurgeHandler(engine)({ name: 'purge-approved', data: { scope: 'pages', olderThanHours: 0, purge_targets: [legacy] } } as never);
    expect(job.id).toBeGreaterThan(0);
    expect(await rows('notes/legacy-target')).toBe(1);
  });
});
