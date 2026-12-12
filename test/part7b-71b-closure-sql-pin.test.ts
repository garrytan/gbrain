import { expect, test } from 'bun:test';
import * as sql from '../src/core/engine-sql/part7b-71b.ts';
import master from './fixtures/part7b-71b-closure-master-sql.json';

/**
 * Master SQL pins (commit 509054b0be) for the four command-closure reads that moved off `executeRaw` in part 7b:
 * listExistingPageFacts (cycle/extract-facts.ts), listPageDateFields and listAdmittedPageDateFields (search/evidence-date.ts),
 * listReadableEntityPages (search/facts-arm.ts). The fixture holds master's own statements and binds, recorded by running
 * master's code; it is never rendered from the helpers under test.
 */
type Raw = Parameters<typeof sql.listExistingPageFacts>[0];
type Call = { text: string; params?: unknown[] };
function recorder(): { raw: Raw; calls: Call[] } {
  const calls: Call[] = [];
  const raw = (async (text: string, params?: unknown[]) => { calls.push(params === undefined ? { text } : { text, params }); return []; }) as unknown as Raw;
  return { raw, calls };
}

test('listExistingPageFacts retains master\'s statement and binds', async () => {
  const { raw, calls } = recorder();
  await sql.listExistingPageFacts(raw, 'src', 'p/x');
  expect(calls).toEqual([master.existingPageFacts]);
});

test('listSlugHolderSourceIds retains master\'s statement (no COLLATE) and the slug bind', async () => {
  const { raw, calls } = recorder();
  await sql.listSlugHolderSourceIds(raw, 'people/x');
  expect(calls).toEqual([master.slugHolders]);
});

test('listPageDateFields retains master\'s page-date-header statement and the id array bind', async () => {
  const { raw, calls } = recorder();
  await sql.listPageDateFields(raw, [3, 4]);
  expect(calls).toEqual([master.pageDateHeaders]);
});

test('listAdmittedPageDateFields retains master\'s statement and binds under a full scope', async () => {
  const { raw, calls } = recorder();
  await sql.listAdmittedPageDateFields(raw, [{ source_id: 'a', slug: 'p/x' }], { sourceIds: ['a', 'b'], excludePrivate: true, minTrust: 'tool_observed', suppressFlagged: true } as never);
  expect(calls).toEqual([master.factObservation_scoped]);
});

test('listAdmittedPageDateFields retains master\'s statement and binds with no scope', async () => {
  const { raw, calls } = recorder();
  await sql.listAdmittedPageDateFields(raw, [{ source_id: 'a', slug: 'p/x' }], undefined);
  expect(calls).toEqual([master.factObservation_unscoped]);
});

test('listReadableEntityPages retains master\'s statement and binds under a source and privacy scope', async () => {
  const { raw, calls } = recorder();
  await sql.listReadableEntityPages(raw, ['x'], { sourceId: 's', excludePrivate: true } as never);
  expect(calls).toEqual([master.readableEntityPages_scoped]);
});

test('listReadableEntityPages retains master\'s statement and binds with no scope', async () => {
  const { raw, calls } = recorder();
  await sql.listReadableEntityPages(raw, ['x'], undefined);
  expect(calls).toEqual([master.readableEntityPages_unscoped]);
});
