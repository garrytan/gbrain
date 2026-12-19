/**
 * GST-2460: a page that turns stale after extract --stale's pre-flight count is still extracted.
 * The run used to take the wanted-link read time only when the count was non-zero, so a bare-name
 * row from such a page reached replaceWantedLinks without one and the whole run threw.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); }, 60_000);

test('a page that turns stale after the pre-flight count is extracted and stamped', async () => {
  await engine.putPage('notes/call', { type: 'note', title: 'Call', compiled_truth: 'Call about [[Acme Toolkit]].', timeline: '' });
  const count = engine.countStalePagesForExtraction.bind(engine);
  let first = true;
  engine.countStalePagesForExtraction = async opts => {
    if (!first) return count(opts);
    first = false;
    return 0;
  };
  await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: true });
  expect(await engine.executeRaw('SELECT target_ref, ref_kind FROM wanted_links')).toEqual([{ target_ref: 'acme-toolkit', ref_kind: 'name' }]);
  const [page] = await engine.executeRaw<{ stamped: boolean }>("SELECT links_extracted_at IS NOT NULL AS stamped FROM pages WHERE slug = 'notes/call'");
  expect(page!.stamped).toBe(true);
}, 120_000);

test('a page that turns stale after the pre-flight count keeps its links to pages that exist', async () => {
  const run = () => extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: true, mentions: false });
  const edges = () => engine.executeRaw<{ edge: string }>(
    "SELECT f.slug || ' -> ' || t.slug AS edge FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'notes/visit' ORDER BY 1");
  await engine.putPage('orgs/acme-example', { type: 'company', title: 'Acme Example', compiled_truth: 'A company.', timeline: '' });
  await engine.putPage('notes/visit', { type: 'note', title: 'Visit', compiled_truth: 'Visit to [[orgs/acme-example]].', timeline: '' });
  await run();
  expect(await edges()).toEqual([{ edge: 'notes/visit -> orgs/acme-example' }]);

  await engine.putPage('notes/visit', { type: 'note', title: 'Visit', compiled_truth: 'Visit to [[orgs/acme-example]], again.', timeline: '' });
  const count = engine.countStalePagesForExtraction;
  let first = true;
  engine.countStalePagesForExtraction = async opts => {
    if (!first) return count.call(engine, opts);
    first = false;
    return 0;
  };
  try {
    await run();
  } finally {
    engine.countStalePagesForExtraction = count;
  }
  expect(await edges()).toEqual([{ edge: 'notes/visit -> orgs/acme-example' }]);
  expect(await engine.executeRaw("SELECT target_ref FROM wanted_links WHERE target_ref LIKE '%acme-example%'")).toEqual([]);
}, 120_000);
