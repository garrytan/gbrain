/**
 * #10883: OpenClaw compactions of one session overlap. Every segment keeps its whole window, and Dream synthesizes each
 * turn once: a segment's turns that an earlier segment holds are left out of what the models read.
 * SERIAL: mutates GBRAIN_HOME and fakes the host's transcript runtime. Synthetic content only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __resetSdkLoadStateForTests, __setTranscriptRuntimeLoaderForTests, createGBrainContextEngine } from '../src/core/context-engine.ts';
import { recordCaptureIfOff } from '../src/core/context/capture-consent.ts';
import { ledgerFileName, readSegmentLedger, segmentFileName } from '../src/core/context/corpus-segments.ts';
import { parseCorpusTurns } from '../src/core/context/corpus-turns.ts';
import { judgeSignificance, runPhaseSynthesize, TRIAGE_VERSION } from '../src/core/cycle/synthesize.ts';
import { discoverTranscripts, type DiscoverOpts, type DiscoveredTranscript } from '../src/core/cycle/transcript-discovery.ts';
import { TIER_DEFAULTS } from '../src/core/model-config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const SID = 'oc-repeat';
const target = { agentId: 'main', sessionId: SID, sessionKey: 'agent:main:one', storePath: '/x/agents/main/sessions/sessions.json' };
const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 10, minute)).toISOString();
let nextId = 0;
const turn = (text: string, minute = 0, role: 'user' | 'assistant' = 'user', id: string | undefined = `e${nextId++}`) =>
  ({ type: 'message', ...(id ? { id } : {}), timestamp: at(minute), message: { role, content: [{ type: 'text', text }] } });
type Event = ReturnType<typeof turn>;
const compaction = { type: 'compaction', id: 'cp', timestamp: at(0) };
/** Eight turns, over Dream's 2,000 characters together. */
const long = Array.from({ length: 8 }, (_, i) => turn(`Turn ${i}: ${'alice-example weighed the acme-example plan again. '.repeat(7)}`, i, i % 2 ? 'assistant' : 'user'));
const said = (events: Event[]) => events.map(e => e.message.content[0]!.text.trim());
const bodies = (text: string) => parseCorpusTurns(text).map(t => t.body);
const readBy = (t: DiscoveredTranscript) => t.unread ?? t.content;

let home: string;
const corpus = () => join(home, '.gbrain', 'transcripts', 'corpus');
const spool = () => join(corpus(), 'sourced');
const ledger = () => readSegmentLedger(spool(), SID);
/** Saved segment paths in ledger order. */
const segments = () => ledger().map(e => join(spool(), readdirSync(spool()).find(n => n.startsWith(`${SID}.seg-${e.hash}`) && n.endsWith('.txt'))!));
const inHome = <T>(fn: () => Promise<T>) => withEnv({ DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_MEMORABLE: undefined, ANTHROPIC_API_KEY: undefined, GBRAIN_HOME: home }, fn);
const dream = (opts: Partial<DiscoverOpts> = {}) => discoverTranscripts({ corpusDir: corpus(), skipRepeatedTurns: true, ...opts });
/** What Dream reads, per segment in ledger order; null for a segment it leaves out. */
const reads = (opts: Partial<DiscoverOpts> = {}) => {
  const found = new Map(dream(opts).map(t => [t.filePath, t]));
  return segments().map(p => (found.has(p) ? bodies(readBy(found.get(p)!)) : null));
};
const pending: unknown[][] = [];
async function compact(events: unknown[]) {
  pending.push(events);
  __setTranscriptRuntimeLoaderForTests(async () => ({ readSessionTranscriptEvents: async () => [{ type: 'session', id: SID, timestamp: at(0) }, ...pending.shift()!] }));
  const result = await createGBrainContextEngine({ workspaceDir: join(home, 'ws') }).compact({ sessionId: SID, sessionTarget: target } as never);
  expect((result.result as { gbrain_checkpoint?: { status: string } }).gbrain_checkpoint?.status).toBe('banked');
}
const saved = () => segments().map(p => bodies(readFileSync(p, 'utf8')));

beforeEach(() => {
  __resetSdkLoadStateForTests();
  home = mkdtempSync(join(tmpdir(), 'gb-oc-repeat-'));
  mkdirSync(join(home, 'ws'), { recursive: true });
});
afterEach(() => {
  __setTranscriptRuntimeLoaderForTests(undefined);
  rmSync(home, { recursive: true, force: true });
});

describe('what Dream reads from OpenClaw compactions that overlap (#10883)', () => {
  test('a retry and a grown window: every window is saved whole, and Dream reads each turn once', () => inHome(async () => {
    const more = [turn('A decision: acme-example ships in May.', 20), turn('Noted.', 21, 'assistant')];
    const last = turn('And bob-example owns it.', 30);
    for (const events of [long, [...long, ...more], [...long, ...more, last], [...long, ...more, last]]) await compact(events);
    expect(saved()).toEqual([said(long), said([...long, ...more]), said([...long, ...more, last])]);
    expect(reads()).toEqual([said(long), said(more), said([last])]);
    expect(discoverTranscripts({ corpusDir: corpus() }).map(t => t.unread)).toEqual([undefined, undefined, undefined]);
  }));

  test('a window that starts later is read from its first new turn, and one with nothing new is left out', () => inHome(async () => {
    const more = turn('New.', 20);
    await compact(long);
    await compact([...long.slice(5), more, turn('x '.repeat(1200), 21)]);
    expect(reads()[1]).toEqual(['New.', 'x '.repeat(1200).trim()]);
    await compact(long.slice(1));
    expect(reads()[2]).toBeNull();
  }));

  test('the same words said again, at the same time or after a boundary, are read again', () => inHome(async () => {
    const yes = turn('Yes.', 20);
    await compact([...long, yes]);
    const again = turn('Yes.', 20);
    const third = turn('Yes.', 3);
    await compact([...long, yes, again, third]);
    expect(reads()).toEqual([said([...long, yes]), ['Yes.', 'Yes.']]);
    const topic = 'z '.repeat(1200);
    await compact([...long, yes, compaction, turn('Yes.', 20), turn(topic, 40)]);
    expect(reads()[2]).toEqual(['Yes.', topic.trim()]);
  }));

  test('compactions that run at the same time are each read once', () => inHome(async () => {
    const [b, c] = [turn('B.', 20), turn('C.', 21)];
    await compact(long);
    await Promise.all([compact([...long, b]), compact([...long, b, c])]);
    expect(saved()).toHaveLength(3);
    expect(reads().flat().filter(text => text === 'B.' || text === 'C.').sort()).toEqual(['B.', 'C.']);
  }));

  test('the whole file is read when it is not certain that Dream reads the turns elsewhere', () => inHome(async () => {
    const more = turn('New.', 20);
    const whole = said([...long, more]);
    await compact(long);
    await compact([...long, more]);
    const [first] = segments();
    const text = readFileSync(first!, 'utf8');
    const file = join(spool(), ledgerFileName(SID));
    const entries = readFileSync(file, 'utf8');
    expect(reads()[1]).toEqual(['New.']);

    rmSync(first!);
    expect(dream().map(t => bodies(readBy(t)))).toEqual([whole]);
    writeFileSync(first!, text);
    writeFileSync(first!, text.replace('\n\n[assistant]\nTurn 1', '\n\nTurn 1'));
    expect(reads()[1]).toEqual(whole);
    writeFileSync(first!, text);
    for (const broken of [
      JSON.stringify(ledger().map(({ hash, ts }) => ({ hash, ts }))),
      JSON.stringify(ledger().map(e => ({ ...e, turns: e.turns!.slice(1) }))),
      JSON.stringify(ledger().map(e => ({ ...e, turns: 'x' }))),
      'not json',
    ]) {
      writeFileSync(file, broken);
      expect(dream().find(t => t.filePath !== first)!.unread).toBeUndefined();
    }
    writeFileSync(file, entries);
    const old = new Date(Date.now() - 86_400_000);
    utimesSync(first!, old, old);
    expect(reads({ sinceMs: Date.now() - 3_600_000 })).toEqual([null, whole]);
  }));

  test('a turn without an id, and a turn of another source, are read again', () => inHome(async () => {
    const bare = long.map(e => ({ type: 'message', timestamp: e.timestamp, message: e.message }));
    await compact(bare);
    await compact([...bare, turn('New.', 20)]);
    expect(reads()[1]).toEqual(said([...long, turn('New.', 20)]));
    rmSync(spool(), { recursive: true });
    await compact(long);
    await compact([...long, turn('New.', 20)]);
    const [entry] = ledger();
    const [first] = segments();
    writeFileSync(join(spool(), segmentFileName(SID, entry!.hash, 'team-example')), readFileSync(first!));
    rmSync(first!);
    expect(dream().filter(t => !t.filePath.includes('team-example')).map(t => bodies(readBy(t)))).toEqual([said([...long, turn('New.', 20)])]);
  }));

  test('turns of a first segment that is too short, excluded or switched off are read from the next one', () => inHome(async () => {
    await compact(long.slice(0, 3));
    expect(dream()).toEqual([]);
    await compact(long);
    expect(reads()).toEqual([null, said(long)]);

    rmSync(spool(), { recursive: true });
    const medical = turn('A medical question.', 0);
    await compact([medical, ...long]);
    await compact([...long, turn('New.', 20)]);
    expect(reads({ excludePatterns: ['medical'] })).toEqual([null, said([...long, turn('New.', 20)])]);
    expect(reads()[1]).toEqual(['New.']);
    recordCaptureIfOff({ memory: { auto_writeback: 'off' } } as never, segments()[0]!, `[user]\n${said(long)[0]}\n`);
    expect(reads()[1]).toEqual([said(long)[0]!, 'New.']);
  }));

  test('a switched-off turn is not read, and not sent along as an earlier turn', () => inHome(async () => {
    const question = turn('Which date fits alice-example?', 19);
    await compact([...long, question]);
    await compact([...long, question, turn('The second one.', 20)]);
    recordCaptureIfOff({ memory: { auto_writeback: 'off' } } as never, segments()[1]!, '[user]\nWhich date fits alice-example?\n');
    const second = dream().find(t => t.filePath === segments()[1])!;
    expect(bodies(readBy(second))).toEqual(['The second one.']);
    expect(second.earlier).not.toContain('Which date');
  }));

  test('a short remainder goes to triage with the end of the turns before it', () => inHome(async () => {
    const question = turn('Which date fits alice-example?', 19);
    await compact([...long, question]);
    await compact([...long, question, turn('The second one.', 20)]);
    const second = dream().find(t => t.filePath === segments()[1])!;
    expect(second.earlier!.length).toBeLessThanOrEqual(1500);
    let judged = '';
    await judgeSignificance({ create: async (request: { messages: Array<{ content: unknown }> }) => {
      judged = String(request.messages[0]!.content);
      return { content: [{ type: 'text', text: '{"score":0.1}' }] };
    } } as never, second);
    const [before, after] = judged.split('</earlier_turns>');
    expect(before).toContain('EARLIER TURNS (already processed');
    expect(before).toContain('Which date fits alice-example?');
    expect(after).toContain('The second one.');
    expect(judged).not.toContain('Turn 0:');
  }));
});

describe('the synthesize phase (#10883)', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await engine.executeRaw(`DELETE FROM minion_jobs`); await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'dream.%'`); });
  const jobs = async () => (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'subagent'`))[0]!.n;

  /** Run the phase with every segment already judged worth it, finish its children, and return their prompts by segment. */
  async function prompts() {
    await engine.setConfig('dream.synthesize.enabled', 'true');
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus());
    for (const t of dream()) {
      await engine.putDreamVerdict(t.filePath, t.contentHash, { worth_processing: true, reasons: ['seed'], score: 0.9, content_type: null,
        segments: [], entities: [], model: TIER_DEFAULTS.utility, triage_version: TRIAGE_VERSION });
    }
    const brainDir = join(home, 'brain');
    if (!existsSync(brainDir)) mkdirSync(brainDir);
    let running = true;
    const finish = (async () => {
      while (running) {
        await Bun.sleep(30);
        await engine.executeRaw(`UPDATE minion_jobs SET status = 'cancelled', finished_at = now() WHERE name = 'subagent' AND status IN ('waiting', 'active')`);
      }
    })();
    try {
      await runPhaseSynthesize(engine, { brainDir, dryRun: false });
    } finally {
      running = false;
      await finish;
    }
    await engine.executeRaw(`UPDATE minion_jobs SET status = 'completed' WHERE name = 'subagent'`);
    const rows = await engine.executeRaw<{ prompt: string }>(`SELECT data->>'prompt' AS prompt FROM minion_jobs WHERE name = 'subagent' ORDER BY id`);
    return segments().map(p => rows.filter(r => r.prompt.includes(p)).map(r => ({ text: r.prompt.slice(r.prompt.indexOf('<transcript>'), r.prompt.indexOf('</transcript>')), prompt: r.prompt })));
  }

  test('a repeated turn is sent once, and a removed first segment does not pay for its turns again', () => inHome(async () => {
    const [question, answer] = [turn('Which date fits alice-example?', 19), turn('The second one.', 20)];
    await compact([...long, question]);
    await compact([...long, question, answer]);
    const [first, second] = await prompts();
    expect(first!).toHaveLength(1);
    expect(first![0]!.text).toContain('Which date fits');
    expect(second!).toHaveLength(1);
    expect(second![0]!.text).toContain('The second one.');
    expect(second![0]!.text).not.toContain('Which date fits');
    expect(second![0]!.prompt).toContain('Which date fits');

    rmSync(segments()[0]!);
    await engine.executeRaw(`DELETE FROM config WHERE key = 'dream.synthesize.last_completion_ts'`);
    expect(await jobs()).toBe(2);
    await runPhaseSynthesize(engine, { brainDir: join(home, 'brain'), dryRun: false });
    expect(await jobs()).toBe(2);
  }), 60_000);

  test('new turns too long for one prompt are sent with the whole file, so chunk keys always name the same text', () => inHome(async () => {
    const huge = turn('acme-example notes. '.repeat(19_000), 20);
    await compact(long);
    await compact([...long, huge]);
    await engine.setConfig('dream.synthesize.max_prompt_tokens', '100000');
    const second = (await prompts())[1]!;
    expect(second.length).toBeGreaterThan(1);
    expect(second[0]!.text).toContain('Turn 0:');
  }), 60_000);
});
