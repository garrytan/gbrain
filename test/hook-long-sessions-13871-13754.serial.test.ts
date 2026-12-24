/**
 * What was said in a long Claude Code or Codex session is saved whole by the hooks, whatever lies between the messages
 * (#13871, #13754). The session file is mostly tool output and screenshots, so the words are few and the bytes are many.
 * The compaction hook read the newest 2 MiB of it and the session-end hook the newest 10 MiB; what was said before that
 * was left out, a resumed session lost what it had already saved, and session end paid a second time for what the
 * compaction had saved. The hooks run on real files here, then the maintenance sweep hands the saved text to a made-up
 * model. Synthetic sessions. PGLite, and Postgres when DATABASE_URL is set.
 *
 * SERIAL: mutates GBRAIN_HOME.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../src/commands/hook.ts';
import { __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { readHeartbeatTail } from '../src/core/context/hook-heartbeat.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { bytesSinceCompaction } from '../src/core/transcripts/claude-code-jsonl.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(120_000);

type Harness = 'claude-code' | 'codex';
const ENV_KEYS = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_HOOKS', 'GBRAIN_HOOK_LANE', 'GBRAIN_MEMORABLE'];
const KEYED: CapabilityReport = { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' };
const SAME_REPLY = 'The tests pass and the branch is pushed.';
const MIB = 'x'.repeat(1024 * 1024);

let home: string;
let sessions: string;
let transcript: string;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  home = mkdtempSync(join(tmpdir(), 'gb-long-hook-'));
  process.env.GBRAIN_HOME = home;
  process.env.GBRAIN_SOURCE = 'default';
  sessions = join(home, 'sessions');
  mkdirSync(sessions);
  transcript = join(sessions, 'rollout-long.jsonl');
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(home, { recursive: true, force: true });
});

const line = (record: object) => JSON.stringify(record) + '\n';
const user = (text: string, harness: Harness = 'claude-code') => harness === 'codex'
  ? line({ type: 'event_msg', payload: { type: 'user_message', message: text } })
  : line({ type: 'user', isSidechain: false, message: { role: 'user', content: text } });
const reply = (text: string) => line({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const BOUNDARY = line({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' });
const META = line({ type: 'session_meta', payload: { id: 'long', timestamp: '2026-11-10T08:00:00.000Z', cwd: '/repo', cli_version: '0.154.0' } });
function output(mib: number, harness: Harness = 'claude-code'): void {
  for (let i = 0; i < mib; i++) {
    appendFileSync(transcript, harness === 'codex'
      ? line({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c' + i, output: MIB } })
      : line({ type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + i, content: MIB }] } }));
  }
}
const say = (...records: string[]) => appendFileSync(transcript, records.join(''));
async function hook(event: 'compact' | 'session-end', harness: Harness = 'claude-code') {
  const cwd = join(home, 'project');
  mkdirSync(cwd, { recursive: true });
  expect(await runHook([event, ...(harness === 'codex' ? ['--harness', 'codex'] : [])], { stdin: JSON.stringify({ session_id: 'long', transcript_path: transcript, cwd }), transcriptRoot: sessions, writeOut: () => {} } as Parameters<typeof runHook>[1])).toBe(0);
  return (await readHeartbeatTail(1))[0]!;
}
const corpusDir = () => join(home, '.gbrain', 'transcripts', 'corpus');
/** The saved text of the session: its compaction segments and its session file. */
const files = () => readdirSync(join(corpusDir(), 'sourced')).filter((f) => f.endsWith('.txt'));
const savedText = () => files().map((f) => readFileSync(join(corpusDir(), 'sourced', f), 'utf8')).join('\n');
const times = (text: string, part: string) => text.split(part).length - 1;

test('the last compaction is found from the end of the file, wherever its record lies', () => {
  const quoted = user('The word "compact_boundary" in a message is no compaction.');
  for (const pad of [0, 1, 1024 * 1024 - 60, 1024 * 1024 - 7, 1024 * 1024 + 5]) {
    writeFileSync(transcript, user('first') + BOUNDARY + user('é'.repeat(700_000)) + BOUNDARY + quoted + user('x'.repeat(pad)));
    expect(bytesSinceCompaction(transcript)).toBe(Buffer.byteLength(BOUNDARY + quoted + user('x'.repeat(pad))));
  }
  writeFileSync(transcript, user('first') + quoted);
  expect(bytesSinceCompaction(transcript)).toBe(Buffer.byteLength(user('first') + quoted));
});

for (const harness of ['claude-code', 'codex'] as const) test(`${harness}: session end saves all of a session over 50 MiB`, async () => {
  if (harness === 'codex') say(META);
  say(user('SAID_FIRST', harness));
  output(5, harness);
  say(user('SAID_IN_THE_MIDDLE', harness));
  output(52, harness);
  say(user('SAID_LAST', harness));
  expect(await hook('session-end', harness)).toMatchObject({ outcome: 'ok', turns: harness === 'codex' ? 3 : 60 }); // Claude Code's tool results count as turns
  for (const text of ['SAID_FIRST', 'SAID_IN_THE_MIDDLE', 'SAID_LAST']) expect(times(savedText(), text)).toBe(1);
});

test('a screenshot larger than the old limit does not empty a compaction', async () => {
  say(user('SAID_BEFORE_THE_SCREENSHOT'));
  output(3);
  expect(await hook('compact')).toMatchObject({ segment: 'segment_banked' });
  expect(savedText()).toContain('SAID_BEFORE_THE_SCREENSHOT');
});

for (const backend of testBackends()) describe(`the saved text reaches the model once (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let inputs: string[];
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(saved?.DATABASE_URL ?? process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({}); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  });
  afterAll(async () => { await close(); });
  beforeEach(async () => {
    inputs = [];
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir());
    __setChatTransportForTests(async (request): Promise<ChatResult> => {
      inputs.push(String(request.messages[0]!.content));
      return { text: JSON.stringify({ facts: [] }), blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:test-stub', providerId: 'anthropic' };
    });
  });
  afterEach(() => { __setChatTransportForTests(null); });
  const sweep = () => runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 60_000, batchLimit: 20 });
  const sent = (part: string) => times(inputs.join('\n'), part);

  test('a compaction of 12 MiB saves the whole stretch, and session end adds only what came after it', async () => {
    say(user('SAID_BEFORE'), reply('DONE_BEFORE'), BOUNDARY, user('SAID_AT_THE_START'));
    output(12);
    say(reply('DONE_THEN'), user('SAID_AFTER_THE_OUTPUT'));
    expect(await hook('compact')).toMatchObject({ segment: 'segment_banked' });
    expect(savedText()).toContain('SAID_AT_THE_START');
    expect(savedText()).not.toContain('SAID_BEFORE');
    await sweep();
    expect([sent('SAID_AT_THE_START'), sent('SAID_AFTER_THE_OUTPUT')]).toEqual([1, 1]);

    say(BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    await sweep();
    // The first stretch had no compaction hook, so the whole session is saved again; what the model has read stays read.
    for (const text of ['SAID_BEFORE', 'SAID_AT_THE_START', 'DONE_THEN', 'SAID_AFTER_THE_OUTPUT', 'SAID_LAST']) expect([text, sent(text)]).toEqual([text, 1]);
  });

  test('when every compaction was saved, session end saves only the rest', async () => {
    say(user('SAID_AT_THE_START'));
    output(12);
    say(user('SAID_AFTER_THE_OUTPUT'));
    await hook('compact');
    say(BOUNDARY, user('SAID_LAST'));
    expect(await hook('session-end')).toMatchObject({ segment: 'remainder' });
    for (const text of ['SAID_AT_THE_START', 'SAID_AFTER_THE_OUTPUT', 'SAID_LAST']) expect(times(savedText(), text)).toBe(1);
  });

  test('a session resumed past the old limit keeps what it had saved, and only the new part is read', async () => {
    say(user('SAID_AT_THE_START'), reply('DONE_THEN'));
    await hook('session-end');
    await sweep();
    output(12);
    say(user('SAID_AFTER_THE_RESUME'));
    await hook('session-end');
    expect(files()).toHaveLength(1);
    expect(savedText()).toContain('SAID_AT_THE_START');
    await sweep();
    for (const text of ['SAID_AT_THE_START', 'DONE_THEN', 'SAID_AFTER_THE_RESUME']) expect([text, sent(text)]).toEqual([text, 1]);
  });

  for (const event of ['compact', 'session-end'] as const) test(`the newest part an earlier release saved at ${event} is not paid for again when the start is added`, async () => {
    const start = user('SAID_AT_THE_START') + reply(SAME_REPLY) + user('SAID_IN_THE_MIDDLE');
    const newest = user('SAID_NEAR_THE_END') + reply(SAME_REPLY) + user('SAID_LAST');
    writeFileSync(transcript, newest);
    await hook(event);
    await sweep();
    writeFileSync(transcript, start);
    output(12);
    say(newest, ...(event === 'compact' ? [BOUNDARY] : []));
    await hook('session-end');
    await sweep();
    for (const text of ['SAID_AT_THE_START', 'SAID_IN_THE_MIDDLE', 'SAID_NEAR_THE_END', 'SAID_LAST']) expect([text, sent(text)]).toEqual([text, 1]);
    // Said twice, to different messages: each is read once, with what it answers.
    expect(sent(SAME_REPLY)).toBe(2);
  });
});
