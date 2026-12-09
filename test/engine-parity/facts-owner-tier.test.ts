/** Contract: the owner-tier fact read keeps and quotes the same facts for a remote reader on all engines. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { quoteFacts } from '../../src/core/search/transcript-quote.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

async function insertAtTier(engine: BrainEngine, tier: string, rowNum: number): Promise<number> {
  let id = 0;
  await engine.transaction(async tx => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'], [tier, tier, '"fixture"']);
    const result = await tx.insertFacts([{
      fact: `owner tier fixture ${rowNum}`, kind: 'fact', visibility: 'world', source: 'fixture', embedding: null,
      entity_slug: 'notes/owner-tier', row_num: rowNum, source_markdown_slug: 'notes/owner-tier',
    }] as never, { source_id: 'default' });
    id = Number(result.ids[0]);
  });
  return id;
}

parityTest('listOwnerTierFacts keeps facts at or above the floor and drops missing ids and duplicates', {
  methods: ['listOwnerTierFacts', 'listFactQuotedPageMatches', 'insertFacts', 'applyTransactionSettings', 'transaction'], timeout: 60_000,
}, async engine => {
  const tiers = ['user_confirmed', 'operator_curated', 'tool_observed', 'agent_written', 'unknown', 'external_untrusted'];
  const ids: Record<string, number> = {};
  for (const [i, tier] of tiers.entries()) ids[tier] = await insertAtTier(engine, tier, i + 1);
  const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
  const missing = Math.max(...Object.values(ids)) + 1000;
  const all = [...Object.values(ids), missing, ids.user_confirmed!, ids.unknown!];

  const answer: Record<string, string[]> = {};
  for (const floor of ['user_confirmed', 'operator_curated', 'agent_written', 'external_untrusted'] as const) {
    const kept = await engine.listOwnerTierFacts({ ids: all, floor });
    expect(new Set(kept).size).toBe(kept.length);
    answer[floor] = kept.map(id => names.get(id) ?? `missing:${id}`).sort();
  }
  expect(answer.operator_curated).toEqual(['operator_curated', 'user_confirmed']);
  expect(answer.external_untrusted).toEqual([...tiers].sort());
  expect(await engine.listOwnerTierFacts({ ids: [], floor: 'operator_curated' })).toEqual([]);
  expect(await engine.listOwnerTierFacts({ ids: [missing], floor: 'external_untrusted' })).toEqual([]);

  // A remote reader sees every fact below the owner's tier quoted; a missing fact row is quoted too, never dropped.
  const rows = [...Object.entries(ids).map(([tier, id]) => ({ id, fact: tier, source: 'fixture' })), { id: missing, fact: 'missing', source: 'fixture' }];
  const quoted = await quoteFacts(engine, rows, true);
  const quotedNames = quoted.map(r => `${names.get(r.id) ?? 'missing'}:${r.quoted ?? 'plain'}:${r.fact.startsWith('[quoted conversation excerpt')}`);
  expect(quotedNames).toEqual([
    'user_confirmed:plain:false', 'operator_curated:plain:false', 'tool_observed:transcript:true', 'agent_written:transcript:true',
    'unknown:transcript:true', 'external_untrusted:transcript:true', 'missing:transcript:true',
  ]);
  expect((await quoteFacts(engine, rows, false)).map(r => r.quoted ?? 'plain')).toEqual(rows.map(() => 'plain'));
  return { answer, quotedNames };
});
