/**
 * #13413 and #13415: the archive keeps what was said in OpenClaw. Long messages arrive whole, what was said before a
 * reset is read too, text OpenClaw does not return makes the run fail out loud, days an earlier release archived
 * without that text are fetched again once, and nothing a person deleted or edited away comes back.
 *
 * The Gateway is test/helpers/openclaw-gateway-sim.ts. Each case runs on PGLite and, with DATABASE_URL, on Postgres,
 * writing to the database directly and through the write coordinator. Every value is synthetic.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { ARCHIVE_BACKFILL_CAP_KEY, ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled, type ArchiveReader, type ArchiveRunOpts } from '../src/core/transcripts/archive.ts';
import { ARCHIVE_BACKFILL_STATE_KEY, ARCHIVE_MAINTENANCE_FLOOR_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { openclawGatewayReader } from '../src/core/transcripts/openclaw-gateway.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { OpenClawSim, type SimSession } from './helpers/openclaw-gateway-sim.ts';
import { isolatedPersistencePostgres, persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(120_000);

const NOW = new Date('2026-11-10T23:00:00Z');
const words = (n: number, tag: string) => Array.from({ length: n }, (_, i) => tag + i).join(' ');
const LONG = words(3_000, 'long');
const HUGE = words(40_000, 'huge');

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
    return async () => {
      if (template) { await disposePersistenceConsumer(engine); await close(); }
      rmSync(dir, { recursive: true, force: true });
    };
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
    expect((await dayPages()).map(p => count(p.body, 'said after the reset') + count(p.body, 'and later still'))).toEqual([0, 2]);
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
    const upkeep = (readers: ArchiveReader[] = [newReader(sim)]) => env(async () => (await runArchiveMaintenance(engine, { runner: 'test', now: NOW, readers })).record!);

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
      expect(JSON.parse((await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY))!)).toMatchObject({ done: true, openclaw_text: 1 });
      sim.calls = [];
      expect((await upkeep()).backfill).toBeUndefined();
      expect(sim.calls.filter(([m]) => m === 'sessions.list').length).toBe(2);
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
    expect(await read(sim)).toEqual({ gaps: [], texts: [LONG] });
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
