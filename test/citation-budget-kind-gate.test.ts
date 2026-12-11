/**
 * The per-kind lookup gate of the citation budget (PR 11321, carbon round 17 MUST 1, mutant M2). Each lookup kind runs
 * at most MAX_CITATION_KIND_LOOKUPS distinct keys per scan; the next one overflows (refused unless exempt). The gate is
 * four times the charge cap, so a scan the zero-DB charge admits never reaches it. Fail-first on c4cd6f7319.
 */
import { expect, test } from 'bun:test';
import { lookupOnce, MAX_CITATION_KIND_LOOKUPS, MAX_CITED_SOURCES_CHECKED, newCitationBudget } from '../src/core/persistence/citation-budget.ts';

async function fill(exempt: boolean): Promise<{ ran: number; over: unknown }> {
  const budget = newCitationBudget(async () => exempt);
  let ran = 0;
  const run = async () => ++ran;
  for (let i = 0; i < MAX_CITATION_KIND_LOOKUPS; i++) await lookupOnce(budget, 'live', `default\0k/${i}`, run);
  // A repeated key reuses its result, and another kind keeps its own count: neither moves the gate.
  await lookupOnce(budget, 'live', 'default\0k/0', run);
  await lookupOnce(budget, 'alias', 'default\0k/0', run);
  const over = await lookupOnce(budget, 'live', 'default\0k/over', run).then(() => 'ran', (error: { code?: string }) => error.code ?? String(error));
  return { ran, over };
}

test('carbon r17 MUST 1 (c): the lookup at MAX_CITATION_KIND_LOOKUPS + 1 of one kind overflows', async () => {
  expect(MAX_CITATION_KIND_LOOKUPS).toBe(MAX_CITED_SOURCES_CHECKED * 4);
  expect(await fill(false)).toEqual({ ran: MAX_CITATION_KIND_LOOKUPS + 1, over: 'edit_citation_limit' });
  // The exempt caller (the stored owner speaking for itself) is asked on overflow and never refused.
  expect(await fill(true)).toEqual({ ran: MAX_CITATION_KIND_LOOKUPS + 2, over: 'ran' });
});
