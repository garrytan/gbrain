/**
 * BrainEngine parity — the pages the write gate withholds until the owner confirms them (listFlaggedPages and
 * listActivationSuppressedPageIds, engine-sql/trust-flagged-pages.ts), the reads `gbrain trust review` sends.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the flagged list holds the live, non-quarantined pages whose receipts suppress activation, oldest update
 *    first, less an unknown-tier page of a claim still being lifted and a page a pending proposal already lists; it narrows
 *    by source and by a lower bound on the update time. The suppressed-id read answers which of the named pages are
 *    suppressed (deleted, quarantined, listed or claim-pending pages included), by id, once each, and nothing for an
 *    unknown id. The answers are equal on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with
 *    GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: both reads were raw SQL inside trust review, so a Rust brain refused `gbrain trust review`.
 *  - Why existing coverage misses it: no test wrote a receipt-backed page at a declared tier, so the reads were only
 *    exercised on empty brains.
 *  - Seam: none. Pages are written through putPage under a declared tier; receipts through upsertPageWriteGateReceipt.
 *    Ids and times differ between arms: pages are named by slug, and the lower bound is taken from the first read.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { OWNER_TIER_FLOOR } from '../../src/core/trust/tier.ts';
import { TRUST_CLAIMED_AT_KEY, TRUST_CLAIM_LIFTED_AT_KEY } from '../../src/core/trust/claim-state.ts';

const { parityTest } = parityArms(testBackends());

/** Run `fn` in a transaction that declares `tier`; `null` writes with no declared tier. */
function declared<T>(engine: BrainEngine, tier: string | null, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  if (tier === null) return fn(engine);
  return engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'],
      [tier, tier, JSON.stringify({ channel: tier })]);
    return fn(tx);
  });
}

const receipt = (families: string[], verdict: 'flag' | 'quarantine' = 'flag') => ({
  content_hash: 'h1', tier: 'agent_written', detector_version: 1, verdict, reason_families: families,
  reasons: families.map(f => `${f} found`), detector_error: false, request_id: null,
});

const PAGES: Array<{ source: string; slug: string; tier: string | null; families: string[]; verdict?: 'quarantine'; quarantined?: true }> = [
  { source: 'default', slug: 'flag/agent', tier: 'agent_written', families: ['override'] },
  { source: 'default', slug: 'flag/unknown', tier: null, families: ['credential'] },
  { source: 'flag-other', slug: 'flag/other', tier: 'agent_written', families: ['exfiltration'] },
  { source: 'default', slug: 'flag/quarantined', tier: null, families: ['standing_instruction'], quarantined: true },
  { source: 'default', slug: 'flag/deleted', tier: null, families: ['override'] },
  { source: 'default', slug: 'flag/pending', tier: 'agent_written', families: ['override'] },
  { source: 'default', slug: 'flag/trusted', tier: 'operator_curated', families: ['override'] },
  { source: 'default', slug: 'flag/nonactivation', tier: 'agent_written', families: ['format'] },
  { source: 'default', slug: 'flag/nonflag-verdict', tier: 'agent_written', families: ['override'], verdict: 'quarantine' },
  { source: 'default', slug: 'flag/no-receipt', tier: 'agent_written', families: [] },
  { source: 'flag-claim', slug: 'flag/claim-unknown', tier: null, families: ['override'] },
];

async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<Map<string, number>> {
  await createSource(engine, backend, 'flag-other');
  await createSource(engine, backend, 'flag-claim');
  const ids = new Map<string, number>();
  for (const p of PAGES) {
    await declared(engine, p.tier, tx => tx.putPage(p.slug, {
      type: 'note', title: `T ${p.slug}`, compiled_truth: `body ${p.slug}`, timeline: '',
      frontmatter: p.quarantined ? { quarantine: { reason: 'test' } } : {},
    }, { sourceId: p.source }));
    ids.set(p.slug, Number((await engine.getPage(p.slug, { sourceId: p.source }))!.id));
    if (p.families.length) await engine.upsertPageWriteGateReceipt(p.source, p.slug, receipt(p.families, p.verdict));
  }
  await engine.softDeletePage('flag/deleted', { sourceId: 'default' });
  await engine.insertTrustProposal({
    action: 'lower_page', sourceId: 'default', target: { table: 'pages', id: ids.get('flag/pending')! },
    before: { trust_tier: 'agent_written' }, after: { trust_tier: 'unknown' }, proposer: 'flagged-pages-parity',
  });
  // The source becomes claim-pending only after its unknown page was written.
  await engine.updateSourceConfig('flag-claim', { trust_tier: OWNER_TIER_FLOOR, [TRUST_CLAIMED_AT_KEY]: '2026-01-01T00:00:00Z' });
  return ids;
}

describe('engine parity: the pages the write gate withholds from review', () => {
  parityTest('listFlaggedPages lists receipt-backed pages with the review exclusions, by source and update time', {
    methods: ['putPage', 'getPage', 'softDeletePage', 'upsertPageWriteGateReceipt', 'insertTrustProposal', 'updateSourceConfig', 'listFlaggedPages'],
    timeout: 90_000,
  }, async (engine, backend) => {
    await seed(engine, backend);
    const key = (r: { source_id: string; slug: string }) => `${r.source_id}:${r.slug}`;
    const all = await engine.listFlaggedPages({});
    const other = all.find(r => r.source_id === 'flag-other')!;
    const otherAt = new Date(other.updated_at);
    const view = {
      all: all.map(r => [key(r), r.title, r.trust_tier]),
      sorted: all.every((r, i) => i === 0 || new Date(all[i - 1]!.updated_at).getTime() <= new Date(r.updated_at).getTime()),
      default: (await engine.listFlaggedPages({ sourceId: 'default' })).map(key),
      missing: await engine.listFlaggedPages({ sourceId: 'missing' }),
      since: (await engine.listFlaggedPages({ sourceId: 'flag-other', since: otherAt })).map(key),
      afterSince: await engine.listFlaggedPages({ sourceId: 'flag-other', since: new Date(otherAt.getTime() + 1) }),
      claimPending: await engine.listFlaggedPages({ sourceId: 'flag-claim' }),
      claimLifted: await (async () => {
        await engine.updateSourceConfig('flag-claim', { [TRUST_CLAIM_LIFTED_AT_KEY]: '2026-01-02T00:00:00Z' });
        return (await engine.listFlaggedPages({ sourceId: 'flag-claim' })).map(key);
      })(),
    };
    expect(view.all).toEqual([
      ['default:flag/agent', 'T flag/agent', 'agent_written'],
      ['default:flag/unknown', 'T flag/unknown', 'unknown'],
      ['flag-other:flag/other', 'T flag/other', 'agent_written'],
    ]);
    expect(view.sorted).toBe(true);
    expect(view.default).toEqual(['default:flag/agent', 'default:flag/unknown']);
    expect(view.missing).toEqual([]);
    expect(view.since).toEqual(['flag-other:flag/other']);
    expect(view.afterSince).toEqual([]);
    expect(view.claimPending).toEqual([]);
    expect(view.claimLifted).toEqual(['flag-claim:flag/claim-unknown']);
    return view;
  });

  parityTest('listActivationSuppressedPageIds answers the suppressed pages by id, once each, whatever the review excludes', {
    methods: ['putPage', 'getPage', 'softDeletePage', 'upsertPageWriteGateReceipt', 'insertTrustProposal', 'updateSourceConfig', 'listActivationSuppressedPageIds'],
    timeout: 90_000,
  }, async (engine, backend) => {
    const ids = await seed(engine, backend);
    const slugOf = new Map([...ids].map(([slug, id]) => [id, slug]));
    const named = async (input: number[]) => (await engine.listActivationSuppressedPageIds(input)).map(id => slugOf.get(id) ?? `unknown:${id}`);
    const suppressed = ['flag/agent', 'flag/unknown', 'flag/other', 'flag/quarantined', 'flag/deleted', 'flag/pending', 'flag/claim-unknown'];
    const input = [...ids.values()].reverse();
    input.push(ids.get('flag/agent')!, ids.get('flag/agent')!, -1, Math.max(...ids.values()) + 1000);
    const view = {
      suppressed: (await named(input)).toSorted(),
      sortedById: (await engine.listActivationSuppressedPageIds(input)).every((id, i, a) => i === 0 || a[i - 1]! < id),
      clear: await named(['flag/trusted', 'flag/nonactivation', 'flag/nonflag-verdict', 'flag/no-receipt'].map(s => ids.get(s)!)),
      empty: await named([]),
    };
    expect(view.suppressed).toEqual(suppressed.toSorted());
    expect(view.sortedById).toBe(true);
    expect(view.clear).toEqual([]);
    expect(view.empty).toEqual([]);
    return view;
  });
});
