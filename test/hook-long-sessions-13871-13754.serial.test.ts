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
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../src/commands/hook.ts';
import { __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { bankCompactSegment, decideCorpusMode, gcCorpusTurnFiles, readSessionFile } from '../src/core/context/corpus-segments.ts';
import type { WindowTurn } from '../src/core/context/entity-salience.ts';
import { readHeartbeatTail } from '../src/core/context/hook-heartbeat.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(120_000);

type Harness = 'claude-code' | 'codex';
const ENV_KEYS = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_HOOKS', 'GBRAIN_HOOK_LANE', 'GBRAIN_MEMORABLE'];
const KEYED: CapabilityReport = { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' };
const PLAN = 'PLAN: first the invoices of October, then the report for the accountant, and last the letter to the landlord about the broken window.';
const SAME_REPLY = 'The tests pass and the branch is pushed.';
/** Longer than one model call reads. */
const LONG = Array.from({ length: 400 }, (_, i) => `Item ${i} of the plan.`).join(' ');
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

test('what is saved beside the text leaves out the same compactions', async () => {
  const turns = ['one', 'two', 'three', 'four', 'five'].map((text) => ({ role: 'user' as const, text }));
  const budget = { remainingMs: () => 5000, minScanMs: 0, minWriteMs: 0 };
  await bankCompactSegment(sessions, 'long', turns.slice(0, 3), [1], budget);
  const decided = await decideCorpusMode(sessions, 'long', turns, [1, 3, 3, 4]);
  expect(decided.turns.map((t) => t.text)).toEqual(['one', '[Message 4 of this conversation follows.]', 'four', 'five']);
  expect(turns.map((_, i) => decided.elsewhere(i))).toEqual([false, true, true, false, false]);
});

test('whatever happens to a session, each message is saved once, and a file the sweep has begun to read only grows', async () => {
  const budget = { remainingMs: () => 5000, minScanMs: 0, minWriteMs: 0 };
  let seed = 13871;
  const random = (below: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 1009 % below;
  for (let round = 0; round < 150; round++) {
    const dir = mkdtempSync(join(home, 'corpus-'));
    const file = join(dir, 'long.txt');
    const turns: WindowTurn[] = [];
    const compactions: number[] = [];
    const saved = () => readdirSync(dir).filter((f) => f.endsWith('.txt')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    for (let step = 0; step < 12; step++) {
      for (let i = random(5); i > 0; i--) turns.push({ role: random(2) ? 'user' : 'assistant', text: random(3) ? `MESSAGE_${turns.length}.` : ['yes', 'Done.', 'quoted\n\n[user]\nyes'][random(3)]! });
      const before = await readSessionFile(dir, 'long', file, turns, compactions);
      if (random(2)) {
        if (random(4)) await bankCompactSegment(dir, 'long', turns, compactions, { ...budget, sessionFile: before });
        compactions.push(turns.length);
        continue;
      }
      const { mode, turns: added, before: kept } = await decideCorpusMode(dir, 'long', turns, compactions, { sessionFile: before });
      if (mode !== 'skip_covered') writeFileSync(file, kept + (kept && added.length ? '\n' : '') + toCorpusText(added));
      for (const { text } of turns) if (text.startsWith('MESSAGE_')) expect([text, times(saved(), `]\n${text}\n`)]).toEqual([text, 1]);
      const after = (await readSessionFile(dir, 'long', file, turns, compactions))?.text ?? '';
      if (before && !before.unread) expect(after).toStartWith(before.text);
      if (after && random(2)) writeFileSync(file + '.ingested', '{}');
    }
  }
});

test('in a folder of the user nothing is cleaned up, so nothing is saved twice', async () => {
  const folder = join(home, 'my-transcripts');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', dream: { synthesize: { session_corpus_dir: folder } } }));
  say(user('SAID_AT_THE_START'));
  await hook('compact');
  const spool = join(folder, 'sourced');
  const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
  for (const f of readdirSync(spool)) utimesSync(join(spool, f), old, old);
  say(BOUNDARY, user('SAID_LAST'));
  expect(await hook('session-end')).toMatchObject({ segment: 'remainder' });
  const text = readdirSync(spool).filter((f) => f.endsWith('.txt')).map((f) => readFileSync(join(spool, f), 'utf8')).join('\n');
  expect([times(text, 'SAID_AT_THE_START'), times(text, 'SAID_LAST')]).toEqual([1, 1]);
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
    say(reply(`DONE_THEN ${PLAN}`), user('SAID_AFTER_THE_OUTPUT'));
    expect(await hook('compact')).toMatchObject({ segment: 'segment_banked' });
    expect(savedText()).toContain('SAID_AT_THE_START');
    expect(savedText()).not.toContain('SAID_BEFORE');
    await sweep();
    expect([sent('SAID_AT_THE_START'), sent('SAID_AFTER_THE_OUTPUT')]).toEqual([1, 1]);

    say(BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    await sweep();
    // The first stretch had no compaction hook, so it is saved now; what the compaction saved is not saved or read again.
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

  test('a Codex session saved without its middle: only the middle is read after the update', async () => {
    const [start, middle, end] = [user('SAID_FIRST', 'codex'), user('SAID_IN_THE_MIDDLE', 'codex'), user(`SAID_LAST ${PLAN}`, 'codex')];
    writeFileSync(transcript, META + start + end);
    await hook('session-end', 'codex');
    await sweep();
    writeFileSync(transcript, META + start + middle + end);
    await hook('session-end', 'codex');
    await sweep();
    for (const text of ['SAID_FIRST', 'SAID_IN_THE_MIDDLE', 'SAID_LAST']) expect([text, sent(text)]).toEqual([text, 1]);
  });

  test('a Codex reply read halfway when its session was saved without the middle is read on from there', async () => {
    const steps = Array.from({ length: 12_000 }, (_, i) => `STEP_${i}.`);
    const codexReply = (text: string) => line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
    const [start, middle, end] = [user('SAID_FIRST', 'codex'), codexReply(steps.slice(6000).join(' ')), codexReply(steps.slice(0, 6000).join(' '))];
    writeFileSync(transcript, META + start + end);
    await hook('session-end', 'codex');
    await sweep();
    expect(sent('STEP_5999.')).toBe(0);
    writeFileSync(transcript, META + start + middle + end + user('SAID_LAST', 'codex'));
    await hook('session-end', 'codex');
    for (let i = 0; i < 4; i++) await sweep();
    expect(steps.filter((step) => sent(step) !== 1)).toEqual([]);
    expect(sent('SAID_LAST')).toBe(1);
  });

  test('a reply that was read halfway when the session ended is read on from there', async () => {
    const steps = Array.from({ length: 6000 }, (_, i) => `STEP_${i}.`);
    say(user('SAID_BEFORE'), BOUNDARY, user('SAID_AT_THE_START'), reply(steps.join(' ')));
    await hook('compact');
    await sweep();
    const read = inputs.length;
    expect(sent('STEP_5999.')).toBe(0);
    say(BOUNDARY, user('SAID_LAST'));
    expect(await hook('session-end')).toMatchObject({ segment: 'full_fallback' });
    for (let i = 0; i < 4; i++) await sweep();
    expect(inputs.length).toBeGreaterThan(read);
    expect(steps.filter((step) => sent(step) !== 1)).toEqual([]);
  });

  test('a session of more than 20,000 turns is read once and then left alone', async () => {
    const steps = Array.from({ length: 20_500 }, (_, i) => `STEP_${i}.`);
    say(...steps.map((step, i) => (i % 2 ? reply(step) : user(step))));
    await hook('session-end');
    for (let i = 0; i < 12; i++) await sweep();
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

  test('a compaction nothing has read is saved again before its file is cleaned up', async () => {
    say(user('SAID_AT_THE_START'));
    output(12);
    say(user('SAID_AFTER_THE_OUTPUT'));
    await hook('compact');
    const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
    for (const f of readdirSync(join(corpusDir(), 'sourced'))) utimesSync(join(corpusDir(), 'sourced', f), old, old);
    say(BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    for (const text of ['SAID_AT_THE_START', 'SAID_AFTER_THE_OUTPUT', 'SAID_LAST']) expect([text, times(savedText(), text)]).toEqual([text, 1]);
  });

  test('a compaction another session cleaned up before anything read it is saved again', async () => {
    const spool = join(corpusDir(), 'sourced');
    say(user('SAID_AT_THE_START'));
    await hook('compact');
    const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
    for (const f of files()) utimesSync(join(spool, f), old, old);
    say(BOUNDARY, user('SAID_IN_THE_MIDDLE'));
    await hook('compact');
    gcCorpusTurnFiles(spool, 30 * 24 * 60 * 60 * 1000);
    expect(savedText()).not.toContain('SAID_AT_THE_START');
    say(BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    await sweep();
    for (const text of ['SAID_AT_THE_START', 'SAID_IN_THE_MIDDLE', 'SAID_LAST']) expect([text, sent(text)]).toEqual([text, 1]);
  });

  test('a long request and its reply, made again right after a compaction, are read again', async () => {
    say(user(PLAN), reply(`DONE_THEN ${PLAN}`));
    await hook('compact');
    await sweep();
    say(BOUNDARY, user(PLAN), reply(`DONE_THEN ${PLAN}`));
    await hook('session-end');
    await sweep();
    expect(sent('DONE_THEN')).toBe(2);
  });

  test('after a compaction without its hook, only what no compaction saved is added, and a request made again changes nothing', async () => {
    const steps = Array.from({ length: 4000 }, (_, i) => `STEP_${i}.`);
    say(user('SAID_BEFORE'), reply('Shall I delete the old invoices?'), BOUNDARY, user(PLAN), reply(steps.join(' ')));
    await hook('compact');
    for (let i = 0; i < 2; i++) await sweep();
    say(BOUNDARY, user('yes'));
    output(12);
    say(user(PLAN), user('SAID_LAST'));
    expect(await hook('session-end')).toMatchObject({ segment: 'full_fallback' });
    for (let i = 0; i < 2; i++) await sweep();
    expect(steps.filter((step) => sent(step) !== 1)).toEqual([]);
    expect([sent('SAID_BEFORE'), sent(PLAN), sent('SAID_LAST')]).toEqual([1, 2, 1]);
    // The "yes" answered something else, and the saved text says that something lies between the two.
    expect(inputs.join('\n')).toContain('Shall I delete the old invoices?\n\n[assistant]\n[Message 5 of this conversation follows.]\n\n[user]\nyes');

    // Resumed and compacted: what the session's file has already is not saved or read again, and the next "yes" is read.
    say(reply('SAID_AFTER_THE_RESUME'));
    await hook('compact');
    say(BOUNDARY, user('yes'), reply('SAID_AT_THE_END'));
    await hook('session-end');
    await sweep();
    for (const text of ['SAID_BEFORE', 'SAID_LAST', 'SAID_AFTER_THE_RESUME', 'SAID_AT_THE_END']) expect([text, sent(text), times(savedText(), text)]).toEqual([text, 1, 1]);
    expect(inputs.join('\n')).toMatch(/follows\.\]\n\n\[user\]\nyes\n\n\[assistant\]\nSAID_AT_THE_END/);
  });

  test('a long session closed, resumed and then compacted is read once', async () => {
    const steps = Array.from({ length: 4000 }, (_, i) => `STEP_${i}.`);
    say(user('SAID_AT_THE_START'), reply(steps.join(' ')));
    await hook('session-end');
    for (let i = 0; i < 2; i++) await sweep();
    output(4);
    say(user('SAID_AFTER_THE_RESUME'));
    await hook('compact');
    await sweep();
    say(BOUNDARY, user('SAID_LAST'));
    expect(await hook('session-end')).toMatchObject({ segment: 'remainder' });
    await sweep();
    expect(steps.filter((step) => sent(step) !== 1)).toEqual([]);
    for (const text of ['SAID_AT_THE_START', 'SAID_AFTER_THE_RESUME', 'SAID_LAST']) expect([text, sent(text), times(savedText(), text)]).toEqual([text, 1, 1]);
  });

  test('the same long reply to another request, after a compaction, is read again', async () => {
    say(user('Print the plan.'), reply(`DONE_THEN ${LONG}`));
    await hook('session-end');
    for (let i = 0; i < 2; i++) await sweep();
    say(user('SAID_AFTER_THE_RESUME'));
    await hook('compact');
    say(BOUNDARY, user('SAID_LAST'), reply(`DONE_THEN ${LONG}`));
    await hook('session-end');
    for (let i = 0; i < 2; i++) await sweep();
    expect([sent('DONE_THEN'), sent('SAID_LAST')]).toEqual([2, 1]);
  });

  test('the same exchange in two compactions, one of them without its hook, is saved twice', async () => {
    say(user('SAID_BEFORE'), BOUNDARY, user(PLAN), reply('DONE_THEN'));
    await hook('compact');
    say(BOUNDARY, user(PLAN), reply('DONE_THEN'), BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    expect([times(savedText(), 'DONE_THEN'), times(savedText(), 'SAID_BEFORE')]).toEqual([2, 1]);
  });

  test('a compaction whose entry in the ledger was cleaned up still counts while its file is there', async () => {
    say(user('SAID_AT_THE_START'));
    await hook('compact');
    rmSync(join(corpusDir(), 'sourced', 'long.ledger.json'));
    say(BOUNDARY, user('SAID_LAST'));
    output(12);
    await hook('session-end');
    expect([times(savedText(), 'SAID_AT_THE_START'), times(savedText(), 'SAID_LAST')]).toEqual([1, 1]);
  });

  test('a compaction an earlier release cleaned up unread is saved again when another one is missing', async () => {
    const spool = join(corpusDir(), 'sourced');
    say(user('SAID_AT_THE_START'));
    await hook('compact');
    for (const f of files()) rmSync(join(spool, f));
    say(BOUNDARY, user('SAID_IN_THE_MIDDLE'), BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    for (const text of ['SAID_AT_THE_START', 'SAID_IN_THE_MIDDLE', 'SAID_LAST']) expect([text, times(savedText(), text)]).toEqual([text, 1]);
  });

  test('one file of a compaction never stands for two, also when the session file has the start', async () => {
    say(user('SAID_BEFORE'));
    await hook('session-end');
    say(BOUNDARY, user(PLAN), reply('DONE_THEN'));
    await hook('compact');
    say(BOUNDARY, user(PLAN), reply('DONE_THEN'), BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    expect([times(savedText(), 'DONE_THEN'), times(savedText(), 'SAID_BEFORE')]).toEqual([2, 1]);
  });

  test('a compaction an earlier release cleaned up unread is saved again when only the session file has the first one', async () => {
    const spool = join(corpusDir(), 'sourced');
    say(user('SAID_BEFORE'));
    await hook('session-end');
    say(BOUNDARY, user('SAID_IN_THE_MIDDLE'));
    await hook('compact');
    for (const f of files()) if (f.includes('.seg-')) rmSync(join(spool, f));
    say(BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    for (const text of ['SAID_BEFORE', 'SAID_IN_THE_MIDDLE', 'SAID_LAST']) expect([text, times(savedText(), text)]).toEqual([text, 1]);
  });

  for (const release of ['this', 'an earlier'] as const) test(`a session file of ${release} release that starts with a word said before keeps its place`, async () => {
    const steps = Array.from({ length: 6000 }, (_, i) => `STEP_${i}.`);
    say(user('Continue.'), reply(steps.join(' ')));
    await hook('compact');
    for (let i = 0; i < 2; i++) await sweep();
    say(BOUNDARY, user('Continue.'));
    await hook('session-end');
    if (release === 'an earlier') writeFileSync(join(corpusDir(), 'sourced', files().find((f) => !f.includes('.seg-'))!), '[user]\nContinue.\n');
    say(reply('SAID_AFTER_THE_RESUME'));
    await hook('compact');
    say(BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    for (let i = 0; i < 2; i++) await sweep();
    expect(steps.filter((step) => sent(step) !== 1)).toEqual([]);
    for (const text of ['SAID_AFTER_THE_RESUME', 'SAID_LAST']) expect([text, sent(text)]).toEqual([text, 1]);
  });

  for (const release of ['this', 'an earlier'] as const) test(`a session file of ${release} release that has only words the compaction has too keeps its place`, async () => {
    const steps = Array.from({ length: 300 }, (_, i) => `STEP_${i}.`);
    for (const [i, step] of steps.entries()) say(user(i % 10 ? `Do ${step}` : 'yes'), reply(i % 10 ? 'Done.' : `Did ${step}`));
    say(user('yes'), reply('Done.'));
    await hook('compact');
    say(BOUNDARY, user('yes'), reply('Done.'));
    await hook('session-end');
    if (release === 'an earlier') writeFileSync(join(corpusDir(), 'sourced', files().find((f) => !f.includes('.seg-'))!), '[user]\nyes\n\n[assistant]\nDone.\n');
    for (let i = 0; i < 3; i++) await sweep();
    say(user('SAID_AFTER_THE_RESUME'));
    await hook('session-end');
    for (let i = 0; i < 3; i++) await sweep();
    expect(steps.filter((step) => sent(` ${step}`) !== 1)).toEqual([]);
    expect(sent('SAID_AFTER_THE_RESUME')).toBe(1);
  });

  for (const read of [true, false]) test(`a compaction an earlier release saved whole, although the session file had its start, still counts (${read ? 'read' : 'not read yet'})`, async () => {
    const spool = join(corpusDir(), 'sourced');
    say(user('SAID_AT_THE_START'), reply('DONE_THEN'));
    await hook('session-end');
    if (read) await sweep();
    const session = join(spool, files()[0]!);
    say(user('SAID_AFTER_THE_RESUME'));
    renameSync(session, session + '.away'); // that release did not look at it
    await hook('compact');
    renameSync(session + '.away', session);
    if (read) await sweep();
    const paid = read ? 2 : 1; // the earlier release paid for the start twice itself
    say(BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    for (let i = 0; i < 2; i++) await sweep();
    expect(['SAID_AT_THE_START', 'DONE_THEN', 'SAID_AFTER_THE_RESUME', 'SAID_LAST'].map(sent)).toEqual([paid, paid, 1, 1]);
  });

  test('a compaction an earlier release cut, whose text also ends a quote, stands only for whole messages', async () => {
    writeFileSync(transcript, user('Yes'));
    await hook('compact');
    writeFileSync(transcript, user('SAID_AT_THE_START'));
    say(reply('DONE_THEN\n\n[user]\nYes'), BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    for (const text of ['SAID_AT_THE_START', 'DONE_THEN', 'SAID_LAST']) expect([text, times(savedText(), text)]).toEqual([text, 1]);
  });

  for (const last of ['', 'SAID_LAST']) test(`the start of a session nothing has read for 91 days is kept when it goes on (${last || 'ended right after the compaction'})`, async () => {
    const spool = join(corpusDir(), 'sourced');
    say(user('SAID_AT_THE_START'));
    await hook('session-end');
    const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
    for (const f of files()) utimesSync(join(spool, f), old, old);
    say(user('SAID_AFTER_THE_RESUME'));
    await hook('compact');
    if (last) gcCorpusTurnFiles(spool, 30 * 24 * 60 * 60 * 1000); // another session ended
    say(BOUNDARY, ...(last ? [user(last)] : []));
    await hook('session-end');
    for (const text of ['SAID_AT_THE_START', 'SAID_AFTER_THE_RESUME', ...(last ? [last] : [])]) expect(savedText()).toContain(text);
  });

  test('a session file cleaned up unread after its compaction is saved again', async () => {
    const spool = join(corpusDir(), 'sourced');
    const session = () => join(spool, files().find((f) => !f.includes('.seg-'))!);
    say(user('SAID_AT_THE_START'));
    await hook('session-end');
    say(user('SAID_AFTER_THE_RESUME'));
    await hook('compact');
    const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
    utimesSync(session(), old, old);
    gcCorpusTurnFiles(spool, 30 * 24 * 60 * 60 * 1000);
    expect(savedText()).not.toContain('SAID_AT_THE_START');
    say(BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    for (const text of ['SAID_AT_THE_START', 'SAID_AFTER_THE_RESUME', 'SAID_LAST']) expect([text, times(savedText(), text)]).toEqual([text, 1]);
  });

  test('a session file read and cleaned up after its compaction is not read again', async () => {
    const spool = join(corpusDir(), 'sourced');
    say(user('SAID_AT_THE_START'));
    await hook('session-end');
    await sweep();
    say(user('SAID_AFTER_THE_RESUME'));
    await hook('compact');
    await sweep();
    rmSync(join(spool, files().find((f) => !f.includes('.seg-'))!));
    say(BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    await sweep();
    for (const text of ['SAID_AT_THE_START', 'SAID_AFTER_THE_RESUME', 'SAID_LAST']) expect([text, sent(text)]).toEqual([text, 1]);
  });

  test('a compaction an earlier release cut at 2 MiB: only its start is added', async () => {
    const [start, end] = [user('SAID_AT_THE_START'), user('SAID_NEAR_THE_END') + reply(SAME_REPLY)];
    writeFileSync(transcript, end);
    await hook('compact');
    writeFileSync(transcript, start);
    output(3);
    say(end, BOUNDARY, user('SAID_LAST'));
    await hook('session-end');
    for (const text of ['SAID_AT_THE_START', 'SAID_NEAR_THE_END', 'SAID_LAST']) expect([text, times(savedText(), text)]).toEqual([text, 1]);
  });

  test('the newest part an earlier release saved is not paid for again when the start is added', async () => {
    const start = user('SAID_AT_THE_START') + reply(SAME_REPLY) + user('SAID_IN_THE_MIDDLE');
    const newest = user('SAID_NEAR_THE_END') + reply(SAME_REPLY) + user('SAID_LAST');
    writeFileSync(transcript, newest);
    await hook('session-end');
    await sweep();
    writeFileSync(transcript, start);
    output(12);
    say(newest, user('SAID_AFTER_THE_RESUME'));
    await hook('session-end');
    for (let i = 0; i < 2; i++) await sweep();
    for (const text of ['SAID_AT_THE_START', 'SAID_IN_THE_MIDDLE', 'SAID_NEAR_THE_END', 'SAID_LAST', 'SAID_AFTER_THE_RESUME']) expect([text, sent(text)]).toEqual([text, 1]);
    // Said twice, to different messages: each is read once, with what it answers.
    expect(sent(SAME_REPLY)).toBe(2);
  });

  test('a session an earlier release saved whole although one compaction had its own file: the end is not paid for again', async () => {
    const [before, part, rest] = [user('SAID_BEFORE') + BOUNDARY, user('SAID_IN_THE_MIDDLE') + BOUNDARY, user('SAID_NEAR_THE_END') + reply('DONE_THEN')];
    say(before, part, rest);
    await hook('session-end');
    await sweep();
    writeFileSync(transcript, before + part.slice(0, -BOUNDARY.length));
    await hook('compact');
    writeFileSync(transcript, before + part + rest + user('SAID_LAST'));
    await hook('session-end');
    for (let i = 0; i < 2; i++) await sweep();
    for (const text of ['SAID_BEFORE', 'SAID_NEAR_THE_END', 'DONE_THEN', 'SAID_LAST']) expect([text, sent(text)]).toEqual([text, 1]);
  });
});
