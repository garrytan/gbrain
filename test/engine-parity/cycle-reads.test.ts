/**
 * BrainEngine parity — the belief read that ran through `executeRaw` and are typed members now
 * (src/core/engine-sql/cycle-reads.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1)
 *    each member answers the same: the belief ledger's orphan lifetimes.
 *  - Regression: this was raw SQL, so a Rust brain refused the orphan lifetime sample.
 *  - Why existing coverage misses it: the case of collate-belief-cycle-walks reaches the member through its caller; none calls it directly or covers its edges (an unknown source,
 *    a minimum limit).
 *  - Seam: none. Real engines, typed members only.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const note = (title: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'note', title, compiled_truth: `${title} body`, timeline: '', ...extra }) as never;

describe('engine parity: belief orphan reads', () => {
  parityTest('the orphan lifetimes read counts open lifetimes with no page and, deep, events naming a lifetime that does not exist', {
    methods: ['putPage', 'readLedgerSource', 'mintBeliefLifetime', 'insertBeliefEvents', 'softDeletePage', 'listOrphanLifetimes'],
  }, async (engine) => {
    const { incarnation } = (await engine.readLedgerSource('default'))!;
    const life = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    await engine.putPage('kept', note('kept'));
    await engine.putPage('soft', note('soft'));
    await engine.softDeletePage('soft', { sourceId: 'default' });
    for (const [n, slug] of [[1, 'kept'], [2, 'ab'], [3, 'a-z'], [4, 'soft']] as const) await engine.mintBeliefLifetime({ lifetime: life(n), sourceId: 'default', incarnation, slug, pageId: n });
    const ghost = '00000000-0000-4000-8000-0000000000ff';
    const event = (key: string, ord: number, lifetime: string) => ({ event_key: key, source_id: 'default', source_incarnation: incarnation, page_lifetime: lifetime, slug: 'ab',
      subject_kind: 'page', subject_key: 'page', event_type: 'page.baseline', origin: 'live', trust_tier: 'unknown', writer_tier: null, tier_basis: 'unknown', visibility: 'world',
      publication_id: '00000000-0000-4000-8000-0000000000d2', ord, source_time: null, valid_from: null, valid_until: null, value: null, value_hash: null, prior_hash: null,
      state_hash: '', cause: '{}', claim_fp: null, purged: false, redacted_fields: null });
    await engine.insertBeliefEvents([event('a1', 0, ghost), event('a2', 1, ghost), event('a3', 2, life(2))]);
    const answer = { shallow: await engine.listOrphanLifetimes('default', 1, false), noDeep: (await engine.listOrphanLifetimes('default', 9, false)).count,
      deep: await engine.listOrphanLifetimes('default', 9, true), minimum: (await engine.listOrphanLifetimes('default', 0, true)).samples.length,
      unknown: (await engine.listOrphanLifetimes('no-such-source', 9, true)).count };
    expect(answer).toEqual({ shallow: { count: 2, samples: [{ slug: 'a-z', page_lifetime: life(3), reason: 'no_page' }] }, noDeep: 2,
      deep: { count: 3, samples: [{ slug: 'a-z', page_lifetime: life(3), reason: 'no_page' }, { slug: 'ab', page_lifetime: life(2), reason: 'no_page' }, { slug: 'ab', page_lifetime: ghost, reason: 'no_lifetime' }] },
      minimum: 1, unknown: 0 });
    return answer;
  });
});
