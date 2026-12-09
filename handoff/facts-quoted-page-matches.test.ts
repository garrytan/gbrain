/** Contract: quoted fact provenance returns every matching page and its changed-after-fact state identically on all engines. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { factsFromQuotedPages } from '../../src/core/search/transcript-quote.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const BACKSTOP = [['sync:import', 'sync:'], ['mcp:put_page', 'put_page:']] as const;
const page = (type: string) => ({ type: type as never, title: type, compiled_truth: 'fixture', frontmatter: {} });

let rowNum = 0;
async function insertFact(engine: BrainEngine, row: Record<string, unknown>): Promise<number> {
  const result = await engine.insertFacts([{
    fact: `quoted provenance fixture ${rowNum + 1}`, kind: 'fact', visibility: 'world', source: 'fixture', embedding: null,
    entity_slug: null, row_num: ++rowNum, source_markdown_slug: 'notes/fixture', ...row,
  }] as never, { source_id: 'default' });
  return Number(result.ids[0]);
}

parityTest('listFactQuotedPageMatches preserves slug, derivation and backstop provenance with page changes', {
  methods: ['listFactQuotedPageMatches', 'recordDerivationEdges', 'insertFacts', 'putPage', 'getPage', 'createVersion', 'softDeletePage'], timeout: 60_000,
}, async engine => {
  rowNum = 0;
  await engine.putPage('chats/quoted', page('chat'));
  await engine.putPage('chats/changed', page('chat'));
  await engine.putPage('chats/deleted', page('chat'));
  await engine.putPage('notes/fixture', page('note'));
  const changedPage = Number((await engine.getPage('chats/changed'))!.id);
  await engine.softDeletePage('chats/deleted');

  const held = await insertFact(engine, { source_markdown_slug: 'chats/quoted' });
  const derived = await insertFact(engine, {});
  const backstop = await insertFact(engine, { source: 'sync:import', source_session: 'sync:chats/changed' });
  const deleted = await insertFact(engine, { source_markdown_slug: 'chats/deleted' });
  await engine.recordDerivationEdges({ table: 'facts', id: String(derived) }, 'default', [{ table: 'pages', id: String(changedPage) }]);
  await engine.putPage('chats/changed', { ...page('chat'), compiled_truth: 'changed after fact' });
  await engine.createVersion('chats/changed');

  const ids = { held, derived, backstop, deleted };
  const matches = await engine.listFactQuotedPageMatches({ ids: [...Object.values(ids), held], pageTypes: ['chat'], backstop: BACKSTOP });
  const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
  const answer = matches.map(row => `${names.get(row.id)}:${row.slug}:${row.changed}`);
  expect(answer).toEqual([
    'held:chats/quoted:false',
    'derived:chats/changed:true',
    'backstop:chats/changed:true',
    'deleted:chats/deleted:false',
  ]);
  expect(await engine.listFactQuotedPageMatches({ ids: [], pageTypes: ['chat'], backstop: BACKSTOP })).toEqual([]);
  expect(await factsFromQuotedPages(engine, [held, derived, backstop, deleted])).toEqual(new Set([held, derived, backstop, deleted]));
  return answer;
});


parityTest('listFactQuotedPageMatches deduplicates routes, retains version-only changes and respects source-qualified slugs', {
  methods: ['listFactQuotedPageMatches', 'recordDerivationEdges', 'insertFacts', 'putPage', 'getPage', 'createVersion'], timeout: 60_000,
}, async (engine, backend) => {
  rowNum = 0;
  await createSource(engine, backend, 'other');
  await engine.putPage('chats/same', page('note'));
  await engine.putPage('chats/same', page('chat'), { sourceId: 'other' });
  await engine.putPage('chats/version', page('chat'));
  await engine.putPage('notes/fixture', page('note'));
  const versionPage = Number((await engine.getPage('chats/version'))!.id);
  const otherPage = Number((await engine.getPage('chats/same', { sourceId: 'other' }))!.id);
  const fact = await insertFact(engine, { source_markdown_slug: 'chats/version', source: 'mcp:put_page', source_session: 'put_page:chats/version' });
  const isolated = await insertFact(engine, { source_markdown_slug: 'chats/same' });
  await engine.recordDerivationEdges({ table: 'facts', id: String(fact) }, 'default', [
    { table: 'pages', id: String(versionPage) }, { table: 'pages', id: String(otherPage) },
  ]);
  // Only the version timestamp advances: the stored page's updated_at stays before the fact.
  await engine.createVersion('chats/version');
  const matches = await engine.listFactQuotedPageMatches({ ids: [isolated, fact, fact, 2147483647], pageTypes: ['chat'], backstop: BACKSTOP });
  expect(matches.map(r => [r.id === fact, r.page_id, r.source_id, r.slug, r.changed])).toEqual([
    [true, otherPage, 'other', 'chats/same', false],
    [true, versionPage, 'default', 'chats/version', true],
  ]);
  expect(await engine.listFactQuotedPageMatches({ ids: [fact], pageTypes: [], backstop: BACKSTOP })).toEqual([]);
  return matches.map(({ source_id, slug, changed }) => ({ source_id, slug, changed }));
});
