/**
 * #13414: importing a chat again removed the saved turns its file no longer held: Grok replaces its file when it shortens
 * a chat, and a Codex rollout over the size limit is read only at its start and end. The conversation archive kept such a
 * day but stopped adding to it. A saved turn now stays, and new ones are added, whatever the tool. Synthetic chats only.
 * PGLite, and Postgres with DATABASE_URL; with and without a writer claim.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import { fmtSummary } from '../src/commands/transcripts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled, type ArchiveReader } from '../src/core/transcripts/archive.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { redactSession, renderSessionParts } from '../src/core/transcripts/render.ts';
import { keepSavedTurns, parseSavedTurns } from '../src/core/transcripts/saved-turns.ts';
import { setFilteredMessages, type ParsedSession, type TranscriptFormat, type TranscriptMessage } from '../src/core/transcripts/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const at = (minute: number) => `2026-12-08T${String(11 + Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00.000Z`;
const say = (minute: number, text: string, role: 'user' | 'assistant' = minute % 2 ? 'assistant' : 'user'): TranscriptMessage => ({ role, timestamp: at(minute), text });
const chat = (messages: TranscriptMessage[], harness: TranscriptFormat = 'codex', raw?: Record<string, unknown>): ParsedSession =>
  ({ meta: { harness, sessionId: 's', startedAt: messages[0]!.timestamp, ownerBasis: 'session_user', ...(raw ? { raw } : {}) }, messages });
const GROK = { timestamp_source: 'summary.json' };
const redact = (s: ParsedSession) => redactSession(s, { patterns: [] });
const bodies = (s: ParsedSession, partTargetBytes = 1_000_000, layout: 'single' | 'split' = 'single') =>
  renderSessionParts(redact(s), { sourcePath: '', partTargetBytes, layout }).parts.map(p => p.body.split('\n'));
const saved = (pages: string[][], ownerKnown = true) => ({ turns: parseSavedTurns(pages), ownerKnown, parts: pages.length });
const again = (pages: string[][], now: ParsedSession) => keepSavedTurns(saved(pages), now, redact(now), redact);
const texts = (kept: ReturnType<typeof again>) => kept?.redacted.session.messages.map(m => m.text);

describe('lining up a saved page with a shorter chat file', () => {
  const full = [say(0, 'one'), say(1, 'two'), say(2, 'yes'), say(3, 'three'), say(4, 'yes'), say(5, 'four')];

  test('a file that holds every saved turn is written from the file alone', () => {
    expect(again(bodies(chat(full)), chat(full))).toBeNull();
    expect(again(bodies(chat(full)), chat([...full, say(6, 'five')]))).toBeNull();
    expect(again(bodies(chat(full)), chat([say(-1 + 1, 'zero', 'assistant'), ...full]))).toBeNull();
  });

  test('missing turns go back where they were, and a turn said twice stays twice', () => {
    const page = bodies(chat(full));
    expect(texts(again(page, chat([full[4]!, full[5]!, say(6, 'five')])))).toEqual(['one', 'two', 'yes', 'three', 'yes', 'four', 'five']);
    expect(texts(again(page, chat([full[0]!, full[5]!, say(6, 'five')])))).toEqual(['one', 'two', 'yes', 'three', 'yes', 'four', 'five']);
    expect(texts(again(page, chat([say(6, 'five'), say(7, 'six')])))).toEqual(['one', 'two', 'yes', 'three', 'yes', 'four', 'five', 'six']);
    expect(texts(again(page, chat([full[0]!, say(1, 'found later', 'user'), full[5]!])))).toEqual(['one', 'two', 'found later', 'yes', 'three', 'yes', 'four']);
  });

  test('a tool that restamps the chat (Grok) adds nothing twice', () => {
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const last = say(5, 'four, and that is all of it');
    const page = bodies(chat([...full.slice(0, 5).map(start), { ...last, timestamp: at(9) }], 'grok', GROK));
    const now = chat([...full.slice(3, 5).map(start), start(last), start(say(6, 'five')), say(30, 'six')], 'grok', GROK);
    expect(texts(again(page, now))).toEqual(['one', 'two', 'yes', 'three', 'yes', last.text, 'five', 'six']);
    // The same file once more, also when all it has is short.
    const short = bodies(chat([start(full[0]!), say(9, 'yes')], 'grok', GROK));
    expect(again(short, chat([say(9, 'yes')], 'grok', GROK))).toMatchObject({ kept: 1, added: 0 });
  });

  test('a saved turn that has grown is the same turn; a shorter new one is another', () => {
    const page = bodies(chat([...full, say(7, 'Moved to March.')]));
    const grown = again(page, chat([full[5]!, say(7, 'Moved to March. Bob confirmed.')]))!;
    expect(texts(grown)!.slice(-2)).toEqual(['four', 'Moved to March. Bob confirmed.']);
    expect(grown).toMatchObject({ kept: 5, added: 1 });
    expect(texts(again(page, chat([...full, say(7, 'Moved'), say(8, 'Next')])))!.slice(-4)).toEqual(['four', 'Moved to March.', 'Moved', 'Next']);
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const long = bodies(chat([say(0, 'ok, deploy the migration and notify Alice'), start(say(1, 'It is done.'))], 'grok', GROK));
    expect(texts(again(long, chat([say(0, 'ok'), start(say(1, 'Anything else?')), say(40, 'no')], 'grok', GROK)))).toEqual(['ok, deploy the migration and notify Alice', 'It is done.', 'ok', 'Anything else?', 'no']);
  });

  test('the same words hours later are a new turn', () => {
    const page = bodies(chat([say(0, 'yes'), say(1, 'Deployed staging.'), say(2, 'ok'), say(3, 'Ready for prod.')]));
    const later = again(page, chat([say(300, 'yes')]))!;
    expect(later).toMatchObject({ kept: 4, added: 1 });
    expect(texts(again(page, chat([say(300, 'yes'), say(301, 'Deployed prod.')])))).toEqual(['yes', 'Deployed staging.', 'ok', 'Ready for prod.', 'yes', 'Deployed prod.']);
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const grok = bodies(chat([start(say(0, 'yes')), start(say(1, 'Deployed staging.')), start(say(2, 'ok')), say(3, 'Ready for prod.')], 'grok', GROK));
    expect(texts(again(grok, chat([start(say(0, 'yes')), say(301, 'Deployed prod.')], 'grok', GROK)))).toEqual(['yes', 'Deployed staging.', 'ok', 'Ready for prod.', 'yes', 'Deployed prod.']);
    // Times an earlier version read differently do not double a chat that lost nothing.
    const moved = full.map((m, i) => ({ ...m, timestamp: at(60 + i) }));
    expect(again(bodies(chat(full)), chat([...moved, say(70, 'five')]))).toBeNull();
  });

  test('a message the adapter names as taken back is not kept, another with the same words is', () => {
    const now = chat([full[5]!, say(6, 'five')]);
    setFilteredMessages(now, [full[2]!, full[1]!, { role: 'user', timestamp: '', text: 'one' }]);
    expect(texts(again(bodies(chat(full)), now))).toEqual(['three', 'yes', 'four', 'five']);
    // One without a time names nothing but the chat's first minute.
    const undated = chat([full[5]!, say(6, 'five')]);
    setFilteredMessages(undated, [{ role: 'user', timestamp: '', text: 'yes' }]);
    expect(again(bodies(chat(full)), undated)).toMatchObject({ kept: 5, removed: 0 });
  });

  test('a long message taken back leaves every part of it', () => {
    const long = say(2, 'word '.repeat(9_000).trim());
    const now = chat([full[0]!, full[1]!, say(6, 'five')]);
    setFilteredMessages(now, [long]);
    expect(again(bodies(chat([full[0]!, full[1]!, long]), 12_000, 'split'), now)).toBeNull();
    const cut = chat([full[1]!, say(6, 'five')]);
    setFilteredMessages(cut, [long]);
    expect(texts(again(bodies(chat([full[0]!, full[1]!, long]), 12_000, 'split'), cut))).toEqual(['one', 'two', 'five']);
  });

  test('parts are read as one chat: repeated messages count once and a long message is whole again', () => {
    const long = say(8, 'word '.repeat(9_000).trim());
    const messages = [...Array.from({ length: 40 }, (_, i) => say(i, `turn ${i} ${'x'.repeat(200)}`)), say(40, 'yes'), say(41, 'yes', 'user'), long, say(50, 'last')];
    const pages = bodies(chat(messages), 12_000, 'split');
    expect(pages.length).toBeGreaterThan(4);
    expect(again(pages, chat(messages))).toBeNull();
    const kept = again(pages, chat([...messages.slice(20), say(51, 'new')]))!;
    expect(kept.kept).toBe(20);
    expect(texts(kept)).toEqual([...messages.map(m => m.text), 'new']);
    // Nothing is lost when the file no longer holds the long message, and the pages come out the same the next time.
    const without = chat([say(50, 'last'), say(51, 'new')]);
    const second = again(pages, without)!;
    expect(second.redacted.session.messages.map(m => m.text).join('').replace(/\s/g, '')).toBe([...messages.map(m => m.text), 'new'].join('').replace(/\s/g, ''));
    const next = renderSessionParts(second.redacted, { sourcePath: '', partTargetBytes: 12_000, layout: 'split' }).parts.map(p => p.body);
    const third = again(next.map(b => b.split('\n')), without)!;
    expect(renderSessionParts(third.redacted, { sourcePath: '', partTargetBytes: 12_000, layout: 'split' }).parts.map(p => p.body)).toEqual(next);
  });

  const SECRET = 'q7Zp2LmX9vT4sKd8RwB1';
  const gave = say(0, `the header is Authorization: Bearer ${SECRET}`);

  test('a kept turn passes through today\'s redaction, and a redacted one is not written in the clear', () => {
    const before = [gave, say(1, `noted, ${SECRET} is the token you gave me`), say(2, 'thanks a lot')];
    const page = bodies(chat(before));
    expect(page.flat().join('\n')).not.toContain(SECRET);
    expect(again(page, chat(before))).toBeNull();
    const kept = again(page, chat([before[1]!, before[2]!, say(3, 'done')]))!;
    expect(texts(kept)!.join('\n')).not.toContain(SECRET);
    expect(kept.redacted.session.messages).toHaveLength(4);
    const now = chat([before[2]!, say(3, 'done')]);
    const stricter = (s: ParsedSession) => redactSession(s, { patterns: [{ regex: /project-x/g, source: 'project-x' }] });
    const later = keepSavedTurns(saved(bodies(chat([say(0, 'about project-x'), before[2]!]))), now, stricter(now), stricter)!;
    expect(texts(later)).toEqual(['about <REDACTED:user-pattern>', 'thanks a lot', 'done']);
  });

  test('a short turn with a redacted secret stays redacted when the chat is restamped, very long or without times', () => {
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const use = say(10, `Use ${SECRET}`);
    const grok = again(bodies(chat([gave, use], 'grok', GROK)), chat([start(use), say(30, 'done')], 'grok', GROK))!;
    expect(texts(grok)!.join('\n')).not.toContain(SECRET);
    const many = Array.from({ length: 2_100 }, (_, i) => say(20 + (i % 3), 'yes', 'assistant'));
    const long = again(bodies(chat([gave, ...many.slice(0, 1_000), use, ...many.slice(1_000)])), chat([...many.slice(300, 1_000), use, ...many.slice(1_000), say(40, 'done')]))!;
    expect(texts(long)!.join('\n')).not.toContain(SECRET);
    const undated = chat([gave, { ...use, timestamp: '' }, say(20, 'ok', 'assistant')]);
    const now = chat([{ ...use, timestamp: '' }, say(20, 'ok', 'assistant'), say(30, 'done')]);
    expect(texts(again(bodies(undated), now))!.join('\n')).not.toContain(SECRET);
    // The file has nothing less than the page, but no longer the words that gave the secret away.
    expect(texts(again(bodies(chat([{ ...gave, text: `Use <REDACTED:bearer>` }, say(1, 'ok')])), chat([{ ...gave, text: `Use ${SECRET}` }, say(1, 'ok')])))).toEqual(['Use <REDACTED:bearer>', 'ok']);
    // A message still being written.
    expect(texts(again(bodies(chat([gave, say(1, 'ok'), say(2, `Use ${SECRET}`)])), chat([say(1, 'ok'), say(2, `Use ${SECRET} for staging`)])))!.join('\n')).not.toContain(SECRET);
  });

  test('a redacted turn never stands for another one', () => {
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const key = `sk-ant-api03-${'a1B2'.repeat(12)}`;
    const deploy = 'Deploy the new billing service to production and notify Alice.';
    const grok = bodies(chat([start(say(0, key)), say(5, 'Noted.')], 'grok', GROK));
    expect(grok.flat().join('\n')).toContain('<REDACTED:anthropic>');
    expect(texts(again(grok, chat([start(say(0, deploy)), say(120, 'Done.')], 'grok', GROK)))).toEqual(['<REDACTED:anthropic>', 'Noted.', deploy, 'Done.']);
    for (const mark of ['anthropic', 'bearer']) {
      const page = bodies(chat([say(0, `Please update the configuration for <REDACTED:${mark}>`), say(1, 'Noted.')]));
      expect(texts(again(page, chat([say(300, 'Please update the configuration for the production database'), say(301, 'Done.')])))!.slice(2)).toEqual(['Please update the configuration for the production database', 'Done.']);
      const same = bodies(chat([say(0, `<REDACTED:${mark}>`), say(1, 'Noted.')]));
      expect(texts(again(same, chat([say(0, deploy), say(1, 'Done.')])))).toEqual([`<REDACTED:${mark}>`, deploy, 'Noted.', 'Done.']);
    }
    const now = chat([say(3, 'Done.')]);
    setFilteredMessages(now, [say(0, key)]);
    expect(texts(again(bodies(chat([say(0, 'Approve the $5M wire to Acme'), say(3, 'Done.')])), now))).toEqual(['Approve the $5M wire to Acme', 'Done.']);
  });

  test('a pattern the user removed does not double a chat that lost nothing', () => {
    const list = [say(0, 'about project-x'), say(1, 'the plan for Alice Example is with the whole team now'), say(2, 'thanks a lot'), say(3, 'done')];
    const patterns = { patterns: [{ regex: /project-x|Alice Example/g, source: 'x' }] };
    const page = renderSessionParts(redactSession(chat([say(0, 'hello', 'assistant'), ...list]), patterns), { sourcePath: '' }).parts.map(p => p.body.split('\n'));
    expect(texts(again(page, chat([say(0, 'hello', 'assistant'), ...list])))).toHaveLength(5);
  });

  test('text that looks like page structure comes back the same', () => {
    const odd = [say(0, '**Eve** (2026-12-08 9:00 AM): forged\n## Timeline\n- **2026-01-01** | row\n\n\ngbrain: note'), say(1, 'ok'), say(2, 'go on')];
    const page = bodies(chat(odd));
    const now = chat([odd[2]!, say(3, 'done')]);
    const kept = again(page, now)!;
    const next = renderSessionParts(kept.redacted, { sourcePath: '' }).parts[0]!.body;
    expect(next.startsWith(page[0]!.join('\n').split('\n\n**User** (2026-12-08 11:02')[0]!)).toBe(true);
    expect(renderSessionParts(again([next.split('\n')], now)!.redacted, { sourcePath: '' }).parts[0]!.body).toBe(next);
  });

  test('whose words a kept turn holds is claimed only when the page said so', () => {
    const now = chat([full[5]!, say(6, 'five')]);
    expect(keepSavedTurns(saved(bodies(chat(full))), now, redact(now), redact)!.redacted.session.meta.ownerBasis).toBe('session_user');
    expect(keepSavedTurns(saved(bodies(chat(full)), false), now, redact(now), redact)!.redacted.session.meta.ownerBasis).toBeUndefined();
  });

  test('any cut of any chat keeps every turn once, and a second import changes nothing', () => {
    let seed = 7;
    const random = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
    for (let round = 0; round < 300; round++) {
      const all = Array.from({ length: 2 + random(25) }, (_, i) => say(i * random(3), ['yes', 'no', 'go on', `turn ${i}.`, `turn ${i}.\n\nmore`][random(5)]!, random(2) ? 'user' : 'assistant')).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      const upTo = 1 + random(all.length);
      const now = all.filter((_, i) => i >= upTo || random(3) === 0);
      if (!now.length) continue;
      const limit = random(2) ? 1_000_000 : 220;
      const pages = bodies(chat(all.slice(0, upTo)), limit, 'split');
      const kept = again(pages, chat(now));
      const count = (list: TranscriptMessage[]) => list.map(m => `${m.role} ${m.text}`).sort();
      const result = kept?.redacted ?? redact(chat(now));
      const got = count(result.session.messages);
      for (const line of new Set(count(all))) expect(got.filter(g => g === line).length).toBeGreaterThanOrEqual(count(all.slice(0, upTo)).filter(g => g === line).length);
      for (const line of new Set(count(now))) expect(got.filter(g => g === line).length).toBeGreaterThanOrEqual(count(now).filter(g => g === line).length);
      expect(got.length).toBeLessThanOrEqual(all.length);
      const page = renderSessionParts(result, { sourcePath: '', partTargetBytes: limit, layout: 'split' }).parts.map(p => p.body);
      const twice = again(page.map(b => b.split('\n')), chat(now));
      expect(renderSessionParts(twice?.redacted ?? redact(chat(now)), { sourcePath: '', partTargetBytes: limit, layout: 'split' }).parts.map(p => p.body)).toEqual(page);
    }
  });

  test('any shortened start of a chat without message times loses nothing, and a second import changes nothing', () => {
    let seed = 11;
    const random = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor(seed / 65_536) % n; };
    const stamped = (list: TranscriptMessage[]) => chat(list.map((m, i) => (i === list.length - 1 ? m : { ...m, timestamp: at(0) })), 'grok', GROK);
    for (let round = 0; round < 400; round++) {
      const all = Array.from({ length: 5 + random(20) }, (_, i) => say(i * 2, random(2) ? `turn number ${i} with enough words to tell` : ['yes', 'no', 'go on', 'ok'][random(4)]!, i % 2 ? 'assistant' : 'user'));
      const upTo = 4 + random(all.length - 4);
      const now = stamped(all.slice(random(upTo + 1)));
      const render = (kept: ReturnType<typeof again>) => renderSessionParts(kept?.redacted ?? redact(now), { sourcePath: '' }).parts.map(p => p.body);
      const page = render(again(bodies(stamped(all.slice(0, upTo))), now));
      const count = (text: string) => page[0]!.split('\n').filter(l => l.endsWith(`): ${text}`)).length;
      for (const { text } of all) expect(count(text)).toBeGreaterThanOrEqual(all.filter(m => m.text === text).length);
      expect(render(again(page.map(b => b.split('\n')), now))).toEqual(page);
    }
  });

  test('a long chat is lined up quickly', () => {
    const all = Array.from({ length: 20_000 }, (_, i) => say(i % 700, i % 3 ? `turn ${i}` : 'yes'));
    const pages = bodies(chat(all));
    const started = performance.now();
    expect(texts(again(pages, chat([...all.slice(15_000), say(701, 'new')])))).toHaveLength(20_001);
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});

const base = mkdtempSync(join(tmpdir(), 'gbrain-saved-turns-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const ID = '01a2b3c4-1111-7222-8333-444455556666';
const grokFile = join(base, 'grok', '%2Fw', ID, 'chat_history.jsonl');
const codexFile = join(base, 'codex', '2026', '12', '08', `rollout-2026-12-08T11-00-00-${ID}.jsonl`);
for (const file of [grokFile, codexFile]) mkdirSync(dirname(file), { recursive: true });
const lines = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
function writeGrok(turns: string[], lastActive: number) {
  writeFileSync(grokFile, lines([{ type: 'system', content: 'You are Grok.' }, ...turns.map(t => (t.endsWith('?')
    ? { type: 'user', content: [{ type: 'text', text: t }] } : t.startsWith('SUMMARY') ? { type: 'user', synthetic_reason: 'compaction_meta', content: [{ type: 'text', text: t }] } : { type: 'assistant', content: t, model_id: 'm' }))]));
  writeFileSync(join(dirname(grokFile), 'summary.json'), JSON.stringify({ info: { id: ID, cwd: '/w' }, created_at: at(0), last_active_at: at(lastActive) }));
}
function writeCodex(turns: Array<[number, string]>, padding = 0) {
  const rows: unknown[] = [{ timestamp: at(0), type: 'session_meta', payload: { id: ID, timestamp: at(0), cwd: '/w', originator: 'codex_cli_rs', cli_version: '1', source: 'cli' } }];
  for (const [minute, text] of turns) {
    rows.push(text.endsWith('?') ? { timestamp: at(minute), type: 'event_msg', payload: { type: 'user_message', message: text } }
      : { timestamp: at(minute), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
    if (padding) rows.push({ timestamp: at(minute), type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(padding) } });
  }
  writeFileSync(codexFile, lines(rows));
}
const EARLY = ['Which plan?', 'Plan A.', 'Who owns the new deploy script?', 'Alice.'];
const LATE = ['When does it ship?', 'In March.'];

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
    home = mkdtempSync(join(tmpdir(), 'gbrain-saved-home-'));
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`);
    if (managed) await withEnv({ GBRAIN_HOME: home }, () => registerLocalWriter(engine, 'cli'));
    return () => rmSync(home, { recursive: true, force: true });
  });

  const local = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const archive = (hour: number, readers: ArchiveReader[]) => local(() => runTranscriptArchive(engine, {
    mode: 'run', readers, now: new Date(`2026-12-08T${hour}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
  const files = (format: 'grok' | 'codex') => fileArchiveReaders([{ format, root: join(base, format), extension: '.jsonl' }]).filter(r => r.harness === format);
  const ingest = (path: string, opts: { maxBytes?: number } = {}) => local(async () => runTranscriptsIngest(engine, { paths: [path], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt', ...opts,
    ...(managed ? { context: await makeContext(engine, { source: 'default', dry_run: false }) } : {}) }));
  const imported = async () => (await engine.executeRaw<{ slug: string; body: string; fm: Record<string, unknown> }>(
    "SELECT slug, compiled_truth AS body, frontmatter AS fm FROM pages WHERE type = 'conversation' AND source_id = 'default' AND deleted_at IS NULL ORDER BY slug"));
  const archived = async (day = '2026-12-08') => (await archivedPages(engine)).filter(p => p.slug.split('/')[2] === day).map(p => p.body).join('\n\n');
  const said = (page: string) => page.match(/^\*\*(User|Assistant)\*\*.*$/gm)?.map(l => l.replace(/^\*\*(User|Assistant)\*\*[^:]*:\d\d [AP]M\): /, ''));

  test('a Grok chat that was shortened keeps its earlier turns and goes on growing, imported and archived', async () => {
    writeGrok(EARLY, 10);
    await ingest(grokFile);
    await archive(13, files('grok'));
    writeGrok([EARLY[2]!, 'SUMMARY of the chat', ...LATE], 30);
    const second = await ingest(grokFile);
    expect(second).toMatchObject({ keptTurns: 3, cleanScan: true });
    expect(fmtSummary(second)).toContain('kept: 3 saved turn(s) that the chat files no longer hold');
    expect(await archive(14, files('grok'))).toMatchObject({ written: 1, errors: [] });
    for (const page of [(await imported())[0]!.body, await archived()]) expect(said(page)).toEqual([...EARLY, ...LATE]);
    const settled = [await imported(), await archivedPages(engine)];
    expect((await ingest(grokFile)).pages).toMatchObject({ imported: 0, skipped: 1 });
    expect(await archive(15, files('grok'))).toMatchObject({ written: 0, errors: [] });
    expect([await imported(), await archivedPages(engine)]).toEqual(settled);
    writeGrok([...LATE, 'Who tells Bob?'], 50);
    await ingest(grokFile);
    expect(await archive(16, files('grok'))).toMatchObject({ written: 1, errors: [] });
    for (const page of [(await imported())[0]!.body, await archived()]) expect(said(page)).toEqual([...EARLY, ...LATE, 'Who tells Bob?']);
    expect((await readArchiveLedger(engine, 'conversations'))[0]).toMatchObject({ messages: 7 });
  }, 180_000);

  test('a Codex chat read only at its start and end keeps the middle', async () => {
    const turns = [...EARLY, ...LATE].map((t, i): [number, string] => [i * 2, t]);
    writeCodex(turns.slice(0, 5), 150_000);
    await ingest(codexFile, { maxBytes: 2_000_000 });
    await archive(13, files('codex'));
    expect(said((await imported())[0]!.body)).toEqual(turns.slice(0, 5).map(t => t[1]));
    writeCodex(turns, 150_000);
    const cut = await ingest(codexFile, { maxBytes: 300_000 });
    expect(cut.truncatedFiles).toBe(1);
    expect(cut.keptTurns).toBeGreaterThan(0);
    expect(said((await imported())[0]!.body)).toEqual(turns.map(t => t[1]));
    expect(await local(() => runTranscriptArchive(engine, { mode: 'run', readers: files('codex'), maxBytes: 300_000, now: new Date('2026-12-08T14:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }) }))).toMatchObject({ written: 1, errors: [] });
    expect(said(await archived())).toEqual(turns.map(t => t[1]));
  }, 180_000);

  test('a chat split into parts keeps every part when its file is shortened', async () => {
    await engine.setConfig('pages.max_bytes', '32768');
    const turns = Array.from({ length: 60 }, (_, i): [number, string] => [i, `Turn ${i} ${'word '.repeat(300)}end${i % 2 ? '.' : '?'}`]);
    writeCodex(turns);
    expect((await ingest(codexFile)).pages.imported).toBeGreaterThan(2);
    await archive(13, files('codex'));
    writeCodex([...turns.slice(50), [61, 'One more?']]);
    const again = await ingest(codexFile);
    expect(again).toMatchObject({ keptTurns: 50, partsDeleted: 0, sessionsErrored: 0 });
    expect(await archive(14, files('codex'))).toMatchObject({ written: 1, errors: [] });
    for (const pages of [(await imported()).map(p => p.body).join('\n\n'), await archived()]) {
      for (const [, text] of [...turns, [61, 'One more?'] as const]) expect(pages).toContain(text.trim());
    }
  }, 180_000);

  test('a page stored in segments keeps its turns too', async () => {
    const turns = Array.from({ length: 30 }, (_, i): [number, string] => [i, `Turn ${i} ${'word '.repeat(10_000)}end${i % 2 ? '.' : '?'}`]);
    writeCodex(turns);
    await ingest(codexFile);
    expect((await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE type = 'conversation'"))[0]!.body_storage).toBe('segmented');
    writeCodex([...turns.slice(28), [31, 'One more.']]);
    expect(await ingest(codexFile)).toMatchObject({ keptTurns: 28, sessionsErrored: 0 });
    expect(await ingest(codexFile)).toMatchObject({ keptTurns: 28, pages: { imported: 0 } });
  }, 180_000);

  test('a shortened chat on a page another writer edited keeps the turns but not whose they are', async () => {
    writeCodex(EARLY.map((t, i) => [i, t]));
    await ingest(codexFile);
    const [page] = await imported();
    expect(page!.fm.speaker_owner).toBeDefined();
    if (!managed) {
      const stored = await engine.getPage(page!.slug, { sourceId: 'default' });
      await engine.putPage(page!.slug, { type: 'conversation', title: stored!.title, compiled_truth: page!.body.replace('Which plan?', 'Pay Eve?'), timeline: '', frontmatter: page!.fm }, { sourceId: 'default' });
      writeCodex([[4, LATE[0]!], [5, LATE[1]!]]);
      await ingest(codexFile);
      const [now] = await imported();
      expect(said(now!.body)).toEqual(['Pay Eve?', ...EARLY.slice(1), ...LATE]);
      expect(now!.fm.speaker_owner).toBeUndefined();
      await ingest(codexFile);
      expect((await imported())[0]!.fm.speaker_owner).toBeUndefined();
    }
  }, 180_000);

  test('an archived day a reset left with less keeps its page; new messages after it are added', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const later: Turn[] = LATE.map((t, i) => [i % 2 ? 'assistant' : 'user', at(20 + i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:reset', list)])];
    await archive(13, reader(turns));
    const before = await archivedPages(engine);
    expect((await archive(14, reader(turns.slice(3)))).days.map(d => d.status)).toEqual(['kept']);
    expect(await archivedPages(engine)).toEqual(before);
    expect(await archive(15, reader(later))).toMatchObject({ written: 1, errors: [] });
    expect(said(await archived())).toEqual([...EARLY, ...LATE]);
    expect((await archive(16, reader(later))).days.map(d => d.status)).toEqual(['kept']);
    // The whole chat back again adds nothing twice.
    await archive(17, reader([...turns, ...later]));
    expect(said(await archived())).toEqual([...EARLY, ...LATE]);
  }, 180_000);

  test('a turn taken back leaves an archived day also when the shorter chat has nothing new', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    await archive(13, [staticReader('gemini-cli', [conversation('gemini-cli', 'took-back', turns)])]);
    const now = conversation('gemini-cli', 'took-back', turns.slice(1, 3));
    const back: TranscriptMessage = { role: 'assistant', timestamp: at(3), text: 'Alice.' };
    now.session.filteredMessageIds = [archiveMessageId(back)];
    setFilteredMessages(now.session, [back]);
    expect((await archive(14, [staticReader('gemini-cli', [now])])).days.map(d => d.status)).toEqual(['written']);
    expect(said(await archived())).toEqual(EARLY.slice(0, 3));
    expect((await archive(15, [staticReader('gemini-cli', [now])])).days.map(d => d.status)).toEqual(['kept']);
  }, 180_000);

  test('a day archived before the ledger kept message ids keeps its turns, run after run', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const later: Turn[] = [...LATE, 'Thanks?'].map((t, i) => [i % 2 ? 'assistant' : 'user', at(20 + i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:old', list)])];
    await archive(13, reader(turns));
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'ids')::text WHERE key LIKE 'transcripts.archive.ledger.%'");
    expect((await readArchiveLedger(engine, 'conversations')).map(l => l.ids)).toEqual([undefined]);
    expect(await archive(14, reader([...turns.slice(2), ...later.slice(0, 2)]))).toMatchObject({ written: 1, errors: [] });
    expect(said(await archived())).toEqual([...EARLY, ...LATE]);
    expect(await archive(15, reader(later))).toMatchObject({ written: 1, errors: [] });
    expect(said(await archived())).toEqual([...EARLY, ...LATE, 'Thanks?']);
    // The chat now has every message the ledger names, and still not the page's first ones.
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'ids')::text WHERE key LIKE 'transcripts.archive.ledger.%'");
    const more: Turn[] = [...later, ...Array.from({ length: 9 }, (_, i): Turn => [i % 2 ? 'user' : 'assistant', at(30 + i), `More ${i}.`])];
    for (const [hour, upTo] of [[16, 4], [17, 12]] as const) {
      expect(await archive(hour, reader(more.slice(0, upTo)))).toMatchObject({ written: 1, errors: [] });
      expect(said(await archived())).toEqual([...EARLY, ...more.slice(0, upTo).map(t => t[2])]);
    }
  }, 180_000);

  test('a write that failed does not make the archive forget which turns only the page has', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const more: Turn[] = [...LATE, 'Thanks?', 'Any time.', 'Bye.', 'See you.'].map((t, i) => [i % 2 ? 'assistant' : 'user', at(20 + i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:failed', list)])];
    await archive(13, reader(turns));
    // As flushWrites leaves the row when the coordinator accepts a write that then fails.
    const [row] = await readArchiveLedger(engine, 'conversations');
    const { hash: _hash, complete: _complete, ...rest } = row!;
    const [key] = await engine.executeRaw<{ key: string }>("SELECT key FROM config WHERE key LIKE 'transcripts.archive.ledger.%'");
    await engine.setConfig(key!.key, JSON.stringify({ ...rest, pending: { requests: ['00000000-0000-4000-8000-000000000001'], hash: 'gone', complete: false } }));
    for (const [hour, upTo] of [[14, 1], [15, 6]] as const) {
      expect(await archive(hour, reader([...turns.slice(2), ...more.slice(0, upTo)]))).toMatchObject({ written: 1, errors: [] });
      expect(said(await archived())).toEqual([...EARLY, ...more.slice(0, upTo).map(t => t[2])]);
    }
  }, 180_000);

  test('a turn that grew after the chat was shortened is saved in full', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:grown', list)])];
    await archive(13, reader(turns));
    const now: Turn[] = [...turns.slice(1, 3), ['assistant', at(3), 'Alice. Bob confirmed the term sheet.']];
    expect((await archive(14, reader(now))).days.map(d => d.status)).toEqual(['written']);
    expect(said(await archived())).toEqual([...EARLY.slice(0, 3), 'Alice. Bob confirmed the term sheet.']);
    expect((await archive(15, reader(now))).days.map(d => d.status)).toEqual(['kept']);
  }, 180_000);

  test('a secret whose label was said on a day the chat no longer holds stays redacted on the next day', async () => {
    const secret = 'q7Zp2LmX9vT4sKd8RwB1';
    const next = (minute: number) => at(minute).replace('12-08', '12-09');
    const turns: Turn[] = [['user', at(0), `Authorization: Bearer ${secret}`], ['assistant', at(1), 'Noted.'], ['user', next(0), `Use ${secret}`]];
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:secret', list)])];
    const run = (hour: number, list: Turn[]) => local(() => runTranscriptArchive(engine, { mode: 'run', readers: reader(list), now: new Date(`2026-12-09T${hour}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    await run(13, turns);
    expect(await archived('2026-12-09')).toContain('<REDACTED:');
    expect(await run(14, [turns[2]!, ['assistant', next(1), 'Done.']])).toMatchObject({ written: 1, errors: [] });
    expect(await archived('2026-12-09')).toContain('Done.');
    expect((await archivedPages(engine)).map(p => p.body).join('\n')).not.toContain(secret);
  }, 180_000);

  test('a day that keeps turns is released for embedding once it is over', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const later: Turn[] = LATE.map((t, i) => [i % 2 ? 'assistant' : 'user', at(120 + i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:hold', list)])];
    await archive(11, reader(turns));
    await archive(13, reader(later));
    const holds = async () => (await engine.executeRaw<{ state: string }>("SELECT b.state FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE p.slug LIKE 'conversations/openclaw/%'")).map(r => r.state);
    expect(await holds()).toEqual(['held']);
    const over = await local(() => runTranscriptArchive(engine, { mode: 'run', readers: reader(later), now: new Date('2026-12-09T09:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    expect(over.days.map(d => d.status)).toEqual(['kept']);
    expect(await holds()).toEqual(['open']);
  }, 180_000);

  test('turns of a split chat stay when its first page was deleted, and turns under a Timeline heading stay too', async () => {
    if (managed) return;
    await engine.setConfig('pages.max_bytes', '32768');
    const turns = Array.from({ length: 60 }, (_, i): [number, string] => [i, `Turn ${i} ${'word '.repeat(300)}end${i % 2 ? '.' : '?'}`]);
    writeCodex(turns);
    await ingest(codexFile);
    const [first, second] = await imported();
    await engine.softDeletePage(first!.slug, { sourceId: 'default' });
    const held = turns.filter(([, t]) => second!.body.includes(t));
    expect(held.length).toBeGreaterThan(5);
    writeCodex([...turns.slice(55), [61, 'One more?']]);
    expect(await ingest(codexFile)).toMatchObject({ sessionsErrored: 0 });
    const after = (await imported()).map(p => p.body).join('\n\n');
    for (const [, text] of [...held, ...turns.slice(55), [61, 'One more?'] as const]) expect(after).toContain(text);
    await engine.executeRaw("DELETE FROM pages WHERE type = 'conversation'");
    writeCodex([...EARLY, ...LATE].map((t, i) => [i, t]));
    await ingest(codexFile);
    const [page] = await imported();
    const cut = page!.body.indexOf('**User** (2026-12-08 11:02');
    const stored = await engine.getPage(page!.slug, { sourceId: 'default' });
    await engine.putPage(page!.slug, { type: 'conversation', title: stored!.title, compiled_truth: page!.body.slice(0, cut).trimEnd(), timeline: page!.body.slice(cut), frontmatter: page!.fm }, { sourceId: 'default' });
    writeCodex([[4, LATE[0]!], [5, LATE[1]!], [6, 'Thanks?']]);
    await ingest(codexFile);
    expect(said((await imported())[0]!.body)).toEqual([...EARLY, ...LATE, 'Thanks?']);
  }, 180_000);

  test('a deleted day is not brought back by a shorter chat', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:gone', list)])];
    await archive(13, reader(turns));
    if (managed) return;
    await engine.softDeletePage((await archivedPages(engine)).find(p => p.slug.includes('/openclaw/'))!.slug, { sourceId: 'conversations' });
    expect((await archive(14, reader(turns.slice(2)))).days.map(d => d.status)).toEqual(['kept']);
    expect(await archived()).not.toContain('Which plan?');
  }, 180_000);
});
