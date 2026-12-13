/**
 * BrainEngine parity: the four typed reads the serve, doctor and worker callers make (`listAdminClientRows`,
 * `readJobDataByIdempotencyKey`, `pingStore`, `listRefusalBreakerRows`) answer the same on PGLite, Postgres and the
 * Rust store.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the admin clients list returns every client (deleted ones included) as its inspection columns, newest
 *    `created_at` first and then by client id in the database collation, with master's statement text on the SQL
 *    engines (byte order on PGLite, collation C, and on the Rust store); the webhook's legacy-ingest read returns `{ data }` of the
 *    job holding an idempotency key whatever its status, and null for a key no job holds; the liveness round trip
 *    answers while the store is open (default lane, direct lane, a live signal) and rejects for an aborted signal or a
 *    closed store; the refusal breaker's read returns the `submit_job` slugs of one source refused at least `threshold`
 *    times with one write and one code inside the window, in byte order of slug, cut by its limit; the refusal breaker's own
 *    read (`listSuppressedWriteRows`, master's statement, ordered by slug only) returns the same rows where byte and en_US
 *    order agree (test/engine-parity/text-order-pin.test.ts pins where they differ).
 *  - Regression: these callers ran `executeRaw` statements, which the Rust engine refuses with `raw_sql`, so
 *    `gbrain serve --http` could not list clients, answer a legacy ingest key, probe liveness or hold a refusal breaker
 *    on a Rust brain.
 *  - Why existing coverage misses it: no parity case called these four members; the callers' tests mock the engine.
 *  - Seam: none. Real arms. A case stops on a Rust refusal: every call goes through `served`, which turns a refusal
 *    into a value the PGLite answer cannot equal (the harness also fails a case that caught a refusal).
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { AdmitJobSpec } from '../../src/core/engine-sql/jobs.ts';
import { ADMIN_CLIENT_ROWS_SQL } from '../../src/core/engine-sql/oauth-clients.ts';
import { CLIENT_INSPECTION_COLUMNS } from '../../src/core/harness/client-setup.ts';
import { decideCoalesce } from '../../src/core/minions/idempotency-coalesce.ts';
import { APPLICATION_AUTHORITY } from '../../src/core/minions/submission-authority.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';
import { createSource, parityArms, type ParityBackend, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** An answer, or `{ refused }` when the arm refuses the member: a refusal is a value no served answer equals. */
async function served<T>(run: () => Promise<T>): Promise<T | { refused: string }> {
  try { return await run(); } catch (error) { return { refused: String((error as { code?: unknown }).code ?? error) }; }
}

/** Client ids that sort one way by byte and another way under an en_US collation (upper case, `-`, `.`, `_`). */
const CLIENT_IDS = ['ab', 'a_b', 'B', 'a-z', 'a.b'] as const;
const BYTE_CLIENT_IDS = [...CLIENT_IDS].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
/** Slug-safe keys: en_US sorts them `ab, a-z, a/z`; bytes put `ab` last. */
const SLUGS = ['ab', 'a/z', 'a-z'] as const;

/** The inspection columns (harness/client-setup.ts CLIENT_INSPECTION_COLUMNS) the admin clients list returns. */
const INSPECTION_COLUMNS = ['client_id', 'client_name', 'redirect_uris', 'grant_types', 'token_endpoint_auth_method', 'client_id_issued_at',
  'client_secret_expires_at', 'created_at', 'deleted_at', 'scope', 'source_id', 'federated_read', 'bound_slug_prefixes', 'allowed_operations',
  'bound_tools', 'bound_source_id', 'bound_brain_id', 'delegated_slug_prefixes', 'delegated_namespace', 'bound_max_concurrent',
  'budget_usd_per_day', 'surface', 'surface_set_by', 'token_ttl', 'grant_profile', 'grant_revision', 'grant_repair_reasons'];

/** The statement master's `GET /admin/api/clients` ran (src/commands/serve-http-clients.ts on master), text for text. */
const MASTER_ADMIN_CLIENTS_SQL = `SELECT ${CLIENT_INSPECTION_COLUMNS} FROM oauth_clients ORDER BY created_at DESC, client_id`;

test('the SQL engines list admin clients with master\'s statement, text for text (no COLLATE "C" on the Postgres arm)', () => {
  expect(ADMIN_CLIENT_ROWS_SQL).toBe(MASTER_ADMIN_CLIENTS_SQL);
});

/** Newest `created_at` first, then byte order of client id: the order PGLite (collation C) and the Rust store list in. */
function byteOrdered(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const at = (r: Record<string, unknown>) => new Date(r.created_at as string | Date).getTime();
  return [...rows].sort((a, b) => at(b) - at(a) || Buffer.compare(Buffer.from(String(a.client_id)), Buffer.from(String(b.client_id))));
}

parityTest('listAdminClientRows lists every client newest first, a created_at tie by the database collation of client id (byte order on PGLite and Rust), deleted ones included',
  { methods: ['insertOauthClient', 'listAdminClientRows'] }, async (engine, backend) => {
    const tie = new Date('2026-01-02T03:04:05Z');
    for (const id of CLIENT_IDS) await engine.insertOauthClient({ client_id: id, client_name: `name ${id}`, created_at: tie });
    await engine.insertOauthClient({ client_id: 'newest', client_name: 'newest', created_at: new Date('2026-02-03T04:05:06Z') });
    await engine.insertOauthClient({ client_id: 'oldest-gone', client_name: 'oldest', created_at: new Date('2025-12-31T00:00:00Z'), deleted_at: new Date('2026-01-01T00:00:00Z') });
    const rows = await served(() => engine.listAdminClientRows());
    expect(Array.isArray(rows)).toBe(true);
    const listed = rows as Array<Record<string, unknown>>;
    if (backend === 'rust' || backend === 'pglite') {
      expect(listed.map(r => r.client_id)).toEqual(['newest', ...BYTE_CLIENT_IDS, 'oldest-gone']);
    } else {
      // Byte-identical to master on this database: the same rows, columns and order as master's own statement, whose
      // created_at tie sorts by the database collation (en_US here: not byte order).
      expect(listed).toEqual(await engine.executeRaw<Record<string, unknown>>(MASTER_ADMIN_CLIENTS_SQL));
    }
    expect(Object.keys(listed[0]!)).toEqual(INSPECTION_COLUMNS);
    expect(listed[listed.length - 1]!.deleted_at).not.toBeNull();
    // The arms compare in byte order: a Postgres brain on a non-C collation lists the tie in its own order (a named
    // reorder in the swap report, engine-swap/collation-report.ts).
    return byteOrdered(listed);
  });

parityTest('listAdminClientRows answers an empty brain with no rows', { methods: ['listAdminClientRows'] }, async (engine) => {
  const rows = await served(() => engine.listAdminClientRows());
  expect(rows).toEqual([]);
  return rows;
});

/** One submission as `MinionQueue.add` makes it (see sync-routing-job-admission-direct.test.ts), keyed when `key` is given. */
async function admit(engine: BrainEngine, name: string, data: Record<string, unknown>, key: string | null): Promise<number> {
  const spec: AdmitJobSpec = {
    insert: {
      name, queue: 'default', status: 'waiting', priority: 0, data, max_attempts: 3, backoff_type: 'exponential', backoff_delay: 1000,
      backoff_jitter: 0.2, delay_until: null, parent_job_id: null, on_child_fail: 'fail_parent', max_children: null, timeout_ms: null,
      lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false, idempotency_key: key, quiet_hours: null, stagger_key: null,
      private_queue_owner_job_id: null, private_queue_owner_token: null, private_queue_lease_until: null,
      submission_authority: APPLICATION_AUTHORITY, spend_authorization: null, max_stalled: null,
    },
    paramCoalesce: null, quotaMaxWaiting: null, backpressure: null, maxSpawnDepth: 5,
  };
  const out = await engine.admitJob(spec, { decide: (tx, row) => decideCoalesce(tx, row, APPLICATION_AUTHORITY) });
  return Number(out.row.id);
}

/** Fixture: the job is cancelled, as `gbrain jobs cancel` leaves it (a SQL arm updates the row; the store has its own call). */
async function cancel(engine: BrainEngine, backend: ParityBackend, id: number): Promise<void> {
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('readJobDataByIdempotencyKey').brain.cancelJobs([id], { reason: 'fixture', rootStatuses: ['waiting', 'active', 'delayed', 'paused', 'waiting-children'], ownerClientId: null, ownerActor: null });
    return;
  }
  await engine.executeRaw("UPDATE minion_jobs SET status = 'cancelled' WHERE id = $1", [id]);
}

parityTest('readJobDataByIdempotencyKey returns the data of the job holding the key, whatever its status, and null for a free key',
  { methods: ['admitJob', 'readJobDataByIdempotencyKey'] }, async (engine, backend) => {
    const waiting = await admit(engine, 'ingest', { source: 'webhook', n: 1, nested: { a: ['x', 2] } }, 'ingest:waiting');
    const cancelled = await admit(engine, 'ingest', { source: 'webhook', n: 2 }, 'ingest:cancelled');
    await admit(engine, 'ingest', { source: 'webhook', n: 3 }, null);
    await cancel(engine, backend, cancelled);
    const answers = {
      waiting: await served(() => engine.readJobDataByIdempotencyKey('ingest:waiting')),
      cancelled: await served(() => engine.readJobDataByIdempotencyKey('ingest:cancelled')),
      free: await served(() => engine.readJobDataByIdempotencyKey('ingest:free')),
      empty: await served(() => engine.readJobDataByIdempotencyKey('')),
    };
    expect([waiting, cancelled]).not.toContain(0);
    expect(answers).toEqual({
      waiting: { data: { source: 'webhook', n: 1, nested: { a: ['x', 2] } } },
      cancelled: { data: { source: 'webhook', n: 2 } },
      free: null,
      empty: null,
    });
    return answers;
  });

parityTest('pingStore answers on the default and the direct lane, and rejects for an aborted signal and once the store is closed',
  { methods: ['pingStore', 'connect', 'disconnect'] }, async (_engine, _backend, ctx) => {
    const { engine: second, config } = ctx.unconnectedEngine();
    await second.connect(config);
    const outcome = (run: () => Promise<void>) => run().then(() => 'answered', (error: unknown) => `rejected:${String((error as { code?: unknown }).code ?? 'error')}`);
    const answers = [
      await outcome(() => second.pingStore()),
      await outcome(() => second.pingStore({ signal: new AbortController().signal })),
      await outcome(() => second.pingStore({ direct: true })),
    ];
    const aborted = new AbortController();
    aborted.abort();
    const abortedAnswer = (await outcome(() => second.pingStore({ signal: aborted.signal }))).startsWith('rejected');
    await second.disconnect();
    const closed = (await outcome(() => second.pingStore())).startsWith('rejected');
    const closedDirect = (await outcome(() => second.pingStore({ direct: true }))).startsWith('rejected');
    expect(answers).toEqual(['answered', 'answered', 'answered']);
    expect({ abortedAnswer, closed, closedDirect }).toEqual({ abortedAnswer: true, closed: true, closedDirect: true });
    return { answers, abortedAnswer, closed, closedDirect };
  });

/** A fixed request id, so the arms compare the row that names the last refusal. */
const requestId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * Admits one request of `source` (`insertWriteRequest`, served on every arm) and settles it, `failed` by default. A SQL arm
 * settles it through `completeWriteRow` in a persistence-protocol transaction; the Rust engine does not serve that member
 * yet (the managed journal is another cut), so its fixture calls the store's own `completeWriteRow`, as seedWorktree does.
 */
async function seedRequest(engine: BrainEngine, backend: ParityBackend, r: {
  source: string; slug: string; operation?: string; state?: 'committed' | 'conflict' | 'failed'; errorCode?: string | null; digest?: string; id: string;
  origin?: string;
}): Promise<void> {
  const membership = await engine.readSourceMembership(r.source);
  if (!membership) throw new Error(`no source ${r.source}`);
  const row = await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: 'breaker', requestId: r.id, operation: r.operation ?? 'submit_job', sourceId: r.source,
    sourceIncarnation: membership.incarnation, pageId: null, slug: r.slug, worktreeId: null, topologyGeneration: null,
    digest: r.digest ?? 'd', intent: {}, authority: {}, intentBytes: 0, terminalReservation: 0, targetKind: 'page',
    protocolVersion: 1, admitterVersion: 'v-breaker', admitterHostId: null, counterKeys: [], clientRequestId: null,
    state: 'queued', deferredRefreshId: null,
  });
  const completion = {
    id: row.id, state: r.state ?? 'failed', outcome: null, errorCode: r.errorCode === undefined ? 'revision_conflict' : r.errorCode, errorMessage: null,
    consumerVersion: 'v-breaker', consumerHostId: null, errorDetail: r.origin ? { origin: r.origin } : null, resultBytes: 0, counterKeys: [],
    intentBytes: 0, retainedBytes: 0, terminalReservation: 0, probePurges: false,
  };
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('listRefusalBreakerRows fixture').brain.completeWriteRow(completion);
    return;
  }
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.completeWriteRow(completion);
  });
}

parityTest('listRefusalBreakerRows lists the slugs refused at least the threshold with one write and code, in byte order, cut by its limit',
  { methods: ['readSourceMembership', 'insertWriteRequest', 'listRefusalBreakerRows'] }, async (engine, backend) => {
    await createSource(engine, backend, 'ab');
    await createSource(engine, backend, 'other');
    let n = 0;
    // Three refusals of the same write and code for each slug; the last one names the request, and the first carries a cause.
    for (const slug of SLUGS) {
      for (let attempt = 0; attempt < 3; attempt++) {
        await seedRequest(engine, backend, { source: 'ab', slug, digest: `d-${slug}`, id: requestId(++n), origin: attempt === 2 ? 'canonical_file_missing' : undefined });
      }
    }
    // Rows the breaker must not count: two refusals only, a conflict state counted with the failures, other writes, other states and operations, another source.
    for (let attempt = 0; attempt < 2; attempt++) await seedRequest(engine, backend, { source: 'ab', slug: 'two-only', id: requestId(++n) });
    for (let attempt = 0; attempt < 3; attempt++) await seedRequest(engine, backend, { source: 'ab', slug: 'split', digest: `d-split-${attempt}`, id: requestId(++n) });
    for (let attempt = 0; attempt < 3; attempt++) await seedRequest(engine, backend, { source: 'ab', slug: 'put', operation: 'put_page', id: requestId(++n) });
    for (let attempt = 0; attempt < 3; attempt++) await seedRequest(engine, backend, { source: 'ab', slug: 'committed', state: 'committed', errorCode: null, id: requestId(++n) });
    for (let attempt = 0; attempt < 3; attempt++) await seedRequest(engine, backend, { source: 'other', slug: 'elsewhere', id: requestId(++n) });
    for (let attempt = 0; attempt < 3; attempt++) await seedRequest(engine, backend, { source: 'ab', slug: 'conflicted', state: 'conflict', errorCode: 'source_changed', id: requestId(++n) });
    const answers = {
      threshold3: await served(() => engine.listRefusalBreakerRows('ab', 24, 3, 20)),
      threshold2: await served(() => engine.listRefusalBreakerRows('ab', 24, 2, 20)),
      limited: await served(() => engine.listRefusalBreakerRows('ab', 24, 3, 2)),
      other: await served(() => engine.listRefusalBreakerRows('other', 24, 3, 20)),
      none: await served(() => engine.listRefusalBreakerRows('absent', 24, 1, 20)),
      outsideWindow: await served(() => engine.listRefusalBreakerRows('ab', 0, 1, 20)),
    };
    const slugsOf = (rows: unknown) => (rows as Array<{ slug: string }>).map(r => r.slug);
    const byBytes = (slugs: string[]) => slugs.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const three = byBytes(['conflicted', ...SLUGS]);
    expect(slugsOf(answers.threshold3)).toEqual(three);
    expect(slugsOf(answers.threshold2)).toEqual(byBytes(['conflicted', 'two-only', ...SLUGS]));
    expect(slugsOf(answers.limited)).toEqual(three.slice(0, 2));
    expect(slugsOf(answers.other)).toEqual(['elsewhere']);
    expect(answers.none).toEqual([]);
    expect(answers.outsideWindow).toEqual([]);
    const abRow = (answers.threshold3 as Array<{ slug: string; error_code: string; refusals: string; last_request_id: string; cause: string | null }>).find(r => r.slug === 'ab')!;
    expect(abRow).toEqual({ slug: 'ab', error_code: 'revision_conflict', refusals: '3', last_request_id: requestId(3), cause: 'canonical_file_missing' });
    return answers;
  });

parityTest('listSuppressedWriteRows lists the same rows as listRefusalBreakerRows, by slug, cut by its limit, when byte and collation order agree',
  { methods: ['readSourceMembership', 'insertWriteRequest', 'listSuppressedWriteRows', 'listRefusalBreakerRows'] }, async (engine, backend) => {
    await createSource(engine, backend, 'ab');
    let n = 0;
    // Lower-case slugs sort the same in bytes and en_US; test/engine-parity/text-order-pin.test.ts pins where they differ.
    for (const slug of ['gamma', 'alpha', 'beta']) {
      for (let attempt = 0; attempt < 3; attempt++) await seedRequest(engine, backend, { source: 'ab', slug, digest: `d-${slug}`, id: requestId(++n) });
    }
    for (let attempt = 0; attempt < 2; attempt++) await seedRequest(engine, backend, { source: 'ab', slug: 'two-only', id: requestId(++n) });
    const answers = {
      threshold3: await served(() => engine.listSuppressedWriteRows('ab', 24, 3, 20)),
      threshold2: await served(() => engine.listSuppressedWriteRows('ab', 24, 2, 20)),
      limited: await served(() => engine.listSuppressedWriteRows('ab', 24, 3, 2)),
      none: await served(() => engine.listSuppressedWriteRows('absent', 24, 1, 20)),
    };
    const slugsOf = (rows: unknown) => (rows as Array<{ slug: string }>).map(r => r.slug);
    expect(slugsOf(answers.threshold3)).toEqual(['alpha', 'beta', 'gamma']);
    expect(slugsOf(answers.threshold2)).toEqual(['alpha', 'beta', 'gamma', 'two-only']);
    expect(slugsOf(answers.limited)).toEqual(['alpha', 'beta']);
    expect(answers.none).toEqual([]);
    expect(answers.threshold3).toEqual(await engine.listRefusalBreakerRows('ab', 24, 3, 20));
    return answers;
  });

// A plain parity case passes on a typed refusal, so the Rust arm must compare every case here: a refusal is the regression.
test('the Rust arm compares every carried-jobs-read case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/carried-jobs-reads.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged })
    .toEqual({ compared: 6, refused: 0, diverged: 0 });
});
