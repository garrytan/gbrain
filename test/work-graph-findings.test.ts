/**
 * Finding, evidence and inbox rules that a black-box suite can't easily reach. Runs on PGLite, and on PostgreSQL too when
 * DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { invokeWorkGraphTool, seedWorkPrincipals, sweepWorkGraph, toWorkErrorEnvelope } from '../src/core/work-graph/index.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

type Body = Record<string, any>;
const TIMEOUT = 120_000;
const HOUR = 3_600_000;
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const sha = () => (randomUUID() + randomUUID()).replaceAll('-', '');
const newId = () => `obj-${randomUUID()}`;
const ENGINEER = ['work_read', 'work_claim', 'work_report'];

for (const kind of testBackends()) {
  describe(`work graph findings and inbox (${kind})`, () => {
    const run = randomUUID().slice(0, 8);
    const [HOME, OTHER] = [`proj-home-${run}`, `proj-other-${run}`];
    let engine: BrainEngine;
    let cleanup = async () => {};
    const token = (who: string) => `tok-${run}-${who}`;
    const sql = <T = Body>(q: string, p: unknown[] = []) => engine.executeRaw<T>(q, p);

    beforeAll(async () => {
      if (kind === 'pglite') {
        const dir = mkdtempSync(join(tmpdir(), 'work-graph-'));
        engine = new PGLiteEngine();
        await engine.connect({ engine: 'pglite', database_path: join(dir, 'db') });
        await engine.initSchema();
        cleanup = async () => { await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); };
      } else ({ engine, close: cleanup } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      const seed = (id: string, role: string, project_id: string, scopes = ENGINEER) => ({ raw_token: token(id), principal_id: id, role, project_id, scopes });
      await seedWorkPrincipals(engine, [
        seed('captain', 'captain', HOME), seed('worker', 'engineer', HOME), seed('peer', 'engineer', HOME),
        seed('bot', 'observer', HOME, ['work_read', 'work_claim']), seed('verifier', 'verifier', HOME, ['work_read', 'work_verify']),
        seed('stranger', 'captain', OTHER),
      ]);
    }, TIMEOUT);
    afterAll(() => cleanup());

    async function call(who: string, tool: string, args: Body): Promise<Body> {
      try {
        return await invokeWorkGraphTool(engine, token(who), tool, args);
      } catch (err) {
        return toWorkErrorEnvelope(err);
      }
    }
    async function ok(who: string, tool: string, args: Body): Promise<Body> {
      const r = await call(who, tool, args);
      if (r.ok !== true) throw new Error(`${tool} by ${who} unexpectedly denied: ${JSON.stringify(r)}`);
      return r;
    }
    const base = (objective_id: string, project_id = HOME) => ({ project_id, objective_id, event_id: `evt-${randomUUID()}` });
    const create = (objective: string, extra: Body = {}, who = 'captain', project = HOME) =>
      call(who, 'work_create_objective', { ...base(objective, project), isolation_domain: `domain:${project}`, ...extra });
    async function take(objective: string, extra: Body = {}, who = 'worker', project = HOME): Promise<number> {
      const claimed = await ok(who, 'work_claim', {
        ...base(objective, project), expected_revision: 1, isolation_domain: `domain:${project}`, thread_id: `thr-${who}`,
        worker_operation_id: `op-${objective}`, next_action_owner: who, next_deadline_utc: iso(HOUR), ...extra,
      });
      return claimed.revision;
    }
    const report = (objective: string, revision: number, extra: Body = {}) => call('worker', 'work_report', {
      ...base(objective), revision, report_kind: 'progress', worker_operation_id: `op-${objective}`, observed_at_utc: iso(), summary: 'x', ...extra,
    });
    const attach = (objective: string, revision: number, digest: string, extra: Body = {}) => call('worker', 'work_attach_evidence', {
      ...base(objective), revision, worker_operation_id: `op-${objective}`, artifact_ref: 'drive://proof.json', sha256: digest,
      provenance: 'check', verification_result: 'passed', observed_at_utc: iso(), ...extra,
    });
    const close = (objective: string, revision: number, digest: string) => call('verifier', 'work_verify_close', {
      ...base(objective), revision, verified_evidence_sha256: digest, verification_summary: 'checked',
    });
    const wake = (who: string, objective: string, revision: number, event_kind: string, extra: Body = {}, project = HOME) =>
      call(who, 'work_record_wake_event', { ...base(objective, project), revision, event_kind, observed_at_utc: iso(), ...extra });
    const list = async (who: string, bucket: string, extra: Body = {}): Promise<Body> => ok(who, 'work_list_actionable', { bucket, ...extra });
    const about = async (who: string, bucket: string, objective: string): Promise<Body[]> =>
      (await list(who, bucket, { limit: 200 })).items.filter((i: Body) => i.objective_id === objective);
    const hold = (objective: string, revision: number, hold_id: string, extra: Body = {}) => call('worker', 'work_block', {
      ...base(objective), revision, block_kind: 'protected_wait_or_hold', hold_id, reason: 'ask the owner', next_action_owner: 'owner', ...extra,
    });
    const finish = async (objective: string): Promise<{ revision: number; digest: string }> => {
      const [revision, digest] = [await take(objective), sha()];
      expect((await attach(objective, revision, digest)).ok).toBe(true);
      expect((await report(objective, revision, { report_kind: 'verification_ready' })).state).toBe('verification_pending');
      return { revision, digest };
    };
    const stored = async (objective: string) => (await sql(`SELECT * FROM work_objectives WHERE objective_id = $1`, [objective]))[0]!;

    test('an unknown evidence kind is refused instead of being filed as a verification', async () => {
      const obj = newId();
      const rev = await take(obj);
      for (const evidence_kind of ['benchmark_result', 'GATE_RESULT', '', null, 7]) {
        expect((await attach(obj, rev, sha(), { evidence_kind })).code).toBe('ERR_MISSING_OR_INVALID_EVIDENCE');
      }
      expect(await sql('SELECT 1 FROM work_evidence WHERE objective_id = $1', [obj])).toHaveLength(0);
    }, TIMEOUT);

    test('a gate digest never closes work, even attached again as passed proof or beside separate proof', async () => {
      const obj = newId();
      const { revision, digest } = await finish(obj);
      const gate = sha();
      const recorded = await attach(obj, revision, gate, { evidence_kind: 'gate_result', eligible_count: 3, failure_count: 0 });
      expect([recorded.gate_status, recorded.passed]).toEqual(['passed', true]);
      expect((await close(obj, revision, gate)).code).toBe('ERR_INSUFFICIENT_EVIDENCE');
      expect((await attach(obj, revision, gate)).ok).toBe(true);
      expect((await close(obj, revision, gate)).code).toBe('ERR_INSUFFICIENT_EVIDENCE');
      expect((await close(obj, revision, digest)).state).toBe('verified_closed');
    }, TIMEOUT);

    test('a failed gate leaves the work with its worker, so an expired lease still surfaces it', async () => {
      const obj = newId();
      const { revision } = await finish(obj);
      await sql(`UPDATE work_claims SET lease_expires_at = now() - interval '1 minute' WHERE objective_id = $1`, [obj]);
      expect(await about('peer', 'expired_lease', obj)).toHaveLength(0);
      await attach(obj, revision, sha(), { evidence_kind: 'gate_result', eligible_count: 3, failure_count: 1 });
      expect(await about('verifier', 'ready_to_verify', obj)).toHaveLength(0);
      expect(await about('peer', 'expired_lease', obj)).toHaveLength(1);
      expect(await take(obj, { expected_revision: revision, claim_mode: 'reclaim_expired', worker_operation_id: 'op-2' }, 'peer')).toBe(revision + 1);
    }, TIMEOUT);

    test('work cannot close while any artifact of the attempt exists only on an ephemeral machine', async () => {
      const obj = newId();
      const { revision, digest } = await finish(obj);
      const sole = sha();
      await attach(obj, revision, sole, { artifact_ref: 'vm-file:/work/out.json', storage_kind: 'ephemeral_vm', storage_expires_at: iso(HOUR) });
      expect((await close(obj, revision, digest)).code).toBe('ERR_DURABLE_COPY_REQUIRED');
      const copy = { artifact_sha256: sole, durable_ref: 'drive://saved/out.json', durable_sha256: sole };
      expect((await wake('peer', obj, revision, 'durable_copy_recorded', { ...copy, artifact_sha256: 'e'.repeat(64), durable_sha256: 'e'.repeat(64) })).code).toBe('ERR_MISSING_OR_INVALID_EVIDENCE');
      expect((await wake('peer', obj, revision, 'durable_copy_recorded', copy)).duplicate_suppressed).toBe(false);
      expect((await wake('bot', obj, revision, 'durable_copy_recorded', copy)).duplicate_suppressed).toBe(true);
      expect((await close(obj, revision, digest)).state).toBe('verified_closed');
    }, TIMEOUT);

    test('a report from a slow clock is refused with the dispatch and server times, and succeeds with the server time', async () => {
      const obj = newId();
      const rev = await take(obj, { progress_grace_seconds: 60 });
      const before = await stored(obj);
      const refused = await report(obj, rev, { observed_at_utc: iso(-HOUR) });
      expect([refused.code, refused.why]).toEqual(['ERR_UNBOUND_PICKUP_DENIED', 'report_predates_dispatch']);
      expect(refused.dispatched_at).toBe(new Date(before.dispatched_at).toISOString());
      expect(Date.parse(refused.server_now_utc)).toBeGreaterThanOrEqual(Date.parse(refused.dispatched_at));
      expect(await stored(obj)).toEqual(before);
      expect((await report(obj, rev, { observed_at_utc: refused.server_now_utc })).ok).toBe(true);
      const after = await stored(obj);
      expect(new Date(after.progress_deadline_at).getTime() - new Date(after.last_progress_at).getTime()).toBe(60_000);
    }, TIMEOUT);

    test('a prerequisite elsewhere looks like one that does not exist, stores nothing, and blocks assignment until verified', async () => {
      const theirs = newId();
      expect((await create(theirs, {}, 'stranger', OTHER)).ok).toBe(true);
      const attempts = [newId(), newId()];
      const [foreign, ghost] = [await create(attempts[0]!, { depends_on: [theirs] }), await create(attempts[1]!, { depends_on: [newId()] })];
      expect(foreign).toEqual(ghost);
      expect(foreign.code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect(await sql('SELECT 1 FROM work_objectives WHERE objective_id = ANY($1::text[])', [attempts])).toHaveLength(0);

      const [first, next] = [newId(), newId()];
      const { revision, digest } = await finish(first);
      expect((await create(next, { depends_on: [first], assign_to_principal: 'peer', next_deadline_utc: iso(HOUR) })).code).toBe('ERR_DEPENDENCY_OPEN');
      expect((await create(next, { depends_on: [first, first] })).depends_on).toEqual([first]);
      await close(first, revision, digest);
      expect((await sweepWorkGraph(engine)).findings).toContainEqual({ kind: 'dependency_unblocked', key: `unblock:${next}` });
      expect((await sweepWorkGraph(engine)).findings).toEqual([]);
      expect(await about('peer', 'unclaimed_ready', next)).toHaveLength(1);
      expect(await take(next, {}, 'peer')).toBe(2);
    }, TIMEOUT);

    test('messages on held and closed work stay listed and can be handled without releasing or reopening it', async () => {
      const [held, closed] = [newId(), newId()];
      const heldRev = await take(held);
      const done = await finish(closed);
      await close(closed, done.revision, done.digest);
      expect((await hold(held, heldRev, 'hold-1', { waiting_on: 'owner_decision' })).ok).toBe(true);
      for (const obj of [held, closed]) {
        const revision = (await stored(obj)).revision as number;
        expect((await wake('bot', obj, 1, 'inbound_message', { message_id: '18446744073709551615' })).position).toBe(1);
        const [item] = await about('captain', 'unhandled_messages', obj);
        expect([item!.message_id, item!.position]).toEqual(['18446744073709551615', 1]);
        expect(await about('peer', 'unhandled_messages', obj)).toHaveLength(0);
        const before = await stored(obj);
        const followUp = newId();
        const handle = (rev: number, id: string) => wake('captain', obj, rev, 'message_handled', { message_id: '18446744073709551615', follow_up_objective_id: id });
        expect((await handle(revision - 1, followUp)).code).toBe('ERR_STALE_REVISION');
        expect((await handle(revision, followUp)).follow_up_objective_id).toBe(followUp);
        const again = await handle(revision - 1, newId());
        expect([again.duplicate_suppressed, again.follow_up_objective_id]).toEqual([true, followUp]);
        expect(await stored(obj)).toEqual(before);
        expect((await ok('captain', 'work_get_status', { project_id: HOME, objective_id: obj })).inbox_cursor).toBe(1);
        expect(await about('captain', 'unhandled_messages', obj)).toHaveLength(0);
        expect(await about('peer', 'unclaimed_ready', followUp)).toHaveLength(1);
        expect(await about('peer', 'unclaimed_ready', obj)).toHaveLength(0);
      }
      expect(await sql('SELECT 1 FROM work_holds WHERE objective_id = $1 AND active', [held])).toHaveLength(1);
      expect((await wake('bot', held, heldRev, 'external_alert', { alert_id: `al-${held}`, claimed_transition: 'merged', claimed_revision: heldRev })).code).toBe('ERR_IMPOSSIBLE_EVENT');
      expect(await about('peer', 'impossible_event', held)).toHaveLength(1);
    }, TIMEOUT);

    test('a failed follow-up leaves the message unhandled', async () => {
      const obj = newId();
      const rev = await take(obj);
      await wake('bot', obj, rev, 'inbound_message', { message_id: '42' });
      expect((await wake('captain', obj, rev, 'message_handled', { message_id: '42', follow_up_objective_id: obj })).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect(await about('captain', 'unhandled_messages', obj)).toHaveLength(1);
      expect(await sql('SELECT 1 FROM work_inbox_cursors WHERE objective_id = $1', [obj])).toHaveLength(0);
    }, TIMEOUT);

    test('a watch id reused by another project touches only its own work', async () => {
      const [mine, theirs] = [newId(), newId()];
      const rev = await take(mine);
      const theirRev = await take(theirs, {}, 'stranger', OTHER);
      const open = (who: string, obj: string, r: number, project: string, expires_at: string | null) =>
        wake(who, obj, r, 'external_subscription_open', { watch_id: 'shared-watch', expires_at }, project);
      const end = iso(24 * HOUR);
      expect((await open('worker', mine, rev, HOME, end)).ok).toBe(true);
      expect((await open('stranger', theirs, theirRev, OTHER, null)).ok).toBe(true);
      expect((await wake('stranger', theirs, theirRev, 'external_subscription_closed', { watch_id: 'shared-watch' }, OTHER)).ok).toBe(true);
      expect((await sql('SELECT status FROM work_watches WHERE objective_id = $1', [mine]))[0]!.status).toBe('open');
      const [watch] = await sql('SELECT expires_at FROM work_watches WHERE objective_id = $1', [mine]);
      expect(new Date(watch!.expires_at).toISOString()).toBe(end);
    }, TIMEOUT);

    test('a hold id used elsewhere or already released never reports a hold that was not placed', async () => {
      const [mine, theirs] = [newId(), newId()];
      const rev = await take(mine);
      const theirRev = await take(theirs, {}, 'stranger', OTHER);
      expect((await hold(mine, rev, 'shared-hold')).active_hold_count).toBe(1);
      const placed = await call('stranger', 'work_block', { ...base(theirs, OTHER), revision: theirRev, block_kind: 'protected_wait_or_hold', hold_id: 'shared-hold', reason: 'r', next_action_owner: 'o' });
      expect(placed.active_hold_count).toBe(1);
      expect((await hold(mine, rev, 'shared-hold')).active_hold_count).toBe(1);
      await sql('UPDATE work_holds SET active = false WHERE objective_id = $1', [mine]);
      expect((await hold(mine, rev, 'shared-hold')).code).toBe('ERR_ADMIN_ACTION_DENIED');
    }, TIMEOUT);

    test('a question must name an active hold of the same work', async () => {
      const obj = newId();
      const rev = await take(obj);
      await hold(obj, rev, 'hold-q', { waiting_on: 'owner_decision' });
      const ask = (hold_id: string) => call('captain', 'work_request_judgment', { ...base(obj), novel: true, prior_precedent_checked: true, novelty_justification: 'new', question: 'ship?', hold_id });
      expect((await ask('hold-elsewhere')).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect(await about('captain', 'unasked_owner_question', obj)).toHaveLength(1);
      expect((await ask('hold-q')).hold_id).toBe('hold-q');
      expect(await about('captain', 'unasked_owner_question', obj)).toHaveLength(0);
    }, TIMEOUT);

    test('pages neither skip nor repeat work created in the same instant, and a cursor belongs to its bucket', async () => {
      const ids = Array.from({ length: 7 }, newId);
      for (const id of ids) await create(id);
      await sql(`UPDATE work_objectives SET created_at = '2026-12-01 00:00:00.123456+00' WHERE objective_id = ANY($1::text[])`, [ids]);
      const seen: string[] = [];
      let cursor: string | undefined;
      let total: number | undefined;
      do {
        const page = await list('captain', 'unclaimed_ready', { limit: 3, ...(cursor ? { cursor } : {}) });
        expect(page.total_count).toBe(total ??= page.total_count);
        seen.push(...page.items.map((i: Body) => i.objective_id));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      expect(seen).toHaveLength(total!);
      expect(new Set(seen).size).toBe(total!);
      expect(ids.every((id) => seen.includes(id))).toBe(true);
      const { next_cursor } = await list('captain', 'unclaimed_ready', { limit: 1 });
      for (const bad of [{ bucket: 'expired_lease', cursor: next_cursor }, { bucket: 'impossible_event', cursor: next_cursor }, { bucket: 'unclaimed_ready', cursor: 'x' }]) {
        expect((await call('captain', 'work_list_actionable', bad)).code).toBe('ERR_ADMIN_ACTION_DENIED');
      }
      expect((await call('stranger', 'work_list_actionable', { bucket: 'unclaimed_ready', cursor: next_cursor })).items.filter((i: Body) => i.project_id !== OTHER)).toEqual([]);
    }, TIMEOUT);

    test('notices never extend a lease, and a recovery mode only takes work that its own sweep released', async () => {
      const obj = newId();
      const rev = await take(obj, { progress_grace_seconds: 1 });
      const lease = async () => (await sql('SELECT lease_expires_at, active FROM work_claims WHERE objective_id = $1', [obj]))[0];
      const before = await lease();
      await report(obj, rev);
      for (const kindOfNotice of ['message_delivered', 'status_ping', 'relay_notice']) expect((await wake('peer', obj, rev, kindOfNotice)).counts_as_progress).toBe(false);
      expect(await lease()).toEqual(before);
      await sql(`UPDATE work_objectives SET progress_deadline_at = now() - interval '1 second' WHERE objective_id = $1`, [obj]);
      expect((await sweepWorkGraph(engine)).stalled.map((s) => s.objective_id)).toContain(obj);
      const again = { ...base(obj), expected_revision: rev + 1, isolation_domain: `domain:${HOME}`, thread_id: 't', next_action_owner: 'peer', next_deadline_utc: iso(HOUR) };
      expect((await call('peer', 'work_claim', { ...again, claim_mode: 'recover_unbound_pickup' })).code).toBe('ERR_UNBOUND_PICKUP_DENIED');
      const taken = await ok('peer', 'work_claim', { ...again, claim_mode: 'recover_stalled_progress' });
      expect([taken.recovered_stalled_progress, taken.effect_count, taken.revision]).toEqual([true, 1, rev + 2]);
    }, TIMEOUT);

    test('a login limited to one isolation domain cannot read, claim or change work in another', async () => {
      const [mine, theirs] = [newId(), newId()];
      const DOMAINS = { isolation_domain: `domain:${HOME}` };
      await seedWorkPrincipals(engine, (['captain', 'engineer', 'verifier'] as const).map((role) => ({
        raw_token: token(`domain-${role}`), principal_id: `domain-${role}`, role, project_id: HOME, isolation_domains: [DOMAINS.isolation_domain],
        scopes: role === 'verifier' ? ['work_read', 'work_verify'] : ENGINEER,
      })));
      expect((await create(mine)).ok).toBe(true);
      expect((await create(theirs, { isolation_domain: 'domain:elsewhere', decision_context: { note: 'lighthouse' } })).ok).toBe(true);
      const claim = (objective: string, isolation_domain: string) => call('domain-engineer', 'work_claim', {
        ...base(objective), expected_revision: 1, isolation_domain, thread_id: 't', worker_operation_id: `op-${objective}`, next_action_owner: 'domain-engineer', next_deadline_utc: iso(HOUR),
      });
      const missing = await call('domain-engineer', 'work_get_status', base(newId()));
      for (const tool of ['work_get_status', 'work_get_decision_context']) {
        expect(await call('domain-engineer', tool, base(theirs))).toEqual(missing);
        expect((await call('domain-engineer', tool, base(mine))).ok).toBe(true);
      }
      for (const domain of [DOMAINS.isolation_domain, 'domain:elsewhere']) expect((await claim(theirs, domain)).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect((await wake('domain-captain', theirs, 1, 'message_delivered')).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      const { revision, digest } = await (async () => {
        const [rev, d] = [await take(theirs, { isolation_domain: 'domain:elsewhere' }), sha()];
        await attach(theirs, rev, d);
        await report(theirs, rev, { report_kind: 'verification_ready' });
        return { revision: rev, digest: d };
      })();
      const closing = { ...base(theirs), revision, verified_evidence_sha256: digest, verification_summary: 'checked' };
      expect((await call('domain-verifier', 'work_verify_close', closing)).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect((await stored(theirs)).state).toBe('verification_pending');
      expect((await claim(mine, DOMAINS.isolation_domain)).ok).toBe(true);
    }, TIMEOUT);

    test('a claim names the domain the work is stored in', async () => {
      const obj = newId();
      expect((await create(obj)).ok).toBe(true);
      const wrong = await call('worker', 'work_claim', {
        ...base(obj), expected_revision: 1, isolation_domain: 'domain:elsewhere', thread_id: 't', worker_operation_id: `op-${obj}`, next_action_owner: 'worker', next_deadline_utc: iso(HOUR),
      });
      expect(wrong.code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect(await take(obj)).toBe(2);
    }, TIMEOUT);

    test('a coordinator login pinned to one task or objective creates nothing outside it', async () => {
      const only = newId();
      const pinned = (id: string, pins: Body) => ({ raw_token: token(id), principal_id: id, role: 'captain', project_id: HOME, scopes: ENGINEER, ...pins });
      await seedWorkPrincipals(engine, [pinned('task-captain', { task_id: 'task-a' }), pinned('objective-captain', { objective_id: only })]);
      const other = newId();
      expect((await create(other, { task_id: 'task-b' }, 'task-captain')).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect((await create(other, {}, 'objective-captain')).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect(await sql('SELECT 1 FROM work_objectives WHERE objective_id = $1', [other])).toHaveLength(0);
      expect(await sql('SELECT 1 FROM work_outbox WHERE objective_id = $1', [other])).toHaveLength(0);
      const inherited = await create(other, { objective_id: undefined }, 'task-captain');
      expect(inherited.ok).toBe(true);
      expect((await stored(inherited.objective_id)).task_id).toBe('task-a');
      expect((await create(other, { objective_id: undefined, task_id: 'task-a' }, 'task-captain')).ok).toBe(true);
      expect((await create(only, {}, 'objective-captain')).ok).toBe(true);
    }, TIMEOUT);

    test('a login that names no project gets nothing', async () => {
      const obj = newId();
      expect((await create(obj, { decision_context: { note: 'lighthouse' } })).ok).toBe(true);
      await seedWorkPrincipals(engine, [{ raw_token: token('nowhere'), principal_id: 'nowhere', role: 'captain', project_id: null as unknown as string, scopes: ENGINEER }]);
      const claim = (objective: string) => call('nowhere', 'work_claim', {
        ...base(objective), expected_revision: 1, isolation_domain: `domain:${HOME}`, thread_id: 't', next_action_owner: 'nowhere', next_deadline_utc: iso(HOUR),
      });
      const absent = newId();
      const replies = [
        await call('nowhere', 'work_get_status', base(obj)), await call('nowhere', 'work_get_decision_context', base(obj)), await claim(obj), await claim(absent),
        await wake('nowhere', obj, 1, 'message_delivered'), await call('nowhere', 'work_list_actionable', {}),
        await call('nowhere', 'work_block', { ...base(obj), revision: 1, block_kind: 'protected_wait_or_hold', reason: 'x', next_action_owner: 'nowhere' }),
      ];
      expect(replies.map((r) => r.code)).toEqual(replies.map(() => 'ERR_BLANKET_DATA_DENIED'));
      expect(Number((await stored(obj)).revision)).toBe(1);
      expect(await sql('SELECT 1 FROM work_objectives WHERE objective_id = $1', [absent])).toHaveLength(0);
      expect(await sql('SELECT 1 FROM work_holds WHERE objective_id = $1', [obj])).toHaveLength(0);
    }, TIMEOUT);

    test('a login pinned to one task sees and changes only work that carries that task', async () => {
      const [untagged, tagged] = [newId(), newId()];
      const pinned = (id: string, role: string, scopes = ENGINEER) => ({ raw_token: token(id), principal_id: id, role, project_id: HOME, task_id: 'task-p', scopes });
      await seedWorkPrincipals(engine, [pinned('task-worker', 'engineer'), pinned('task-lead', 'captain')]);
      expect((await create(untagged, { decision_context: { note: 'lighthouse' } })).ok).toBe(true);
      expect((await create(tagged, { task_id: 'task-p' })).ok).toBe(true);
      const missing = await call('task-worker', 'work_get_status', base(newId()));
      for (const tool of ['work_get_status', 'work_get_decision_context']) expect(await call('task-worker', tool, base(untagged))).toEqual(missing);
      const claim = (objective: string) => call('task-worker', 'work_claim', {
        ...base(objective), expected_revision: 1, isolation_domain: `domain:${HOME}`, thread_id: 't', next_action_owner: 'task-worker', next_deadline_utc: iso(HOUR),
      });
      expect((await claim(untagged)).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect((await create(newId(), { depends_on: [untagged] }, 'task-lead')).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      const listed = (await ok('task-worker', 'work_list_actionable', { limit: 200 })).items.map((i: Body) => i.objective_id);
      expect([listed.includes(untagged), listed.includes(tagged)]).toEqual([false, true]);
      expect((await call('captain', 'work_block', { ...base(untagged), revision: 1, block_kind: 'protected_wait_or_hold', waiting_on: 'owner_decision', reason: 'x', next_action_owner: 'captain' })).ok).toBe(true);
      expect((await list('task-lead', 'unasked_owner_question', { limit: 200 })).items).toEqual([]);
      expect((await claim(tagged)).ok).toBe(true);
    }, TIMEOUT);

    test('handling a message creates no follow-up outside a pinned login', async () => {
      const [only, inTask] = [newId(), newId()];
      const pinned = (id: string, pins: Body) => ({ raw_token: token(id), principal_id: id, role: 'captain', project_id: HOME, scopes: ENGINEER, ...pins });
      await seedWorkPrincipals(engine, [pinned('objective-lead', { objective_id: only }), pinned('follow-lead', { task_id: 'task-f' })]);
      expect((await create(only)).ok).toBe(true);
      expect((await create(inTask, { task_id: 'task-f' })).ok).toBe(true);
      const escaped = newId();
      let followUp = '';
      for (const [who, obj, target] of [['objective-lead', only, escaped], ['follow-lead', inTask, undefined]] as const) {
        expect((await wake(who, obj, 1, 'inbound_message', { message_id: '7' })).ok).toBe(true);
        const handled = await wake(who, obj, 1, 'message_handled', { message_id: '7', follow_up_objective_id: target });
        expect(handled.code ?? 'ok').toBe(who === 'objective-lead' ? 'ERR_NOT_FOUND_OR_DENIED' : 'ok');
        followUp = handled.follow_up_objective_id;
      }
      expect(await sql('SELECT 1 FROM work_objectives WHERE objective_id = $1', [escaped])).toHaveLength(0);
      expect((await stored(followUp)).task_id).toBe('task-f');
      expect((await list('captain', 'unhandled_messages', { limit: 200 })).items.map((i: Body) => i.objective_id)).toContain(only);
    }, TIMEOUT);

    test('an observer cannot take released work through recovery', async () => {
      const obj = newId();
      const rev = await take(obj);
      await sql(`UPDATE work_objectives SET state = 'unclaimed', state_rank = 0, owner_principal = NULL, worker_principal = NULL, dispatched_at = now() - interval '1 hour' WHERE objective_id = $1`, [obj]);
      await sql('UPDATE work_claims SET active = false WHERE objective_id = $1', [obj]);
      const recover = (who: string) => call(who, 'work_recover_unclaimed', {
        ...base(obj), expected_revision: rev, isolation_domain: `domain:${HOME}`, thread_id: 't', worker_operation_id: `op2-${obj}`, next_action_owner: who, next_deadline_utc: iso(HOUR),
      });
      expect((await recover('bot')).code).toBe('ERR_SCOPE_DENIED');
      expect((await stored(obj)).state).toBe('unclaimed');
      expect((await recover('worker')).recovery_triggered).toBe(true);
    }, TIMEOUT);

    test('a repeated create never returns another project\'s stored reply, even for the same principal name', async () => {
      const [obj, event_id] = [newId(), `evt-${randomUUID()}`];
      await seedWorkPrincipals(engine, [HOME, OTHER].map((project_id, i) => ({ raw_token: token(`twin-${i}`), principal_id: 'twin', role: 'captain', project_id, scopes: ENGINEER })));
      const make = (who: string, project: string) => call(who, 'work_create_objective', { ...base(obj, project), event_id, isolation_domain: 'domain:shared' });
      expect((await make('twin-0', HOME)).ok).toBe(true);
      expect((await make('twin-0', HOME)).duplicate_suppressed).toBe(true);
      const elsewhere = await make('twin-1', OTHER);
      expect([elsewhere.ok, elsewhere.project_id, elsewhere.duplicate_suppressed]).toEqual([true, OTHER, false]);
      expect(JSON.stringify(elsewhere)).not.toContain(HOME);
    }, TIMEOUT);

    test('a colon in a name never hides another item\'s finding', async () => {
      const tail = randomUUID();
      const pairs = [[`obj-${tail}:x`, 'y'], [`obj-${tail}`, 'x:y'], [`obj-${tail}%3Ax`, 'y']] as const;
      for (const [obj, name] of pairs) {
        const { revision } = await finish(obj);
        expect((await wake('worker', obj, revision, 'external_subscription_open', { watch_id: name, expires_at: null })).ok).toBe(true);
        expect((await hold(obj, revision, name, { waiting_on: 'owner_decision' })).ok).toBe(true);
      }
      await sweepWorkGraph(engine);
      for (const kind of ['orphan_wait_detected', 'unbounded_wait_flagged']) {
        const rows = await sql('SELECT objective_id FROM work_events WHERE event_kind = $1 AND objective_id = ANY ($2::text[])', [kind, pairs.map(([obj]) => obj)]);
        expect([kind, rows.map((row) => row.objective_id).sort()]).toEqual([kind, pairs.map(([obj]) => obj).sort()]);
      }
    }, TIMEOUT);

    test('a colon in a name never makes two projects share a stored event', async () => {
      const [tail, event_id] = [newId(), `evt-${randomUUID()}`];
      const make = (who: string, project: string, objective: string, isolation_domain: string) =>
        call(who, 'work_create_objective', { ...base(objective, project), event_id, isolation_domain });
      expect((await make('captain', HOME, tail, 'domain:b1')).ok).toBe(true);
      expect((await make('stranger', OTHER, `b1:${tail}`, 'domain')).ok).toBe(true);
      const alerts = [[HOME, 'captain', tail, `x:y`], [OTHER, 'stranger', `b1:${tail}`, 'y']] as const;
      for (const [project, who, objective, alert_id] of alerts) {
        const reply = await call(who, 'work_record_wake_event', {
          ...base(objective, project), revision: 1, event_kind: 'message_alert', alert_id, preview_message_id: '1', observed_at_utc: iso(),
        });
        expect([reply.objective_id, reply.duplicate_suppressed]).toEqual([objective, false]);
      }
    }, TIMEOUT);

    test('an alert filed by a login with narrower limits neither blocks nor reveals one filed outside them', async () => {
      const [mine, theirs] = [newId(), newId()];
      const limited = (id: string, domain: string) => ({ raw_token: token(id), principal_id: id, role: 'observer', project_id: HOME, isolation_domains: [domain], scopes: ['work_read', 'work_claim'] });
      await seedWorkPrincipals(engine, [limited('bot-a', 'domain:a'), limited('bot-b', 'domain:b')]);
      expect((await create(mine, { isolation_domain: 'domain:a' })).ok).toBe(true);
      expect((await create(theirs, { isolation_domain: 'domain:b' })).ok).toBe(true);
      const alert = (who: string, objective: string, alert_id: string) => wake(who, objective, 1, 'external_alert', { alert_id, claimed_transition: 'pr_opened', claimed_revision: 1 });
      const [poisoned, used] = [`al-${randomUUID()}`, `al-${randomUUID()}`];
      expect((await alert('bot-a', theirs, poisoned)).code).toBe('ERR_NOT_FOUND_OR_DENIED');
      expect((await alert('bot-b', theirs, poisoned)).ok).toBe(true);
      expect((await alert('bot-b', theirs, used)).ok).toBe(true);
      expect((await alert('bot-a', mine, used)).ok).toBe(true);
      const seen = async (who: string) => JSON.stringify((await list(who, 'impossible_event', { limit: 200 })).items);
      expect(await seen('bot-b')).not.toContain(poisoned);
      expect(await seen('captain')).toContain(poisoned);
    }, TIMEOUT);

    test('evidence that lands between the overdue scan and its row lock keeps the work with its worker', async () => {
      const obj = newId();
      const rev = await take(obj, { state_update: 'acked' });
      expect((await attach(obj, rev, sha())).ok).toBe(true);
      await sql(`UPDATE work_objectives SET dispatched_at = now() - interval '1 hour' WHERE objective_id = $1`, [obj]);
      const stale = new Proxy(engine, {
        get: (target, key) => key !== 'transaction' ? Reflect.get(target, key) : (fn: (tx: BrainEngine) => Promise<unknown>) => target.transaction((tx) => fn(new Proxy(tx, {
          get: (inner, k) => {
            const value = Reflect.get(inner, k);
            if (k !== 'executeRaw') return typeof value === 'function' ? value.bind(inner) : value;
            return (q: string, p: unknown[]) => q.includes('o.pickup_grace_seconds) <= $1')
              ? inner.executeRaw('SELECT * FROM work_objectives WHERE objective_id = $1 FOR NO KEY UPDATE', [obj]) : inner.executeRaw(q, p);
          },
        }) as BrainEngine)),
      }) as BrainEngine;
      const swept = await sweepWorkGraph(stale);
      expect(swept.recovered).toEqual([]);
      expect(Number((await stored(obj)).revision)).toBe(rev);
      expect((await report(obj, rev)).ok).toBe(true);
    }, TIMEOUT);

    // PGLite runs one transaction at a time, so nothing can hold a lock beside it.
    if (kind === 'postgres') test('a notice does not wait for a transaction that holds the work', async () => {
      const obj = newId();
      const rev = await take(obj);
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked = () => {};
      const started = new Promise<void>((resolve) => { locked = resolve; });
      const holder = engine.transaction(async (tx) => {
        await tx.executeRaw('SELECT 1 FROM work_objectives WHERE objective_id = $1 FOR NO KEY UPDATE', [obj]);
        locked();
        await held;
      });
      await started;
      try {
        const reply = await Promise.race([wake('captain', obj, rev, 'message_delivered'), Bun.sleep(3000).then(() => ({ ok: 'waited' }))]);
        expect(reply.ok).toBe(true);
      } finally {
        release();
        await holder;
      }
    }, TIMEOUT);
  });
}
