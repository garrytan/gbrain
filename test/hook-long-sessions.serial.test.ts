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
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../src/commands/hook.ts';
import { __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { freezeSessionSource } from '../src/core/context/corpus-source.ts';
import { readHeartbeatTail } from '../src/core/context/hook-heartbeat.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(120_000);

type Harness = 'claude-code' | 'codex';
const ENV_KEYS = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_HOOKS', 'GBRAIN_HOOK_LANE', 'GBRAIN_MEMORABLE'];
const KEYED: CapabilityReport = { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' };
const PLAN = 'PLAN: first the invoices of October, then the report for the accountant, and last the letter to the landlord about the broken window.';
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

  test('a compaction of 12 MiB saves the whole stretch and nothing before it, and a compaction without its hook loses nothing', async () => {
    say(user('SAID_BEFORE'), BOUNDARY, user('SAID_AT_THE_START'));
    output(12);
    say(user('SAID_AFTER_THE_OUTPUT'));
    expect(await hook('compact')).toMatchObject({ segment: 'segment_banked' });
    expect(savedText()).toContain('SAID_AT_THE_START');
    expect(savedText()).not.toContain('SAID_BEFORE');
    say(BOUNDARY, user('SAID_LAST'));
    expect(await hook('session-end')).toMatchObject({ segment: 'full_fallback' });
    await sweep();
    for (const text of ['SAID_BEFORE', 'SAID_AT_THE_START', 'SAID_AFTER_THE_OUTPUT', 'SAID_LAST']) expect(inputs.join('\n')).toContain(text);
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

  test('a session closed, opened again and then compacted is read once', async () => {
    for (const day of ['MONDAY', 'TUESDAY']) {
      say(user(`${day}_MORNING`));
      if (day === 'TUESDAY') { await hook('compact'); await sweep(); say(BOUNDARY); }
      output(3);
      say(user(`${day}_EVENING`));
      await hook('session-end');
      await sweep();
    }
    // Compacted before anything new is said, there is nothing left to read, and the file is done.
    const read = inputs.length;
    await hook('compact');
    await sweep();
    expect(inputs.length).toBe(read);
    say(user('WEDNESDAY_MORNING'));
    await hook('compact');
    await sweep();
    for (const text of ['MONDAY_MORNING', 'MONDAY_EVENING', 'TUESDAY_MORNING', 'TUESDAY_EVENING', 'WEDNESDAY_MORNING']) expect([text, sent(text)]).toEqual([text, 1]);
    const done = inputs.length;
    await sweep();
    expect(inputs.length).toBe(done);
  });

  test('what no model answered when the session closed is read from the compaction', async () => {
    say(user('SAID_AT_THE_START'));
    await hook('session-end');
    say(user('SAID_AFTER_THE_RESUME'));
    await hook('compact');
    await sweep();
    for (const text of ['SAID_AT_THE_START', 'SAID_AFTER_THE_RESUME']) expect([text, sent(text) >= 1]).toEqual([text, true]);
  });

  test('a session whose source is found after its first save is read once', async () => {
    delete process.env.GBRAIN_SOURCE;
    say(user('SAID_AT_THE_START'));
    await hook('session-end');
    await sweep();
    freezeSessionSource(corpusDir(), 'long', 'default', 'engine');
    say(user('SAID_AFTER_THE_RESUME'));
    await hook('session-end');
    expect(files()).toHaveLength(2);
    await sweep();
    for (const text of ['SAID_AT_THE_START', 'SAID_AFTER_THE_RESUME']) expect([text, sent(text)]).toEqual([text, 1]);
  });

  test('a session read into one source is read again for the source its folder gets later', async () => {
    delete process.env.GBRAIN_SOURCE;
    say(user('SAID_AT_THE_START'));
    await hook('session-end');
    await sweep();
    await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('project', 'project', $1)", [join(home, 'project')]);
    try {
      say(user('SAID_AFTER_THE_RESUME'));
      await hook('compact');
      await sweep();
    } finally { await engine.executeRaw("DELETE FROM sources WHERE id = 'project'"); }
    expect([sent('SAID_AT_THE_START'), sent('SAID_AFTER_THE_RESUME')]).toEqual([2, 1]);
  });

  test('the same short answer to another question, and the same request made again, are read again', async () => {
    const tool = line({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'run', name: 'Bash', input: { command: 'true' } }] } });
    const stretch = (question: string) => user(PLAN) + reply(question) + user('yes') + tool + reply(`${question} Done.`);
    say(stretch('Shall I send the invoices?'));
    await hook('compact');
    await sweep();
    say(BOUNDARY, stretch('Shall I write to the landlord?'));
    expect(await hook('session-end')).toMatchObject({ segment: 'remainder' });
    await sweep();
    expect([sent(PLAN), sent('[user]\nyes'), sent('landlord?')]).toEqual([2, 2, 2]);
  });

  test('a session of more than 20,000 turns is read once and then left alone', async () => {
    const steps = Array.from({ length: 20_500 }, (_, i) => `STEP_${i}.`);
    say(...steps.map((step, i) => (i % 2 ? reply(step) : user(step))));
    await hook('session-end');
    for (let i = 0; i < 14; i++) await sweep();
    const read = inputs.length;
    await sweep();
    expect(inputs.length).toBe(read);
    say(reply('SAID_AFTER_THE_RESUME'));
    await hook('session-end');
    await sweep();
    expect(inputs.length).toBe(read + 1);
    const words = inputs.join('\n').split(/\s+/).filter((word) => word.startsWith('STEP_'));
    expect(words.sort()).toEqual([...steps].sort());
  });
});
