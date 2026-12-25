/**
 * CHATREWRITE-297000: OpenClaw asks for a compaction because the stored chat passed
 * `maxActiveTranscriptBytes`. A fold leaves the stored chat at its size, so the
 * engine has to let OpenClaw write a summary. The real gateway runs the same case in
 * test/openclaw-context-engine-native.serial.test.ts.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';

type HostParams = { sessionId: string; sessionTarget?: { storePath?: string } };
const LIMIT = 2 * 1024 * 1024;
const hostCalls: HostParams[] = [];

/** The host's summarizer: replaces all but the last two stored messages with a summary entry. */
mock.module('openclaw/plugin-sdk/core', () => ({
  delegateCompactionToRuntime: async (params: HostParams) => {
    hostCalls.push(params);
    const path = params.sessionTarget!.storePath!;
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    const summary = `summary of ${lines.length - 2} messages`;
    writeFileSync(path, [JSON.stringify({ type: 'compaction', summary }), ...lines.slice(-2)].join('\n'));
    return { ok: true, compacted: true, result: { summary, tokensBefore: 1, tokensAfter: 1 } };
  },
  buildMemorySystemPromptAddition: () => undefined,
}));

import { __resetSdkLoadStateForTests, createGBrainContextEngine } from '../src/core/context-engine.ts';
import { canonicalSessionDirKey } from '../src/core/context/folding.ts';
import pluginEntry from '../src/openclaw-context-engine.ts';

const toolTurn = (n: number, chars: number) => [
  { role: 'user', content: `question ${n}` },
  { role: 'assistant', content: [{ type: 'toolCall', id: `call_${n}`, name: 'read', arguments: { path: `f${n}` } }] },
  { role: 'toolResult', toolCallId: `call_${n}`, toolName: 'read', isError: false, content: [{ type: 'text', text: `line ${n}\n`.repeat(Math.ceil(chars / 8)) }] },
  { role: 'assistant', content: `answer ${n}` },
];

describe('compaction at the stored-chat size limit', () => {
  let home: string;
  let transcript: string;
  const sessionId = 'size-limit';
  const messages = Array.from({ length: 60 }, (_, n) => toolTurn(n, 40_000)).flat();

  beforeEach(() => {
    __resetSdkLoadStateForTests();
    hostCalls.length = 0;
    home = mkdtempSync(join(tmpdir(), 'gbrain-size-limit-'));
    transcript = join(home, 'transcript.jsonl');
    writeFileSync(transcript, messages.map((message) => JSON.stringify(message)).join('\n'));
  });
  afterEach(() => {
    __resetSdkLoadStateForTests();
    rmSync(home, { recursive: true, force: true });
  });

  const isolated = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_CONTEXT_FOLDING: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, fn);
  /** What OpenClaw 2026.6.1 to 2026.12.8 passes from its pre-turn check. */
  const hostRequest = (trigger: 'transcript_bytes' | 'tokens', currentTokenCount: number, sessionKey = 'agent:main:main') => ({
    sessionId, sessionKey, sessionTarget: { agentId: 'main', sessionId, sessionKey, storePath: transcript },
    force: true, compactionTarget: 'budget', tokenBudget: 1_000_000, currentTokenCount,
    runtimeContext: { forceReason: 'preflight_required', preflightCompactionTrigger: trigger },
  });
  const storedBytes = () => Buffer.byteLength(readFileSync(transcript, 'utf8'));
  const storedSummaries = () => readFileSync(transcript, 'utf8').split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.type === 'compaction');

  test('a chat over 2 MB with foldable tool results gets a stored summary, not a fold', () => isolated(async () => {
    const engine = createGBrainContextEngine({ workspaceDir: home });
    await engine.assemble({ sessionId, sessionKey: 'agent:main:main', messages, tokenBudget: 1_000_000 });
    expect(storedBytes()).toBeGreaterThan(LIMIT);

    const result = await engine.compact(hostRequest('transcript_bytes', 115));

    expect(hostCalls).toHaveLength(1);
    expect(storedSummaries()).toHaveLength(1);
    expect(storedBytes()).toBeLessThan(LIMIT);
    expect(result).toMatchObject({ ok: true, compacted: true, result: { summary: 'summary of 238 messages', gbrain_fold: { path: 'runtime_fallback', reason: 'transcript_bytes' } } });
  }));

  test('a fold planned earlier is dropped, so the summary does not leave it waiting', () => isolated(async () => {
    const engine = createGBrainContextEngine({ workspaceDir: home });
    const assemble = () => engine.assemble({ sessionId, sessionKey: 'agent:main:main', messages, tokenBudget: 1_000_000 });
    const pending = join(home, '.gbrain', 'context-folds', canonicalSessionDirKey(sessionId, 'id')!, 'pending-fold.json');
    await assemble();
    expect(await engine.compact(hostRequest('tokens', 980_000))).toMatchObject({ compacted: true, result: { gbrain_fold: { path: 'fold' } } });
    expect(existsSync(pending)).toBe(true);
    expect(hostCalls).toHaveLength(0);

    await engine.compact(hostRequest('transcript_bytes', 115));

    expect(existsSync(pending)).toBe(false);
    expect(hostCalls).toHaveLength(1);
    expect((await assemble()).messages).toEqual(messages);
  }));

  test('an agent excluded from GBrain gets OpenClaw\'s summary too', () => isolated(async () => {
    const factories = new Map<string, (ctx?: { workspaceDir?: string; agentId?: string }) => ReturnType<typeof createGBrainContextEngine>>();
    pluginEntry.register({
      pluginConfig: { workspaceDir: home, excludedAgentIds: ['side-agent'] },
      registerContextEngine: (id, factory) => { factories.set(id, factory); },
      registerTool: () => {},
    });
    const factory = factories.get('gbrain-context-engine')!;
    for (const engine of [factory({ workspaceDir: home, agentId: 'side-agent' }), factory()]) {
      expect(await engine.compact(hostRequest('transcript_bytes', 115, 'agent:side-agent:main'))).toMatchObject({ ok: true, compacted: true });
    }
    expect(hostCalls).toHaveLength(2);
    expect(storedSummaries()).toHaveLength(1);
    expect(existsSync(join(home, '.gbrain', 'context-folds'))).toBe(false);
  }));
});
