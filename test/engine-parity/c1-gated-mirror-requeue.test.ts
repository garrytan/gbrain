/**
 * C1 journal parity: `resumeGatedMirrors` (persistence/segmented-mirror-gate.ts) run end to end on a request whose
 * stored authority holds, so its retry reaches the real requeue write on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a withdrawal mirror parked only under the segmented writer gate, on a worktree this host owns, of a
 *    request from a registered, credentialed local CLI writer, is requeued by the resume pass (one request requeued;
 *    the mirror queued again with `retried` 1 and its parked list cleared). An engine that cannot run the requeue
 *    write refuses `engine_capability_missing` out of the pass, and the mirror stays parked.
 *  - Regression: the Rust case in c1-effect-scans.test.ts reaches the capability surfacing only through an injected
 *    refusal, because its request has no credentialed writer (the retry stops at its stored authority) and its
 *    worktree is held (owner_unavailable). This case reaches the real requeue on all three arms (PARITY M-b).
 *  - Why existing coverage misses it: c1-effect-retry.test.ts reaches the requeue only through `retryParkedEffects`
 *    with the owner's approval, never through the resume pass and its capability rethrow.
 *  - Seam: on the Rust arm, the test lifts the managed_persistence hold on the engine object (as
 *    lane-claim-direct.test.ts does), so the effect guard reads the worktree owner. No writer registration or authority
 *    code changes; the writer registers through `registerLocalWriter` into a per-arm GBRAIN_HOME.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { SEGMENTED_MIRROR_GATE_CODE, _resetGatedMirrorResumeForTests, resumeGatedMirrors } from '../../src/core/persistence/segmented-mirror-gate.ts';
import { _resetSegmentedWriterGateForTests } from '../../src/core/page-body/limits.ts';
import { registerLocalWriter, setEngineHostId } from '../../src/core/persistence/identity.ts';
import { retryParkedEffects } from '../../src/core/persistence/effect-retry.ts';
import { parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { seedSource, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { VERSION } from '../../src/version.ts';

const { parityTest } = parityArms(testBackends());

const HOST = 'c3000000-0000-4000-8000-0000000000c1';
const TOKEN = 'b3000000-0000-4000-8000-0000000000c1';
const REQUEST = 'b3000000-0000-4000-8000-0000000000b1';
const SLUG = 'people/alice-example';
const TARGETS = [{ slug: SLUG, page_id: 1, revision: 'e0000000-0000-4000-8000-0000000000e3' }];
const RUST_REQUEUE_STOP = "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.";

type Claimed = { id: string | number; kind: string; request_id: string; data: Record<string, unknown> | null };

/**
 * Admits one queued `remember` request from local CLI writer `writer` on `worktree`, with the authority admission
 * stores for a trusted local caller and this build's version (an older admitter would hold the segmented writer gate), inserts its withdrawal-mirror, Git and embedding effects, and claims them as
 * `host`: the mirror parks under the gate, the other two commit. Returns the request's internal id.
 */
async function gatedRequest(engine: BrainEngine, writer: string, worktree: string, host: string): Promise<string> {
  const keys = [`principal:local_cli:${writer}`, 'brain', `worktree:${worktree}`];
  const source = (await engine.readSourceMembership('default'))!;
  await engine.lockPersistenceCounters(keys);
  const authority = { version: 1, principal: { kind: 'local_cli', id: writer }, remote: false, sourceId: 'default',
    sourceIncarnation: source.incarnation, excludePrivate: false, autoLinkTrusted: true, scopes: ['read', 'write'] };
  const { id } = await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: writer, requestId: REQUEST, operation: 'remember', sourceId: 'default',
    sourceIncarnation: source.incarnation, pageId: null, slug: SLUG, worktreeId: worktree, topologyGeneration: 1,
    digest: 'd'.repeat(64), intent: { kind: 'remember', slug: SLUG }, authority, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: VERSION, admitterHostId: null, counterKeys: keys,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  } as never);
  await engine.transaction(tx => tx.insertWithdrawalEffects({ requestId: id, sourceId: 'default', targets: TARGETS }));
  for (let i = 0; i < 3; i++) {
    const next = await engine.selectClaimableEffect<Claimed>(host, []);
    if (!next) throw new Error('no claimable effect');
    const claimed = (await engine.stampEffectClaim<Claimed>({ id: next.id, token: TOKEN, ownerJson: '{}' }))!;
    const ref = { id: claimed.id, token: TOKEN };
    if (claimed.kind === 'withdrawal-mirror') {
      await engine.parkEffectRow({ ...ref, dataJson: JSON.stringify({ ...(claimed.data ?? {}), parked: [{ slug: SLUG, error_code: SEGMENTED_MIRROR_GATE_CODE }] }) });
    } else {
      await engine.completeEffectRow({ ...ref, outcomeJson: '{}' });
    }
  }
  return id;
}

/** The request's effects by kind: state, code, the parked count and the retry count. */
async function effectFacts(engine: BrainEngine, requestId: string) {
  const rows = await engine.readRequestEffects(requestId) as unknown as { kind: string; state: string; error_code: string | null }[];
  return rows.map(row => [row.kind, row.state, row.error_code]).sort((x, y) => String(x[0]) < String(y[0]) ? -1 : 1);
}

parityTest('resumeGatedMirrors requeues a gated mirror of a credentialed local writer; the Rust arm stops at the real requeue write, which it does not serve', {
  methods: ['listGatedMirrorRequests', 'readSourceRequestById', 'listRetryTrackedEffects', 'lockEffectRow', 'lockEffectGuard',
    'insertWithdrawalEffects', 'selectClaimableEffect', 'stampEffectClaim', 'completeEffectRow', 'parkEffectRow', 'insertWriteRequest'],
  timeout: 60000,
}, async (engine, backend: ParityBackend) => {
  if (backend === 'rust') Object.defineProperty(engine, 'capabilities', { value: new Set([...engine.capabilities, 'managed_persistence']), configurable: true });
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-gated-requeue-')));
  try {
    return await withEnv({ GBRAIN_HOME: home }, async () => {
      _resetGatedMirrorResumeForTests();
      _resetSegmentedWriterGateForTests();
      const writer = (await registerLocalWriter(engine, 'cli')).id;
      const incarnation = await seedSource(engine, backend, 'default');
      const worktree = await seedWorktree(engine, HOST);
      await seedSourceBinding(engine, 'default', incarnation, worktree);
      const id = await gatedRequest(engine, writer, worktree, HOST);
      setEngineHostId(engine, HOST);
      const before = await effectFacts(engine, id);
      expect(before).toEqual([['embedding', 'committed', null], ['git', 'committed', null], ['withdrawal-mirror', 'failed', 'targets_parked']]);
      const { retryParkedEffects } = await import('../../src/core/persistence/effect-retry.ts');
      // Every step of the retry except the requeue UPDATE runs in the preview, so a served preview on every arm shows the
      // Rust stop below is the requeue write itself.
      const preview = await retryParkedEffects(engine, 'default', REQUEST, true, { internalId: id });
      expect((preview!.effects as { kind: string; action: string }[]).map(e => [e.kind, e.action])).toEqual([['withdrawal-mirror', 'would_retry']]);
      const requeued = await resumeGatedMirrors(engine, HOST).catch(async (error: { code?: string; message: string }) => {
        // The Rust arm's stop, pinned: every read before the requeue UPDATE was served, the UPDATE is raw SQL the store
        // does not serve, and the refusal surfaces from the pass instead of reading as a refused retry.
        if (backend === 'rust') {
          expect({ code: error.code, message: error.message }).toEqual({ code: 'engine_capability_missing', message: RUST_REQUEUE_STOP });
          expect(await effectFacts(engine, id)).toEqual(before);
        }
        throw error;
      });
      const after = await effectFacts(engine, id);
      const [mirror] = (await engine.listRetryTrackedEffects(id, true, [])) as unknown as { kind: string; data: Record<string, unknown> }[];
      expect({ requeued, after }).toEqual({ requeued: 1,
        after: [['embedding', 'committed', null], ['git', 'committed', null], ['withdrawal-mirror', 'queued', null]] });
      expect({ kind: mirror!.kind, retried: mirror!.data.retried, parked: 'parked' in mirror!.data }).toEqual({ kind: 'withdrawal-mirror', retried: 1, parked: false });
      return { before, requeued, after, retried: mirror!.data.retried };
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the Rust arm stops this file\'s one case at the requeue write, diverging on none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-gated-mirror-requeue.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 0, refused: 1, diverged: 0 });
});
