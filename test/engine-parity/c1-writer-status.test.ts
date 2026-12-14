/**
 * C1 journal parity: the reads of `gbrain sources writer status` (engine-sql/writer-status.ts; persistence/diagnostics.ts,
 * administration.ts, onboarding.ts, blocking-effects.ts, worktree-refresh.ts, writer-versions.ts) and the stalled
 * catch-up and parked group reads it shares with doctor, on every arm (PGLite always; Postgres with DATABASE_URL; Rust
 * through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the rows its statement returned, with the same keys in the same order and the
 *    same value types (counts as numbers, epochs and byte counts as text, times as Dates where the statement returned
 *    timestamptz). The diagnostics carry each effect group's pinned Git effect count (data `head_pin` or `head_pins`)
 *    and the count of active fast-import requests. The SQL arms send the exact statement text the journal head
 *    (b0a0bca6ed) sent; the first case pins each statement's sha256 and parameters.
 *  - Regression: on a Rust brain these reads sent raw SQL through `executeRaw`, which the Rust engine never serves, so
 *    `gbrain sources writer status` refused with `engine_capability_missing` (listWriterVersions needs raw_sql).
 *  - Why existing coverage misses it: test/part5-rule409-reachable-guards.test.ts only pinned the refusal, and the
 *    crate tests (rust/crates/gbrain-store/tests/writer_status.rs) read the store without the TypeScript adapters.
 *  - Seam: none. Real engines; bindings through the typed worktree claim store (persistence-fixtures.ts), requests
 *    and effects through the typed journal and effect worker members. Worktree ids and incarnations differ per arm,
 *    so cases compare them by identity with the seeded values. All text keys are ASCII lower case, so byte order and
 *    any Postgres collation agree.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import * as writerStatusSql from '../../src/core/engine-sql/writer-status.ts';
import * as doctorSql from '../../src/core/engine-sql/doctor-persistence.ts';
import * as writerVersionsSql from '../../src/core/engine-sql/writer-versions.ts';
import { readStalledCatchups } from '../../src/core/persistence/effect-catchup.ts';
import { readParkedGroups } from '../../src/core/persistence/parked-groups.ts';
import { listBlockingEffects } from '../../src/core/persistence/blocking-effects.ts';
import { listWriterVersions } from '../../src/core/persistence/writer-versions.ts';
import { ownerActivity } from '../../src/core/persistence/owner-activity.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { setEngineHostId } from '../../src/core/persistence/identity.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { admitWrite, seedDrainingRefresh, seedHostBinding, seedSource, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { ACTIVE_REFRESH_STATES_SQL } from '../../src/core/persistence/worktree-refresh-schema.ts';

const { parityTest } = parityArms(testBackends());

const HOST = 'c1000000-0000-4000-8000-00000000d001';
const OTHER_HOST = 'c1000000-0000-4000-8000-00000000d002';
const WRITER = 'c1000000-0000-4000-8000-00000000d003';
const TOKEN = 'c1000000-0000-4000-8000-00000000d004';
const BUSY_SINCE = '2020-01-02T03:04:05.000Z';

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

type Row = Record<string, unknown>;

/** A value's comparable type: Date instances as 'date', everything else by typeof (null as 'null'). */
const kind = (value: unknown) => value === null ? 'null' : value instanceof Date ? 'date' : typeof value;

/** Each row's keys in order, and each value: ids replaced by their seeded names, times by their kind. */
function shape(rows: readonly object[], names: ReadonlyMap<string, string>, times: readonly string[]): Row[] {
  return rows.map(row => {
    const out: Row = {};
    for (const [key, value] of Object.entries(row as Row)) {
      if (times.includes(key)) out[key] = kind(value);
      else if (typeof value === 'string') out[key] = rename(value, names);
      else out[key] = value;
    }
    return { keys: Object.keys(row).join(','), ...out };
  });
}

/** `text` with every seeded id replaced by its name. */
function rename(text: string, names: ReadonlyMap<string, string>): string {
  let out = text;
  for (const [id, name] of names) out = out.split(id).join(name);
  return out;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * `value` with seeded ids renamed, times (Dates and ISO text) as 'time', elapsed milliseconds (`*_ms`) as 'ms', and
 * effect ids (a sequence each database advances on its own) as 'id'.
 */
function settle(value: unknown, names: ReadonlyMap<string, string>, key = ''): unknown {
  if (value instanceof Date) return 'time';
  if (/_ms$/.test(key) && (typeof value === 'number' || typeof value === 'string')) return 'ms';
  if (key === 'effect_id') return 'id';
  if (typeof value === 'string') return ISO.test(value) ? 'time' : rename(value, names);
  if (Array.isArray(value)) return value.map(item => settle(item, names));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, settle(v, names, k)]));
  }
  return value;
}

/** Admits a queued request from WRITER with no worktree and queues `effects` on it; returns the request row id. */
async function admitWithEffects(engine: BrainEngine, requestId: string, effects: ReadonlyArray<{ kind: string; data: Row }>, revision: string): Promise<string> {
  const source = await engine.readSourceMembership('default');
  const keys = [`principal:local_cli:${WRITER}`, 'brain'];
  await engine.lockPersistenceCounters(keys);
  const row = await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: WRITER, requestId, operation: 'put_page', sourceId: 'default', sourceIncarnation: source!.incarnation,
    pageId: null, slug: 'notes/c1ws-example', worktreeId: null, topologyGeneration: null, digest: 'f'.repeat(64), intent: { kind: 'put_page' },
    authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'c1ws',
    admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  await engine.insertPublicationEffects({ requestId: row.id, revision, sourceId: 'default', sourceIncarnation: source!.incarnation, worktreeId: null, effects: effects as never });
  return row.id;
}

describe('engine parity: C1 writer status reads', () => {
  // The SQL arms send the journal head's statements byte for byte: each sha256 below is the statement rendered from
  // the b0a0bca6ed source (diagnostics.ts, administration.ts, onboarding.ts, blocking-effects.ts, effect-catchup.ts,
  // parked-groups.ts, worktree-refresh.ts, writer-versions.ts), with the parameters it was sent.
  test('each writer status statement is the journal head text with its parameters', async () => {
    const sent: Array<{ sha256: string; params: unknown }> = [];
    const executeRaw = async (sql: string, params?: unknown) => { sent.push({ sha256: createHash('sha256').update(sql).digest('hex'), params }); return []; };
    const exec = { executeRaw } as never;
    await writerStatusSql.readWriterDiagnosticRows(exec, '2026-01-01T00:00:00.000Z', ['fence', 'x']);
    await writerStatusSql.readWriterStatusRows(exec, 'h', 's');
    await writerStatusSql.listOnboardingSources(exec, 's');
    await writerStatusSql.listBlockingEffectRows(exec, 's', 5, true);
    await writerStatusSql.listActiveWorktreeRefreshRows(exec, 's');
    await doctorSql.listStalledCatchupRows(executeRaw as never, ['s'], 1000);
    await doctorSql.listParkedGroupRows(executeRaw as never, ['s']);
    await writerVersionsSql.listWriterVersions(exec, 7);
    // The active refresh read spells the state list out; it stays the shared list's text.
    expect(writerStatusSql.ACTIVE_REFRESHES_SQL).toContain(` WHERE f.state IN ${ACTIVE_REFRESH_STATES_SQL}\n`);
    expect(sent).toEqual([
      { sha256: '3076f30893b725bc60cd915b25483482a29b9c6f870a2c932d3e3b0d9928e11a', params: undefined }, // worktrees
      { sha256: '3e5aa03ef7fad8dc8ab4ea2ed034cc6e74fda18e061286c6f79b58b565c96ebf', params: undefined }, // counters
      { sha256: '49e73459850b9757c3b47527bd1b69eab992a0468df623923b307053999067bd', params: ['2026-01-01T00:00:00.000Z'] }, // blockers
      { sha256: '5d02678a6e5a2225592f17909b855936a355eff77a78d06114bed3cfd1556bf5', params: undefined }, // queue
      { sha256: '465390bf11e06519cea9224cccdd840a21af318ce242b649b0abb9aca16cf3fe', params: undefined }, // active fast imports
      { sha256: 'd0921ec7a16122c1c8e9bd4e352d6a750c41669f168222e42ef6673ce6f3df9a', params: undefined }, // effects
      { sha256: '8f93f95c5d44efb96d174c6c12cb445eb6dc99ae872dad82eb6470dca6ba8201', params: [['fence', 'x']] }, // failures
      { sha256: '9261f1db9f6906bc2a1f2c9cad56b35b2203265b74f329321fe916b64643fe2e', params: ['h', 's'] }, // status bindings
      { sha256: '5d631410752aa6fb236119524976fb2ac944b0f8e855a422c039735d8e17e6d9', params: ['s'] }, // topology requests
      { sha256: 'b58bd8c41a28c9e1c5f75cf670b165bb4174473c40f79a93314f3641a4c202dd', params: ['s'] }, // onboarding sources
      { sha256: '1977aad0588c3d42d22c5128ceeedd06ce55c18b82c1216ad852cf0b5f0d4b81', params: ['s', 5, true] }, // blocking effects
      { sha256: '2456dcacfbee4620c241ef7e1772f0755f3140575e5a90aa92b30469bb37c90f', params: ['s'] }, // active refreshes
      { sha256: '0d880ecaea05d3ba07611ff52bf15de6863f378aa41983ecc509e2a3df685cb1', params: [['s'], 1000] }, // stalled catch-ups
      { sha256: '699f9473c963d82b638407018c10b047d97ffb15f15c856538ca06259d3e5ba3', params: [['s']] }, // parked groups
      { sha256: '924a187f874053e62a61c74c364549509e56cd1b034b59bf57b8992ce47cb4a8', params: [7] }, // writer versions
    ]);
  });

  parityTest('the diagnostics list worktrees, counters, the queue, effect groups with pinned Git effects, and active fast imports', {
    methods: ['readWriterDiagnosticRows', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'insertPublicationEffects', 'readSourceState'],
    timeout: 60000,
  }, async (engine, backend) => {
    const empty = await strictly(() => engine.readWriterDiagnosticRows(null, ['fence']));
    const worktree = await seedWorktree(engine, HOST);
    const incarnation = await seedSource(engine, backend, 'default');
    await seedSourceBinding(engine, 'default', incarnation, worktree, '');
    await admitWrite(engine, WRITER, worktree, 'c1000000-0000-4000-8000-00000000d0f1', 'fast_import_head', { kind: 'fast_import_head' });
    await admitWithEffects(engine, 'c1000000-0000-4000-8000-00000000d0a1', [
      { kind: 'git', data: { relative_path: 'notes/a.md', head_pin: 'abc' } },
      { kind: 'facts-backstop', data: { slug: 'notes/a', page_id: 1, head_pin: 'abc' } },
    ], 'c1000000-0000-4000-8000-00000000d0e1');
    await admitWithEffects(engine, 'c1000000-0000-4000-8000-00000000d0a2', [{ kind: 'git', data: { relative_path: 'notes/b.md', head_pins: ['abc'] } }], 'c1000000-0000-4000-8000-00000000d0e2');
    await admitWithEffects(engine, 'c1000000-0000-4000-8000-00000000d0a3', [{ kind: 'git', data: { relative_path: 'notes/c.md' } }], 'c1000000-0000-4000-8000-00000000d0e3');
    const rows = await strictly(() => engine.readWriterDiagnosticRows(new Date(Date.now() - 3_600_000).toISOString(), ['fence']));
    const names = new Map([[worktree, 'W'], [HOST, 'HOST'], [WRITER, 'WRITER'], [incarnation, 'INC']]);
    const answers = {
      empty: { keys: Object.keys(empty).join(','), worktrees: empty.worktrees, queue: empty.queue, effects: empty.effects, blockers: empty.blockers, failures: empty.failures,
        fast: empty.fast_import_active_count },
      keys: Object.keys(rows).join(','),
      worktrees: shape(rows.worktrees, names, ['owner_stamped_at', 'oldest_request_at', 'oldest_age_ms']),
      counters: shape(rows.counters, names, []),
      queue: shape(rows.queue, names, ['oldest_request_at', 'oldest_age_ms']),
      effects: shape(rows.effects, names, ['oldest_at']),
      blockers: shape(rows.blockers.map(({ id: _id, ...row }) => row), names, ['created_at']),
      failures: rows.failures,
      fast: rows.fast_import_active_count,
    };
    expect(answers.fast).toBe(1);
    expect(answers.effects.map(e => [e.kind, e.state, e.count, e.pinned_count])).toEqual([['facts-backstop', 'queued', 1, 0], ['git', 'queued', 3, 2]]);
    expect(answers.effects[0]!.keys).toBe('kind,state,count,oldest_at,pinned_count');
    expect(answers.empty.fast).toBe(0);
    return answers;
  });

  parityTest('the status bindings carry this host path, the topology requests are read with them, and onboarding lists live sources', {
    methods: ['readWriterStatusRows', 'listOnboardingSources', 'readSourceState'],
    timeout: 60000,
  }, async (engine, backend) => {
    const worktree = await seedWorktree(engine, HOST);
    const incarnation = await seedSource(engine, backend, 'default');
    const beta = await seedSource(engine, backend, 'c1ws-beta', '/var/tmp/c1ws-beta-root');
    await seedSourceBinding(engine, 'default', incarnation, worktree, '');
    await seedSourceBinding(engine, 'c1ws-beta', beta, worktree, 'beta');
    await seedHostBinding(engine, worktree, HOST, '/var/tmp/c1ws-root');
    const names = new Map([[worktree, 'W'], [HOST, 'HOST'], [incarnation, 'INC'], [beta, 'BETA']]);
    const status = async (hostId: string | null, sourceId: string | null) => {
      const rows = await strictly(() => engine.readWriterStatusRows(hostId, sourceId));
      return { keys: Object.keys(rows).join(','), bindings: shape(rows.bindings, names, []), topology: shape(rows.topology_requests, names, ['created_at']) };
    };
    const answers = {
      here: await status(HOST, null),
      one: await status(HOST, 'c1ws-beta'),
      elsewhere: await status(OTHER_HOST, null),
      unknown: await status(null, 'c1ws-missing'),
      onboarding: shape(await strictly(() => engine.listOnboardingSources(null)), names, []),
      onboardingOne: shape(await strictly(() => engine.listOnboardingSources('c1ws-beta')), names, []),
    };
    expect(answers.here.bindings.map(b => [b.source_id, b.local_path])).toEqual([['c1ws-beta', '/var/tmp/c1ws-root'], ['default', '/var/tmp/c1ws-root']]);
    expect(answers.elsewhere.bindings.map(b => b.local_path)).toEqual([null, null]);
    expect(answers.unknown.bindings).toEqual([]);
    expect(answers.onboardingOne.map(r => r.id)).toEqual(['c1ws-beta']);
    return answers;
  });

  parityTest('blocking effects, stalled catch-ups and parked groups list the effects a busy retry and a park left', {
    methods: ['listBlockingEffectRows', 'listStalledCatchupRows', 'listParkedGroupRows', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest',
      'insertPublicationEffects', 'selectClaimableEffect', 'stampEffectClaim', 'retryBusyEffectRow', 'parkEffectRow'],
    timeout: 60000,
  }, async engine => {
    const before = {
      blocking: await strictly(() => listBlockingEffects(engine, {})),
      stalled: await strictly(() => readStalledCatchups(engine)),
      parked: await strictly(() => readParkedGroups(engine)),
    };
    const request = await admitWithEffects(engine, 'c1000000-0000-4000-8000-00000000d0b1', [
      { kind: 'git', data: { relative_path: 'notes/a.md' } },
      { kind: 'facts-backstop', data: { slug: 'notes/a', page_id: 1 } },
    ], 'c1000000-0000-4000-8000-00000000d0e4');
    for (let i = 0; i < 2; i++) {
      const next = await engine.selectClaimableEffect<{ id: string | number }>(HOST, []);
      if (!next) break;
      const claimed = await engine.stampEffectClaim<{ id: string | number; kind: string; data: Row | null }>({ id: next.id, token: TOKEN, ownerJson: '{}' });
      if (!claimed) break;
      if (claimed.kind === 'git') {
        await engine.parkEffectRow({ id: claimed.id, token: TOKEN, dataJson: JSON.stringify({ ...(claimed.data ?? {}), parked: [{ slug: 'notes/a', error_code: 'path_conflict' }] }) });
      } else {
        await engine.retryBusyEffectRow({ id: claimed.id, token: TOKEN, dataJson: JSON.stringify({ busy_retries: 3, busy_since: BUSY_SINCE, busy_at: BUSY_SINCE }), delayMs: 0 });
      }
    }
    const names = new Map([[request, 'REQ']]);
    const blocking = await strictly(() => engine.listBlockingEffectRows(null, 10, false));
    const answers = {
      before,
      blocking: shape(blocking.map(({ effect_id: _e, ...row }) => row), names, ['next_attempt_at']),
      recovering: await strictly(() => engine.listBlockingEffectRows(null, 10, true)),
      limited: (await strictly(() => engine.listBlockingEffectRows('default', 1, false))).length,
      stalled: shape(await strictly(() => engine.listStalledCatchupRows(null, 1000)), names, ['since']),
      stalledSince: (await strictly(() => engine.listStalledCatchupRows(['default'], 1000))).map(r => new Date(r.since).toISOString()),
      stalledOther: await strictly(() => engine.listStalledCatchupRows(['c1ws-other'], 1000)),
      parked: shape(await strictly(() => engine.listParkedGroupRows(null)), names, []),
      parkedOther: await strictly(() => engine.listParkedGroupRows(['c1ws-other'])),
      stalledReport: await strictly(() => readStalledCatchups(engine)),
      parkedReport: shape((await strictly(() => readParkedGroups(engine))) as unknown as Row[], names, []),
    };
    expect(answers.before).toEqual({ blocking: [], stalled: [], parked: [] });
    expect(answers.stalledSince).toEqual([BUSY_SINCE]);
    expect(answers.limited).toBe(1);
    return answers;
  });

  parityTest('active refreshes list each unreleased refresh with its owner host, and writer versions list each writer once', {
    methods: ['listActiveWorktreeRefreshRows', 'listWriterVersions', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest', 'readSourceState'],
    timeout: 60000,
  }, async (engine, backend) => {
    const versionsEmpty = await strictly(() => listWriterVersions(engine));
    const worktree = await seedWorktree(engine, HOST);
    const incarnation = await seedSource(engine, backend, 'default');
    await seedSourceBinding(engine, 'default', incarnation, worktree, '');
    const refresh = await seedDrainingRefresh(engine, worktree, ['default']);
    await admitWrite(engine, WRITER, worktree, 'c1000000-0000-4000-8000-00000000d0c1', 'put_page', { kind: 'put_page' });
    const names = new Map([[worktree, 'W'], [HOST, 'HOST'], [WRITER, 'WRITER'], [refresh, 'REFRESH']]);
    const times = ['created_at', 'updated_at', 'completed_at', 'released_at', 'barrier_at'];
    const answers = {
      // owner_epoch and topology_generation are bigint: PGLite reads a number, Postgres a BigInt, the Rust store text; callers compare them as text.
      all: shape((await strictly(() => engine.listActiveWorktreeRefreshRows(null)))
        .map(row => ({ ...row, owner_epoch: String(row.owner_epoch), topology_generation: String(row.topology_generation) })), names, times),
      one: (await strictly(() => engine.listActiveWorktreeRefreshRows('default'))).length,
      none: await strictly(() => engine.listActiveWorktreeRefreshRows('c1ws-missing')),
      versionsEmpty,
      versions: shape((await strictly(() => engine.listWriterVersions(50))) as unknown as Row[], names, ['last_seen']),
      labelled: shape((await strictly(() => listWriterVersions(engine))) as unknown as Row[], names, ['last_seen']),
    };
    expect(answers.one).toBe(1);
    expect(answers.versions.map(v => [v.role, v.version])).toEqual([['admitter', 'parity']]);
    return answers;
  });

  // The command's whole report: the SQL arms read the same seeded brain and report it the same way, with its keys in the same order.
  // Its Rust arm stops on a typed refusal. The host consumers are served (listHostConsumerRows answers [] there: the
  // store keeps no consumer rows), so the report returns, but the owner activity of each worktree (owner-activity.ts
  // ownerActivity) reads the topology store, which a Rust brain holds for managed mode as the trunk does: it refuses
  // with managed_persistence inside readWriterDiagnostics' catch and reports owner_live null ("unread"); PGLite and
  // Postgres report false. The case then reads the owner activity on its own, which ends on that typed refusal
  // uncaught. When managed mode serves the store on Rust, drop the `requires` line and the extra read, and the case is
  // equal there too.
  parityTest('writer status reports the same bindings, queue, effects, versions and onboarding on every arm', {
    methods: ['readWriterDiagnosticRows', 'readWriterStatusRows', 'listOnboardingSources', 'listBlockingEffectRows', 'listActiveWorktreeRefreshRows',
      'listStalledCatchupRows', 'listParkedGroupRows', 'listWriterVersions', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest',
      'insertPublicationEffects', 'readSourceState'],
    requires: 'managed_persistence',
    timeout: 60000,
  }, async (engine, backend) => {
    setEngineHostId(engine, HOST);
    const worktree = await seedWorktree(engine, HOST);
    const incarnation = await seedSource(engine, backend, 'default');
    await seedSourceBinding(engine, 'default', incarnation, worktree, '');
    await seedHostBinding(engine, worktree, HOST, '/var/tmp/c1ws-status-root');
    await admitWithEffects(engine, 'c1000000-0000-4000-8000-00000000d0d1', [{ kind: 'git', data: { relative_path: 'notes/a.md', head_pin: 'abc' } }], 'c1000000-0000-4000-8000-00000000d0e5');
    const report = await runPersistenceAdministration(engine, 'writer_status', { source_id: 'default' }) as Record<string, unknown>;
    const worktrees = report.worktrees as Array<{ id: string; owner_live: unknown }>;
    expect(worktrees.map(w => w.id)).toEqual([worktree]);
    if (worktrees.some(w => w.owner_live === null)) await ownerActivity(engine, worktrees.map(w => w.id));
    const brain = String(report.brain_id);
    const names = new Map([[worktree, 'W'], [HOST, 'HOST'], [WRITER, 'WRITER'], [incarnation, 'INC'], [brain, 'BRAIN']]);
    const { admin_state: adminState, sampled_at: _sampled, ...rest } = report;
    const answers = { keys: Object.keys(report).join(','), adminState: typeof adminState, report: settle(rest, names) };
    const settled = answers.report as Record<string, unknown>;
    // Engine facts, not reads: PGLite publishes one at a time, keeps no heartbeat rows, and sizes its worktree recovery budget apart.
    delete settled.publication_concurrency;
    delete (settled.host as Record<string, unknown>).scope;
    delete (settled.limits as Record<string, unknown>).worktreeRecoveryBytes;
    expect(settled.pinned_git_effects_active_count).toBe(1);
    expect(settled.fast_import_active_count).toBe(0);
    return answers;
  });
});

// Every typed read runs on the Rust store; only the whole report stops on its untyped reads.
test('the Rust arm compares every typed C1 writer status case and refuses only the whole report', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-writer-status.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 1, diverged: 0 });
});
