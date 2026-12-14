/**
 * C1 journal parity: the two scans the effect worker's pass runs before it claims effects, on every arm (PGLite
 * always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts):
 *  - `listEffectRecoveries` (persistence/effect-recovery-scan.ts `selectEffectRecoveries`), the due effects holding a
 *    recovery record on a worktree this host owns;
 *  - `listGatedMirrorRequests` (persistence/segmented-mirror-gate.ts `resumeGatedMirrors`), the requests whose parked
 *    withdrawal mirror waits only on the segmented writer gate.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the recovery scan lists due effects with a recovery record on worktrees the host owns (the host compared
 *    as a uuid, so case does not matter), in effect id order, after the cursor id, at most the limit; an effect on
 *    another host's worktree or due later is left out, and the caller's cursor wraps once to the start when a page is
 *    empty. The gated scan lists each request once whose failed withdrawal mirror parked a target under the gate code,
 *    on a worktree the host owns, when every effect of the request that is not committed parked only targets under an
 *    allowed code. A host that is not a uuid refuses on both scans.
 *  - Regression: both callers sent raw SQL through `executeRaw`. The Rust engine never serves it, so the recovery
 *    scan refused (raw_sql) and the gated scan's refusal was swallowed by its catch-all and read as "nothing parked".
 *  - Why existing coverage misses it: test/effect-order-model.test.ts runs the recovery scan on PGLite and Postgres
 *    only, and no test seeded a parked gated mirror on the Rust arm.
 *  - Seam: none. Real engines; worktrees, bindings and recovery records are written through the typed stores
 *    (test/engine-parity/persistence-fixtures.ts, `publicationJournalStore().growRecoveryStaging`), effects through the
 *    typed journal members the worker uses. Generated ids and times are mapped to labels.
 *
 * Strict: a typed `engine_capability_missing` from any scan fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { selectEffectRecoveries } from '../../src/core/persistence/effect-recovery-scan.ts';
import { SEGMENTED_MIRROR_GATE_CODE, _resetGatedMirrorResumeForTests, resumeGatedMirrors } from '../../src/core/persistence/segmented-mirror-gate.ts';
import { WITHHELD_BY_MIRROR } from '../../src/core/persistence/effect-model.ts';
import { _resetSegmentedWriterGateForTests } from '../../src/core/page-body/limits.ts';
import { parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './rust-arm.ts';
import { seedSource, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { setEngineHostId } from '../../src/core/persistence/identity.ts';

const { parityTest } = parityArms(testBackends());

const WRITER = 'a0000000-0000-4000-8000-0000000000c2';
const HOST = 'c2000000-0000-4000-8000-0000000000c1';
const OTHER_HOST = 'c2000000-0000-4000-8000-0000000000c2';
const TOKEN = 'b2000000-0000-4000-8000-0000000000c1';
const TARGETS = [{ slug: 'people/alice-example', page_id: 1, revision: 'e0000000-0000-4000-8000-0000000000e2' }];
const ALLOWED = [SEGMENTED_MIRROR_GATE_CODE, WITHHELD_BY_MIRROR];

type Claimed = { id: string | number; kind: string; request_id: string; data: Record<string, unknown> | null };
type Effect = 'complete' | { park: string } | { retryMs: number };

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** A worktree owned by `host`, with source `sourceId` (created when missing) bound to it; returns the worktree id. */
async function ownedSource(engine: BrainEngine, backend: ParityBackend, sourceId: string, host: string): Promise<string> {
  const incarnation = await seedSource(engine, backend, sourceId);
  const worktree = await seedWorktree(engine, host);
  await seedSourceBinding(engine, sourceId, incarnation, worktree);
  return worktree;
}

/**
 * Admits one queued request on `worktree` and inserts its withdrawal-mirror, Git and embedding effects (on the
 * worktree `sourceId` is bound to). Then claims the three as `host` in claim order and settles each by `plan`
 * (mirror, git, embedding); returns the request's internal id and its effect ids by kind.
 */
async function request(engine: BrainEngine, requestId: string, sourceId: string, worktree: string, host: string,
  plan: [Effect, Effect, Effect]): Promise<{ id: string; effects: Record<string, string> }> {
  const keys = [`principal:local_cli:${WRITER}`, 'brain', `worktree:${worktree}`];
  const source = await engine.readSourceMembership('default');
  await engine.lockPersistenceCounters(keys);
  const { id } = await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: WRITER, requestId, operation: 'remember', sourceId: 'default',
    sourceIncarnation: source!.incarnation, pageId: null, slug: 'people/alice-example', worktreeId: worktree, topologyGeneration: 1,
    digest: 'd'.repeat(64), intent: { kind: 'remember', slug: 'people/alice-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: keys,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  await engine.transaction(tx => tx.insertWithdrawalEffects({ requestId: id, sourceId, targets: TARGETS }));
  const effects: Record<string, string> = {};
  for (const step of plan) {
    const next = await engine.selectClaimableEffect<Claimed>(host, []);
    if (!next) throw new Error(`no claimable effect for ${requestId}`);
    const claimed = await engine.stampEffectClaim<Claimed>({ id: next.id, token: TOKEN, ownerJson: '{}' });
    if (!claimed || claimed.request_id !== id) throw new Error(`claimed an effect of another request for ${requestId}`);
    effects[claimed.kind] = String(claimed.id);
    const ref = { id: claimed.id, token: TOKEN };
    if (step === 'complete') await engine.completeEffectRow({ ...ref, outcomeJson: '{}' });
    else if ('park' in step) await engine.parkEffectRow({ ...ref, dataJson: JSON.stringify({ ...(claimed.data ?? {}), parked: [{ slug: TARGETS[0]!.slug, error_code: step.park }] }) });
    else await engine.retryEffectRow({ ...ref, reason: 'parity_later', delayMs: step.retryMs });
  }
  return { id, effects };
}

/** Writes a recovery record on effect `id`, as a physical publication stages one. */
async function recover(engine: BrainEngine, id: string, stage: string): Promise<void> {
  await engine.transaction(async tx => (await tx.publicationJournalStore()).growRecoveryStaging('persistence_effects', id, { stage }, 0));
}

/** The refusal's code and message, or 'ok'. Every arm answers the cast's own error (22P02, or 22021 for a NUL byte). */
async function refusalOf(run: () => Promise<unknown>): Promise<unknown> {
  try { await run(); return 'ok'; } catch (error) { return { code: (error as { code?: unknown }).code, message: (error as Error).message }; }
}

/** HOST as other spellings the `::uuid` cast accepts: braced, and without hyphens. */
const BRACED_HOST = `{${HOST}}`;
const BARE_HOST = HOST.replace(/-/g, '');
const BAD_HOST = { code: '22P02', message: 'invalid input syntax for type uuid: "nope"' };
const NUL_HOST = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };

describe('engine parity: C1 effect worker scans', () => {
  parityTest('listEffectRecoveries lists due recoveries on owned worktrees in id order, after the cursor, within the limit', {
    methods: ['listEffectRecoveries', 'publicationJournalStore', 'insertWithdrawalEffects', 'transaction', 'selectClaimableEffect', 'stampEffectClaim',
      'completeEffectRow', 'retryEffectRow', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
    timeout: 60000,
  }, async (engine, backend) => {
    const scan = (host: string, after: string | null, limit: number) => strictly(() => engine.listEffectRecoveries<Claimed & Record<string, unknown>>(host, after, limit));
    const empty = await scan(HOST, null, 10);
    const mine = await ownedSource(engine, backend, 'default', HOST);
    const theirs = await ownedSource(engine, backend, 'c2-other', OTHER_HOST);
    // A recovery on a worktree stops claims there, so every effect settles before the recoveries are written.
    const a = await request(engine, 'b2000000-0000-4000-8000-0000000000a1', 'default', mine, HOST, ['complete', 'complete', 'complete']);
    const later = await request(engine, 'b2000000-0000-4000-8000-0000000000a2', 'default', mine, HOST, ['complete', 'complete', { retryMs: 3_600_000 }]);
    const other = await request(engine, 'b2000000-0000-4000-8000-0000000000a3', 'c2-other', theirs, OTHER_HOST, ['complete', 'complete', 'complete']);
    const noRecoveryYet = await scan(HOST, null, 10);
    await recover(engine, a.effects.embedding!, 'embedding');
    await recover(engine, a.effects.git!, 'git');
    await recover(engine, later.effects.embedding!, 'later');
    await recover(engine, other.effects.git!, 'other');
    const label = new Map<string, string>([
      [a.effects.git!, 'a.git'], [a.effects.embedding!, 'a.embedding'], [later.effects.embedding!, 'later.embedding'], [other.effects.git!, 'other.git'],
    ]);
    const shape = (rows: (Claimed & Record<string, unknown>)[]) => rows.map(row => ({
      effect: label.get(String(row.id)) ?? `unlabelled:${String(row.id)}`, kind: row.kind, request: row.request_id === a.id ? 'a' : row.request_id === other.id ? 'other' : row.request_id,
      state: row.state, recovery: row.recovery, worktree: row.worktree_id === mine ? 'mine' : row.worktree_id === theirs ? 'theirs' : row.worktree_id,
      source_id: row.source_id, attempts: Number(row.attempts), recovery_bytes: Number(row.recovery_bytes), error_code: row.error_code,
      dates: [row.updated_at, row.next_attempt_at].map(d => d instanceof Date), claim_expires_at: row.claim_expires_at ?? null,
    }));
    const ids = (rows: { id: string | number }[]) => rows.map(row => label.get(String(row.id)) ?? `unlabelled:${String(row.id)}`);
    const all = await scan(HOST, null, 10);
    const cursor = [];
    for (let i = 0; i < 3; i++) cursor.push(ids(await strictly(() => selectEffectRecoveries(engine, HOST, 1))));
    const answers = {
      empty, noRecoveryYet,
      all: shape(all),
      upper: ids(await scan(HOST.toUpperCase(), null, 10)),
      braced: ids(await scan(BRACED_HOST, null, 10)),
      bare: ids(await scan(BARE_HOST, null, 10)),
      afterFirst: ids(await scan(HOST, String(all[0]!.id), 10)),
      afterSigned: ids(await scan(HOST, ` +${String(all[0]!.id)} `, 10)),
      afterLast: ids(await scan(HOST, String(all[all.length - 1]!.id), 10)),
      limitOne: ids(await scan(HOST, null, 1)),
      limitZero: ids(await scan(HOST, null, 0)),
      otherHost: shape(await scan(OTHER_HOST, null, 10)),
      cursor,
      badHost: await refusalOf(() => engine.listEffectRecoveries('nope', null, 10)),
      nulHost: await refusalOf(() => engine.listEffectRecoveries(`${HOST}\0`, null, 10)),
    };
    expect(answers).toMatchObject({
      empty: [], noRecoveryYet: [], upper: ['a.git', 'a.embedding'], braced: ['a.git', 'a.embedding'], bare: ['a.git', 'a.embedding'],
      afterFirst: ['a.embedding'], afterSigned: ['a.embedding'], afterLast: [],
      limitOne: ['a.git'], limitZero: [], cursor: [['a.git'], ['a.embedding'], ['a.git']], badHost: BAD_HOST, nulHost: NUL_HOST,
    });
    expect(answers.all.map(row => row.effect)).toEqual(['a.git', 'a.embedding']);
    expect(answers.all[0]).toMatchObject({ kind: 'git', request: 'a', state: 'committed', recovery: { stage: 'git' }, worktree: 'mine', source_id: 'default', dates: [true, true] });
    expect(answers.otherHost.map(row => row.effect)).toEqual(['other.git']);
    return answers;
  });

  parityTest('listGatedMirrorRequests lists each owned request whose parked mirror waits only on the gate', {
    methods: ['listGatedMirrorRequests', 'insertWithdrawalEffects', 'transaction', 'selectClaimableEffect', 'stampEffectClaim', 'completeEffectRow',
      'parkEffectRow', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
    timeout: 60000,
  }, async (engine, backend) => {
    const scan = (host: string, gate = SEGMENTED_MIRROR_GATE_CODE, allowed: readonly string[] = ALLOWED) => strictly(() => engine.listGatedMirrorRequests(host, gate, allowed));
    const empty = await scan(HOST);
    const mine = await ownedSource(engine, backend, 'default', HOST);
    const theirs = await ownedSource(engine, backend, 'c2-other', OTHER_HOST);
    const gate = { park: SEGMENTED_MIRROR_GATE_CODE };
    const gated = await request(engine, 'b2000000-0000-4000-8000-0000000000b1', 'default', mine, HOST, [gate, 'complete', 'complete']);
    const withheld = await request(engine, 'b2000000-0000-4000-8000-0000000000b2', 'default', mine, HOST, [gate, { park: WITHHELD_BY_MIRROR }, 'complete']);
    const busy = await request(engine, 'b2000000-0000-4000-8000-0000000000b3', 'default', mine, HOST, [gate, { park: 'git_busy' }, 'complete']);
    const otherCode = await request(engine, 'b2000000-0000-4000-8000-0000000000b4', 'default', mine, HOST, [{ park: 'git_busy' }, 'complete', 'complete']);
    const other = await request(engine, 'b2000000-0000-4000-8000-0000000000b5', 'c2-other', theirs, OTHER_HOST, [gate, 'complete', 'complete']);
    const label = new Map([[gated.id, 'gated'], [withheld.id, 'withheld'], [busy.id, 'busy'], [otherCode.id, 'otherCode'], [other.id, 'other']]);
    const shape = (rows: { id: string; source_id: string; request_id: string }[]) => rows
      .map(row => ({ request: label.get(row.id) ?? `unlabelled:${row.id}`, source_id: row.source_id, request_id: row.request_id }))
      .sort((x, y) => x.request < y.request ? -1 : x.request > y.request ? 1 : 0);
    const answers = {
      empty,
      host: shape(await scan(HOST)),
      upper: shape(await scan(HOST.toUpperCase())),
      braced: shape(await scan(BRACED_HOST)),
      bare: shape(await scan(BARE_HOST)),
      otherHost: shape(await scan(OTHER_HOST)),
      gateOnly: shape(await scan(HOST, SEGMENTED_MIRROR_GATE_CODE, [SEGMENTED_MIRROR_GATE_CODE])),
      busyAllowed: shape(await scan(HOST, SEGMENTED_MIRROR_GATE_CODE, [...ALLOWED, 'git_busy'])),
      otherGate: shape(await scan(HOST, 'git_busy', ['git_busy'])),
      badHost: await refusalOf(() => engine.listGatedMirrorRequests('nope', SEGMENTED_MIRROR_GATE_CODE, ALLOWED)),
      nulHost: await refusalOf(() => engine.listGatedMirrorRequests(`${HOST}\0`, SEGMENTED_MIRROR_GATE_CODE, ALLOWED)),
    };
    expect(answers).toMatchObject({
      empty: [],
      host: [{ request: 'gated', source_id: 'default', request_id: 'b2000000-0000-4000-8000-0000000000b1' },
        { request: 'withheld', source_id: 'default', request_id: 'b2000000-0000-4000-8000-0000000000b2' }],
      otherHost: [{ request: 'other', source_id: 'default', request_id: 'b2000000-0000-4000-8000-0000000000b5' }],
      badHost: BAD_HOST,
      nulHost: NUL_HOST,
    });
    expect(answers.upper).toEqual(answers.host);
    expect(answers.braced).toEqual(answers.host);
    expect(answers.bare).toEqual(answers.host);
    expect(answers.gateOnly.map(row => row.request)).toEqual(['gated']);
    expect(answers.busyAllowed.map(row => row.request)).toEqual(['busy', 'gated', 'withheld']);
    expect(answers.otherGate.map(row => row.request)).toEqual(['otherCode']);
    return answers;
  });
});

// Every scan must run on the Rust store: a refusal in any of them fails here and in the cases.
test('the Rust arm compares every C1 effect scan case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-effect-scans.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});

/**
 * EFFECT-SWALLOW-1 on Rust: `resumeGatedMirrors` used to swallow every error, so the Rust refusal of its raw scan read
 * as "nothing parked". Now the scan and the retry's reads are served (LINKS-A step 2), so the retry runs on and meets
 * the refusals the SQL engines meet first. A gated mirror lives on a managed worktree, which a user's Rust brain never
 * admits (the managed_persistence hold): under the hold the source guard finds no owner, the retry refuses
 * owner_unavailable, and the mirror stays parked, as any non-capability refusal does on master (SWALLOW-SCOPE).
 * A capability refusal inside the retry still surfaces exactly, and the TTL does not hide it on the next call. The
 * retry's first store read is made to throw the Rust engine's own executeRaw refusal, because this fixture's request
 * (no credentialed local writer) stops at its stored authority before the requeue UPDATE. The real requeue stop through
 * resume, with a credentialed local writer, is pinned in c1-gated-mirror-requeue.test.ts; the owner-host retry without
 * resume is pinned in c1-effect-retry.test.ts.
 */
describe('resumeGatedMirrors on Rust', () => {
  let opened: Awaited<ReturnType<typeof openRustBrain>> | null = null;
  beforeAll(async () => { if (rustArmRequested()) { opened = await openRustBrain(); await opened.engine.initSchema(); } });
  afterAll(async () => { if (opened) { await opened.engine.disconnect(); removeBrainDir(opened.dir); } });

  test.skipIf(!rustArmRequested())('a parked gated mirror is found; an owner refusal leaves it parked, a capability refusal in its retry surfaces exactly, twice', async () => {
    const engine = opened!.engine as unknown as BrainEngine;
    _resetGatedMirrorResumeForTests();
    _resetSegmentedWriterGateForTests();
    const mine = await ownedSource(engine, 'rust', 'default', HOST);
    const gated = await request(engine, 'b2000000-0000-4000-8000-0000000000c1', 'default', mine, HOST, [{ park: SEGMENTED_MIRROR_GATE_CODE }, 'complete', 'complete']);
    expect((await engine.listGatedMirrorRequests(HOST, SEGMENTED_MIRROR_GATE_CODE, ALLOWED)).map(row => row.id)).toEqual([gated.id]);
    setEngineHostId(engine, HOST);
    const parked = [['embedding', 'committed', null], ['git', 'committed', null], ['withdrawal-mirror', 'failed', 'targets_parked']];
    const { retryParkedEffects } = await import('../../src/core/persistence/effect-retry.ts');
    const direct = await retryParkedEffects(engine, 'default', gated.id, false, { internalId: gated.id })
      .then(() => 'resolved', (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }));
    expect(direct).toEqual({ code: 'owner_unavailable', message: 'The effect requires its active canonical owner.' });
    expect(await resumeGatedMirrors(engine, HOST)).toBe(0);
    expect((await engine.readRequestEffects(gated.id)).map(e => [e.kind, e.state, e.error_code])).toEqual(parked);
    // The Rust engine's own refusal of raw SQL, thrown from inside the retry.
    const rawRefusal = await engine.executeRaw('SELECT 1').then(() => null, (error: unknown) => error);
    expect(rawRefusal).not.toBeNull();
    const served = engine.listRetryTrackedEffects;
    (engine as { listRetryTrackedEffects: unknown }).listRetryTrackedEffects = async () => { throw rawRefusal; };
    _resetGatedMirrorResumeForTests();
    const refusal = { code: 'engine_capability_missing', reason: 'raw_sql', detail: 'member=executeRaw capability=raw_sql outcome=none written=nothing' };
    const shown = async () => {
      try { await resumeGatedMirrors(engine, HOST); return 'resolved'; } catch (error) {
        const e = error as { code?: unknown; reason?: unknown; detail?: unknown; envelope?: { code?: unknown; detail?: { reason?: unknown; detail?: unknown } } };
        return { code: e.code ?? e.envelope?.code, reason: e.reason ?? e.envelope?.detail?.reason, detail: e.detail ?? e.envelope?.detail?.detail };
      }
    };
    expect(await shown()).toEqual(refusal);
    expect(await shown()).toEqual(refusal);
    (engine as { listRetryTrackedEffects: unknown }).listRetryTrackedEffects = served;
    // Nothing was requeued: the mirror stays parked under the gate.
    expect((await engine.readRequestEffects(gated.id)).map(e => [e.kind, e.state, e.error_code])).toEqual(parked);
  });
});
