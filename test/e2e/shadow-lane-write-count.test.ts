/**
 * Criterion 5's write bar counts every qualifying write call (src/shadow/write-bar.ts), also the ones the persistence
 * consumer publishes in the warm single-write transaction it runs on a reserved connection (consumer.ts `onLane`,
 * wrapper.ts `laneConnection`). That path runs on Postgres with `single_write_group` on and a pool of at least three,
 * whenever a writer claim routes put_page through the consumer: a managed brain, and also a claimed brain that is not
 * activated (`gbrain sources writer claim`, shared-skills setup, trust release-publish, memory-mutations).
 *
 * Protects: 35 put_page calls note 35 putPage writes with no claim, with a claim, and on a managed brain, with and
 * without a write sampler, and the claimed cases publish at least one of them in the reserved-connection transaction.
 * Regression it catches: the lane's transaction counted nothing (0 of 35 here), so the swap's write bar read too low
 * (the unsafe direction: a brain could swap early).
 * Needs DATABASE_URL; skips without it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hasDatabase } from './helpers.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { resetWriteSwitches } from '../../src/core/persistence/switches.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine, type ShadowSink } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';

const d = hasDatabase() ? describe : describe.skip;
const WRITES = 35;

type Mode = 'no_claim' | 'claimed_not_activated' | 'managed';

interface Counts {
  /** putPage calls the shadow's write meter noted. */
  noted: number;
  /** putPage calls that ran inside a transaction on a reserved connection (the warm single-write transaction). */
  inReserved: number;
  /** Pages stored in the database after the run. */
  stored: number;
}

/**
 * Runs WRITES put_page calls through a shadow-wrapped Postgres engine. `sampler` false leaves the write sampler out,
 * as on a brain that is not seeded yet: the write meter must count all the same.
 */
async function countPutPages(mode: Mode, sampler = true): Promise<Counts> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-lane-count-'));
  try {
    return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      resetWriteSwitches();
      const { engine, close } = await isolatedPersistencePostgres(process.env.GBRAIN_LANE_TEST_URL!);
      // Counts the putPage calls that run inside a transaction on a reserved connection: the warm single-write
      // transaction. The spy sits below the shadow wrapper, on the bare engine, and forwards every argument unchanged.
      let inReserved = 0;
      const reserve = engine.withReservedConnection.bind(engine) as (cb: (conn: any) => unknown, ...rest: unknown[]) => Promise<unknown>;
      (engine as any).withReservedConnection = (cb: (conn: any) => unknown, ...rest: unknown[]) => reserve((conn: any) => cb(!conn || typeof conn.transaction !== 'function' ? conn : new Proxy(conn, {
        get: (target, prop) => (prop !== 'transaction' ? Reflect.get(target, prop, target) : (fn: unknown, ...opts: unknown[]) => target.transaction(typeof fn !== 'function' ? fn : (tx: any) => (fn as (t: unknown) => unknown)(new Proxy(tx, {
          get: (t, p) => (p !== 'putPage' ? Reflect.get(t, p, t) : (...a: unknown[]) => { inReserved++; return t.putPage(...a); }),
        })), ...opts)),
      })), ...rest);
      const noted: string[] = [];
      const sink: ShadowSink = { counters: newMirrorCounters(), offer: () => undefined, active: () => true, noteWrite: (op: string) => { noted.push(op); } };
      const writes = sampler ? createWriteSampler({ rate: 0, send: () => true, active: () => true }) : undefined;
      const wrapped = wrapShadowEngine(engine as BrainEngine, sink, { sampleRate: 0, writes });
      try {
        const root = join(home, 'content'); mkdirSync(root);
        // With no claim the source has no checkout: a database-only source, written directly (no consumer, no reserved connection).
        if (mode !== 'no_claim') { await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]); await claimWorktree(wrapped, 'default', root); }
        if (mode === 'managed') await activateSharedSkillPersistence(wrapped, { confirmQuiesced: true });
        const ctx: OperationContext = { engine: wrapped, config: { engine: 'postgres', embedding_disabled: true }, sourceId: 'default',
          remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
        for (let i = 0; i < WRITES; i++) {
          const slug = `notes/lane-${i}`;
          await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content: `---\ntitle: ${slug}\n---\n\nBody ${i}.\n` }, waitMs: 20_000 });
        }
        const [row] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE source_id='default' AND slug LIKE 'notes/lane-%' AND deleted_at IS NULL");
        return { noted: noted.filter((op) => op === 'putPage').length, inReserved, stored: row?.n ?? 0 };
      } finally { await disposePersistenceConsumer(wrapped); await disposePersistenceConsumer(engine as BrainEngine); await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); resetWriteSwitches(); }
}

d('the write meter counts warm single-write transaction writes on Postgres', () => {
  beforeAll(() => { assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!); process.env.GBRAIN_LANE_TEST_URL = process.env.DATABASE_URL; });
  afterAll(() => { delete process.env.GBRAIN_LANE_TEST_URL; });

  const report = (name: string, r: Counts) => console.log(`[lane-count] ${name} noted=${r.noted}/${WRITES} in_reserved_tx=${r.inReserved} stored=${r.stored}`);

  test('no writer claim: every put_page is counted', async () => {
    const r = await countPutPages('no_claim');
    report('no_claim', r);
    expect(r.stored).toBe(WRITES);
    expect(r.noted).toBe(WRITES);
  }, 180_000);

  for (const mode of ['claimed_not_activated', 'managed'] as const) {
    for (const sampler of [true, false]) {
      const label = `${mode}${sampler ? '' : ' (no sampler: not seeded yet)'}`;
      test(`${label}: every put_page is counted, also the ones published in the reserved-connection transaction`, async () => {
        const r = await countPutPages(mode, sampler);
        report(label, r);
        expect(r.stored).toBe(WRITES);
        // At least one write ran in the warm transaction, so the case cannot pass on the pool alone; the consumer may still
        // send some to the pool when a probe holds the reserved connection or too few pool slots are free.
        expect(r.inReserved).toBeGreaterThanOrEqual(1);
        expect(r.noted).toBe(WRITES);
      }, 180_000);
    }
  }
});
