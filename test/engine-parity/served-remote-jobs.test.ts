/**
 * BrainEngine parity: the remote job reads of the served wire (rust-engine/served/remote-whole-ops.ts
 * REMOTE_WHOLE_OPERATIONS): get_job, get_job_progress, list_jobs and get_job_stats, called as an
 * admin-scope remote caller over MCP stdio (dispatchToolCall with remote: true and an admin grant).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read answers the
 *    same: an existing and a missing job, a waiting and a terminal job, a job's progress, a job list with a next cursor
 *    that the cursor continues, the queue statistics. The seeded jobs hold a private queue
 *    token and a submission authority; neither value appears anywhere in the encoded answer, its notices or the log
 *    lines the call wrote (a control proves the check finds a value it is given).
 *  - Regression: on the served arm (GBRAIN_TEST_RUST_SERVED=1, multi-user) these reads ran on the client, which sent
 *    their members one by one: getJob and listJobPage (rows that hold the job queue token and the submission
 *    authority) are refused as client frames, so the read failed at the first refused member. Each read now crosses as
 *    one whole operation the brain server runs, and publicJob removes the authority and redacts the token on the
 *    server, before the wire. Eight forms stay refused, each pinned below on the served arm
 *    as a typed refusal (the Rust engine refuses raw SQL on the server as on the client): get_status_snapshot (its sync
 *    report reads raw SQL, sync-status-report.ts, so it answers on no Rust arm while a source exists), wait_job (a whole wait holds one of the owner's request
 *    permits for up to 55 s), get_agent_job, an agent-scope get_job and get_job_progress (assertJobOwned reads raw SQL),
 *    a list_jobs `finished_since` (terminal-events.ts reads raw SQL), remote submit_job and sources_status. A raw remote
 *    getJob or listJobPage client frame, in or out of a held transaction, still refuses.
 *  - Why existing coverage misses it: no parity file ran these job reads as a remote caller, and
 *    test/rust-served-remote-whole-ops.test.ts requires one served parity file per listed whole read.
 *  - Seam: none. Jobs are seeded through admitJob, claimNextJob and completeJob; each tool runs through dispatchToolCall;
 *    job ids are compared relative to the case's first job, times only as present or absent, cursors as present.
 *  - Lock token (coordinator ruling EMBER-L3:1510-PST): a running job's lock_token is a worker's fence, and no worker reads
 *    it from an op answer (job-context.ts, inline-drain.ts and queue.ts read MinionQueue rows). No op caller gets it raw:
 *    a local stdio caller, a remote admin over MCP stdio and MCP HTTP, and a member's admin credential (on a served route
 *    its claim crosses to the brain server) read get_job, get_job_progress, list_jobs (with and without fields), wait_job
 *    and submit_job, and publicJob shows a held lock as '[redacted]' (the key and its null stay). Before the fix every
 *    get_job, list_jobs and wait_job answer carried the raw token on every arm.
 *  - S5 makes no per-user security claim; per-user access must not lift while a1-arg-guards.tsv has rows.
 */
import { describe, expect, test } from 'bun:test';
import { parityArms, resetArm } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AdmitJobPolicy, AdmitJobSpec, ClaimJobSpec, JobInsertValues } from '../../src/core/engine-sql/jobs.ts';
import { APPLICATION_AUTHORITY, coalesceDecision, parseSubmissionAuthority, type SubmissionAuthority } from '../../src/core/minions/submission-authority.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { rustServedRequested } from './rust-arm.ts';
import { rawServedPeer } from './served-raw-peer.ts';
import { recordServedCalls } from './rust-arm.ts';
import { servedConnectionOf } from '../../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { STDIO } from './served-remote-read-fixtures.ts';
import { addMember, bindCredential, disableMember, getMember } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { mintLegacyToken, revokeLegacyTokenById } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';

type Conn = { request(kind: 'call' | 'fn', member: string, args: unknown[], opts?: { txn: string }): Promise<unknown>; txn(op: 'begin' | 'commit' | 'rollback', opts: { txn?: string }): Promise<unknown> };
const { parityTest, arms } = parityArms(testBackends());

const FAR = '2099-01-01T00:00:00.000Z';
const BEACON = 'jobqtoken-6c1f0b3a-parity';
const TERMINAL_TOKEN = 'jobqtoken-9d27e5c4-parity';
const AUTHORITY_MARK = 'authoritymark-grant-4b7e';
/**
 * A valid remote authority (parseSubmissionAuthority accepts it, so the job read keeps it): the marker sits in its grant,
 * which only the authority holds. The principal id is not secret: submitted_by may name it.
 */
const REMOTE_AUTHORITY: SubmissionAuthority = {
  version: 1, kind: 'remote_generic', principal: { kind: 'oauth_client', id: 'client-visible' },
  grant: { scopes: ['read', 'write'], sourceId: 'default', sourceCreatedAt: '2026-01-01T00:00:00.000Z',
    canonicalRoot: `/srv/${AUTHORITY_MARK}`, worktreeRoot: null, jobName: 'sync' },
  payloadHash: 'a'.repeat(64),
} as SubmissionAuthority;
/** The values that must never cross: the job queue tokens and the submission authority's own marker. */
const SECRETS = [BEACON, TERMINAL_TOKEN, AUTHORITY_MARK, 'remote_generic'];

/**
 * The admin caller is the brain owner's credential (bound to alice-example, who ensureOwner makes the owner): the multi-user
 * job fence (ops/jobs.ts agentOwnerFence) shows the whole queue only to an admin credential bound to the brain owner, and
 * fences every other remote caller, admin scope included, to the jobs its own principal submitted.
 */
const ADMIN = { token: 'parity-admin', clientId: 'admin-example', scopes: ['read', 'write', 'admin'], member: { id: 'alice-example', groups: [] } };

/** alice-example owns the brain (a no-op once it does). */
async function ensureOwner(engine: BrainEngine): Promise<void> {
  if ((await getMember(engine, 'alice-example')) !== null) return;
  await addMember(engine, 'alice-example');
  await setOwner(engine, 'alice-example');
}

function values(name: string, extra: Partial<JobInsertValues> = {}): JobInsertValues {
  return {
    name, queue: 'default', status: 'waiting', priority: 0, data: {}, max_attempts: 3, backoff_type: 'exponential',
    backoff_delay: 1000, backoff_jitter: 0.2, delay_until: null, parent_job_id: null, on_child_fail: 'fail_parent',
    max_children: null, timeout_ms: null, lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false,
    idempotency_key: null, quiet_hours: null, stagger_key: null, private_queue_owner_job_id: null,
    private_queue_owner_token: null, private_queue_lease_until: null, submission_authority: APPLICATION_AUTHORITY,
    spend_authorization: null, max_stalled: null, ...extra,
  };
}

function policy(authority: SubmissionAuthority = APPLICATION_AUTHORITY): AdmitJobPolicy {
  return {
    decide: async (_tx, row) => coalesceDecision(row, authority),
    parentAuthorityKind: raw => parseSubmissionAuthority(raw)?.kind ?? null,
  };
}

/** A new job; submissions are 2 ms apart so created_at never ties. */
async function add(engine: BrainEngine, name: string, extra: Partial<JobInsertValues> = {}): Promise<number> {
  const admitted = await engine.admitJob({ maxSpawnDepth: 5, insert: values(name, extra) } as AdmitJobSpec, policy());
  expect(admitted.coalesced).toBe(false);
  await Bun.sleep(2);
  return Number(admitted.row.id);
}

function claimSpec(token: string, name: string, queue: string): ClaimJobSpec {
  return {
    lockToken: token, lockDurationMs: 30_000, queue, names: [name], handlerTimeouts: {},
    handlerLockDurations: {}, legacySpend: { groupId: '00000000-0000-4000-8000-000000000001', capUsd: 5 },
  };
}

type Seeded = { base: number; waiting: number; active: number; completed: number; failed: number };

/**
 * The jobs of a case: a finished owner job; a waiting member of its private queue that holds a queue token and a remote
 * submission authority; an active job with progress; a completed member that held a token; a failed job and two more
 * waiting jobs, so a limit of two has a next page.
 */
async function seed(engine: BrainEngine): Promise<Seeded> {
  await ensureOwner(engine);
  const owner = await add(engine, 'owner-job');
  expect(Number((await engine.claimNextJob(claimSpec('owner:tok', 'owner-job', 'default')))?.id)).toBe(owner);
  await engine.completeJob(owner, 'owner:tok');
  const waiting = await add(engine, 'member-waiting', {
    queue: 'dream-inline-1-aaaa', private_queue_owner_job_id: owner, private_queue_owner_token: BEACON,
    private_queue_lease_until: FAR, submission_authority: REMOTE_AUTHORITY, data: { note: 'waiting-visible' },
  });
  const completed = await add(engine, 'member-completed', {
    queue: 'dream-inline-2-bbbb', private_queue_owner_job_id: owner, private_queue_owner_token: TERMINAL_TOKEN,
    private_queue_lease_until: FAR, submission_authority: REMOTE_AUTHORITY,
  });
  expect(Number((await engine.claimNextJob(claimSpec('member:tok', 'member-completed', 'dream-inline-2-bbbb')))?.id)).toBe(completed);
  await engine.completeJob(completed, 'member:tok', { answer: 'done-visible' });
  const active = await add(engine, 'active-job', { submission_authority: REMOTE_AUTHORITY });
  expect(Number((await engine.claimNextJob(claimSpec('active:tok', 'active-job', 'default')))?.id)).toBe(active);
  expect(await engine.updateJobProgress(active, 'active:tok', { step: 2, of: 5 })).toBe(true);
  const failed = await add(engine, 'failed-job', { max_attempts: 1 });
  expect(Number((await engine.claimNextJob(claimSpec('failed:tok', 'failed-job', 'default')))?.id)).toBe(failed);
  await engine.failJob(failed, 'failed:tok', 'failed on purpose', 'failed');
  await add(engine, 'later-a');
  await add(engine, 'later-b');
  return { base: owner, waiting, active, completed, failed };
}

interface Call { ok: boolean; code: string | null; body: unknown; encoded: string }

/** One MCP call by `auth`, with its whole encoded answer (content, notices, meta) and every log line it wrote. */
async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, auth: Record<string, unknown> | undefined = ADMIN,
  over: Record<string, unknown> = {}): Promise<Call> {
  const logs: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { logs.push(String(chunk)); return (write as (...a: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stderr.write;
  let out: Awaited<ReturnType<typeof dispatchToolCall>>;
  try {
    out = await dispatchToolCall(engine, name, params, {
      ...STDIO, auth: auth as never, ...over,
      logger: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) },
    } as never);
  } finally { process.stderr.write = write; }
  const text = out.content[0]?.text ?? '';
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = { text }; }
  const code = out.isError ? String((body as { code?: unknown; error?: unknown }).code ?? (body as { error?: unknown }).error ?? 'error') : null;
  return { ok: out.isError !== true, code, body, encoded: JSON.stringify(out) + '\n' + logs.join('\n') };
}

/** The secrets found in an encoded answer (notices and logs included). */
const leaked = (encoded: string) => SECRETS.filter(s => encoded.includes(s));

/** A job as the case compares it: ids relative to the case's first job, times only as present. */
function view(job: unknown, base: number): unknown {
  if (job === null || typeof job !== 'object') return job;
  const j = job as Record<string, unknown>;
  const rel = (v: unknown) => (typeof v === 'number' ? v - base : v);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(j).sort()) {
    const v = j[key];
    if (key === 'id' || key === 'parent_job_id' || key === 'private_queue_owner_job_id') out[key] = rel(v);
    else if (/_at$|_until$/.test(key)) out[key] = v === null ? null : 'time';
    else if (key === 'lock_token') out[key] = v === null ? null : 'lock';
    else if (key === 'next_cursor') out[key] = typeof v === 'string' ? 'cursor' : v;
    else if (key === 'blocked_by' || key === 'spend' || key === 'heartbeat_age_ms' || key === 'lock_expires_in_ms') out[key] = v === null ? null : typeof v;
    else out[key] = v;
  }
  return out;
}

/** The member a typed refusal names (`member=<name>` in its detail), or the refusal's first words. */
function refusedAt(c: Call): { code: string | null; member: string | null; reason: string | null } {
  const b = (c.ok ? {} : c.body) as { message?: unknown; reason?: unknown; detail?: unknown; error?: { message?: unknown; reason?: unknown; detail?: unknown } };
  const text = [b.message, b.detail, b.reason, b.error?.message, b.error?.detail, c.encoded].map(x => String(x ?? '')).join(' ');
  const member = /member=([A-Za-z0-9_]+)/.exec(text)?.[1] ?? null;
  const reason = /reason[=:" ]+([a-z_]+)/.exec(text)?.[1] ?? null;
  return { code: c.code, member, reason };
}

describe('remote admin job reads', () => {
  parityTest('a remote get_job and get_job_progress answer for an existing and a missing job, a waiting and a terminal one, and show no queue token or authority',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'failJob', 'updateJobProgress'], timeout: 240_000 }, async (engine) => {
      const s = await seed(engine);
      const answers: Record<string, unknown> = {};
      const leaks: Record<string, string[]> = {};
      for (const [label, id] of [['waiting', s.waiting], ['completed', s.completed], ['active', s.active], ['failed', s.failed], ['missing', s.base + 100_000]] as const) {
        for (const op of ['get_job', 'get_job_progress'] as const) {
          const c = await call(engine, op, { id });
          answers[`${op}:${label}`] = c.ok ? view(c.body, s.base) : refusedAt(c);
          leaks[`${op}:${label}`] = leaked(c.encoded);
        }
      }
      expect(Object.values(leaks).flat()).toEqual([]);
      // The control: the stored row, read as the local owner, holds the secrets, so a silent check could not pass for clean.
      const stored = await engine.getJob(s.waiting);
      expect(parseSubmissionAuthority(stored?.submission_authority)).toEqual(REMOTE_AUTHORITY);
      // The Postgres row carries bigint columns; JSON.stringify refuses them, so they are written as strings.
      expect(leaked(JSON.stringify(stored, (_k, v) => typeof v === 'bigint' ? String(v) : v)).sort()).toEqual([AUTHORITY_MARK, BEACON, 'remote_generic'].sort());
      const get = (key: string) => answers[key] as Record<string, unknown>;
      expect({ waiting: get('get_job:waiting').private_queue_owner_token, completed: get('get_job:completed').private_queue_owner_token })
        .toEqual({ waiting: '[redacted]', completed: '[redacted]' });
      expect({ status: get('get_job:completed').status, result: get('get_job:completed').result, data: get('get_job:waiting').data })
        .toEqual({ status: 'completed', result: { answer: 'done-visible' }, data: { note: 'waiting-visible' } });
      expect(get('get_job_progress:active')).toEqual({ id: s.active - s.base, name: 'active-job', status: 'active', progress: { step: 2, of: 5 } });
      expect(get('get_job:missing').code).toBe('not_found');
      expect(get('get_job_progress:missing').code).toBe('not_found');
      return answers;
    });

  parityTest('a remote list_jobs pages with a next cursor, filters and projects fields, and shows no queue token or authority',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'failJob', 'updateJobProgress'], timeout: 240_000 }, async (engine) => {
      const s = await seed(engine);
      const names = (c: Call) => (c.ok && Array.isArray(c.body) ? (c.body as Array<{ id: number; name: string }>).map(j => `${j.id - s.base}:${j.name}`) : refusedAt(c));
      const leaks: string[] = [];
      const run = async (params: Record<string, unknown>) => { const c = await call(engine, 'list_jobs', params); leaks.push(...leaked(c.encoded)); return c; };
      const pages: unknown[] = [];
      let cursor: string | undefined;
      for (let n = 0; n < 5; n++) {
        const c = await run({ limit: 3, ...(cursor ? { cursor } : {}) });
        const rows = c.ok && Array.isArray(c.body) ? c.body as Array<{ truncated?: boolean; next_cursor?: string }> : [];
        pages.push({ ids: names(c), truncated: rows.at(-1)?.truncated === true, cursor: typeof rows.at(-1)?.next_cursor === 'string' });
        cursor = rows.at(-1)?.next_cursor;
        if (!cursor) break;
      }
      const waiting = await run({ status: 'waiting' });
      const queue = await run({ queue: 'dream-inline-2-bbbb' });
      const byName = await run({ name: 'failed-job' });
      const projected = await run({ fields: ['id', 'name', 'status', 'private_queue_owner_token'], limit: 100 });
      const bad = await run({ cursor: 'not-a-cursor' });
      expect(leaks).toEqual([]);
      const out = {
        pages, waiting: names(waiting), queue: names(queue), byName: names(byName),
        projected: projected.ok ? (projected.body as Array<Record<string, unknown>>).map(j => ({ ...j, id: Number(j.id) - s.base })) : refusedAt(projected),
        bad: { code: bad.code },
      };
      expect(pages).toEqual([
        { ids: ['6:later-b', '5:later-a', '4:failed-job'], truncated: true, cursor: true },
        { ids: ['3:active-job', '2:member-completed', '1:member-waiting'], truncated: true, cursor: true },
        { ids: ['0:owner-job'], truncated: false, cursor: false },
      ]);
      expect(out.queue).toEqual(['2:member-completed']);
      expect(out.byName).toEqual(['4:failed-job']);
      expect((out.projected as Array<Record<string, unknown>>).find(j => j.name === 'member-waiting')?.private_queue_owner_token).toBe('[redacted]');
      expect(out.bad.code).toBe('invalid_params');
      return out;
    });

  parityTest('N6 a fenced admin get_job_stats counts only its own jobs, names and queues',
    { methods: ['admitJob', 'claimNextJob', 'completeJob'], timeout: 240_000 }, async (engine) => {
      await ensureOwner(engine);
      await addMember(engine, 'bob-example');
      const minted = await mintLegacyToken(engine, { name: 'n6-admin', scopes: ['read', 'write', 'admin'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine });
      const bob = await provider.verifyAccessToken(minted.token) as unknown as Record<string, unknown>;
      const authority = { ...REMOTE_AUTHORITY, principal: { kind: 'legacy_token', id: minted.id } } as SubmissionAuthority;
      const ownWaiting = await add(engine, 'own-waiting', { queue: 'default', submission_authority: authority });
      const ownDone = await add(engine, 'own-done', { queue: 'own-queue', submission_authority: authority });
      expect(Number((await engine.claimNextJob(claimSpec('n6:tok', 'own-done', 'own-queue')))?.id)).toBe(ownDone);
      await engine.completeJob(ownDone, 'n6:tok');
      await add(engine, 'foreign-job');
      const stats = await call(engine, 'get_job_stats', { queue: 'default', since_hours: 1 }, bob);
      const st = stats.ok ? stats.body as Record<string, unknown> : null;
      const out = { ok: stats.ok, code: stats.code,
        by_status: st?.by_status, names: (st?.by_type as Array<Record<string, unknown>> | undefined)?.map(t => t.name),
        queues: (st?.by_queue as Array<Record<string, unknown>> | undefined)?.map(q => q.queue),
        health: st?.queue_health, wedge: st?.wedge };
      console.log(`N6 ${JSON.stringify(out)}`);
      expect(out).toEqual({ ok: true, code: null, by_status: { waiting: 1, completed: 1 },
        names: ['own-done', 'own-waiting'], queues: ['default', 'own-queue'],
        health: { waiting: 1, active: 0, stalled: 0 },
        wedge: { queue: 'default', active_healthy: 0, waiting: 1, last_completed_at: null, minutes_since_completion: null } });
      return { fenced: true };
    });

  parityTest('a remote get_job_stats answers the queue state and shows no queue token or authority',
    { methods: ['admitJob', 'claimNextJob', 'completeJob', 'failJob', 'updateJobProgress'], timeout: 240_000 }, async (engine) => {
      await seed(engine);
      const stats = await call(engine, 'get_job_stats', { queue: 'dream-inline-1-aaaa', since_hours: 1 });
      expect(leaked(stats.encoded)).toEqual([]);
      const st = stats.ok ? stats.body as Record<string, unknown> : null;
      const out = {
        stats: st === null ? refusedAt(stats) : {
          schema_version: st.schema_version, window_hours: st.window_hours, by_status: st.by_status, queue_health: st.queue_health,
          by_type: (st.by_type as Array<Record<string, unknown>>).map(t => ({ name: t.name, total: t.total, completed: t.completed, failed: t.failed, waiting_now: t.waiting_now })),
          by_queue: st.by_queue, wedged: st.wedged, no_worker: st.no_worker, private_queue: st.private_queue,
        },
      };
      expect(out.stats).toMatchObject({ schema_version: 1, window_hours: 1, by_status: { active: 1, waiting: 3, failed: 1, completed: 2 } });
      return out;
    });
});

const AGENT = { token: 'parity-agent', clientId: 'agent-example', scopes: ['agent'] };
const SUBMITTER = { ...ADMIN, clientId: 'submitter-example', principal: { kind: 'oauth_client', id: 'submitter-example' }, sourceId: 'default' };

/** One refused form: the tool, its params, the caller, what a process that owns the brain answers, and the member the served wire stops at. */
type Form = { label: string; op: string; params: (base: number, done: number) => Record<string, unknown>; auth: Record<string, unknown>; local: { ok: true } | { ok: false; code: string }; member: string };
const FORMS: Form[] = [
  { label: 'wait_job', op: 'wait_job', params: (_b, done) => ({ id: done, timeout_s: 0 }), auth: ADMIN, local: { ok: true }, member: 'getJob' },
  { label: 'get_agent_job', op: 'get_agent_job', params: b => ({ id: b + 100_000 }), auth: AGENT, local: { ok: false, code: 'not_found' }, member: 'executeRaw' },
  { label: 'get_job, agent scope', op: 'get_job', params: b => ({ id: b + 100_000 }), auth: AGENT, local: { ok: false, code: 'not_found' }, member: 'executeRaw' },
  { label: 'get_job_progress, agent scope', op: 'get_job_progress', params: b => ({ id: b + 100_000 }), auth: AGENT, local: { ok: false, code: 'not_found' }, member: 'executeRaw' },
  { label: 'list_jobs with finished_since', op: 'list_jobs', params: () => ({ finished_since: '2020-01-01T00:00:00Z' }), auth: ADMIN, local: { ok: true }, member: 'executeRaw' },
  { label: 'remote submit_job', op: 'submit_job', params: () => ({ name: 'lint' }), auth: SUBMITTER, local: { ok: false, code: 'permission_denied' }, member: 'readJobSourceState' },
  { label: 'get_status_snapshot', op: 'get_status_snapshot', params: () => ({}), auth: ADMIN, local: { ok: true }, member: 'listSourceRecords' },
  { label: 'sources_status', op: 'sources_status', params: () => ({ id: 'default' }), auth: ADMIN, local: { ok: true }, member: 'executeRaw' },
];

describe('remote job forms that stay refused on the served wire', () => {
  /**
   * On a served client (either multi-user route) each form ends on a typed engine_capability_missing refusal that names
   * the member it stopped at; the Rust engine refuses raw SQL (executeRaw) on the server as on the client, so nothing ran. A process that owns the brain answers the
   * same form itself (the control that the call is well formed: the refusal on the served arm is the wire's).
   */
  for (const form of FORMS) {
    test(`${form.label} is a typed refusal on the served wire`, async () => {
      let ran = 0;
      for (const arm of arms()) {
        const engine = arm.engine;
        const s = await seed(engine);
        const served = arm.backend === 'rust' && rustServedRequested();
        const c = await call(engine, form.op, form.params(s.base, s.completed), form.auth);
        expect(leaked(c.encoded)).toEqual([]);
        if (served) {
          expect({ ok: c.ok, code: c.code, member: refusedAt(c).member }).toEqual({ ok: false, code: 'engine_capability_missing', member: form.member });
          ran++;
        } else if (arm.backend !== 'rust') {
          expect(form.local.ok ? { ok: c.ok } : { ok: c.ok, code: c.code }).toEqual(form.local);
        }
      }
      if (rustServedRequested() && arms().some(a => a.backend === 'rust')) expect(ran).toBe(1);
    }, 240_000);
  }

  test('a raw remote getJob and listJobPage client frame still refuse, in and out of a held transaction', async () => {
    for (const arm of arms()) {
      if (arm.backend !== 'rust' || !rustServedRequested()) continue;
      const engine = arm.engine;
      const s = await seed(engine);
      const conn = servedConnectionOf(engine) as unknown as Conn;
      const frames: Array<[string, unknown[]]> = [['getJob', [s.completed]], ['listJobPage', [{ limit: 5 }]]];
      const outcome = async (member: string, args: unknown[], txn?: string) => {
        try {
          const out = await withRemoteCaller(true, () => conn.request('call', member, args, txn === undefined ? undefined : { txn }));
          return { code: 'ok', leak: leaked(JSON.stringify(out)) };
        } catch (error) {
          return { code: (error as { code?: string }).code ?? 'error', leak: [] as string[] };
        }
      };
      const seen: Record<string, unknown> = {};
      for (const [member, args] of frames) seen[`${member} outside`] = await outcome(member, args);
      const ref = String(await conn.txn('begin', {}));
      try {
        for (const [member, args] of frames) seen[`${member} inside`] = await outcome(member, args, ref);
      } finally {
        await conn.txn('rollback', { txn: ref }).catch(() => undefined);
      }
      const refused = { code: 'engine_capability_missing', leak: [] as string[] };
      expect(seen).toEqual({ 'getJob outside': refused, 'listJobPage outside': refused, 'getJob inside': refused, 'listJobPage inside': refused });
    }
  }, 240_000);
});

/** The lock token of the running job in the lock-token cases: a worker's fence, never op output. */
const LOCK = 'locktoken-5b9e2c71-parity';

/** A running job (claimed with LOCK, with progress) and a waiting one; returns their ids. */
async function seedLocked(engine: BrainEngine): Promise<{ active: number; waiting: number }> {
  await ensureOwner(engine);
  const active = await add(engine, 'locked-job');
  expect(Number((await engine.claimNextJob(claimSpec(LOCK, 'locked-job', 'default')))?.id)).toBe(active);
  expect(await engine.updateJobProgress(active, LOCK, { step: 1, of: 3 })).toBe(true);
  const waiting = await add(engine, 'unlocked-job');
  return { active, waiting };
}

/**
 * A member credential the server verifies: alice-example owns the brain, and a legacy token with `scopes` is bound to
 * alice-example. The answer is the verified grant (principal legacy_token, member alice-example). Bound to the owner, an
 * admin-scoped one sees the whole queue; a read-only one is fenced by the job owner fence like any non-admin caller.
 */
async function memberAuth(engine: BrainEngine, scopes: string[], tokenName: string): Promise<Record<string, unknown>> {
  await ensureOwner(engine);
  const minted = await mintLegacyToken(engine, { name: tokenName, scopes, takesHolders: ['world'], sourceGrant: ['default'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'alice-example' });
  const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token);
  return auth as unknown as Record<string, unknown>;
}

/** The lock_token values of an answer: one job, or each job of a list (keyed by name), or "absent" when it has no key. */
function lockFields(body: unknown): unknown {
  const one = (j: Record<string, unknown>) => ('lock_token' in j ? j.lock_token : 'absent');
  if (Array.isArray(body)) return Object.fromEntries((body as Array<Record<string, unknown>>).map((j, n) => [String(j.name ?? `row${n}`), one(j)]));
  return body !== null && typeof body === 'object' ? one(body as Record<string, unknown>) : body;
}

describe("a running job's lock token", () => {
  /**
   * No op caller gets the raw lock token of a running job: a local stdio caller, a remote admin caller over MCP stdio and
   * MCP HTTP, and the owner's own admin token (legacy token bound to alice-example, verified by the server; on a served
   * route its claim crosses to the brain server). get_job and list_jobs keep the lock_token key and show '[redacted]'
   * for a held lock and null for none (the private_queue_owner_token form); get_job_progress has no lock_token key.
   */
  parityTest('get_job, get_job_progress and list_jobs (with and without fields) show it as [redacted] to every op caller',
    { methods: ['admitJob', 'claimNextJob', 'updateJobProgress'], timeout: 240_000 }, async (engine) => {
      const s = await seedLocked(engine);
      const member = await memberAuth(engine, ['read', 'write', 'admin'], 'owner-admin');
      const callers: Array<[string, Record<string, unknown> | undefined, Record<string, unknown>]> = [
        ['local stdio', undefined, { remote: false }],
        ['remote stdio admin', ADMIN, {}],
        ['MCP HTTP admin', ADMIN, { transport: 'http' }],
        ['member admin over MCP HTTP', member, { transport: 'http' }],
      ];
      const answers: Record<string, unknown> = {};
      const leaks: Record<string, boolean> = {};
      for (const [who, auth, over] of callers) {
        for (const [op, params] of [['get_job', { id: s.active }], ['get_job_progress', { id: s.active }], ['list_jobs', {}],
          ['list_jobs', { fields: ['id', 'name', 'status', 'lock_token'] }]] as const) {
          const c = await call(engine, op, params, auth, over);
          const key = `${who}: ${op}${'fields' in params ? ' fields' : ''}`;
          answers[key] = c.ok ? lockFields(c.body) : refusedAt(c);
          leaks[key] = c.encoded.includes(LOCK);
        }
      }
      expect(Object.entries(leaks).filter(([, leak]) => leak).map(([key]) => key)).toEqual([]);
      // The control: the stored row holds the raw token, so a check that never saw it could not pass for clean.
      expect((await engine.getJob(s.active))?.lock_token).toBe(LOCK);
      for (const [who] of callers) {
        expect({ get: answers[`${who}: get_job`], progress: answers[`${who}: get_job_progress`], list: answers[`${who}: list_jobs`], fields: answers[`${who}: list_jobs fields`] })
          .toEqual({ get: '[redacted]', progress: 'absent', list: { 'locked-job': '[redacted]', 'unlocked-job': null }, fields: { 'locked-job': '[redacted]', 'unlocked-job': null } });
      }
      return answers;
    });

  /**
   * wait_job answers the job like get_job, and submit_job answers the job it admitted (a new waiting row, so its lock is
   * null). A remote wait_job stays refused on a served route (pinned above), so it is checked where it answers.
   */
  test('wait_job and submit_job answers carry no raw lock token on any arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      const engine = arm.engine;
      const s = await seedLocked(engine);
      const served = arm.backend === 'rust' && rustServedRequested();
      const wait = await call(engine, 'wait_job', { id: s.active, timeout_s: 0 });
      const submit = await call(engine, 'submit_job', { name: 'lockcase-new', data: {} }, undefined, { remote: false });
      expect({ wait: wait.encoded.includes(LOCK), submit: submit.encoded.includes(LOCK) }).toEqual({ wait: false, submit: false });
      if (served) expect({ ok: wait.ok, code: wait.code }).toEqual({ ok: false, code: 'engine_capability_missing' });
      else expect({ ok: wait.ok, lock: lockFields(wait.body), terminal: (wait.body as { terminal?: unknown }).terminal })
        .toEqual({ ok: true, lock: '[redacted]', terminal: false });
      expect({ ok: submit.ok, lock: lockFields(submit.body), status: (submit.body as { status?: unknown }).status })
        .toEqual({ ok: true, lock: null, status: 'waiting' });
    }
  }, 240_000);

  /**
   * A member's read-only credential reads no job on any route, and the routes refuse at different points. In process
   * (PGLite, Postgres) get_job and list_jobs are agent-callable, so a caller without admin runs under the owner fence
   * (agentOwnerFence): get_job answers not_found and list_jobs answers [] (the member owns no job). On a served route the
   * brain server checks the claimed grant's scopes against the op's admin scope before the op runs (served/remote-whole-ops.ts
   * remoteOperationContext, reason scope_missing, before verifyRemoteClaim), so both answer permission_denied. On a Rust arm that is not served the fenced get_job stops at
   * assertJobOwned's raw SQL (engine_capability_missing, as the agent-scope form above) and list_jobs answers []. No
   * route returns a job or its lock token.
   */
  test("a member's read-only credential reads no job: not_found and [] in process, permission_denied on a served route", async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      const engine = arm.engine;
      const s = await seedLocked(engine);
      const reader = await memberAuth(engine, ['read'], 'owner-read');
      const served = arm.backend === 'rust' && rustServedRequested();
      const get = await call(engine, 'get_job', { id: s.active }, reader, { transport: 'http' });
      const list = await call(engine, 'list_jobs', {}, reader, { transport: 'http' });
      expect({ get: get.encoded.includes(LOCK), list: list.encoded.includes(LOCK) }).toEqual({ get: false, list: false });
      const seen = { get: get.ok ? 'answered' : get.code, list: list.ok ? list.body : list.code };
      if (served) {
        expect(seen).toEqual({ get: 'permission_denied', list: 'permission_denied' });
        expect([(get.body as { reason?: unknown }).reason, (list.body as { reason?: unknown }).reason]).toEqual(['scope_missing', 'scope_missing']);
      }
      else if (arm.backend !== 'rust') expect(seen).toEqual({ get: 'not_found', list: [] });
      else expect(seen).toEqual({ get: 'engine_capability_missing', list: [] });
    }
  }, 240_000);
});

/** 'answered' with the lock field, or the refusal code and its reason (read from the answer body). */
function outcome(c: Call): unknown {
  return c.ok ? { answered: lockFields(c.body) } : { code: c.code, reason: (c.body as { reason?: unknown }).reason ?? null };
}

describe("a member's claimed grant on a job read", () => {
  /**
   * A member's job read on a served route crosses with its claimed grant, and the brain server checks the claim against
   * the store before the op runs (served/remote-claim.ts verifyRemoteClaim, from owner-ipc/owner-ops.ts runOperation):
   *  - the honest claim of alice-example's admin token answers (the lock as '[redacted]');
   *  - a claim that widens alice-example's read token to admin is refused, reason scope_widened;
   *  - the admin token's claim after the token is revoked is refused, reason credential_revoked.
   * In process (PGLite, Postgres, a Rust arm that is not served) dispatch takes the scopes it is given (the MCP HTTP layer
   * verifies the bearer before dispatch, GBrainOAuthProvider.verifyAccessToken), so the widened grant reads the job. The
   * member is read again against the credential's stored binding (access/caller.ts memberIdentityFor), so the revoked
   * grant is nobody: it is fenced to its own jobs and reads none. The revoked bearer itself is refused on every arm.
   */
  test('a served route refuses a widened or revoked member claim before the job read runs; in process the HTTP layer refuses the revoked bearer', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      const engine = arm.engine;
      const s = await seedLocked(engine);
      const admin = await memberAuth(engine, ['read', 'write', 'admin'], 'owner-admin');
      const reader = await memberAuth(engine, ['read'], 'owner-read');
      const widened = { ...reader, scopes: ['read', 'write', 'admin'] };
      const served = arm.backend === 'rust' && rustServedRequested();
      const http = { transport: 'http' };
      const seen: Record<string, unknown> = {};
      const encoded: string[] = [];
      for (const [label, auth] of [['honest', admin], ['widened', widened]] as const) {
        for (const op of ['get_job', 'list_jobs'] as const) {
          const c = await call(engine, op, op === 'get_job' ? { id: s.active } : {}, auth, http);
          seen[`${label} ${op}`] = outcome(c);
          encoded.push(c.encoded);
        }
      }
      const adminId = (admin.principal as { id: string }).id;
      expect(await revokeLegacyTokenById(engine, adminId)).toBe(true);
      for (const op of ['get_job', 'list_jobs'] as const) {
        const c = await call(engine, op, op === 'get_job' ? { id: s.active } : {}, admin, http);
        seen[`revoked ${op}`] = outcome(c);
        encoded.push(c.encoded);
      }
      const bearer = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(String(admin.token))
        .then(() => 'accepted', () => 'refused');
      expect(encoded.some(e => e.includes(LOCK))).toBe(false);
      const list = { 'locked-job': '[redacted]', 'unlocked-job': null };
      const refusedFor = (reason: string) => ({ code: 'permission_denied', reason });
      const answers: Record<string, unknown> = { ...seen, bearer };
      expect(answers).toEqual(served
        ? { 'honest get_job': { answered: '[redacted]' }, 'honest list_jobs': { answered: list },
          'widened get_job': refusedFor('scope_widened'), 'widened list_jobs': refusedFor('scope_widened'),
          'revoked get_job': refusedFor('credential_revoked'), 'revoked list_jobs': refusedFor('credential_revoked'), bearer: 'refused' }
        : { 'honest get_job': { answered: '[redacted]' }, 'honest list_jobs': { answered: list },
          'widened get_job': { answered: '[redacted]' }, 'widened list_jobs': { answered: list },
          // A fenced get_job on the in-process Rust arm stops on its typed refusal, as in the fenced read above.
          'revoked get_job': arm.backend === 'rust' ? { code: 'engine_capability_missing', reason: 'raw_sql' } : { code: 'not_found', reason: null },
          'revoked list_jobs': { answered: {} }, bearer: 'refused' });
    }
  }, 240_000);
});

// T-C3: the raw member frame the served client refuses before sending (served/client.ts request) is refused by the
// server itself too, and the owner member never runs (recordServedCalls): a client that skipped its own check gains nothing.
test('T-C3 the server itself refuses the raw getJob and listJobPage frame and the owner never runs it', async () => {
  for (const arm of arms()) {
    if (arm.backend !== 'rust' || !rustServedRequested()) continue;
    const engine = arm.engine;
    const peer = await rawServedPeer(engine);
    expect(peer).toBeDefined();
    const calls = new Set<string>();
    const refusals: unknown[] = [];
    recordServedCalls(engine, calls, refusals);
    try {
      const answers: string[] = [];
      for (const [member, args] of [['getJob', [1]], ['listJobPage', [{ limit: 5 }]]] as Array<[string, unknown[]]>) {
        const answer = await peer!.call(member, args);
        answers.push(answer.ok ? 'ok' : answer.code ?? 'error');
      }
      expect(answers.every(code => code === 'engine_capability_missing')).toBe(true);
      expect(calls.size).toBe(0);
    } finally {
      peer!.close();
      recordServedCalls(engine, new Set(), []);
    }
  }
}, 240_000);
