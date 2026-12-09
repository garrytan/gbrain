/** Populated inline page and version scans for the strict part 7.5 audit. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, createSource } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const PAGE = 'notes/scan-example';
const note = { type: 'note' as const, title: 'Scan example', compiled_truth: 'Body.', timeline: '' };

describe('engine parity: repair page surface scans', () => {
  parityTest('inline scan filters preserve source, slug, marker and cursor boundaries', {
    methods: ['listContactRowPages', 'listSplitFactsPages', 'listMaterializedMarkerPages', 'listDateBulletPages', 'listConnectorFencePages'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'scan-example', { kind: 'chat' });
    await engine.putPage(PAGE, { ...note, compiled_truth: '<!-- gbrain:facts:begin -->\n- **2026-01-02** Example.\n<!-- gbrain:materialized -->',
      timeline: '<!-- gbrain:facts:begin -->', frontmatter: { contacts: [{ kind: 'email', value: 'a@example.com' }, { kind: 'email', value: 'b@example.com' }] } }, { sourceId: 'scan-example' });
    const contact = await engine.listContactRowPages(['scan-example'], { afterId: 0, limit: 5, slugs: [PAGE] });
    expect(contact).toHaveLength(1);
    expect(contact[0]).toMatchObject({ source_id: 'scan-example', slug: PAGE });
    const id = contact[0]!.id;
    expect(await engine.listContactRowPages(['scan-example'], { afterId: id, limit: 5, slugs: [] })).toEqual([]);
    expect(await engine.listContactRowPages(['default'], { afterId: 0, limit: 5, slugs: [] })).toEqual([]);
    expect((await engine.listSplitFactsPages(['scan-example'])).inline.map(row => row.slug)).toEqual([PAGE]);
    expect((await engine.listSplitFactsPages(['default'])).inline).toEqual([]);
    expect((await engine.listMaterializedMarkerPages(['scan-example'], 0)).map(row => row.slug)).toEqual([PAGE]);
    expect(await engine.listMaterializedMarkerPages(['scan-example'], id)).toEqual([]);
    expect((await engine.listDateBulletPages(['scan-example'], 0, [PAGE], 5)).map(row => row.slug)).toEqual([PAGE]);
    expect(await engine.listDateBulletPages(['scan-example'], 0, ['notes/missing-example'], 5)).toEqual([]);
    expect((await engine.listConnectorFencePages(['scan-example'], ['chat'], false)).map(row => row.slug)).toEqual([PAGE]);
    expect(await engine.listConnectorFencePages(['scan-example'], ['other-kind'], false)).toEqual([]);
    expect(await engine.listConnectorFencePages(['scan-example'], ['chat'], true)).toEqual([]);
    return { contacts: contact.map(row => row.slug), split: true, materialized: true, dated: true, connector: true };
  });

  parityTest('timeline markup rewrite applies only to the owning page and removes markup from scan results', {
    methods: ['listTimelineMarkupRows', 'rewriteTimelineRow'],
  }, async engine => {
    await engine.putPage(PAGE, note);
    await engine.addTimelineEntry(PAGE, { date: '2026-01-02', source: 'example', summary: 'Example <!-- marker -->', detail: 'Detail.' });
    const pageId = (await engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page.id;
    const rows = await engine.listTimelineMarkupRows({ sourceIds: ['default'], afterId: 0 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ page_id: pageId, slug: PAGE, summary: 'Example <!-- marker -->' });
    const clean = { id: rows[0]!.id, source: 'example', summary: 'Clean example.', detail: 'Clean detail.' };
    await engine.rewriteTimelineRow(-1, clean);
    expect(await engine.listTimelineMarkupRows({ pageId })).toHaveLength(1);
    await engine.rewriteTimelineRow(pageId, clean);
    expect(await engine.listTimelineMarkupRows({ pageId })).toEqual([]);
    const timeline = await engine.getTimeline(PAGE);
    expect(timeline.some(row => row.summary === 'Clean example.')).toBe(true);
    return { rewritten: true, markupRows: 0 };
  });

  parityTest('retained version body and content reads preserve body and page identity', {
    methods: ['listRetainedVersionBodies', 'readVersionContent', 'readConfigForUpdate', 'listInlineVersionTexts'],
  }, async engine => {
    await engine.putPage(PAGE, note);
    const version = await engine.createVersion(PAGE, { sourceId: 'default' });
    const pageId = (await engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page.id;
    expect((await engine.listRetainedVersionBodies(pageId, 10)).some(row => row.compiled_truth === 'Body.')).toBe(true);
    expect((await engine.listInlineVersionTexts(pageId)).some(row => row.compiled_truth === 'Body.')).toBe(true);
    expect(await engine.readVersionContent(version.id, pageId)).toMatchObject({ title: 'Scan example', compiled_truth: 'Body.' });
    expect(await engine.readVersionContent(version.id, -1)).toBeNull();
    await engine.setConfig('surface.scan.config', 'saved-example');
    await engine.transaction(async tx => {
      expect(await tx.readConfigForUpdate('surface.scan.config')).toBe('saved-example');
      expect(await tx.readConfigForUpdate('surface.scan.missing')).toBeNull();
    });
    return { body: 'Body.', config: 'saved-example', wrongPage: null };
  });
});
