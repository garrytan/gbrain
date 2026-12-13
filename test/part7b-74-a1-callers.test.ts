import { expect, test } from 'bun:test';
import { factsRehomeRepair } from '../src/core/repair/facts-rehome.ts';
import type { BrainEngine } from '../src/core/engine.ts';

/** The facts-rehome move reads the rehome state on the transaction engine it moves in, never on the root engine (part 7b rule E). */
test('facts-rehome apply reads the rehome state through the transaction engine', async () => {
  const reads: string[] = [];
  const loserReads: unknown[][] = [];
  const tx = {
    readEntityRehomeState: async (...args: unknown[]) => { reads.push(`tx:${args.join('|')}`); return { from_live: false, to_live: true, ids: [4, 9] }; },
    // The duplicate drop reads its losers through the typed member, on the transaction engine; none here, so nothing else is called.
    listRekeyLosers: async (...args: unknown[]) => { loserReads.push(args); return []; },
    rehomeEntityFacts: async () => undefined,
    executeRaw: async (sql: string) => (sql.includes('persistence_brain') ? [{ enabled: false }] : []),
    readLocalWriterRow: async () => null,
    readTransactionSettings: async (names: string[]) => names.map(() => ''),
    applyTransactionSettings: async () => {},
  } as unknown as BrainEngine;
  const root = {
    ...tx,
    readEntityRehomeState: async () => { reads.push('root'); return null; },
    listRekeyLosers: async () => { loserReads.push(['root']); return []; },
    transaction: async (fn: (t: BrainEngine) => Promise<unknown>) => fn(tx),
  } as unknown as BrainEngine;
  const result = await factsRehomeRepair.apply({ engine: root } as never, {
    entity: { source_id: 'default', slug: 'old/entity', target: 'new/entity', ids: [4, 9] }, hash: 'preview', last: false,
  } as never);
  expect(result).toMatchObject({ applied: true, outcome: 'rehomed' });
  expect(reads).toEqual(['tx:default|old/entity|new/entity']);
  expect(loserReads).toEqual([['default', { where: 'f.entity_slug = $2 AND f.row_num IS NULL', entity: '$3::text', sms: 'f.source_markdown_slug', params: ['old/entity', 'new/entity'] }]]);
});

test('facts-rehome apply stops when the live state moved on since the preview', async () => {
  const tx = {
    readEntityRehomeState: async () => ({ from_live: false, to_live: true, ids: [4] }), // a fact id the preview did not list
    rehomeEntityFacts: async () => { throw new Error('must not move'); },
    executeRaw: async (sql: string) => (sql.includes('persistence_brain') ? [{ enabled: false }] : []),
    readLocalWriterRow: async () => null,
    readTransactionSettings: async (names: string[]) => names.map(() => ''),
    applyTransactionSettings: async () => {},
  } as unknown as BrainEngine;
  const root = { ...tx, transaction: async (fn: (t: BrainEngine) => Promise<unknown>) => fn(tx) } as unknown as BrainEngine;
  const result = await factsRehomeRepair.apply({ engine: root } as never, {
    entity: { source_id: 'default', slug: 'old/entity', target: 'new/entity', ids: [4, 9] }, hash: 'preview', last: false,
  } as never);
  expect(result).toMatchObject({ applied: false, outcome: 'changed_since_preview' });
});
