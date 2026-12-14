/**
 * C1 carry parity: the tier keeper of a fence append (trust/fence-append.ts withPageTierKept), on every arm (PGLite
 * always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a fence append rewrites the page body under the writer's tier; the keeper reads the page's tier and
 *    origin before the write (live page by source and slug), reads them again after it (by id), and restores the prior
 *    tier and origin when either changed, through the promotion capability when it raises the tier back. An owner page
 *    that an agent-tier writer appends to keeps its tier and origin; without the keeper the same write lowers it (so the
 *    restore is real work on each arm, not a no-op). `readPageTrustForFenceAppend` gives `{ id, trust_tier,
 *    write_origin }` for a live page by key, for any page by id (a soft-deleted one too), and null for a missing page;
 *    `restorePageTrust` does nothing for an unknown id. Each answer is the same on every arm.
 *  - Regression: the keeper ran three statements through `executeRaw`, which the Rust engine refuses, so every
 *    `remember` on a Rust brain stopped at publication (facts/fence-fact-append.ts -> persistence/memory-prepare.ts)
 *    with a typed `engine_capability_missing`.
 *  - Why existing coverage misses it: test/fence-chunk-overlay.test.ts runs the keeper on the SQL engines only, and
 *    no case drove a fence append through a Rust arm.
 *  - Seam: none. Real engines, typed members. test/fence-append-trust-sql-pin.test.ts pins the SQL text.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached both members (transactions included).
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';
import { withPageTierKept } from '../../src/core/trust/fence-append.ts';
import type { TrustTier } from '../../src/core/trust/tier.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readPageTrustForFenceAppend', 'restorePageTrust'] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure (transactions included). */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
  return wrap(engine);
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const SRC = 'default';
const OWNER = 'people/alice-example';
const PLAIN = 'people/bob-example';
const GONE = 'people/carol-example';
const trust = (tier: TrustTier, channel: string) => ({ tier, origin: { channel } });
const body = (lines: string[]) => `# Example\n\n${lines.map(l => `- ${l}`).join('\n')}\n`;

async function put(engine: BrainEngine, slug: string, lines: string[], tier: TrustTier, channel: string): Promise<void> {
  await maintenanceTransaction(engine, tx => tx.putPage(slug, { type: 'person', title: 'Example', compiled_truth: body(lines) }, { sourceId: SRC }),
    trust(tier, channel));
}
/** A fence-style body rewrite (no new authorship), under `tier`; with `keep`, inside the tier keeper. */
async function append(engine: BrainEngine, slug: string, lines: string[], tier: TrustTier, keep: boolean): Promise<void> {
  await maintenanceTransaction(engine, tx => {
    const write = () => tx.refreshPageBody(slug, SRC, body(lines), '', `stale-${lines.length}`);
    return keep ? withPageTierKept(tx, { sourceId: SRC, slug }, write) : write();
  }, trust(tier, 'mcp:remember'));
}
const read = async (engine: BrainEngine, slug: string) => {
  const row = await engine.readPageTrustForFenceAppend({ sourceId: SRC, slug });
  return row ? { tier: row.trust_tier, origin: row.write_origin } : null;
};

describe('C1 carry: the tier keeper of a fence append', () => {
  parityTest('an agent append to an owner page keeps its tier and origin; without the keeper it lowers', {
    methods: ['putPage', 'refreshPageBody', 'readPageTrustForFenceAppend', 'restorePageTrust'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    await put(engine, OWNER, ['Founded acme-example'], 'operator_curated', 'cli:put');
    await put(engine, PLAIN, ['Lives in a placeholder town'], 'operator_curated', 'cli:put');
    const before = { owner: await read(engine, OWNER), plain: await read(engine, PLAIN) };
    await append(engine, OWNER, ['Founded acme-example', 'Prefers tea'], 'agent_written', true);
    await append(engine, PLAIN, ['Lives in a placeholder town', 'Prefers tea'], 'agent_written', false);
    const after = { owner: await read(engine, OWNER), plain: await read(engine, PLAIN) };
    expect(before.owner?.tier).toBe('operator_curated');
    expect(after.owner).toEqual(before.owner);
    expect(after.plain?.tier).toBe('agent_written');
    // An owner append to an external page keeps it external (lowering back needs no promotion).
    await append(engine, PLAIN, ['Lives in a placeholder town', 'Prefers tea', 'Owner note'], 'operator_curated', true);
    const external = await read(engine, PLAIN);
    expect(external).toEqual(after.plain);
    return { before, after, external };
  });

  parityTest('readPageTrustForFenceAppend: live page by key, any page by id, null when missing; restorePageTrust ignores an unknown id', {
    methods: ['putPage', 'softDeletePage', 'readPageTrustForFenceAppend', 'restorePageTrust'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    await put(engine, GONE, ['Joined acme-example'], 'operator_curated', 'cli:put');
    const live = await engine.readPageTrustForFenceAppend({ sourceId: SRC, slug: GONE });
    expect(live).not.toBeNull();
    expect(typeof live!.id).toBe('number');
    const byId = await engine.readPageTrustForFenceAppend({ id: live!.id });
    expect(byId).toEqual(live);
    await engine.softDeletePage(GONE, { sourceId: SRC });
    const out = {
      tier: live!.trust_tier,
      origin: live!.write_origin,
      deletedByKey: await engine.readPageTrustForFenceAppend({ sourceId: SRC, slug: GONE }),
      deletedById: (await engine.readPageTrustForFenceAppend({ id: live!.id }))?.id === live!.id,
      missingByKey: await engine.readPageTrustForFenceAppend({ sourceId: SRC, slug: 'people/nobody-example' }),
      otherSource: await engine.readPageTrustForFenceAppend({ sourceId: 'missing', slug: GONE }),
      missingById: await engine.readPageTrustForFenceAppend({ id: live!.id + 1000 }),
    };
    await engine.transaction(tx => tx.restorePageTrust(live!.id + 1000, 'operator_curated', null));
    expect(out).toMatchObject({ tier: 'operator_curated', deletedByKey: null, deletedById: true, missingByKey: null, otherSource: null, missingById: null });
    return out;
  });
});
