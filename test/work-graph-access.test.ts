/**
 * Every work_* tool against every limit a login can have. Runs on PGLite, and on PostgreSQL too when DATABASE_URL is set.
 *
 * Each case is one well-formed request. A login that may make it always does, so a refusal is never a malformed call.
 * Every other login is refused before the request ever succeeded and again afterwards, when a reply to it is stored.
 * The tools, event kinds and buckets come from the code: a new one fails here until it has an entry.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import * as graphSql from '../src/core/engine-sql/work-graph.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { WORK_OPERATION_REQUIRED_SCOPE, WORK_OPERATIONS, WORK_SCOPES } from '../src/core/scope.ts';
import { WORK_ACTIONABLE_BUCKETS, WORK_FINDING_BUCKETS } from '../src/core/work-graph/discovery.ts';
import {
  addMissingWorkRoutes,
  invokeWorkGraphTool,
  seedWorkPrincipals,
  sweepWorkGraph,
  toWorkErrorEnvelope,
  type WorkPrincipalSeed,
} from '../src/core/work-graph/index.ts';
import { createWorkMcpServer } from '../src/mcp/work-server.ts';
import { WORK_MCP_TOOL_DEFS, WORK_SHADOW_TOOL_DEFS } from '../src/mcp/work-tool-defs.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

type Body = Record<string, any>;
type Role = 'captain' | 'worker' | 'observer' | 'verifier' | 'liaison';
type Login = Partial<Omit<WorkPrincipalSeed, 'project_id'>> & { project_id?: string | null };

const TIMEOUT = 120_000;
const HOUR = 3_600_000;
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const RUN = randomUUID().slice(0, 8);
const [HOME, OTHER, INTAKE] = [`proj-home-${RUN}`, `proj-other-${RUN}`, `proj-intake-${RUN}`];
const ELSEWHERE = `obj-elsewhere-${RUN}`;
const REPO = `${RUN}/routed`;
const DOMAIN = 'domain:a';
const TASK = 'task-a';
const digestOf = (id: string) => createHash('sha256').update(id).digest('hex');

const NOT_FOUND = 'ERR_NOT_FOUND_OR_DENIED';
const TOOL_DEFS = [...WORK_MCP_TOOL_DEFS, ...WORK_SHADOW_TOOL_DEFS];
const enumOf = (tool: string, property: string): string[] =>
  (TOOL_DEFS.find((t) => t.name === tool)!.inputSchema.properties as Record<string, { enum: string[] }>)[property]!.enum;

interface Limit {
  name: string;
  login: Login;
  code: string;
  /** The project named in the request; the work's own unless given. */
  asks?: string;
  /** The work carries no task. */
  untagged?: boolean;
  only?: readonly string[];
}

const LIMITS: readonly Limit[] = [
  { name: 'with no project', login: { project_id: null }, code: 'ERR_BLANKET_DATA_DENIED' },
  { name: 'in another project', login: { project_id: OTHER }, code: NOT_FOUND },
  { name: 'in another project, which the request names', login: { project_id: OTHER }, asks: OTHER, code: NOT_FOUND },
  { name: 'held to another domain', login: { isolation_domains: ['domain:b'] }, code: NOT_FOUND },
  { name: 'held to a different task', login: { task_id: 'task-b' }, code: NOT_FOUND },
  { name: 'held to a task, for work that has none', login: { task_id: 'task-b' }, untagged: true, code: NOT_FOUND },
  { name: 'held to a different objective', login: { objective_id: ELSEWHERE }, code: NOT_FOUND },
  { name: 'held to a different thread', login: { thread_id: 'thr-elsewhere' }, code: NOT_FOUND, only: ['work_claim', 'work_recover_unclaimed'] },
  { name: 'without the scope', login: {}, code: 'ERR_SCOPE_DENIED' },
  { name: 'that was revoked', login: { revoked: true }, code: 'ERR_PRINCIPAL_REVOKED' },
  { name: 'that has expired', login: { expires_at: iso(-HOUR) }, code: 'ERR_TOKEN_EXPIRED' },
];

interface Request {
  id: string;
  /** Tells two requests by one login apart. */
  nonce: string;
  project_id: string;
  login: Login;
  tagged: boolean;
  /** Asks for work the way this login's own work looks, not the way the hidden work is stored. */
  own?: boolean;
  /** The login may not choose an id for new work, so the request has none. */
  unnamed?: boolean;
}

type Stage = 'created' | 'claimed' | 'proven' | 'submitted';

interface Case {
  tool: string;
  label: string;
  role: Role;
  /** Absent when the request itself creates the work. */
  stage?: Stage;
  prepare?: (g: Graph, id: string) => Promise<unknown>;
  args: (r: Request) => Body;
  /** What a login that may see the work is told, when that is a refusal too. */
  answer?: string;
  /** Refused before any work is looked up, so every login within its project and scope gets the same answer. */
  early?: true;
  /** For an unknown id this request creates work, so a login may be free to make it for work of its own. */
  creates?: true;
  /** The allowed login is held to the task and domain but not to the objective: the request names a second one. */
  second?: true;
  /** The allowed login leaves the id to the server. */
  serverNames?: true;
  storesAlert?: true;
  project?: string;
  skip?: readonly string[];
}

const op = (id: string) => `op-${id}`;
const thread = 'thr-worker';
const named = (r: Request) => ({ project_id: r.project_id, objective_id: r.id });
const base = (r: Request) => ({ ...named(r), event_id: `evt-${r.nonce}` });
const bound = (r: Request) => ({ ...base(r), revision: 2, worker_operation_id: op(r.id), observed_at_utc: iso() });
const domainOf = (r: Request) => (r.own ? r.login.isolation_domains?.[0] : undefined) ?? DOMAIN;
const taking = (r: Request, revision: number) => ({
  ...base(r), expected_revision: revision, isolation_domain: domainOf(r), thread_id: thread, worker_operation_id: op(r.id),
  next_action_owner: 'worker', next_deadline_utc: iso(HOUR),
});
const proof = (r: Request) => ({ ...bound(r), artifact_ref: 'drive://proof.json', sha256: digestOf(r.id), provenance: 'check', verification_result: 'passed' });
const closing = (r: Request) => ({ ...base(r), revision: 2, verified_evidence_sha256: digestOf(r.id), verification_summary: 'checked' });
const task = (r: Request) => (r.tagged && !(r.own && r.login.task_id) ? { task_id: TASK } : {});
const target = (r: Request) => (r.unnamed ? {} : { objective_id: r.id });
/** Held to a part of the project, so it cannot tell which ids are taken. */
const isLimited = (login: Login) => !login.objective_id && Boolean(login.task_id || login.isolation_domains?.length);

const CASES: readonly Case[] = [
  { tool: 'work_get_status', label: '', role: 'captain', stage: 'proven', args: named },
  { tool: 'work_get_decision_context', label: '', role: 'captain', stage: 'created', args: named },
  { tool: 'work_shadow_diff', label: 'for one item', role: 'captain', stage: 'claimed', args: (r) => ({ ...named(r), observed_ground_truth: { state: 'claimed' } }) },
  {
    tool: 'work_shadow_diff', label: 'for a list', role: 'captain', stage: 'claimed',
    args: (r) => ({ project_id: r.project_id, snapshots: [{ objective_id: r.id, observed_ground_truth: { state: 'claimed' } }] }),
  },
  { tool: 'work_create_objective', label: 'by project', role: 'captain', creates: true, args: (r) => ({ ...base(r), ...task(r), isolation_domain: domainOf(r) }) },
  {
    tool: 'work_create_objective', label: 'by route', role: 'captain', creates: true,
    args: (r) => ({ ...task(r), source_repo: REPO, objective_id: r.id, event_id: `evt-${r.nonce}` }),
  },
  {
    tool: 'work_create_objective', label: 'by a liaison\'s route', role: 'liaison', project: INTAKE, stage: 'created', creates: true, serverNames: true,
    args: (r) => ({ ...task(r), source_repo: REPO, ...target(r), event_id: `evt-${r.nonce}` }),
    skip: ['in another project', 'in another project, which the request names'],
  },
  {
    tool: 'work_create_objective', label: 'naming a prerequisite', role: 'captain', stage: 'created', second: true,
    args: (r) => ({
      project_id: r.project_id, ...target({ ...r, id: r.login.objective_id ?? `obj-after-${r.nonce}` }), event_id: `evt-${r.nonce}`,
      isolation_domain: r.login.isolation_domains?.[0] ?? DOMAIN, depends_on: [r.id],
    }),
  },
  { tool: 'work_claim', label: 'of new work', role: 'worker', creates: true, args: (r) => taking(r, 1) },
  { tool: 'work_claim', label: 'of unclaimed work', role: 'worker', stage: 'created', creates: true, args: (r) => taking(r, 1) },
  {
    tool: 'work_claim', label: 'of work whose lease expired', role: 'worker', stage: 'claimed',
    prepare: (g, id) => g.sql(`UPDATE work_claims SET lease_expires_at = now() - interval '1 minute' WHERE objective_id = $1`, [id]),
    args: (r) => ({ ...taking(r, 2), reclaim_reason: 'expired_lease' }),
  },
  {
    tool: 'work_recover_unclaimed', label: '', role: 'worker', stage: 'claimed',
    prepare: (g, id) => g.sql(`UPDATE work_objectives SET dispatched_at = now() - interval '1 hour' WHERE objective_id = $1`, [id]),
    args: (r) => taking(r, 2),
  },
  { tool: 'work_report', label: '', role: 'worker', stage: 'claimed', args: (r) => ({ ...bound(r), report_kind: 'progress', summary: 'x' }) },
  { tool: 'work_attach_evidence', label: '', role: 'worker', stage: 'claimed', args: proof },
  {
    tool: 'work_block', label: '', role: 'worker', stage: 'claimed',
    args: (r) => ({ ...base(r), revision: 2, block_kind: 'protected_wait_or_hold', reason: 'x', next_action_owner: 'owner' }),
  },
  {
    tool: 'work_request_judgment', label: '', role: 'captain', stage: 'claimed',
    args: (r) => ({ ...base(r), novel: true, prior_precedent_checked: true, novelty_justification: 'new', question: 'ship?' }),
  },
  { tool: 'work_verify_close', label: 'closing', role: 'verifier', stage: 'submitted', args: closing },
  { tool: 'work_verify_close', label: 'rejecting', role: 'verifier', stage: 'submitted', args: (r) => ({ ...closing(r), verdict: 'failed', defect_reason: 'x' }) },
];

const MESSAGE = '18446744073709551615';
type WakeCase = Omit<Case, 'tool' | 'label' | 'args'> & { label?: string; args?: (r: Request) => Body };
const watch = (r: Request) => ({ watch_id: `watch-${r.id}` });
const probe: WakeCase = { role: 'worker', stage: 'proven', args: (r) => ({ worker_operation_id: op(r.id), evidence_sha256: digestOf(r.id) }) };
const WAKE_CASES: Readonly<Record<string, readonly WakeCase[]>> = {
  late_ack: [{ role: 'worker', stage: 'claimed' }],
  watch_queue_skipped: [{ role: 'worker', stage: 'claimed', args: (r) => ({ ...watch(r), queue_skip_reason: 'schedule' }) }],
  watch_rearmed: [{ role: 'worker', stage: 'claimed', args: watch }],
  watch_cancelled: [{ role: 'worker', stage: 'claimed', args: (r) => ({ ...watch(r), cancel_reason: 'done' }) }],
  external_subscription_open: [{ role: 'worker', stage: 'claimed', args: watch }],
  external_subscription_closed: [{ role: 'worker', stage: 'claimed', args: watch }],
  subscription_event: [{ role: 'worker', stage: 'claimed', prepare: (g, id) => g.wake('worker', id, 'external_subscription_open', { watch_id: `watch-${id}` }), args: watch }],
  pickup_probe: [probe],
  no_reply_notice: [probe],
  unrelated_timer: [{ role: 'worker', stage: 'claimed', answer: 'ERR_UNBOUND_PICKUP_DENIED' }],
  hold_override_attempt: [{ role: 'worker', stage: 'claimed', answer: 'ERR_HOLD_RELEASE_FORBIDDEN', early: true }],
  finite_op_exit_observed: [{
    role: 'observer', stage: 'claimed',
    args: (r) => ({ op_id: op(r.id), exit_code: 0, completed_at_utc: iso(), evidence_sha256: digestOf(r.id), artifact_ref: 'drive://receipt.json' }),
  }],
  external_alert: [
    { role: 'observer', stage: 'claimed', storesAlert: true, args: (r) => ({ alert_id: `al-${r.nonce}`, claimed_transition: 'pr_opened', claimed_revision: 2 }) },
    {
      label: 'that the ledger contradicts', role: 'observer', stage: 'claimed', storesAlert: true, answer: 'ERR_IMPOSSIBLE_EVENT',
      args: (r) => ({ alert_id: `al-${r.nonce}`, claimed_transition: 'merged', claimed_revision: 2 }),
    },
  ],
  durable_copy_recorded: [{ role: 'worker', stage: 'proven', args: (r) => ({ artifact_sha256: digestOf(r.id), durable_ref: 'drive://copy.json', durable_sha256: digestOf(r.id) }) }],
  message_delivered: [{ role: 'worker', stage: 'claimed' }],
  status_ping: [{ role: 'worker', stage: 'claimed' }],
  relay_notice: [{ role: 'worker', stage: 'claimed' }],
  inbound_message: [{ role: 'observer', stage: 'claimed', args: () => ({ message_id: MESSAGE }) }],
  message_alert: [{ role: 'observer', stage: 'claimed', args: (r) => ({ alert_id: `al-${r.nonce}`, preview_message_id: MESSAGE }) }],
  message_handled: [{
    role: 'captain', stage: 'claimed', second: true,
    prepare: (g, id) => g.wake('observer', id, 'inbound_message', { message_id: MESSAGE }),
    args: (r) => ({ message_id: MESSAGE, ...(r.unnamed ? {} : { follow_up_objective_id: `obj-follow-${r.nonce}` }) }),
  }],
};

const ALL_CASES: readonly Case[] = [
  ...CASES,
  ...Object.entries(WAKE_CASES).flatMap(([event_kind, cases]) => cases.map((c): Case => ({
    ...c, tool: 'work_record_wake_event', label: [event_kind, c.label].filter(Boolean).join(' '),
    args: (r) => ({ ...base(r), revision: 2, event_kind, observed_at_utc: iso(), ...c.args?.(r) }),
  }))),
];

/** Which prepared work each bucket must list for a login that may see it. */
const LISTED: Readonly<Record<string, string>> = {
  unclaimed_ready: 'open', ready_to_verify: 'done', stranded_completion: 'done', unbounded_wait: 'done', expired_lease: 'lapsed',
  overdue_pickup: 'missed', stalled_progress: 'silent', unasked_owner_question: 'stuck', preservation_due: 'stuck',
  insufficient_evidence: 'stuck', impossible_event: 'stuck', unhandled_messages: 'stuck',
};

const ROLES: Readonly<Record<Role, readonly string[]>> = {
  captain: ['work_read', 'work_claim', 'work_report'], worker: ['work_read', 'work_claim', 'work_report'], liaison: ['work_claim'],
  observer: ['work_read', 'work_claim'], verifier: ['work_read', 'work_verify'],
};

/** Prepares work through logins limited by nothing but the project. */
class Graph {
  constructor(readonly engine: BrainEngine) {}

  sql = <T = Body>(q: string, p: unknown[] = []) => this.engine.executeRaw<T>(q, p);

  async seed(token: string, role: Role, login: Login): Promise<void> {
    await seedWorkPrincipals(this.engine, [{ principal_id: role, role: role === 'worker' ? 'engineer' : role, scopes: ROLES[role], project_id: HOME, ...login, raw_token: token } as WorkPrincipalSeed]);
  }

  async call(token: string, tool: string, args: Body): Promise<Body> {
    try {
      return await invokeWorkGraphTool(this.engine, token, tool, args);
    } catch (err) {
      return toWorkErrorEnvelope(err);
    }
  }

  async ok(role: Role, tool: string, args: Body): Promise<Body> {
    const reply = await this.call(`whole-${role}`, tool, args);
    if (reply.ok !== true) throw new Error(`${tool} by ${role} unexpectedly refused: ${JSON.stringify(reply)}`);
    return reply;
  }

  request = (id: string): Request => ({ id, nonce: randomUUID(), project_id: HOME, login: {}, tagged: false });

  wake = (role: Role, id: string, event_kind: string, extra: Body = {}) =>
    this.ok(role, 'work_record_wake_event', { ...base(this.request(id)), revision: 2, event_kind, observed_at_utc: iso(), ...extra });

  async prepare(id: string, tagged: boolean, stage: Stage, claim: Body = {}): Promise<void> {
    const r = { ...this.request(id), tagged };
    await this.ok('captain', 'work_create_objective', { ...base(r), ...task(r), isolation_domain: DOMAIN, title: `lighthouse ${id}` });
    if (stage === 'created') return;
    await this.ok('worker', 'work_claim', { ...taking(this.request(id), 1), ...claim });
    if (stage === 'claimed') return;
    await this.ok('worker', 'work_attach_evidence', proof(this.request(id)));
    if (stage === 'proven') return;
    await this.ok('worker', 'work_report', { ...bound(this.request(id)), report_kind: 'verification_ready', summary: 'x' });
  }

  /** Every row of every work_* table, so a table added later is watched too. */
  async rows(): Promise<Map<string, string[]>> {
    const tables = await this.sql<{ name: string }>(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'work\\_%' ORDER BY 1`);
    expect(tables.length).toBeGreaterThanOrEqual(10);
    const all = new Map<string, string[]>();
    for (const { name } of tables) all.set(name, (await this.sql<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${name} t ORDER BY 1`)).map((r) => r.row));
    return all;
  }

  async changed<T>(action: () => Promise<T>): Promise<{ result: T; added: Body[]; removed: string[] }> {
    const before = await this.rows();
    const result = await action();
    const after = await this.rows();
    const minus = (a: Map<string, string[]>, b: Map<string, string[]>) => [...a].flatMap(([name, rows]) => {
      const known = new Set(b.get(name));
      return rows.filter((row) => !known.has(row));
    });
    return { result, added: minus(after, before).map((row) => JSON.parse(row) as Body), removed: minus(before, after) };
  }
}

/** An id is taken only within one project, so this login gets work of its own under the same id. */
const sharesTheId = (c: Case, limit: Limit) => c.creates === true && limit.asks !== undefined;

/** A reply without what differs between any two requests: the id it names and the times. */
const comparable = (reply: Body, id: string): unknown => JSON.parse(JSON.stringify(reply)
  .replaceAll(id, '<id>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>'));

describe('the table of cases', () => {
  test('has an entry for every tool, event kind and bucket the code defines', () => {
    const covered = [...new Set([...ALL_CASES.map((c) => c.tool), 'work_list_actionable'])].sort();
    expect(covered).toEqual([...WORK_OPERATIONS].sort());
    expect(TOOL_DEFS.map((t) => t.name).sort()).toEqual([...WORK_OPERATIONS].sort());
    expect(Object.keys(WAKE_CASES).sort()).toEqual([...enumOf('work_record_wake_event', 'event_kind')].sort());
    expect(Object.keys(LISTED).sort()).toEqual([...enumOf('work_list_actionable', 'bucket')].sort());
    expect(Object.keys(LISTED).sort()).toEqual([...WORK_ACTIONABLE_BUCKETS, ...WORK_FINDING_BUCKETS].sort());
  });
});

for (const kind of testBackends()) {
  describe(`work graph access (${kind})`, () => {
    let g: Graph;
    let cleanup = async () => {};

    beforeAll(async () => {
      let engine: BrainEngine;
      if (kind === 'pglite') {
        const dir = mkdtempSync(join(tmpdir(), 'work-access-'));
        engine = new PGLiteEngine();
        await engine.connect({ engine: 'pglite', database_path: join(dir, 'db') });
        await engine.initSchema();
        cleanup = async () => { await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); };
      } else ({ engine, close: cleanup } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      g = new Graph(engine);
      for (const role of Object.keys(ROLES) as Role[]) await g.seed(`whole-${role}`, role, {});
      await addMissingWorkRoutes(engine, [{ source_repo: REPO, project_id: HOME, isolation_domain: DOMAIN, captain_principal: 'captain' }]);
    }, TIMEOUT);
    afterAll(() => cleanup());

    // First, while no refused alert has been stored for a login to see.
    describe('work_list_actionable', () => {
      const ids: Record<string, Record<string, string>> = { tagged: {}, untagged: {} };
      const buckets = [undefined, ...Object.keys(LISTED)];
      const ask = (token: string, bucket: string | undefined, project_id?: string) =>
        g.call(token, 'work_list_actionable', { limit: 200, ...(bucket ? { bucket } : {}), ...(project_id ? { project_id } : {}) });

      beforeAll(async () => {
        for (const tag of ['tagged', 'untagged']) {
          const id = (name: string) => (ids[tag]![name] ??= `obj-${tag}-${name}-${RUN}`);
          const tagged = tag === 'tagged';
          await g.prepare(id('open'), tagged, 'created');
          await g.prepare(id('done'), tagged, 'submitted');
          await g.wake('worker', id('done'), 'external_subscription_open', { watch_id: 'endless', expires_at: null });
          await g.prepare(id('lapsed'), tagged, 'claimed');
          await g.prepare(id('missed'), tagged, 'claimed', { state_update: 'assigned' });
          await g.prepare(id('silent'), tagged, 'claimed', { progress_grace_seconds: 60 });
          await g.ok('worker', 'work_report', { ...bound(g.request(id('silent'))), report_kind: 'progress', summary: 'x' });
          await g.prepare(id('stuck'), tagged, 'claimed');
          const stuck = g.request(id('stuck'));
          await g.ok('worker', 'work_attach_evidence', { ...proof(stuck), storage_kind: 'ephemeral_vm' });
          await g.ok('worker', 'work_attach_evidence', { ...proof(g.request(stuck.id)), sha256: digestOf('gate'), evidence_kind: 'gate_result' });
          await g.wake('observer', stuck.id, 'inbound_message', { message_id: MESSAGE });
          expect((await g.call('whole-observer', 'work_record_wake_event', {
            ...base(g.request(stuck.id)), revision: 2, event_kind: 'external_alert', observed_at_utc: iso(), alert_id: `al-${stuck.id}`, claimed_transition: 'merged', claimed_revision: 2,
          })).code).toBe('ERR_IMPOSSIBLE_EVENT');
          await g.ok('worker', 'work_block', { ...base(g.request(stuck.id)), revision: 2, block_kind: 'protected_wait_or_hold', waiting_on: 'owner_decision', reason: 'x', next_action_owner: 'owner' });
          await g.sql(`UPDATE work_objectives SET dispatched_at = now() - interval '1 hour' WHERE objective_id = $1`, [id('missed')]);
          await g.sql(`UPDATE work_objectives SET progress_deadline_at = now() - interval '1 minute' WHERE objective_id = $1`, [id('silent')]);
        }
        await sweepWorkGraph(g.engine);
        for (const tag of ['tagged', 'untagged']) {
          await g.sql(`UPDATE work_claims SET lease_expires_at = now() - interval '1 minute' WHERE objective_id = $1`, [ids[tag]!.lapsed]);
        }
        await g.seed('list-fit', 'captain', { task_id: TASK, isolation_domains: [DOMAIN] });
        for (const limit of LIMITS) {
          const scopes = limit.code === 'ERR_SCOPE_DENIED' ? { scopes: [...WORK_SCOPES].filter((s) => s !== 'work_read') } : {};
          await g.seed(`list-${limit.name}`, 'captain', { ...limit.login, ...scopes });
        }
      }, TIMEOUT);

      test('lists everything for a login limited to nothing but the project, and only its own task for one that is', async () => {
        for (const [bucket, name] of Object.entries(LISTED)) {
          const seen = async (token: string) => (await ask(token, bucket)).items.map((i: Body) => i.objective_id);
          const [all, own] = [await seen('whole-captain'), await seen('list-fit')];
          expect([bucket, all.includes(ids.tagged![name]), all.includes(ids.untagged![name])]).toEqual([bucket, true, true]);
          expect([bucket, own.includes(ids.tagged![name]), own.includes(ids.untagged![name])]).toEqual([bucket, true, false]);
        }
      }, TIMEOUT);

      for (const limit of LIMITS.filter((l) => !l.only)) {
        test(`shows nothing to a login ${limit.name}`, async () => {
          const { added, removed } = await g.changed(async () => {
            for (const bucket of buckets) {
              const token = `list-${limit.name}`;
              if (limit.asks === undefined && limit.login.project_id !== undefined) {
                expect([bucket, (await ask(token, bucket, HOME)).code]).toEqual([bucket, limit.code]);
                continue;
              }
              const reply = await ask(token, bucket, limit.asks);
              if (limit.code !== NOT_FOUND) {
                expect([bucket, reply.code]).toEqual([bucket, limit.code]);
                continue;
              }
              expect([bucket, reply.ok, reply.items, reply.total_count, reply.next_cursor]).toEqual([bucket, true, [], 0, null]);
              expect(JSON.stringify(reply)).not.toContain(HOME === reply.project_id ? 'obj-' : HOME);
            }
          });
          expect([added, removed]).toEqual([[], []]);
        }, TIMEOUT);
      }
    });

    for (const [index, c] of ALL_CASES.entries()) {
      describe([c.tool, c.label].filter(Boolean).join(' '), () => {
        const id = { tagged: `obj-${index}-tagged-${RUN}`, untagged: `obj-${index}-untagged-${RUN}` };
        const nonce = { tagged: randomUUID(), untagged: randomUUID() };
        const token = (who: string) => `${index}-${who}`;
        const limits = LIMITS.filter((l) => !c.skip?.includes(l.name) && (!l.only || l.only.includes(c.tool)));
        const fits: ReadonlyArray<['tagged' | 'untagged', Login]> = [
          ['tagged', {
            thread_id: thread, ...(c.second || c.serverNames ? {} : { objective_id: id.tagged }),
            ...(c.creates && !c.stage ? {} : { task_id: TASK, isolation_domains: [DOMAIN] }),
          }],
          ['untagged', {}],
        ];

        beforeAll(async () => {
          for (const [tag, login] of fits) {
            if (c.stage) await g.prepare(id[tag], tag === 'tagged', c.stage);
            await c.prepare?.(g, id[tag]);
            await g.seed(token(tag), c.role, { ...(c.project ? { project_id: c.project } : {}), ...login });
          }
          const required = WORK_OPERATION_REQUIRED_SCOPE[c.tool]!;
          for (const limit of limits) {
            await g.seed(token(limit.name), c.role, {
              ...(c.project ? { project_id: c.project } : {}), ...limit.login,
              ...(limit.code === 'ERR_SCOPE_DENIED' ? { scopes: [...WORK_SCOPES].filter((s) => s !== required) } : {}),
            });
          }
        }, TIMEOUT);

        const send = (who: string, r: Request) => g.call(token(who), c.tool, c.args(r));
        const refuses = (limit: Limit, repeated: boolean) => async () => {
          const tag = limit.untagged ? 'untagged' : 'tagged';
          const unnamed = c.second === true && isLimited(limit.login);
          const r: Request = { id: id[tag], nonce: nonce[tag], project_id: limit.asks ?? HOME, login: limit.login, tagged: !limit.untagged, unnamed };
          const hidden = await g.changed(() => send(limit.name, r));
          expect(hidden.result.code).toBe(c.early && limit.code === NOT_FOUND ? c.answer! : limit.code);
          expect(JSON.stringify(hidden.result)).not.toContain(r.id);
          expect(hidden.removed).toEqual([]);
          const files = c.storesAlert === true && limit.code === NOT_FOUND && (limit.asks !== undefined || limit.login.project_id === undefined);
          const unresolved = { objective_id: null, isolation_domain: 'unresolved', event_kind: 'impossible_event', project_id: r.project_id };
          expect(hidden.added).toEqual(files && !repeated ? [expect.objectContaining(unresolved)] : []);
          expect(JSON.stringify(hidden.added)).not.toContain(r.id);
          const absent = () => ({ id: `obj-missing-${randomUUID()}`, nonce: randomUUID() });
          expect(await send(limit.name, { ...r, ...absent() })).toEqual(hidden.result);
          if (!isLimited(limit.login)) return;
          const { result, added, removed } = await g.changed(async () => [await send(limit.name, { ...r, own: true }), await send(limit.name, { ...r, ...absent(), own: true })]);
          expect([result[0]!.code, result[1]]).toEqual([hidden.result.code, result[0]!]);
          expect([added.filter((row) => row.objective_id !== null), removed]).toEqual([[], []]);
        };

        for (const limit of limits) {
          if (sharesTheId(c, limit)) continue;
          test(`refuses a login ${limit.name}`, refuses(limit, false), TIMEOUT);
        }

        test('serves a login that may make the same request, and repeats its answer', async () => {
          for (const [tag, login] of fits) {
            const unnamed = c.serverNames || (c.second && isLimited(login));
            const r: Request = { id: id[tag], nonce: nonce[tag], project_id: HOME, login, tagged: tag === 'tagged', unnamed };
            const made: unknown[] = [];
            for (const attempt of ['first', 'again']) {
              const reply = await send(tag, r);
              expect([tag, attempt, reply.code ?? reply.ok, c.answer ? '' : reply.message]).toEqual([tag, attempt, c.answer ?? true, c.answer ? '' : undefined]);
              made.push([reply.objective_id, reply.follow_up_objective_id]);
            }
            expect(made[1]).toEqual(made[0]);
          }
        }, TIMEOUT);

        for (const limit of limits) {
          if (sharesTheId(c, limit)) {
            test(`answers a login ${limit.name}, as if nobody else used the id`, async () => {
              const project_id = limit.asks!;
              const ask = (name: string, once: string) => g.changed(() => send(limit.name, { id: name, nonce: once, project_id, login: limit.login, tagged: true }));
              const same = await ask(id.tagged, nonce.tagged);
              const freeId = `obj-free-${randomUUID()}`;
              const free = await ask(freeId, randomUUID());
              expect(comparable(same.result, id.tagged)).toEqual(comparable(free.result, freeId));
              expect(same.added.map((row) => row.project_id)).toEqual(same.added.map(() => project_id));
              expect([same.added.length, same.removed]).toEqual([free.added.length, []]);
            }, TIMEOUT);
            continue;
          }
          test(`refuses a login ${limit.name}, also for a request already answered`, refuses(limit, true), TIMEOUT);
        }
      });
    }

    test('follow-up work stays inside the limits of the login that handles the message', async () => {
      const [only, taken] = [`obj-only-${RUN}`, `obj-taken-${RUN}`];
      await g.prepare(only, true, 'claimed');
      await g.wake('observer', only, 'inbound_message', { message_id: MESSAGE });
      await g.seed('stranger', 'captain', { project_id: OTHER });
      expect((await g.call('stranger', 'work_create_objective', { ...base(g.request(taken)), project_id: OTHER, isolation_domain: DOMAIN })).ok).toBe(true);
      await g.seed('follow-only', 'captain', { objective_id: only });
      const handle = (who: string, target: string) => g.changed(() => g.call(who, 'work_record_wake_event', {
        ...base(g.request(only)), revision: 2, event_kind: 'message_handled', observed_at_utc: iso(), message_id: MESSAGE, follow_up_objective_id: target,
      }));
      for (const target of [`obj-escaped-${RUN}`, taken]) {
        const { result, added, removed } = await handle('follow-only', target);
        expect([result.code, added, removed]).toEqual([NOT_FOUND, [], []]);
      }
      const { result, added, removed } = await handle('whole-captain', taken);
      expect([result.follow_up_objective_id, added.map((row) => row.project_id), removed]).toEqual([taken, added.map(() => HOME), []]);
      const repeat = await handle('follow-only', taken);
      expect([repeat.result.ok, repeat.result.duplicate_suppressed, repeat.added]).toEqual([true, true, []]);
      expect(JSON.stringify(repeat.result)).not.toContain(taken);
      expect((await handle('whole-captain', taken)).result.follow_up_objective_id).toBe(taken);
    }, TIMEOUT);

    describe('the id of new work', () => {
      const LEFT_OUT = undefined;
      const makes = ['work_create_objective', 'work_claim', 'message_handled'] as const;
      type Makes = (typeof makes)[number];
      /** One request for new work, made the way this login's own work looks. The source of a message is prepared inside its limits. */
      const attempt = async (who: string, how: Makes, id: string | undefined, login: Login, event_id = `evt-${randomUUID()}`, source?: string) => {
        const project_id = login.project_id ?? HOME;
        const isolation_domain = login.isolation_domains?.[0] ?? DOMAIN;
        if (how === 'work_create_objective') return g.call(who, how, { project_id, objective_id: id, event_id, isolation_domain });
        if (how === 'work_claim') {
          return g.call(who, how, {
            project_id, objective_id: id, event_id, isolation_domain, expected_revision: 1, thread_id: thread, worker_operation_id: 'op-new',
            next_action_owner: 'worker', next_deadline_utc: '2099-01-01T00:00:00.000Z',
          });
        }
        return g.call(who, 'work_record_wake_event', {
          project_id, objective_id: source ?? await messageIn(login), revision: 1, event_id, event_kind: 'message_handled', observed_at_utc: iso(),
          message_id: MESSAGE, follow_up_objective_id: id,
        });
      };
      const messageIn = async (login: Login): Promise<string> => {
        const [who, objective_id, project_id] = [`source-${randomUUID()}`, `obj-source-${randomUUID()}`, login.project_id ?? HOME];
        await g.seed(who, 'captain', { project_id });
        const made = await g.call(who, 'work_create_objective', {
          project_id, objective_id, event_id: 'evt-source', isolation_domain: login.isolation_domains?.[0] ?? DOMAIN, ...(login.task_id ? { task_id: login.task_id } : {}),
        });
        const heard = await g.call(who, 'work_record_wake_event', { project_id, objective_id, revision: 1, event_id: 'evt-heard', event_kind: 'inbound_message', observed_at_utc: iso(), message_id: MESSAGE });
        expect([made.ok, heard.ok]).toEqual([true, true]);
        return objective_id;
      };
      /** A reply without the ids it names and the times. */
      const shape = (reply: Body, ...ids: string[]) => ids.reduce<unknown>((r, id) => comparable(r as Body, id), reply);
      const workRows = async (id: string) => (await g.sql<{ row: string }>('SELECT to_jsonb(o)::text AS row FROM work_objectives o WHERE objective_id = $1 ORDER BY project_id', [id])).map((r) => r.row);
      const madeBy = (reply: Body): string => reply.follow_up_objective_id ?? reply.objective_id;

      for (const how of makes) {
        test(`${how}: one used in another project answers like a free one`, async () => {
          const taken = `obj-${how}-abroad-${RUN}`;
          await g.prepare(taken, false, 'claimed');
          const login = { project_id: OTHER };
          await g.seed(`abroad-${how}`, 'captain', login);
          const [before] = await workRows(taken);
          const free = `obj-${how}-unused-${RUN}`;
          const [sourceA, sourceB] = how === 'message_handled' ? [await messageIn(login), await messageIn(login)] : ['none', 'none'];
          const a = await attempt(`abroad-${how}`, how, taken, login, 'evt-a', sourceA);
          const b = await attempt(`abroad-${how}`, how, free, login, 'evt-b', sourceB);
          expect([a.ok, shape(a, taken, sourceA)]).toEqual([true, shape(b, free, sourceB)]);
          expect(await workRows(taken)).toEqual(expect.arrayContaining([before]));
          expect(await workRows(taken)).toHaveLength(2);
        }, TIMEOUT);

        const narrow: Array<[string, Login]> = [
          ['a domain', { isolation_domains: ['domain:narrow'] }], ['a task', { task_id: 'task-narrow' }],
          ['a domain and a task', { isolation_domains: ['domain:narrow'], task_id: 'task-narrow' }],
        ];
        for (const [name, login] of narrow) {
          test(`${how}: a login limited to ${name} cannot choose one, and is not told whether it is taken`, async () => {
            const who = `narrow-${how}-${name}`;
            await g.seed(who, 'captain', login);
            const taken = `obj-${how}-${name.replaceAll(' ', '-')}-${RUN}`;
            await g.prepare(taken, true, 'created');
            const source = how === 'message_handled' ? await messageIn(login) : undefined;
            const { result, added, removed } = await g.changed(async () => [
              await attempt(who, how, taken, login, 'evt-same', source), await attempt(who, how, `obj-unused-${randomUUID()}`, login, 'evt-same', source),
            ]);
            expect([result[0]!.code, added, removed]).toEqual([NOT_FOUND, [], []]);
            expect(result[1]).toEqual(result[0]!);
            if (how !== 'work_claim') expect(result[0]!.message).toContain('Leave the id out');
          }, TIMEOUT);

          test(`${how}: a login limited to ${name} gets one from the server, and a repeat returns the same work`, async () => {
            const who = `narrow-${how}-${name}-unnamed`;
            await g.seed(who, 'captain', login);
            const source = how === 'message_handled' ? await messageIn(login) : undefined;
            const event_id = `evt-${randomUUID()}`;
            const first = await attempt(who, how, LEFT_OUT, login, event_id, source);
            const { result: again, added, removed } = await g.changed(() => attempt(who, how, LEFT_OUT, login, event_id, source));
            expect([first.ok, first.duplicate_suppressed, madeBy(first)]).toEqual([true, false, expect.stringMatching(/^obj_[0-9a-f-]{36}$/)]);
            expect([again, added, removed]).toEqual([{ ...first, duplicate_suppressed: true }, [], []]);
            const [work] = (await workRows(madeBy(first))).map((row) => JSON.parse(row) as Body);
            expect([work!.isolation_domain, work!.task_id]).toEqual([login.isolation_domains?.[0] ?? DOMAIN, login.task_id ?? null]);
            const next = await attempt(who, how, LEFT_OUT, login);
            expect([next.ok, madeBy(next) === madeBy(first)]).toEqual([true, false]);
          }, TIMEOUT);

          test(`${how}: a login held to one work item within ${name} cannot create it, and is not told whether it is taken`, async () => {
            const ask = async (state: 'taken' | 'free') => {
              const [who, id] = [`pinned-${how}-${name}-${state}`, `obj-pinned-${how}-${name.replaceAll(' ', '-')}-${state}-${RUN}`];
              await g.seed(who, 'captain', { ...login, objective_id: id });
              if (state === 'taken') await g.prepare(id, true, 'created');
              const { result, added, removed } = await g.changed(async () => [await attempt(who, how, id, login, 'evt-same', id), await attempt(who, how, LEFT_OUT, login, 'evt-same', id)]);
              expect([state, added, removed]).toEqual([state, [], []]);
              return result.map((reply) => shape(reply, id) as Body);
            };
            const [taken, free] = [await ask('taken'), await ask('free')];
            expect([taken.map((reply) => reply.code), free]).toEqual([[NOT_FOUND, NOT_FOUND], taken]);
            if (how !== 'work_create_objective') return;
            for (const { message } of taken) expect([message, message.includes('Leave the id out')]).toEqual([expect.stringContaining('held to one work item'), false]);
          }, TIMEOUT);
        }
      }

      for (const [name, login] of [['with no other limit', {}], ['limited to the domain and a task', { isolation_domains: [DOMAIN], task_id: TASK }]] as const) {
        test(`a liaison ${name} cannot choose one in another project, and is not told whether it is taken`, async () => {
          const who = `sender-${name}`;
          await g.seed(who, 'liaison', { project_id: INTAKE, ...login });
          const taken = `obj-routed-${name.replaceAll(' ', '-')}-${RUN}`;
          await g.prepare(taken, true, 'created');
          const send = (id: string | undefined, event_id: string, by = who) => g.call(by, 'work_create_objective', { source_repo: REPO, objective_id: id, event_id });
          const { result, added, removed } = await g.changed(async () => [await send(taken, 'evt-routed'), await send(`obj-unused-${randomUUID()}`, 'evt-routed')]);
          expect([result[0]!.code, result[1], added, removed]).toEqual([NOT_FOUND, result[0]!, [], []]);
          expect(result[0]!.message).toContain('Leave the id out');

          const first = await send(LEFT_OUT, `evt-${name}`);
          const repeat = await g.changed(() => send(LEFT_OUT, `evt-${name}`));
          expect([first.ok, first.project_id, first.duplicate_suppressed]).toEqual([true, HOME, false]);
          expect([repeat.result, repeat.added, repeat.removed]).toEqual([{ ...first, duplicate_suppressed: true }, [], []]);
          const other = `twin-${name}`;
          await g.seed(other, 'liaison', { project_id: OTHER, ...login });
          const twin = await send(LEFT_OUT, `evt-${name}`, other);
          expect([twin.ok, twin.duplicate_suppressed, twin.objective_id === first.objective_id]).toEqual([true, false, false]);
        }, TIMEOUT);
      }

      test('a login held to one work item may name it, or leave it out', async () => {
        const [named, unnamed] = [`obj-held-a-${RUN}`, `obj-held-b-${RUN}`];
        for (const [who, only] of [['held-a', named], ['held-b', unnamed]] as const) await g.seed(who, 'captain', { objective_id: only });
        const make = (who: string, objective_id: string | undefined) => g.call(who, 'work_create_objective', { project_id: HOME, objective_id, event_id: 'evt-held', isolation_domain: DOMAIN });
        for (const attempted of ['first', 'again']) {
          expect([attempted, (await make('held-a', named)).objective_id, (await make('held-b', LEFT_OUT)).objective_id]).toEqual([attempted, named, unnamed]);
        }
        expect((await make('held-a', unnamed)).code).toBe(NOT_FOUND);
        await g.seed('held-sender', 'liaison', { project_id: INTAKE, objective_id: named });
        for (const objective_id of [named, LEFT_OUT]) {
          expect((await g.call('held-sender', 'work_create_objective', { source_repo: REPO, objective_id, event_id: 'evt-held' })).code).toBe(NOT_FOUND);
        }
      }, TIMEOUT);

      test('a login held to one work item within a domain and task may claim it once it is there, and may not make follow-up work', async () => {
        const id = `obj-held-c-${RUN}`;
        const limits = { objective_id: id, task_id: TASK, isolation_domains: [DOMAIN] };
        await g.seed('held-c', 'captain', limits);
        const make = () => g.call('held-c', 'work_create_objective', { project_id: HOME, isolation_domain: DOMAIN, event_id: 'evt-held' });
        const free = await make();
        await g.prepare(id, true, 'created');
        expect([(await make()), free.code]).toEqual([free, NOT_FOUND]);
        await g.ok('observer', 'work_record_wake_event', { ...base(g.request(id)), revision: 1, event_kind: 'inbound_message', observed_at_utc: iso(), message_id: MESSAGE });
        for (const follow of [id, LEFT_OUT]) {
          const { result, added } = await g.changed(() => attempt('held-c', 'message_handled', follow, limits, 'evt-follow', id));
          expect([result.code, result.message, added]).toEqual([NOT_FOUND, free.message, []]);
        }
        const claimed = await attempt('held-c', 'work_claim', LEFT_OUT, limits);
        expect([claimed.ok, claimed.objective_id, claimed.revision]).toEqual([true, id, 2]);
      }, TIMEOUT);

      test('two sends of one request at the same moment make one work item', async () => {
        await g.seed('racer', 'worker', { task_id: 'task-race' });
        await g.seed('race-sender', 'liaison', { project_id: INTAKE });
        const claims = await Promise.all([1, 2, 3, 4].map(() => attempt('racer', 'work_claim', LEFT_OUT, {}, 'evt-race')));
        const routed = await Promise.all([1, 2, 3, 4].map(() => g.call('race-sender', 'work_create_objective', { source_repo: REPO, event_id: 'evt-race' })));
        for (const replies of [claims, routed]) {
          expect(replies.map((r) => r.ok)).toEqual([true, true, true, true]);
          expect(new Set(replies.map((r) => r.objective_id)).size).toBe(1);
          expect(replies.filter((r) => r.duplicate_suppressed === false)).toHaveLength(1);
        }
        expect(await g.sql(`SELECT 1 FROM work_objectives WHERE task_id = 'task-race'`)).toHaveLength(1);
      }, TIMEOUT);

      test('work claimed without an id is new work, at its first revision', async () => {
        const { result, added } = await g.changed(() => g.call('whole-worker', 'work_claim', { ...taking(g.request('unused'), 2), objective_id: LEFT_OUT }));
        expect([result.code, added]).toEqual(['ERR_STALE_REVISION', []]);
      }, TIMEOUT);
    });

    test('a prerequisite the login may not open is not named in the status of work it may', async () => {
      const names = ['shown', 'other-task', 'other-domain', 'waiting'].map((name) => `obj-pre-${name}-${RUN}`);
      const [shown, otherTask, otherDomain, waiting] = names as [string, string, string, string];
      const make = (objective_id: string, extra: Body) => g.ok('captain', 'work_create_objective', { ...base(g.request(objective_id)), isolation_domain: DOMAIN, ...extra });
      await make(shown, { task_id: TASK });
      await make(otherTask, { task_id: 'task-b' });
      await make(otherDomain, { task_id: TASK, isolation_domain: 'domain:b' });
      const depends_on = [otherTask, shown, otherDomain];
      await make(waiting, { task_id: TASK, depends_on });
      const seen: ReadonlyArray<[string, Login, string[]]> = [
        ['pre-whole', {}, depends_on], ['pre-task', { task_id: TASK }, [shown, otherDomain]],
        ['pre-domain', { isolation_domains: [DOMAIN] }, [otherTask, shown]], ['pre-item', { objective_id: waiting }, []],
      ];
      for (const [who, login, visible] of seen) {
        await g.seed(who, 'worker', login);
        const reply = await g.call(who, 'work_get_status', named(g.request(waiting)));
        expect([who, reply.depends_on]).toEqual([who, visible]);
        for (const hidden of depends_on.filter((id) => !visible.includes(id))) expect(JSON.stringify(reply)).not.toContain(hidden);
      }
    }, TIMEOUT);

    test('follow-up work does not name the work its message arrived on', async () => {
      const source = `obj-heard-${RUN}`;
      await g.prepare(source, true, 'claimed');
      await g.wake('observer', source, 'inbound_message', { message_id: MESSAGE });
      const handled = await g.wake('captain', source, 'message_handled', { message_id: MESSAGE });
      const next = handled.follow_up_objective_id as string;
      await g.seed('follower', 'worker', { objective_id: next });
      for (const tool of ['work_get_decision_context', 'work_get_status']) {
        const reply = await g.call('follower', tool, named(g.request(next)));
        expect([tool, reply.ok]).toEqual([tool, true]);
        expect(JSON.stringify(reply)).not.toContain(source);
      }
      const [event] = await g.sql(`SELECT objective_id FROM work_events WHERE event_kind = 'message_handled' AND payload_json->>'follow_up_objective_id' = $1`, [next]);
      expect(event!.objective_id).toBe(source);
    }, TIMEOUT);

    test('work is assigned only to a worker whose login may open it', async () => {
      const id = `obj-assign-${RUN}`;
      await g.prepare(id, true, 'created');
      const workers: ReadonlyArray<[string, Login, boolean]> = [
        ['other-project', { project_id: OTHER }, false], ['other-task', { task_id: 'task-b' }, false], ['other-item', { objective_id: ELSEWHERE }, false],
        ['other-domain', { isolation_domains: ['domain:b'] }, false], ['gone', { revoked: true }, false], ['late', { expires_at: iso(-HOUR) }, false],
        ['reader', { scopes: ['work_read'] }, false], ['fits', { task_id: TASK, objective_id: id, isolation_domains: ['domain:b', DOMAIN] }, true],
      ];
      const assign = (name: string, event_id: string) => g.call('whole-captain', 'work_claim', {
        ...taking(g.request(id), 1), event_id, state_update: 'assigned', assign_to_principal: `assignee-${name}`,
      });
      for (const [name, login, may] of workers) {
        await g.seed(`assignee-${name}`, 'worker', { ...login, principal_id: `assignee-${name}` });
        const { result, added, removed } = await g.changed(() => assign(name, `evt-${name}`));
        expect([name, result.code ?? result.worker_principal, added.length > 0, removed.length > 0]).toEqual([name, may ? `assignee-${name}` : NOT_FOUND, may, may]);
      }
      expect((await assign('fits', 'evt-fits')).duplicate_suppressed).toBe(true);
      await g.seed('assignee-fits', 'worker', { principal_id: 'assignee-fits', task_id: 'task-b' });
      expect((await assign('fits', 'evt-fits')).code).toBe(NOT_FOUND);
      const made = await g.changed(() => g.call('whole-captain', 'work_create_objective', {
        project_id: HOME, isolation_domain: DOMAIN, event_id: 'evt-made', task_id: TASK, assign_to_principal: 'assignee-other-domain', next_deadline_utc: iso(HOUR),
      }));
      expect([made.result.code, made.added]).toEqual([NOT_FOUND, []]);
    }, TIMEOUT);

    describe('work that belongs to a thread', () => {
      const AWAY = 'thr-elsewhere';
      const READS = ['work_get_status', 'work_get_decision_context', 'work_shadow_diff'];
      const taken = ALL_CASES.filter((c) => c.stage && c.stage !== 'created' && !c.early);
      /** A claim names its login's own thread. */
      const askedBy = (c: Case, r: Request, own: string) => { const args = c.args(r); return args.thread_id === undefined ? args : { ...args, thread_id: own }; };

      for (const [index, c] of taken.entries()) {
        const label = [c.tool, c.label].filter(Boolean).join(' ');
        test(`${label}: a login held to another thread ${READS.includes(c.tool) ? 'may still read it' : 'is refused and stores nothing'}`, async () => {
          const id = `obj-thread-${index}-${RUN}`;
          await g.prepare(id, true, c.stage!);
          await c.prepare?.(g, id);
          for (const own of [AWAY, thread]) {
            const who = `thread-${index}-${own}`;
            await g.seed(who, c.role, { thread_id: own });
            const { result, added, removed } = await g.changed(() => g.call(who, c.tool, askedBy(c, g.request(id), own)));
            if (own === AWAY && !READS.includes(c.tool)) {
              expect([result.code, result.message, added, removed]).toEqual([NOT_FOUND, expect.stringContaining('belongs to another thread'), [], []]);
            } else expect([own, result.code ?? result.ok]).toEqual([own, c.answer ?? true]);
          }
        }, TIMEOUT);
      }

      for (const how of ['a rejected close', 'a missed pickup']) {
        test(`${how} hands it back, so a login held to another thread may claim it`, async () => {
          const id = `obj-released-${how.replaceAll(' ', '-')}-${RUN}`;
          if (how === 'a rejected close') {
            await g.prepare(id, true, 'submitted');
            await g.ok('verifier', 'work_verify_close', { ...closing(g.request(id)), verdict: 'failed', defect_reason: 'x' });
          } else {
            await g.prepare(id, true, 'claimed', { state_update: 'assigned' });
            await g.sql(`UPDATE work_objectives SET dispatched_at = now() - interval '1 hour' WHERE objective_id = $1`, [id]);
            await sweepWorkGraph(g.engine);
          }
          await g.seed(`next-${how}`, 'worker', { thread_id: AWAY });
          const claimed = await g.call(`next-${how}`, 'work_claim', { ...taking(g.request(id), 3), thread_id: AWAY });
          expect([claimed.message, claimed.revision, claimed.thread_id]).toEqual([undefined, 4, AWAY]);
        }, TIMEOUT);
      }

      test('it is assigned only to a worker whose login may work in that thread', async () => {
        const id = `obj-assign-thread-${RUN}`;
        await g.prepare(id, true, 'created');
        const seedAssignee = (name: string, thread_id: string | null) => g.seed(`assignee-${name}`, 'worker', { principal_id: `assignee-${name}`, thread_id });
        await seedAssignee('away', AWAY);
        await seedAssignee('free', null);
        const assign = (name: string, thread_id: string, expected_revision: number, extra: Body = {}) => g.changed(() => g.call('whole-captain', 'work_claim', {
          ...taking(g.request(id), expected_revision), thread_id, state_update: 'assigned', assign_to_principal: `assignee-${name}`, ...extra,
        }));
        const refused = await assign('away', thread, 1);
        expect([refused.result.code, refused.added, refused.removed]).toEqual([NOT_FOUND, [], []]);
        expect((await assign('away', AWAY, 1)).result.worker_principal).toBe('assignee-away');
        expect((await assign('free', thread, 2, { claim_mode: 'supersede_instruction' })).result.worker_principal).toBe('assignee-free');

        const make = (name: string) => g.changed(() => g.call('whole-captain', 'work_create_objective', {
          project_id: HOME, isolation_domain: DOMAIN, event_id: `evt-made-${name}`, assign_to_principal: `assignee-${name}`, next_deadline_utc: iso(HOUR),
        }));
        const unmade = await make('away');
        expect([unmade.result.code, unmade.added]).toEqual([NOT_FOUND, []]);
        await seedAssignee('usual', 'thr-assignee-usual');
        expect((await make('usual')).result.worker_principal).toBe('assignee-usual');
      }, TIMEOUT);
    });

    test('a login revoked while its call is running gets nothing and leaves nothing behind', async () => {
      const id = `obj-revoked-${RUN}`;
      await g.prepare(id, true, 'claimed');
      const requests: ReadonlyArray<[Role, string, (r: Request) => Body, code?: string]> = [
        ['captain', 'work_get_status', named], ['worker', 'work_report', (r) => ({ ...bound(r), report_kind: 'progress', summary: 'x' })],
        ['captain', 'work_create_objective', (r) => ({ ...base(r), objective_id: undefined, isolation_domain: DOMAIN })],
        ['observer', 'work_record_wake_event', (r) => ({
          ...base(r), revision: 2, event_kind: 'external_alert', observed_at_utc: iso(), alert_id: 'al-revoked', claimed_transition: 'merged', claimed_revision: 2,
        })],
      ];
      for (const [role, tool, args] of requests) {
        const who = `leaving-${tool}`;
        await g.seed(who, role, {});
        const revoke = () => g.sql(`UPDATE work_principals SET revoked = true WHERE principal_id = $1 AND token_sha256 = $2`, [role, digestOf(who)]);
        // The login is read before the transaction starts, so this is the earliest moment after the check.
        const engine = new Proxy(g.engine, {
          get: (target, key) => {
            if (key === 'transaction') return async (fn: Parameters<BrainEngine['transaction']>[0]) => { await revoke(); return target.transaction(fn); };
            const value = Reflect.get(target, key) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const { result, added } = await g.changed(() => invokeWorkGraphTool(engine, who, tool, args(g.request(id))).catch(toWorkErrorEnvelope));
        expect([tool, result.code]).toEqual([tool, 'ERR_PRINCIPAL_REVOKED']);
        expect(added.map((row) => row.token_sha256)).toEqual([digestOf(who)]);
      }
    }, TIMEOUT);

    describe('a login changed while its call is running', () => {
      type Moment = 'before the work is looked up' | 'after the work is done';
      /** The engine as this call sees it, with a change by someone else at a chosen moment. */
      const during = (moment: Moment, change: () => Promise<unknown>): BrainEngine => {
        const wrap = (target: BrainEngine, replaced: Record<string, unknown>): BrainEngine => new Proxy(target, {
          get: (real, key) => {
            if (typeof key === 'string' && key in replaced) return replaced[key];
            const value = Reflect.get(real, key) as unknown;
            return typeof value === 'function' ? value.bind(real) : value;
          },
        });
        const watched = (tx: BrainEngine) => wrap(tx, {
          executeRaw: async (query: string, params?: unknown[]) => {
            if (/FROM work_principals\b[^;]*FOR SHARE/.test(query)) await change();
            return tx.executeRaw(query, params);
          },
        });
        return wrap(g.engine, {
          transaction: async (fn: (tx: BrainEngine) => Promise<unknown>) => {
            if (moment === 'after the work is done') return g.engine.transaction((tx) => fn(watched(tx)));
            await change();
            return g.engine.transaction(fn);
          },
        });
      };
      const ALLOWED: Login = { isolation_domains: ['domain:b', DOMAIN] };
      const scopes = ROLES.captain.filter((scope) => scope !== WORK_OPERATION_REQUIRED_SCOPE.work_request_judgment);
      const requests: ReadonlyArray<[string, (r: Request) => Body]> = [
        ['work_request_judgment', (r) => ({ ...base(r), novel: true, prior_precedent_checked: true, novelty_justification: 'new', question: 'ship?' })],
        ['work_get_status', named],
      ];
      const send = async (engine: BrainEngine, who: string, tool: string, args: Body): Promise<Body> => invokeWorkGraphTool(engine, who, tool, args).catch(toWorkErrorEnvelope);
      const eventsOf = async (id: string) => (await g.sql('SELECT 1 FROM work_events WHERE objective_id = $1', [id])).length;
      const ids: Record<string, string> = {};
      beforeAll(async () => {
        for (const name of ['fields', 'race']) await g.prepare(ids[name] = `obj-changed-${name}-${RUN}`, true, 'claimed');
      }, TIMEOUT);

      const changes: ReadonlyArray<[string, (id: string) => Login]> = [
        ['its role', () => ({ role: 'liaison' })], ['its name', () => ({ principal_id: 'someone-else' })], ['its project', () => ({ project_id: OTHER })],
        ['its scopes', () => ({ scopes: [...ROLES.captain, 'work_verify'] })], ['its task', () => ({ task_id: TASK })], ['its work item', (id) => ({ objective_id: id })],
        ['its thread', () => ({ thread_id: thread })], ['its domains', () => ({ isolation_domains: [DOMAIN] })], ['when it expires', () => ({ expires_at: iso(HOUR) })],
      ];
      for (const [what, change] of changes) {
        test(`${what}: the call is refused and leaves nothing behind`, async () => {
          for (const [tool, args] of requests) {
            const who = `changed-${what}-${tool}`;
            await g.seed(who, 'captain', ALLOWED);
            const engine = during('before the work is looked up', () => g.seed(who, 'captain', { ...ALLOWED, ...change(ids.fields!) }));
            const { result, added } = await g.changed(() => send(engine, who, tool, args(g.request(ids.fields!))));
            expect([tool, result.code, result.message]).toEqual([tool, 'ERR_SCOPE_DENIED', expect.stringContaining('changed while this call was running')]);
            expect(added.map((row) => row.token_sha256)).toEqual([digestOf(who)]);
          }
        }, TIMEOUT);
      }

      test('nothing but the order of its lists: the call is served', async () => {
        await g.seed('reordered', 'captain', ALLOWED);
        const engine = during('before the work is looked up', () => g.seed('reordered', 'captain', { isolation_domains: ALLOWED.isolation_domains!.toReversed(), scopes: ROLES.captain.toReversed() }));
        for (const [tool, args] of requests) expect([tool, (await send(engine, 'reordered', tool, args(g.request(ids.fields!)))).ok]).toEqual([tool, true]);
      }, TIMEOUT);

      // PGLite has one connection, so only PostgreSQL can change the login while the transaction is open.
      if (kind !== 'postgres') return;
      const narrowed: ReadonlyArray<[string, Login]> = [['loses a domain', { isolation_domains: ['domain:b'] }], ['loses a scope', { ...ALLOWED, scopes }]];
      for (const [what, after] of narrowed) {
        test(`on a second connection, it ${what} after the work is done: nothing is stored`, async () => {
          const [tool, args] = requests[0]!;
          await g.seed(`second-${what}`, 'captain', ALLOWED);
          const before = await eventsOf(ids.race!);
          const engine = during('after the work is done', () => g.seed(`second-${what}`, 'captain', after));
          expect((await send(engine, `second-${what}`, tool, args(g.request(ids.race!)))).code).toBe('ERR_SCOPE_DENIED');
          expect(await eventsOf(ids.race!)).toBe(before);
        }, TIMEOUT);

        for (const outcome of ['committed', 'rolled back']) {
          test(`on a second connection, it ${what} in a change that is still open and then ${outcome}`, async () => {
            const who = `open-${what}-${outcome}`;
            await g.seed(who, 'captain', ALLOWED);
            const before = await eventsOf(ids.race!);
            const changed = Promise.withResolvers<void>();
            const finish = Promise.withResolvers<void>();
            const change = g.engine.transaction(async (tx) => {
              await tx.executeRaw('UPDATE work_principals SET isolation_domains = $2::text[], scopes = $3::text[] WHERE token_sha256 = $1',
                [digestOf(who), [...after.isolation_domains!], [...(after.scopes ?? ROLES.captain)]]);
              changed.resolve();
              await finish.promise;
              if (outcome === 'rolled back') throw new Error('undone');
            }).catch((err: Error) => { if (err.message !== 'undone') throw err; });
            await changed.promise;
            const [tool, args] = requests[0]!;
            let settled = false;
            const call = send(g.engine, who, tool, args(g.request(ids.race!))).finally(() => { settled = true; });
            const waiting = async () => (await g.sql(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%work_principals%FOR SHARE%'`)).length > 0;
            while (!settled && !(await waiting())) await Bun.sleep(5);
            expect(settled).toBe(false);
            finish.resolve();
            const [reply] = await Promise.all([call, change]);
            expect([reply.code ?? reply.ok, await eventsOf(ids.race!) - before]).toEqual(outcome === 'committed' ? ['ERR_SCOPE_DENIED', 0] : [true, 1]);
          }, TIMEOUT);
        }
      }
    });

    test('a shadow tool the server does not list keeps every limit when called by name', async () => {
      const id = `obj-shadow-${RUN}`;
      await g.prepare(id, true, 'claimed');
      await g.sql(`UPDATE work_objectives SET dispatched_at = now() - interval '1 hour' WHERE objective_id = $1`, [id]);
      const connect = async (principalToken: string) => {
        const [near, far] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'work-access', version: '1.0.0' }, { capabilities: {} });
        await Promise.all([createWorkMcpServer({ engine: g.engine, principalToken }).connect(far), client.connect(near)]);
        return client;
      };
      const call = async (client: Client, name: string, args: Body): Promise<Body> =>
        JSON.parse(((await client.callTool({ name, arguments: args })).content as Array<{ text: string }>)[0]!.text) as Body;
      const requests: ReadonlyArray<[string, (r: Request) => Body]> = [
        ['work_shadow_diff', (r) => ({ ...named(r), observed_ground_truth: { state: 'claimed' } })], ['work_recover_unclaimed', (r) => taking(r, 2)],
      ];
      expect(requests.map(([name]) => name).sort()).toEqual(WORK_SHADOW_TOOL_DEFS.map((t) => t.name).sort());
      for (const limit of LIMITS.filter((l) => l.code === NOT_FOUND && !l.only && !l.untagged)) {
        await g.seed(`shadow-${limit.name}`, 'worker', limit.login);
        const client = await connect(`shadow-${limit.name}`);
        const listed = (await client.listTools()).tools.map((t) => t.name);
        for (const [name, args] of requests) {
          expect(listed).not.toContain(name);
          const ask = (objective: string) => call(client, name, args({ ...g.request(objective), project_id: limit.asks ?? HOME }));
          const { result, added, removed } = await g.changed(() => ask(id));
          expect([limit.name, name, result.code, added, removed]).toEqual([limit.name, name, NOT_FOUND, [], []]);
          expect(await ask(`obj-missing-${randomUUID()}`)).toEqual(result);
        }
      }
      const whole = await connect('whole-worker');
      for (const [name, args] of requests) expect([name, (await call(whole, name, args(g.request(id)))).ok]).toEqual([name, true]);
    }, TIMEOUT);
  });
}

describe('nothing reaches work without the check', () => {
  const sources = [...new Bun.Glob('src/**/*.ts').scanSync(join(import.meta.dir, '..'))]
    .map((path) => ({ path: path.replaceAll('\\', '/'), text: readFileSync(join(import.meta.dir, '..', path), 'utf8') }));

  test('only the sweep uses the sweeper\'s way to work', () => {
    expect(sources.filter((s) => /\w+ForSweep\b/.test(s.text)).map((s) => s.path).sort())
      .toEqual(['src/core/work-graph/access.ts', 'src/core/work-graph/recovery.ts']);
  });

  test('every statement on a work table lives beside the others', () => {
    const statement = /\b(?:FROM|JOIN|INTO|UPDATE)\s+work_(?:objectives|claims|evidence|holds|events|watches|outbox|inbox_cursors|principals|routes)\b/;
    expect(sources.filter((s) => statement.test(s.text)).map((s) => s.path).sort())
      .toEqual(['src/core/engine-sql/work-graph-findings.ts', 'src/core/engine-sql/work-graph.ts']);
  });

  test('a bare id, a row or a lookalike is not a checked handle', () => {
    const compileOnly = (exec: graphSql.WorkGraphSqlExec, row: graphSql.RawWorkObjectiveRow) => [
      // @ts-expect-error a bare id
      graphSql.selectWorkEvidence(exec, row.objective_id),
      // @ts-expect-error a raw row
      graphSql.selectWorkEvidence(exec, row),
      // @ts-expect-error an object with the same fields
      graphSql.selectWorkEvidence(exec, { ...row, row, resolved: true }),
      // @ts-expect-error a permit that was never given
      graphSql.insertWorkObjective(exec, { ...row, limits: row, owner_principal: '' }, { nextActionOwner: null, pickupGraceSeconds: 1 }),
      // @ts-expect-error limits written by hand
      graphSql.selectWorkObjective(exec, { ...row, sweep: false, narrowed: false, isolation_domains: [] }, row.objective_id),
    ];
    expect(typeof compileOnly).toBe('function');
  });
});
