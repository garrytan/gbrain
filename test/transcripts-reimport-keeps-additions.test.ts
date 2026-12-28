/**
 * #13821: importing the same chat export again deleted what someone had written on its page: a note, a dated timeline
 * entry. Read back as a saved turn, a note under a message became the message's words. Both now stay and nobody is made to
 * say them: the note stands above the chat, the entry in the timeline. The conversation archive did the same to a day that
 * went on. Synthetic chats only. PGLite, and Postgres with DATABASE_URL; with and without a writer claim.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { fenceLibraryExcerpt } from '../src/core/libraries/envelope.ts';
import { operationsByName } from '../src/core/operations.ts';
import { materializedPage } from '../src/core/persistence/segmented-apply.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled, type ArchiveChannel } from '../src/core/transcripts/archive.ts';
import { buildAcceptedLedgerEntry, writeArchiveLedger } from '../src/core/transcripts/archive-pending.ts';
import { runTranscriptsIngest, submitTranscriptPart } from '../src/core/transcripts/ingest.ts';
import { redactSession, renderSessionParts } from '../src/core/transcripts/render.ts';
import { keepAddedText } from '../src/core/transcripts/saved-page.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const base = mkdtempSync(join(tmpdir(), 'gbrain-additions-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const chatDir = join(base, 'codex');
mkdirSync(chatDir, { recursive: true });
const file = join(chatDir, 'rollout-2026-12-08T11-00-00-019a0000-0000-7000-8000-000000013821.jsonl');

const at = (minute: number) => `2026-12-08T11:${String(minute).padStart(2, '0')}:00.000Z`;
type Said = readonly [minute: number, role: 'user' | 'assistant', text: string];
const FIRST: Said[] = [[0, 'user', 'What can I still sow in August?'], [1, 'assistant', 'Lettuce and spinach.\n\nBoth like shade.'], [2, 'user', 'And in pots?'], [3, 'assistant', 'Radishes.']];
const MORE: Said[] = [...FIRST, [10, 'user', 'How deep?'], [11, 'assistant', 'One centimeter.']];
const NOTE = 'My own note: ask Alice about the lettuce.';
const SUMMARY = 'Bought the seeds';

function write(turns: readonly Said[], startedAt = at(0)) {
  writeFileSync(file, [
    { timestamp: startedAt, type: 'session_meta', payload: { id: '019a0000-0000-7000-8000-000000013821', timestamp: startedAt, cwd: '/w', originator: 'codex_cli_rs', cli_version: '1', source: 'cli' } },
    ...turns.map(([minute, role, text]) => (role === 'user' ? { timestamp: at(minute), type: 'event_msg', payload: { type: 'user_message', message: text } }
      : { timestamp: at(minute), type: 'response_item', payload: { type: 'message', role, content: [{ type: 'output_text', text }] } })),
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
}

for (const backend of testBackends()) for (const managed of [false, true]) describe(`[${backend}] ${managed ? 'a writer-claimed' : 'an unclaimed'} brain`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); }, 120_000);
  beforeEach(async () => {
    await stopPersistenceConsumer(engine);
    await disposePersistenceConsumer(engine);
    if (engine instanceof PGLiteEngine) await resetPgliteState(engine);
    else {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await truncateCascade(engine, ['sources', 'op_checkpoints']);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.%' OR key LIKE 'pages.%'");
    }
    home = mkdtempSync(join(tmpdir(), 'gbrain-additions-home-'));
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`);
    if (managed) await withEnv({ GBRAIN_HOME: home }, () => registerLocalWriter(engine, 'cli'));
    return () => rmSync(home, { recursive: true, force: true });
  });

  const local = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const context = (source: string) => makeContext(engine, { source, dry_run: false });
  const ingest = (turns: readonly Said[], startedAt?: string) => { write(turns, startedAt); return ingestFile(); };
  const ingestFile = () => local(async () => {
    const { pages, sessionsErrored } = await runTranscriptsIngest(engine, { paths: [file], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt', ...(managed ? { context: await context('default') } : {}) });
    expect(sessionsErrored).toBe(0);
    return pages;
  });
  const archive = (hour: number, turns: readonly Said[], channel?: ArchiveChannel) => local(() => runTranscriptArchive(engine, {
    mode: 'run', now: new Date(`2026-12-08T${hour}:00:00Z`), makeContext: context,
    readers: [staticReader('codex', [conversation('codex', 'thread-13821', turns.map(([minute, role, text]): Turn => [role, at(minute), text]), channel)])],
  }));
  const page = async (source: string) => {
    const [row] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = $1 AND type = 'conversation' AND deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%'", [source]);
    const { compiled_truth: text, timeline } = await materializedPage(engine, (await engine.getPage(row!.slug, { sourceId: source }))!);
    return { slug: row!.slug, text: text ?? '', timeline: timeline ?? '' };
  };
  const call = (source: string, name: string, params: Record<string, unknown>) => local(async () => operationsByName[name]!.handler(await context(source), { source_id: source, ...params }));
  const annotate = async (source: string, text = NOTE) => {
    const { slug } = await page(source);
    await call(source, 'append_page', { slug, text: `\n${text}`, region: 'truth', request_id: randomUUID() });
    await call(source, 'add_timeline_entry', { slug, date: '2026-12-09', summary: SUMMARY });
    const now = await page(source);
    expect([now.text.includes(text), now.timeline.includes(SUMMARY)]).toEqual([true, true]);
  };
  /** The page holds the note and the entry once, above the chat and in the timeline, and the chat says exactly `turns`. */
  const holds = async (source: string, turns: readonly Said[], notes = [NOTE]) => {
    const { text, timeline } = await page(source);
    const [above, ...said] = text.split(/^\*\*(?:User|Assistant)\*\* \([^)]*\): /m).map(part => part.trim());
    expect({ above, said }).toEqual({ above: notes.join('\n\n'), said: turns.map(turn => turn[2]) });
    expect(timeline.split(SUMMARY).length - 1).toBe(1);
  };

  test('the same export again keeps a note and a dated entry, and a third time changes nothing', async () => {
    await ingest(FIRST);
    await annotate('default');
    expect(await ingest(FIRST)).toMatchObject({ imported: 1, errored: 0 });
    await holds('default', FIRST);
    const settled = await page('default');
    expect(await ingest(FIRST)).toMatchObject({ imported: 0, skipped: 1 });
    expect(await page('default')).toEqual(settled);
  }, 180_000);

  test('a longer export keeps them too, and a second note joins the first', async () => {
    await ingest(FIRST);
    await annotate('default');
    await ingest(MORE);
    await holds('default', MORE);
    await call('default', 'append_page', { slug: (await page('default')).slug, text: '\nA second note.', region: 'truth', request_id: randomUUID() });
    await ingest([...MORE, [20, 'user', 'Thanks.']]);
    await holds('default', [...MORE, [20, 'user', 'Thanks.']], [NOTE, 'A second note.']);
  }, 180_000);

  test('a note under a message that the chat file no longer holds is not made part of the message', async () => {
    await ingest(FIRST);
    await annotate('default');
    const shorter = MORE.slice(4);
    await ingest(shorter);
    await holds('default', MORE);
    await ingest(shorter);
    await holds('default', MORE);
  }, 180_000);

  test('a chat over 1 MiB keeps them', async () => {
    const long: Said[] = Array.from({ length: 30 }, (_, i): Said => [i, i % 2 ? 'assistant' : 'user', `Part ${i}. ${`word${i} `.repeat(7_000)}`.trim()]);
    await ingest(long);
    await annotate('default');
    await ingest([...long, [40, 'user', 'And then?']]);
    await holds('default', [...long, [40, 'user', 'And then?']]);
  }, 180_000);

  test('the conversation archive keeps them on a day that goes on, also when the chat was shortened', async () => {
    expect(await archive(12, FIRST)).toMatchObject({ written: 1, errors: [] });
    await annotate('conversations');
    expect(await archive(13, FIRST)).toMatchObject({ written: 0, errors: [] });
    expect(await archive(14, MORE)).toMatchObject({ written: 1, errors: [] });
    await holds('conversations', MORE);
    const last: Said[] = [[20, 'user', 'Thanks.']];
    expect(await archive(15, [...MORE.slice(4), ...last])).toMatchObject({ written: 1, errors: [] });
    await holds('conversations', [...MORE, ...last]);
    expect(await archive(16, [...MORE.slice(4), ...last])).toMatchObject({ written: 0, errors: [] });
  }, 180_000);

  test('a tag and a link set on the page stay on both kinds of page', async () => {
    for (const source of ['default', 'conversations']) {
      await (source === 'default' ? ingest(FIRST) : archive(12, FIRST));
      const { slug } = await page(source);
      await call(source, 'put_page', { slug: 'plants/lettuce', content: '---\ntype: note\ntitle: Lettuce\n---\nGreen.', request_id: randomUUID() });
      await call(source, 'add_tag', { slug, tag: 'garden' });
      await call(source, 'add_link', { from: slug, to: 'plants/lettuce', link_type: 'related_to', context: 'sown in August' });
      await (source === 'default' ? ingest(MORE) : archive(14, MORE));
      expect((await page(source)).text).toContain('How deep?');
      expect(await engine.getTags(slug, { sourceId: source })).toEqual(['garden']);
      expect((await engine.getLinks(slug, { sourceId: source })).map(link => [link.to_slug, link.link_type])).toEqual([['plants/lettuce', 'related_to']]);
    }
  }, 180_000);

  test('a note on every page of a chat split over several stays, also when the pages are then cut elsewhere', async () => {
    const long: Said[] = Array.from({ length: 30 }, (_, i): Said => [i, i % 2 ? 'assistant' : 'user', `Part ${i}. ${`word${i} `.repeat(9_000)}`.trim()]);
    const parts = async () => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'default' AND type = 'conversation' AND deleted_at IS NULL ORDER BY slug")).map(row => row.slug);
    const text = async (slug: string) => (await materializedPage(engine, (await engine.getPage(slug, { sourceId: 'default' }))!)).compiled_truth ?? '';
    await engine.setConfig('pages.max_bytes', '1048576');
    await ingest(long);
    const before = await parts();
    expect(before.length).toBeGreaterThan(1);
    for (const [i, slug] of before.entries()) await call('default', 'append_page', { slug, text: `\nNote ${i}.`, region: 'truth', request_id: randomUUID() });
    await ingest([...long, [40, 'user', 'And then?']]);
    const pages = await Promise.all((await parts()).map(text));
    const above = pages.map(body => body.split(/^\*\*(?:User|Assistant)\*\* \(/m)[0]!.trim());
    expect(above.filter(Boolean).sort()).toEqual(before.map((_, i) => `Note ${i}.`).sort());
    expect(pages.join('\n').match(/^Note \d+\.$/gm)).toHaveLength(before.length);
    for (let i = 0; i < long.length; i++) expect(pages.some(body => body.includes(`: Part ${i}. word${i} `))).toBe(true);
  }, 180_000);

  test('a note on the second page of a split chat goes along when the first was deleted and the chat gets a new name', async () => {
    const long: Said[] = Array.from({ length: 30 }, (_, i): Said => [i, i % 2 ? 'assistant' : 'user', `Part ${i}. ${`word${i} `.repeat(9_000)}`.trim()]);
    await engine.setConfig('pages.max_bytes', '1048576');
    await ingest(long);
    const [first] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'default' AND type = 'conversation' ORDER BY slug LIMIT 1");
    await call('default', 'append_page', { slug: `${first!.slug}-p2`, text: `\n${NOTE}`, region: 'truth', request_id: randomUUID() });
    const revision = (await engine.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM pages WHERE slug = $1', [first!.slug]))[0]!.revision;
    await call('default', 'delete_page', { slug: first!.slug, expected_revision: revision, request_id: randomUUID() });
    await ingest(long, '2026-12-07T11:00:00.000Z');
    const renamed = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'default' AND type = 'conversation' AND deleted_at IS NULL AND slug LIKE '%2026-12-07%'");
    const bodies = await Promise.all(renamed.map(async ({ slug }) => (await materializedPage(engine, (await engine.getPage(slug, { sourceId: 'default' }))!)).compiled_truth ?? ''));
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies.filter(body => body.includes(NOTE))).toHaveLength(1);
  }, 180_000);

  test('a note written while an import runs is not overwritten on a brain with a writer', async () => {
    if (!managed) return;
    await ingest(FIRST);
    const { slug } = await page('default');
    const parts = renderSessionParts(redactSession({ meta: { harness: 'codex', sessionId: '019a0000-0000-7000-8000-000000013821', startedAt: at(0) },
      messages: MORE.map(([minute, role, text]) => ({ role, timestamp: at(minute), text })) }, { patterns: [] }), { sourcePath: file, layout: 'single' }).parts;
    await keepAddedText(engine, 'default', slug, parts);
    await call('default', 'append_page', { slug, text: `\n${NOTE}`, region: 'truth', request_id: randomUUID() });
    await expect(local(async () => submitTranscriptPart(await context('default'), engine, 'default', { ...parts[0]!, slug }, { source_kind: 'transcript:codex', source_uri: file, ingested_via: 'cli:transcripts-ingest' }))).rejects.toMatchObject({ code: 'revision_conflict' });
    expect((await page('default')).text).toContain(NOTE);
  }, 180_000);

  test('a reply that grew between two runs stays whole when someone wrote under it and the chat was shortened', async () => {
    const start: Said[] = [[0, 'user', 'Check the build pipeline.'], [1, 'assistant', 'I am checking the logs now.']];
    const grown: Said[] = [start[0]!, [1, 'assistant', 'I am checking the logs now.\nAll tests passed.'], [2, 'user', 'Great.'], [3, 'assistant', 'Ready for the release.']];
    const after: Said[] = [grown[3]!, [10, 'user', 'What is next?']];
    await ingest(start);
    await ingest(grown);
    await annotate('default');
    await ingest(after);
    await holds('default', [...grown, after[1]!]);
    await archive(12, start);
    await archive(13, grown);
    await annotate('conversations');
    expect(await archive(14, after)).toMatchObject({ written: 1, errors: [] });
    await holds('conversations', [...grown, after[1]!]);
  }, 180_000);

  const GROUP: ArchiveChannel = { chatType: 'group', verified: true };
  const dayPages = async () => {
    const rows = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'conversations' AND type = 'conversation' AND deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%' ORDER BY slug");
    return Promise.all(rows.map(async ({ slug }) => ({ slug, text: (await materializedPage(engine, (await engine.getPage(slug, { sourceId: 'conversations' }))!)).compiled_truth ?? '' })));
  };
  /** The run meets an error where it writes or deletes one of these pages. */
  const failing = async (which: (slug: string) => boolean, run: () => Promise<{ days: Array<{ status: string }> }>) => {
    const { readPageSnapshot, deletePages } = engine;
    const check = (slug: string) => { if (which(slug)) throw new Error(`simulated failure at ${slug}`); };
    // Called with `this`: inside a transaction that is another engine.
    engine.readPageSnapshot = async function (this: BrainEngine, slug, opts) { if (/submitTranscriptPart|deleteStaleTranscriptPart/.test(new Error().stack ?? '')) check(slug); return readPageSnapshot.call(this, slug, opts); };
    engine.deletePages = async function (this: BrainEngine, slugs, opts) { slugs.forEach(check); return deletePages.call(this, slugs, opts); };
    try { expect((await run()).days.map(day => day.status)).toEqual(['error']); } finally { Object.assign(engine, { readPageSnapshot, deletePages }); }
  };

  test('a day that got a new name while its old page could not be deleted keeps the turns and notes of both, once', async () => {
    await archive(12, FIRST);
    await annotate('conversations');
    const old = (await page('conversations')).slug;
    const added: Said[] = [[20, 'user', 'Only the new page got this.'], [21, 'assistant', 'And this, after the tool shortened its file.']];
    await failing(slug => slug === old, () => archive(13, [...FIRST, added[0]!], GROUP));
    const renamed = (await dayPages()).map(p => p.slug).find(slug => slug !== old)!;
    expect(renamed).toBeDefined();
    await call('conversations', 'append_page', { slug: old, text: '\nWritten on the old page.', region: 'truth', request_id: randomUUID() });
    await call('conversations', 'append_page', { slug: renamed, text: '\nWritten on the new page.', region: 'truth', request_id: randomUUID() });
    expect(await archive(14, [added[1]!], GROUP)).toMatchObject({ written: 1, errors: [] });
    expect((await dayPages()).map(p => p.slug)).toEqual([renamed]);
    const { text, timeline } = await page('conversations');
    const [above, ...said] = text.split(/^\*\*(?:User|Assistant)\*\* \([^)]*\): /m).map(part => part.trim());
    expect(said).toEqual([...FIRST, ...added].map(turn => turn[2]));
    for (const note of [NOTE, 'Written on the old page.', 'Written on the new page.']) expect(above!.split(note)).toHaveLength(2);
    expect(timeline.split(SUMMARY)).toHaveLength(2);
    expect((await archive(15, [added[1]!], GROUP)).days.map(day => day.status)).toEqual(['kept']);
  }, 180_000);

  // Without a writer a page's own write cannot be stopped from here.
  test.if(managed)('a long day of which only the first page got the new name loses nothing, also when that happens twice', async () => {
    await engine.setConfig('pages.max_bytes', '32768');
    const long: Said[] = Array.from({ length: 50 }, (_, i): Said => [i, i % 2 ? 'assistant' : 'user', `Turn ${i} ${'word '.repeat(300)}end`]);
    await archive(12, long);
    const old = await dayPages();
    expect(old.length).toBeGreaterThan(2);
    await call('conversations', 'append_page', { slug: old[2]!.slug, text: `\n${NOTE}`, region: 'truth', request_id: randomUUID() });
    const more = (n: number): Said => [50 + n, 'user', `New ${n} after the tool shortened its file.`];
    const second = (slug: string) => !old.some(p => p.slug === slug) && slug.endsWith('-p2');
    await failing(second, () => archive(13, [...long, more(0)], GROUP));
    await failing(second, () => archive(14, [...long.slice(45), more(1)], GROUP));
    expect(await archive(15, [more(1), more(2)], GROUP)).toMatchObject({ written: 1, errors: [] });
    const now = await dayPages();
    expect(now.some(p => old.some(o => o.slug === p.slug))).toBe(false);
    const text = now.map(p => p.text).join('\n\n');
    for (const [, , words] of [...long, more(1), more(2)]) expect(text).toContain(words);
    expect(text.split(NOTE)).toHaveLength(2);
  }, 180_000);

  const ledgerRow = async () => (await readArchiveLedger(engine, 'conversations'))[0]!;
  const LOST: Said = [20, 'user', 'Said before the tool shortened its file.'];
  const NEXT: Said = [30, 'user', 'What comes after?'];
  /** The day was saved with one message more, but its row in the ledger still waits for that write. */
  const savedButWaiting = async (requests: string[], channel?: ArchiveChannel) => {
    await archive(12, FIRST);
    const before = await ledgerRow();
    await archive(13, [...FIRST, LOST], channel);
    await annotate('conversations');
    await writeArchiveLedger(engine, buildAcceptedLedgerEntry(await ledgerRow(), requests, before, undefined));
    return before;
  };
  const nothingLost = async (...later: Said[]) => {
    expect(await dayPages()).toHaveLength(1);
    await holds('conversations', [...FIRST, LOST, NEXT, ...later]);
  };

  for (const [name, channel] of [['', undefined], [' under a new name', GROUP]] as const) test(`a write that went through${name} although its record is gone loses no turn and no note later`, async () => {
    await savedButWaiting([randomUUID()], channel);
    expect((await archive(14, FIRST, channel)).days.map(day => day.status)).toEqual(['kept']);
    expect(await archive(15, [...FIRST, NEXT], channel)).toMatchObject({ written: 1, errors: [] });
    await nothingLost();
    expect((await ledgerRow()).pending).toBeUndefined();
  }, 180_000);

  test('the same when the next write fails first, or the day has its old name again in between', async () => {
    const before = await savedButWaiting([randomUUID()], GROUP);
    const { slug } = await page('conversations');
    expect(slug).not.toBe(before.slug!);
    if (managed) await failing(() => true, () => archive(14, [...FIRST, NEXT], GROUP));
    expect(await archive(15, [...FIRST, NEXT])).toMatchObject({ written: 1, errors: [] });
    expect((await page('conversations')).slug).toBe(before.slug!);
    await nothingLost();
    const last: Said = [40, 'user', 'Good night.'];
    expect(await archive(16, [...FIRST, NEXT, last], GROUP)).toMatchObject({ written: 1, errors: [] });
    expect((await page('conversations')).slug).toBe(slug);
    await nothingLost(last);
  }, 180_000);

  test('a refused write to a third name does not hide what only the second one has', async () => {
    const refused = randomUUID();
    await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
      VALUES ('local_cli', 'synthetic', $1, 'put_page', 'conversations', $2, 'synthetic', 'd', '{}'::jsonb, 0, 0, 'failed')`, [refused, randomUUID()]);
    const before = await savedButWaiting([refused], GROUP);
    const { slug: second } = await page('conversations');
    const row = await ledgerRow();
    await writeArchiveLedger(engine, { ...row, pending: { ...row.pending!, slug: before.slug!.replace(/[^/]+$/, 'room-00000000-00000000'), stale_slugs: [before.slug!, second] } });
    expect(await archive(14, [...FIRST, NEXT], { chatType: 'room', verified: true })).toMatchObject({ written: 1, errors: [] });
    expect((await page('conversations')).slug).toContain('/room-');
    await nothingLost();
  }, 180_000);

  test('a note under the last message of a chat over 1 MiB is no one\'s words after the chat was shortened', async () => {
    const long: Said[] = Array.from({ length: 30 }, (_, i): Said => [i, i % 2 ? 'assistant' : 'user', `Part ${i}. ${`word${i} `.repeat(7_000)}`.trim()]);
    const after: Said[] = [...long.slice(0, 29), [40, 'user', 'And then?']];
    await ingest(long);
    await annotate('default');
    await ingest(after);
    await holds('default', [...long, after[29]!]);
  }, 180_000);

  test('on a page of an older version nothing is lost, also when the chat was shortened before the first import', async () => {
    await ingest(FIRST);
    await annotate('default');
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.~own.%'");
    await ingest(MORE.slice(4));
    const { text, timeline } = await page('default');
    for (const words of [...MORE.map(turn => turn[2]), NOTE]) expect(text.split(words)).toHaveLength(2);
    expect(timeline).toContain(SUMMARY);
  }, 180_000);

  for (const [what, reply] of [['', 'Radishes.'], [', one with a secret too', 'DB_PASSWORD=hunter2horse9staple is the one.']] as const) test(`a note under a reply an older version saved in full stays a note when the reply is left out now${what}`, async () => {
    const turns: Said[] = [...FIRST.slice(0, 3), [3, 'assistant', reply]];
    await ingest(turns);
    const shown = what ? [...turns.slice(0, 3), [3, 'assistant', (await page('default')).text.match(/DB_PASSWORD=<REDACTED:[^>]+> is the one\./)![0]] as Said] : turns;
    await annotate('default');
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.~own.%'");
    const excerpt = fenceLibraryExcerpt({ librarySlug: 'lib-a', citationId: 'cit:v1:lib-a:0123456789abcdef:doc:p1#raw_bytes=0-9;slice=0123456789abcdef', text: 'Synthetic report of tents.' });
    const read = [{ type: 'function_call', name: 'mcp__gbrain__query', call_id: 'c', arguments: '{}' }, { type: 'function_call_output', call_id: 'c', output: JSON.stringify({ content: [{ type: 'text', text: excerpt }] }) }];
    const [head, question, ...rows] = readFileSync(file, 'utf8').trim().split('\n');
    writeFileSync(file, [head, question, ...read.map(payload => JSON.stringify({ timestamp: at(0), type: 'response_item', payload })), ...rows].join('\n') + '\n');
    for (let run = 0; run < 2; run++) {
      await ingestFile();
      await holds('default', shown);
    }
  }, 180_000);

  for (const [what, short] of [['', 'Yes.'], [' with a secret', 'DB_PASSWORD=hunter2horse9staple is the one.']] as const) test(`a longer reply${what} stays whole when a left-out reply of the same minute begins it`, async () => {
    const long = `${short}\nDo not deploy until Friday.`;
    const excerpt = fenceLibraryExcerpt({ librarySlug: 'lib-a', citationId: 'cit:v1:lib-a:0123456789abcdef:doc:p1#raw_bytes=0-9;slice=0123456789abcdef', text: 'Synthetic report of tents.' });
    const read = [{ type: 'function_call', name: 'mcp__gbrain__query', call_id: 'c', arguments: '{}' }, { type: 'function_call_output', call_id: 'c', output: JSON.stringify({ content: [{ type: 'text', text: excerpt }] }) }];
    const [first, second, asked, answered, next]: Said[] = [[0, 'user', 'Should we deploy?'], [1, 'assistant', long], [1, 'user', 'Confirmed?'], [1, 'assistant', short], [10, 'user', 'Next step?']];
    /** `before`, then a library lookup, then `after`. */
    const chat = (before: Said[], after: Said[]) => {
      write([...before, ...after]);
      const rows = readFileSync(file, 'utf8').trim().split('\n');
      rows.splice(1 + before.length, 0, ...read.map(payload => JSON.stringify({ timestamp: at(1), type: 'response_item', payload })));
      writeFileSync(file, rows.join('\n') + '\n');
      return ingestFile();
    };
    await chat([first!, second!, asked!], [answered!]);
    await annotate('default');
    const shown = (await page('default')).text;
    expect(shown).toContain('Do not deploy until Friday.');
    for (const before of [[first!, second!, asked!], [second!, asked!], [asked!]]) {
      await chat(before, [answered!, next!]);
      const { text } = await page('default');
      expect(text.split('Do not deploy until Friday.')).toHaveLength(2);
      expect(text.match(/^\*\*(?:User|Assistant)\*\* /gm)).toHaveLength(5);
      expect(text.slice(0, text.indexOf('**User**')).trim()).toBe(NOTE);
    }
  }, 180_000);

  for (const created of [true, false]) for (const from of [0, 1]) test(`a note under the last reply of a Grok chat an older version imported stays a note when the chat goes on${created ? '' : ', without a start time'}${from ? ', its first message gone' : ''}`, async () => {
    const id = '01a2b3c4-1111-7222-8333-444455556666';
    const dir = join(home, 'grok', '%2Fw', id);
    mkdirSync(dir, { recursive: true });
    const grok = (turns: readonly Said[], active: number) => {
      const log = join(dir, 'chat_history.jsonl');
      writeFileSync(log, [{ type: 'system', content: 'You are Grok.' }, ...turns.map(([, role, text]) => (role === 'user' ? { type: 'user', content: [{ type: 'text', text }] } : { type: 'assistant', content: text }))].map(row => JSON.stringify(row)).join('\n') + '\n');
      writeFileSync(join(dir, 'summary.json'), JSON.stringify({ info: { id, cwd: '/w' }, ...(created ? { created_at: at(0) } : {}), last_active_at: at(active) }));
      return local(async () => {
        const { sessionsErrored } = await runTranscriptsIngest(engine, { paths: [log], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt', ...(managed ? { context: await context('default') } : {}) });
        expect(sessionsErrored).toBe(0);
      });
    };
    await grok(FIRST, 10);
    await annotate('default');
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.~own.%'");
    for (const active of [30, 40]) {
      await grok(MORE.slice(from), active);
      await holds('default', MORE);
    }
  }, 180_000);

  test('what gbrain records of a page holds none of its words', async () => {
    await ingest(FIRST);
    const rows = await engine.executeRaw<{ value: string }>("SELECT value FROM config WHERE key LIKE 'transcripts.archive.ledger.~own.%'");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.value).toMatch(/^\{("[0-9a-f]{10}":\["\d+\.[0-9a-f]{10}"\],?)+\}$/);
  }, 180_000);
});
