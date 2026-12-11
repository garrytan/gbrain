/**
 * N3-7: remote reads of a segmented page that cites a page the reader cannot read.
 *
 * 1. Protects: a citation bullet a forced cut splits across two segments (a line longer than a segment, its header
 *    past the cut) counts as a hidden citation for a remote reader, so get_page lines/grep/fetch refuse with
 *    permission_denied (hidden_source_blocks), body:'none' withholds tail_sha256, and get_chunks, query, recall, search
 *    and assemble_evidence never surface its text while a public page's hit stays (assemble_evidence already held: a
 *    guard); body:'none' answers (without the digest) on a segmented page with a whole hidden citation instead of
 *    refusing; an as_of read of an older segmented edition checks that edition's own generation, so a clean edition is
 *    answered (not edition_pruned) and a hidden citation in it refuses permission_denied (not edition_pruned).
 *    When the source-wide hidden-page read (readAnyPageHiddenFromCaller) fails, every one of these reads still runs the
 *    full check (fail closed); a brain with no page hidden from the reader skips the whole-body scan
 *    (test/large-pages/read-cost.test.ts).
 * 2. Fails when: the hidden check scans each segment alone, body:'none' runs the window-read guard, or the as_of read
 *    checks the live generation under the edition's revision pin and maps every error to edition_pruned.
 * 3. PGLite always; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { conversationPage } from '../helpers/conversation-page.ts';
import { openAppendBrain, type AppendBrain } from '../helpers/append-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { SEGMENT_MAX_BYTES } from '../../src/core/page-body/limits.ts';
import { openSegmentedBody } from '../../src/core/page-body/read-range.ts';

const CITED = 'meetings/segmented-cited-private';
const SPLIT = 'notes/segmented-split-cite';
const WHOLE = 'notes/segmented-whole-cite';
const PUBLIC = 'notes/segmented-public-plan';
const EDITION = 'notes/segmented-edition-clean';
const HIDDEN_EDITION = 'notes/segmented-edition-hidden';
const SECRET = 'zqsplitsecret';
const SHARED = 'zqsharedword';
const HEAD = '- **20';
const fm = (title: string, extra = '') => `---\ntitle: ${title}\ntype: note\n${extra}---\n\n`;
/** The bullet's line is longer than a segment, so it starts a segment and a forced cut lands inside its header. */
const splitLine = (secret: string) => ' '.repeat(SEGMENT_MAX_BYTES - HEAD.length) + `- **2025-06-18** | ${CITED} — ${SHARED} ${secret}`;
const filler = (word: string) => Array.from({ length: 12_000 }, (_, i) => `Clause ${i}: ${word} follows the policy of widget-co. ${'x'.repeat(60)}`).join('\n');
const denied = (r: { isError: boolean; body: Record<string, any> }) => ({ isError: r.isError, error: r.body.error, reason: JSON.stringify(r.body).includes('hidden_source_blocks') });
const DENIED = { isError: true, error: 'permission_denied', reason: true };

for (const kind of testBackends()) {
  describe(`segmented page with a hidden citation, remote reader (${kind})`, () => {
    let brain: AppendBrain;
    const remote = (name: string, params: Record<string, unknown>) => brain.call(name, params, { remote: true });

    beforeAll(async () => {
      brain = await openAppendBrain(kind);
      expect(await brain.call('put_page', { slug: CITED, content: '---\ntitle: Cited\ntype: note\nvisibility: private\n---\n\nPrivate source.\n', request_id: randomUUID() })).toMatchObject({ isError: false });
      expect(await brain.call('put_page', { slug: PUBLIC, content: fm('Public plan') + `The public ${SHARED} plan for widget-co.\n`, request_id: randomUUID() })).toMatchObject({ isError: false });
      await brain.seed(SPLIT, fm('Split') + `Intro about the plan.\n\n${splitLine(SECRET)}\nClosing line.\n`);
      await brain.seed(WHOLE, conversationPage(1_500_000, { seed: 21 }));
      for (const slug of [SPLIT, WHOLE]) expect((await brain.body(slug)).storage).toBe('segmented');
      expect(await brain.call('append_page', { slug: WHOLE, text: `- **2025-06-18** | ${CITED} — zqwholesecret`, request_id: randomUUID() })).toMatchObject({ isError: false });
      // The fixture's point: one segment ends inside the bullet's header, so neither segment alone holds a whole bullet.
      const [page] = await brain.engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug=$1", [SPLIT]);
      const body = await openSegmentedBody(brain.engine, { pageId: Number(page!.id) });
      const texts = await brain.engine.readSegmentTexts('default', body.rows.map(r => r.sha256));
      const segments = body.rows.map(r => Buffer.from(texts.get(Buffer.from(r.sha256).toString('hex'))!).toString('utf8'));
      expect(segments.some(s => s.endsWith(HEAD))).toBe(true);
      expect(segments.some(s => s.startsWith(`25-06-18** | ${CITED}`))).toBe(true);
    }, 600_000);
    afterAll(() => brain.close(), 120_000);

    test('a citation header split across segments refuses lines, grep and fetch, and keeps the tail digest', async () => {
      const local = await brain.call('get_page', { slug: SPLIT, body: 'window', grep: SECRET });
      expect(JSON.stringify(local.body)).toContain(SECRET);
      const none = await remote('get_page', { slug: SPLIT, body: 'none' });
      // One object, so a red run shows every surface's answer at once.
      expect({
        lines: denied(await remote('get_page', { slug: SPLIT, body: 'window', lines: { from: 3, count: 4 } })),
        grep: denied(await remote('get_page', { slug: SPLIT, body: 'window', grep: SECRET })),
        fetch: denied(await remote('fetch', { id: SPLIT })),
        none: { isError: none.isError, tail: none.body.size?.tail_sha256 },
      }).toEqual({ lines: DENIED, grep: DENIED, fetch: DENIED, none: { isError: false, tail: undefined } });
      expect((await brain.call('get_page', { slug: SPLIT, body: 'none' })).body.size.tail_sha256).toMatch(/^[0-9a-f]{64}$/);
    }, 600_000);

    test('read-cost bisect: when the source-wide hidden-page read fails, lines, grep and fetch still refuse and none withholds the digest', async () => {
      const cheap = brain.engine.readAnyPageHiddenFromCaller;
      let tried = 0;
      brain.engine.readAnyPageHiddenFromCaller = async () => { tried++; throw new Error('forced source-wide read failure'); };
      try {
        const none = await remote('get_page', { slug: SPLIT, body: 'none' });
        expect({
          lines: denied(await remote('get_page', { slug: SPLIT, body: 'window', lines: { from: 3, count: 4 } })),
          grep: denied(await remote('get_page', { slug: SPLIT, body: 'window', grep: SECRET })),
          fetch: denied(await remote('fetch', { id: SPLIT })),
          none: { isError: none.isError, tail: none.body.size?.tail_sha256 },
          tried: tried >= 4,
        }).toEqual({ lines: DENIED, grep: DENIED, fetch: DENIED, none: { isError: false, tail: undefined }, tried: true });
      } finally {
        brain.engine.readAnyPageHiddenFromCaller = cheap;
      }
    }, 600_000);

    test('chunks, query, recall and assemble_evidence keep the public hit and never surface the split citation', async () => {
      const found = await brain.call('search', { query: SECRET });
      const hit = (found.body as Array<Record<string, any>>).find(r => r.slug === SPLIT);
      expect(hit?.chunk_id).toBeGreaterThan(0);
      const seen: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      for (const [name, params] of [['get_chunks', { slug: SPLIT, limit: 50 }], ['query', { query: SHARED }], ['recall', { query: SHARED }], ['search', { query: SHARED }],
        ['assemble_evidence', { hits: [{ source_id: 'default', slug: SPLIT, chunk_id: hit!.chunk_id }, { source_id: 'default', slug: PUBLIC, chunk_id: 0 }] }]] as const) {
        const r = await remote(name, params);
        const text = JSON.stringify(r.body);
        // The trusted local caller reads the split citation on every surface, so each remote answer is a real check.
        const local = JSON.stringify((await brain.call(name, params)).body).includes(SECRET);
        seen[name] = { local, isError: r.isError, secret: text.includes(SECRET), pub: name === 'get_chunks' || text.includes(PUBLIC) };
        want[name] = { local: true, isError: false, secret: false, pub: true };
      }
      expect(seen).toEqual(want);
    }, 600_000);

    test("body:'none' answers a segmented page with a whole hidden citation, without its tail digest", async () => {
      const none = await remote('get_page', { slug: WHOLE, body: 'none' });
      expect({ isError: none.isError, error: none.body.error, tail: none.body.size?.tail_sha256, bytes: typeof none.body.size?.total_bytes })
        .toEqual({ isError: false, error: undefined, tail: undefined, bytes: 'number' });
      expect(denied(await remote('get_page', { slug: WHOLE, body: 'window', lines: { from: 1, count: 5 } }))).toEqual(DENIED);
      expect((await remote('get_page', { slug: WHOLE, body: 'full' })).isError).toBe(true);
    }, 600_000);

    test('an as_of read of an older segmented edition checks that edition: clean answers, hidden refuses', async () => {
      await brain.seed(EDITION, fm('Edition', "valid_from: '2026-01-01'\n") + `zqeditionone ${filler('refunds')}\n`);
      await brain.seed(EDITION, fm('Edition', "valid_from: '2026-06-01'\n") + `zqeditiontwo ${filler('returns')}\n`);
      await brain.seed(HIDDEN_EDITION, fm('Hidden edition', "valid_from: '2026-01-01'\n") + `${filler('refunds')}\n- **2025-06-18** | ${CITED} — zqeditionsecret\n`);
      await brain.seed(HIDDEN_EDITION, fm('Hidden edition', "valid_from: '2026-06-01'\n") + `${filler('returns')}\n`);
      for (const slug of [EDITION, HIDDEN_EDITION]) expect((await brain.body(slug)).storage).toBe('segmented');
      const clean = await remote('get_page', { slug: EDITION, as_of: '2026-03-01' });
      // The trusted local read of the same edition names the verdict a remote reader must match (never edition_pruned).
      const why = (await brain.call('get_page', { slug: EDITION, as_of: '2026-03-01' })).body.valid_time?.why;
      expect(why).not.toBe('edition_pruned');
      const hidden = await remote('get_page', { slug: HIDDEN_EDITION, as_of: '2026-03-01' });
      expect({
        clean: { isError: clean.isError, current: clean.body.valid_time?.chosen_is_current, why: clean.body.valid_time?.why, text: clean.body.window?.text?.includes('zqeditionone') },
        hidden: { ...denied(hidden), secret: JSON.stringify(hidden.body).includes('zqeditionsecret') },
      }).toEqual({ clean: { isError: false, current: false, why, text: true }, hidden: { ...DENIED, secret: false } });
      // The current, clean edition of the same page still answers.
      expect((await remote('get_page', { slug: HIDDEN_EDITION, as_of: '2026-07-01' })).body.window?.text).toContain('returns');
    }, 600_000);
  });
}
