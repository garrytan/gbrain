/**
 * C1 census item 6 (journal.ts:1224): the resident owner's segment storage sweep reads through typed members, so a Rust
 * brain runs it instead of refusing at its first statement every maintenance pass.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: sweepSegmentStorage asks the engine whether it holds any segment storage (hasSegmentStorage) and returns
 *    when it holds none. With storage on an unmanaged brain it runs one sweep that expires stagings. On a managed brain it
 *    lists the bound sources this engine's host owns (persistenceUpkeepStore().listOwnedBoundSources(hostIdFor(engine)),
 *    the id the engine was given at open, not the process's file identity) and
 *    sweeps each owned source. Every engine answers the same; PGLite and Postgres send the same SQL text as before
 *    (both members' statements are pinned byte for byte where they live, engine-sql/write-guards.ts and
 *    engine-sql/persistence-upkeep.ts).
 *  - Regression: the sweep sent both reads through executeRaw, which a Rust brain refuses (raw_sql), so the consumer's
 *    maintenance pass reported an engine_capability_missing error on every pass and never swept.
 *  - Why existing coverage misses it: the sweep's callers (busy-agent soak, managed streamed import) run on PGLite and
 *    Postgres only; no parity case ran the sweep on the Rust arm.
 *  - Seams: case 2 makes hasSegmentStorage answer true and records sweepSegments (a Rust brain refuses sweepSegments
 *    itself: named limit, page_body sweep not exported); case 3 makes readManagedMode answer true (a Rust brain cannot
 *    activate managed mode yet) and records the owned-source read; the Rust arm then refuses that read with its own
 *    managed_persistence label (named limit), never raw_sql. Everything else is real engines.
 */
import { expect, spyOn, test } from 'bun:test';
import { parityArms } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { sweepSegmentStorage } from '../../src/core/persistence/journal.ts';
import * as managedMode from '../../src/core/persistence/managed-mode.ts';
import { hostIdFor, setEngineHostId } from '../../src/core/persistence/identity.ts';
import type { SegmentSweepOptions, SegmentSweepResult } from '../../src/core/page-body/types.ts';

const { arms, resetArm } = parityArms(testBackends());
const failure = (error: unknown) => {
  const e = error as { code?: unknown; detail?: unknown } | undefined;
  return { code: e?.code ?? null, detail: e?.detail ?? null };
};

test('a brain with no segment storage answers the sweep probe and returns, on every engine', async () => {
  const ran: string[] = [];
  const outcomes: Array<{ backend: string; outcome: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    const sweeps: unknown[] = [];
    const sweep = spyOn(engine, 'sweepSegments').mockImplementation(async (opts?: SegmentSweepOptions) => { sweeps.push(opts ?? null); return {} as SegmentSweepResult; });
    let error: unknown = null;
    try { await sweepSegmentStorage(engine); } catch (caught) { error = caught; } finally { sweep.mockRestore(); }
    ran.push(arm.backend);
    outcomes.push({ backend: arm.backend, outcome: { error: error ? failure(error) : null, present: await engine.hasSegmentStorage(), sweeps } });
  }
  expect(ran).toEqual(arms().map(arm => arm.backend));
  expect(ran.includes('rust')).toBe(rustArmRequested());
  expect(outcomes).toEqual(ran.map(backend => ({ backend, outcome: { error: null, present: false, sweeps: [] } })));
}, 60_000);

test('segment storage on an unmanaged brain runs one sweep that expires stagings, on every engine', async () => {
  const ran: string[] = [];
  const outcomes: Array<{ backend: string; outcome: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    const sweeps: unknown[] = [];
    const probe = spyOn(engine, 'hasSegmentStorage').mockResolvedValue(true);
    const sweep = spyOn(engine, 'sweepSegments').mockImplementation(async (opts?: SegmentSweepOptions) => { sweeps.push(opts ?? null); return {} as SegmentSweepResult; });
    let error: unknown = null;
    let probed = -1;
    try { await sweepSegmentStorage(engine); } catch (caught) { error = caught; } finally { probed = probe.mock.calls.length; probe.mockRestore(); sweep.mockRestore(); }
    ran.push(arm.backend);
    outcomes.push({ backend: arm.backend, outcome: { error: error ? failure(error) : null, probed, sweeps } });
  }
  expect(ran).toEqual(arms().map(arm => arm.backend));
  expect(outcomes).toEqual(ran.map(backend => ({ backend, outcome: { error: null, probed: 1, sweeps: [{ expireStagings: true }] } })));
}, 60_000);

test('on a managed brain the sweep lists the bound sources this host owns through the upkeep store, on every engine', async () => {
  const ran: string[] = [];
  const outcomes: Array<{ backend: string; outcome: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    // A host id given to this engine at open, distinct from this process's file identity: the sweep must ask for the
    // sources the engine's own host owns, never the process's.
    const given = '0c1e5e6e-0000-4000-8000-00000000c6c6';
    setEngineHostId(engine, given);
    const asked: string[] = [];
    const sweeps: unknown[] = [];
    const realStore = engine.persistenceUpkeepStore;
    const probe = spyOn(engine, 'hasSegmentStorage').mockResolvedValue(true);
    const managed = spyOn(managedMode, 'readManagedMode').mockResolvedValue(true);
    const store = spyOn(engine, 'persistenceUpkeepStore').mockImplementation(async () => {
      const real = await realStore.call(engine);
      return { ...real, listOwnedBoundSources: async (hostId: string) => { asked.push(hostId); return real.listOwnedBoundSources(hostId); } };
    });
    const sweep = spyOn(engine, 'sweepSegments').mockImplementation(async (opts?: SegmentSweepOptions) => { sweeps.push(opts ?? null); return {} as SegmentSweepResult; });
    let error: unknown = null;
    let managedRead = -1;
    try { await sweepSegmentStorage(engine); } catch (caught) { error = caught; } finally { managedRead = managed.mock.calls.length; probe.mockRestore(); managed.mockRestore(); store.mockRestore(); sweep.mockRestore(); }
    ran.push(arm.backend);
    outcomes.push({ backend: arm.backend, outcome: { error: error ? failure(error) : null, managedRead, asked: asked.length, host: asked[0] === given ? 'engine' : asked[0] === hostIdFor() ? 'process' : (asked[0] ?? null), processDiffers: hostIdFor() !== given, sweeps } });
  }
  expect(ran).toEqual(arms().map(arm => arm.backend));
  // A Rust brain answers the owned-source read with its own labelled refusal (it holds no managed persistence yet), not raw_sql.
  const refused = { code: 'engine_capability_missing', detail: 'member=listOwnedBoundSources capability=managed_persistence outcome=none written=nothing' };
  expect(outcomes).toEqual(ran.map(backend => ({ backend, outcome: { error: backend === 'rust' ? refused : null, managedRead: 1, asked: 1, host: 'engine', processDiffers: true, sweeps: [] } })));
}, 60_000);
