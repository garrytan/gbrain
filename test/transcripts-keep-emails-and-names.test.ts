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
  const calls = () => local(async () => {
    const dir = join(home, 'calls');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '2026-12-08 planning.txt'), TURNS.map(t => t[2]).join('\n') + '\n');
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

  const ways: Array<[name: string, source: string, save: () => Promise<unknown>, again: () => Promise<unknown>]> = [
    ['transcripts ingest', 'default', () => ingest(), () => ingest()],
    ['the conversation archive', 'conversations', () => archive('run', '2026-12-08'), () => archive('backfill', '2026-12-20')],
    ['import --calls', 'default', calls, calls],
  ];
  for (const [name, source, save, again] of ways) {
    test(`${name}: addresses and names stay, passwords and keys don't`, async () => {
      await save();
      expect(await says(source, KEPT)).not.toContain('<REDACTED:user-pattern>');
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
