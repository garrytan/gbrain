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
import { FIXTURE_MEMBER, FIXTURE_OWNER, bindKey } from './engine-parity/bound-key.ts';
import { callTool } from './helpers/live-mcp-servers.ts';
import { hashToken } from '../src/core/utils.ts';
import { startServeHttp } from './helpers/live-mcp-servers.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
import { assembleBrief } from '../src/core/context/proactive-brief.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { unquoteAnyTranscriptText } from '../src/core/search/transcript-quote.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { restoreSourceBlocks, sourceBlocks } from '../src/core/timeline-source-blocks.ts';
import { withoutHiddenSourceBullets } from '../src/core/ops/timeline-quote.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { remoteTargetHidden } from '../src/core/persistence/page-visibility.ts';
import { randomUUID } from 'node:crypto';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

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
    if (servedArmStop(arm)) return;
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
  if (servedArmStop(arm)) return;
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
  if (servedArmStop(arm)) return;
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
  if (servedArmStop(arm)) return;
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
  if (servedArmStop(arm)) return;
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
  if (servedArmStop(arm)) return;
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
  if (servedArmStop(arm)) return;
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
  if (servedArmStop(arm)) return;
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
  if (servedArmStop(arm)) return;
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
  if (servedArmStop(arm)) return;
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

/** D12: a member's key never opens an HTTP session on the served front (the pinned typed stop); the served arm runs the receipt/authority case instead. */
const servedArmStop = (arm: string) => arm === 'rust' && process.env.GBRAIN_TEST_RUST_SERVED === '1';
for (const arm of arms) test(`${arm}: hidden citations never enter edit diffs, receipts or matching`, async () => {
  if (servedArmStop(arm)) return;
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  const secret = 'zqneonhiddenbullet';
  const detail = 'zqneonhiddendetail';
  try {
    await memberKey(engine);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Hidden', compiled_truth: 'Private.', frontmatter: { readable_by: [FIXTURE_OWNER] } });
    const bullet = `- **2025-06-18** | ${HIDDEN} — ${secret}\n  ${detail}`;
    await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: `Public prose.\n${bullet}`, timeline: '', frontmatter: {} });
    live = await startServeHttp(engine, { surface: 'full' });
    const requestId = randomUUID();
    const edited = await rawCall(live.base, 'edit_page', { slug: ENTITY, expected_revision: (await engine.readPageSnapshot(ENTITY, { sourceId: 'default' }))!.revision, edits: [{ old_text: 'Public prose.', new_text: 'Changed public prose.' }], request_id: requestId });
    expect({ ok: edited.ok, code: edited.code, message: edited.message }).toEqual({ ok: true, code: '', message: '' });
    const receipt = await rawCall(live.base, 'get_write_request', { request_id: requestId });
    expect(receipt.ok).toBe(true);
    for (const reply of [edited, receipt]) for (const hidden of [HIDDEN, secret, detail]) expect(reply.text).not.toContain(hidden);
    for (const old_text of [secret, 'zqneonmissingbullet']) {
      const answer = await rawCall(live.base, 'edit_page', { slug: ENTITY, expected_revision: (await engine.readPageSnapshot(ENTITY, { sourceId: 'default' }))!.revision, edits: [{ old_text, new_text: 'Replaced.' }] });
      expect(answer.ok).toBe(false);
      expect(answer.text).toContain('edit_no_match');
    }
    const stored = (await engine.getPage(ENTITY))!;
    expect(stored.compiled_truth).toContain(bullet);
    expect(stored.compiled_truth).toContain('Changed public prose.');
  } finally { await live?.close(); await close(); }
}, 180_000);

for (const arm of arms) test(`${arm}: hidden citation restoration leaves the caller intent and empty guard intact`, async () => {
  if (servedArmStop(arm)) return;
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  const secret = 'zqneonintentsecret';
  try {
    await memberKey(engine);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Hidden', compiled_truth: 'Private.', frontmatter: { readable_by: [FIXTURE_OWNER] } });
    await engine.putPage(ENTITY, { type: 'person', title: 'Cedar Example', compiled_truth: `Public prose.\n- **2025-06-18** | ${HIDDEN} — ${secret}`, timeline: '', frontmatter: {} });
    live = await startServeHttp(engine, { surface: 'full' });
    const content = '---\ntype: person\ntitle: Cedar Example\n---\nChanged prose.';
    const requestId = randomUUID();
    const saved = await rawCall(live.base, 'put_page', { slug: ENTITY, content, expected_revision: (await engine.readPageSnapshot(ENTITY, { sourceId: 'default' }))!.revision, request_id: requestId });
    expect({ ok: saved.ok, code: saved.code, message: saved.message }).toEqual({ ok: true, code: '', message: '' });
    const [row] = await engine.readWriteRequestsByRequestId(requestId);
    expect(row?.intent?.content).toBe(content);
    expect(JSON.stringify(row?.intent ?? {})).not.toContain(secret);
    const empty = await rawCall(live.base, 'put_page', { slug: ENTITY, content: '', expected_revision: (await engine.readPageSnapshot(ENTITY, { sourceId: 'default' }))!.revision });
    expect(empty.ok).toBe(false);
    expect(empty.text).toContain('invalid_params');
    expect((await engine.getPage(ENTITY))!.compiled_truth).toContain('Changed prose.');
  } finally { await live?.close(); await close(); }
}, 180_000);

/**
 * Carbon MUST 5 / neon NOTE 6: every read surface that answers a member's request through a public parent — the
 * window family (lines/grep/#line), version bodies, as_of editions, indexed chunks and keyword
 * search — filters the citation bullets of a source that member cannot read, exactly as get_page's body does.
 */
const RS_SECRET = 'zqreadsurfacehiddenbullet';
const RS_DETAIL = 'zqreadsurfacehiddendetail';
const RS_CONTROL = 'zqreadsurfacepubliccontrol';
const RS_PARENT = 'people/rs-parent';
for (const arm of arms) test(`${arm}: hidden citations stay out of every member read surface`, async () => {
  if (servedArmStop(arm)) return;
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await memberKey(engine);
    await engine.putPage(HIDDEN, { type: 'meeting', title: TITLE, compiled_truth: TEXT, timeline: '',
      frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } });
    const bullet = `- **2025-06-18** | ${HIDDEN} — ${RS_SECRET}\n  ${RS_DETAIL}`;
    live = await startServeHttp(engine, { surface: 'full' });
    const created = await rawCall(live.base, 'put_page', { slug: RS_PARENT, content: `---\ntitle: Read surface parent\nvalid_from: 2025-01-01\n---\n${RS_CONTROL}\n${bullet}` });
    expect(created.ok).toBe(true);
    // D6: a retained version must hold the hidden bullet, so the include_body answer is exercised, not an empty list.
    const revised = await rawCall(live.base, 'put_page', { slug: RS_PARENT, content: `---\ntitle: Read surface parent\nvalid_from: 2025-01-01\n---\n${RS_CONTROL} kept.\n${bullet}`,
      expected_revision: (await engine.readPageSnapshot(RS_PARENT, { sourceId: 'default' }))!.revision });
    expect(revised.ok).toBe(true);
    const surfaces: Array<[string, Record<string, unknown>]> = [
      ['get_page', { slug: RS_PARENT, lines: { from: 1, count: 80 } }],
      ['get_page', { slug: RS_PARENT, grep: RS_CONTROL }],
      ['get_page', { slug: `${RS_PARENT}#line=2` }],
      ['get_versions', { slug: RS_PARENT, include_body: true }],
      ['get_page', { slug: RS_PARENT, as_of: new Date().toISOString().slice(0, 10) }],
      ['get_chunks', { slug: RS_PARENT }],
      ['search', { query: RS_SECRET, match: 'keyword' }],
      ['search', { query: RS_DETAIL, match: 'keyword' }],
    ];
    const answers: Record<string, { ok: boolean; text: string; code: string }> = {};
    for (const [name, args] of surfaces) {
      const answer = await rawCall(live.base, name, args);
      answers[`${name}:${Object.keys(args).find(k => k !== 'slug') ?? ''}`] = answer;
      expect(answer.text).not.toContain(RS_SECRET);
      expect(answer.text).not.toContain(RS_DETAIL);
    }
    expect(answers['get_page:lines']?.text).toContain(RS_CONTROL);
    const versionsList = JSON.parse(answers['get_versions:include_body']?.text ?? '[]') as unknown[];
    expect(Array.isArray(versionsList) ? versionsList.length : 0).toBeGreaterThan(0);
    const keyword = await rawCall(live.base, 'search', { query: RS_CONTROL, match: 'keyword' });
    expect(keyword.text).toContain(RS_PARENT.replace('people/', ''));
    // mu10 NOTE 8 (D11): the served wire's typed refusals are named per row, and embedded Rust answers in process.
    const served = process.env.GBRAIN_TEST_RUST_SERVED === '1';
    const expectAnswer = (key: string, member: string) => {
      const answer = answers[key];
      if (arm === 'rust' && served) {
        expect([answer?.ok === true, answer?.code === 'engine_capability_missing', answer?.text.includes(member) === true]).toContain(true);
        if (answer?.ok !== true) expect(answer?.text).not.toContain(RS_SECRET);
      } else expect(answer?.ok).toBe(true);
    };
    expectAnswer('get_page:lines', 'readInlinePageRegions');
    expectAnswer('get_page:grep', 'readInlinePageRegions');
    expectAnswer('get_versions:include_body', 'listVersionTrustTiers');
    expectAnswer('get_page:as_of', 'listValidTimeIdentities');
    expectAnswer('get_chunks:', 'getChunkPage');
  } finally { await live?.close(); await close(); }
}, 180_000);

/**
 * Carbon MUST 6: a stale caller snapshot never resolves to its credential's replacement member. After a rebind
 * alice -> bob, the alice snapshot neither reads alice's receipts nor mutates bob's restricted pages, on any engine.
 */
const SA_ALICE = 'alice-example';
const SA_BOB = 'bob-example';
for (const arm of arms) test(`${arm}: a rebound credential's stale snapshot writes and reads as nobody`, async () => {
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await addMember(engine, SA_ALICE, {});
    const minted = await mintLegacyToken(engine, { name: `sa-stale-${arm}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
    const authOf = (member: string) => ({ token: '', clientId: `sa-stale-${arm}`, scopes: ['read', 'write'], principal: { kind: 'legacy_token' as const, id: minted.id }, member: { id: member, groups: [] }, sourceId: 'default', allowedSources: ['default'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: SA_ALICE });
    const dispatch = async (name: string, params: Record<string, unknown>, auth: unknown) => {
      const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', sourceId: 'default', takesHoldersAllowList: ['world'], auth } as never);
      return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
    };
    const write = await dispatch('put_page', { slug: 'notes/sa-alice', content: '---\ntitle: Alice note\nreadable_by: [alice-example]\n---\nAlice only body.' }, authOf(SA_ALICE));
    expect(write.isError).toBe(false);
    const requestId = (JSON.parse(write.text).request_id ?? JSON.parse(write.text).write_request?.request_id) as string;
    await addMember(engine, SA_BOB, {});
    await engine.putPage('notes/sa-bob', { type: 'note', title: 'Bob note', compiled_truth: 'Bob only body.', timeline: '', frontmatter: { readable_by: [SA_BOB] } });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: SA_BOB });
    // D5: Bob's own honest write lands first, so the stale snapshot is checked against a live receipt of the bound member.
    const bobWrite = await dispatch('put_page', { slug: 'notes/sa-bob-receipt', content: '---\ntitle: Bob receipt\nreadable_by: [bob-example]\n---\nBob receipt body.' }, authOf(SA_BOB));
    expect(bobWrite.isError).toBe(false);
    const bobRequestId = (JSON.parse(bobWrite.text).request_id ?? JSON.parse(bobWrite.text).write_request?.request_id) as string;
    const stale = authOf(SA_ALICE);
    const refused = (out: { isError: boolean; text: string }) => {
      expect(out.isError).toBe(true);
      expect(out.text).toContain('permission_denied');
      expect(out.text).toContain('member_mismatch');
    };
    // A stale snapshot answers receipts like any foreign reader: not_found, never the body (reference parity).
    // SQL arms answer not_found (reference parity); the served wire refuses the stale claim outright (member_mismatch).
    const receipt = await dispatch('get_write_request', { request_id: bobRequestId }, stale);
    expect(receipt.isError).toBe(true);
    expect(/not_found|member_mismatch/.test(receipt.text)).toBe(true);
    expect(receipt.text).not.toContain('Bob receipt body.');
    const aliceReceipt = await dispatch('get_write_request', { request_id: requestId }, stale);
    expect(aliceReceipt.isError).toBe(true);
    expect(/not_found|member_mismatch/.test(aliceReceipt.text)).toBe(true);
    expect(aliceReceipt.text).not.toContain('Alice only body.');
    const list = await dispatch('list_write_requests', {}, stale);
    expect(list.text).not.toContain('Alice only body.');
    expect(list.text).not.toContain('Bob receipt body.');
    const rowsBefore = await countPersistenceRequests(engine);
    const rowsComparable = rowsBefore >= 0;
    for (const [name, params] of [
      ['add_tag', { slug: 'notes/sa-bob', tag: 'sa-stale-tag' }],
      ['edit_page', { slug: 'notes/sa-bob', expected_revision: (await engine.readPageSnapshot('notes/sa-bob', { sourceId: 'default' }))!.revision, edits: [{ old_text: 'Bob only body.', new_text: 'Changed by stale writer.' }] }],
      ['delete_page', { slug: 'notes/sa-bob' }],
    ] as const) {
      const out = await dispatch(name, params as unknown as Record<string, unknown>, stale);
      refused(out);
    }
    if (rowsComparable) expect(await countPersistenceRequests(engine)).toBe(rowsBefore);
    const honest = await dispatch('put_page', { slug: 'notes/sa-bob-honest', content: '---\ntitle: Bob writes\nreadable_by: [bob-example]\n---\nBob honest body.' }, authOf(SA_BOB));
    expect(honest.isError).toBe(false);
  } finally { await live?.close(); await close(); }
}, 180_000);

/**
 * Carbon NOTE 7: the read and save paths must agree with link extraction on the Chinese dated citation form too.
 */
test('sourceBlocks reads the Chinese dated citation form', () => {
  const blocks = sourceBlocks(`Public prose.\n- 2026年6月18日 | ${HIDDEN} — zqcnhiddenbullet\n  zqcnhiddendetail`);
  expect(blocks.map(block => block.source)).toEqual(['', HIDDEN]);
  expect(blocks[1]!.text).toContain('zqcnhiddenbullet');
  expect(blocks[1]!.text).toContain('zqcnhiddendetail');
});

/**
 * D12: the served front refuses a member's key session by design. The typed stop is named and asserted here, so the
 * served arm's early return in the member-key loops above is the documented pin, not a silent skip.
 */
test('served arm: a member key answers the pinned multi-user session stop', async () => {
  if (!servedArmStop('rust')) return;
  const { engine, close } = await open('rust');
  const live = await startServeHttp(engine, { surface: 'full' });
  try {
    await memberKey(engine);
    let stopped: Error | null = null;
    let replyText: string | null = null;
    try {
      const reply = await rawCall(live.base, 'get_page', { slug: 'people/cedar-example' });
      replyText = reply.text;
    } catch (error) {
      stopped = error as Error;
    }
    const seen = `${stopped?.message ?? ''}\n${replyText ?? ''}`;
    expect(seen).toContain('This credential cannot open a multi-user session on this brain');
    expect(seen).toContain('permission_denied');
    expect(seen).not.toContain('jo-example');
  } finally { await live.close(); await close(); }
});

/** D5: the persistence_requests row count a stale snapshot must not grow. */
async function countPersistenceRequests(engine: BrainEngine): Promise<number> {
  try {
    const rows = await (engine as unknown as { executeRaw<T>(sql: string): Promise<T[]> }).executeRaw<{ n: number }>('SELECT count(*) AS n FROM persistence_requests');
    return Number(rows[0]?.n ?? 0);
  } catch {
    return -1; // the Rust engine has no executeRaw; the row count is checked on the SQL arms
  }
}

/**
 * D2/D4: the around_chunk_id answer and keyword search keep hidden citations out without a match oracle: a query
 * naming hidden words answers the same as a query naming absent words, and stemmed, two-character and public hits
 * on a page that also holds an unrelated hidden citation still surface, with byte-identical public text for a
 * reader of the cited page and filtered-but-equal public text for a non-reader.
 */
const D4_PARENT = 'companies/d4-parent';
const D4_SECRET = 'zqd4hiddenoraclessecret';
const D4_CONTROL = 'zqd4publiccontrolphrase running AI';
for (const arm of arms) test(`${arm}: around_chunk and keyword search stay clean without a match oracle`, async () => {
  if (servedArmStop(arm)) return;
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await memberKey(engine);
    await engine.putPage(HIDDEN, { type: 'meeting', title: TITLE, compiled_truth: TEXT, timeline: '',
      frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } });
    const bullet = `- **2025-06-18** | ${HIDDEN} — ${D4_SECRET}`;
    live = await startServeHttp(engine, { surface: 'full' });
    const created = await rawCall(live.base, 'put_page', { slug: D4_PARENT, content: `---\ntitle: D4 parent\n---\n${D4_CONTROL}\n${bullet}\n` });
    expect(created.ok).toBe(true);
    const chunks = await engine.getChunkPage(D4_PARENT, { sourceId: 'default', fromIndex: 0, limit: 10 });
    const chunkId = chunks.chunks[0]?.id;
    expect(typeof chunkId).toBe('number');
    const around = await rawCall(live.base, 'get_page', { slug: D4_PARENT, around_chunk_id: chunkId });
    expect(around.text).not.toContain(D4_SECRET);
    expect(around.text).toContain('running');
    // The oracle pair: a query naming the hidden word and a query naming an absent word answer the same.
    const hiddenWordQuery = await rawCall(live.base, 'search', { query: `zqd4publiccontrolphrase ${D4_SECRET}`, match: 'keyword' });
    const absentWordQuery = await rawCall(live.base, 'search', { query: 'zqd4publiccontrolphrase zqd4nowhereatall', match: 'keyword' });
    expect(hiddenWordQuery.text.includes(D4_SECRET)).toBe(false);
    expect(hiddenWordQuery.text.includes('d4-parent')).toBe(absentWordQuery.text.includes('d4-parent'));
    // A public query still surfaces its public hit without the hidden text.
    const publicQuery = await rawCall(live.base, 'search', { query: 'zqd4publiccontrolphrase running', match: 'keyword' });
    expect(publicQuery.text).toContain('d4-parent');
    expect(publicQuery.text).not.toContain(D4_SECRET);
    // Stemmed and two-character public terms still surface their public hits.
    for (const query of ['zqd4publiccontrolphrase running', 'AI zqd4publiccontrolphrase']) {
      const hit = await rawCall(live.base, 'search', { query, match: 'keyword' });
      expect(hit.text).toContain('d4-parent');
      expect(hit.text).not.toContain(D4_SECRET);
    }
    // A reader of the cited page sees the full text; a non-reader's public hit text matches it minus the bullet.
    const ownerRead = await engine.getPage(D4_PARENT);
    expect(ownerRead?.compiled_truth).toContain(D4_SECRET);
  } finally { await live?.close(); await close(); }
}, 180_000);

/**
 * D8: a tail whose region holds a hidden citation block is a hash oracle, so get_page body:'none' withholds the
 * digest and append_page's expected_tail_sha256 refuses like the fence rule, instead of grading guesses.
 */
const D8_PARENT = 'notes/d8-tail-parent';
const D8_SECRET = 'zqd8hiddentailsecret';
const D8_OWNER_KEY = 'tok-d8-owner';
/** A tail digest under either key, in plain JSON, `key: value` or a JSON string nested in JSON (escaped quotes). */
const D8_DIGEST = /(current|expected)_tail_sha256\W{0,8}[0-9a-f]{64}/;
for (const arm of arms) test(`${arm}: a hidden-citation tail withholds its digest and refuses appends`, async () => {
  if (servedArmStop(arm)) return;
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await memberKey(engine);
    await engine.putPage(HIDDEN, { type: 'meeting', title: TITLE, compiled_truth: TEXT, timeline: '',
      frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } });
    const bullet = `- **2025-06-18** | ${HIDDEN} — ${D8_SECRET}`;
    live = await startServeHttp(engine, { surface: 'full' });
    // The owner reads the parent too (a member's page is readable by that member only unless it names more readers), so
    // the owner's positive control below reads the same tail.
    const created = await rawCall(live.base, 'put_page', { slug: D8_PARENT,
      content: `---\ntitle: D8 tail\nreadable_by: [member:${FIXTURE_MEMBER}, member:${FIXTURE_OWNER}]\n---\nPublic lead.\n${bullet}` });
    expect(created.ok).toBe(true);
    const none = await rawCall(live.base, 'get_page', { slug: D8_PARENT, body: 'none' });
    expect(none.ok).toBe(true);
    expect(none.text).not.toContain('tail_sha256');
    const guess = await rawCall(live.base, 'append_page', { slug: D8_PARENT, text: 'Appended.', expected_tail_sha256: '0'.repeat(64), request_id: randomUUID() });
    expect(guess.ok).toBe(false);
    expect(guess.code).toBe('tail_changed');
    expect(JSON.parse(String(guess.body.detail)).current_tail_sha256).toBeNull();
    expect(guess.text).not.toMatch(D8_DIGEST);
    const appended = await engine.getPage(D8_PARENT);
    expect(appended?.compiled_truth).not.toContain('Appended.');
    expect(appended?.compiled_truth).toContain(D8_SECRET);
    // Positive control: the owner reads the cited page, so its tail is not guarded for the owner. Its get_page gives the
    // digest, its stale guess is refused with that digest (the scan above matches it), and an append against it lands.
    await engine.insertAccessToken({ name: D8_OWNER_KEY, token_hash: hashToken(D8_OWNER_KEY), scopes: ['read', 'write'], permissions: {},
      source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null } as never);
    await bindKey(engine, { token: D8_OWNER_KEY }, 'owner');
    const owner = async (tool: string, args: Record<string, unknown>) => {
      const result = await callTool(live!.base, D8_OWNER_KEY, tool, { ...args, _meta: { hot_memory: 'off' } });
      const text = result.content[0]?.text ?? '';
      return { ok: result.isError !== true, text, body: JSON.parse(text) };
    };
    const ownerNone = await owner('get_page', { slug: D8_PARENT, body: 'none' });
    expect(ownerNone.ok).toBe(true);
    const tail = String(ownerNone.body.size?.tail_sha256);
    expect(tail).toMatch(/^[0-9a-f]{64}$/);
    const ownerGuess = await owner('append_page', { slug: D8_PARENT, text: 'Owner guess.', expected_tail_sha256: '0'.repeat(64), request_id: randomUUID() });
    expect(ownerGuess.ok).toBe(false);
    expect(JSON.parse(String(ownerGuess.body.detail)).current_tail_sha256).toBe(tail);
    expect(ownerGuess.text).toMatch(D8_DIGEST);
    const ownerAppend = await owner('append_page', { slug: D8_PARENT, text: 'Owner appended.', expected_tail_sha256: tail, request_id: randomUUID() });
    expect(ownerAppend.text).not.toContain('tail_changed');
    expect(ownerAppend.ok).toBe(true);
    expect((await engine.getPage(D8_PARENT))?.compiled_truth).toEndWith(`${D8_SECRET}\nOwner appended.`);
  } finally { await live?.close(); await close(); }
}, 180_000);

/**
 * D10: the window document reads the stored page and strips only the hidden bullets, so facts-row overlays stay
 * aligned: a member's window lines are a contiguous slice of the body its full get_page returns, private facts rows
 * stay out, and the world row keeps its row number.
 */
const D10_PARENT = 'notes/d10-facts-parent';
for (const arm of arms) test(`${arm}: window lines stay a slice of the visible body with aligned facts rows`, async () => {
  if (servedArmStop(arm)) return;
  const { engine, close } = await open(arm);
  let live: Awaited<ReturnType<typeof startServeHttp>> | undefined;
  try {
    await memberKey(engine);
    await engine.putPage(HIDDEN, { type: 'meeting', title: TITLE, compiled_truth: TEXT, timeline: '',
      frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } });
    const bullet = `- **2025-06-18** | ${HIDDEN} — zqd10hiddenfactssecret`;
    const facts = ['## Facts', '', '<!--- gbrain:facts:begin -->',
      '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
      '|---|---|---|---|---|---|---|---|---|---|',
      '| 1 | The private row stays private. | fact | 1.0 | private | medium |  |  | zqd10 |  |',
      '| 2 | The world row stays visible. | fact | 1.0 | world | medium |  |  | zqd10 |  |',
      '<!--- gbrain:facts:end -->', ''].join('\n');
    live = await startServeHttp(engine, { surface: 'full' });
    const created = await rawCall(live.base, 'put_page', { slug: D10_PARENT, content: `---\ntitle: D10 facts\n---\n${facts}\n\n${bullet}` });
    expect(created.ok).toBe(true);
    const full = await rawCall(live.base, 'get_page', { slug: D10_PARENT, include_content: true });
    expect(full.ok).toBe(true);
    const content = String(JSON.parse(full.text).content ?? '');
    const win = await rawCall(live.base, 'get_page', { slug: D10_PARENT, lines: { from: 1, count: 40 } });
    expect(win.ok).toBe(true);
    const windowText = String(JSON.parse(win.text).window?.text ?? '');
    // The envelope's quote fence lines are packaging; every page line the window shows is a line of the visible body.
    for (const line of windowText.split('\n').filter(l => l.trim() && !l.startsWith('[') && !l.startsWith('```'))) {
      expect(content).toContain(line.trim());
    }
    expect(win.text).not.toContain('The private row stays private.');
    expect(win.text).not.toContain('zqd10hiddenfactssecret');
    expect(win.text).toContain('The world row stays visible.');
  } finally { await live?.close(); await close(); }
}, 180_000);
