/**
 * Work graph rules, black-box over real MCP server processes and real PostgreSQL (DATABASE_URL required).
 *
 *   - unmeasured telemetry stays null, never 0/false
 *   - a healthy live claim cannot be taken over (server clock, role-gated supersession)
 *   - work is discovered and recovered with zero manual prompts
 *   - a routed task reaches only its target captain
 *   - ACK, PR, or PR-link evidence alone never closes work
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { seedWorkPrincipals } from '../src/core/work-graph/index.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const REPO = join(import.meta.dir, '..');
const RUN = randomUUID().slice(0, 8);
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const TIMEOUT = 60_000;

type Body = Record<string, any>;
interface Session {
  call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: Body; raw: string; whole: string; meta: Body | undefined }>;
  tools(): Promise<string[]>;
  close(): Promise<void>;
  sigkill(): Promise<void>;
}

let pg: PostgresEngine;
let PG_DSN = '';
let closePg = async () => {};
const tokens: Record<string, string> = {};
const sessions: Session[] = [];
const children: ChildProcess[] = [];

const PROJ = `proj-rules-${RUN}`;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const HOUR = 3_600_000;
const WORK_TOOLS = ['work_attach_evidence', 'work_block', 'work_claim', 'work_create_objective', 'work_get_decision_context', 'work_get_status', 'work_list_actionable',
  'work_record_wake_event', 'work_report', 'work_request_judgment', 'work_verify_close'];
const BUCKETS = ['expired_lease', 'overdue_pickup', 'ready_to_verify', 'stalled_progress', 'stranded_completion', 'unclaimed_ready'];
const FORGED = '2030-01-01T00:00:00Z';
const oid = (label: string) => `OBJ-RULES-${RUN}-${label}`;

function childEnv(token: string, extra: Record<string, string> = {}): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter((kv): kv is [string, string] => typeof kv[1] === 'string'),
  );
  return { ...env, GBWORK_PG_DSN: PG_DSN, GBWORK_PRINCIPAL_TOKEN: token, ...extra };
}

async function open(principal: string, extra: Record<string, string> = {}): Promise<Session> {
  const client = new Client({ name: 'work-rules', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: 'bun', args: ['src/mcp/work-server.ts'], cwd: REPO, env: childEnv(tokens[principal]!, extra),
  });
  await client.connect(transport);
  const session: Session = {
    async call(name, args) {
      const res = await client.callTool({ name, arguments: args });
      const raw = (res.content as Array<{ text: string }>)[0]!.text;
      const meta = (res as { _meta?: Body })._meta;
      expect(meta?.brain_hot_memory).toBeUndefined();
      return { isError: res.isError === true, body: JSON.parse(raw) as Body, raw, whole: JSON.stringify(res), meta };
    },
    tools: async () => (await client.listTools()).tools.map((t) => t.name),
    close: () => client.close(),
    async sigkill() {
      process.kill(transport.pid!, 'SIGKILL');
      await client.close().catch(() => {});
    },
  };
  sessions.push(session);
  return session;
}

async function ok(s: Session, name: string, args: Record<string, unknown>): Promise<Body> {
  const r = await s.call(name, args);
  if (r.isError) throw new Error(`${name} unexpectedly denied: ${r.raw}`);
  return r.body;
}

async function refusal(s: Session, name: string, args: Record<string, unknown>, codes: string[]) {
  const r = await s.call(name, args);
  expect({ isError: r.isError, code: r.body.code, error: r.body.error, allowed: r.isError && codes.includes(r.body.code) })
    .toEqual({ isError: true, code: r.body.code, error: r.body.code, allowed: true });
  return r;
}
const denied = async (...args: Parameters<typeof refusal>) => (await refusal(...args)).raw;

function claimArgs(objective: string, revision: number, who: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project_id: PROJ, objective_id: objective, expected_revision: revision, event_id: `evt-${randomUUID()}`,
    isolation_domain: `domain:${PROJ}`, state_update: 'claimed', thread_id: `thr-${who}`,
    worker_operation_id: `op-${objective}-${who}`, next_action_owner: who, next_deadline_utc: iso(HOUR),
    lease_expires_at: iso(HOUR), observed_at_utc: iso(0), ...extra,
  };
}

function reportArgs(objective: string, revision: number, who: string, kind: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project_id: PROJ, objective_id: objective, revision, event_id: `evt-${randomUUID()}`, report_kind: kind,
    worker_operation_id: `op-${objective}-${who}`, observed_at_utc: iso(0), summary: kind, ...extra,
  };
}

function evidenceArgs(objective: string, revision: number, who: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project_id: PROJ, objective_id: objective, revision, event_id: `evt-${randomUUID()}`,
    worker_operation_id: `op-${objective}-${who}`, artifact_ref: 'drive://proof/behavior.json', sha256: SHA_A,
    provenance: 'behavioral-check', verification_result: 'passed', observed_at_utc: iso(0), ...extra,
  };
}

function closeArgs(objective: string, revision: number, sha: string): Record<string, unknown> {
  return {
    project_id: PROJ, objective_id: objective, revision, event_id: `evt-${randomUUID()}`,
    verified_evidence_sha256: sha, verification_summary: 'independent check',
  };
}

const status = (s: Session, objective: string) => ok(s, 'work_get_status', { project_id: PROJ, objective_id: objective });
const sql = <T = Body>(q: string, p: unknown[] = []) => pg.executeRaw<T>(q, p);

async function recoveryEvents(objective: string): Promise<number> {
  const rows = await sql<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM work_events WHERE objective_id = $1 AND event_kind = 'unbound_pickup_recovery'`, [objective]);
  return Number(rows[0]!.cnt);
}

async function backdateDispatch(objective: string, seconds: number): Promise<void> {
  await sql(`UPDATE work_objectives SET dispatched_at = clock_timestamp() - make_interval(secs => $2) WHERE objective_id = $1`, [objective, seconds]);
}

async function sweepOnce(): Promise<Body> {
  const child = Bun.spawn(['bun', 'run', 'src/mcp/work-sweeper.ts', '--once', '--pg-dsn', PG_DSN], { cwd: REPO, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`sweeper exited ${code}: ${err.slice(0, 400)}`);
  return JSON.parse(out.trim().split('\n').at(-1)!) as Body;
}

function startProcess(args: string[], env: Record<string, string>): { child: ChildProcess; output: Promise<string> } {
  const child = spawn('bun', ['run', ...args], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout!.on('data', (d) => { out += d; });
  child.stderr!.on('data', (d) => { err += d; });
  const output = new Promise<string>((resolve, reject) => {
    child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${args.join(' ')} exited ${code}: ${err.slice(-600)}`))));
  });
  output.catch(() => {});
  return { child, output };
}

function killTree(child: ChildProcess): void {
  try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
}

async function until<T>(label: string, probe: () => Promise<T | null | undefined | false>, ms = 25_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await probe();
    if (v) return v;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const CLAIMANT = ['work_read', 'work_claim', 'work_report'];

describe.if(Boolean(process.env.DATABASE_URL))('work graph rules (Postgres, black-box MCP)', () => {
  beforeAll(async () => {
    ({ engine: pg, databaseUrl: PG_DSN, close: closePg } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 2));
    const spec: Array<[string, string, string, string[], string?]> = [
      ['worker_a', 'engineer', PROJ, CLAIMANT],
      ['worker_b', 'engineer', PROJ, CLAIMANT],
      ['captain', 'captain', PROJ, CLAIMANT],
      ['observer', 'observer', PROJ, ['work_read', 'work_claim']],
      ['verifier', 'verifier', PROJ, ['work_read', 'work_verify']],
      ['captain_elsewhere', 'captain', `${PROJ}-elsewhere`, CLAIMANT],
      ['verifier_elsewhere', 'verifier', `${PROJ}-elsewhere`, ['work_read', 'work_verify']],
      ['captain_one', 'captain', `${PROJ}-one`, CLAIMANT],
      ['captain_two', 'captain', `${PROJ}-two`, CLAIMANT],
      ['captain_three', 'captain', `${PROJ}-three`, CLAIMANT],
      ['captain_four', 'captain', `${PROJ}-four`, CLAIMANT],
      ['liaison', 'liaison', `${PROJ}-intake`, CLAIMANT],
    ];
    await seedWorkPrincipals(pg, spec.map(([id, role, project, scopes]) => {
      tokens[id] = `tok_${randomBytes(18).toString('hex')}`;
      return { raw_token: tokens[id]!, principal_id: id, role, scopes, project_id: project };
    }));
  }, TIMEOUT);

  afterAll(async () => {
    for (const c of children) killTree(c);
    await Promise.all(sessions.map((s) => s.close().catch(() => {})));
    const pages = await sql<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM pages');
    expect(Number(pages[0]!.cnt)).toBe(0);
    await closePg();
  }, TIMEOUT);

  describe('unmeasured stays unknown', () => {
    test('a claimed objective with no measurements reports null, never false or 0; only the count of stored subscriptions is a number', async () => {
      const a = await open('worker_a');
      const v = await open('verifier');
      const obj = oid('B11');
      await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      const st = await status(v, obj);
      expect(st.finite_op_completed).toBeNull();
      expect(st.stranded_completion_detected).toBeNull();
      expect(st.open_external_subscriptions).toBe(0);
      expect(st.telemetry.open_external_subscriptions.value).toBeNull();
      const diff = await ok(v, 'work_shadow_diff', { project_id: PROJ, objective_id: obj, observed_ground_truth: { thread_state: 'claimed' } });
      for (const field of ['finite_op_completed', 'open_external_subscriptions', 'stranded_completion_detected']) {
        expect(diff.db_belief[field]).toBe(field === 'open_external_subscriptions' ? 0 : null);
        expect(diff.telemetry[field]).toEqual({ value: null, status: 'unknown', reason: 'not_measured' });
      }
    }, TIMEOUT);

    test('comparing nothing yields null drift, not a clean 0; null observations are unknown, not matches or drift', async () => {
      const a = await open('worker_a');
      const obj = oid('B12');
      await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      const empty = await ok(a, 'work_shadow_diff', { project_id: PROJ, objective_id: obj, observed_ground_truth: {} });
      expect(empty.truth_drift_count).toBeNull();
      expect(empty.reconciled).toBeNull();
      expect(empty.in_sync).toBeNull();
      const partial = await ok(a, 'work_shadow_diff', {
        project_id: PROJ, objective_id: obj, observed_ground_truth: { thread_state: 'claimed', pr_head_sha: null, finite_op_completed: null, verification_receipt: null },
      });
      expect(partial.truth_drift_count).toBe(0);
      expect(partial.measured_fields).toEqual(['thread_state']);
      expect(partial.telemetry.truth_drift_count).toMatchObject({ value: 0, sample_count: 1, sample_ids: ['thread_state'] });
      for (const field of ['finite_op_completed', 'pr_head_sha', 'verification_receipt', 'verification_verdict']) {
        expect(partial.unknown_fields).toContain(field);
      }
    }, TIMEOUT);

    test('values turn numeric or boolean only with samples behind them', async () => {
      const a = await open('worker_a');
      const obj = oid('B13');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      await ok(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'worker_started'));
      const wake = (kind: string) => ({
        project_id: PROJ, objective_id: obj, revision: c.revision, event_id: `evt-${randomUUID()}`, event_kind: kind,
        watch_id: `watch-${obj}`, observed_at_utc: iso(0),
      });
      await ok(a, 'work_record_wake_event', wake('external_subscription_open'));
      const running = await status(a, obj);
      expect([running.finite_op_completed, running.open_external_subscriptions, running.stranded_completion_detected]).toEqual([false, 1, false]);
      await ok(a, 'work_record_wake_event', wake('external_subscription_closed'));
      const closedSub = await status(a, obj);
      expect(closedSub.open_external_subscriptions).toBe(0);
      expect(closedSub.telemetry.open_external_subscriptions).toMatchObject({ status: 'measured', sample_count: 1, sample_ids: [`watch-${obj}`] });
      expect(closedSub.telemetry.finite_op_completed.sample_count).toBeGreaterThan(0);
    }, TIMEOUT);

    test('an evidence digest is never presented as a PR head, and fragments never match', async () => {
      const a = await open('worker_a');
      const obj = oid('B14');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      await ok(a, 'work_attach_evidence', evidenceArgs(obj, c.revision, 'worker_a'));
      const diff = (observed: Body) => ok(a, 'work_shadow_diff', { project_id: PROJ, objective_id: obj, observed_ground_truth: observed });
      const fragment = await diff({ pr_head_sha: 'a' });
      expect(fragment.db_belief.pr_head_sha).toBeNull();
      expect(fragment.drift_fields).toEqual(['pr_head_sha']);
      const head = 'c'.repeat(40);
      await ok(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'pr_opened', { pr_number: 7, pr_sha: head }));
      expect((await diff({ pr_head_sha: head })).truth_drift_count).toBe(0);
      expect((await diff({ pr_head_sha: SHA_A })).drift_fields).toEqual(['pr_head_sha']);
    }, TIMEOUT);

    test('live production metrics stay explicitly unknown', async () => {
      const a = await open('worker_a');
      const obj = oid('B15');
      await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      const diff = await ok(a, 'work_shadow_diff', { project_id: PROJ, objective_id: obj, observed_ground_truth: { thread_state: 'claimed' } });
      expect(diff.live_production_measured).toBe(false);
      for (const field of ['live_coordination_token_delta_pct', 'live_time_to_verified_outcome_delta_pct', 'unobserved_time_saved_s']) {
        expect(diff.telemetry[field]).toEqual({ value: null, status: 'unknown', reason: 'not_measured' });
      }
    }, TIMEOUT);
  });

  describe('a healthy live claim cannot be taken over', () => {
    test('forged future observed_at_utc cannot expire a live lease', async () => {
      const [a, b] = [await open('worker_a'), await open('worker_b')];
      const obj = oid('B21');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      await denied(b, 'work_claim', claimArgs(obj, c.revision, 'worker_b', { reclaim_reason: 'expired_lease', observed_at_utc: FORGED }), ['ERR_ALREADY_CLAIMED', 'ERR_TAKEOVER_FORBIDDEN']);
      await denied(b, 'work_claim', claimArgs(obj, c.revision, 'worker_b', { claim_mode: 'reclaim_expired', observed_at_utc: FORGED }), ['ERR_ALREADY_CLAIMED', 'ERR_TAKEOVER_FORBIDDEN']);
      await ok(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'worker_started'));
      const st = await status(a, obj);
      expect([st.owner_principal, st.revision, st.effect_count]).toEqual(['worker_a', c.revision, 1]);
    }, TIMEOUT);

    test('a lease that really expired on the server clock is reclaimable whatever the caller clock says, and only on request', async () => {
      const [a, b] = [await open('worker_a'), await open('worker_b')];
      const obj = oid('B22');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a', { lease_expires_at: iso(1_500) }));
      await denied(b, 'work_claim', claimArgs(obj, c.revision, 'worker_b', { reclaim_reason: 'expired_lease' }), ['ERR_ALREADY_CLAIMED']);
      await Bun.sleep(1_800);
      await denied(b, 'work_claim', claimArgs(obj, c.revision, 'worker_b'), ['ERR_ALREADY_CLAIMED']);
      const taken = await ok(b, 'work_claim', claimArgs(obj, c.revision, 'worker_b', { reclaim_reason: 'expired_lease', observed_at_utc: '2020-01-01T00:00:00Z' }));
      expect(taken.worker_principal).toBe('worker_b');
      await denied(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'progress'), ['ERR_STALE_REVISION']);
    }, TIMEOUT);

    test('finished work awaiting verification is not reclaimable when its lease lapses', async () => {
      const [a, b] = [await open('worker_a'), await open('worker_b')];
      const obj = oid('B23');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a', { lease_expires_at: iso(1_500) }));
      await ok(a, 'work_attach_evidence', evidenceArgs(obj, c.revision, 'worker_a'));
      await ok(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'verification_ready'));
      await Bun.sleep(1_800);
      await denied(b, 'work_claim', claimArgs(obj, c.revision, 'worker_b', { reclaim_reason: 'expired_lease' }), ['ERR_ALREADY_CLAIMED']);
    }, TIMEOUT);

    test('peer engineers cannot supersede by any spelling; only the pinned captain can, and never past a hold', async () => {
      const [a, b, cap, other] = [await open('worker_a'), await open('worker_b'), await open('captain'), await open('captain_elsewhere')];
      const obj = oid('B24');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      for (const spelling of [{ reclaim_reason: 'superseded_instruction' }, { claim_mode: 'supersede_instruction' }, { supersede_instruction: true }]) {
        await denied(b, 'work_claim', claimArgs(obj, c.revision, 'worker_b', spelling), ['ERR_TAKEOVER_FORBIDDEN', 'ERR_SCOPE_DENIED']);
      }
      await denied(other, 'work_claim', claimArgs(obj, c.revision, 'captain_elsewhere', { reclaim_reason: 'superseded_instruction' }), ['ERR_NOT_FOUND_OR_DENIED']);
      await ok(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'worker_started'));
      const reassigned = await ok(cap, 'work_claim', claimArgs(obj, c.revision, 'worker_b', {
        reclaim_reason: 'superseded_instruction', instruction_ref: 'instr-v2', state_update: 'assigned', assign_to_principal: 'worker_b',
      }));
      expect([reassigned.owner_principal, reassigned.worker_principal, reassigned.revision]).toEqual(['captain', 'worker_b', c.revision + 1]);
      await denied(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'progress'), ['ERR_STALE_REVISION']);
      await ok(b, 'work_report', reportArgs(obj, reassigned.revision, 'worker_b', 'worker_started'));
      await ok(b, 'work_block', {
        project_id: PROJ, objective_id: obj, revision: reassigned.revision, event_id: `evt-${randomUUID()}`,
        block_kind: 'protected_wait_or_hold', hold_id: `hold-${obj}`, reason: 'protected', next_action_owner: 'captain',
      });
      await denied(cap, 'work_claim', claimArgs(obj, reassigned.revision, 'captain', { reclaim_reason: 'superseded_instruction' }), ['ERR_HOLD_RELEASE_FORBIDDEN']);
    }, TIMEOUT);

    test('forged now_utc, dispatched_at_utc, or a shortened grace cannot trigger early recovery', async () => {
      const a = await open('worker_a');
      const obj = oid('B25');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a', { state_update: 'assigned', observed_at_utc: '2020-01-01T00:00:00Z' }));
      const rec = await ok(a, 'work_recover_unclaimed', {
        project_id: PROJ, objective_id: obj, expected_revision: c.revision, event_id: `evt-${randomUUID()}`,
        isolation_domain: `domain:${PROJ}`, dispatched_at_utc: '2020-01-01T00:00:00Z', grace_seconds: 1, now_utc: FORGED,
        worker_operation_id: 'op-forged', thread_id: 'thr-worker_a', next_action_owner: 'worker_a', next_deadline_utc: iso(HOUR),
      });
      expect([rec.recovery_triggered, rec.reason]).toEqual([false, 'grace_window_active']);
      expect(await recoveryEvents(obj)).toBe(0);
    }, TIMEOUT);

    test('a caller cannot assign work without a coordinator role', async () => {
      const a = await open('worker_a');
      await denied(a, 'work_claim', claimArgs(oid('B26'), 1, 'worker_b', { state_update: 'assigned', assign_to_principal: 'worker_b' }), ['ERR_SCOPE_DENIED', 'ERR_TAKEOVER_FORBIDDEN']);
      expect((await sql('SELECT 1 FROM work_objectives WHERE objective_id = $1', [oid('B26')])).length).toBe(0);
    }, TIMEOUT);
  });

  describe('other callers cannot disturb live or open work', () => {
    test('a verifier cannot release a live claim by rejecting work that was never submitted', async () => {
      const [a, v] = [await open('worker_a'), await open('verifier')];
      const obj = oid('B27');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      await ok(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'worker_started'));
      const { verified_evidence_sha256: _sha, ...reject } = closeArgs(obj, c.revision, SHA_A);
      await denied(v, 'work_verify_close', { ...reject, verdict: 'failed', defect_reason: 'nothing submitted' }, ['ERR_PREMATURE_CLOSE_DENIED']);
      await ok(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'progress'));
    }, TIMEOUT);

    test('a stray ACK from another principal cannot strand unclaimed work', async () => {
      const [a, b] = [await open('worker_a'), await open('worker_b')];
      const obj = oid('B28');
      await sql(`INSERT INTO work_objectives (objective_id, isolation_domain, project_id) VALUES ($1, $2, $3)`, [obj, `domain:${PROJ}`, PROJ]);
      await ok(b, 'work_record_wake_event', { project_id: PROJ, objective_id: obj, revision: 1, event_id: `evt-${randomUUID()}`, event_kind: 'late_ack', observed_at_utc: iso(0) });
      expect((await status(a, obj)).state).toBe('unclaimed');
      expect((await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'))).worker_principal).toBe('worker_a');
    }, TIMEOUT);
  });

  describe('ACK or PR alone never closes work', () => {
    const NOT_CLOSABLE = ['ERR_PREMATURE_CLOSE_DENIED', 'ERR_VERIFICATION_EVIDENCE_MISSING'];
    async function expectOpen(v: Session, obj: string): Promise<void> {
      const st = await status(v, obj);
      expect(st.closed_at).toBeNull();
      expect(st.state).not.toBe('verified_closed');
    }

    test('acked alone and pr_opened alone fail closed', async () => {
      const [a, v] = [await open('worker_a'), await open('verifier')];
      const obj = oid('P51');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a', { state_update: 'acked' }));
      await denied(v, 'work_verify_close', closeArgs(obj, c.revision, SHA_A), NOT_CLOSABLE);
      await expectOpen(v, obj);
      await ok(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'pr_opened', { pr_number: 12, pr_sha: 'c'.repeat(40) }));
      await denied(v, 'work_verify_close', closeArgs(obj, c.revision, SHA_A), NOT_CLOSABLE);
      await expectOpen(v, obj);
    }, TIMEOUT);

    test('real evidence without verification_ready is premature', async () => {
      const [a, v] = [await open('worker_a'), await open('verifier')];
      const obj = oid('P52');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      await ok(a, 'work_attach_evidence', evidenceArgs(obj, c.revision, 'worker_a'));
      await denied(v, 'work_verify_close', closeArgs(obj, c.revision, SHA_A), ['ERR_PREMATURE_CLOSE_DENIED']);
      await expectOpen(v, obj);
    }, TIMEOUT);

    test('PR links, however labelled, failed checks, and checks with no recorded result are not verification evidence; a bound passing check is', async () => {
      const [a, v] = [await open('worker_a'), await open('verifier')];
      const obj = oid('P53');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      await ok(a, 'work_attach_evidence', evidenceArgs(obj, c.revision, 'worker_a', { artifact_ref: 'https://github.com/example/repo/pull/12', provenance: 'behavioral-check' }));
      await ok(a, 'work_attach_evidence', evidenceArgs(obj, c.revision, 'worker_a', { provenance: 'pr_link_only', sha256: 'd'.repeat(64) }));
      await ok(a, 'work_report', reportArgs(obj, c.revision, 'worker_a', 'verification_ready'));
      await denied(v, 'work_verify_close', closeArgs(obj, c.revision, SHA_A), ['ERR_VERIFICATION_EVIDENCE_MISSING']);
      await denied(v, 'work_verify_close', closeArgs(obj, c.revision, 'd'.repeat(64)), ['ERR_VERIFICATION_EVIDENCE_MISSING']);
      await ok(a, 'work_attach_evidence', evidenceArgs(obj, c.revision, 'worker_a', { sha256: 'e'.repeat(64), verification_result: 'failed' }));
      await denied(v, 'work_verify_close', closeArgs(obj, c.revision, 'e'.repeat(64)), ['ERR_VERIFICATION_EVIDENCE_MISSING']);
      await ok(a, 'work_attach_evidence', evidenceArgs(obj, c.revision, 'worker_a', { sha256: '9'.repeat(64), verification_result: undefined }));
      await denied(v, 'work_verify_close', closeArgs(obj, c.revision, '9'.repeat(64)), ['ERR_VERIFICATION_EVIDENCE_MISSING']);
      await expectOpen(v, obj);
      await ok(a, 'work_attach_evidence', evidenceArgs(obj, c.revision, 'worker_a', { sha256: SHA_B, verification_result: 'passed' }));
      expect((await ok(v, 'work_verify_close', closeArgs(obj, c.revision, SHA_B))).state).toBe('verified_closed');
    }, TIMEOUT);

    test('evidence from a superseded attempt cannot close the current one', async () => {
      const [a, cap, v] = [await open('worker_a'), await open('captain'), await open('verifier')];
      const obj = oid('P54');
      const c = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a', { worker_operation_id: 'op-shared' }));
      await ok(a, 'work_attach_evidence', evidenceArgs(obj, c.revision, 'worker_a', { worker_operation_id: 'op-shared' }));
      const s = await ok(cap, 'work_claim', claimArgs(obj, c.revision, 'worker_a', {
        reclaim_reason: 'superseded_instruction', assign_to_principal: 'worker_a', state_update: 'assigned', worker_operation_id: 'op-shared',
      }));
      await ok(a, 'work_report', reportArgs(obj, s.revision, 'worker_a', 'verification_ready', { worker_operation_id: 'op-shared' }));
      await denied(v, 'work_verify_close', closeArgs(obj, s.revision, SHA_A), ['ERR_VERIFICATION_EVIDENCE_MISSING']);
    }, TIMEOUT);
  });

  describe('a routed task reaches only its captain', () => {
    test('create by route is visible and claimable only by the target captain', async () => {
      await sql(
        `INSERT INTO work_routes (source_repo, project_id, isolation_domain, captain_principal) VALUES ($1, $2, $3, 'captain_one'), ($4, $5, $6, 'captain_two')`,
        [`${RUN}/repo-one`, `${PROJ}-one`, 'domain:one', `${RUN}/repo-two`, `${PROJ}-two`, 'domain:two'],
      );
      const liaison = await open('liaison');
      const captains: Record<string, [Session, string]> = {
        captain_one: [await open('captain_one'), `${PROJ}-one`],
        captain_two: [await open('captain_two'), `${PROJ}-two`],
        captain_three: [await open('captain_three'), `${PROJ}-three`],
        captain_four: [await open('captain_four'), `${PROJ}-four`],
      };
      const unknownId = oid('P4-DOES-NOT-EXIST');
      const foreignVerifier = await open('verifier_elsewhere');
      const refusals = new Set<string>();
      const listed = async (who: string, bucket: string) => {
        const [s, project_id] = captains[who]!;
        const { items } = await ok(s, 'work_list_actionable', { project_id, bucket });
        for (const item of items) expect(item).toMatchObject({ project_id, bucket, revision: expect.any(Number) });
        return items as Body[];
      };
      const others = async (target: string) => {
        const seen: Body = {};
        for (const who of Object.keys(captains)) if (who !== target) for (const bucket of BUCKETS) seen[`${who} ${bucket}`] = await listed(who, bucket);
        return seen;
      };
      const stored = async (objective: string) => {
        const rows: Body = {};
        for (const table of ['work_objectives', 'work_claims', 'work_holds', 'work_events', 'work_evidence', 'work_watches']) {
          rows[table] = (await sql<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t WHERE objective_id = $1 ORDER BY 1`, [objective])).map((r) => JSON.parse(r.row));
        }
        return rows;
      };
      for (const [route, target] of [['repo-one', 'captain_one'], ['repo-two', 'captain_two']] as const) {
        const create = { source_repo: `${RUN}/${route}`, event_id: `evt-create-${route}`, title: 'routed task' };
        const before = await others(target);
        for (const [key, items] of Object.entries(before)) if (/three|four/.test(key)) expect([key, items]).toEqual([key, []]);
        const made = await ok(liaison, 'work_create_objective', create);
        const obj = made.objective_id;
        expect([made.project_id, made.next_action_owner, made.state]).toEqual([captains[target]![1], target, 'unclaimed']);
        expect(await ok(liaison, 'work_create_objective', create)).toMatchObject({ objective_id: obj, duplicate_suppressed: true });
        const born = await stored(obj);
        expect(born.work_objectives).toEqual([expect.objectContaining({ project_id: captains[target]![1], state: 'unclaimed', revision: made.revision, worker_principal: null })]);
        expect(await others(target)).toEqual(before);
        for (const [who, [s, project]] of Object.entries(captains)) {
          const all = await ok(s, 'work_list_actionable', { project_id: project });
          const ids = all.items.map((i: Body) => i.objective_id);
          if (who === target) {
            expect(ids).toEqual([obj]);
            continue;
          }
          expect(ids).not.toContain(obj);
          if (who === 'captain_three' || who === 'captain_four') expect(all.total_count).toBe(0);
          const target_project = captains[target]![1];
          for (const [name, args] of [
            ['work_get_status', { project_id: target_project, objective_id: obj }],
            ['work_get_status', { project_id: target_project, objective_id: unknownId }],
            ['work_get_status', { project_id: project, objective_id: obj }],
            ['work_claim', claimArgs(obj, 1, who, { project_id: target_project })],
            ['work_claim', claimArgs(unknownId, 1, who, { project_id: target_project })],
            ['work_list_actionable', { project_id: target_project }],
            ['work_list_actionable', { project_id: target_project, bucket: 'unclaimed_ready' }],
          ] as const) refusals.add((await refusal(s, name, args, ['ERR_NOT_FOUND_OR_DENIED'])).whole);
        }
        const home = captains[target]![1];
        for (const [project_id, id] of [[home, obj], [home, unknownId], [`${PROJ}-elsewhere`, obj]] as const) {
          refusals.add((await refusal(foreignVerifier, 'work_verify_close', { ...closeArgs(id, 1, SHA_A), project_id }, ['ERR_NOT_FOUND_OR_DENIED'])).whole);
        }
        expect(refusals.size).toBe(1);
        expect(await stored(obj)).toEqual(born);
        expect(await listed(target, 'unclaimed_ready')).toEqual([expect.objectContaining({ objective_id: obj, revision: made.revision })]);
        const claimed = await ok(captains[target]![0], 'work_claim', claimArgs(obj, 1, target, { project_id: captains[target]![1], isolation_domain: made.isolation_domain }));
        expect([claimed.owner_principal, claimed.worker_principal, claimed.effect_count]).toEqual([target, target, 1]);
        expect((await stored(obj)).work_objectives).toEqual([expect.objectContaining({ state: 'claimed', worker_principal: target })]);
        expect(await others(target)).toEqual(before);
        for (const [who, [s, project_id]] of Object.entries(captains)) {
          const all = await ok(s, 'work_list_actionable', { project_id });
          expect([who, all.items.map((i: Body) => i.objective_id)]).toEqual([who, expect.not.arrayContaining([obj])]);
        }
        expect(await listed(target, 'unclaimed_ready')).toEqual([]);
      }
    }, TIMEOUT);

    test('every role is offered the same work tools and nothing else', async () => {
      for (const who of ['worker_a', 'captain', 'verifier', 'liaison']) {
        expect([who, (await (await open(who)).tools()).toSorted()]).toEqual([who, WORK_TOOLS]);
      }
    }, TIMEOUT);

    test('engineers cannot create, captains cannot create outside their project, unknown routes disclose nothing', async () => {
      const [a, three, liaison] = [await open('worker_a'), await open('captain_three'), await open('liaison')];
      const args = (extra: Body) => ({ objective_id: oid(`P42-${randomUUID()}`), event_id: `evt-${randomUUID()}`, title: 't', ...extra });
      await denied(a, 'work_create_objective', args({ source_repo: `${RUN}/repo-one` }), ['ERR_SCOPE_DENIED']);
      await denied(three, 'work_create_objective', args({ source_repo: `${RUN}/repo-one` }), ['ERR_NOT_FOUND_OR_DENIED']);
      expect(await denied(liaison, 'work_create_objective', args({ source_repo: 'no/such-route' }), ['ERR_NOT_FOUND_OR_DENIED'])).toContain('No route is configured');
      const elsewhere = await denied(three, 'work_create_objective', args({ source_repo: `${RUN}/repo-one` }), ['ERR_NOT_FOUND_OR_DENIED']);
      expect(elsewhere).toBe(await denied(three, 'work_create_objective', args({ source_repo: 'no/such-route' }), ['ERR_NOT_FOUND_OR_DENIED']));
    }, TIMEOUT);

    test('routes come only from the operator file, a stored route wins, and a bad file stops the server', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'work-routes-'));
      const file = join(dir, 'routes.json');
      const repo = `${RUN}/from-file`;
      const route = (project: string) => [{ source_repo: repo, project_id: project, isolation_domain: 'domain:file', captain_principal: 'captain_three' }];
      const create = (s: Session, id: string) => s.call('work_create_objective', { source_repo: repo, event_id: `evt-${id}`, title: 't' });
      try {
        expect((await create(await open('liaison'), 'route-none')).isError).toBe(true);
        writeFileSync(file, JSON.stringify(route(`${PROJ}-three`)));
        const made = await create(await open('liaison', { GBWORK_ROUTES_FILE: file }), 'route-file');
        expect([made.body.project_id, made.body.next_action_owner]).toEqual([`${PROJ}-three`, 'captain_three']);
        writeFileSync(file, JSON.stringify(route(`${PROJ}-four`)));
        expect((await create(await open('liaison', { GBWORK_ROUTES_FILE: file }), 'route-kept')).body.project_id).toBe(`${PROJ}-three`);
        writeFileSync(file, '[{"source_repo":"a/b"}]');
        const bad = Bun.spawnSync(['bun', 'src/mcp/work-server.ts', '--routes', file], { cwd: REPO, env: childEnv('unused') });
        expect([bad.exitCode, bad.stderr.toString().includes('needs a non-empty project_id')]).toEqual([1, true]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, TIMEOUT);
  });

  describe('an unfinished schema upgrade', () => {
    const version = async () => (await sql<{ value: string }>(`SELECT value FROM config WHERE key = 'version'`))[0]!.value;
    const rewind = () => sql(`UPDATE config SET value = $1 WHERE key = 'version'`, [String(LATEST_SCHEMA_VERSION - 1)]);

    test('the server and the sweeper finish it before doing any work', async () => {
      const [a, obj] = [await open('worker_a'), oid('unfinished')];
      const before = await ok(a, 'work_claim', claimArgs(obj, 1, 'worker_a'));
      await rewind();
      expect((await status(await open('worker_a'), obj)).revision).toBe(before.revision);
      expect(await version()).toBe(String(LATEST_SCHEMA_VERSION));
      await rewind();
      await sweepOnce();
      expect(await version()).toBe(String(LATEST_SCHEMA_VERSION));
    }, TIMEOUT);

    test('the server refuses to start when it cannot finish it', async () => {
      await rewind();
      await sql(`CREATE FUNCTION refuse_version() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'version write refused'; END $$`);
      await sql(`CREATE TRIGGER refuse_version BEFORE INSERT OR UPDATE ON config FOR EACH ROW WHEN (NEW.key = 'version') EXECUTE FUNCTION refuse_version()`);
      try {
        const refused = Bun.spawnSync(['bun', 'src/mcp/work-server.ts'], { cwd: REPO, env: childEnv('unused'), stdin: 'ignore' });
        expect([refused.exitCode, refused.stderr.toString().includes('version write refused')]).toEqual([1, true]);
      } finally {
        await sql('DROP FUNCTION refuse_version() CASCADE');
        await sql(`UPDATE config SET value = $1 WHERE key = 'version'`, [String(LATEST_SCHEMA_VERSION)]);
      }
    }, TIMEOUT);
  });

  describe('autonomous discovery and recovery', () => {
    test('discovery is project-pinned, bucketed, and carries no hot memory', async () => {
      const [a, b, v, other] = [await open('worker_a'), await open('worker_b'), await open('verifier'), await open('captain_elsewhere')];
      const ready = oid('B31-ready');
      const c = await ok(a, 'work_claim', claimArgs(ready, 1, 'worker_a'));
      await ok(a, 'work_attach_evidence', evidenceArgs(ready, c.revision, 'worker_a'));
      await ok(a, 'work_report', reportArgs(ready, c.revision, 'worker_a', 'verification_ready'));
      const expired = oid('B31-expired');
      const e = await ok(a, 'work_claim', claimArgs(expired, 1, 'worker_a', { lease_expires_at: iso(1_000) }));
      await ok(a, 'work_report', reportArgs(expired, e.revision, 'worker_a', 'worker_started'));
      await Bun.sleep(1_200);
      const ids = async (s: Session, bucket: string) => {
        const r = await s.call('work_list_actionable', { project_id: PROJ, bucket });
        expect(r.isError).toBe(false);
        expect(r.meta?.brain_hot_memory).toBeUndefined();
        return r.body.items.map((i: Body) => i.objective_id) as string[];
      };
      expect(await ids(v, 'ready_to_verify')).toContain(ready);
      expect(await ids(a, 'ready_to_verify')).not.toContain(ready);
      expect(await ids(b, 'expired_lease')).toContain(expired);
      expect(await ids(b, 'expired_lease')).not.toContain(ready);
      const elsewhere = await ok(other, 'work_list_actionable', { project_id: `${PROJ}-elsewhere` });
      expect(elsewhere.total_count).toBe(0);
      expect(Object.keys(elsewhere.buckets).sort()).toEqual(BUCKETS);
      await denied(a, 'work_list_actionable', { project_id: '*' }, ['ERR_BLANKET_DATA_DENIED']);
      for (const bucket of ['*', 'everything']) await denied(a, 'work_list_actionable', { project_id: PROJ, bucket }, ['ERR_BLANKET_DATA_DENIED', 'ERR_ADMIN_ACTION_DENIED']);
    }, TIMEOUT);

    test('the sweeper recovers each missed revision exactly once, across concurrent sweepers, and spares healthy work', async () => {
      const [a, b, cap] = [await open('worker_a'), await open('worker_b'), await open('captain')];
      const assign = (obj: string, rev: number, to: string) => ok(cap, 'work_claim', claimArgs(obj, rev, to, { state_update: 'assigned', assign_to_principal: to }));
      const missed = oid('B32-missed');
      const started = oid('B32-started');
      const held = oid('B32-held');
      const fresh = oid('B32-fresh');
      const live = oid('B32-live');
      const acked = oid('B32-acked');
      const m = await assign(missed, 1, 'worker_a');
      const s = await assign(started, 1, 'worker_a');
      await ok(a, 'work_report', reportArgs(started, s.revision, 'worker_a', 'worker_started'));
      await assign(held, 1, 'worker_a');
      await sql(`INSERT INTO work_holds (hold_id, objective_id, project_id, reason, placed_by_principal) VALUES ($1, $2, $3, 'protected', 'captain')`, [`hold-${held}`, held, PROJ]);
      await assign(fresh, 1, 'worker_a');
      const k = await assign(acked, 1, 'worker_a');
      await ok(a, 'work_record_wake_event', { project_id: PROJ, objective_id: acked, revision: k.revision, event_id: `evt-${randomUUID()}`, event_kind: 'late_ack', observed_at_utc: iso(0) });
      expect((await status(a, acked)).state).toBe('acked');
      await ok(b, 'work_claim', claimArgs(live, 1, 'worker_b'));
      for (const o of [missed, acked, started, held, live]) await backdateDispatch(o, 3_600);

      await Promise.all([sweepOnce(), sweepOnce(), sweepOnce()]);
      await sweepOnce();
      expect([await recoveryEvents(missed), await recoveryEvents(acked)]).toEqual([1, 1]);
      for (const o of [started, held, fresh, live]) expect([o, await recoveryEvents(o)]).toEqual([o, 0]);
      await denied(a, 'work_report', reportArgs(missed, m.revision, 'worker_a', 'worker_started'), ['ERR_STALE_REVISION']);

      const listed = await ok(b, 'work_list_actionable', { project_id: PROJ, bucket: 'overdue_pickup' });
      const item = listed.items.find((i: Body) => i.objective_id === missed);
      expect([item.bucket, item.recovery_event_count]).toEqual(['overdue_pickup', 1]);
      const second = await assign(missed, item.revision, 'worker_b');
      expect(second.effect_count).toBe(1);
      await sweepOnce();
      expect(await recoveryEvents(missed)).toBe(1);
      await backdateDispatch(missed, 3_600);
      await Promise.all([sweepOnce(), sweepOnce()]);
      expect(await recoveryEvents(missed)).toBe(2);
      const keys = await sql<{ idempotency_key: string }>(`SELECT idempotency_key FROM work_events WHERE objective_id = $1 AND event_kind = 'unbound_pickup_recovery' ORDER BY seq`, [missed]);
      expect(keys.map((k) => k.idempotency_key)).toEqual([`recover:${missed}:${m.revision}`, `recover:${missed}:${second.revision}`]);
      const outbox = await sql(`SELECT 1 FROM work_outbox WHERE objective_id = $1 AND kind = 'pickup_recovered'`, [missed]);
      expect(outbox.length).toBe(2);
    }, TIMEOUT);

    test('lost notification + killed coordinator + killed worker: recovered, verified and closed with no prompt and no handed ID', async () => {
      const e2eProject = `${PROJ}-e2e`;
      const ids = { silent: 'e2e_silent', worker: 'e2e_worker', captain: 'e2e_captain', verifier: 'e2e_verifier' };
      await seedWorkPrincipals(pg, Object.entries(ids).map(([k, id]) => {
        tokens[id] = `tok_${randomBytes(18).toString('hex')}`;
        return {
          raw_token: tokens[id]!, principal_id: id, project_id: e2eProject,
          role: k === 'captain' ? 'captain' : k === 'verifier' ? 'verifier' : 'engineer',
          scopes: k === 'verifier' ? ['work_read', 'work_verify'] : CLAIMANT,
        };
      }));
      const agentEnv = (id: string) => childEnv(tokens[id]!, { AGENT_PROJECT_ID: e2eProject, AGENT_PRINCIPAL_ID: id });

      const captain = await open(ids.captain);
      const obj = oid('E2E');
      await ok(captain, 'work_create_objective', { project_id: e2eProject, isolation_domain: 'domain:e2e', objective_id: obj, event_id: `evt-${obj}`, title: 'e2e', pickup_grace_seconds: 1 });
      const assigned = await ok(captain, 'work_claim', claimArgs(obj, 1, ids.silent, {
        project_id: e2eProject, isolation_domain: 'domain:e2e', state_update: 'assigned', assign_to_principal: ids.silent,
      }));
      const silent = await open(ids.silent);
      for (const kind of ['unrelated_timer', 'no_reply_notice']) {
        await denied(silent, 'work_record_wake_event', {
          project_id: e2eProject, objective_id: obj, revision: assigned.revision, event_id: `evt-${kind}`, event_kind: kind, observed_at_utc: iso(0),
        }, ['ERR_UNBOUND_PICKUP_DENIED']);
      }
      await captain.sigkill();
      await silent.sigkill();

      const sweeper = startProcess(['src/mcp/work-sweeper.ts', '--interval-ms', '200', '--pg-dsn', PG_DSN], childEnv(''));
      const worker = startProcess(['test/fixtures/work-autonomous-agent.ts', 'worker'], agentEnv(ids.worker));
      await until('worker to finish without telling anyone', async () => {
        if (worker.child.exitCode !== null) await worker.output;
        const rows = await sql<{ state: string }>('SELECT state FROM work_objectives WHERE objective_id = $1', [obj]);
        return rows[0]?.state === 'verification_pending';
      });
      killTree(worker.child);

      const verifier = startProcess(['test/fixtures/work-autonomous-agent.ts', 'verifier'], agentEnv(ids.verifier));
      const result = JSON.parse((await verifier.output).trim()) as Body;
      expect(result.objective_id).toBe(obj);
      await Bun.sleep(600);
      killTree(sweeper.child);

      const row = (await sql<Body>('SELECT * FROM work_objectives WHERE objective_id = $1', [obj]))[0]!;
      expect([row.state, row.worker_principal, row.verifier_principal, Number(row.effect_count)]).toEqual(['verified_closed', ids.worker, ids.verifier, 1]);
      expect(await recoveryEvents(obj)).toBe(1);
      const closes = await sql(`SELECT 1 FROM work_events WHERE objective_id = $1 AND event_kind = 'verified_close'`, [obj]);
      expect(closes.length).toBe(1);
    }, TIMEOUT);

    test('an outside observer unsticks a finished op while its subscription stays open; holds still win', async () => {
      const s11 = `${PROJ}-s11`;
      const ids = { stuck: 's11_stuck', observer: 's11_observer', verifier: 's11_verifier', peer: 's11_peer' };
      await seedWorkPrincipals(pg, Object.entries(ids).map(([k, id]) => {
        tokens[id] = `tok_${randomBytes(18).toString('hex')}`;
        return {
          raw_token: tokens[id]!, principal_id: id, project_id: s11,
          role: k === 'observer' ? 'observer' : k === 'verifier' ? 'verifier' : 'engineer',
          scopes: k === 'verifier' ? ['work_read', 'work_verify'] : k === 'observer' ? ['work_read', 'work_claim'] : CLAIMANT,
        };
      }));
      const [stuck, observer, peer, verifierSession] = [await open(ids.stuck), await open(ids.observer), await open(ids.peer), await open(ids.verifier)];
      const setup = async (label: string) => {
        const obj = oid(label);
        const c = await ok(stuck, 'work_claim', claimArgs(obj, 1, ids.stuck, { project_id: s11 }));
        await ok(stuck, 'work_report', reportArgs(obj, c.revision, ids.stuck, 'worker_started', { project_id: s11 }));
        await ok(stuck, 'work_record_wake_event', {
          project_id: s11, objective_id: obj, revision: c.revision, event_id: `evt-sub-${obj}`, event_kind: 'external_subscription_open', watch_id: `sub-${obj}`, observed_at_utc: iso(0),
        });
        return { obj, rev: c.revision as number };
      };
      const op = Bun.spawnSync(['bun', '-e', 'process.exit(0)']);
      const receipt = (obj: string, rev: number, extra: Body = {}) => ({
        project_id: s11, objective_id: obj, revision: rev, event_id: `evt-${randomUUID()}`, event_kind: 'finite_op_exit_observed',
        op_id: `op-${obj}-${ids.stuck}`, exit_code: op.exitCode, completed_at_utc: iso(0), evidence_sha256: SHA_B,
        artifact_ref: 'drive://observer/exit-receipt.json', observed_at_utc: iso(0), ...extra,
      });

      const held = await setup('S11-held');
      await sql(`INSERT INTO work_holds (hold_id, objective_id, project_id, reason, placed_by_principal) VALUES ($1, $2, $3, 'protected', 's11')`, [`hold-${held.obj}`, held.obj, s11]);
      await ok(observer, 'work_record_wake_event', receipt(held.obj, held.rev));
      await denied(verifierSession, 'work_verify_close', { ...closeArgs(held.obj, held.rev, SHA_B), project_id: s11 }, ['ERR_HOLD_RELEASE_FORBIDDEN']);
      const heldRow = (await sql<Body>(`SELECT o.closed_at, (SELECT count(*)::int FROM work_evidence e WHERE e.objective_id = o.objective_id AND e.verification_result = 'passed') AS receipts
        FROM work_objectives o WHERE o.objective_id = $1`, [held.obj]))[0]!;
      expect([heldRow.closed_at, heldRow.receipts]).toEqual([null, 1]);

      const failed = await setup('S11-failed');
      await ok(observer, 'work_record_wake_event', receipt(failed.obj, failed.rev, { exit_code: 1 }));
      await denied(verifierSession, 'work_verify_close', { ...closeArgs(failed.obj, failed.rev, SHA_B), project_id: s11 }, ['ERR_PREMATURE_CLOSE_DENIED']);

      const done = await setup('S11-done');
      const stranded = async () => (await ok(verifierSession, 'work_list_actionable', { project_id: s11, bucket: 'stranded_completion' })).items.map((i: Body) => i.objective_id);
      expect(await stranded()).toEqual([]);
      await denied(peer, 'work_record_wake_event', receipt(done.obj, done.rev), ['ERR_SCOPE_DENIED']);
      await denied(observer, 'work_record_wake_event', receipt(done.obj, done.rev, { op_id: 'op-someone-else' }), ['ERR_UNBOUND_PICKUP_DENIED']);
      await denied(observer, 'work_claim', claimArgs(oid('S11-observer-claim'), 1, ids.observer, { project_id: s11 }), ['ERR_SCOPE_DENIED']);
      await ok(observer, 'work_record_wake_event', receipt(done.obj, done.rev));
      expect(await stranded()).toEqual([done.obj]);

      const verifier = startProcess(['test/fixtures/work-autonomous-agent.ts', 'verifier', 'stranded_completion'],
        childEnv(tokens[ids.verifier]!, { AGENT_PROJECT_ID: s11, AGENT_PRINCIPAL_ID: ids.verifier }));
      const result = JSON.parse((await verifier.output).trim()) as Body;
      expect([result.objective_id, result.closed.state]).toEqual([done.obj, 'verified_closed']);
      const watch = (await sql<Body>('SELECT status FROM work_watches WHERE watch_id = $1', [`sub-${done.obj}`]))[0]!;
      expect(watch.status).toBe('open');

      expect(await stranded()).toEqual([]);
      await sql('UPDATE work_holds SET active = false WHERE objective_id = $1', [held.obj]);
      expect(await stranded()).toEqual([held.obj]);
      expect((await ok(verifierSession, 'work_verify_close', { ...closeArgs(held.obj, held.rev, SHA_B), project_id: s11 })).state).toBe('verified_closed');
    }, TIMEOUT);
  });

  test('pinned skill refs reject segments with a bad first character and over-long IDs, and accept mixed case', async () => {
    const a = await open('worker_a');
    const ref = (qualified: string, incarnation: string) => ({ qualified_id: qualified, source_incarnation: incarnation, revision: '22222222-3333-4444-8555-666666666666', content_digest: `sha256:${SHA_A}` });
    const attempt = (r: Body) => claimArgs(oid(`H1-${randomUUID()}`), 1, 'worker_a', { pinned_skill_refs: [r] });
    const long = 'i'.repeat(129);
    for (const bad of [
      ref('skill:gbrain:.hidden:inc:core:verify', 'inc'),
      ref('skill:gbrain:example-skills:-inc:core:verify', '-inc'),
      ref(`skill:gbrain:example-skills:${long}:core:verify`, long),
      ref(`skill:gbrain:example-skills:inc:core:${'n'.repeat(240)}`, 'inc'),
    ]) {
      await denied(a, 'work_claim', attempt(bad), ['ERR_INVALID_SKILL_REF']);
    }
    await ok(a, 'work_claim', attempt(ref('skill:GBrain:GSkills:Inc-01:Core:Verify', 'Inc-01')));
  }, TIMEOUT);
});
