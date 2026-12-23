/**
 * What reaches storage after a session consults a reference library, through the
 * real hooks, OpenClaw compaction, dream discovery and an archive run. SERIAL:
 * mutates GBRAIN_HOME.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../../src/commands/hook.ts';
import { withLocalScope } from '../../src/core/engine-scope.ts';
import { writeMemorableConsent } from '../../src/core/context/hook-heartbeat.ts';
import { bindResolveIpcForServe } from '../../src/mcp/resolve-ipc-binding.ts';
import { createGBrainContextEngine } from '../../src/core/context-engine.ts';
import { discoverTranscripts } from '../../src/core/cycle/transcript-discovery.ts';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD } from '../../src/core/libraries/session-mark.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { fileArchiveReaders } from '../../src/core/transcripts/archive-readers.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../../src/core/transcripts/archive.ts';
import { archivedPages } from '../helpers/transcript-archive.ts';

const EXCERPT = fenceLibraryExcerpt({
  librarySlug: 'sf-call-1906',
  citationId: 'cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef',
  text: 'Synthetic report of tents in the park.',
});
const BEFORE = 'Alice Example prefers window seats.';
const PARAPHRASE = 'Synthetic paraphrase about people sleeping in tents.';
const OWN_WORDS = 'I also want to remember my dentist appointment on Friday.';
const SESSION = 'synthetic-session';
const ENV_KEYS = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_MEMORABLE'] as const;

let tmp: string;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'gb-lib-iso-'));
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.GBRAIN_HOME = tmp;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

function claudeLines(toolName: string, after: (assistant: (i: number, content: unknown[]) => object) => object[] = () => []): string[] {
  const at = (i: number) => new Date(Date.UTC(2026, 0, 2, 3, 4, i)).toISOString();
  const base = (i: number) => ({ sessionId: SESSION, entrypoint: 'cli', cwd: '/synthetic', isSidechain: false, timestamp: at(i) });
  const user = (i: number, content: unknown) => ({ ...base(i), type: 'user', message: { role: 'user', content } });
  const assistant = (i: number, content: unknown[]) => ({ ...base(i), type: 'assistant', message: { role: 'assistant', content } });
  return [
    user(0, 'Where do I like to sit?'),
    assistant(1, [{ type: 'text', text: BEFORE }]),
    assistant(2, [{ type: 'tool_use', id: 'tu1', name: toolName, input: { query: 'camps' } }]),
    user(3, [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: EXCERPT }] }]),
    assistant(4, [{ type: 'text', text: PARAPHRASE }]),
    user(5, OWN_WORDS),
    ...after(assistant),
  ].map((l) => JSON.stringify(l));
}

function writeClaude(toolName: string, after?: Parameters<typeof claudeLines>[1]): { root: string; path: string } {
  const root = join(tmp, 'projects');
  mkdirSync(join(root, 'p1'), { recursive: true });
  const path = join(root, 'p1', `${SESSION}.jsonl`);
  writeFileSync(path, claudeLines(toolName, after).join('\n') + '\n');
  return { root, path };
}

const spool = () => join(tmp, '.gbrain', 'transcripts', 'corpus', 'sourced');
const spooledText = () => readdirSync(spool()).filter((f) => f.endsWith('.txt')).map((f) => readFileSync(join(spool(), f), 'utf8')).join('\n');

function expectIsolated(stored: string): void {
  expect(stored).toContain(BEFORE);
  expect(stored).toContain(OWN_WORDS);
  expect(stored).toContain(LIBRARY_REPLY_WITHHELD);
  expect(stored).not.toContain(PARAPHRASE);
  expect(stored).not.toContain('Synthetic report of tents');
}

describe.each(['session-end', 'compact'] as const)('%s hook', (event) => {
  test('saves the user and earlier replies, not replies that follow a library excerpt', async () => {
    const { root, path } = writeClaude('mcp__gbrain__query');
    mkdirSync(join(tmp, 'ws'), { recursive: true });
    await runHook([event], { stdin: JSON.stringify({ session_id: SESSION, transcript_path: path, cwd: join(tmp, 'ws') }), transcriptRoot: root });
    expectIsolated(spooledText());
  });

  test('saves everything when the tool only read a file with the excerpt format', async () => {
    const { root, path } = writeClaude('Read');
    mkdirSync(join(tmp, 'ws'), { recursive: true });
    await runHook([event], { stdin: JSON.stringify({ session_id: SESSION, transcript_path: path, cwd: join(tmp, 'ws') }), transcriptRoot: root });
    expect(spooledText()).toContain(PARAPHRASE);
  });
});

test('dream reads the same isolated text and still finds the session', async () => {
  const { root, path } = writeClaude('mcp__gbrain__query');
  mkdirSync(join(tmp, 'ws'), { recursive: true });
  await runHook(['session-end'], { stdin: JSON.stringify({ session_id: SESSION, transcript_path: path, cwd: join(tmp, 'ws') }), transcriptRoot: root });
  const found = discoverTranscripts({ corpusDir: spool(), minChars: 1 });
  expect(found).toHaveLength(1);
  expectIsolated(found[0]!.content);
});

test('OpenClaw compaction saves the same isolated text', async () => {
  const ws = join(tmp, 'ws');
  mkdirSync(join(ws, 'memory'), { recursive: true });
  const line = (message: object, i: number) => ({ type: 'message', timestamp: new Date(Date.UTC(2026, 0, 2, 3, 4, i)).toISOString(), message });
  const sessionFile = join(tmp, 'oc.jsonl');
  writeFileSync(sessionFile, [
    { type: 'session', id: SESSION, cwd: '/synthetic', timestamp: '2026-01-02T03:04:00Z' },
    line({ role: 'user', content: 'Where do I like to sit?' }, 0),
    line({ role: 'assistant', content: [{ type: 'text', text: BEFORE }] }, 1),
    line({ role: 'assistant', content: [{ type: 'toolCall', id: 'o1', name: 'gbrain__query', arguments: { query: 'camps' } }] }, 2),
    line({ role: 'toolResult', toolCallId: 'o1', toolName: 'gbrain__query', content: [{ type: 'text', text: EXCERPT }] }, 3),
    line({ role: 'assistant', content: [{ type: 'text', text: PARAPHRASE }] }, 4),
    line({ role: 'user', content: OWN_WORDS }, 5),
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  await createGBrainContextEngine({ workspaceDir: ws }).compact({ sessionId: SESSION, sessionFile });
  expectIsolated(spooledText());
});

test('an archive run stores the same isolated conversation page', async () => {
  const { root } = writeClaude('mcp__gbrain__query');
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const readers = fileArchiveReaders([{ format: 'claude-code', root, extension: '.jsonl' }]);
    const run = await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-01-01', to: '2026-01-03', readers, now: new Date('2026-01-04T12:00:00Z') });
    expect(run.written).toBeGreaterThan(0);
    expectIsolated((await archivedPages(engine)).map((p) => p.body).join('\n'));
  } finally {
    await engine.disconnect();
  }
}, 60_000);

test('compaction stores no name that only came from the library, and does store names from before it', async () => {
  const database_path = join(tmp, 'db');
  mkdirSync(database_path, { recursive: true });
  mkdirSync(join(tmp, '.gbrain'), { recursive: true });
  mkdirSync(join(tmp, 'ws'), { recursive: true });
  writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path }));
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    const binding = await withLocalScope(() => bindResolveIpcForServe(engine, 'default', undefined, { lean: true }));
    try {
      const compact = async (tool: string) => {
        await engine.executeRaw('DELETE FROM session_context_state');
        const { root, path } = writeClaude(tool, (assistant) => [assistant(6, [{ type: 'text', text: 'Quentin Exampleson ran the camp kitchen with Quentin Exampleson Relief.' }])]);
        await runHook(['compact'], { stdin: JSON.stringify({ session_id: SESSION, transcript_path: path, cwd: join(tmp, 'ws') }), transcriptRoot: root });
        return JSON.stringify(await engine.executeRaw('SELECT standing_entities FROM session_context_state'));
      };
      const afterLibrary = await compact('mcp__gbrain__query');
      expect(afterLibrary).toContain('Alice Example');
      expect(afterLibrary).not.toContain('Quentin');
      expect(await compact('Read')).toContain('Quentin');
    } finally {
      const closed = [binding.server, binding.persistence?.server].filter(Boolean).map((s) => once(s!, 'close'));
      binding.close();
      await Promise.all(closed);
    }
  } finally {
    await engine.disconnect();
  }
}, 60_000);

test('the Memorable receipt carries no tool arguments written after a library excerpt', async () => {
  mkdirSync(join(tmp, '.gbrain'), { recursive: true });
  mkdirSync(join(tmp, 'ws'), { recursive: true });
  writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ integrations: { memorable: { enabled: true } } }));
  await writeMemorableConsent();
  const receipt = async (tool: string) => {
    const { root, path } = writeClaude(tool, (assistant) => [assistant(6, [{ type: 'tool_use', id: 'tu2', name: 'Write', input: { file_path: 'notes.md', content: PARAPHRASE } }])]);
    await runHook(['session-end'], { stdin: JSON.stringify({ session_id: SESSION, transcript_path: path, cwd: join(tmp, 'ws') }), transcriptRoot: root });
    return readFileSync(join(tmp, '.gbrain', 'integrations', 'hooks', 'session-receipts.jsonl'), 'utf8').trim().split('\n').at(-1)!;
  };
  const afterLibrary = await receipt('mcp__gbrain__query');
  expect(afterLibrary).toContain('Write');
  expect(afterLibrary).not.toContain('sleeping in tents');
  expect(await receipt('Read')).toContain('sleeping in tents');
}, 30_000);

describe('the secret scan reads withheld text', () => {
  // The setting is on; the Memorable cases write their own config, where the scan runs by itself.
  beforeEach(() => {
    mkdirSync(join(tmp, '.gbrain'), { recursive: true });
    writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: 'redact' } }));
  });
  const SECRET = 'q7Rk2ZpX9vLm4TnB8sWc';
  const TOKEN = 'Zt4Wm9QxK2vR7pLc8NbY3sHd';
  const WORDS: Array<['user' | 'assistant', string]> = [
    ['assistant', `Password: ${SECRET}`], ['assistant', `curl -H "Authorization: Bearer ${TOKEN}"`], ['user', `The last ones were ${SECRET} and ${TOKEN}.`],
  ];
  const at = (i: number) => new Date(Date.UTC(2026, 0, 2, 3, 4, i)).toISOString();
  const claude = () => writeClaude('mcp__gbrain__query', (assistant) => [
    ...WORDS.map(([role, text], i) => role === 'assistant' ? assistant(6 + i, [{ type: 'text', text }]) : { sessionId: SESSION, entrypoint: 'cli', cwd: '/synthetic', isSidechain: false, timestamp: at(6 + i), type: 'user', message: { role, content: text } }),
    assistant(20, [{ type: 'tool_use', id: 'tu3', name: 'Login', input: { password: SECRET } }]),
  ]);
  const codex = () => {
    const root = join(tmp, 'codex', 'sessions');
    mkdirSync(join(root, '2026', '01', '02'), { recursive: true });
    const path = join(root, '2026', '01', '02', `rollout-2026-01-02T03-04-00-${SESSION}.jsonl`);
    const call = (i: number, name: string, input: object) => ({ type: 'response_item', timestamp: at(i), payload: { type: 'function_call', name, call_id: `c${i}`, arguments: JSON.stringify(input) } });
    writeFileSync(path, [
      { type: 'session_meta', timestamp: at(0), payload: { id: SESSION, cwd: '/synthetic', source: 'cli' } },
      call(1, 'mcp__gbrain__query', { query: 'camps' }),
      { type: 'response_item', timestamp: at(2), payload: { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ content: [{ type: 'text', text: EXCERPT }] }) } },
      ...WORDS.map(([role, text], i) => role === 'user'
        ? { type: 'event_msg', timestamp: at(6 + i), payload: { type: 'user_message', message: text } }
        : { type: 'response_item', timestamp: at(6 + i), payload: { type: 'message', role, content: [{ type: 'output_text', text }] } }),
      call(20, 'login', { password: SECRET }),
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    return { root, path };
  };

  test.each([['claude-code', false, claude], ['claude-code', true, claude], ['codex', false, codex], ['codex', true, codex]] as const)('%s: session end, Memorable %p', async (harness, memorable, store) => {
    const { root, path } = store();
    const codexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(tmp, 'codex');
    mkdirSync(join(tmp, 'ws'), { recursive: true });
    mkdirSync(join(tmp, '.gbrain'), { recursive: true });
    try {
      if (memorable) {
        writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ integrations: { memorable: { enabled: true } } }));
        await writeMemorableConsent();
      }
      await runHook(['session-end', '--harness', harness], { stdin: JSON.stringify({ session_id: SESSION, transcript_path: path, cwd: join(tmp, 'ws') }), transcriptRoot: root });
      const saved = spooledText();
      expect(saved).toContain('The last ones were <REDACTED:');
      expect(saved).not.toContain(SECRET);
      expect(saved).not.toContain(TOKEN);
      if (!memorable) return;
      const receipt = readFileSync(join(tmp, '.gbrain', 'integrations', 'hooks', 'session-receipts.jsonl'), 'utf8');
      expect(receipt).toMatch(/login/i);
      expect(receipt).not.toContain(SECRET);
    } finally {
      if (codexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = codexHome;
    }
  });

  test('a compaction and the session end after it agree on the text, so it is saved once', async () => {
    const { root, path } = claude();
    mkdirSync(join(tmp, 'ws'), { recursive: true });
    const stdin = JSON.stringify({ session_id: SESSION, transcript_path: path, cwd: join(tmp, 'ws') });
    await runHook(['compact'], { stdin, transcriptRoot: root });
    writeFileSync(path, readFileSync(path, 'utf8') + JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: SESSION, timestamp: at(30) }) + '\n');
    await runHook(['session-end'], { stdin, transcriptRoot: root });
    const saved = readdirSync(spool()).filter((f) => f.endsWith('.txt'));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toContain('.seg-');
    expect(spooledText()).not.toContain(SECRET);
  });

  test('archive run', async () => {
    const { root } = claude();
    const engine = new PGLiteEngine();
    await engine.connect({});
    try {
      await engine.initSchema();
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await setArchiveEnabled(engine, true);
      await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-01-01', to: '2026-01-03', readers: fileArchiveReaders([{ format: 'claude-code', root, extension: '.jsonl' }]), now: new Date('2026-01-04T12:00:00Z') });
      const stored = (await archivedPages(engine)).map((p) => p.body).join('\n');
      expect(stored).toContain('The last ones were <REDACTED:');
      expect(stored).not.toContain(SECRET);
      expect(stored).not.toContain(TOKEN);
    } finally {
      await engine.disconnect();
    }
  }, 60_000);
});
