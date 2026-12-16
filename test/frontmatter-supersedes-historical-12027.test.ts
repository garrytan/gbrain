/**
 * #12027: a `supersedes: [old]` frontmatter link names a historical page. When the old page
 * already points forward (`superseded_by: new`), the target must stay the old page, not
 * follow the retirement back to the new page (a self-edge that downranks the current page).
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';
import {
  __setPackLocatorForTests, _resetPackLocatorForTests, _resetPackCacheForTests,
} from '../src/core/schema-pack/index.ts';

describe('#12027 supersedes frontmatter keeps its historical target', () => {
  let engine: PGLiteEngine;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-12027-'));
    writeFileSync(join(dir, 'pack.yaml'), [
      'api_version: gbrain-schema-pack-v1', 'name: amends-example', 'version: 1.0.0', 'extends: null',
      'page_types:', '  - name: contract', '    primitive: temporal', '    path_prefixes:', '      - contracts/',
      '    aliases: []', '    extractable: false', '    expert_routing: false',
      'link_types:', '  - name: supersedes',
      'frontmatter_links:', '  - page_type: contract', '    fields: [supersedes]', '    link_type: supersedes', '',
    ].join('\n'));
    _resetPackCacheForTests();
    __setPackLocatorForTests((name) => (name === 'amends-example' ? join(dir, 'pack.yaml') : null));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('schema_pack.source.default', 'amends-example');
  }, 60_000);

  afterAll(async () => {
    _resetPackLocatorForTests();
    _resetPackCacheForTests();
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('new -> old edge, not a self-edge', async () => {
    const put = (slug: string, fm: Record<string, unknown>) =>
      engine.putPage(slug, { type: 'contract', title: slug, compiled_truth: 'Test.', frontmatter: fm }, { sourceId: 'default' });
    await put('contracts/old', { superseded_by: 'contracts/new' });
    const next = await put('contracts/new', { supersedes: ['contracts/old'] });
    const snapshot = await engine.readPageSnapshot(next.slug, { sourceId: 'default' });
    if (!snapshot) throw new Error('page missing');
    const { page } = snapshot;
    const op = await prepareAutomaticLinks(engine, next.slug, page, 'default');
    await engine.transaction(async (tx) => { await tx.lockPageKeys(op.pageKeys); return op.apply(tx); });
    const rows = await engine.executeRaw<{ src: string; dst: string }>(
      `SELECT f.slug AS src, t.slug AS dst FROM links l JOIN pages f ON l.from_page_id = f.id
       JOIN pages t ON l.to_page_id = t.id WHERE l.link_type = 'supersedes'`);
    expect(rows).toEqual([{ src: 'contracts/new', dst: 'contracts/old' }]);
  });
});
