/**
 * Importing a chat, the conversation archive and `gbrain import --calls` replaced every email address and one agent's
 * name in what the user had said, with the list meant for skills that get published. Those words now stay; passwords,
 * keys and the user's own patterns are still replaced. A page an earlier version saved gets the words back when its
 * source is imported again, and keeps what was added to it. Synthetic chats only. PGLite, and Postgres with DATABASE_URL.
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import { runCallImport } from '../src/commands/import-calls.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { DEFAULT_PRIVATE_PATTERNS, loadPatterns } from '../src/core/skillpack/harvest-lint.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { redactAgain } from '../src/core/transcripts/known-secrets.ts';
import { addScanOnlyTurn, LOGIN_RULE, redactSession, setScanOnlyTurns } from '../src/core/transcripts/render.ts';
import { asBefore, hasLostLogin, keepSavedTurns } from '../src/core/transcripts/saved-turns.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';
import { testBackends } from './helpers/test-backends.ts';
import { conversation, openTranscriptEngine, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const AGENT = 'Winter' + 'mute';
const KEY = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const at = (minute: number) => `2026-12-08T11:0${minute}:00.000Z`;
const TURNS: Turn[] = [
  ['user', at(0), `${AGENT}, write to alice@acme-example.test and see #garden and #4217.`],
  ['assistant', at(1), 'Sent to alice@acme-example.test. Bob is at bob@widget-co.example.'],
  ['user', at(2), `The staging password: hunter2-lettuce and the key ${KEY}. Project bluebird-7 is next.`],
];
const KEPT = [TURNS[0]![2], TURNS[1]![2], 'Project bluebird-7 is next.'];
const SECRETS = ['hunter2-lettuce', KEY];
/** Said in one message; the words before the `@` are the login's, not anybody's address. */
const LOGINS = ['Mail goes out by smtp://alice:hunter2lettuce01@mail.example.test:587 now.', 'curl -x alice:hunter2lettuce02@proxy.example.test:8080 http://example.test',
  'my password is lettuce@03.example', 'Ask carol@acme-example.test'];
const LOGINS_SHOWN = ['smtp://alice:<REDACTED:user-pattern>:587 now.', 'curl -x alice:<REDACTED:user-pattern>:8080', 'my password is <REDACTED:user-pattern>', 'Ask carol@acme-example.test'];
const LOGIN_WORDS = ['hunter2lettuce01', 'hunter2lettuce02', 'lettuce@03'];
const NOTE = 'My own note: Alice prefers mail.';

test('the check for published skills keeps its list', () => {
  const text = `${AGENT} alice@acme-example.test see #garden`;
  expect(loadPatterns().map(p => p.source)).toEqual(DEFAULT_PRIVATE_PATTERNS);
  expect(loadPatterns().filter(p => text.match(p.regex))).toHaveLength(3);
});

for (const backend of testBackends()) describe(`[${backend}] saved chats`, () => {
  let engine: BrainEngine;
  let reset: () => Promise<void>;
  let close: () => Promise<void>;
  let home: string;
  beforeAll(async () => { ({ engine, reset, close } = await openTranscriptEngine(backend)); }, 180_000);
  afterAll(async () => { await close(); }, 60_000);
  beforeEach(async () => {
    await reset();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    home = mkdtempSync(join(tmpdir(), 'gbrain-keep-words-'));
    mkdirSync(join(home, '.gbrain'));
    return () => rmSync(home, { recursive: true, force: true });
  });

  const local = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const patterns = (...lines: string[]) => writeFileSync(join(home, '.gbrain', 'harvest-private-patterns.txt'), lines.join('\n') + '\n');
  const ingest = (turns: Turn[] = TURNS) => local(async () => {
    const file = join(home, 'rollout-2026-12-08T11-00-00-019a0000-0000-7000-8000-000000014590.jsonl');
    writeFileSync(file, [
      { timestamp: at(0), type: 'session_meta', payload: { id: '019a0000-0000-7000-8000-000000014590', timestamp: at(0), cwd: '/w', originator: 'codex_cli_rs', cli_version: '1', source: 'cli' } },
      ...turns.map(([role, timestamp, text]) => (role === 'user' ? { timestamp, type: 'event_msg', payload: { type: 'user_message', message: text } }
        : { timestamp, type: 'response_item', payload: { type: 'message', role, content: [{ type: 'output_text', text }] } })),
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    expect((await runTranscriptsIngest(engine, { paths: [file], sourceId: 'default' })).sessionsErrored).toBe(0);
  });
  const archive = (mode: 'run' | 'backfill', day: string, turns: Turn[] = TURNS) => local(() => runTranscriptArchive(engine, {
    mode, now: new Date(`${day}T20:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }),
    ...(mode === 'backfill' ? { from: '2026-12-08', to: '2026-12-08' } : {}),
    readers: [staticReader('codex', [conversation('codex', 'thread-keep-words', turns)])],
  }));
  const calls = (turns: Turn[] = TURNS) => local(async () => {
    const dir = join(home, 'calls');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '2026-12-08 planning.txt'), turns.map(t => t[2]).join('\n') + '\n');
    return runCallImport(engine, dir, ['--readers', 'source'], { json: true });
  });
  const page = async (source: string) => {
    const [row] = await engine.executeRaw<{ slug: string; compiled_truth: string }>(
      "SELECT slug, compiled_truth FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%'", [source]);
    return row!;
  };
  const says = async (source: string, words: readonly string[]) => {
    const { compiled_truth: text } = await page(source);
    for (const line of words) expect(text).toContain(line);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    return text;
  };
  const annotate = async (source: string) => {
    const { slug } = await page(source);
    await local(async () => operationsByName.append_page!.handler(await makeContext(engine, { source, dry_run: false }), { source_id: source, slug, text: `\n${NOTE}`, region: 'truth', request_id: randomUUID() }));
  };

  const ways: Array<[name: string, source: string, save: (turns?: Turn[]) => Promise<unknown>, again: (turns?: Turn[]) => Promise<unknown>]> = [
    ['transcripts ingest', 'default', ingest, ingest],
    ['the conversation archive', 'conversations', turns => archive('run', '2026-12-08', turns), turns => archive('backfill', '2026-12-20', turns)],
    ['import --calls', 'default', calls, calls],
  ];
  for (const [name, source, save, again] of ways) {
    test(`${name}: addresses and names stay, passwords and keys don't`, async () => {
      await save();
      expect(await says(source, KEPT)).not.toContain('<REDACTED:user-pattern>');
    }, 120_000);

    test(`${name}: a login that looks like an address stays hidden, also when it is saved again`, async () => {
      const turns: Turn[] = [...TURNS, ['user', at(3), LOGINS.join('\n')]];
      const check = async () => {
        const text = await says(source, [...KEPT, ...LOGINS_SHOWN]);
        for (const word of LOGIN_WORDS) expect(text).not.toContain(word);
        expect(text.split('Ask carol@acme-example.test').length).toBe(2);
      };
      await save(turns);
      await check();
      if (name !== 'import --calls') await annotate(source);
      await again([...turns, ['assistant', at(4), 'Noted.']]);
      await check();
    }, 120_000);

    test(`${name}: the user's own patterns still work`, async () => {
      patterns('bluebird-[0-9]+', '(?:^|\\s)#garden\\b');
      await save();
      const text = await says(source, [TURNS[1]![2], 'Project <REDACTED:user-pattern> is next.']);
      expect(text).not.toContain('#garden');
      expect(text).toContain('#4217');
    }, 120_000);

    test(`${name}: a page an earlier version saved gets the words back from its source`, async () => {
      patterns(...DEFAULT_PRIVATE_PATTERNS.slice(0, 2));
      await save();
      await says(source, ['Bob is at <REDACTED:user-pattern>.']);
      rmSync(join(home, '.gbrain', 'harvest-private-patterns.txt'));
      if (name === 'import --calls') await engine.deletePage((await page(source)).slug, { sourceId: source });
      else await annotate(source);
      await again();
      expect(await says(source, name === 'import --calls' ? KEPT : [NOTE, ...KEPT])).not.toContain('<REDACTED:user-pattern>');
    }, 120_000);
  }

  const masked = () => patterns(...DEFAULT_PRIVATE_PATTERNS.slice(0, 2));
  const unmasked = () => rmSync(join(home, '.gbrain', 'harvest-private-patterns.txt'));
  const count = (text: string, words: string) => text.split(words).length - 1;

  for (const [name, source, save, again] of [
    ['transcripts ingest', 'default', ingest, ingest],
    ['the conversation archive', 'conversations', (turns?: Turn[]) => archive('run', '2026-12-08', turns), (turns?: Turn[]) => archive('backfill', '2026-12-20', turns)],
  ] as const) for (const turns of [TURNS.slice(0, 1), TURNS.slice(0, 2)]) {
    test(`${name}: a note under a masked last message of ${turns.length} stays once, and so does the message, on a page that has no record of its own text`, async () => {
      masked();
      await save(turns);
      await annotate(source);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~own.%'");
      unmasked();
      for (let run = 0; run < 2; run++) {
        await again(turns);
        const text = await says(source, [NOTE, ...KEPT.slice(0, turns.length)]);
        expect(text).not.toContain('<REDACTED:user-pattern>');
        for (const words of [NOTE, 'write to', ...(turns.length > 1 ? ['Sent to'] : [])]) expect(count(text, words)).toBe(1);
        expect(text.indexOf(NOTE)).toBeLessThan(text.indexOf('write to'));
      }
    }, 120_000);
  }

  test('a chat that went on, and whose last message was still being written, has every message once', async () => {
    const whole = 'Sent to alice@acme-example.test, with the plan for the garden. Bob is at bob@widget-co.example.';
    masked();
    await ingest([TURNS[0]!, ['assistant', at(1), whole.slice(0, whole.indexOf(' is at'))]]);
    unmasked();
    await ingest([TURNS[0]!, ['assistant', at(1), whole], TURNS[2]!]);
    const text = await says('default', [KEPT[0]!, whole, KEPT[2]!]);
    for (const words of [TURNS[0]![2], 'Sent to', 'bluebird-7']) expect(count(text, words)).toBe(1);
    expect(text).not.toContain('<REDACTED:user-pattern>');
  }, 120_000);

  test('messages the file no longer has stay, and the others get their words back once', async () => {
    masked();
    await ingest();
    unmasked();
    await ingest(TURNS.slice(1));
    const text = await says('default', KEPT.slice(1));
    expect(text).toContain('<REDACTED:user-pattern>, write to <REDACTED:user-pattern> and see #garden');
    for (const words of ['write to', 'Sent to', 'bluebird-7']) expect(count(text, words)).toBe(1);
  }, 120_000);

  for (const speaker of [undefined, 'dan@acme-example.test']) test(`a password an earlier version hid stays hidden when the message that named it is gone${speaker ? ', also of a speaker shown by an address' : ''}`, async () => {
    const said = (from: number) => {
      const turns: Turn[] = [['user', at(0), 'Here is the staging password:'],
        ['user', at(1), 'hunter2lettuce77\nSend it to alice@acme-example.test when she asks.'], ['assistant', at(2), 'Noted.']];
      const chat = conversation('codex', 'thread-gone-label', turns.slice(from));
      return { ...chat, session: { ...chat.session, messages: chat.session.messages.map(m => (speaker && m.role === 'user' ? { ...m, speaker } : m)) } };
    };
    const chat = (from: number) => local(() => runTranscriptArchive(engine, {
      mode: from ? 'backfill' : 'run', now: new Date(`2026-12-${from ? 20 : '08'}T20:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }),
      ...(from ? { from: '2026-12-08', to: '2026-12-08' } : {}),
      readers: [staticReader('codex', [said(from)])],
    }));
    masked();
    await chat(0);
    expect((await page('conversations')).compiled_truth).not.toContain('hunter2lettuce77');
    // Versions before 0.60.887.0 kept no record of what they hid.
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
    unmasked();
    await chat(1);
    const { compiled_truth: text } = await page('conversations');
    expect(text).not.toContain('hunter2lettuce77');
    expect(text).toContain('Here is the staging password:');
    expect(count(text, 'when she asks')).toBe(1);
  }, 120_000);

  test('a password an earlier version hid beside an address stays hidden, also without the message that named it', async () => {
    const turns: Turn[] = [['user', at(0), 'Here is the staging password:'], ['user', at(1), 'hunter2lettuce78\nSend it to alice@acme-example.test when she asks.'], ['assistant', at(2), 'Noted.']];
    masked();
    await ingest(turns);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
    unmasked();
    await ingest(turns.slice(1));
    const text = await says('default', ['Here is the staging password:']);
    expect(text).not.toContain('hunter2lettuce78');
    expect(count(text, 'when she asks')).toBe(1);
  }, 120_000);

  test('a long message keeps its hidden password where addresses stand side by side, and stands once', async () => {
    const long = `hunter2lettuce79\n${Array.from({ length: 900 }, (_, i) => `Line ${i} of the long message about the garden plan.`).join('\n')}\nSend it to alice@acme-example.test. bob@widget-co.example can help, or carol@acme-example.test or dan@acme-example.test.`;
    const turns: Turn[] = [['user', at(0), 'Here is the staging password:'], ['user', at(1), long], ['assistant', at(2), 'Noted.']];
    masked();
    await ingest(turns);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
    unmasked();
    await ingest(turns.slice(1));
    const rows = await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE source_id = 'default' AND deleted_at IS NULL");
    const text = rows.map(row => row.compiled_truth).join('\n');
    expect(text).not.toContain('hunter2lettuce79');
    expect(count(text, 'Line 450 of')).toBe(1);
    expect(text).toContain('Send it to alice@acme-example.test. bob@widget-co.example can help, or carol@acme-example.test or dan@acme-example.test.');
  }, 180_000);

  test('a login named in one message is hidden where another repeats it', async () => {
    await ingest([['user', at(0), 'The password for staging is hunter2lettuce80@tulip.example'], ['assistant', at(1), 'I will use hunter2lettuce80@tulip.example and tell alice@acme-example.test.'], ['user', at(2), 'Thanks.']]);
    expect(await says('default', ['and tell alice@acme-example.test.'])).not.toContain('hunter2lettuce80');
  }, 120_000);

  const ECHOED: Turn[] = [['user', at(0), 'The password for staging is hunter2lettuce81@tulip.example'], ['user', at(1), 'Mail goes through smtp://sam:hunter2lettuce82@mail.example.test:587'],
    ['assistant', at(2), 'I tried hunter2lettuce81@tulip.example and hunter2lettuce82@mail.example.test for alice@acme-example.test.'], ['user', at(3), 'Thanks.']];
  for (const by of ['an earlier version', 'this version']) for (const [name, source, save, again] of ways.slice(0, 2)) test(`${name}: a login that ${by} hid stays hidden when the message that named it is gone`, async () => {
    if (by === 'an earlier version') masked();
    await save(ECHOED);
    if (by === 'an earlier version') {
      await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
      unmasked();
    }
    for (const turns of [ECHOED.slice(2), [...ECHOED.slice(2), ['assistant', at(4), 'Noted.'] as Turn]]) {
      await again(turns);
      const text = await says(source, ['The password for staging is <REDACTED:user-pattern>', 'I tried <REDACTED:user-pattern> and <REDACTED:user-pattern> for', 'Thanks.']);
      expect(text).not.toContain('hunter2lettuce');
      expect(count(text, 'I tried')).toBe(1);
      expect(text.includes('for alice@acme-example.test.')).toBe(by === 'this version');
    }
    expect(await says(source, ['Noted.'])).not.toContain('hunter2lettuce');
  }, 180_000);

  for (const [first, word] of [['Connect with postgres://sam:hunter2lettuce83@db.example.test/app', 'hunter2lettuce83@db.example.test'], ['password: p@ss.co', 'p@ss.co']] as const)
    for (const [name, source, save, again] of ways.slice(0, 2)) test(`${name}: a password an earlier version hid by another rule stays hidden without its message, ${word.length} characters`, async () => {
      const turns: Turn[] = [['user', at(0), first], ['assistant', at(1), `I tried ${word} and it connected.`], ['user', at(2), 'Great.']];
      masked();
      await save(turns);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
      unmasked();
      await again(turns.slice(1));
      const text = await says(source, ['I tried <REDACTED:user-pattern> and it connected.', 'Great.']);
      expect(text).not.toContain(word);
      expect(count(text, 'I tried')).toBe(1);
    }, 120_000);

  test('a password an earlier version hid stays hidden when another message has the words of the one that is gone, or only its answer named it', async () => {
    for (const turns of [
      [['user', at(0), 'pw: p@ss.co'], ['assistant', at(1), 'Got it, I will test pw: other@example.test next.'], ['user', at(2), 'Actually p@ss.co worked fine.']],
      [['user', at(0), 'The staging database password is p@ss.co'], ['assistant', at(1), 'The staging database password is for alice@acme-example.test'], ['user', at(2), 'I logged in with p@ss.co just now.']],
      [['user', at(0), 'password:'], ['user', at(1), 'p@ss.co'], ['assistant', at(2), 'I tried p@ss.co again.']],
      [['user', at(0), 'DB_PASS=p@ss.co'], ['assistant', at(1), 'I tried p@ss.co and it failed.'], ['user', at(2), 'DB_PASS=other@example.test']],
      [['user', at(0), 'pw: p@ss.co'], ['assistant', at(1), 'I tried p@ss.co and it worked.'], ['user', at(2), `pw: see below\n${'A line of the build log.\n'.repeat(500)}`]],
      [['user', at(0), 'pw:'], ['user', at(1), 'p@ss.co'], ['assistant', at(2), 'I tried p@ss.co again.']],
    ] as Turn[][]) {
      await reset();
      masked();
      await ingest(turns);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
      unmasked();
      await ingest(turns.slice(1));
      expect(await says('default', ['<REDACTED:'])).not.toContain('p@ss.co');
    }
  }, 180_000);

  test('a password an earlier version hid stays hidden when it stood alone in the message after its name and both are gone', async () => {
    const turns: Turn[] = [['user', at(0), 'pw:'], ['user', at(1), 'p@ss.co'], ['assistant', at(2), 'I tried p@ss.co again.']];
    masked();
    await ingest(turns);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
    unmasked();
    await ingest(turns.slice(2));
    const text = await says('default', ['I tried <REDACTED:user-pattern> again.']);
    expect(text).not.toContain('p@ss.co');
    expect(count(text, 'I tried')).toBe(1);
  }, 120_000);

  test('a password an earlier version hid stays hidden when another message of the same minute stands where it stood', async () => {
    const second = (s: number) => at(0).replace(':00.000Z', `:${s}.000Z`);
    masked();
    await ingest([['user', second(10), 'password:'], ['user', second(20), 'p@ss.co'], ['assistant', at(1), 'I tried p@ss.co again.']]);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
    unmasked();
    await ingest([['user', second(30), 'Summary: we tested the staging login.'], ['assistant', at(1), 'I tried p@ss.co again.']]);
    expect(await says('default', ['I tried <REDACTED:user-pattern> again.'])).not.toContain('p@ss.co');
  }, 120_000);

  test('a password alone in the message after its name is hidden, an address after a question is not', () => {
    const texts = (...said: string[]) => redactSession({ meta: { sessionId: 'thread-next', startedAt: at(0) } as never, messages: said.map((text, i) => ({ role: 'user' as const, timestamp: at(i), text })) }, { patterns: [] }).session.messages.map(m => m.text);
    expect(texts('pw:', 'p@ss.co', 'p@ss.co works.')).toEqual(['pw:', '<REDACTED:user-pattern>', '<REDACTED:user-pattern> works.']);
    expect(texts('Whom should I ask?', 'alice@acme-example.test')).toEqual(['Whom should I ask?', 'alice@acme-example.test']);
  });

  test("a chat's title keeps the login hidden that an earlier version hid, without the message that named it", () => {
    const messages = [{ role: 'assistant' as const, timestamp: at(1), text: 'I tried p@ss.co and it worked.' }];
    const chat = { meta: { sessionId: 'thread-title', startedAt: at(0), title: 'Fix the p@ss.co login' } as never, messages };
    const redact = (one: ParsedSession) => redactSession(one, { patterns: [] });
    const saved = { ownerKnown: true, parts: 1, turns: [{ label: 'User', timestamp: at(0), text: 'smtp://sam:<REDACTED:user-pattern>:587' }, { label: 'Assistant', timestamp: at(1), text: 'I tried <REDACTED:user-pattern> and it worked.' }] };
    const { meta, messages: all } = keepSavedTurns(saved, chat, redact(chat), redact)!.redacted.session;
    expect([meta.title, ...all.map(m => m.text)].join('\n')).not.toContain('p@ss.co');
    expect(all).toHaveLength(2);
  });

  for (const answer of ['I tried p@ss.co and wrote to alice@acme-example.test.', 'I tried p@ss.co and it worked.\n\nGreat, please write to alice@acme-example.test.']) for (const [name, source, save, again] of ways.slice(0, 2))
    test(`${name}: a brain built again from its pages keeps the login hidden, ${answer.length} characters`, async () => {
      const turns: Turn[] = [['user', at(0), 'Connect with smtp://sam:p@ss.co:587'], ...answer.split('\n\n').map((text, i): Turn => ['assistant', at(1 + i), text])];
      await save(turns);
      await annotate(source);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%' OR key LIKE '%~own.%' OR key LIKE '%archive.ledger.%'");
      for (let run = 0; run < 2; run++) {
        await again(turns.slice(1));
        const text = await says(source, ['I tried <REDACTED:user-pattern> and', 'to alice@acme-example.test.']);
        expect(text).not.toContain('p@ss.co');
        for (const words of ['I tried', NOTE]) expect(count(text, words)).toBe(1);
      }
    }, 120_000);

  test('a day of a brain built again from its pages keeps the login hidden that another day named', async () => {
    const next = (minute: number) => at(minute).replace('12-08', '12-09');
    const turns: Turn[] = [['user', at(0), 'Connect with smtp://sam:p@ss.co:587'], ['assistant', next(1), 'I tried p@ss.co and wrote to alice@acme-example.test.']];
    const save = (now: string, said: Turn[]) => local(() => runTranscriptArchive(engine, {
      mode: 'backfill', from: '2026-12-08', to: '2026-12-09', now: new Date(`${now}T20:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }),
      readers: [staticReader('codex', [conversation('codex', 'thread-no-ledger', said)])],
    }));
    await save('2026-12-10', turns);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%' OR key LIKE '%~own.%' OR key LIKE '%archive.ledger.%'");
    for (const more of [[], [], [['user', next(2), 'Thanks.']]] as Turn[][]) {
      await save('2026-12-20', [...turns.slice(1), ...more]);
      const rows = await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE source_id = 'conversations' AND deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%' ORDER BY slug");
      expect(rows.map(row => row.compiled_truth).join('\n')).not.toContain('p@ss.co');
      expect(rows.at(-1)!.compiled_truth).toContain('I tried <REDACTED:user-pattern> and wrote to alice@acme-example.test.');
      expect(count(rows.at(-1)!.compiled_truth, 'I tried')).toBe(1);
    }
  }, 120_000);

  test('a day an earlier version saved keeps the login hidden that a day named which was never archived and is gone', async () => {
    const early = at(0).replace('12-08', '12-01');
    const turns: Turn[] = [['user', early, 'Connect with smtp://sam:p@ss.co:587'], ['assistant', at(1), 'I tried p@ss.co and it worked.']];
    const save = (now: string, from: number) => {
      const chat = conversation('codex', 'thread-early-day', turns.slice(from));
      return local(() => runTranscriptArchive(engine, {
        mode: 'backfill', from: '2026-12-08', to: '2026-12-08', now: new Date(`${now}T20:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }),
        readers: [staticReader('codex', [{ ...chat, session: { ...chat.session, meta: { ...chat.session.meta, startedAt: early } } }])],
      }));
    };
    masked();
    await save('2026-12-10', 0);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
    unmasked();
    await save('2026-12-20', 1);
    expect(await says('conversations', ['I tried <REDACTED:user-pattern> and it worked.'])).not.toContain('p@ss.co');
  }, 120_000);

  describe('a login on the later days of a shortened chat', () => {
    const day = (date: number, minute: number) => at(minute).replace('12-08', `12-${String(date).padStart(2, '0')}`);
    const NAMED: Turn[] = [['user', day(8, 0), 'Connect with smtp://sam:p@ss.co:587'], ['assistant', day(8, 1), 'Noted.']];
    const again = (date: number): Turn[] => [['assistant', day(date, 4), 'I tried p@ss.co and it worked.'], ['user', day(date, 5), 'Tell bob@widget-co.example.']];
    const save = (to: number, said: Turn[], redact?: typeof redactSession) => local(() => runTranscriptArchive(engine, {
      ...(redact ? { redact } : {}),
      mode: 'backfill', from: '2026-12-08', to: `2026-12-${String(to).padStart(2, '0')}`, now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
      readers: [staticReader('codex', [conversation('codex', 'thread-said-again', said)])],
    }));
    const pages = async () => (await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE source_id = 'conversations' AND deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%' ORDER BY slug")).map(row => row.compiled_truth);
    /** The pages as an earlier version left them: its text under a hash of that text, and indexed. With today's hash left on it, a page the indexer has read again passes for unchanged. */
    const savedAs = async (text: string) => {
      await engine.executeRaw(`UPDATE pages SET compiled_truth = ${text}, content_hash = 'earlier' WHERE source_id = 'conversations'`);
      await engine.executeRaw("UPDATE pages SET text_projection_revision = knowledge_revision WHERE source_id = 'conversations'");
    };
    /** The row as earlier versions wrote it: where a secret stood in its message, not which login it was. */
    const placesOnly = () => engine.executeRaw("UPDATE config SET value = replace((value::jsonb - 'logins')::text, '\"logins\": true', '\"was\": true') WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'");
    /** As a release saved it that masked every address and recorded no login. */
    const byRelease = async (to: number, said: Turn[]) => {
      masked();
      await save(to, said, chat => {
        const { logins: _logins, spans, ...redacted } = redactSession(chat);
        return { ...redacted, spans: spans!.map(found => found.filter(span => span[2] !== LOGIN_RULE)) };
      });
      unmasked();
      await placesOnly();
      expect((await engine.executeRaw<{ value: string }>("SELECT value FROM config WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'")).filter(row => row.value.includes(LOGIN_RULE) || row.value.includes('logins'))).toEqual([]);
    };
    const once = (text: string, ...words: string[]) => { for (const one of words) expect([one, count(text, one)]).toEqual([one, 1]); };

    test('on a day saved for the first time', async () => {
      await byRelease(8, NAMED);
      for (let run = 0; run < 2; run++) {
        await save(10, [NAMED[1]!, ...again(10)]);
        const [first, last] = await pages();
        expect(last).not.toContain('p@ss.co');
        once(first!, 'Connect with', 'Noted.');
        once(last!, 'I tried <REDACTED:user-pattern> and it worked.', 'Tell ');
      }
    }, 120_000);

    test('on a day the release had saved too', async () => {
      const morning: Turn = ['user', day(9, 0), 'Good morning.'];
      await byRelease(9, [...NAMED, morning]);
      for (let run = 0; run < 2; run++) {
        await save(9, [NAMED[1]!, morning, ...again(9)]);
        const [, last] = await pages();
        expect(last).not.toContain('p@ss.co');
        once(last!, 'Good morning.', 'I tried <REDACTED:user-pattern> and it worked.', 'Tell ');
      }
    }, 120_000);

    test('on a day that was saved without it first', async () => {
      const morning: Turn = ['user', day(10, 0), 'Good morning.'];
      await byRelease(8, NAMED);
      await save(10, [NAMED[1]!, morning]);
      await save(10, [NAMED[1]!, morning, ...again(10)]);
      const [, last] = await pages();
      expect(last).not.toContain('p@ss.co');
      once(last!, 'Good morning.', 'I tried <REDACTED:user-pattern> and it worked.', 'Tell ');
    }, 120_000);

    for (const [what, gone] of [['an ordinary address', 'Please write to alice@acme-example.test.'], ['a key and an ordinary address', `Please send ${KEY} to alice@acme-example.test.`]] as const)
      test(`addresses on a later day stay when the lost message had ${what}`, async () => {
        await byRelease(8, [['user', day(8, 0), gone], NAMED[1]!]);
        await save(10, [NAMED[1]!, ['user', day(10, 5), 'Tell bob@widget-co.example.']]);
        once((await pages())[1]!, 'Tell bob@widget-co.example.');
      }, 120_000);

    test('a login this version hid is known by itself, so every other address stays', async () => {
      await save(8, NAMED);
      for (const said of [again(10), [...again(10), ...again(11)]]) {
        await save(11, [NAMED[1]!, ...said]);
        const [, ...later] = await pages();
        expect(later).toHaveLength(said.length / 2);
        for (const text of later) {
          expect(text).not.toContain('p@ss.co');
          once(text, 'I tried <REDACTED:user-pattern> and it worked.', 'Tell bob@widget-co.example.');
        }
      }
      const rows = await engine.executeRaw<{ value: string }>("SELECT value FROM config WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.value).not.toContain('p@ss.co');
    }, 120_000);

    const SECRET = 'hunter2lettuce84@tulip.example';
    const AS_LONG = 'alice.example1@acme-ex.example';
    for (const [named, everyAddress] of [[`Connect with smtp://sam:${SECRET}:587`, false], [`The mail password: ${SECRET}`, true]] as const) for (const lane of ['the archive', 'an import'] as const)
      test(`${lane}: where only the place of the login was recorded, an address as long stays: ${named.slice(0, 17)}`, async () => {
        expect(AS_LONG).toHaveLength(SECRET.length);
        const turns: Turn[] = [['user', day(8, 0), named], NAMED[1]!, ['user', day(lane === 'an import' ? 8 : 10, 5), `Still using ${SECRET} here, ask ${AS_LONG}.`]];
        const run = (said: Turn[]) => (lane === 'an import' ? ingest(said) : save(10, said));
        if (everyAddress) masked();
        await run(turns.slice(0, 2));
        rmSync(join(home, '.gbrain', 'harvest-private-patterns.txt'), { force: true });
        await placesOnly();
        for (let i = 0; i < 2; i++) {
          await run(turns.slice(1));
          const text = (await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%' ORDER BY slug")).map(row => row.compiled_truth).join('\n');
          expect(text).not.toContain(SECRET);
          once(text, 'Still using <REDACTED:', `ask ${AS_LONG}.`, 'Noted.');
        }
      }, 120_000);

    test('a finished day that already shows the login is corrected by a backfill', async () => {
      const said = [NAMED[1]!, ...again(10)];
      await save(10, NAMED);
      await save(10, said);
      // As the earlier version left them: the login on the page, and its own rules in the ledger.
      const olderRules = createHash('sha256').update('archive-redaction-1\u0000').digest('hex');
      await savedAs("replace(compiled_truth, 'I tried <REDACTED:user-pattern> and', 'I tried p@ss.co and')");
      await engine.executeRaw(`UPDATE config SET value = ((value::jsonb) || '{"redaction":"${olderRules}","hash":"earlier"}'::jsonb)::text WHERE key LIKE 'transcripts.archive.ledger.%' AND key LIKE '%2026-12-10'`);
      await placesOnly();
      expect((await pages())[1]).toContain('p@ss.co');
      await save(10, said);
      const [, last] = await pages();
      expect(last).not.toContain('p@ss.co');
      once(last!, 'I tried <REDACTED:user-pattern> and it worked.', 'Tell bob@widget-co.example.');
    }, 120_000);

    for (const lane of ['the archive', 'an import'] as const) for (const [what, first, last] of [
      ['a message that was only the login', [['user', day(8, 0), 'pw:'], ['user', day(8, 0), 'p@ss.co']], ['user', 'p@ss.co']],
      ['a message that was only the login, quoted', [['user', day(8, 0), 'pw:'], ['user', day(8, 0), '`p@ss.co`']], ['user', '`p@ss.co`']],
      ['an option with the login attached, beside a key', [['user', day(8, 0), `Authorization: Bearer ${'q7'.repeat(12)}\nmysql -pp@ss.co`]], ['assistant', 'I tried p@ss.co and it worked.']],
      ['an option with the login attached', [['user', day(8, 0), 'mysql -pp@ss.co']], ['assistant', 'I tried p@ss.co and it worked.']],
    ] as Array<[string, Turn[], ['user' | 'assistant', string]]>)
      test(`${lane}: where only the place was recorded: ${what}`, async () => {
        const run = (said: Turn[]) => (lane === 'an import' ? ingest(said) : save(10, said));
        const later: Turn[] = [NAMED[1]!, [last[0], day(lane === 'an import' ? 8 : 10, 5), last[1]], ['user', day(lane === 'an import' ? 8 : 10, 6), 'Tell bob@widget-co.example.']];
        await run([...first, NAMED[1]!]);
        await placesOnly();
        await run(later);
        const text = (await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%' ORDER BY slug")).map(row => row.compiled_truth).join('\n');
        expect(text).not.toContain('p@ss.co');
        once(text, 'Noted.', 'Tell bob@widget-co.example.');
      }, 120_000);

    for (const [what, text] of [['at the end of a line', `password: ${'lettuce'.repeat(3)}\n`], ['beside another key', `Authorization: Bearer ${'q7'.repeat(12)}\npassword: hunter2lettucegarden8`]] as const)
      test(`an ordinary address stays when it is as long as a lost password ${what}`, async () => {
        const secret = /password: (\S+)/.exec(text)![1]!;
        const address = `${'bob.example.team'.slice(0, secret.length - 10)}@ex.example`.slice(-secret.length);
        expect(address).toHaveLength(secret.length);
        await save(8, [['user', day(8, 0), text], NAMED[1]!]);
        await placesOnly();
        await save(10, [NAMED[1]!, ['user', day(10, 5), `Tell ${address}.`]]);
        const [first, last] = await pages();
        expect(first).not.toContain(secret);
        once(last!, `Tell ${address}.`);
      }, 120_000);

    test('when a write of the day with the login never settled', async () => {
      await byRelease(8, NAMED);
      await engine.executeRaw("UPDATE config SET value = (jsonb_build_object('pending', (value::jsonb) || '{\"requests\":[\"gone\"],\"partial_commit\":true}'::jsonb))::text WHERE key LIKE 'transcripts.archive.ledger.%2026-12-08'");
      const said: Turn[] = [NAMED[1]!, ...again(10)];
      await local(() => runTranscriptArchive(engine, {
        mode: 'backfill', from: '2026-12-10', to: '2026-12-10', now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
        readers: [staticReader('codex', [conversation('codex', 'thread-said-again', said)])],
      }));
      expect((await pages())[1]).toContain('I tried <REDACTED:user-pattern> and it worked.');
    }, 120_000);

    for (const [what, from] of [['both messages', 2], ['the message that named it', 1]] as const)
      test(`when it was named at the end of the day before, and the chat lost ${what}`, async () => {
        const said: Turn[] = [['user', day(8, 0), 'pw:'], ['user', day(9, 0), 'p@ss.co'], ['assistant', day(9, 1), 'Noted.']];
        await byRelease(9, said);
        await save(10, [...said.slice(from), ...again(10)]);
        const [, , last] = await pages();
        once(last!, 'I tried <REDACTED:user-pattern> and it worked.');
      }, 120_000);

    test('when it was named at the end of the day before, and is said again on its own day', async () => {
      const said: Turn[] = [['user', day(8, 0), 'pw:'], ['user', day(9, 0), 'p@ss.co'], ['assistant', day(9, 1), 'Noted.']];
      await byRelease(9, said);
      await save(9, [said[0]!, said[2]!, ...again(9)]);
      const [, last] = await pages();
      once(last!, 'I tried <REDACTED:user-pattern> and it worked.', 'Noted.');
    }, 120_000);

    for (const saved of [false, true])
      test(`when the row of its day has no list of messages, on a day saved ${saved ? 'before' : 'for the first time'}`, async () => {
        const start: Turn = ['user', day(8, 0), 'Good morning.'];
        const check: Turn = ['user', day(10, 0), 'Morning check.'];
        await byRelease(8, [start, ...NAMED]);
        await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'ids')::text WHERE key LIKE 'transcripts.archive.ledger.%2026-12-08'");
        const only = (said: Turn[]) => local(() => runTranscriptArchive(engine, {
          mode: 'backfill', from: '2026-12-10', to: '2026-12-10', now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
          readers: [staticReader('codex', [conversation('codex', 'thread-said-again', said)])],
        }));
        if (saved) await only([start, ...NAMED, check]);
        await placesOnly();
        await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'");
        await only([start, NAMED[1]!, check, ...again(10)]);
        once((await pages())[1]!, 'Morning check.', 'I tried <REDACTED:user-pattern> and it worked.');
      }, 120_000);

    test('when the same message was sent twice, and what is left only asks for the password', async () => {
      const said: Turn[] = [['user', day(8, 0), 'pw:'], ['user', day(8, 0), 'p@ss.co'], NAMED[1]!, ['assistant', day(8, 3), 'What is the password again?'], ['user', day(8, 3), 'p@ss.co']];
      await save(8, said);
      await placesOnly();
      await save(10, [...said.slice(3), ...again(10)]);
      once((await pages())[1]!, 'I tried <REDACTED:user-pattern> and it worked.', 'Tell bob@widget-co.example.');
    }, 120_000);

    const LONG = 'hunter2lettuce84@tulip.example';
    const texts = async () => (await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%' ORDER BY slug")).map(row => row.compiled_truth).join('\n');
    const second = (date: number, minute: number, s: number) => day(date, minute).replace(':00.000Z', `:${s}.000Z`);
    for (const lane of ['the archive', 'an import'] as const) for (const [what, login, minute] of [['in the same minute', 'p@ss.co', 0], ['a minute later', 'p@ss.co', 1], ['later, a long one', LONG, 5], ['in the same minute, a long one', LONG, 0], ['later, with a word below', 'p@ss.co\nThanks', 5]] as const)
      test(`${lane}: when the same login was sent twice, ${what}, and what is left only asks for the password`, async () => {
        const run = (said: Turn[]) => (lane === 'an import' ? ingest(said) : save(10, said));
        const secret = login.split('\n')[0]!;
        const said: Turn[] = [['user', day(8, 0), 'pw:'], ['user', second(8, 0, 10), login], ['assistant', second(8, 0, 20), 'Noted.'], ['assistant', second(8, minute, 30), 'What is the password again?'], ['user', second(8, minute, 40), login]];
        const later: Turn[] = [['assistant', day(lane === 'an import' ? 8 : 10, 7), `I tried ${secret} and it worked.`], ['user', day(lane === 'an import' ? 8 : 10, 8), 'Tell bob@widget-co.example.']];
        await run(said);
        await placesOnly();
        for (let i = 0; i < 2; i++) {
          await run([...said.slice(3), ...later]);
          const text = (await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%' ORDER BY slug")).map(row => row.compiled_truth).join('\n');
          expect(text).not.toContain(secret);
          once(text, 'I tried <REDACTED:user-pattern> and it worked.', 'Tell bob@widget-co.example.', 'What is the password again?');
        }
      }, 120_000);

    for (const lane of ['the archive', 'an import'] as const) for (const [address, minute] of [['alice.example2@acme-example.test', 5], ['alice@acme-example.test', 0]] as const)
      test(`${lane}: an ordinary address alone in a message stays everywhere else when the chat still has the login: ${address}`, async () => {
        const run = (said: Turn[]) => (lane === 'an import' ? ingest(said) : save(8, said));
        const said: Turn[] = [['user', day(8, 0), 'Hello.'], ['user', day(8, 0), 'pw:'], ['user', second(8, 0, 10), 'p@ss.co'], ['assistant', second(8, minute, 20), 'Who needs a password reset?'], ['user', second(8, minute, 30), address]];
        await run(said);
        await placesOnly();
        for (const from of [0, 1]) {
          await run([...said.slice(from), ['assistant', day(8, 6), `I wrote to ${address}, not p@ss.co.`]]);
          once(await texts(), `I wrote to ${address}, not <REDACTED:user-pattern>.`);
        }
      }, 120_000);

    for (const lane of ['the archive', 'an import'] as const) for (const [what, login, address, minute] of [['short', 'p@ss.co', 'alice@acme-example.test', 1], ['long', LONG, 'alice@acme-example.test', 1]] as const)
      test(`${lane}: an ordinary address alone in a message stays everywhere else when the chat lost a ${what} login that stood alone: ${address}`, async () => {
        const run = (said: Turn[]) => (lane === 'an import' ? ingest(said) : save(10, said));
        const said: Turn[] = [['user', day(8, 0), 'pw:'], ['user', second(8, 0, 10), login], ['assistant', second(8, minute, 20), 'Who needs a password reset?'], ['user', second(8, minute, 30), address]];
        await run(said);
        await placesOnly();
        for (const from of [2, 3]) {
          await run([...said.slice(from), ['assistant', day(lane === 'an import' ? 8 : 10, 7), `I wrote to ${address}, not ${login}.`]]);
          const text = (await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%' ORDER BY slug")).map(row => row.compiled_truth).join('\n');
          once(text, `I wrote to ${address}, not <REDACTED:user-pattern>.`, 'Who needs a password reset?');
        }
      }, 120_000);

    for (const lane of ['the archive', 'an import'] as const) for (const secret of ['p@ss.co', LONG]) {
      const run = (said: Turn[]) => (lane === 'an import' ? ingest(said) : save(10, said));
      for (const minute of [0, 5])
        test(`${lane}: when it is said again after the page was saved, below another address of the same minute: ${secret}, minute ${minute}`, async () => {
          const said: Turn[] = [['user', day(8, 0), 'pw:'], ['user', second(8, 0, 10), secret], ['assistant', second(8, 0, 20), 'Who needs a password reset?'], ['user', second(8, 0, 30), 'alice@acme-example.test']];
          await run(said);
          await placesOnly();
          await run([...said.slice(2), ['assistant', second(8, minute, 40), 'What is the password again?'], ['user', second(8, minute, 50), secret], ['assistant', day(8, 6), `I tried ${secret} and it worked.`]]);
          expect(await texts()).not.toContain(secret);
          once(await texts(), 'I tried <REDACTED:user-pattern> and it worked.');
        }, 120_000);

      test(`${lane}: when only its user name stood above it, and it was sent twice: ${secret}`, async () => {
        const said: Turn[] = [['user', day(8, 0), 'login: alice /'], ['user', second(8, 0, 10), secret], ['assistant', second(8, 0, 20), 'Noted.'], ['assistant', day(8, 5), 'What is the password again?'], ['user', second(8, 5, 10), secret]];
        await run(said);
        await placesOnly();
        await run([...said.slice(3), ['assistant', day(8, 6), `I tried ${secret} and it worked.`]]);
        expect(await texts()).not.toContain(secret);
        once(await texts(), 'I tried <REDACTED:user-pattern> and it worked.');
      }, 120_000);
    }

    for (const lane of ['the archive', 'an import'] as const) for (const secret of ['p@ss.co', LONG]) {
      const run = (said: Turn[]) => (lane === 'an import' ? ingest(said) : save(8, said));
      const address = 'alice@acme-example.test';
      for (const [what, said, from, more] of [
        ['and the first message left is another address of the same minute', [['assistant', day(8, 0), 'Who needs a password reset?'], ['user', second(8, 0, 10), address], ['user', second(8, 0, 15), 'pw:'], ['user', second(8, 0, 20), secret], ['assistant', second(8, 0, 30), 'Confirm the email?'], ['user', second(8, 0, 40), address], ['assistant', day(8, 5), 'What is the password again?'], ['user', second(8, 5, 10), secret]], 5, []],
        ['and the same question stood above a lost address of the same minute', [['assistant', day(8, 0), 'What is the password?'], ['user', second(8, 0, 10), address], ['user', second(8, 0, 15), 'pw:'], ['user', second(8, 0, 20), secret]], 4, [['assistant', second(8, 0, 30), 'What is the password?'], ['user', second(8, 0, 40), secret]]],
      ] as Array<[string, Turn[], number, Turn[]]>)
        test(`${lane}: when it was sent twice, ${what}: ${secret}`, async () => {
          await run(said);
          await placesOnly();
          await run([...said.slice(from), ...more, ['assistant', day(8, 6), `I tried ${secret} and it worked.`]]);
          expect(await texts()).not.toContain(secret);
          once(await texts(), 'I tried <REDACTED:user-pattern> and it worked.');
        }, 120_000);

      test(`${lane}: when its user name above it was an address the release hid too: ${secret}`, async () => {
        const said: Turn[] = [['user', day(8, 0), `login: ${address} /`], ['user', second(8, 0, 10), secret], ['assistant', second(8, 0, 20), 'Noted.']];
        masked();
        await run(said);
        unmasked();
        await placesOnly();
        await run([['assistant', day(8, 5), 'What is the password again?'], ['user', second(8, 5, 10), secret], ['assistant', day(8, 6), `I tried ${secret} and it worked.`]]);
        expect(await texts()).not.toContain(secret);
        once(await texts(), 'I tried <REDACTED:user-pattern> and it worked.');
      }, 120_000);
    }

    for (const [secret, address] of [['p@ss.co', 'alice@acme-example.test'], [LONG, 'alice.example2@acme-example.test'], [LONG, 'alice@acme-example.test']] as const)
      test(`when it was sent twice, and the chat also lost ${address} from a day that was never archived: ${secret}`, async () => {
        const run = (said: Turn[]) => local(() => runTranscriptArchive(engine, {
          mode: 'backfill', from: '2026-12-08', to: '2026-12-08', now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
          readers: [staticReader('codex', [conversation('codex', 'thread-said-again', said)])],
        }));
        const said: Turn[] = [['assistant', day(1, 0), 'Who needs a password reset?'], ['user', second(1, 0, 10), address], ['user', day(8, 0), 'pw:'], ['user', second(8, 0, 10), secret], ['assistant', second(8, 0, 20), 'Noted.'], ['assistant', day(8, 5), 'What is the password again?'], ['user', second(8, 5, 10), secret]];
        await run(said);
        await placesOnly();
        await run([...said.slice(5), ['assistant', day(8, 6), `I tried ${secret} and it worked.`]]);
        expect(await texts()).not.toContain(secret);
        once(await texts(), 'I tried <REDACTED:user-pattern> and it worked.');
      }, 120_000);

    test('and an ordinary address in a message that grew stays everywhere else', async () => {
      const start = `alice@acme-example.test\npassword: ${'secret'}${'123456'}@ex.co`;
      await ingest([['assistant', at(0), 'Who needs a password reset?'], ['user', at(0), start]]);
      await ingest([['user', at(0), `${start}m`], ['assistant', at(1), 'I wrote to alice@acme-example.test.']]);
      once(await texts(), 'I wrote to alice@acme-example.test.');
    }, 120_000);

    test('when the chat grew it to its full length and lost the message that named it', async () => {
      await ingest([['user', at(0), 'pw:'], ['assistant', at(1), LONG.slice(0, -4)]]);
      await ingest([['assistant', at(1), LONG], ['assistant', at(2), `I tried ${LONG} and it worked.`]]);
      const text = (await engine.executeRaw<{ compiled_truth: string }>('SELECT compiled_truth FROM pages WHERE deleted_at IS NULL')).map(row => row.compiled_truth).join('\n');
      expect(text).not.toContain(LONG);
      once(text, 'I tried <REDACTED:user-pattern> and it worked.');
    }, 120_000);

    test('an ordinary address alone in a message stays everywhere else when the chat lost the question about a password', async () => {
      const said: Turn[] = [['user', day(8, 0), 'Who needs a password reset?'], ['user', day(8, 0), 'alice@acme-example.test'], ['assistant', day(8, 1), 'I sent a reset email to alice@acme-example.test.']];
      await save(8, said);
      for (let run = 0; run < 2; run++) {
        await save(8, [...said.slice(1), ['user', day(8, 5), 'Did alice@acme-example.test confirm?']]);
        once((await pages())[0]!, 'Who needs a password reset?', 'I sent a reset email to alice@acme-example.test.', 'Did alice@acme-example.test confirm?');
      }
    }, 120_000);

    test('an ordinary address alone in a message, after a question about a password, stays everywhere else', async () => {
      const said: Turn[] = [['user', day(8, 0), 'Who needs a password reset?'], ['user', day(8, 0), 'alice@acme-example.test'], ['assistant', day(8, 1), 'I sent a reset email to alice@acme-example.test.']];
      await save(8, said);
      for (const change of [async () => {}, placesOnly]) {
        await change();
        await save(8, [...said, ['user', day(8, 5), 'Did alice@acme-example.test confirm?']]);
        once((await pages())[0]!, 'I sent a reset email to alice@acme-example.test.', 'Did alice@acme-example.test confirm?');
      }
    }, 120_000);

    test('in a message with one more secret, that the release had saved and the chat still has', async () => {
      const both: Turn = ['user', day(9, 0), `Authorization: Bearer ${'q7'.repeat(12)} and p@ss.co`];
      await byRelease(9, [NAMED[0]!, both]);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.%2026-12-08'");
      await engine.executeRaw("DELETE FROM pages WHERE slug LIKE '%2026-12-08%'");
      const rest: Turn[] = [both, ['assistant', day(9, 1), 'Noted.']];
      for (let run = 0; run < 2; run++) {
        await local(() => runTranscriptArchive(engine, {
          mode: 'backfill', from: '2026-12-09', to: '2026-12-09', now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
          readers: [staticReader('codex', [{ ...conversation('codex', 'thread-said-again', rest), session: { ...conversation('codex', 'thread-said-again', rest).session, meta: { ...conversation('codex', 'thread-said-again', rest).session.meta, startedAt: day(8, 0) } } }])],
        }));
        expect((await pages()).join('\n')).not.toContain('p@ss.co');
      }
    }, 120_000);

    const ORDINARY = ['Please write to alice@acme-example.test today.', 'Can somebody reset the password of alice@acme-example.test?', 'The password reset link went to alice@acme-example.test', 'Passwords are managed by alice@acme-example.test.', 'The password expired on Monday, says alice@acme-example.test',
      'name | password\nalice@acme-example.test | changed', 'Run git log --author -a alice@acme-example.test'];
    const MORNING: Turn[] = [['user', day(9, 0), 'Morning, mail dave@widget-co.example please.'], ['assistant', day(9, 1), 'Done.']];
    const TOLD: Turn[] = [['user', day(9, 4), 'Tell bob@widget-co.example.'], ['user', day(10, 4), 'Tell carol@widget-co.example too.']];

    for (const gone of ORDINARY) for (const [where, before, left] of [
      ['a day saved for the first time', [['user', day(8, 0), gone], NAMED[1]!], [NAMED[1]!]],
      ['a day the release had saved too', [['user', day(8, 0), gone], NAMED[1]!, ...MORNING], [NAMED[1]!, ...MORNING]],
      ['the day of the lost message', [MORNING[0]!, ['user', day(9, 0), gone], MORNING[1]!], MORNING],
    ] as Array<[string, Turn[], Turn[]]>)
      test(`every address stays on ${where} when the chat lost: ${gone.replace('\n', ' ')}`, async () => {
        await byRelease(9, before);
        for (let run = 0; run < 2; run++) {
          await save(10, [...left, ...TOLD]);
          const text = (await pages()).join('\n');
          once(text, 'Tell bob@widget-co.example.', 'Tell carol@widget-co.example too.');
          if (left.length > 1) once(text, 'Morning, mail dave@widget-co.example please.');
        }
      }, 120_000);

    test('new addresses stay in a chat that began before its first saved day, and an old mark stays', async () => {
      await byRelease(9, MORNING);
      for (let run = 0; run < 2; run++) {
        await begunBefore([...MORNING, ...TOLD]);
        once((await pages()).join('\n'), 'Morning, mail <REDACTED:user-pattern> please.', 'Tell bob@widget-co.example.', 'Tell carol@widget-co.example too.');
      }
    }, 120_000);

    test('a backfill brings back the addresses that the version before this one hid on a finished day', async () => {
      const left: Turn[] = [NAMED[1]!, ...MORNING, ...TOLD];
      await byRelease(8, [['user', day(8, 0), ORDINARY[1]!], NAMED[1]!]);
      await save(10, left);
      // As that version left them: every address hidden, the days finished, and its own rules in the ledger.
      const itsRules = createHash('sha256').update('archive-redaction-2\u0000').digest('hex');
      await savedAs("regexp_replace(compiled_truth, '(bob|carol|dave)@widget-co.example', '<REDACTED:user-pattern>', 'g')");
      await engine.executeRaw(`UPDATE config SET value = jsonb_set((value::jsonb) || '{"redaction":"${itsRules}","hash":"earlier","reread":true}'::jsonb, '{ids}', '["only-on-page"]'::jsonb || (value::jsonb->'ids'))::text WHERE key LIKE 'transcripts.archive.ledger.%' AND (key LIKE '%2026-12-09' OR key LIKE '%2026-12-10')`);
      expect((await pages()).join('\n')).not.toContain('@widget-co.example');
      await save(10, left);
      once((await pages()).join('\n'), 'Morning, mail dave@widget-co.example please.', 'Tell bob@widget-co.example.', 'Tell carol@widget-co.example too.');
    }, 120_000);

    test('when a version that knows no logins saved the chat in between', async () => {
      await save(8, NAMED);
      // That version writes the row without the logins, and leaves the note on the message that had one.
      await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'logins')::text WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'");
      for (let run = 0; run < 2; run++) {
        await save(10, [NAMED[1]!, ...again(10)]);
        const [first, last] = await pages();
        expect(last).not.toContain('p@ss.co');
        once(first!, 'Connect with', 'Noted.');
        once(last!, 'I tried <REDACTED:user-pattern> and it worked.', 'Tell ');
      }
    }, 120_000);

    for (const [what, from] of [['both messages', 2], ['the message that named it', 1]] as const)
      test(`when it was named at the end of the day before, is said again on its own day too, and the chat lost ${what}`, async () => {
        const said: Turn[] = [['user', day(8, 0), 'pw:'], ['user', day(9, 0), 'p@ss.co'], ['assistant', day(9, 1), 'Noted.']];
        await byRelease(9, said);
        for (let run = 0; run < 2; run++) {
          await save(10, [...said.slice(from), ...again(9), ...again(10), ...(run ? [['user', day(10, 6), 'Thanks.'] as Turn] : [])]);
          const text = (await pages()).join('\n');
          expect(text).not.toContain('p@ss.co');
          expect(count(text, 'I tried <REDACTED:user-pattern> and it worked.')).toBe(2);
        }
      }, 120_000);

    for (const [what, first, later] of [
      ['a question about a password', ORDINARY[1]!, 'Please write to alice@acme-example.test today.'],
      ['two passwords, one as long as the address', 'password: hunter2lettuce1\npassword: hunter2lettuce2', 'Please write to alice@acme.test today.'],
    ] as const) test(`an address stays when the version before this one saved a chat without a login, and the chat lost ${what}`, async () => {
      await save(8, [['user', day(8, 0), first], NAMED[1]!]);
      // That version left the empty list out.
      await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'logins')::text WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'");
      for (let run = 0; run < 2; run++) {
        await save(10, [NAMED[1]!, ['user', day(10, 4), later]]);
        once((await pages())[1]!, later);
      }
    }, 120_000);

    const begunBefore = (said: Turn[]) => {
      const chat = conversation('codex', 'thread-said-again', said);
      return local(() => runTranscriptArchive(engine, {
        mode: 'backfill', from: '2026-12-08', to: '2026-12-10', now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
        readers: [staticReader('codex', [{ ...chat, session: { ...chat.session, meta: { ...chat.session.meta, startedAt: day(1, 0) } } }])],
      }));
    };

    test('beside an address that is said again, in a chat that began before its first saved day', async () => {
      const said: Turn[] = [['user', day(9, 0), 'Send it to alice@acme-example.test and p@ss.co'], ['assistant', day(9, 1), 'Done.']];
      await byRelease(9, said);
      for (const more of [['user', day(9, 5), 'Ping alice@acme-example.test please.'], ['user', day(9, 6), 'Thanks.'], ['user', day(9, 7), 'Bye.']] as Turn[]) {
        said.push(more);
        await begunBefore(said);
        const text = (await pages()).join('\n');
        expect(text).not.toContain('p@ss.co');
        once(text, 'Ping alice@acme-example.test please.');
      }
    }, 120_000);

    test('in a message without a time, in a chat that began before its first saved day', async () => {
      const said: Turn[] = [['user', day(9, 0), 'Hello.'], ['assistant', '', 'Use p@ss.co for it.']];
      await byRelease(9, said);
      await begunBefore([...said, ['user', day(9, 5), 'Tell bob@widget-co.example.']]);
      once((await pages()).join('\n'), 'Use <REDACTED:user-pattern> for it.', 'Tell bob@widget-co.example.');
    }, 120_000);

    test('a new message that reads like a saved one keeps its own address, in a chat that began before its first saved day', async () => {
      const said: Turn[] = [['user', day(9, 0), 'Send it to alice@acme-example.test'], ['user', day(9, 1), 'Hello.']];
      await byRelease(9, said);
      said.push(['user', day(9, 5), 'Tell carol@acme-example.test.']);
      await begunBefore(said);
      said.push(['user', day(9, 5), 'Tell bob@widget-co.example.']);
      await begunBefore(said);
      once((await pages()).join('\n'), 'Send it to <REDACTED:user-pattern>', 'Tell carol@acme-example.test.', 'Tell bob@widget-co.example.');
    }, 120_000);

    test('of an option like `-p` in a command that the chat lost', async () => {
      const left: Turn[] = [['assistant', day(9, 0), 'I tried p@ss.co and it worked.']];
      await byRelease(9, [['user', day(8, 0), 'Run mysql -u sam -pp@ss.co -h db.example.test'], ...left]);
      for (let run = 0; run < 2; run++) {
        await save(10, [...left, ['user', day(10, 0), 'Is p@ss.co still right?']]);
        const text = (await pages()).join('\n');
        expect(text).not.toContain('p@ss.co');
        once(text, 'I tried <REDACTED:user-pattern> and it worked.', 'Is <REDACTED:user-pattern> still right?');
      }
    }, 120_000);

    for (const [what, lost, left] of [
      ['the first', 0, 1], ['the second', 1, 0],
    ] as const) for (const later of [9, 10])
      test(`when the chat lost ${what} of two messages that differ only in their login, said again on day ${later}`, async () => {
        const secrets = ['p@ss.co', 'zq7x@ex.co'];
        const named = secrets.map((secret, i): Turn => ['user', day(8, i), `The mail password is ${secret}`]);
        const again: Turn = ['assistant', day(later, 0), `I tried ${secrets[lost]} and it worked.`];
        await byRelease(9, later === 9 ? [...named, again] : named);
        for (let run = 0; run < 3; run++) {
          await save(10, [named[left]!, again]);
          const text = (await pages()).join('\n');
          for (const secret of secrets) expect(text).not.toContain(secret);
          once(text, 'I tried <REDACTED:user-pattern> and it worked.');
        }
      }, 120_000);

    test('and the ordinary addresses stay when one of two messages with the same words is still to be read', async () => {
      const said: Turn[] = [['user', day(8, 0), 'The mail password is p@ss.co'], ['assistant', day(8, 1), 'Noted, I will tell bob@widget-co.example.']];
      await save(8, said);
      said.push(['user', day(8, 2), 'The mail password is zq7x@ex.co'], ['user', day(8, 3), 'Tell carol@widget-co.example.']);
      await save(8, said);
      await save(9, [...said.slice(1), ['user', day(9, 0), 'Tell dave@widget-co.example, not p@ss.co.']]);
      once((await pages()).join('\n'), 'I will tell bob@widget-co.example.', 'Tell carol@widget-co.example.', 'Tell dave@widget-co.example, not <REDACTED:user-pattern>.');
    }, 120_000);

    for (const [what, start, hidden] of [['a day between two saved ones that was never archived named it', 1, true], ['only two quiet days lie between two saved ones', 6, false]] as const)
      test(`on a saved day, when ${what}`, async () => {
        const morning: Turn = ['user', day(start, 0), 'Good morning.'];
        const left: Turn = ['assistant', day(9, 0), hidden ? 'I tried p@ss.co and it worked.' : 'Morning, mail bob@widget-co.example please.'];
        const fill = (date: number, said: Turn[]) => local(() => runTranscriptArchive(engine, {
          mode: 'backfill', from: `2026-12-0${date}`, to: `2026-12-0${date}`, now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
          readers: [staticReader('codex', [conversation('codex', 'thread-said-again', said)])],
        }));
        await fill(start, [morning]);
        await byRelease(9, [morning, ...(hidden ? [['user', day(3, 0), 'Connect with smtp://sam:p@ss.co:587'] as Turn] : []), left]);
        expect(await pages()).toHaveLength(2);
        for (let run = 0; run < 2; run++) {
          await save(10, [left, ['user', day(10, 0), 'Tell carol@widget-co.example too.']]);
          once((await pages()).join('\n'), hidden ? 'I tried <REDACTED:user-pattern> and it worked.' : left[2], 'Tell carol@widget-co.example too.');
        }
      }, 120_000);

    test('in a brain built again from its pages, also after a write that was published only in part', async () => {
      const said: Turn[] = [NAMED[1]!, ...again(9)];
      await byRelease(9, [NAMED[0]!, ...said]);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.%'");
      const only = (more: Turn[]) => local(() => runTranscriptArchive(engine, {
        mode: 'backfill', from: '2026-12-09', to: '2026-12-09', now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
        readers: [staticReader('codex', [conversation('codex', 'thread-said-again', [...said, ...more])])],
      }));
      const more: Turn[] = [];
      for (let minute = 6; minute < 9; minute++) {
        await only(more);
        expect((await pages()).join('\n')).not.toContain('p@ss.co');
        if (minute === 6) await engine.executeRaw("UPDATE config SET value = (jsonb_build_object('pending', (value::jsonb) || '{\"requests\":[\"gone\"],\"partial_commit\":true}'::jsonb))::text WHERE key LIKE 'transcripts.archive.ledger.%2026-12-09'");
        more.push(['user', day(9, minute), `Note ${minute}.`]);
      }
    }, 120_000);

    describe('a chat of an earlier release that was whole at its first save after the update', () => {
      const WHOLE: Turn[] = [...NAMED, ['assistant', day(9, 0), 'Mail bob@widget-co.example and p@ss.co today.'], ['user', day(9, 1), 'Can somebody reset the password of alice@acme-example.test?']];
      const from = (date: number, to: number, said: Turn[]) => local(() => runTranscriptArchive(engine, {
        mode: 'backfill', from: `2026-12-${String(date).padStart(2, '0')}`, to: `2026-12-${to}`, now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
        readers: [staticReader('codex', [conversation('codex', 'thread-said-again', said)])],
      }));
      const later: Turn[] = [['user', day(10, 0), 'Tell carol@widget-co.example and p@ss.co too.']];
      const row = async () => (await engine.executeRaw<{ value: string }>("SELECT value FROM config WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'"))[0]!.value;
      const right = async () => {
        const text = (await pages()).join('\n');
        expect(text).not.toContain('p@ss.co');
        once(text, 'Mail bob@widget-co.example and <REDACTED:user-pattern> today.', 'Tell carol@widget-co.example and <REDACTED:user-pattern> too.');
      };

      test('shows and hides by its record alone, whatever it loses after that', async () => {
        await byRelease(9, WHOLE);
        await from(10, 10, [...WHOLE, ...later]);
        for (let run = 0; run < 2; run++) {
          await from(8, 10, [...WHOLE.slice(1), ...later]);
          await right();
        }
        expect(await row()).not.toContain('p@ss.co');
      }, 120_000);

      test('also when the page that named the login is gone', async () => {
        await byRelease(9, WHOLE);
        await from(10, 10, [...WHOLE, ...later]);
        await engine.executeRaw("DELETE FROM pages WHERE source_id = 'conversations' AND slug LIKE '%2026-12-08%'");
        await from(9, 10, [...WHOLE.slice(2), ...later]);
        await right();
      }, 120_000);

      test('keeps the login hidden when an earlier version saved it in between', async () => {
        await byRelease(9, WHOLE);
        await from(10, 10, [...WHOLE, ...later]);
        for (const lost of ["value::jsonb - 'complete'", "value::jsonb - 'complete' - 'logins'"]) {
          await engine.executeRaw(`UPDATE config SET value = (${lost})::text WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'`);
          await from(8, 10, [...WHOLE.slice(1), ...later]);
          expect((await pages()).join('\n')).not.toContain('p@ss.co');
        }
      }, 120_000);

      test('an import', async () => {
        const turns: Turn[] = [['user', at(0), NAMED[0]![2]], ['assistant', at(1), 'Mail bob@widget-co.example and p@ss.co today.'], ['user', at(2), 'Thanks.']];
        const more: Turn = ['user', at(3), 'Tell carol@widget-co.example and p@ss.co too.'];
        masked();
        await ingest(turns);
        unmasked();
        await placesOnly();
        await ingest([...turns, more]);
        for (const left of [turns.slice(1), turns.slice(2)]) {
          await ingest([...left, more, ['assistant', at(4 + left.length), 'Dan is dan@acme-example.test.']]);
          const text = await says('default', ['Mail bob@widget-co.example and <REDACTED:user-pattern> today.', 'Tell carol@widget-co.example and <REDACTED:user-pattern> too.', 'Dan is dan@acme-example.test.']);
          expect(text).not.toContain('p@ss.co');
        }
      }, 120_000);
    });

    describe('a chat of an earlier release that lost the message naming the login', () => {
      const SAID: Turn[] = [['user', day(9, 0), 'Connect with smtp://sam:p@ss.co:587'], ['assistant', day(9, 1), 'Mail bob@widget-co.example and p@ss.co today.']];
      const LATER: Turn[] = [['user', day(10, 0), 'Good morning.']];
      const run = (from: number, to: number, said: Turn[], left: Turn[] = []) => {
        const chat = conversation('codex', 'thread-said-again', said);
        const filteredMessageIds = conversation('codex', 'thread-said-again', left).session.messages.map(archiveMessageId);
        return local(() => runTranscriptArchive(engine, {
          mode: 'backfill', from: `2026-12-${String(from).padStart(2, '0')}`, to: `2026-12-${to}`, now: new Date('2026-12-20T20:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
          readers: [staticReader('codex', [{ ...chat, session: { ...chat.session, ...(left.length ? { filteredMessageIds } : {}) } }])],
        }));
      };
      const ledger = (change: string) => engine.executeRaw(`UPDATE config SET value = (${change})::text WHERE key LIKE 'transcripts.archive.ledger.conversations.codex.%2026-12-09'`);
      const hidden = async () => {
        await run(10, 10, [SAID[1]!, ...LATER]);
        for (const more of [[], [['user', day(9, 2), 'Thanks.']]] as Turn[][]) {
          await ledger(`value::jsonb || '{"redaction":"earlier"}'::jsonb`);
          await run(9, 10, [SAID[1]!, ...more, ...LATER]);
        }
        const text = (await pages()).join('\n');
        expect(text).toContain('Good morning.');
        expect(text).not.toContain('p@ss.co');
      };

      test('does not count as whole in a brain built again from its pages', async () => {
        await byRelease(9, SAID);
        await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.%'");
        await hidden();
      }, 120_000);

      test('does not count as whole when its row names fewer messages than the page has', async () => {
        await byRelease(9, SAID);
        await ledger("jsonb_set(value::jsonb - 'reread', '{ids}', (value::jsonb->'ids') - 0)");
        await hidden();
      }, 120_000);

      test('does not count as whole when no write of its row is known to have gone through', async () => {
        await byRelease(9, SAID);
        await ledger(`jsonb_set(value::jsonb || '{"hash":"unknown","messages":1,"reread":true}'::jsonb, '{ids}', (value::jsonb->'ids') - 0)`);
        await hidden();
      }, 120_000);

      test('does not count as whole when only the note of the message is left', async () => {
        await run(9, 10, [SAID[0]!]);
        await placesOnly();
        await engine.executeRaw("DELETE FROM pages WHERE source_id = 'conversations'");
        await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
        await run(9, 10, [SAID[1]!, ...LATER]);
        const text = (await pages()).join('\n');
        once(text, 'Good morning.', 'Mail bob@widget-co.example and <REDACTED:user-pattern> today.');
      }, 120_000);

      test('does not count as whole when a noted message has grown', async () => {
        await run(9, 10, [['user', day(9, 0), 'pw:'], ['user', day(9, 1), '(p@ss.co']]);
        await placesOnly();
        await engine.executeRaw("DELETE FROM pages WHERE source_id = 'conversations'");
        await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
        await run(9, 10, [['user', day(9, 1), '(p@ss.co)'], ['assistant', day(9, 2), 'Mail bob@widget-co.example and p@ss.co today.']]);
        const text = (await pages()).join('\n');
        expect(text).not.toContain('p@ss.co');
        expect(text).toContain('Mail bob@widget-co.example and');
      }, 120_000);

      for (const [name, noted, now] of [
        ['said again later', [['user', day(9, 0), 'pw:'], ['user', day(9, 1), 'p@ss.co']], day(9, 5)],
        ['left once of two times', [['user', day(9, 0), 'pw:'], ['user', day(9, 1), 'p@ss.co'], ['user', day(9, 2), 'p@ss.co']], day(9, 1)],
      ] as Array<[string, Turn[], string]>) test(`does not count as whole when the word alone is ${name}`, async () => {
        await run(9, 10, noted);
        await placesOnly();
        await engine.executeRaw("DELETE FROM pages WHERE source_id = 'conversations'");
        await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
        await run(9, 10, [['user', now, 'p@ss.co'], ['assistant', day(9, 6), 'Hello.']]);
        await run(9, 10, [['assistant', day(9, 6), 'Hello.'], ['assistant', day(9, 7), 'Mail bob@widget-co.example and p@ss.co today.']]);
        const text = (await pages()).join('\n');
        expect(text).toContain('Mail bob@widget-co.example and');
        expect(text).not.toContain('p@ss.co');
      }, 120_000);

      test('does not count as whole when the word alone was noted without a time and has one now', async () => {
        const again = async (...said: Turn[]) => (await redactAgain(engine, { lane: 'import', sourceId: 'conversations', harness: 'codex', id: 'undated' },
          { meta: { harness: 'codex', sessionId: 'undated' }, messages: said.map(([role, timestamp, text]) => ({ role, timestamp, text })) }, redactSession, { write: true, whole: async () => true })).redacted.session.messages.map(m => m.text);
        await again(['user', '', 'pw:'], ['user', '', 'p@ss.co']);
        await placesOnly();
        expect(await again(['user', day(9, 5), 'p@ss.co'], ['assistant', day(9, 6), 'Hello.'])).toEqual(['<REDACTED:user-pattern>', 'Hello.']);
        expect(await again(['assistant', day(9, 7), 'Mail bob@widget-co.example and p@ss.co today.'])).toEqual(['Mail bob@widget-co.example and <REDACTED:user-pattern> today.']);
      }, 120_000);

      test('does not count as whole when the message is one that is left out now', async () => {
        await byRelease(9, SAID);
        await run(10, 10, [SAID[1]!, ...LATER], [SAID[0]!]);
        await hidden();
      }, 120_000);
    });

    test('when somebody took the message that named it off its page', async () => {
      await byRelease(9, [...NAMED, ...again(9)]);
      await savedAs("replace(compiled_truth, 'Connect with smtp://sam:<REDACTED:user-pattern>:587', '')");
      await engine.executeRaw("UPDATE pages SET compiled_truth = regexp_replace(compiled_truth, '[*][*]User[*][*] [^\\n]*: \\n+', '') WHERE source_id = 'conversations' AND slug LIKE '%2026-12-08%'");
      await save(9, again(9));
      expect((await pages()).join('\n')).not.toContain('p@ss.co');
    }, 120_000);

    test('when its day was held and never got a page', async () => {
      await byRelease(9, [...NAMED, ...again(9)]);
      await engine.executeRaw("DELETE FROM pages WHERE source_id = 'conversations' AND slug LIKE '%2026-12-08%'");
      await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
      await engine.executeRaw(`UPDATE config SET value = ((value::jsonb - 'ids' - 'hash' - 'slug' - 'messages' - 'parts') || '{"held":{"code":"archive_redaction_failed","message":"held"}}'::jsonb)::text WHERE key LIKE 'transcripts.archive.ledger.conversations.codex.%2026-12-08'`);
      await save(9, again(9));
      expect((await pages()).join('\n')).not.toContain('p@ss.co');
    }, 120_000);

    test('when the page that named it is gone and the last message, which says it again, grew', async () => {
      const [first, last] = [['user', day(9, 4), 'Good morning.'], ['assistant', day(9, 5), 'I tried p@ss.co and it worked for the first two']] as [Turn, Turn];
      await byRelease(9, [...NAMED, first, last]);
      await engine.executeRaw("DELETE FROM pages WHERE source_id = 'conversations' AND slug LIKE '%2026-12-08%'");
      await save(9, [first, [last[0], last[1], `${last[2]} servers, and for the third.`]]);
      const text = (await pages()).join('\n');
      once(text, 'I tried <REDACTED:user-pattern> and it worked for the first two servers, and for the third.');
      expect(text).not.toContain('p@ss.co');
    }, 120_000);

    test('in a brain built again from its pages, that a version saved which did not note it', async () => {
      const said = again(9);
      await byRelease(9, [...NAMED, ...said]);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.%'");
      await engine.executeRaw("DELETE FROM pages WHERE source_id = 'conversations' AND slug LIKE '%2026-12-08%'");
      await save(9, said);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
      await engine.executeRaw(`UPDATE config SET value = jsonb_set(value::jsonb || '{"redaction":"earlier"}'::jsonb, '{ids}', '["only-on-page"]'::jsonb || ((value::jsonb->'ids') - 'no-ledger' - 'only-on-page'))::text WHERE key LIKE 'transcripts.archive.ledger.conversations.codex.%2026-12-09'`);
      await save(9, said);
      expect((await pages()).join('\n')).not.toContain('p@ss.co');
    }, 120_000);

    test('in an imported chat every address stays when it lost a question about a password', async () => {
      masked();
      await ingest([['user', at(0), ORDINARY[1]!], ['assistant', at(1), 'Noted.']]);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
      unmasked();
      for (let run = 0; run < 2; run++) {
        await ingest([['assistant', at(1), 'Noted.'], ['user', at(5), 'Tell bob@widget-co.example.']]);
        once(await says('default', ['Can somebody reset the password of']), 'Tell bob@widget-co.example.');
      }
    }, 120_000);

    test('in an imported chat, where every other address stays', async () => {
      const later: Turn[] = [['assistant', at(4), 'I tried p@ss.co and it worked.'], ['user', at(5), 'Tell bob@widget-co.example.']];
      await ingest([['user', at(0), 'Connect with smtp://sam:p@ss.co:587'], ['assistant', at(1), 'Noted.']]);
      for (let run = 0; run < 2; run++) {
        await ingest([['assistant', at(1), 'Noted.'], ...later]);
        const text = await says('default', ['Connect with smtp://sam:<REDACTED:user-pattern>:587']);
        expect(text).not.toContain('p@ss.co');
        once(text, 'Connect with', 'I tried <REDACTED:user-pattern> and it worked.', 'Tell bob@widget-co.example.');
      }
    }, 120_000);
  });

  test('a password an earlier version hid stays hidden when the message that named it stood on another day', async () => {
    const next = (minute: number) => at(minute).replace('12-08', '12-09');
    const turns: Turn[] = [['user', at(0), 'The password for staging is hunter2lettuce84@tulip.example'], ['assistant', next(1), 'I tried hunter2lettuce84@tulip.example now.'], ['user', next(2), 'Thanks.']];
    const save = (now: string, said: Turn[]) => local(() => runTranscriptArchive(engine, {
      mode: 'backfill', from: '2026-12-08', to: '2026-12-09', now: new Date(`${now}T20:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }),
      readers: [staticReader('codex', [conversation('codex', 'thread-two-days', said)])],
    }));
    masked();
    await save('2026-12-10', turns);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~redacted.%'");
    unmasked();
    await save('2026-12-20', turns.slice(1));
    const rows = await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE source_id = 'conversations' AND deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%' ORDER BY slug");
    expect(rows).toHaveLength(2);
    expect(rows[1]!.compiled_truth).toContain('I tried <REDACTED:user-pattern> now.');
    expect(rows.map(row => row.compiled_truth).join('\n')).not.toContain('hunter2lettuce84');
  }, 120_000);

  test('a login this version hid is hidden in a new message too when the message that named it is gone', async () => {
    const turns: Turn[] = [['user', at(0), 'The password for staging is hunter2lettuce85@tulip.example'], ['assistant', at(1), 'I tried hunter2lettuce85@tulip.example for alice@acme-example.test.']];
    await ingest(turns);
    await ingest([turns[1]!, ['user', at(2), 'Still failing with hunter2lettuce85@tulip.example now.']]);
    expect(await says('default', ['for alice@acme-example.test.', 'Still failing with <REDACTED:user-pattern> now.'])).not.toContain('hunter2lettuce85');
  }, 120_000);

  test('a login that only a tool printed is hidden in the message that repeats it', () => {
    const chat = { meta: { sessionId: 'thread-tool', startedAt: at(0) } as never, messages: [{ role: 'assistant' as const, timestamp: at(0), text: 'I connected with hunter2lettuce86@mail.example.test for alice@acme-example.test.' }] };
    const read = new Map();
    addScanOnlyTurn(read, chat.messages[0], 'smtp://sam:hunter2lettuce86@mail.example.test:587');
    setScanOnlyTurns(chat, read);
    expect(redactSession(chat, { patterns: [] }).session.messages[0]!.text).toBe('I connected with <REDACTED:user-pattern> for alice@acme-example.test.');
  });

  for (const speaker of [undefined, 'dan@acme-example.test']) test(`a note under a message with ${speaker ? 'an address as its speaker' : 'an address in it'} stays when an earlier version saved the day`, async () => {
    const day = (mode: 'run' | 'backfill', now: string, turns: Turn[]) => {
      const chat = conversation('codex', 'thread-noted', turns);
      return local(() => runTranscriptArchive(engine, {
        mode, now: new Date(`${now}T20:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }), ...(mode === 'backfill' ? { from: '2026-12-08', to: '2026-12-08' } : {}),
        readers: [staticReader('codex', [{ ...chat, session: { ...chat.session, messages: chat.session.messages.map(m => (speaker && m.role === 'user' ? { ...m, speaker } : m)) } }])],
      }));
    };
    const turn: Turn = ['user', at(0), speaker ? 'Please check the release notes.' : 'Please ping alice@acme-example.test about the release.'];
    masked();
    await day('run', '2026-12-08', [turn]);
    await annotate('conversations');
    // Earlier versions kept no record of what the import itself had written.
    await engine.executeRaw("DELETE FROM config WHERE key LIKE '%~own.%'");
    unmasked();
    await day('backfill', '2026-12-20', [turn, ['assistant', at(1), 'Done.']]);
    const text = await says('conversations', [NOTE, turn[2], 'Done.', ...(speaker ? [`**${speaker}** (`] : [])]);
    expect([count(text, NOTE), count(text, turn[2])]).toEqual([1, 1]);
  }, 120_000);

  test('a speaker who is gone from the chat is not given the address of another one', async () => {
    const said = (rows: Array<[speaker: string, text: string]>) => ({ meta: { sessionId: 'thread-two', startedAt: at(0), raw: { timestamp_source: 'session' } } as never, messages: rows.map(([speaker, text]) => ({ role: 'user' as const, speaker, timestamp: '', text })) });
    const turns = [{ label: '<REDACTED user-pattern>', timestamp: at(0), text: 'Yes, that works.' }, { label: '<REDACTED user-pattern>', timestamp: at(0), text: 'See the plan at alice@acme-example.test today.' }];
    const chat = said([['bob@widget-co.example', 'Something else first.'], ['eve@widget-co.example', 'Yes, that works.'], ['bob@widget-co.example', 'And something after it.']]);
    const kept = keepSavedTurns({ turns } as never, chat, redactSession(chat, { patterns: [] }), session => redactSession(session, { patterns: [] }));
    const eve = (kept?.redacted.session.messages ?? []).filter(m => m.speaker?.startsWith('eve@'));
    expect(eve).toHaveLength(1);
    expect((kept?.redacted.session.messages ?? []).filter(m => m.text === 'Yes, that works.')).toHaveLength(2);
  });

  test('a speaker shown by an address gets it back, and has every message once', async () => {
    const chat = conversation('codex', 'thread-speaker', TURNS);
    const save = (mode: 'run' | 'backfill', day: string) => local(() => runTranscriptArchive(engine, {
      mode, now: new Date(`${day}T20:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }), ...(mode === 'backfill' ? { from: '2026-12-08', to: '2026-12-08' } : {}),
      readers: [staticReader('codex', [{ ...chat, session: { ...chat.session, messages: chat.session.messages.map(m => (m.role === 'user' ? { ...m, speaker: 'dan@acme-example.test' } : m)) } }])],
    }));
    masked();
    await save('run', '2026-12-08');
    unmasked();
    await save('backfill', '2026-12-20');
    const text = await says('conversations', ['**dan@acme-example.test** (', ...KEPT]);
    expect(count(text, 'write to')).toBe(1);
    expect(text).not.toContain('user-pattern');
  }, 120_000);

  test('a page that got a login in clear loses it when the chat is imported again', async () => {
    const turns: Turn[] = [...TURNS, ['user', at(3), LOGINS.join('\n')]];
    await ingest(turns);
    await engine.executeRaw("UPDATE pages SET compiled_truth = replace(compiled_truth, 'smtp://alice:<REDACTED:user-pattern>:587', 'smtp://alice:hunter2lettuce01@mail.example.test:587') WHERE deleted_at IS NULL");
    await ingest([...turns, ['assistant', at(4), 'Noted.']]);
    const text = await says('default', [...KEPT, ...LOGINS_SHOWN]);
    expect(text).not.toContain('hunter2lettuce01');
    expect(count(text, 'Mail goes out')).toBe(1);
  }, 120_000);

  test("what the user's own pattern masked stays masked when the pattern is gone", async () => {
    patterns('bluebird-[0-9]+');
    await ingest();
    unmasked();
    await annotate('default');
    await ingest([TURNS[0]!, TURNS[1]!, TURNS[2]!, ['assistant', at(3), 'Noted, carol@acme-example.test is in.']]);
    const text = await says('default', [...KEPT.slice(0, 2), 'Project <REDACTED:user-pattern> is next.', 'carol@acme-example.test']);
    for (const words of ['write to', 'Sent to']) expect(count(text, words)).toBe(1);
  }, 120_000);

  test('a message long enough for several blocks gets its words back in each', async () => {
    const long: Turn = ['assistant', at(1), Array.from({ length: 6000 }, (_, i) => `Line ${i}: ask bob@widget-co.example about lot ${i}.`).join('\n')];
    masked();
    await ingest([TURNS[0]!, long]);
    unmasked();
    await ingest([TURNS[0]!, long, TURNS[2]!]);
    const rows = await engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE deleted_at IS NULL");
    const text = rows.map(row => row.compiled_truth).join('\n');
    expect(text).not.toContain('<REDACTED:user-pattern>');
    for (const i of [0, 2999, 5999]) expect(count(text, `Line ${i}: ask bob@widget-co.example about lot ${i}.`)).toBe(1);
  }, 180_000);
});

test('a last saved message that is only a mark hides no address of another message', () => {
  const timestamp = '2026-12-09T10:00:00.000Z', text = 'bob@widget-co.example will send the invoice to carol@widget-co.example.';
  const { session } = asBefore({ session: { meta: {}, messages: [{ role: 'assistant', timestamp, text }] } } as never, [{ label: 'user', timestamp, text: '<REDACTED:user-pattern>' }] as never, { dated: true });
  expect(session.messages[0]!.text).toBe(text);
});

test('a last saved message that is only a mark is not the start of another message', () => {
  const timestamp = '2026-12-09T10:00:00.000Z', said = (text: string) => ({ role: 'user' as const, timestamp, text });
  const saved = [{ label: 'User', timestamp, text: 'pw:' }, { label: 'User', timestamp, text: '<REDACTED:user-pattern>' }];
  expect(hasLostLogin(saved as never, [said('pw:'), said('bob@widget-co.example is my email, and p@ss.co too.')] as never, true, () => false)).toBe(true);
});
