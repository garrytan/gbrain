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
