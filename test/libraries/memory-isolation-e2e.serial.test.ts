/**
 * What reaches storage after a session consults a reference library, through the
 * real hooks, OpenClaw compaction, dream discovery and an archive run. SERIAL:
 * mutates GBRAIN_HOME.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../../src/commands/hook.ts';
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

function claudeLines(toolName: string): string[] {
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
  ].map((l) => JSON.stringify(l));
}

function writeClaude(toolName: string): { root: string; path: string } {
  const root = join(tmp, 'projects');
  mkdirSync(join(root, 'p1'), { recursive: true });
  const path = join(root, 'p1', `${SESSION}.jsonl`);
  writeFileSync(path, claudeLines(toolName).join('\n') + '\n');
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
