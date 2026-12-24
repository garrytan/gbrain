/**
 * GST-4183 PR 3c, the notes carried from PR 3b and R2-G.
 *
 * 1. Protects: \`gbrain jobs submit purge\` (and the submit_job op) inside the restore window goes through the same purge
 *    guard as \`gbrain pages purge-deleted\`, and the job purges only the approved pages; an approved purge set is
 *    re-checked at purge time, so a page restored and deleted again after the claim is kept; a stored enforcement
 *    record that fails to verify never reads as a silent advisory (a claimed enforced mode fails closed to ask, and
 *    every state carries policy_upgrade_reapproval and a doctor warning); in enforced mode a budget gbrain cannot read
 *    never counts as room; a claimed approval replays only within its time bound; a reservation dispatched with an
 *    unknown outcome keeps counting past its hold expiry until it is reconciled, while an unused one ages out.
 * 2. Fails when: an agent purges inside the restore window through a queued job, an approval stretches to a later
 *    deletion of the same page, a broken enforcement record turns enforcement off, an unreadable budget lets an allow
 *    through, a claim replays forever, or a lost purchase leaves the weekly cap.
 * 3. Real seams: PGLite and Postgres engines (repo-less, keyless), the finalized submit_job and delete_page operations,
 *    gbrain jobs submit, the purge job handler, the real purge path and reserved config.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';
import type { PolicyRule } from '../src/core/policy/fence.ts';
import { enforcementMode, readEnforcement, setEnforcement } from '../src/core/policy/enforcement.ts';
import { APPROVAL_VALID_MS, approveAction, claimApproval, createApprovalRequest, readApprovalRequest, type ApprovalBinding } from '../src/core/policy/approvals.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import { checkPolicy } from '../src/core/policy/check.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { withReservedConfigWrite } from '../src/core/config-snapshot.ts';
import { ledgerReader, logAction, policyReserve, usageLookup } from '../src/core/ledger/store.ts';
import { ownerWriteAgentMarker } from '../src/core/interaction.ts';
import { guardPurgeSet, purgeDeletedPagesCoordinated, selectPurgeCandidates } from '../src/core/persistence/purge-deleted.ts';
import { makePurgeHandler } from '../src/core/minions/handlers/purge.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { runJobsSubmit } from '../src/commands/jobs/submit.ts';
import { runPolicyValidDoctor } from '../src/commands/doctor/checks/policy-valid.ts';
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

for (const kind of testBackends()) describe('carried policy notes (' + kind + ', repo-less, keyless)', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  const setRules = (rules: PolicyRule[]) => applyPolicyChange(engine, { scope: 'owner', rules, change: 'test', probe: owner });
  const revisionOf = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision;
  const put = (slug: string) => asOwner(() => op('put_page').handler(localCtx(engine), { slug, request_id: randomUUID(), content: '---\ntitle: ' + slug + '\ntype: note\n---\nA note to purge.' }));
  const deleteLive = (slug: string) => asOwner(async () => op('delete_page').handler(localCtx(engine), { slug, expected_revision: await revisionOf(slug), request_id: randomUUID() }));
  const putAndDelete = async (slug: string) => { await put(slug); await deleteLive(slug); };
  const rows = async (slug: string) => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE slug = $1', [slug]))[0]!.n);
  const purgeJobs = async () => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE name IN ('purge', 'purge-approved')"))[0]!.n);
  const jobData = async (id: number) => {
    const stored = (await engine.executeRaw<{ data: unknown }>('SELECT data FROM minion_jobs WHERE id = $1', [id]))[0]!.data;
    return (typeof stored === 'string' ? JSON.parse(stored) : stored) as Record<string, unknown>;
  };

  test('(a) jobs submit purge inside the restore window waits for the owner, then purges only the approved pages', async () => {
    await setRules([{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      await putAndDelete('notes/job-approved');
      const before = await purgeJobs();
      const byOp = await caught(() => asAgent(() => op('submit_job').handler(localCtx(engine), { name: 'purge', data: { scope: 'pages', olderThanHours: 0 } })));
      expect(code(byOp)).toBe('policy_approval_required');
      const byCli = await caught(() => asAgent(() => runJobsSubmit({ args: ['submit', 'purge', '--params', JSON.stringify({ scope: 'pages', olderThanHours: 0 }), '--queue-only'], engine, queue: new MinionQueue(engine) } as never)));
      expect(code(byCli)).toBe('policy_approval_required');
      expect(await purgeJobs()).toBe(before);
      const approvalId = approvalIdOf(byOp);
      expect(approvalIdOf(byCli)).toBe(approvalId);
      await approveAction(engine, approvalId, { probe: owner });
      await putAndDelete('notes/job-later');
      const forged = { scope: 'pages', olderThanHours: 0, approval_id: approvalId, purge_targets: ['default/notes/job-later@2000-01-01T00:00:00.000Z'] };
      const job = await asAgent(() => op('submit_job').handler(localCtx(engine), { name: 'purge', data: forged })) as { id: number };
      expect(await purgeJobs()).toBe(before + 1);
      const data = await jobData(job.id);
      expect(data.approval_id).toBeUndefined();
      expect((data.purge_targets as string[]).map(t => t.replace(/@.*$/, ''))).toEqual(['default/notes/job-approved']);
      await makePurgeHandler(engine)({ data } as never);
      expect(await rows('notes/job-approved')).toBe(0);
      expect(await rows('notes/job-later')).toBe(1);
      const owners = await asOwner(() => op('submit_job').handler(localCtx(engine), { name: 'purge', data: { scope: 'pages', olderThanHours: 0, purge_targets: ['x'] } })) as { id: number };
      expect((await jobData(owners.id)).purge_targets).toBeUndefined();
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('(a3) enforced: an agent session cannot replay a finished purge job with new data, a cutoff of 0 hours or new targets', async () => {
    await setRules([{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      await putAndDelete('notes/replay-target');
      const queue = new MinionQueue(engine);
      const finished = async (name: string, data: Record<string, unknown>) => {
        const job = await queue.add(name, data);
        await engine.executeRaw("UPDATE minion_jobs SET status = 'completed', attempts_started = 1, attempts_made = 1, started_at = now(), finished_at = now() WHERE id = $1", [job.id]);
        return job.id;
      };
      const plain = await finished('purge', { scope: 'pages', olderThanHours: 720 });
      const approved = await finished('purge-approved', { scope: 'pages', olderThanHours: 0, purge_targets: [] });
      const inside = await finished('purge', { scope: 'pages', olderThanHours: 0 });
      const before = await purgeJobs();
      const replay = (id: number, data_overrides: Record<string, unknown>) => caught(() => asAgent(() => op('replay_job').handler(localCtx(engine), { id, data_overrides })));
      expect(code(await replay(plain, { olderThanHours: 0 }))).toBe('permission_denied');
      expect(code(await replay(approved, { purge_targets: ['default/notes/replay-target@2000-01-01T00:00:00.000Z'] }))).toBe('permission_denied');
      expect(code(await replay(inside, {}))).toBe('permission_denied');
      expect(await purgeJobs()).toBe(before);
      expect(await rows('notes/replay-target')).toBe(1);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('(b) an approved purge set is re-checked at purge time: a page restored and deleted again after the claim is kept', async () => {
    await setRules([{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      await putAndDelete('notes/race');
      const guard = (params: Record<string, unknown>) => asAgent(async () => guardPurgeSet(localCtx(engine), params, await selectPurgeCandidates(engine, 0)));
      const held = await caught(() => guard({ older_than_hours: 0 }));
      expect(code(held)).toBe('policy_approval_required');
      await approveAction(engine, approvalIdOf(held), { probe: owner });
      const claimed = await guard({ older_than_hours: 0, approval_id: approvalIdOf(held) });
      expect(claimed.only).toBeDefined();
      await asOwner(async () => op('restore_page').handler(localCtx(engine), { slug: 'notes/race', expected_revision: await revisionOf('notes/race'), request_id: randomUUID() }));
      await new Promise(r => setTimeout(r, 5));
      await deleteLive('notes/race');
      await purgeDeletedPagesCoordinated(engine, 0, { only: claimed.only });
      expect(await rows('notes/race')).toBe(1);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('#13156: past the restore window, an agent session still needs the policy for a merged page, which the automatic purge keeps', async () => {
    await setRules([{ id: 'delete-deny', verb: 'delete', decision: 'deny' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      await putAndDelete('notes/kept-page'); await putAndDelete('notes/merged-copy');
      await engine.executeRaw("UPDATE pages SET deleted_at=now()-interval '100 days' WHERE slug='notes/merged-copy'");
      const guard = async () => { const selection = await selectPurgeCandidates(engine, 72); return asAgent(() => guardPurgeSet(localCtx(engine), { older_than_hours: 72 }, selection)); };
      expect((await guard()).needs_approval).toEqual([]);
      await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) SELECT 'sync-delete-tombstone', p.id::text, jsonb_build_array(jsonb_build_object('deleted_at', p.deleted_at, 'kept_page_id', k.id))
        FROM pages p, pages k WHERE p.slug='notes/merged-copy' AND k.slug='notes/kept-page'`);
      expect(code(await caught(guard))).toBe('policy_denied');
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('(a2) an approved restricted purge is queued under its own job name, so a worker that knows only purge never claims it', async () => {
    await setRules([{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      await putAndDelete('notes/job-restricted');
      const held = await caught(() => asAgent(() => op('submit_job').handler(localCtx(engine), { name: 'purge', data: { scope: 'pages', olderThanHours: 0 } })));
      expect(code(held)).toBe('policy_approval_required');
      await approveAction(engine, approvalIdOf(held), { probe: owner });
      const job = await asAgent(() => op('submit_job').handler(localCtx(engine), { name: 'purge', data: { scope: 'pages', olderThanHours: 0, approval_id: approvalIdOf(held) } })) as { id: number };
      const stored = (await engine.executeRaw<{ name: string }>('SELECT name FROM minion_jobs WHERE id = $1', [job.id]))[0]!;
      expect(stored.name).not.toBe('purge');
      const queue = new MinionQueue(engine);
      for (let claimed = await queue.claim(randomUUID(), 30_000, 'default', ['purge']); claimed; claimed = await queue.claim(randomUUID(), 30_000, 'default', ['purge'])) expect(claimed.id).not.toBe(job.id);
      const named = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM minion_jobs WHERE name = $1', [stored.name]))[0]!.n);
      const queued = await named();
      const forged = await caught(() => asAgent(() => op('submit_job').handler(localCtx(engine), { name: stored.name, data: { scope: 'pages', olderThanHours: 0, purge_targets: ['default/notes/job-restricted@2000-01-01T00:00:00.000Z'] } })));
      expect(code(forged)).toBe('policy_approval_required');
      expect(await named()).toBe(queued);
      let mine = await queue.claim(randomUUID(), 30_000, 'default', [stored.name]);
      while (mine && mine.id !== job.id) mine = await queue.claim(randomUUID(), 30_000, 'default', [stored.name]);
      expect(mine?.id).toBe(job.id);
      await makePurgeHandler(engine)({ ...mine!, data: await jobData(job.id) } as never);
      expect(await rows('notes/job-restricted')).toBe(0);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('(b2) an approved unmanaged purge deletes only the pages it locked and approved: a page soft-deleted after that read is kept', async () => {
    await putAndDelete('notes/locked-approved');
    await put('notes/late-delete');
    let fired = false;
    const original = engine.transaction.bind(engine);
    const late = (tx: BrainEngine) => new Proxy(tx, { get(target, key) {
      if (key === 'executeRaw') return async (sql: string, params?: unknown[]) => {
        const out = await target.executeRaw(sql, params as never);
        if (!fired && /FROM pages WHERE deleted_at IS NOT NULL .* FOR UPDATE$/s.test(sql)) { fired = true; await target.executeRaw("UPDATE pages SET deleted_at = now() - interval '1 hour' WHERE slug = $1", ['notes/late-delete']); }
        return out;
      };
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    } }) as BrainEngine;
    const managed = (await engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1'))[0]?.enabled === true;
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    (engine as { transaction: unknown }).transaction = (fn: (tx: BrainEngine) => Promise<unknown>) => original(tx => fn(late(tx)));
    try {
      await purgeDeletedPagesCoordinated(engine, 0, { only: page => page.slug === 'notes/locked-approved' });
    } finally {
      delete (engine as { transaction?: unknown }).transaction;
      if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
    expect(fired).toBe(true);
    expect(await rows('notes/locked-approved')).toBe(0);
    expect(await rows('notes/late-delete')).toBe(1);
  });

  test('(c) an enforcement record that fails to verify is never a silent advisory: enforced fails closed to ask; advisory and host stay put; all carry policy_upgrade_reapproval', async () => {
    await setRules([{ id: 'delete-ok', verb: 'delete', decision: 'allow', approval: 'none' }]);
    const breakProof = async () => {
      const stored = JSON.parse((await engine.getConfig('policy.enforcement'))!);
      await withReservedConfigWrite(() => engine.setConfig('policy.enforcement', JSON.stringify({ ...stored, proof: { ...stored.proof, digest: 'f'.repeat(64) } })));
    };
    try {
      await setEnforcement(engine, 'enforced', { probe: owner });
      await breakProof();
      expect(await enforcementMode(engine)).toBe('enforced');
      expect((await readEnforcement(engine)).unverified?.stored_mode).toBe('enforced');
      const answer = await checkPolicy(engine, { verb: 'delete' }, ['owner', 'company']);
      expect(answer.decision).toBe('ask');
      expect(answer.requires_approval).toBe(true);
      expect(answer.enforcement_unverified?.code).toBe('policy_upgrade_reapproval');
      expect(answer.fix?.argv).toEqual(['gbrain', 'policy', 'enforce', 'enforced']);
      await put('notes/unverified');
      const purge = await caught(() => asAgent(async () => op('delete_page').handler(localCtx(engine), { slug: 'notes/unverified', purge: true, expected_revision: await revisionOf('notes/unverified'), request_id: randomUUID() })));
      expect(code(purge)).toBe('policy_approval_required');
      expect(await rows('notes/unverified')).toBe(1);
      const doctor = await runPolicyValidDoctor({ engine } as never);
      expect(doctor[0]!.status).toBe('warn');
      expect(doctor[0]!.message).toContain('policy_upgrade_reapproval');
      expect((await setEnforcement(engine, 'enforced', { probe: owner })).status).toBe('changed');
      expect((await readEnforcement(engine)).unverified).toBeNull();
      for (const mode of ['advisory', 'host'] as const) {
        await setEnforcement(engine, mode, { probe: owner });
        await breakProof();
        expect(await enforcementMode(engine)).toBe(mode);
        expect((await checkPolicy(engine, { verb: 'delete' }, ['owner', 'company'])).enforcement_unverified?.code).toBe('policy_upgrade_reapproval');
        expect((await runPolicyValidDoctor({ engine } as never))[0]!.status).toBe('warn');
      }
      await withReservedConfigWrite(() => engine.setConfig('policy.enforcement', '{not json'));
      expect(await enforcementMode(engine)).toBe('enforced');
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); await setRules([]); }
  });

  test('(d) enforced: a budget gbrain cannot read never counts as room, even when a merchant rule allows without approval', async () => {
    await setRules([
      { id: 'grocer-ok', verb: 'spend', decision: 'allow', merchant: 'grocer-example', approval: 'none' },
      { id: 'spend-week', verb: 'spend', decision: 'allow', limit: { amount: 100, currency: 'USD' }, window: 'week' },
    ]);
    const unreadable = async (rules: readonly PolicyRule[]) => new Map(rules.map(r => [r.id, null]));
    const q = { verb: 'spend' as const, amount: { amount: 10, currency: 'USD' }, merchant: 'grocer-example' };
    try {
      expect((await checkPolicy(engine, q, ['owner', 'company'], { usage: unreadable })).decision).toBe('allow');
      await setEnforcement(engine, 'enforced', { probe: owner });
      const enforced = await checkPolicy(engine, q, ['owner', 'company'], { usage: unreadable });
      expect(enforced.decision).toBe('ask');
      expect(enforced.requires_approval).toBe(true);
      expect(enforced.reason).toContain('could not be read');
      const readable = await checkPolicy(engine, q, ['owner', 'company'], { usage: async rules => new Map(rules.map(r => [r.id, { spent: 0, held: 0 }])) });
      expect(readable.decision).toBe('allow');
      expect(readable.requires_approval).toBe(false);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); await setRules([]); }
  });

  test('(e) a claimed approval replays with its request_id only within its time bound', async () => {
    const binding: ApprovalBinding = { brain: null, op: 'delete_page', principal: 'agent|cli', effect: { verb: 'delete' }, params_digest: 'a'.repeat(64), request_id: 'r-1' };
    const request = await createApprovalRequest(engine, binding);
    await approveAction(engine, request.id, { probe: owner });
    const t0 = new Date();
    expect((await claimApproval(engine, request.id, binding, t0)).outcome).toBe('claimed');
    expect((await claimApproval(engine, request.id, binding, new Date(t0.getTime() + 60_000))).outcome).toBe('replay');
    const late = await caught(() => claimApproval(engine, request.id, binding, new Date(t0.getTime() + APPROVAL_VALID_MS + 1)));
    expect(code(late)).toBe('policy_approval_invalid');
    expect((late as { reason?: string }).reason).toBe('expired');
    expect((await readApprovalRequest(engine, request.id))!.state).toBe('claimed');
  });

  test('R2-G: a dispatched reservation keeps counting past its hold expiry until reconciled; an unused one ages out', async () => {
    const week = (merchant: string): PolicyRule => ({ id: merchant.replace('-example', '-week'), verb: 'spend', decision: 'allow', merchant, limit: { amount: 100, currency: 'USD' }, window: 'week' });
    await setRules([week('ink-example'), week('paper-example'), week('toner-example')]);
    const t0 = new Date('2026-11-24T10:00:00Z');
    const t1 = new Date('2026-11-25T12:00:00Z');
    const reserve = (merchant: string, amount: number, at: Date, dispatch?: true) => policyReserve(localCtx(engine),
      { verb: 'spend', amount: { amount, currency: 'USD' }, merchant, summary: 'Buy from ' + merchant, request_id: randomUUID(), ...(dispatch ? { dispatch } : {}) }, at);
    const usage = async (merchant: string, at: Date) => (await usageLookup(engine, ledgerReader(false), at)([week(merchant)], { verb: 'spend' })).get(week(merchant).id);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const ink = await reserve('ink-example', 60, t0, true);
      await reserve('paper-example', 60, t0);
      const toner = await reserve('toner-example', 50, t0, true);
      expect(code(await caught(() => reserve('ink-example', 60, t1)))).toBe('policy_budget_exhausted');
      expect((await reserve('paper-example', 60, t1)).reservation).not.toBeNull();
      expect(await usage('ink-example', t1)).toEqual({ spent: 0, held: 60 });
      await logAction(localCtx(engine), { verb: 'spend', action_id: ink.reservation!.action_id, status: 'done', request_id: randomUUID() }, t1);
      expect(await usage('ink-example', t1)).toEqual({ spent: 60, held: 0 });
      await logAction(localCtx(engine), { verb: 'spend', action_id: toner.reservation!.action_id, status: 'failed', request_id: randomUUID() }, t1);
      expect(await usage('toner-example', t1)).toEqual({ spent: 0, held: 0 });
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); await setRules([]); }
  });

  test('R2-G: a dispatched hold older than a day still counts in a day window two days later, until it settles', async () => {
    const day: PolicyRule = { id: 'ribbon-day', verb: 'spend', decision: 'allow', merchant: 'ribbon-example', limit: { amount: 100, currency: 'USD' }, window: 'day' };
    await setRules([day]);
    const t0 = new Date('2026-11-24T10:00:00Z');
    const t2 = new Date('2026-11-26T12:00:00Z');
    const reserve = (merchant: string, amount: number, at: Date) => policyReserve(localCtx(engine),
      { verb: 'spend', amount: { amount, currency: 'USD' }, merchant, summary: 'Buy from ' + merchant, request_id: randomUUID(), dispatch: true }, at);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const ink = await reserve('ribbon-example', 60, t0);
      expect(ink.reservation!.dispatched_at).toBe(t0.toISOString());
      expect((await usageLookup(engine, ledgerReader(false), t2)([day], { verb: 'spend' })).get('ribbon-day')).toEqual({ spent: 0, held: 60 });
      expect(code(await caught(() => reserve('ribbon-example', 60, t2)))).toBe('policy_budget_exhausted');
      await logAction(localCtx(engine), { verb: 'spend', action_id: ink.reservation!.action_id, status: 'failed', request_id: randomUUID() }, t2);
      expect((await usageLookup(engine, ledgerReader(false), t2)([day], { verb: 'spend' })).get('ribbon-day')).toEqual({ spent: 0, held: 0 });
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); await setRules([]); }
  });

  test('R2-G: a dispatched hold whose page write is still pending is already in the open-hold index', async () => {
    const day: PolicyRule = { id: 'quill-day', verb: 'spend', decision: 'allow', merchant: 'quill-example', limit: { amount: 100, currency: 'USD' }, window: 'day' };
    await setRules([day]);
    let armed = true;
    const pending = new Proxy(engine, { get(target, key) {
      if (key === 'readPageSnapshot') return async (slug: string, opts: unknown) => {
        if (armed && slug.startsWith('actions/')) { armed = false; throw Object.assign(new OperationError('write_pending', 'still writing', 'retry'), {}); }
        return target.readPageSnapshot(slug, opts as never);
      };
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    } }) as BrainEngine;
    const before = new Set(await engine.listConfigKeys('ledger.dispatched.'));
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const refused = await caught(() => policyReserve(localCtx(pending), { verb: 'spend', amount: { amount: 60, currency: 'USD' }, merchant: 'quill-example', summary: 'Buy quills', request_id: randomUUID(), dispatch: true }, new Date('2026-11-24T10:00:00Z')));
      expect(code(refused)).toBe('write_pending');
      const added = (await engine.listConfigKeys('ledger.dispatched.')).filter(k => !before.has(k));
      expect(added.length).toBe(1);
      expect(await engine.getConfig(added[0]!)).toMatch(/^actions\/2026\/11\//);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); await setRules([]); }
  });
});
