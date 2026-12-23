/**
 * #13413 and #13415: the archive keeps what was said in OpenClaw. Long messages arrive whole, what was said before a
 * reset is read too, text OpenClaw does not return makes the run fail out loud, days an earlier release archived
 * without that text are fetched again once, and nothing a person deleted or edited away comes back.
 *
 * The Gateway is test/helpers/openclaw-gateway-sim.ts. Each case runs on PGLite and, with DATABASE_URL, on Postgres,
 * writing to the database directly and through the write coordinator. Every value is synthetic.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { cancelWriteRequest } from '../src/core/persistence/control.ts';
import { readLocalWriter, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { ARCHIVE_BACKFILL_CAP_KEY, ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled, type ArchiveReader, type ArchiveRunOpts } from '../src/core/transcripts/archive.ts';
import { ARCHIVE_BACKFILL_STATE_KEY, ARCHIVE_MAINTENANCE_FLOOR_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { openclawGatewayReader } from '../src/core/transcripts/openclaw-gateway.ts';
import { readArchiveReads } from '../src/core/transcripts/archive-reads.ts';
import { thisMachine } from '../src/core/transcripts/archive-day-pages.ts';
import { readEarlierStretches } from '../src/core/transcripts/openclaw-full-text.ts';
import { fenceLibraryExcerpt } from '../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD } from '../src/core/libraries/session-mark.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { OpenClawSim, type SimSession } from './helpers/openclaw-gateway-sim.ts';
import { isolatedPersistencePostgres, persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { waitFor } from './helpers/wait-for.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(120_000);

const NOW = new Date('2026-11-10T23:00:00Z');
const words = (n: number, tag: string) => Array.from({ length: n }, (_, i) => tag + i).join(' ');
const LONG = words(3_000, 'long');
const HUGE = words(40_000, 'huge');
const EXCERPT = fenceLibraryExcerpt({
  librarySlug: 'sf-call-1906',
  citationId: 'cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef',
  text: 'Synthetic report of tents in the park.',
});

/** What a release before this fix read: chat.history as it comes, cut texts and nothing from before a reset. */
function oldReader(sim: OpenClawSim): ArchiveReader {
  return staticReader('openclaw', () => sim.sessions.map(s => conversation('openclaw', s.sessionId, oldTurns(sim, s), { chatType: 'direct', verified: true })));
}
function oldTurns(sim: OpenClawSim, s: SimSession): Turn[] {
  const last = s.rows.map(r => r.role).lastIndexOf('reset');
  return s.rows.slice(last + 1).filter(r => r.role !== 'reset').map((r): Turn => [r.role as 'user' | 'assistant', new Date(r.at).toISOString(),
    Buffer.byteLength(r.text) > 128 * 1024 ? '[chat.history omitted: message too large]' : r.text.length > 8000 ? r.text.slice(0, 8000) + '\n...(truncated)...' : r.text]);
}
const newReader = (sim: OpenClawSim) => openclawGatewayReader({ transport: sim }) as unknown as ArchiveReader;

for (const backend of testBackends()) for (const mode of ['database', 'coordinator'] as const) describe(`openclaw full text (${backend}, ${mode})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void> = async () => {};
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  let dir: string;
  let sim: OpenClawSim;

  beforeAll(async () => {
    if (backend === 'postgres') template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    else { const pg = new PGLiteEngine(); await pg.connect({}); await pg.initSchema(); engine = pg; }
  });
  afterAll(async () => { if (template) await template.dispose(); else { await disposePersistenceConsumer(engine); await engine.disconnect(); } });
  beforeEach(async () => {
    if (template) ({ engine, close } = await template.clone());
    else { await disposePersistenceConsumer(engine); await resetPgliteState(engine as PGLiteEngine); }
    dir = mkdtempSync(join(tmpdir(), 'gb-openclaw-text-'));
    sim = new OpenClawSim();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    if (mode === 'coordinator') {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      await withEnv({ GBRAIN_HOME: dir }, () => registerLocalWriter(engine, 'cli'));
    }
  });
  afterEach(async () => {
    if (template) { await disposePersistenceConsumer(engine); await close(); }
    rmSync(dir, { recursive: true, force: true });
  });

  const env = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_WRITE_WAIT_MS: '30000' }, fn);
  const archive = async (reader: ArchiveReader | ArchiveReader[] = newReader(sim), extra: Partial<ArchiveRunOpts> = {}) => {
    const result = await env(() => runTranscriptArchive(engine, { mode: 'run', readers: [reader].flat(), now: NOW, makeContext: source => makeContext(engine, { source, dry_run: false }), ...extra }));
    expect(result.write_mode).toBe(mode);
    return result;
  };
  const dayPages = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/openclaw/'));
  const text = async (day = '2026-11-10') => (await dayPages()).filter(p => p.slug.includes('/' + day + '/')).map(p => p.body).join('\n\n');
  const count = (body: string, needle: string) => body.split(needle).length - 1;
  /** A person or another agent acting through MCP: never trusted, never the archive. */
  const remote = async (op: string, params: Record<string, unknown>) => {
    const out = await env(() => dispatchToolCall(engine, op, { source_id: 'conversations', ...params }, { remote: true, sourceId: 'conversations' }));
    expect(out.isError ?? false, JSON.stringify(out.content)).toBe(false);
  };
  const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'conversations' }))!.revision;
  const remove = async (slug: string) => remote('delete_page', { slug, expected_revision: await revision(slug) });
  const edit = async (slug: string, change: (body: string) => string) => {
    const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'conversations' }))!;
    await remote('put_page', { slug, content: '---\ntype: conversation\ntitle: Edited\n---\n\n' + change(snapshot.page.compiled_truth), expected_revision: snapshot.revision });
  };

  test('a long message, one over 128 KiB, and a second run that changes nothing', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'short question');
    sim.say(s, '2026-11-10T08:01:00Z', 'assistant', LONG);
    sim.say(s, '2026-11-10T08:02:00Z', 'user', HUGE);
    const first = await archive();
    expect(first.errors).toEqual([]);
    const body = await text();
    for (const whole of ['short question', LONG, HUGE]) expect(count(body, whole)).toBe(1);
    expect(body).not.toContain('truncated');
    const again = await archive();
    expect([again.written, again.unchanged, again.errors.length]).toEqual([0, 1, 0]);
  });

  test('replies after text from a reference library stay out, before a reset too, and the next conversation is kept', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'what did the paper say');
    sim.say(s, '2026-11-10T08:00:10Z', 'assistant', 'let me look that up');
    sim.tool(s, '2026-11-10T08:00:20Z', 'gbrain__query', EXCERPT);
    sim.say(s, '2026-11-10T08:01:00Z', 'assistant', 'people slept in tents ' + LONG);
    sim.unreadable.add(sim.say(s, '2026-11-10T08:02:00Z', 'assistant', 'more about the tents ' + HUGE));
    sim.say(s, '2026-11-10T08:03:00Z', 'user', 'thank you for the paper');
    sim.say(s, '2026-11-10T08:04:00Z', 'reset');
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'now the garden');
    sim.say(s, '2026-11-10T09:01:00Z', 'assistant', 'the garden needs water');
    expect((await archive()).errors).toEqual([]);
    const body = await text();
    for (const kept of ['what did the paper say', 'let me look that up', 'thank you for the paper', 'now the garden', 'the garden needs water']) expect(count(body, kept)).toBe(1);
    expect(count(body, LIBRARY_REPLY_WITHHELD)).toBe(2);
    expect(body).not.toMatch(/tents|long17|huge17/);
    const again = await archive();
    expect([again.written, again.unchanged, again.errors.length]).toEqual([0, 1, 0]);
    sim.say(s, '2026-11-10T10:00:00Z', 'user', 'one more thing');
    expect((await archive()).errors).toEqual([]);
    expect(count(await text(), 'one more thing')).toBe(1);
  });

  test('a reply that followed library text does not come back when OpenClaw later returns only the end of its conversation', async () => {
    const s = sim.session();
    sim.window = 6;
    sim.tool(s, '2026-11-10T08:00:00Z', 'gbrain__query', EXCERPT);
    const asked = ['first', 'second', 'third', 'fourth'].map((n, i) => sim.say(s, `2026-11-10T08:0${i + 1}:00Z`, 'user', n + ' question'));
    sim.say(s, '2026-11-10T08:06:00Z', 'assistant', 'people slept in tents');
    expect((await archive()).errors).toEqual([]);
    const [page] = await dayPages();
    expect(page!.body).toContain(LIBRARY_REPLY_WITHHELD);
    await edit(page!.slug, body => body.replace(LIBRARY_REPLY_WITHHELD, 'my own note'));
    sim.say(s, '2026-11-10T09:00:00Z', 'reset');
    sim.say(s, '2026-11-10T09:01:00Z', 'user', 'now the garden');
    sim.unreadable.add(asked[0]!);
    const partly = await archive();
    expect(partly.errors.map(e => [e.code, e.retry])).toEqual([['archive_messages_unread', true]]);
    expect(partly.errors[0]!.message).toContain('start of a conversation');
    for (const again of [false, true]) {
      if (again) { sim.unreadable.clear(); expect((await archive()).errors).toEqual([]); }
      const body = await text();
      expect(body).not.toContain('tents');
      for (const kept of ['my own note', 'fourth question', 'now the garden']) expect(count(body, kept)).toBe(1);
    }
  });

  test('a message OpenClaw never returns whole: its opening is kept, the run fails and names the day', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'short question');
    sim.unreadable.add(sim.say(s, '2026-11-10T08:01:00Z', 'assistant', HUGE));
    sim.unreadable.add(sim.say(s, '2026-11-10T08:02:00Z', 'user', 'second ' + HUGE));
    const result = await archive();
    expect(result.errors.map(e => [e.code, e.day]).sort()).toEqual([['archive_message_cut', '2026-11-10']]);
    expect(result.errors[0]!.message).toContain('2 messages');
    expect(await text()).toContain('short question');
    expect((await archive()).errors.length).toBe(1);
  });

  test('two resets in one day, one stretch said since the last run, and one from the day before', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-09T22:00:00Z', 'user', 'monday evening plan');
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'tuesday first plan');
    expect((await archive()).errors).toEqual([]);
    sim.say(s, '2026-11-10T09:00:00Z', 'assistant', 'said after the run ' + LONG);
    sim.say(s, '2026-11-10T09:01:00Z', 'reset');
    sim.say(s, '2026-11-10T10:00:00Z', 'user', 'second stretch about ferries');
    sim.say(s, '2026-11-10T10:01:00Z', 'assistant', 'the ferry leaves at noon');
    sim.say(s, '2026-11-10T10:02:00Z', 'reset');
    sim.say(s, '2026-11-10T11:00:00Z', 'user', 'third stretch about trams');
    const result = await archive();
    expect(result.errors).toEqual([]);
    const tuesday = await text();
    for (const said of ['tuesday first plan', LONG, 'second stretch about ferries', 'the ferry leaves at noon', 'third stretch about trams']) expect(count(tuesday, said)).toBe(1);
    expect(count(await text('2026-11-09'), 'monday evening plan')).toBe(1);
    expect((await dayPages()).length).toBe(2);
    const again = await archive();
    expect([again.written, again.errors.length]).toEqual([0, 0]);
  });

  test('a session archived in OpenClaw is read too', async () => {
    const s = sim.session('agent:main:put-away');
    s.archived = true;
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'said before it was put away');
    expect((await archive()).errors).toEqual([]);
    expect(await text()).toContain('said before it was put away');
  });

  test('a session with more messages than OpenClaw lists fails a run only when some of them were never archived', async () => {
    const s = sim.session();
    const fill = (from: string, tag: string) => { for (let i = 0; i < 1050; i++) sim.say(s, new Date(Date.parse(from) + i * 2000).toISOString(), i % 2 ? 'assistant' : 'user', tag + ' ' + i); };
    fill('2026-11-10T00:00:00Z', 'night');
    expect((await archive(undefined, { now: new Date('2026-11-10T01:00:00Z') })).errors).toEqual([]);
    sim.say(s, '2026-11-10T02:00:00Z', 'reset');
    sim.say(s, '2026-11-10T02:01:00Z', 'user', 'after the reset');
    expect((await archive(undefined, { now: new Date('2026-11-10T02:30:00Z') })).errors).toEqual([]);
    fill('2026-11-10T03:00:00Z', 'morning');
    sim.say(s, '2026-11-10T04:00:00Z', 'reset');
    sim.say(s, '2026-11-10T04:01:00Z', 'user', 'the last word');
    expect((await archive()).errors.map(e => e.code)).toEqual(['archive_messages_unread']);
    const body = await text();
    for (const said of ['night 0\n', 'after the reset', 'morning 0\n', 'morning 1049', 'the last word']) expect(count(body, said)).toBe(1);
  });

  test('a Gateway that can\'t give the earlier stretch: the pages stay, the new text follows in a further part, and the run fails', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'first plan of the day');
    await archive();
    const [first] = await dayPages();
    sim.say(s, '2026-11-10T09:01:00Z', 'reset');
    sim.say(s, '2026-11-10T10:00:00Z', 'user', 'said after the reset');
    sim.unknown.add('sessions.usage.logs');
    const result = await archive();
    expect(result.errors.map(e => [e.code, e.day])).toEqual([['archive_messages_unread', '2026-11-10']]);
    const pages = await dayPages();
    expect(pages.map(p => p.slug)).toEqual([first!.slug, first!.slug + '-p2']);
    expect(pages[0]).toEqual(first!);
    expect(pages[1]!.body).toContain('said after the reset');
    sim.say(s, '2026-11-10T11:00:00Z', 'assistant', 'and later still');
    await archive();
    expect((await dayPages()).map(p => [count(p.body, 'said after the reset'), count(p.body, 'and later still')])).toEqual([[0, 0], [1, 0], [0, 1]]);
    expect((await archive()).written).toBe(0);
    // Once OpenClaw gives everything again, the day is one page again, each message once.
    sim.unknown.clear();
    expect((await archive()).errors).toEqual([]);
    const whole = await dayPages();
    expect(whole.map(p => p.slug)).toEqual([first!.slug]);
    for (const said of ['first plan of the day', 'said after the reset', 'and later still']) expect(count(whole[0]!.body, said)).toBe(1);
  });

  test('messages gone from OpenClaw for good: a second reset keeps both the pages and the further part', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'one');
    await archive();
    s.rows = [];
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'two');
    expect((await archive()).errors).toEqual([]);
    s.rows = [];
    sim.say(s, '2026-11-10T10:00:00Z', 'user', 'three');
    expect((await archive()).errors).toEqual([]);
    const pages = await dayPages();
    expect(pages.map(p => p.body.match(/one|two|three/g))).toEqual([['one'], ['two'], ['three']]);
    const [row] = await readArchiveLedger(engine, 'conversations');
    expect([row!.parts, row!.messages]).toEqual([3, 3]);
  });

  describe('a page someone else put at a part number of the day', () => {
    const put = (slug: string) => remote('put_page', { slug, content: '---\ntype: note\ntitle: Mine\n---\n\nnot of the archive\n' });
    const parts = async (slug: string) => (await dayPages()).map(p => [p.slug.slice(slug.length), [...new Set(p.body.match(/one|two|three|big \d|not of the archive/g))].join()]);
    const begin = async (part: string) => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'one');
      await archive();
      const slug = (await dayPages())[0]!.slug;
      await put(slug + part);
      return { s, slug };
    };

    test('stays when it has a number far after the day\'s last part', async () => {
      await engine.setConfig('content_sanity.bytes_block', '13000');
      const { s, slug } = await begin('-p53');
      for (let i = 0; i < 55; i++) sim.say(s, new Date(Date.parse('2026-11-10T09:00:00Z') + i * 60_000).toISOString(), 'user', `big ${i} ` + LONG.slice(0, 7000));
      expect((await archive()).errors).toEqual([]);
      const pages = new Map((await parts(slug)) as Array<[string, string]>);
      expect([pages.get(''), pages.get('-p53')]).toEqual(['one', 'not of the archive']);
      expect(pages.size).toBe(57);
      const body = await text();
      for (let i = 0; i < 55; i++) expect(body).toContain(`: big ${i} `);
    });

    test('stays when its number is very high', async () => {
      const { s, slug } = await begin('-p9999');
      for (const part of ['-p10000', '-p999999999']) await put(slug + part);
      s.rows = [];
      sim.say(s, '2026-11-10T09:00:00Z', 'user', 'two');
      expect((await archive()).errors).toEqual([]);
      const theirs = ['-p10000', '-p9999', '-p999999999'].map(part => [part, 'not of the archive']);
      expect((await parts(slug)).sort()).toEqual([['', 'one'], ...theirs.slice(0, 1), ['-p2', 'two'], ...theirs.slice(1)]);
    });

    for (const taken of ['-p2', '']) test(`stays when it was put there after a write that never began (${taken || 'the day\'s own name'})`, async () => {
      await engine.setConfig('content_sanity.bytes_block', '40000');
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'one');
      const slug = (await archive(undefined, { dryRun: true })).days[0]!.slug!;
      if (taken) await archive();
      for (let i = 0; i < 6; i++) sim.say(s, `2026-11-10T09:0${i}:00Z`, 'user', `big ${i} ` + LONG);
      const setConfig = engine.setConfig;
      let dead = false;
      engine.setConfig = async function (this: BrainEngine, key: string, value: string) {
        if (!dead) await setConfig.call(this, key, value);
        dead ||= key.startsWith('transcripts.archive.ledger.') && !!(JSON.parse(value) as { writing?: unknown }).writing;
        if (dead) throw new Error('crashed before the page');
      } as typeof engine.setConfig;
      try { await archive().catch(() => {}); } finally { delete (engine as { setConfig?: unknown }).setConfig; }
      await put(slug + taken);
      // OpenClaw leaves the last one out for one run.
      const all = s.rows;
      for (const rows of [all.slice(0, -1), all, all]) { s.rows = rows; expect((await archive()).errors).toEqual([]); }
      const pages = new Map((await parts(slug)) as Array<[string, string]>);
      expect(pages.get(taken)).toBe('not of the archive');
      const body = await text();
      for (let i = 0; i < 6; i++) expect(body).toContain(`big ${i} ` + LONG);
      expect(count(body, ': one')).toBe(1);
      expect((await archive()).written).toBe(0);
    });

    test('stays when OpenClaw shows the whole day again', async () => {
      const { s, slug } = await begin('-p2');
      const first = s.rows;
      s.rows = [];
      sim.say(s, '2026-11-10T09:00:00Z', 'user', 'two');
      expect((await archive()).errors).toEqual([]);
      s.rows = [...first, ...s.rows];
      for (let i = 0; i < 2; i++) expect((await archive()).errors).toEqual([]);
      const apart = [['', 'one'], ['-p2', 'not of the archive'], ['-p3', 'two']];
      expect(await parts(slug)).toEqual(apart);
      sim.say(s, '2026-11-10T10:00:00Z', 'user', 'three');
      expect((await archive()).errors).toEqual([]);
      expect(await parts(slug)).toEqual([...apart, ['-p4', 'three']]);
    });

    for (const [name, part, gone] of [['when the day grows to several pages', '-p2', false], ['when the last of several pages would take its number', '-p4', false], ['when several further parts follow', '-p3', true]] as const) test('stays ' + name, async () => {
      await engine.setConfig('content_sanity.bytes_block', '40000');
      const { s, slug } = await begin(part);
      if (gone) s.rows = [];
      for (let i = 0; i < 6; i++) sim.say(s, `2026-11-10T09:0${i}:00Z`, 'user', `big ${i} ` + LONG);
      for (let i = 0; i < 2; i++) expect((await archive()).errors).toEqual([]);
      const pages = new Map((await parts(slug)) as Array<[string, string]>);
      expect([pages.get(''), pages.get(part)]).toEqual(['one', 'not of the archive']);
      expect(pages.size).toBeGreaterThan(3);
      const body = await text();
      for (let i = 0; i < 6; i++) expect(body).toContain(`big ${i} ` + LONG);
    });
  });

  test('a run that is given no time of its own notes that it read everything', async () => {
    sim.say(sim.session(), '2026-11-10T08:00:00Z', 'user', 'one');
    expect((await archive(undefined, { now: undefined })).errors).toEqual([]);
    const reads = await readArchiveReads(engine, 'conversations');
    expect(Object.keys(reads['openclaw-gateway']!.clean_at ?? {}).length).toBe(1);
  });

  test('a whole page is never joined by a cut copy when OpenClaw stops returning the message whole', async () => {
    const s = sim.session();
    const id = sim.say(s, '2026-11-10T08:00:00Z', 'user', HUGE);
    const long = sim.say(s, '2026-11-10T08:01:00Z', 'assistant', words(90_000, 'w').slice(0, 120_000));
    await archive();
    const before = await dayPages();
    sim.unreadable.add(id).add(long);
    const result = await archive();
    expect(result.errors.map(e => e.code)).toEqual(['archive_message_cut']);
    expect(await dayPages()).toEqual(before);
  });

  test('deleted over MCP: the day is not written again, not even when the conversation goes on, and no error nags', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'please forget this secret plan');
    sim.unreadable.add(sim.say(s, '2026-11-10T08:01:00Z', 'assistant', HUGE));
    await archive();
    await remove((await dayPages())[0]!.slug);
    expect(await dayPages()).toEqual([]);
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'later that day');
    for (const run of [await archive(), await archive(undefined, { mode: 'backfill', from: '2026-11-01' })]) {
      expect(run.days.map(d => d.status)).toEqual(['kept']);
      expect(run.errors).toEqual([]);
    }
    expect(await dayPages()).toEqual([]);
  });

  test('edited over MCP: the removed text stays gone, the edit stays, and new messages follow in a further part', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'keep this line');
    sim.say(s, '2026-11-10T08:01:00Z', 'user', 'drop this secret line');
    await archive();
    const slug = (await dayPages())[0]!.slug;
    await edit(slug, body => body.replace(/[^\n]*drop this secret line/, 'my own note'));
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'said later');
    expect((await archive()).errors).toEqual([]);
    const body = await text();
    expect(body).not.toContain('secret');
    for (const kept of ['keep this line', 'my own note', 'said later']) expect(count(body, kept)).toBe(1);
    expect((await archive()).written).toBe(0);
  });

  // The coordinator refuses a write without a name, so this edit exists only on a brain written directly.
  if (mode === 'database') test('edited without a name (a local write): what was removed stays gone and what was added stays', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'keep this line');
    sim.say(s, '2026-11-10T08:01:00Z', 'user', 'drop this secret line');
    await archive();
    await engine.executeRaw("UPDATE pages SET compiled_truth = replace(compiled_truth, 'drop this secret line', 'my own note') WHERE source_id = 'conversations' AND slug LIKE 'conversations/openclaw/%'");
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'said later');
    expect((await archive()).errors).toEqual([]);
    const body = await text();
    expect(body).not.toContain('secret');
    for (const kept of ['keep this line', 'my own note', 'said later']) expect(count(body, kept)).toBe(1);
  });

  test('upkeep keeps reporting what today\'s read left out until a read finds everything', async () => {
    const s = sim.session();
    sim.say(s, '2026-11-10T00:00:00Z', 'user', 'the very first thing');
    sim.say(s, '2026-11-10T00:01:00Z', 'reset');
    for (let i = 0; i < 1000; i++) sim.say(s, new Date(Date.parse('2026-11-10T01:00:00Z') + i * 2000).toISOString(), i % 2 ? 'assistant' : 'user', 'turn ' + i);
    await engine.setConfig(ARCHIVE_MAINTENANCE_FLOOR_KEY, '0');
    for (const now of ['2026-11-10T22:00:00Z', '2026-11-10T23:00:00Z']) {
      const { record } = await env(() => runArchiveMaintenance(engine, { runner: 'test', now: new Date(now), readers: [newReader(sim)] }));
      expect([...new Set(record!.errors.map(e => e.code))]).toEqual(['archive_messages_unread']);
    }
  });

  describe('a write that was interrupted, and what a person did meanwhile', () => {
    /** The run stops right before it records the day's write, as a crash there would. */
    const crash = async (reader?: ArchiveReader) => {
      const setConfig = engine.setConfig;
      engine.setConfig = async function (this: BrainEngine, key: string, value: string) {
        const row = key.startsWith('transcripts.archive.ledger.') ? JSON.parse(value) as { hash?: string; writing?: unknown } : null;
        if (row?.hash && !row.writing) throw new Error('crashed before the ledger');
        return setConfig.call(this, key, value);
      } as typeof engine.setConfig;
      try { await expect(archive(reader)).rejects.toThrow('crashed before the ledger'); } finally { delete (engine as { setConfig?: unknown }).setConfig; }
    };
    const only = (s: SimSession, at: string, said: string) => { s.rows = []; sim.say(s, at, 'user', said); };
    const said = async (...expected: string[]) => { const body = await text(); expect([...body.matchAll(/apples|berries|cherries|dates/g)].map(m => m[0]).sort()).toEqual(expected); };

    test('after an interrupted further part, the next part goes after it, never over it', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await archive();
      only(s, '2026-11-10T09:00:00Z', 'berries');
      await crash();
      await said('apples', 'berries');
      only(s, '2026-11-10T10:00:00Z', 'cherries');
      expect((await archive()).errors).toEqual([]);
      await said('apples', 'berries', 'cherries');
      expect((await archive()).written).toBe(0);
    });

    test('a further part that was announced and never written is written by the next run', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await archive();
      only(s, '2026-11-10T09:00:00Z', 'berries');
      const setConfig = engine.setConfig;
      engine.setConfig = async function (this: BrainEngine, key: string, value: string) {
        await setConfig.call(this, key, value);
        if (key.startsWith('transcripts.archive.ledger.') && (JSON.parse(value) as { writing?: unknown }).writing) throw new Error('crashed before the page');
      } as typeof engine.setConfig;
      try { await archive().catch(() => {}); } finally { delete (engine as { setConfig?: unknown }).setConfig; }
      await said('apples');
      expect((await archive()).errors).toEqual([]);
      await said('apples', 'berries');
      expect((await archive()).written).toBe(0);
    });

    test('a page edited after a write to it was announced and never made keeps the edit, and what the write was to add follows', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await archive();
      sim.say(s, '2026-11-10T09:00:00Z', 'user', 'berries');
      const setConfig = engine.setConfig;
      let dead = false;
      engine.setConfig = async function (this: BrainEngine, key: string, value: string) {
        if (!dead) await setConfig.call(this, key, value);
        dead ||= key.startsWith('transcripts.archive.ledger.') && !!(JSON.parse(value) as { writing?: unknown }).writing;
        if (dead) throw new Error('crashed before the page');
      } as typeof engine.setConfig;
      try { await archive().catch(() => {}); } finally { delete (engine as { setConfig?: unknown }).setConfig; }
      await said('apples');
      await edit((await dayPages())[0]!.slug, body => body + '\n\nmy own note');
      sim.say(s, '2026-11-10T10:00:00Z', 'user', 'cherries');
      expect((await archive()).errors).toEqual([]);
      await said('apples', 'berries', 'cherries');
      expect(await text()).toContain('my own note');
      expect((await archive()).written).toBe(0);
    });

    if (mode === 'database') test('a page put back to its text from before an interrupted write stays that way', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await archive();
      const [before] = await dayPages();
      sim.say(s, '2026-11-10T09:00:00Z', 'user', 'berries');
      await crash();
      await said('apples', 'berries');
      await engine.executeRaw('UPDATE pages SET compiled_truth = $1 WHERE slug = $2', [before!.body, before!.slug]);
      sim.say(s, '2026-11-10T10:00:00Z', 'user', 'cherries');
      for (let i = 0; i < 2; i++) expect((await archive()).errors).toEqual([]);
      await said('apples', 'cherries');
    });

    test('an edited page is left alone when a hold on its day ends, and by a release that knows nothing of further parts', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      sim.say(s, '2026-11-10T08:01:00Z', 'user', 'berries');
      await archive();
      await edit((await dayPages())[0]!.slug, body => body.replace('berries', 'my own note'));
      await archive(undefined, { redact: () => { throw new Error('no redaction today'); } });
      expect((await readArchiveLedger(engine, 'conversations'))[0]!.held?.code).toBe('archive_redaction_failed');
      expect((await archive()).days.map(d => d.status)).toEqual(['unchanged']);
      await said('apples');
      const [row] = await readArchiveLedger(engine, 'conversations');
      expect(row!.held).toBeUndefined();
      sim.say(s, '2026-11-10T09:00:00Z', 'user', 'cherries');
      await archive();
      await said('apples', 'cherries');
      // Releases before kept write no day whose row names a message the source lacks.
      const [{ value }] = await engine.executeRaw<{ value: string }>("SELECT value FROM config WHERE key LIKE 'transcripts.archive.ledger.%'") as [{ value: string }];
      const stored = (JSON.parse(value) as { ids: string[] }).ids;
      expect(stored.length).toBe((await readArchiveLedger(engine, 'conversations'))[0]!.ids!.length + 1);
      expect(stored).toContain('kept');
    });

    test('a page edited after a write to it was made and not recorded keeps the edit, and what was removed stays gone', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await archive();
      sim.say(s, '2026-11-10T09:00:00Z', 'user', 'berries');
      await crash();
      await said('apples', 'berries');
      await edit((await dayPages())[0]!.slug, body => body.replace(/\n\n\*\*User\*\* [^\n]*berries/, '\n\nmy own note'));
      sim.say(s, '2026-11-10T10:00:00Z', 'user', 'cherries');
      expect((await archive()).errors).toEqual([]);
      await said('apples', 'cherries');
      expect(await text()).toContain('my own note');
    });

    if (mode === 'database') test('a page edited after a write to it failed keeps the edit, and what the write was to add follows', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await archive();
      sim.say(s, '2026-11-10T09:00:00Z', 'user', 'berries');
      const { setConfig, transaction } = engine;
      let writing = false;
      engine.setConfig = async function (this: BrainEngine, key: string, value: string) {
        if (key.startsWith('transcripts.archive.ledger.')) writing = true;
        return setConfig.call(this, key, value);
      } as typeof engine.setConfig;
      engine.transaction = async function (this: BrainEngine, ...args: Parameters<BrainEngine['transaction']>) {
        if (writing) throw new Error('the page write failed');
        return transaction.apply(this, args);
      } as typeof engine.transaction;
      try { expect((await archive()).errors.length).toBeGreaterThan(0); } finally { for (const key of ['setConfig', 'transaction']) delete (engine as unknown as Record<string, unknown>)[key]; }
      await said('apples');
      await edit((await dayPages())[0]!.slug, body => body + '\n\nmy own note');
      expect((await archive()).errors).toEqual([]);
      await said('apples', 'berries');
      expect(await text()).toContain('my own note');
      expect((await archive()).written).toBe(0);
    });

    test('after an interrupted first write, text OpenClaw dropped since stays', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await crash();
      only(s, '2026-11-10T09:00:00Z', 'berries');
      expect((await archive()).errors).toEqual([]);
      await said('apples', 'berries');
    });

    test('after an interrupted join of the parts into one page, the day goes on', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await archive();
      const rows = s.rows;
      only(s, '2026-11-10T09:00:00Z', 'berries');
      await archive();
      expect((await dayPages()).length).toBe(2);
      s.rows = [...rows, ...s.rows];
      await crash();
      expect((await dayPages()).length).toBe(1);
      sim.say(s, '2026-11-10T10:00:00Z', 'user', 'cherries');
      expect((await archive()).errors).toEqual([]);
      await said('apples', 'berries', 'cherries');
    });

    test('a page deleted after the interruption stays deleted', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await crash();
      await remove((await dayPages())[0]!.slug);
      sim.say(s, '2026-11-10T09:00:00Z', 'user', 'berries');
      for (let i = 0; i < 2; i++) expect((await archive()).days.map(d => d.status)).toEqual(['kept']);
      await said();
    });

    test('a page edited after the interruption keeps the edit, and what was removed stays gone', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
      await archive();
      only(s, '2026-11-10T09:00:00Z', 'berries');
      await crash();
      await edit((await dayPages())[1]!.slug, body => body.replace('berries', 'my own note'));
      sim.say(s, '2026-11-10T10:00:00Z', 'user', 'cherries');
      expect((await archive()).errors).toEqual([]);
      await said('apples', 'cherries');
      expect(await text()).toContain('my own note');
    });

    if (mode === 'coordinator') {
      const stall = () => {
        const consumer = startPersistenceConsumer(engine, { engine: engine.kind } as never) as unknown as { doTick(): Promise<void>; wake(now: boolean): void };
        consumer.doTick = async () => {};
        return () => { delete (consumer as { doTick?: unknown }).doTick; consumer.wake(true); };
      };
      const open = () => engine.executeRaw<{ request_id: string }>("SELECT request_id FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled')");
      /** apples archived, berries confirmed in a further part, cherries accepted and not published. */
      const accepted = async (s: SimSession) => {
        sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
        await archive();
        only(s, '2026-11-10T09:00:00Z', 'berries');
        await archive();
        const resume = stall();
        sim.say(s, '2026-11-10T10:00:00Z', 'user', 'cherries');
        expect((await archive(undefined, { deadlineAtMs: Date.now() + 1_500 })).days.map(d => d.status)).toEqual(['accepted']);
        return resume;
      };

      test('an accepted part that is cancelled leaves the confirmed parts alone', async () => {
        const s = sim.session();
        const resume = await accepted(s);
        const cli = await withEnv({ GBRAIN_HOME: dir }, () => readLocalWriter(engine, 'cli'));
        for (const q of await open()) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, q.request_id);
        resume();
        only(s, '2026-11-10T11:00:00Z', 'dates');
        expect((await archive()).errors).toEqual([]);
        await said('apples', 'berries', 'dates');
      });

      test('a page edited after an accepted write to it was cancelled keeps the edit, and what the write was to add follows', async () => {
        const s = sim.session();
        sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
        await archive();
        const resume = stall();
        sim.say(s, '2026-11-10T09:00:00Z', 'user', 'berries');
        expect((await archive(undefined, { deadlineAtMs: Date.now() + 1_500 })).days.map(d => d.status)).toEqual(['accepted']);
        const cli = await withEnv({ GBRAIN_HOME: dir }, () => readLocalWriter(engine, 'cli'));
        for (const q of await open()) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, q.request_id);
        resume();
        await edit((await dayPages())[0]!.slug, body => body + '\n\nmy own note');
        expect((await archive()).errors).toEqual([]);
        await said('apples', 'berries');
        expect(await text()).toContain('my own note');
        expect((await archive()).written).toBe(0);
      });

      test('an accepted part that is published and then edited keeps the edit', async () => {
        const s = sim.session();
        (await accepted(s))();
        await waitFor(async () => (await open()).length === 0, { timeoutMs: 30_000, label: 'the accepted part publishes' });
        await edit((await dayPages()).find(p => p.body.includes('cherries'))!.slug, body => body.replace('cherries', 'my own note'));
        sim.say(s, '2026-11-10T11:00:00Z', 'user', 'dates');
        expect((await archive()).errors).toEqual([]);
        await said('apples', 'berries', 'dates');
        expect(await text()).toContain('my own note');
      });

      for (const state of ['queued', 'deferred']) test(`while a part waits to be published (${state}), nothing is written for that day`, async () => {
        const s = sim.session();
        const resume = await accepted(s);
        const waiting = await open();
        // Only admission behind a refresh defers a request, so the test sets the state past the trigger that says so.
        const mark = (to: string) => engine.transaction(async tx => {
          await tx.executeRaw('SET LOCAL session_replication_role = replica');
          await tx.executeRaw('UPDATE persistence_requests SET state = $1 WHERE request_id::text = ANY($2::text[])', [to, waiting.map(w => String(w.request_id))]);
        });
        await mark(state);
        sim.say(s, '2026-11-10T11:00:00Z', 'user', 'dates');
        expect((await archive(undefined, { deadlineAtMs: Date.now() + 1_500 })).days.map(d => d.status)).toEqual(['accepted']);
        expect((await open()).filter(o => !waiting.some(w => w.request_id === o.request_id)).length).toBe(0);
        await mark('queued');
        resume();
        await waitFor(async () => (await open()).length === 0, { timeoutMs: 30_000, label: 'the accepted part publishes' });
        expect((await archive()).errors).toEqual([]);
        await said('apples', 'berries', 'cherries', 'dates');
      });
    }
  });

  if (mode === 'database') describe('text removed without a name (a local write)', () => {
    const localEdit = async (day: string, from: string, to: string) => {
      const page = (await dayPages()).find(p => p.slug.includes(day))!;
      expect(page.body).toContain(from);
      await engine.executeRaw('UPDATE pages SET compiled_truth = $1 WHERE source_id = $2 AND slug = $3', [page.body.replace(from, to), 'conversations', page.slug]);
    };

    test('a changed redaction pattern does not bring a removed long message back', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'keep this line');
      sim.say(s, '2026-11-10T08:01:00Z', 'assistant', LONG);
      await archive(oldReader(sim));
      await localEdit('2026-11-10', LONG.slice(0, 8000), 'owner edit');
      mkdirSync(join(dir, '.gbrain'), { recursive: true });
      writeFileSync(join(dir, '.gbrain', 'harvest-private-patterns.txt'), 'unrelated-[0-9]+\n');
      expect((await archive()).errors).toEqual([]);
      const body = await text();
      for (const kept of ['keep this line', 'owner edit']) expect(count(body, kept)).toBe(1);
      expect(body).not.toContain('long0');
    });

    for (const left of ['owner edit', '']) test(`a message OpenClaw returns shorter than before does not come back after it was removed ${left ? 'for a note' : 'without a trace'}`, async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'keep this line');
      const id = sim.say(s, '2026-11-10T08:01:00Z', 'assistant', LONG);
      await archive();
      const block = (await text()).match(/\n\n\*\*Assistant\*\* \([^)]*\): /)![0];
      await localEdit('2026-11-10', left ? LONG : block + LONG, left);
      sim.refuses.add('chat.history.maxChars');
      sim.unreadable.add(id);
      expect((await archive()).errors.map(e => e.code)).toEqual(['archive_message_cut']);
      expect(await text()).not.toContain('long0');
      sim.refuses.clear();
      sim.unreadable.clear();
      expect((await archive()).errors).toEqual([]);
      expect(await text()).not.toContain('long0');
      expect(await text()).toContain('keep this line');
      expect(await text()).toContain(left);
    });

    test('of two long messages named alike in one minute, removing one brings neither back', async () => {
      const s = sim.session();
      sim.say(s, '2026-11-10T10:00:10Z', 'user', 'first ' + HUGE);
      sim.say(s, '2026-11-10T10:00:20Z', 'user', 'second ' + HUGE);
      await archive(oldReader(sim));
      const block = '**User** (2026-11-10 10:00 AM): [chat.history omitted: message too large]';
      await localEdit('2026-11-10', block + '\n\n' + block, block + '\n\nowner note');
      expect((await archive()).errors).toEqual([]);
      const body = await text();
      expect(body).not.toContain('huge0');
      expect(body).toContain('owner note');
    });
  });

  describe('days archived before this fix', () => {
    /** Two older days and today, as the release before this fix archived them, with its backfill finished. */
    const seed = async () => {
      const s = sim.session();
      sim.say(s, '2026-10-01T08:00:00Z', 'user', 'october question');
      sim.say(s, '2026-10-01T08:01:00Z', 'assistant', 'october ' + LONG);
      sim.say(s, '2026-10-02T08:00:00Z', 'user', 'second day ' + HUGE);
      expect((await archive(oldReader(sim), { mode: 'backfill', from: '2026-01-01' })).errors).toEqual([]);
      sim.say(s, '2026-10-02T09:00:00Z', 'reset');
      sim.say(s, '2026-10-02T10:00:00Z', 'user', 'after the october reset');
      sim.say(s, '2026-11-10T08:00:00Z', 'user', 'today');
      await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-10-05T00:00:00.000Z' }));
      await engine.setConfig(ARCHIVE_MAINTENANCE_FLOOR_KEY, '0');
      expect(await text('2026-10-01')).toContain('truncated');
      return s;
    };
    const upkeep = (readers: ArchiveReader[] = [newReader(sim)], now?: string) => env(async () => (await runArchiveMaintenance(engine, { runner: 'test', now: now ? new Date(now) : NOW, readers })).record!);

    test('upkeep fetches them again once, each message once, and holds their embedding', async () => {
      await seed();
      const record = await upkeep();
      expect(record.errors).toEqual([]);
      expect(record.backfill).toEqual({ written: 2, deferred: 0, done: true });
      expect(count(await text('2026-10-01'), LONG)).toBe(1);
      const second = await text('2026-10-02');
      expect([count(second, HUGE), count(second, 'after the october reset')]).toEqual([1, 1]);
      expect(await text('2026-10-01') + second).not.toMatch(/truncated|omitted/);
      const held = await engine.executeRaw<{ reason: string }>("SELECT b.reason FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE p.slug LIKE 'conversations/openclaw/2026-10-%' AND b.state = 'held'");
      expect(held.map(h => h.reason)).toEqual(['archive_backfill', 'archive_backfill']);
      expect(JSON.parse((await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY))!)).toMatchObject({ done: true, openclaw_text: { [await env(async () => thisMachine())]: 1 } });
      sim.calls = [];
      expect((await upkeep()).backfill).toBeUndefined();
      expect(sim.calls.filter(([m]) => m === 'sessions.list').length).toBe(2);
    });

    test('a page embedded before is held before its new text is there, also while the write waits', async () => {
      await seed();
      const states = () => engine.executeRaw<{ state: string }>("SELECT DISTINCT b.state FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE p.slug LIKE 'conversations/openclaw/%'").then(rows => rows.map(r => r.state));
      await engine.executeRaw("UPDATE page_embedding_budget SET state = 'open', reason = NULL");
      expect(await states()).toEqual(['open']);
      const consumer = mode === 'coordinator' ? startPersistenceConsumer(engine, { engine: engine.kind } as never) as unknown as { doTick?: () => Promise<void> } : null;
      if (consumer) consumer.doTick = async () => {};
      const result = await archive(undefined, { mode: 'backfill', from: '2026-10-01', to: '2026-10-02', ...(consumer ? { deadlineAtMs: Date.now() + 1_500 } : {}) });
      expect(result.days.some(d => d.status === (consumer ? 'accepted' : 'written'))).toBe(true);
      if (!consumer) expect(await states()).toEqual(['held']);
      else {
        const waiting = result.days.filter(d => d.status === 'accepted').map(d => d.slug!);
        expect(await engine.executeRaw('SELECT b.state FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE p.slug = ANY($1::text[])', [waiting])).toEqual(waiting.map(() => ({ state: 'held' })));
        delete consumer.doTick;
      }
    });

    test('each machine asks its own OpenClaw once', async () => {
      await seed();
      await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-10-05T00:00:00.000Z', openclaw_text: { another: 1 }, openclaw_retry: { third: { tries: 2, at: NOW.toISOString() } } }));
      expect((await upkeep()).backfill?.written).toBe(2);
      const state = JSON.parse((await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY))!) as { openclaw_text: Record<string, number>; openclaw_retry: Record<string, unknown> };
      expect([Object.keys(state.openclaw_text).length, Object.keys(state.openclaw_retry)]).toEqual([2, ['third']]);
      expect((await upkeep()).backfill).toBeUndefined();
    });

    test('a missing Gateway leaves the refetch for later', async () => {
      await seed();
      expect((await upkeep([{ ...newReader(sim), unavailable: 'no Gateway' }])).backfill).toBeUndefined();
      expect(JSON.parse((await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY))!).openclaw_text).toBeUndefined();
      expect((await upkeep()).backfill?.done).toBe(true);
    });

    test('text that stays out of reach is reported once and does not keep the refetch open', async () => {
      const s = await seed();
      sim.unreadable.add(s.rows.find(r => r.text.startsWith('second day'))!.id);
      const record = await upkeep();
      expect(record.errors.map(e => e.code)).toContain('archive_message_cut');
      expect(record.backfill?.done).toBe(true);
      expect((await upkeep()).errors).toEqual([]);
    });

    test('a deleted day stays deleted, and an edited one keeps the edit: its cut message gains nothing the person removed', async () => {
      await seed();
      const pages = await dayPages();
      const slug = (day: string) => pages.find(p => p.slug.includes(day))!.slug;
      await remove(slug('2026-10-02'));
      await edit(slug('2026-10-01'), body => body.replace(/\*\*Assistant\*\*[\s\S]*$/, 'removed by me'));
      const record = await upkeep();
      expect(record.errors).toEqual([]);
      expect(record.backfill?.done).toBe(true);
      expect(await text('2026-10-02')).toBe('');
      const first = await text('2026-10-01');
      expect(first).toContain('removed by me');
      expect(first).not.toContain('long0');
    });

    test('an edit elsewhere on the page keeps the page and adds the whole long message after it', async () => {
      await seed();
      const slug = (await dayPages()).find(p => p.slug.includes('2026-10-01'))!.slug;
      await edit(slug, body => body + '\n\nmy note at the end');
      expect((await upkeep()).errors).toEqual([]);
      const body = await text('2026-10-01');
      expect(body).toContain('my note at the end');
      expect(count(body, LONG)).toBe(1);
    });

    test('days that can\'t be written again don\'t use up the runs\' day limit', async () => {
      await seed();
      await engine.setConfig(ARCHIVE_BACKFILL_CAP_KEY, '1');
      await remove((await dayPages()).find(p => p.slug.includes('2026-10-02'))!.slug);
      expect((await upkeep()).backfill).toEqual({ written: 1, deferred: 0, done: true });
      expect(count(await text('2026-10-01'), LONG)).toBe(1);
    });

    test('a refetch OpenClaw could not answer in full is tried again until it can', async () => {
      const s = await seed();
      const put = sim.session('agent:main:put-away');
      put.archived = true;
      sim.say(put, '2026-10-03T08:00:00Z', 'user', 'said in a session put away');
      sim.refuses.add('sessions.list.archived');
      sim.unknown.add('sessions.usage.logs');
      expect(s.rows.some(r => r.role === 'reset')).toBe(true);
      const record = await upkeep();
      expect(record.backfill?.done).toBe(false);
      expect(record.errors.map(e => e.code)).toContain('archive_messages_unread');
      for (let day = 11; day <= 18; day++) await upkeep(undefined, `2026-11-${day}T23:00:00Z`);
      sim.refuses.clear();
      sim.unknown.clear();
      expect((await upkeep(undefined, '2026-11-19T23:00:00Z')).backfill).toBeUndefined();
      expect((await upkeep(undefined, '2026-11-26T23:00:00Z')).backfill?.done).toBe(true);
      expect(await text('2026-10-03')).toContain('said in a session put away');
      expect(count(await text('2026-10-02'), HUGE)).toBe(1);
    });
  });
});

describe('the reader against other Gateways', () => {
  const read = async (sim: OpenClawSim, opts: { sinceMs?: number } = {}) => {
    const gaps: string[] = [];
    const convs = await openclawGatewayReader({ transport: sim }).list({ includeArchived: true, onGap: g => gaps.push(g.code), ...opts });
    return { gaps, texts: convs.flatMap(c => c.session.messages.map(m => m.text)) };
  };

  test('a Gateway that refuses the newer parameters is still read', async () => {
    const sim = new OpenClawSim();
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', LONG);
    for (const p of ['chat.history.maxBytes', 'chat.history.maxChars', 'sessions.list.archived']) sim.refuses.add(p);
    expect(await read(sim)).toEqual({ gaps: ['archive_messages_unread'], texts: [LONG] });
  });

  test('a message longer than OpenClaw returns: its opening is read and reported', async () => {
    const sim = new OpenClawSim();
    sim.say(sim.session(), '2026-11-10T08:00:00Z', 'user', 'q'.repeat(8_000_001));
    const { gaps, texts } = await read(sim);
    expect(gaps).toEqual(['archive_message_cut']);
    expect(texts[0]!.startsWith('q'.repeat(8_000_000))).toBe(true);
  });

  test('a session without a reset costs no further calls', async () => {
    const sim = new OpenClawSim();
    sim.say(sim.session(), '2026-11-10T08:00:00Z', 'user', 'hi');
    await read(sim);
    expect(sim.calls.map(([m]) => m)).toEqual(['sessions.list', 'sessions.list', 'chat.history']);
  });

  test('a stretch longer than one page, and a stretch with only an emoji from the user', async () => {
    const sim = new OpenClawSim();
    const s = sim.session();
    const at = (min: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + min * 60_000).toISOString();
    for (let i = 0; i < 700; i++) sim.say(s, at(i), i % 2 ? 'assistant' : 'user', 'turn number ' + i);
    sim.say(s, at(700), 'reset');
    sim.say(s, at(701), 'user', '👍');
    sim.say(s, at(702), 'assistant', 'glad to hear it');
    sim.say(s, at(703), 'reset');
    sim.say(s, at(704), 'user', 'now');
    const { gaps, texts } = await read(sim);
    expect(gaps).toEqual([]);
    expect(texts).toEqual([...Array.from({ length: 700 }, (_, i) => 'turn number ' + i), '👍', 'glad to hear it', 'now']);
  });

  test('text from a reference library days before the run keeps a later reply of the same stretch out', async () => {
    const sim = new OpenClawSim();
    const s = sim.session();
    const at = (min: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + min * 60_000).toISOString();
    sim.tool(s, at(0), 'gbrain__query', EXCERPT);
    for (let i = 1; i < 1400; i++) sim.say(s, at(i * 9), 'user', 'turn number ' + i);
    sim.say(s, at(1400 * 9), 'assistant', 'people slept in tents');
    sim.say(s, at(1401 * 9), 'reset');
    sim.say(s, at(1402 * 9), 'user', 'now');
    const { gaps, texts } = await read(sim, { sinceMs: Date.parse(at(1300 * 9)) });
    expect(gaps).toEqual([]);
    expect(texts.slice(-3)).toEqual(['turn number 1399', LIBRARY_REPLY_WITHHELD, 'now']);
  });

  test('library text in one conversation does not withhold replies of the next when the reset between them can\'t be read', async () => {
    const sim = new OpenClawSim();
    sim.window = 4;
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'what did the paper say');
    sim.tool(s, '2026-11-10T08:01:00Z', 'gbrain__query', EXCERPT);
    sim.unreadable.add(sim.say(s, '2026-11-10T08:02:00Z', 'assistant', 'people slept in tents'));
    sim.say(s, '2026-11-10T08:03:00Z', 'reset');
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'now the garden');
    sim.say(s, '2026-11-10T09:01:00Z', 'assistant', 'the garden needs water');
    sim.say(s, '2026-11-10T09:02:00Z', 'reset');
    sim.say(s, '2026-11-10T10:00:00Z', 'user', 'and the trams');
    expect(await read(sim)).toEqual({ gaps: [], texts: ['what did the paper say', LIBRARY_REPLY_WITHHELD, 'now the garden', 'the garden needs water', 'and the trams'] });
  });

  test('more messages than OpenClaw lists: what it can\'t show is reported', async () => {
    const sim = new OpenClawSim();
    const s = sim.session();
    const at = (min: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + min * 60_000).toISOString();
    sim.say(s, at(0), 'user', 'the very first thing');
    sim.say(s, at(1), 'reset');
    for (let i = 2; i < 1100; i++) sim.say(s, at(i), 'user', 'turn number ' + i);
    const { gaps, texts } = await read(sim);
    expect(gaps).toEqual(['archive_messages_unread']);
    expect(texts.length).toBe(1098);
  });

  test('a message from before the reset is not taken for read because another one looks like it', async () => {
    for (const reset of ['2026-11-10T08:00:01Z', '2026-11-10T08:00:00Z']) {
      const sim = new OpenClawSim();
      const s = sim.session();
      sim.unreadable.add(sim.say(s, '2026-11-10T08:00:00Z', 'user', 'call me'));
      sim.say(s, reset, 'reset');
      sim.say(s, '2026-11-10T08:00:02Z', 'user', 'call me about something else');
      expect(await read(sim)).toEqual({ gaps: ['archive_messages_unread'], texts: ['call me about something else'] });
    }
  });

  test('a hidden message soon after the reset, or one said in the same millisecond, does not stand in for an unread one', async () => {
    const hidden = new OpenClawSim();
    const s = hidden.session();
    hidden.unreadable.add(hidden.say(s, '2026-11-10T08:00:00Z', 'user', 'call me'));
    hidden.say(s, '2026-11-10T08:00:01Z', 'reset');
    hidden.hidden.add(hidden.say(s, '2026-11-10T08:00:02Z', 'user', 'call me internally'));
    hidden.say(s, '2026-11-10T08:00:03Z', 'user', 'about something else');
    expect(await read(hidden)).toEqual({ gaps: ['archive_messages_unread'], texts: ['about something else'] });
    for (const opening of ['', 'shared opening '.repeat(150)]) for (const lost of [true, false]) {
      const sim = new OpenClawSim();
      const same = sim.session();
      const first = sim.say(same, '2026-11-10T08:00:00Z', 'user', opening + 'plan the garden');
      if (lost) sim.unreadable.add(first);
      sim.say(same, '2026-11-10T08:00:00Z', 'reset');
      sim.say(same, '2026-11-10T08:00:00Z', 'user', opening + 'book the train');
      const { gaps, texts } = await read(sim);
      expect(texts).toEqual([...(lost ? [] : [opening + 'plan the garden']), opening + 'book the train']);
      expect(gaps.length > 0).toBe(lost);
    }
    const mixed = new OpenClawSim();
    const both = mixed.session();
    const long = 'shared opening '.repeat(150);
    mixed.say(both, '2026-11-10T08:00:00Z', 'user', '1');
    mixed.say(both, '2026-11-10T08:00:00Z', 'reset');
    mixed.say(both, '2026-11-10T08:00:00Z', 'user', long + 'after');
    expect(await read(mixed)).toEqual({ gaps: [], texts: ['1', long + 'after'] });
  });

  test('a search names no secret, and windows that go in a circle end', async () => {
    const sim = new OpenClawSim();
    const s = sim.session();
    const secret = 'sk-' + 'ant-api03-' + 'Zx9'.repeat(12);
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'the key for the greenhouse is ' + secret + ' keep it');
    sim.say(s, '2026-11-10T08:01:00Z', 'reset');
    sim.say(s, '2026-11-10T08:02:00Z', 'user', 'now');
    expect((await read(sim)).gaps).toEqual([]);
    const searches = sim.calls.filter(c => c[0] === 'sessions.search').map(c => String(c[1].query));
    expect(searches).toEqual(['the key for the greenhouse is']);

    const row = (id: string, seq: number) => ({ role: 'user', content: 'said ' + id, timestamp: 1000, __openclaw: { id, seq } });
    let calls = 0;
    const circle = await readEarlierStretches({
      sessionKey: 'k', view: [{ role: 'system', content: 'reset', timestamp: 3000, __openclaw: { id: 'r', seq: 1, kind: 'reset' } }],
      call: async method => (method === 'sessions.usage.logs' ? { logs: [{ timestamp: 1000, role: 'user', content: 'said a' }] } : { results: [{ messageId: 'a', role: 'user', timestamp: 1000 }] }),
      around: async id => { if (++calls > 20) throw new Error('goes on forever'); return { older: true, rows: id === 'a' ? [row('b', 2), row('a', 3)] : [row('a', 3), row('b', 2)] }; },
    });
    expect(circle.stretches.map(s => [s.rows.length, s.fromStart])).toEqual([[2, false]]);
  });

  test('a message OpenClaw hides from the chat on purpose is no gap', async () => {
    const sim = new OpenClawSim();
    const s = sim.session();
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'the first plan');
    sim.hidden.add(sim.say(s, '2026-11-10T08:00:30Z', 'user', 'an internal note'));
    sim.say(s, '2026-11-10T08:01:00Z', 'assistant', 'the first answer');
    sim.say(s, '2026-11-10T08:02:00Z', 'reset');
    sim.hidden.add(sim.say(s, '2026-11-10T08:03:00Z', 'user', 'hidden at the start'));
    sim.say(s, '2026-11-10T08:04:00Z', 'user', 'now');
    expect(await read(sim)).toEqual({ gaps: [], texts: ['the first plan', 'the first answer', 'now'] });
  });
});

for (const backend of testBackends()) describe(`openclaw full text in a git checkout (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let databaseUrl: string | undefined;
  let root: string;
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = async (paths: string[]) => { git('add', '--', ...paths); git('commit', '-qm', 'archive'); };

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'gb-openclaw-repo-')));
    if (backend === 'postgres') ({ engine, close, databaseUrl } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({}); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    writeFileSync(join(root, 'a.md'), '---\ntype: note\ntitle: A\n---\nstart\n');
    await commit(['a.md']);
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', ['conversations', root, '{}']);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  });
  afterAll(async () => { await close(); rmSync(root, { recursive: true, force: true }); });

  test('cut days are fetched again in place; a page edited or deleted in the checkout stays as the person left it', async () => {
    const sim = new OpenClawSim();
    const s = sim.session();
    for (const day of ['01', '02', '03', '04']) {
      sim.say(s, `2026-10-${day}T08:00:00Z`, 'user', 'question ' + day);
      sim.say(s, `2026-10-${day}T08:01:00Z`, 'assistant', day + ' ' + LONG);
    }
    const run = (reader: ArchiveReader) => withEnv({ GBRAIN_HOME: root + '-home', DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () => runTranscriptArchive(engine, {
      mode: 'backfill', from: '2026-10-01', readers: [reader], now: NOW, commitPaths: (_root, paths) => commit(paths) }));
    const first = await run(oldReader(sim));
    expect([first.write_mode, first.errors.length, first.written]).toEqual(['repo', 0, 4]);
    const slug = (day: string) => first.days.find(d => d.day.endsWith(day))!.slug!;
    const file = (day: string) => join(root, slug(day) + '.md');
    writeFileSync(file('02'), readFileSync(file('02'), 'utf8').replace(/\*\*Assistant\*\*[\s\S]*$/, 'removed by me\n'));
    git('rm', '-q', '--', slug('03') + '.md');
    writeFileSync(file('04'), readFileSync(file('04'), 'utf8') + '\nmy own note\n');
    await commit([slug('02') + '.md', slug('04') + '.md']);
    const second = await run(newReader(sim));
    expect(second.errors).toEqual([]);
    expect(second.days.map(d => [d.day, d.status]).sort()).toEqual([['2026-10-01', 'written'], ['2026-10-02', 'kept'], ['2026-10-03', 'kept'], ['2026-10-04', 'written']]);
    const body = readFileSync(file('01'), 'utf8');
    expect(body.split(LONG).length - 1).toBe(1);
    expect(body).not.toContain('truncated');
    expect(readFileSync(file('02'), 'utf8')).toContain('removed by me');
    expect(existsSync(file('03'))).toBe(false);
    expect(readFileSync(file('04'), 'utf8')).toContain('my own note');
    expect(readFileSync(join(root, slug('04') + '-p2.md'), 'utf8').split(LONG).length - 1).toBe(1);
    expect((await run(newReader(sim))).written).toBe(0);
  });

  test('files of an interrupted run that hold text OpenClaw dropped since are committed as they are, and the day goes on after them', async () => {
    const sim = new OpenClawSim();
    const s = sim.session('agent:main:halted', 'halted-1');
    let halt = false;
    const run = () => withEnv({ GBRAIN_HOME: root + '-home', DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () => runTranscriptArchive(engine, {
      mode: 'run', readers: [newReader(sim)], now: NOW, commitPaths: (_root, paths) => { if (halt) throw Object.assign(new Error('halted'), { code: 'archive_commit_failed' }); return commit(paths); } }));
    const files = (slug: string) => ['', '-p2', '-p3', '-p4'].map(p => join(root, slug + p + '.md')).filter(f => existsSync(f)).map(f => readFileSync(f, 'utf8').match(/apples|berries|cherries|dates/g));
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'apples');
    const slug = (await run()).days[0]!.slug!;
    halt = true;
    for (const said of ['berries', 'cherries']) {
      s.rows = [];
      sim.say(s, '2026-11-10T09:00:00Z', 'user', said);
      expect((await run()).errors.map(e => e.code)).toContain('archive_commit_failed');
    }
    halt = false;
    for (let i = 0; i < 3; i++) expect((await run()).errors).toEqual([]);
    expect(files(slug)).toEqual([['apples'], ['berries'], ['cherries']]);
    expect(git('status', '--porcelain')).toBe('');
    expect((await run()).written).toBe(0);
    // Edited or deleted by the person after an interruption: as they left it.
    halt = true;
    sim.say(s, '2026-11-10T10:00:00Z', 'user', 'dates');
    await run();
    writeFileSync(join(root, slug + '-p4.md'), readFileSync(join(root, slug + '-p4.md'), 'utf8').replace('dates', 'my own note'));
    halt = false;
    for (let i = 0; i < 2; i++) expect((await run()).errors).toEqual([]);
    expect(files(slug)).toEqual([['apples'], ['berries'], ['cherries'], null]);
    expect(readFileSync(join(root, slug + '-p4.md'), 'utf8')).toContain('my own note');
    // What a person wrote into a file is theirs to commit.
    expect(git('status', '--porcelain')).toBe('?? ' + slug + '-p4.md\n');
    await commit([slug + '-p4.md']);
  });

  for (const [name, stop] of [['before its commit', 'commit'], ['after its commit', 'ledger']] as const) test(`a run stopped ${name}: what was said since follows in the same run, and a file deleted since stays deleted`, async () => {
    const sim = new OpenClawSim();
    let at: 'commit' | 'ledger' | null = null;
    const run = () => withEnv({ GBRAIN_HOME: root + '-home', DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () => runTranscriptArchive(engine, {
      mode: 'run', readers: [newReader(sim)], now: NOW, commitPaths: (_root, paths) => { if (at === 'commit') throw new Error('stopped'); return commit(paths); } }));
    const stopped = async () => {
      at = stop;
      const setConfig = engine.setConfig;
      engine.setConfig = async function (this: BrainEngine, key: string, value: string) {
        const row = key.startsWith('transcripts.archive.ledger.') ? JSON.parse(value) as { hash?: string; writing?: unknown } : null;
        if (at === 'ledger' && row?.hash && !row.writing) throw new Error('stopped');
        return setConfig.call(this, key, value);
      } as typeof engine.setConfig;
      try { await run().catch(() => {}); } finally { delete (engine as { setConfig?: unknown }).setConfig; at = null; }
    };
    const files = () => readdirSync(join(root, 'conversations/openclaw/2026-11-10')).map(f => readFileSync(join(root, 'conversations/openclaw/2026-11-10', f), 'utf8')).filter(f => f.includes(stop + ' '));
    const said = () => files().flatMap(f => f.match(/apples|berries|cherries/g) ?? []).sort();

    const kept = sim.session('agent:main:kept-' + stop, 'kept-' + stop);
    sim.say(kept, '2026-11-10T08:00:00Z', 'user', stop + ' apples');
    await stopped();
    kept.rows = [];
    sim.say(kept, '2026-11-10T09:00:00Z', 'user', stop + ' berries');
    expect((await run()).errors).toEqual([]);
    expect(said()).toEqual(['apples', 'berries']);
    expect(git('status', '--porcelain')).toBe('');
    expect((await run()).written).toBe(0);

    kept.rows = [];
    const gone = sim.session('agent:main:gone-' + stop, 'gone-' + stop);
    sim.say(gone, '2026-11-10T08:00:00Z', 'user', stop + ' cherries');
    await stopped();
    const dir = join(root, 'conversations/openclaw/2026-11-10');
    rmSync(join(dir, readdirSync(dir).find(f => readFileSync(join(dir, f), 'utf8').includes(stop + ' cherries'))!));
    git('add', '-A');
    git('commit', '-qm', 'person', '--allow-empty');
    for (let i = 0; i < 2; i++) expect((await run()).days.filter(d => d.status === 'kept').length).toBeGreaterThan(0);
    expect(said()).toEqual(['apples', 'berries']);
  });

  test('another checkout does not take files that were never committed for deleted ones', async () => {
    const sim = new OpenClawSim();
    let halt = true;
    const run = () => withEnv({ GBRAIN_HOME: root + '-home', DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () => runTranscriptArchive(engine, {
      mode: 'run', readers: [newReader(sim)], now: NOW, commitPaths: (_root, paths) => { if (halt) throw new Error('halted'); return commit(paths); } }));
    sim.say(sim.session('agent:main:two', 'two-1'), '2026-11-10T08:00:00Z', 'user', 'written elsewhere');
    const slug = (await run()).days[0]!.slug!;
    rmSync(join(root, slug + '.md'));
    const key = (await engine.executeRaw<{ key: string }>("SELECT key FROM config WHERE key LIKE 'transcripts.archive.ledger.%' AND value LIKE $1", ['%' + slug + '%']))[0]!.key;
    const row = JSON.parse((await engine.getConfig(key))!) as { writing: { filed: string } };
    expect(row.writing.filed).toBeTruthy();
    row.writing.filed = 'another:checkout';
    await engine.setConfig(key, JSON.stringify(row));
    halt = false;
    expect((await run()).errors).toEqual([]);
    expect(readFileSync(join(root, slug + '.md'), 'utf8')).toContain('written elsewhere');
  });

  for (const where of ['before the reset', 'in the part that was cut']) test(`a secret named ${where} does not make an untouched page look edited`, async () => {
    const sim = new OpenClawSim();
    const s = sim.session('agent:main:echo-' + where.length, 'echo-' + where.length);
    const token = 'tok_synth_' + '99887766554433221100';
    const run = (reader: ArchiveReader) => withEnv({ GBRAIN_HOME: root + '-home', DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () => runTranscriptArchive(engine, {
      mode: 'run', readers: [reader], now: NOW, commitPaths: (_root, paths) => commit(paths) }));
    const named = 'Authorization: Bearer ' + token;
    if (where === 'before the reset') {
      sim.say(s, '2026-11-10T08:00:00Z', 'user', named);
      sim.say(s, '2026-11-10T08:01:00Z', 'reset');
    }
    sim.say(s, '2026-11-10T08:02:00Z', 'assistant', 'Using ' + token + ' for it. ' + LONG + (where === 'before the reset' ? '' : '\n' + named));
    const slug = (await run(oldReader(sim))).days[0]!.slug!;
    const key = (await engine.executeRaw<{ key: string }>("SELECT key FROM config WHERE key LIKE 'transcripts.archive.ledger.%' AND value LIKE $1", ['%' + slug + '%']))[0]!.key;
    expect(readFileSync(join(root, slug + '.md'), 'utf8')).toContain(token);
    // An earlier release did not record its pages' fingerprints.
    const { sums: _, ...row } = JSON.parse((await engine.getConfig(key))!) as Record<string, unknown>;
    await engine.setConfig(key, JSON.stringify(row));
    expect((await run(newReader(sim))).errors).toEqual([]);
    const body = readFileSync(join(root, slug + '.md'), 'utf8');
    expect([body.includes(token), body.includes('long2999'), existsSync(join(root, slug + '-p2.md'))]).toEqual([false, true, false]);
    expect(await engine.getConfig(key)).not.toContain('kept');
  });

  test('a day from before the archive recorded its messages: an edited file stays, an untouched one gets the whole text', async () => {
    const sim = new OpenClawSim();
    const run = (reader: ArchiveReader) => withEnv({ GBRAIN_HOME: root + '-home', DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () => runTranscriptArchive(engine, {
      mode: 'run', readers: [reader], now: NOW, commitPaths: (_root, paths) => commit(paths) }));
    for (const name of ['removed', 'noted', 'untouched']) {
      const s = sim.session('agent:main:older-' + name, 'older-' + name);
      sim.say(s, '2026-11-10T08:00:00Z', 'user', name + ' question');
      sim.say(s, '2026-11-10T08:01:00Z', 'assistant', name + ' ' + LONG);
    }
    const files = new Map((await run(oldReader(sim))).days.map(d => { const file = join(root, d.slug! + '.md'); return [readFileSync(file, 'utf8').match(/removed|noted|untouched/)![0], file]; }));
    for (const { key, value } of await engine.executeRaw<{ key: string; value: string }>("SELECT key, value FROM config WHERE key LIKE 'transcripts.archive.ledger.%' AND value LIKE '%2026-11-10%'")) {
      const { ids: _, sums: __, ...row } = JSON.parse(value) as Record<string, unknown>;
      if ([...files.values()].some(f => f.endsWith(String(row.slug) + '.md'))) await engine.setConfig(key, JSON.stringify(row));
    }
    writeFileSync(files.get('removed')!, readFileSync(files.get('removed')!, 'utf8').replace(/\n\n\*\*Assistant\*\*[\s\S]*$/, '\n'));
    writeFileSync(files.get('noted')!, readFileSync(files.get('noted')!, 'utf8') + '\nmy own note\n');
    expect((await run(newReader(sim))).errors).toEqual([]);
    expect(readFileSync(files.get('removed')!, 'utf8')).not.toContain('long0');
    expect(readFileSync(files.get('noted')!, 'utf8')).toContain('my own note');
    expect(readFileSync(files.get('untouched')!, 'utf8')).toContain('long2999');
  });

  test('a file someone else put at a part number of the day stays, committed or not', async () => {
    const sim = new OpenClawSim();
    const s = sim.session('agent:main:taken', 'taken-1');
    const run = () => withEnv({ GBRAIN_HOME: root + '-home', DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () => runTranscriptArchive(engine, {
      mode: 'run', readers: [newReader(sim)], now: NOW, commitPaths: (_root, paths) => commit(paths) }));
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'taken one');
    const slug = (await run()).days[0]!.slug!;
    const mine = join(root, slug + '-p2.md');
    writeFileSync(mine, 'my own file\n');
    const first = s.rows;
    s.rows = [];
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'taken two');
    expect((await run()).errors).toEqual([]);
    s.rows = [...first, ...s.rows];
    expect((await run()).errors).toEqual([]);
    expect(readFileSync(mine, 'utf8')).toBe('my own file\n');
    for (const [part, said] of [['', 'taken one'], ['-p3', 'taken two']]) expect(readFileSync(join(root, slug + part + '.md'), 'utf8')).toContain(said!);
    expect(git('status', '--porcelain', '--', slug + '-p2.md')).toBe('?? ' + slug + '-p2.md\n');
    await commit([slug + '-p2.md']);
  });

  for (const [name, save] of [['with other line ends', (file: string) => file.replace(/\n/g, '\r\n')], ['without its header', (file: string) => file.replace(/^---\n[\s\S]*?\n---\n/, '')], ['with the text left whole under a header of their own', (file: string) => file.replace(/^---\n[\s\S]*?\n---\n/, '---\ntype: note\ntitle: Mine\nsummary: my own words\n---\n')]] as const) test(`a file edited after a run stopped right behind it stays as edited, also saved ${name}`, async () => {
    const sim = new OpenClawSim();
    const s = sim.session('agent:main:' + name, name);
    const run = () => withEnv({ GBRAIN_HOME: root + '-home', DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () => runTranscriptArchive(engine, {
      mode: 'run', readers: [newReader(sim)], now: NOW, commitPaths: (_root, paths) => commit(paths) }));
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'take this out ' + name);
    sim.say(s, '2026-11-10T08:01:00Z', 'user', 'keep this in ' + name);
    const setConfig = engine.setConfig;
    engine.setConfig = async function (this: BrainEngine, key: string, value: string) {
      if (key.startsWith('transcripts.archive.ledger.') && (JSON.parse(value) as { writing?: { filed?: string } }).writing?.filed) throw new Error('stopped');
      return setConfig.call(this, key, value);
    } as typeof engine.setConfig;
    try { await expect(run()).rejects.toThrow('stopped'); } finally { delete (engine as { setConfig?: unknown }).setConfig; }
    const dir = join(root, 'conversations/openclaw/2026-11-10');
    const files = () => readdirSync(dir).map(f => f.slice(0, -3)).sort().map(f => join(dir, f + '.md')).filter(f => readFileSync(f, 'utf8').includes(' ' + name));
    const [file] = files();
    const whole = name.includes('whole');
    writeFileSync(file!, save(whole ? readFileSync(file!, 'utf8') : readFileSync(file!, 'utf8').replace(/\*\*User\*\* \([^)]*\): take this out [^\n]*\n\n/, '')));
    const edited = readFileSync(file!, 'utf8');
    expect(edited.includes('take this out')).toBe(whole);
    expect(edited).toContain('keep this in');
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'said since ' + name);
    for (let i = 0; i < 2; i++) expect((await run()).errors).toEqual([]);
    expect(readFileSync(file!, 'utf8')).toBe(edited);
    const all = files().map(f => readFileSync(f, 'utf8')).join('\n');
    expect([...(all.match(/take this out|keep this in|said since/g) ?? [])]).toEqual([...(whole ? ['take this out'] : []), 'keep this in', 'said since']);
    await commit([file!.slice(root.length + 1)]);
  });

  test('a day archived before the source had a checkout goes on in the checkout', async () => {
    const sim = new OpenClawSim();
    const s = sim.session('agent:main:moved', 'moved-1');
    const run = () => withEnv({ GBRAIN_HOME: root + '-home', DATABASE_URL: databaseUrl, GBRAIN_DATABASE_URL: databaseUrl }, () => runTranscriptArchive(engine, {
      mode: 'run', readers: [newReader(sim)], now: NOW, commitPaths: (_root, paths) => commit(paths) }));
    sim.say(s, '2026-11-10T08:00:00Z', 'user', 'said before the checkout');
    await engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'conversations'");
    expect((await run()).write_mode).toBe('database');
    await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'conversations'", [root]);
    sim.say(s, '2026-11-10T09:00:00Z', 'user', 'said after it');
    const result = await run();
    expect([result.write_mode, result.errors.length, result.written]).toEqual(['repo', 0, 1]);
    const body = readFileSync(join(root, result.days[0]!.slug! + '.md'), 'utf8');
    for (const said of ['said before the checkout', 'said after it']) expect(body).toContain(said);
  });
});
