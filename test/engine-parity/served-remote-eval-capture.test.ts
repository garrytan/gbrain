/**
 * BrainEngine parity: the eval-capture failure log as a remote caller's operations reach it, over the served wire
 * (listEvalCaptureFailures).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) listEvalCaptureFailures,
 *    called by a remote caller with no identity and by the remote member alice-example, answers what PGLite answers in
 *    process for the same caller: every logged failure with its reason, the failures since a cutoff (the doctor passes a
 *    Date 24 hours back), a cutoff in the future, a cutoff before every row, and an empty log. The member takes no page, source
 *    or privacy input.
 *  - Regression: a served answer that differs from the in-process one (a failure dropped, a reason changed, the cutoff read
 *    in the wrong zone or as the epoch) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: code-eval-salience.test.ts calls listEvalCaptureFailures on the arm's own engine, and no
 *    served case calls it with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Failures are written with logEvalCaptureFailure; the reads run inside withRemoteCaller. The failure log belongs
 *    to the brain, not to a page, so the open / private / readers split does not apply: both remote callers read the same rows.
 *    Ids and times are per arm, so answers carry the reason only, and the case waits until the clock is past the newest row
 *    before it takes a cutoff, so no read depends on how fast the calls ran.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** A cutoff just after the newest stored timestamp, then a bounded wait until the wall clock passes it, so the next row is stamped after it. */
async function cutoffAfter(engine: BrainEngine): Promise<Date> {
  const stamps = (await engine.listEvalCaptureFailures()).map(f => new Date(f.ts).getTime());
  const cutoff = new Date(Math.max(...stamps) + 1);
  const deadline = Date.now() + 2_000;
  while (Date.now() <= cutoff.getTime()) {
    if (Date.now() > deadline) throw new Error(`wall clock did not pass ${cutoff.toISOString()} within 2 s`);
    await delay(2);
  }
  return cutoff;
}

parityTest('a remote caller lists eval-capture failures of every reason, since a cutoff, and of an empty log as the in-process read does', {
  methods: ['logEvalCaptureFailure', 'listEvalCaptureFailures'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const view = (rows: Awaited<ReturnType<BrainEngine['listEvalCaptureFailures']>>) => {
    for (const r of rows) expect(Number.isFinite(new Date(r.ts).getTime())).toBe(true);
    return sorted(rows.map(r => r.reason));
  };
  const before = { world: view(await asWorld(() => engine.listEvalCaptureFailures())), alice: view(await asAlice(() => engine.listEvalCaptureFailures({ since: new Date(Date.now() - 24 * 3600 * 1000) }))) };
  expect(before).toEqual({ world: [], alice: [] });
  for (const reason of ['db_down', 'rls_reject', 'check_violation'] as const) await engine.logEvalCaptureFailure(reason);
  const cutoff = await cutoffAfter(engine);
  for (const reason of ['scrubber_exception', 'other', 'db_down'] as const) await engine.logEvalCaptureFailure(reason);
  const read = async (as: As) => ({
    all: view(await as(() => engine.listEvalCaptureFailures())),
    noFilter: view(await as(() => engine.listEvalCaptureFailures({}))),
    lastDay: view(await as(() => engine.listEvalCaptureFailures({ since: new Date(Date.now() - 24 * 3600 * 1000) }))),
    sinceCutoff: view(await as(() => engine.listEvalCaptureFailures({ since: cutoff }))),
    future: view(await as(() => engine.listEvalCaptureFailures({ since: new Date(Date.now() + 3_600_000) }))),
    beforeAll: view(await as(() => engine.listEvalCaptureFailures({ since: new Date(0) }))),
  });
  const answer = { before, world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.all).toEqual(['check_violation', 'db_down', 'db_down', 'other', 'rls_reject', 'scrubber_exception']);
  expect(answer.world.sinceCutoff).toEqual(['db_down', 'other', 'scrubber_exception']);
  expect(answer.world.future).toEqual([]);
  return answer;
});
