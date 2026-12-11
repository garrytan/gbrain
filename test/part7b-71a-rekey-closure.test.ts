import { expect, test } from 'bun:test';
import { dropPhantomMigrationDuplicates, dropRekeyDuplicates } from '../src/core/facts/ontology-rekey.ts';

/**
 * Command closure for `gbrain facts relink --conversation` (part 7b, 71a): the re-key duplicate drop that linkRows runs ahead of
 * an unbacked-name relink reads and writes through the four typed rekey members, never a raw statement. The stand-in engine has
 * no `executeRaw`, so any raw statement left on the path throws; the member order is master's (read, repoint, clear, delete).
 */
function engine(losers: Array<{ id: number | string; keep: number | string }>) {
  const calls: Array<[string, unknown[]]> = [];
  const tx = {
    listRekeyLosers: async (...a: unknown[]) => { calls.push(['listRekeyLosers', a]); return losers; },
    repointSupersededToKept: async (...a: unknown[]) => { calls.push(['repointSupersededToKept', a]); },
    clearOntologySlots: async (...a: unknown[]) => { calls.push(['clearOntologySlots', a]); },
    deleteRekeyLosers: async (...a: unknown[]) => { calls.push(['deleteRekeyLosers', a]); },
  };
  return { tx: tx as unknown as Parameters<typeof dropRekeyDuplicates>[0], calls };
}
const move = { where: 'f.id = $2::bigint', entity: '$3::text', sms: 'f.source_markdown_slug', params: [7, 'people/x'] as [unknown, unknown] };

test('dropRekeyDuplicates runs the four typed rekey members in master order and counts the losers', async () => {
  const { tx, calls } = engine([{ id: '11', keep: 3 }, { id: 12, keep: '3' }]);
  expect(await dropRekeyDuplicates(tx, 'default', move)).toBe(2);
  expect(calls).toEqual([
    ['listRekeyLosers', ['default', move]], ['repointSupersededToKept', [[11, 12], [3, 3]]],
    ['clearOntologySlots', [[11, 12]]], ['deleteRekeyLosers', [[11, 12]]],
  ]);
});

test('with no losers dropRekeyDuplicates reads once and writes nothing', async () => {
  const { tx, calls } = engine([]);
  expect(await dropRekeyDuplicates(tx, 'default', move)).toBe(0);
  expect(calls.map(c => c[0])).toEqual(['listRekeyLosers']);
});

test('the phantom migration drop moves the canonical slug through the same members', async () => {
  const { tx, calls } = engine([{ id: 5, keep: 4 }]);
  expect(await dropPhantomMigrationDuplicates(tx, 'default', 'people/canon', 'people/phantom')).toBe(1);
  expect(calls[0]).toEqual(['listRekeyLosers', ['default', { where: 'f.source_markdown_slug = $3 AND f.expired_at IS NULL', entity: '$2::text', sms: '$2::text', params: ['people/canon', 'people/phantom'] }]]);
});
