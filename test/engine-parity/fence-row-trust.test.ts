/** Contract: the fence row trust read and the search label it drives agree on every engine. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { stampPageTrust } from '../../src/core/eligibility/stamp.ts';
import type { Contested } from '../../src/core/eligibility/labels.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const SLUG = 'notes/fence-trust';

async function insertAt(engine: BrainEngine, sourceId: string, tier: string, rowNum: number, fact: string): Promise<number> {
  let id = 0;
  await engine.transaction(async tx => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'], [tier, tier, '"fixture"']);
    const result = await tx.insertFacts([{
      fact, kind: 'fact', visibility: 'world', source: 'fixture', embedding: null, entity_slug: SLUG, row_num: rowNum, source_markdown_slug: SLUG,
    }] as never, { source_id: sourceId });
    id = Number(result.ids[0]);
  });
  return id;
}

/** Fixture writes the Rust engine does not serve go to its store directly. */
function fixtureWriter(engine: BrainEngine, backend: string) {
  return (backend === 'rust' ? (engine as RustEngine).openStore('listFenceRowTrust').brain : engine) as unknown as {
    upsertWriteGateReceipt: (input: Record<string, unknown>) => Promise<number>;
    insertTrustProposal: (input: Record<string, unknown>) => Promise<{ id: number }>;
  };
}

parityTest('listFenceRowTrust reads the newest live fact at each fence row with its flag and pending supersede', {
  methods: ['listFenceRowTrust', 'insertFacts', 'expireFactRows', 'applyTransactionSettings', 'transaction', 'putPage'], timeout: 60_000,
}, async (engine, backend) => {
  await createSource(engine, backend, 'fence-other');
  await engine.putPage(SLUG, { type: 'note', title: 'Fence trust fixture', compiled_truth: 'fixture', timeline: '' });
  // One fact per (source, page, row) (idx_facts_fence_key); an expired one is not read.
  const flaggedRow = await insertAt(engine, 'default', 'agent_written', 1, 'flagged row one');
  const kept = await insertAt(engine, 'default', 'external_untrusted', 2, 'kept row two');
  const challenger = await insertAt(engine, 'default', 'operator_curated', 3, 'challenger row three');
  const expired = await insertAt(engine, 'default', 'user_confirmed', 4, 'expired row four');
  await insertAt(engine, 'fence-other', 'unknown', 1, 'other source row one');
  await engine.expireFactRows('default', [expired]);
  const writer = fixtureWriter(engine, backend);
  for (const id of [flaggedRow, challenger]) {
    await writer.upsertWriteGateReceipt({ target_table: 'facts', target_id: String(id), source_id: 'default', content_hash: `flag-${id}`, tier: 'unknown', detector_version: 1,
      verdict: 'flag', reason_families: ['standing_instruction'], reasons: [], detector_error: false, request_id: null });
  }
  await writer.insertTrustProposal({ action: 'supersede_fact', sourceId: 'default', target: { table: 'facts', id: kept }, related: { table: 'facts', id: challenger }, before: {}, proposer: 'fixture' });

  const keys = [
    { source_id: 'default', slug: SLUG, row_num: 3 }, { source_id: 'default', slug: SLUG, row_num: 1 }, { source_id: 'default', slug: SLUG, row_num: 2 },
    { source_id: 'fence-other', slug: SLUG, row_num: 1 }, { source_id: 'default', slug: SLUG, row_num: 4 }, { source_id: 'default', slug: SLUG, row_num: 9 }, { source_id: 'default', slug: 'notes/missing', row_num: 1 },
    { source_id: 'default', slug: SLUG, row_num: 1 },
  ];
  const rows = (await engine.listFenceRowTrust(keys))
    .map(r => ({ ...r, contested: r.contested?.replace(/^tp\d+:/, 'tp:') ?? null }))
    .sort((a, b) => `${a.source_id}\u0000${a.row_num}`.localeCompare(`${b.source_id}\u0000${b.row_num}`));
  expect(rows).toEqual([
    { source_id: 'default', slug: SLUG, row_num: 1, trust_tier: 'agent_written', flagged: true, contested: null },
    { source_id: 'default', slug: SLUG, row_num: 2, trust_tier: 'external_untrusted', flagged: false, contested: 'tp:challenged' },
    { source_id: 'default', slug: SLUG, row_num: 3, trust_tier: 'operator_curated', flagged: false, contested: 'tp:challenger' },
    { source_id: 'fence-other', slug: SLUG, row_num: 1, trust_tier: 'unknown', flagged: false, contested: null },
  ]);
  expect(await engine.listFenceRowTrust([])).toEqual([]);

  // The search label: a chunk carrying fence rows takes the lowest row tier, the flag and the pending supersede.
  const fence = (nums: number[]) => `<!-- gbrain:facts:begin -->\n| # | claim |\n|---|---|\n${nums.map(n => `| ${n} | row ${n} |`).join('\n')}\n<!-- gbrain:facts:end -->`;
  type Labeled = { source_id: string; slug: string; chunk_text: string; trust_tier?: string; origin?: string; unconfirmed?: true; contested?: Contested };
  const chunks: Labeled[] = [
    { source_id: 'default', slug: SLUG, chunk_text: fence([1]) },
    { source_id: 'default', slug: SLUG, chunk_text: fence([2, 3]) },
    { source_id: 'default', slug: SLUG, chunk_text: fence([3]) },
    { source_id: 'fence-other', slug: SLUG, chunk_text: fence([1, 9]) },
    { source_id: 'default', slug: SLUG, chunk_text: fence([4]) },
    { source_id: 'default', slug: SLUG, chunk_text: 'no fence here' },
  ];
  // The page labels come in already read (Rust does not serve readPageTrustRows yet), so only the fence rows decide.
  const pageTrust = Promise.resolve({ byId: new Map(), byKey: new Map() });
  const stamped = (await stampPageTrust(engine, chunks, undefined, pageTrust)).map(r => ({
    tier: r.trust_tier, origin: r.origin, unconfirmed: r.unconfirmed ?? false, contested: r.contested ? JSON.stringify(r.contested).replace(/\d+/g, 'N') : null,
  }));
  // No page label: rows start `unknown`, so only the external row lowers a label; an expired row changes nothing.
  expect(stamped.map(r => r.tier)).toEqual(['unknown', 'external_untrusted', 'unknown', 'unknown', 'unknown', 'unknown']);
  expect(stamped[5]).toEqual(stamped[4]!);
  expect(stamped.map(r => r.unconfirmed)).toEqual([true, false, false, false, false, false]);
  expect(stamped.map(r => r.contested !== null)).toEqual([false, true, true, false, false, false]);
  return { rows, stamped };
});

parityTest('listFenceRowTrust answers nothing for keys with no live fact', {
  methods: ['listFenceRowTrust', 'insertFacts', 'expireFactRows', 'applyTransactionSettings', 'transaction'], timeout: 60_000,
}, async engine => {
  const id = await insertAt(engine, 'default', 'agent_written', 4, 'only row four');
  await engine.expireFactRows('default', [id]);
  expect(await engine.listFenceRowTrust([{ source_id: 'default', slug: SLUG, row_num: 4 }, { source_id: 'default', slug: SLUG, row_num: 5 }])).toEqual([]);
  return true;
});
