/**
 * Importing a chat, the conversation archive and `gbrain import --calls` replaced every email address and one agent's
 * name in what the user had said, with the list meant for skills that get published. Those words now stay; passwords,
 * keys and the user's own patterns are still replaced. A page an earlier version saved gets the words back when its
 * source is imported again, and keeps what was added to it. Synthetic chats only. PGLite, and Postgres with DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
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
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { addScanOnlyTurn, redactSession, setScanOnlyTurns } from '../src/core/transcripts/render.ts';
import { keepSavedTurns } from '../src/core/transcripts/saved-turns.ts';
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
