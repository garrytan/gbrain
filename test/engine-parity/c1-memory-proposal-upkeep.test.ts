/**
 * C1 journal (PUT-WARNING-1 site memory-proposals.ts:193, owner ruling JOURNAL): the memory proposal queue's upkeep
 * (`runMemoryProposalUpkeep`, src/core/persistence/memory-proposals.ts, run by consumer idle maintenance) runs on typed
 * members on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: upkeep expires overdue proposals (`expireMemoryProposals`), reads the waiting ones
 *    (`listAwaitingMemoryProposals`) and purges closed ones past retention (`purgeMemoryProposals`), and sends no
 *    `executeRaw` of its own. On the SQL engines those members send the three statements upkeep sent at d1c32ccd73
 *    (frozen below with their sha256), so the counts match the old pass. On a Rust brain the store made itself the
 *    answers are none expired, none waiting and none purged, and they are exact: the store keeps no memory proposals
 *    (no Rust crate names memory_proposals), and every statement in src/ that writes memory_proposals outside those two
 *    members is raw SQL in memory-proposals.ts, which the Rust engine refuses (pinned below, source and live). A seeded
 *    Rust copy refuses the three members: the seed does not copy memory proposals.
 *  - Regression: upkeep sent the three statements through `executeRaw`, which the Rust engine never serves
 *    (engine_capability_missing, raw_sql), so every idle maintenance pass on a Rust brain reported a refusal.
 *  - Why existing coverage misses it: a68-memory-proposal-upkeep and qm-memory-propose run the SQL engines only.
 *  - Seam: the raw-call capture wraps `arm.engine.executeRaw` and keeps the calls whose caller frame is
 *    memory-proposals.ts; it is restored after the case. The seeded-copy case gives the adapter a store handle that
 *    answers a seed id. Rows are seeded by SQL, so the count case runs on the SQL arms only. Everything else is real
 *    engines.
 *
 * Named limit: the fixed answers are a fixed-answer member family (as the effect worker's fixed answers): they hold
 * only while no Rust path can write memory_proposals; the source pin below fails when one appears.
 */
import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { cancelOwnProposal, insertProposal, readProposalLimits, runMemoryProposalUpkeep, type MemoryProposal } from '../../src/core/persistence/memory-proposals.ts';
import * as writeMisc from '../../src/core/rust-engine/store-members/write-misc.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const { arms, resetArm } = parityArms(testBackends());
const ROOT = join(import.meta.dir, '..', '..');

/** The three statements upkeep sent through executeRaw at d1c32ccd73, verbatim. */
const FROZEN = {
  expire: "UPDATE memory_proposals SET state='expired', reason=$1, decided_by='gbrain:expiry', decided_at=now(), updated_at=now()\n      WHERE state='awaiting_owner' AND expires_at<=now() RETURNING 1",
  awaiting: "SELECT * FROM memory_proposals WHERE state='awaiting_owner'\n    ORDER BY created_at LIMIT $1",
  purge: "DELETE FROM memory_proposals WHERE state<>'awaiting_owner'\n    AND COALESCE(decided_at, updated_at) <= now() - ($1::integer * interval '1 day') RETURNING 1",
};
/** sha256 of the three statements joined by newlines. */
const FROZEN_SHA = '2669240245fe78d1aa70da8ae96ee2a32f4e4bde911318f1ced0656367355bbe';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const outcome = async (run: () => Promise<unknown>) => {
  try { return { value: await run() }; } catch (error) { return { code: (error as { code?: string }).code, message: (error as Error).message }; }
};

/** Records the executeRaw calls memory-proposals.ts itself makes on `engine` (its stack frame); returns the restore. */
function captureRaw(engine: BrainEngine, raw: string[]): () => void {
  const target = engine as unknown as { executeRaw: (...args: unknown[]) => Promise<unknown> };
  const own = Object.prototype.hasOwnProperty.call(target, 'executeRaw');
  const original = target.executeRaw;
  target.executeRaw = function (this: unknown, ...args: unknown[]) {
    if ((new Error().stack?.split('\n')[2] ?? '').includes('src/core/persistence/memory-proposals.ts')) raw.push(String(args[0]));
    return original.apply(this, args);
  };
  return () => { if (own) target.executeRaw = original; else delete (target as { executeRaw?: unknown }).executeRaw; };
}

const INSERT = `INSERT INTO memory_proposals (principal_kind, principal_id, request_id, system, external_id, member_id, source_id,
  source_incarnation, kind, operation, slug, payload, payload_digest, authority, state, decided_at, updated_at, expires_at)
  VALUES ('oauth', 'client-a', $1::uuid, 'slack', 'U0ALICE', 'alice-example', 'default', $2::uuid, 'timeline', 'add_timeline_entry',
  'companies/acme-example', '{}'::jsonb, 'digest', '{}'::jsonb, $3, $4::timestamptz, COALESCE($4::timestamptz, now()), $5::timestamptz)`;

test('the frozen statements are the d1c32ccd73 literals, and the SQL members send them verbatim', () => {
  expect(sha(Object.values(FROZEN).join('\n'))).toBe(FROZEN_SHA);
  const engineSql = readFileSync(join(ROOT, 'src/core/engine-sql/write-misc.ts'), 'utf8');
  for (const statement of Object.values(FROZEN)) expect(engineSql.split(`\`${statement}\``).length - 1).toBe(1);
  const upkeep = readFileSync(join(ROOT, 'src/core/persistence/memory-proposals.ts'), 'utf8');
  for (const statement of Object.values(FROZEN)) expect(upkeep.includes(statement)).toBe(false);
});

test('every statement that writes memory_proposals is a SQL member or raw SQL, and no Rust crate names the table', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') || path.endsWith('.rs') ? [path] : [];
  });
  const writes: string[] = [];
  for (const path of files(join(ROOT, 'src'))) {
    const lines = readFileSync(path, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/\b(INSERT INTO|UPDATE|DELETE FROM)\s+memory_proposals\b/.test(line)) writes.push(`${relative(ROOT, path)}:${line.includes('.executeRaw') ? 'executeRaw' : 'other'}:${i}`);
    });
  }
  const byFile = writes.map(w => w.split(':').slice(0, 2).join(':')).sort();
  expect(byFile).toEqual([
    'src/core/engine-sql/write-misc.ts:executeRaw', 'src/core/engine-sql/write-misc.ts:executeRaw',
    'src/core/persistence/memory-proposals.ts:executeRaw', 'src/core/persistence/memory-proposals.ts:executeRaw',
    'src/core/persistence/memory-proposals.ts:executeRaw', 'src/core/persistence/memory-proposals.ts:executeRaw',
  ]);
  const crates = files(join(ROOT, 'rust/crates')).filter(path => readFileSync(path, 'utf8').includes('memory_proposals'));
  expect(crates).toEqual([]);
});

for (const backend of testBackends()) {
  test(`memory proposal upkeep SQL ${backend}: expires, purges and lists as the old pass did, with no executeRaw`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    const incarnation = randomUUID();
    const ids = { overdue: randomUUID(), closedOld: randomUUID(), closedNew: randomUUID(), fresh: randomUUID() };
    const day = 86_400_000, now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    await engine.executeRaw(INSERT, [ids.overdue, incarnation, 'awaiting_owner', null, iso(now - day)]);
    await engine.executeRaw(INSERT, [ids.closedOld, incarnation, 'denied', iso(now - 400 * day), iso(now - 399 * day)]);
    await engine.executeRaw(INSERT, [ids.closedNew, incarnation, 'denied', iso(now - day), iso(now)]);
    await engine.executeRaw(INSERT, [ids.fresh, incarnation, 'awaiting_owner', null, iso(now + day)]);
    expect((await engine.listAwaitingMemoryProposals(10)).map(r => String(r.request_id)).sort()).toEqual([ids.fresh, ids.overdue].sort());
    const raw: string[] = [];
    const restore = captureRaw(engine, raw);
    // scanLimit 0: the waiting list is read but empty, so no stored authority is checked and no proposal is closed.
    let result: unknown;
    try { result = await runMemoryProposalUpkeep(engine, { scanLimit: 0 }); } finally { restore(); }
    expect(raw).toEqual([]);
    const limits = await readProposalLimits(engine);
    expect(limits.retentionDays).toBeLessThan(399);
    expect(result).toEqual({ expired: 1, closed: 0, failed: 0, purged: 1 });
    const states = await engine.executeRaw<{ request_id: string; state: string }>('SELECT request_id::text AS request_id, state FROM memory_proposals ORDER BY request_id');
    expect(Object.fromEntries(states.map(r => [r.request_id, r.state]))).toEqual({
      [ids.overdue]: 'expired', [ids.closedNew]: 'denied', [ids.fresh]: 'awaiting_owner',
    });
    expect((await engine.listAwaitingMemoryProposals(10)).map(r => String(r.request_id))).toEqual([ids.fresh]);
    expect(await engine.expireMemoryProposals('again')).toBe(0);
    expect(await engine.purgeMemoryProposals(limits.retentionDays)).toBe(0);
  }, 60_000);
}

describe('engine parity: memory proposal upkeep on a Rust brain', () => {
  test('upkeep runs on every arm; a store-made Rust brain answers none expired, waiting or purged', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const raw: string[] = [];
      const restore = captureRaw(arm.engine, raw);
      try {
        seen[arm.backend] = {
          upkeep: await outcome(() => runMemoryProposalUpkeep(arm.engine)),
          awaiting: await outcome(() => arm.engine.listAwaitingMemoryProposals(10)),
          expire: await outcome(() => arm.engine.expireMemoryProposals('reason')),
          purge: await outcome(() => arm.engine.purgeMemoryProposals(30)),
          raw,
        };
      } finally { restore(); }
    }
    const empty = { upkeep: { value: { expired: 0, closed: 0, failed: 0, purged: 0 } }, awaiting: { value: [] }, expire: { value: 0 }, purge: { value: 0 }, raw: [] };
    for (const backend of Object.keys(seen)) expect({ backend, ...(seen[backend] as object) }).toEqual({ backend, ...empty });
    if (rustArmRequested()) expect(Object.keys(seen)).toContain('rust');
  }, 120_000);

  test('every proposal write refuses on a Rust brain before anything runs, so a Rust brain never holds a proposal', async () => {
    if (!rustArmRequested()) return;
    const arm = arms().find(a => a.backend === 'rust')!;
    await resetArm(arm);
    const engine = arm.engine;
    const limits = await readProposalLimits(engine);
    const principal = { kind: 'oauth', id: 'client-a' } as never;
    const insert = await outcome(() => insertProposal(engine, {
      principal, requestId: randomUUID(), actor: { system: 'slack', external_id: 'U0ALICE', member: 'alice-example' }, sourceId: 'default',
      sourceIncarnation: randomUUID(), kind: 'timeline', operation: 'add_timeline_entry', slug: 'companies/acme-example', toSlug: null,
      payload: {}, digest: 'digest', expectedRevision: null, authority: {} as never,
    }, limits));
    expect(insert).toMatchObject({ code: 'engine_capability_missing' });
    const row = { principal_kind: 'oauth', principal_id: 'client-a', request_id: randomUUID(), state: 'awaiting_owner' } as unknown as MemoryProposal;
    expect(await outcome(() => cancelOwnProposal(engine, row))).toMatchObject({ code: 'engine_capability_missing' });
    expect(await engine.listAwaitingMemoryProposals(10)).toEqual([]);
  }, 60_000);
});

describe('the Rust adapters on a seeded copy', () => {
  /** A store handle that records every method the adapter reads; a seed id makes it a seeded copy. */
  const fakeBrain = (seedId: string | null, calls: string[]) => new Proxy({}, {
    get: (_t, prop) => typeof prop !== 'string' || prop === 'then' ? undefined : async () => {
      calls.push(prop);
      return prop === 'storedSeedId' ? seedId : undefined;
    },
  }) as never;
  const members: ReadonlyArray<readonly [string, (b: never) => Promise<unknown>, unknown]> = [
    ['expireMemoryProposals', (b: never) => writeMisc.expireMemoryProposals(b, 'reason'), 0],
    ['listAwaitingMemoryProposals', (b: never) => writeMisc.listAwaitingMemoryProposals(b, 10), []],
    ['purgeMemoryProposals', (b: never) => writeMisc.purgeMemoryProposals(b, 30), 0],
  ];
  for (const [name, call, answer] of members) {
    test(`${name}: a seeded copy refuses engine_capability_missing after the store round trip`, async () => {
      const calls: string[] = [];
      const got = await outcome(() => call(fakeBrain('seed-1', calls)));
      expect(got).toMatchObject({ code: 'engine_capability_missing' });
      expect((got as { message: string }).message).toContain(name);
      expect(calls).toEqual(['pingStoreWith', 'storedSeedId']);
    });
    test(`${name}: a store-made brain answers ${JSON.stringify(answer)}`, async () => {
      const calls: string[] = [];
      expect(await call(fakeBrain(null, calls))).toEqual(answer);
      expect(calls).toEqual(['pingStoreWith', 'storedSeedId']);
    });
  }
});
