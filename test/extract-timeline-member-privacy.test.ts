/**
 * Contract: extracted references to a hidden source never disclose that source through a member's get_timeline.
 * Regression: unmanaged extraction linked hidden sources; timeline reads checked the entity, not the reference.
 * Existing managed tests cover stored markup only. These cases use real access-member HTTP calls on all three engines.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { operations } from '../src/core/operations.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openRustBrain, closeRustBrain } from './engine-parity/rust-arm.ts';
import { memberKey, rawCall } from './engine-parity/member-hidden-fixture.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';
import { startServeHttp } from './helpers/live-mcp-servers.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
import { assembleBrief } from '../src/core/context/proactive-brief.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { unquoteAnyTranscriptText } from '../src/core/search/transcript-quote.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { restoreSourceBlocks } from '../src/core/timeline-source-blocks.ts';
import { withoutHiddenSourceBullets } from '../src/core/ops/timeline-quote.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { remoteTargetHidden } from '../src/core/persistence/page-visibility.ts';
import { randomUUID } from 'node:crypto';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';

const HIDDEN = 'meetings/mw-c11-private';
const ENTITY = 'people/cedar-example';
const TITLE = 'zqc11title';
const SUMMARY = 'zqc11summary';
const TEXT = `Cedar Example discussed ${TITLE} and ${SUMMARY}.`;
const MARKUP_SECRET = 'zqmanaged-markup-private-excerpt';
const arms = ['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : []), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])];
// One PGLite engine for the file, wiped before each case that takes it (test/helpers/reset-pglite.ts).
let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({}); await pglite.initSchema();
}, 120_000);
afterAll(async () => { await pglite.disconnect(); });
async function open(arm: string): Promise<{ engine: BrainEngine; close(): Promise<void> }> {
  if (arm === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
  if (arm === 'rust') {
    const { engine, dir } = await openRustBrain();
    return { engine: engine as unknown as BrainEngine, close: async () => { await closeRustBrain(engine); rmSync(dir, { recursive: true, force: true }); } };
  }
  await resetPgliteState(pglite);
  return { engine: pglite, close: async () => {} };
}
for (const arm of arms) for (const extractor of ['operator', 'member'] as const) {
  test(`${arm}: ${extractor} extraction keeps hidden source out of member timeline`, async () => {
    const { engine, close } = await open(arm);
    let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
    try {
      await memberKey(engine);
      await engine.putPage(HIDDEN, { type: 'meeting', title: TITLE, compiled_truth: TEXT, timeline: '',
        frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } });
      await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: 'Public person.', timeline: '', frontmatter: {} });
      live = await startServeHttp(engine, { surface: 'full' });
      // Prove this real member cannot read the source, but can read the entity.
      expect((await rawCall(live.base, 'get_page', { slug: HIDDEN })).ok).toBe(false);
      expect((await rawCall(live.base, 'get_page', { slug: ENTITY })).ok).toBe(true);
      if (extractor === 'member') {
        expect((await rawCall(live.base, 'extract_entities', { text: TEXT, source_slug: HIDDEN })).ok).toBe(true);
      } else {
        const op = operations.find(o => o.name === 'extract_entities')!;
        await op.handler({ engine, config: { engine: 'pglite', embedding_disabled: true }, sourceId: 'default', remote: false,
          dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never, { text: TEXT, source_slug: HIDDEN });
      }
      const stored = await engine.getTimeline(ENTITY, { sourceId: 'default' });
      expect(stored).toHaveLength(1);
      if (extractor === 'member') expect(stored[0]!.summary).not.toContain(`[${HIDDEN}](${HIDDEN})`);
      const answer = await rawCall(live.base, 'get_timeline', { slug: ENTITY });
      expect(answer.ok).toBe(true);
      for (const secret of [HIDDEN, TITLE, SUMMARY]) expect(answer.text).not.toContain(secret);
      for (const include_timeline_entries of [false, true]) {
        const page = await rawCall(live.base, 'get_page', { slug: ENTITY, include_timeline_entries, include_content: true });
        expect(page.ok).toBe(true);
        for (const secret of [HIDDEN, TITLE, SUMMARY]) expect(page.text).not.toContain(secret);
      }
    } finally { await live?.close(); await close(); }
  }, 180_000);
}

for (const arm of arms) test(`${arm}: managed entity body excludes an unreadable extracted source mention`, async () => {
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await memberKey(engine);
    await engine.putPage(HIDDEN, { type: 'meeting', title: 'Private meeting', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } });
    await engine.putPage('notes/open-source', { type: 'note', title: 'Open', compiled_truth: 'Open.', timeline: '', frontmatter: {} });
    await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: 'Public person.', frontmatter: {},
      timeline: `- **2026-12-01** | ${HIDDEN} — ${MARKUP_SECRET}\n  zqmanaged-detail-private\n- **2026-11-30** | notes/open-source — zqmanaged-public-control` });
    live = await startServeHttp(engine, { surface: 'full' });

    for (const include_timeline_entries of [false, true]) {
      const page = await rawCall(live.base, 'get_page', { slug: ENTITY, include_content: true, include_timeline_entries });
      expect(page.ok).toBe(true);
      for (const secret of [MARKUP_SECRET, 'zqmanaged-detail-private']) expect(page.text).not.toContain(secret);
      expect(page.text).toContain('zqmanaged-public-control');
    }
  } finally { await live?.close(); await close(); }
}, 180_000);

for (const arm of arms) test(`${arm}: entity card excludes an unreadable extracted source mention`, async () => {
  const { engine, close } = await open(arm);
  try {
    await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: 'Public person.', timeline: '', frontmatter: {} });
    await engine.putPage(HIDDEN, { type: 'meeting', title: 'Private meeting', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } });
    await engine.addTimelineEntry(ENTITY, { date: '2026-12-01', source: HIDDEN, summary: 'zqentity-card-private-excerpt' }, { sourceId: 'default' });

    const card = await buildEntityCard(engine, 'default', ENTITY, { remote: true });
    expect(card.card?.open_threads.map(thread => thread.text)).not.toContain('zqentity-card-private-excerpt');
  } finally { await close(); }
}, 180_000);

for (const arm of arms) test(`${arm}: proactive brief excludes an unreadable extracted source mention`, async () => {
  const { engine, close } = await open(arm);
  try {
    await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: 'Public person.', timeline: '', frontmatter: {} });
    await engine.putPage(HIDDEN, { type: 'meeting', title: 'Private meeting', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } });
    await engine.addTimelineEntry(ENTITY, { date: new Date().toISOString().slice(0, 10), source: HIDDEN, summary: 'zqbrief-private-excerpt' }, { sourceId: 'default' });

    const now = Date.now();
    const brief = await assembleBrief(engine, { trigger: 'pull', local: false,
      counterparties: [{ slug: ENTITY, source_id: 'default', display: 'Cedar Example', confidence: 1 }], clock: { now, stopAt: now + 30_000 } });
    expect(brief?.text ?? '').not.toContain('zqbrief-private-excerpt');
  } finally { await close(); }
}, 180_000);

for (const arm of arms) test(`${arm}: renamed hidden source stays hidden from timeline`, async () => {
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await memberKey(engine);
    await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: 'Public person.', timeline: '', frontmatter: {} });
    await engine.putPage(HIDDEN, { type: 'meeting', title: 'Private meeting', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } });
    await engine.addTimelineEntry(ENTITY, { date: '2026-12-01', source: HIDDEN, summary: 'zqrenamed-private-excerpt' }, { sourceId: 'default' });
    await engine.updateSlug(HIDDEN, 'meetings/mw-c11-renamed', { sourceId: 'default' });
    live = await startServeHttp(engine, { surface: 'full' });

    const answer = await rawCall(live.base, 'get_timeline', { slug: ENTITY });
    expect(answer.ok).toBe(true);
    expect(answer.text).not.toContain('zqrenamed-private-excerpt');
  } finally { await live?.close(); await close(); }
}, 180_000);

// Source visibility applies before the SQL/Rust limit (hideSourceMentions); limit stays a backend resource bound.
for (const arm of arms) test(`${arm}: visible timeline history fills a limit after hidden mentions`, async () => {
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await memberKey(engine);
    await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: 'Public person.', timeline: '', frontmatter: {} });
    await engine.putPage(HIDDEN, { type: 'meeting', title: 'Private meeting', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } });
    await engine.addTimelineEntry(ENTITY, { date: '2026-12-02', source: HIDDEN, summary: 'zqlimit-hidden-excerpt' }, { sourceId: 'default' });
    await engine.addTimelineEntry(ENTITY, { date: '2026-12-01', source: 'manual', summary: 'zqlimit-public-excerpt' }, { sourceId: 'default' });
    live = await startServeHttp(engine, { surface: 'full' });

    const answer = await rawCall(live.base, 'get_timeline', { slug: ENTITY, limit: 1 });
    expect(answer.ok).toBe(true);
    expect(answer.text).toContain('zqlimit-public-excerpt');
    expect(answer.text).not.toContain('zqlimit-hidden-excerpt');
  } finally { await live?.close(); await close(); }
}, 180_000);

for (const arm of arms) test(`${arm}: chronicle filters hidden source mentions before each backend limit`, async () => {
  const { engine, close } = await open(arm);
  try {
    await memberKey(engine);
    await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: 'Public.', timeline: '', frontmatter: {} });
    await engine.putPage(HIDDEN, { type: 'note', title: 'Hidden', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [FIXTURE_OWNER] } });
    await engine.addTimelineEntry(ENTITY, { date: '2025-06-18', source: HIDDEN, summary: 'zqchronicle-hidden' });
    await engine.addTimelineEntry(ENTITY, { date: '2025-06-18', source: 'manual', summary: 'zqchronicle-visible' });
    const ctx = { engine, config: { embedding_disabled: true }, sourceId: 'default', remote: true,
      dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
    const answers: unknown[] = [];
    for (const [name, params] of [
      ['chronicle_day', { date: '2025-06-18' }], ['chronicle_day', { date: '2025-06-18', week: true }],
      ['chronicle_since', { date: '2025-06-18' }], ['chronicle_on_this_day', { date: '2026-06-18' }],
    ] as const) {
      const op = operations.find(o => o.name === name)!;
      const result = await withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true },
        () => op.handler(ctx, { ...params, limit: 1 })));
      answers.push((result as { summary: string }[]).map(row => unquoteAnyTranscriptText(row.summary)));
    }
    expect(answers).toEqual(Array.from({ length: 4 }, () => ['zqchronicle-visible']));
    expect((await engine.getTimelineForDate('2025-06-18', { limit: 1 }))[0]!.summary).toBe('zqchronicle-hidden');
  } finally { await close(); }
}, 180_000);

for (const arm of arms) test(`${arm}: a member save keeps unreadable source bullets and their details`, async () => {
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await memberKey(engine);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Hidden', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [FIXTURE_OWNER] } });
    await engine.setConfig('line_grammar.enabled', 'true');
    const hiddenBody = `- **2025-06-19** | ${HIDDEN} — Body secret\n  - **works_at** [[companies/zqhiddencompany]]`;
    const hidden = `- **2025-06-18** | ${HIDDEN} — zqpreservedhidden\n  zqpreserveddetail`;
    const visible = '- **2025-06-17** | manual — Public entry';
    await importFromContent(engine, ENTITY, `---\ntype: person\ntitle: Cedar Example\n---\nPublic prose.\n\n<!-- timeline -->\n${hidden}\n${visible}\n`, { noEmbed: true });
    await engine.addTimelineEntry(ENTITY, { date: '2025-06-18', source: HIDDEN, summary: 'zqpreservedhidden', detail: 'zqpreserveddetail' });
    await engine.addTimelineEntry(ENTITY, { date: '2025-06-17', source: 'manual', summary: 'Public entry' });
    const seeded = (await engine.getPage(ENTITY))!;
    await engine.putPage(ENTITY, { ...seeded, compiled_truth: `Public prose.\n${hiddenBody}` });
    const before = (await engine.getPage(ENTITY))!;
    expect(before.timeline).toContain(hidden);
    expect((await engine.getTimeline(ENTITY)).length).toBe(2);
    live = await startServeHttp(engine, { surface: 'full' });
    const read = await rawCall(live.base, 'get_page', { slug: ENTITY, include_content: true });
    expect({ ok: read.ok, code: read.code, message: read.message }).toEqual({ ok: true, code: '', message: '' });
    expect(read.text).not.toContain('zqpreservedhidden');
    expect(read.text).not.toContain('zqpreserveddetail');
    const content = unquoteAnyTranscriptText(String(read.body.content)).replace('Public prose.', 'Edited public prose.');
    expect(content).toContain('Edited public prose.');
    const requestId = randomUUID();
    const saved = await rawCall(live.base, 'put_page', { slug: ENTITY, content, expected_revision: read.body.revision, request_id: requestId });
    const after = await engine.getPage(ENTITY);
    expect({ ok: saved.ok, code: saved.code, body: after?.compiled_truth, hidden: after?.timeline?.includes(hidden),
      rows: (await engine.getTimeline(ENTITY)).map(row => row.summary).sort() }).toEqual({
      ok: true, code: '', body: `Edited public prose.\n${hiddenBody}`, hidden: true, rows: ['Body secret', 'Public entry', 'zqpreservedhidden'],
    });
    expect(saved.text).not.toContain('zqpreservedhidden');
    expect(saved.text).not.toContain('zqpreserveddetail');
    expect(saved.text).not.toContain('zqhiddencompany');
    const receipt = await rawCall(live.base, 'get_write_request', { request_id: requestId });
    expect(receipt.ok).toBe(true);
    expect(receipt.text).not.toContain('zqhiddencompany');
    const again = await rawCall(live.base, 'get_page', { slug: ENTITY, include_content: true });
    const deletion = unquoteAnyTranscriptText(String(again.body.content)).replace(visible, '');
    const deleted = await rawCall(live.base, 'put_page', { slug: ENTITY, content: deletion, expected_revision: again.body.revision });
    expect(deleted.ok).toBe(true);
    const kept = (await engine.getPage(ENTITY))!;
    expect(kept.timeline).toContain(hidden);
    expect(kept.timeline).not.toContain('Public entry');
    expect((await engine.getTimeline(ENTITY)).map(row => row.summary).sort()).toEqual(['Body secret', 'zqpreservedhidden']);
    const repeat = await rawCall(live.base, 'get_page', { slug: ENTITY, include_content: true });
    const repeated = await rawCall(live.base, 'put_page', { slug: ENTITY,
      content: unquoteAnyTranscriptText(String(repeat.body.content)), expected_revision: repeat.body.revision });
    expect(repeated.ok).toBe(true);
    expect((await engine.getPage(ENTITY))!.timeline?.split('zqpreservedhidden')).toHaveLength(2);
    const stale = await rawCall(live.base, 'put_page', { slug: ENTITY, content, expected_revision: read.body.revision });
    expect(stale.ok).toBe(false);
    expect(stale.code).toBe('revision_conflict');
    const appended = await rawCall(live.base, 'append_page', { slug: ENTITY, text: '\n  Added detail.', region: 'timeline', separator: 'none', request_id: randomUUID() });
    expect(appended.ok).toBe(true);
    const tail = (await engine.getPage(ENTITY))!.timeline!;
    expect(tail.split('zqpreservedhidden')).toHaveLength(2);
    expect(tail).toContain('Added detail.');
  } finally { await live?.close(); await close(); }
}, 180_000);

for (const arm of arms) test(`${arm}: hidden source block restoration keeps both columns and alias details`, async () => {
  const { engine, close } = await open(arm);
  try {
    await memberKey(engine);
    await engine.putPage('notes/bullet-old', { type: 'note', title: 'Hidden', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [FIXTURE_OWNER] } });
    await engine.updateSlug('notes/bullet-old', HIDDEN);
    const hidden = '- **2025-06-18** | notes/bullet-old — Hidden block\n  First detail\n\tSecond detail';
    await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: `Public prose.\n${hidden}`, timeline: hidden, frontmatter: {} });
    const page = (await engine.getPage(ENTITY))!;
    const asMember = <T>(fn: () => Promise<T>) => withRemoteCaller(true,
      () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
    const hiddenFor = (at: string) => remoteTargetHidden(engine, true, 'default', at);
    const result = await asMember(async () => {
      expect(await withoutHiddenSourceBullets({ engine }, 'default', page.compiled_truth)).toBe('Public prose.');
      expect(await withoutHiddenSourceBullets({ engine }, 'default', page.timeline!)).toBe('');
      const content = '---\ntype: person\ntitle: Cedar Example\n---\nEdited public prose.\n';
      const once = await restoreSourceBlocks(engine, 'default', ENTITY, content, page, hiddenFor);
      expect(await restoreSourceBlocks(engine, 'default', ENTITY, once, page, hiddenFor)).toBe(once);
      return parseMarkdown(once, ENTITY);
    });
    expect(result.compiled_truth).toContain(hidden);
    expect(result.timeline).toBe(hidden);
    expect(result.compiled_truth).toContain('Edited public prose.');
    const fenced = { ...page, compiled_truth: `Public prose.\n${TAKES_FENCE_BEGIN}\n${hidden}\n${TAKES_FENCE_END}`, timeline: '' };
    const restored = await asMember(() => restoreSourceBlocks(engine, 'default', ENTITY, 'Public prose.', fenced, hiddenFor));
    expect(restored).toBe('Public prose.');
  } finally { await close(); }
}, 180_000);

for (const arm of arms) test(`${arm}: source filtering preserves public, missing, URL and manual references in the entity source`, async () => {
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await memberKey(engine);
    await engine.insertSource({ id: 'second', name: 'second', local_path: null, config: {} });
    const page = { type: 'note', title: 'Open source', compiled_truth: 'Open.', timeline: '', frontmatter: {} };
    await engine.putPage(ENTITY, { ...page, type: 'person', title: 'Cedar Example' });
    await engine.putPage(HIDDEN, { ...page, frontmatter: { readable_by: [FIXTURE_OWNER] } });
    await engine.putPage(HIDDEN, page, { sourceId: 'second' });
    await engine.putPage('notes/open-source', page);
    await engine.putPage('notes/deleted-source', page);
    await engine.softDeletePage('notes/deleted-source');
    await engine.putPage('notes/deleted-private-source', { ...page, frontmatter: { readable_by: [FIXTURE_OWNER] } });
    await engine.softDeletePage('notes/deleted-private-source');
    const sources = ['', 'manual', 'https://example.test/reference', 'notes/missing-source', 'notes/open-source', 'notes/deleted-source'];
    for (const source of sources) await engine.addTimelineEntry(ENTITY, { date: '2026-12-01', source, summary: `Control ${source || 'empty'}` }, { sourceId: 'default' });
    await engine.addTimelineEntry(ENTITY, { date: '2026-12-01', source: HIDDEN, summary: 'zqhidden-source-control' }, { sourceId: 'default' });
    await engine.addTimelineEntry(ENTITY, { date: '2026-12-01', source: 'notes/deleted-private-source', summary: 'zqdeleted-private-control' }, { sourceId: 'default' });
    live = await startServeHttp(engine, { surface: 'full' });
    const answer = await rawCall(live.base, 'get_timeline', { slug: ENTITY });
    expect(answer.ok).toBe(true);
    expect(answer.text).not.toContain('zqhidden-source-control');
    expect(answer.text).not.toContain('zqdeleted-private-control');
    for (const source of sources) expect(answer.text).toContain(`Control ${source || 'empty'}`);
    expect(await engine.getTimeline(ENTITY, { sourceId: 'default' })).toHaveLength(8);
  } finally { await live?.close(); await close(); }
}, 180_000);
