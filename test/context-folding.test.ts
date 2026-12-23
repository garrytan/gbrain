/**
 * Unit & integration tests for D1 OpenClaw context folding + unfold(id) (GST-5100).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import {
  createGBrainContextEngine,
  __resetSdkLoadStateForTests,
} from '../src/core/context-engine.ts';
import pluginEntry from '../src/openclaw-context-engine.ts';
import {
  ContextFoldStore,
  FOLD_ID_RE,
  assembleMessagesWithFolding,
  canonicalSessionDirKey,
  createUnfoldTool,
  formatFoldDigest,
  planCompactWithFolding,
  resolveContextFoldingConfig,
  type FoldableMessage,
} from '../src/core/context/folding.ts';
import { estimateMessageTokens } from '../src/core/context/openclaw-core.ts';

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-fold-ws-'));
  mkdirSync(join(dir, 'memory'), { recursive: true });
  mkdirSync(join(dir, 'ops'), { recursive: true });
  writeFileSync(join(dir, 'memory', 'heartbeat-state.json'), JSON.stringify({ userAwake: true }));
  writeFileSync(join(dir, 'memory', 'upcoming-flights.json'), JSON.stringify({}));
  return dir;
}

function makeToolTurn(id: string, toolName: string, body: string, opts: { isError?: boolean } = {}) {
  return [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id, name: toolName, arguments: { cmd: 'run' } }],
    },
    {
      role: 'toolResult',
      toolCallId: id,
      toolName,
      isError: opts.isError ?? false,
      content: [{ type: 'text', text: body }],
    },
  ];
}

function bigOutput(tag: string, lines = 80): string {
  const arr: string[] = [`START ${tag} header line`];
  for (let i = 1; i < lines - 1; i++) {
    arr.push(`[${tag}] payload line ${i}: ${'x'.repeat(60)}`);
  }
  arr.push(`END ${tag} footer line`);
  return arr.join('\n') + '\n';
}

describe('OpenClaw D1 context folding + unfold(id) (GST-5100)', () => {
  let tmpHome: string;
  let workspaceDir: string;

  beforeEach(() => {
    __resetSdkLoadStateForTests();
    tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-fold-home-'));
    workspaceDir = makeWorkspace();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  const foldViaCompact = async (
    engine: ReturnType<typeof createGBrainContextEngine>,
    params: {
      sessionId: string;
      sessionKey?: string;
      messages: Array<{ role: string; content: unknown; [k: string]: unknown }>;
      tokenBudget: number;
    },
  ) => {
    const obs = await engine.assemble({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      messages: params.messages,
      tokenBudget: params.tokenBudget,
    });
    const cmp = await engine.compact({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      currentTokenCount: Math.max(obs.estimatedTokens, params.tokenBudget + 1),
      tokenBudget: params.tokenBudget,
    });
    expect(cmp.ok).toBe(true);
    expect(cmp.compacted).toBe(true);
    return engine.assemble({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      messages: params.messages,
      tokenBudget: params.tokenBudget,
    });
  };

  const inIsolatedHome = <T>(fn: () => T | Promise<T>) =>
    withEnv(
      {
        GBRAIN_HOME: tmpHome,
        GBRAIN_CONTEXT_FOLDING: undefined,
        DATABASE_URL: undefined,
        GBRAIN_DATABASE_URL: undefined,
      },
      fn,
    );

  it('formats compact deterministic labelled notes preserving tool name, error flag, byte/char/line size, head+tail lines, and unfold instruction', () => {
    const body = 'first meaningful line\nmiddle content\nlast meaningful line\n';
    const note = formatFoldDigest('f3', 'bash', true, body);
    expect(note).toContain('[folded f3:');
    expect(note).toContain('output of bash (error)');
    expect(note).toContain(`${body.length} chars (${Buffer.byteLength(body, 'utf8')} bytes)`);
    expect(note).toContain('3 lines');
    expect(note).toContain('First line: "first meaningful line"');
    expect(note).toContain('Last line: "last meaningful line"');
    expect(note).toContain('Call unfold with id "f3" to read it in full.');

    const single = formatFoldDigest('f4', 'read_file', false, 'only one line\n');
    expect(single).toContain('1 lines');
    expect(single).toContain('First line: "only one line"');
    expect(single).not.toContain('Last line:');
  });

  it('folds older finished tool outputs on compact -> assemble while keeping recent active tail unfolded and shrinking footprint dramatically', async () => {
    await inIsolatedHome(async () => {
      const engine = createGBrainContextEngine({ workspaceDir });
      expect(engine.info.ownsCompaction).toBe(true);

      const out1 = bigOutput('step1', 120);
      const out2 = bigOutput('step2', 120);
      const out3 = bigOutput('step3-recent', 120);
      const out4 = bigOutput('step4-newest', 120);
      const messages = [
        { role: 'user', content: 'Fix the failing test suite.' },
        ...makeToolTurn('tc_1', 'bash', out1, { isError: true }),
        ...makeToolTurn('tc_2', 'read', out2),
        ...makeToolTurn('tc_3', 'grep', out3),
        ...makeToolTurn('tc_4', 'bash', out4),
      ];

      const rawChars = JSON.stringify(messages).length;
      const rawTokens = Math.ceil(rawChars / 4);

      // Turn N assemble observes live messages under budget before compaction triggers.
      const beforeCompact = await engine.assemble({ sessionId: 'sess-main', messages });
      expect(beforeCompact.messages).toBe(messages);

      const compactRes = await engine.compact({
        sessionId: 'sess-main',
        currentTokenCount: rawTokens + 1000,
        tokenBudget: Math.floor(rawTokens * 0.75) + 1000,
      });
      expect(compactRes.ok).toBe(true);
      expect(compactRes.compacted).toBe(true);
      expect((compactRes.result as Record<string, unknown>)?.tokensBefore).toBe(rawTokens + 1000);

      // An empty pre-turn assemble must NOT clear the pending fold.
      const emptyPre = await engine.assemble({ sessionId: 'sess-main', messages: [] });
      expect(emptyPre.messages).toEqual([]);

      const assembled = await engine.assemble({ sessionId: 'sess-main', messages });
      expect(assembled.estimatedTokens).toBeLessThan(rawTokens * 0.65);

      const toolResults = assembled.messages.filter((m) => m.role === 'toolResult');
      expect(toolResults).toHaveLength(4);

      const r1 = (toolResults[0]!.content as Array<{ text: string }>)[0]!.text;
      const r2 = (toolResults[1]!.content as Array<{ text: string }>)[0]!.text;
      const r3 = (toolResults[2]!.content as Array<{ text: string }>)[0]!.text;
      const r4 = (toolResults[3]!.content as Array<{ text: string }>)[0]!.text;

      expect(r1).toContain('[folded f1: output of bash (error)');
      expect(r1).toContain('START step1 header line');
      expect(r1).toContain('END step1 footer line');
      expect(r1).toContain('Call unfold with id "f1"');
      expect(r2).toContain('[folded f2: output of read');
      expect(r2).toContain('Call unfold with id "f2"');
      expect(r3).toBe(out3);
      expect(r4).toBe(out4);

      const u1 = await engine.unfold({ sessionId: 'sess-main', id: 'f1' });
      expect(u1.ok).toBe(true);
      if (u1.ok) {
        expect(u1.text).toBe(out1);
        expect(u1.truncated).toBe(false);
        expect(u1.toolName).toBe('bash');
      }

      const u2 = await engine.unfold({ sessionId: 'sess-main', id: 'f2' });
      expect(u2.ok).toBe(true);
      if (u2.ok) expect(u2.text).toBe(out2);

      const assembledAgain = await engine.assemble({ sessionId: 'sess-main', messages });
      expect((assembledAgain.messages.filter((m) => m.role === 'toolResult')[0]!.content as Array<{ text: string }>)[0]!.text).toBe(r1);
    });
  });

  it('persists folded outputs across engine restarts and keeps strict per-session isolation', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'restart-folds');
      const outA = 'alpha-secret-line-1\n' + 'a'.repeat(1200) + '\nalpha-secret-last\n';
      const messagesA = [
        { role: 'user', content: 'run A' },
        ...makeToolTurn('a_1', 'bash', outA),
        ...makeToolTurn('a_2', 'bash', bigOutput('a_recent1', 20)),
        ...makeToolTurn('a_3', 'bash', bigOutput('a_recent2', 20)),
      ];

      const engine1 = createGBrainContextEngine({ workspaceDir, foldStore: new ContextFoldStore({ storeDir }) });
      const obs1 = await engine1.assemble({ sessionId: 'sess-A', sessionKey: 'agent:main:chat-a', messages: messagesA });
      await engine1.compact({ sessionId: 'sess-A', sessionKey: 'agent:main:chat-a', currentTokenCount: obs1.estimatedTokens + 200, tokenBudget: obs1.estimatedTokens });
      await engine1.assemble({ sessionId: 'sess-A', sessionKey: 'agent:main:chat-a', messages: messagesA });

      // Brand-new store + engine instance pointing at the same storeDir simulates a restart.
      const engine2 = createGBrainContextEngine({ workspaceDir, foldStore: new ContextFoldStore({ storeDir }) });

      const fromDisk = await engine2.unfold({ sessionId: 'sess-A', id: 'f1' });
      expect(fromDisk.ok).toBe(true);
      if (fromDisk.ok) expect(fromDisk.text).toBe(outA);

      const otherSession = await engine2.unfold({ sessionId: 'sess-B', id: 'f1' });
      expect(otherSession.ok).toBe(false);
      if (!otherSession.ok) expect(otherSession.code).toBe('fold_not_found');

      const resetSession = await engine2.unfold({ sessionId: 'sess-A-after-new', sessionKey: 'agent:main:chat-a', id: 'f1' });
      expect(resetSession.ok).toBe(false);
      if (!resetSession.ok) expect(resetSession.code).toBe('fold_not_found');

      const moreA = [
        ...messagesA,
        ...makeToolTurn('a_4', 'read', bigOutput('a_new1', 30)),
        ...makeToolTurn('a_5', 'read', bigOutput('a_new2', 30)),
      ];
      const obs2 = await engine2.assemble({ sessionId: 'sess-A', messages: moreA });
      await engine2.compact({ sessionId: 'sess-A', currentTokenCount: obs2.estimatedTokens + 200, tokenBudget: obs2.estimatedTokens });
      const afterRestartFold = await engine2.assemble({ sessionId: 'sess-A', messages: moreA });
      const tr = afterRestartFold.messages.filter((m) => m.role === 'toolResult');
      expect((tr[0]!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');
      expect((tr[1]!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f2:');
    });
  });

  it('handles unknown, invalid/path-traversal, and evicted fold IDs cleanly without crashing', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'custom-folds');
      const store = new ContextFoldStore({
        storeDir,
        maxEntriesPerSession: 2,
        maxBytesPerSession: 1024 * 1024,
        maxSessions: 8,
      });
      const engine = createGBrainContextEngine({
        workspaceDir,
        foldStore: store,
        contextFolding: { keepRecentSteps: 0, minChars: 100, targetRatio: 0.1 },
      });

      const messages = [
        { role: 'user', content: 'eviction test' },
        ...makeToolTurn('e_1', 'bash', bigOutput('first', 25)),
        ...makeToolTurn('e_2', 'bash', bigOutput('second', 25)),
        ...makeToolTurn('e_3', 'bash', bigOutput('third', 25)),
      ];

      await foldViaCompact(engine, { sessionId: 'sess-evict', messages, tokenBudget: 500 });

      const evicted = await engine.unfold({ sessionId: 'sess-evict', id: 'f1' });
      expect(evicted.ok).toBe(false);
      if (!evicted.ok) {
        expect(evicted.code).toBe('fold_evicted');
        expect(evicted.message).toContain('fold_evicted');
      }

      expect((await engine.unfold({ sessionId: 'sess-evict', id: 'f2' })).ok).toBe(true);
      expect((await engine.unfold({ sessionId: 'sess-evict', id: 'f3' })).ok).toBe(true);

      const unknown = await engine.unfold({ sessionId: 'sess-evict', id: 'f99' });
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) expect(unknown.code).toBe('fold_not_found');

      for (const bad of ['', 'f0', '../etc/passwd', 'f1/../../secret', 'not-an-id']) {
        const res = await engine.unfold({ sessionId: 'sess-evict', id: bad });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.code).toBe('invalid_fold_id');
      }

      const sessionDirs = readdirSync(storeDir);
      expect(sessionDirs).toHaveLength(1);
      const sessionPath = join(storeDir, sessionDirs[0]!);
      expect(statSync(sessionPath).mode & 0o077).toBe(0);
      expect(existsSync(join(sessionPath, 'f1.txt'))).toBe(false);
      expect(existsSync(join(sessionPath, 'f2.txt'))).toBe(true);
      expect(statSync(join(sessionPath, 'f2.txt')).mode & 0o077).toBe(0);
    });
  });

  it('falls back to runtime compaction when folding falls short or has nothing eligible to fold', async () => {
    await inIsolatedHome(async () => {
      const engine = createGBrainContextEngine({
        workspaceDir,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });
      // Observe one foldable tool output that fits initial budget estimate, then assemble with
      // oversized user text so the fold actually falls short and triggers fold_fell_short on next compact.
      const foldable = [
        { role: 'user', content: 'initial prompt' },
        ...makeToolTurn('fb_1', 'bash', bigOutput('fb-tool', 40)),
      ];
      await engine.assemble({ sessionId: 'sess-fb', messages: foldable });
      const c1 = await engine.compact({ sessionId: 'sess-fb', currentTokenCount: 2000, tokenBudget: 1500 });
      expect(c1.ok).toBe(true);
      expect(c1.compacted).toBe(true);

      const grownMessages = [
        { role: 'user', content: 'A'.repeat(20000) },
        { role: 'assistant', content: 'B'.repeat(20000) },
      ];
      await engine.assemble({ sessionId: 'sess-fb', messages: grownMessages });

      const c2 = await engine.compact({ sessionId: 'sess-fb', currentTokenCount: 15000, tokenBudget: 8000 });
      expect(c2.reason).toBe('no-runtime');
      expect((c2.result as Record<string, unknown>)?.gbrain_fold).toMatchObject({
        path: 'runtime_fallback',
        reason: 'fold_fell_short',
      });
    });
  });

  it('registers the unfold tool on the OpenClaw plugin surface and honors config/env escape hatches', async () => {
    await inIsolatedHome(async () => {
      const registeredTools: Array<{ factory: (ctx?: Record<string, unknown>) => any; opts?: Record<string, unknown> }> = [];
      const registeredEngines = new Map<string, (ctx?: Record<string, unknown>) => any>();

      pluginEntry.register({
        pluginConfig: { workspaceDir },
        registerContextEngine(id: string, factory: (ctx?: Record<string, unknown>) => unknown) {
          registeredEngines.set(id, factory as any);
        },
        registerTool(toolOrFactory: any, opts?: any) {
          registeredTools.push({
            factory: typeof toolOrFactory === 'function' ? toolOrFactory : () => toolOrFactory,
            opts,
          });
        },
      } as any);

      expect(registeredTools).toHaveLength(1);
      expect(registeredTools[0]!.opts?.name).toBe('unfold');

      const engine = registeredEngines.get('gbrain-context-engine')!({ workspaceDir });
      expect(engine.info.ownsCompaction).toBe(true);

      const payload = bigOutput('plugin-roundtrip', 60);
      const messages = [
        { role: 'user', content: 'Check logs' },
        ...makeToolTurn('p_1', 'bash', payload),
        ...makeToolTurn('p_2', 'bash', bigOutput('p_recent1', 20)),
        ...makeToolTurn('p_3', 'bash', bigOutput('p_recent2', 20)),
      ];
      await foldViaCompact(engine, { sessionId: 'plugin-sess', sessionKey: 'agent:main:plugin', messages, tokenBudget: 1200 });

      const tool = registeredTools[0]!.factory({ sessionId: 'plugin-sess', sessionKey: 'agent:main:plugin' });
      expect(tool.name).toBe('unfold');
      expect(tool.catalogMode).toBe('direct-only');
      const toolOut = await tool.execute('call_u1', { id: 'f1' });
      expect(toolOut.content[0].text).toBe(payload);
      expect(toolOut.details).toMatchObject({ ok: true, id: 'f1', toolName: 'bash', truncated: false });

      const toolMiss = await tool.execute('call_u2', { id: 'f404' });
      expect(toolMiss.content[0].text).toContain('fold_not_found');
      expect(toolMiss.details).toMatchObject({ ok: false, code: 'fold_not_found', id: 'f404' });

      // Escape hatch 1: pluginConfig.contextFolding = false
      const disabledTools: unknown[] = [];
      let disabledEngineFactory!: (ctx?: Record<string, unknown>) => any;
      pluginEntry.register({
        pluginConfig: { workspaceDir, contextFolding: false },
        registerContextEngine(_id: string, factory: (ctx?: Record<string, unknown>) => unknown) { disabledEngineFactory = factory as any; },
        registerTool(t: any) { disabledTools.push(t); },
      } as any);
      expect(disabledTools).toHaveLength(0);
      expect(disabledEngineFactory({ workspaceDir }).info.ownsCompaction).toBe(false);

      // Escape hatch 2: GBRAIN_CONTEXT_FOLDING=0
      await withEnv({ GBRAIN_CONTEXT_FOLDING: '0' }, () => {
        expect(resolveContextFoldingConfig().enabled).toBe(false);
        expect(createGBrainContextEngine({ workspaceDir }).info.ownsCompaction).toBe(false);
        expect(registeredTools[0]!.factory({ sessionId: 'plugin-sess' })).toBeNull();
      });

      // Escape hatch 3: file-plane config.json context_folding: false
      mkdirSync(join(tmpHome, '.gbrain'), { recursive: true });
      writeFileSync(join(tmpHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', context_folding: false }));
      expect(resolveContextFoldingConfig().enabled).toBe(false);
    });
  });

  it('never folds non-text media tool results or short outputs, and caps oversized unfold outputs cleanly', async () => {
    await inIsolatedHome(async () => {
      const engine = createGBrainContextEngine({
        workspaceDir,
        contextFolding: { keepRecentSteps: 0, minChars: 600, unfoldCap: 500, targetRatio: 0.1 },
      });
      const huge = 'H'.repeat(1200);
      const short = 'short output';
      const messages = [
        { role: 'user', content: 'test' },
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'm_short', name: 'bash' },
            { type: 'toolCall', id: 'm_img', name: 'screenshot' },
            { type: 'toolCall', id: 'm_huge', name: 'read' },
          ],
        },
        { role: 'toolResult', toolCallId: 'm_short', toolName: 'bash', content: [{ type: 'text', text: short }] },
        { role: 'toolResult', toolCallId: 'm_img', toolName: 'screenshot', content: [{ type: 'text', text: 'I'.repeat(800) }, { type: 'image', data: 'abc' }] },
        { role: 'toolResult', toolCallId: 'm_huge', toolName: 'read', content: [{ type: 'text', text: huge }] },
      ];

      const res = await foldViaCompact(engine, { sessionId: 'sess-edge', messages, tokenBudget: 400 });
      const trs = res.messages.filter((m) => m.role === 'toolResult');

      expect((trs[0]!.content as Array<{ text: string }>)[0]!.text).toBe(short);
      expect(trs[1]!.content as Array<{ type: string }>).toHaveLength(2);
      expect((trs[2]!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');

      const unfolded = await engine.unfold({ sessionId: 'sess-edge', id: 'f1' });
      expect(unfolded.ok).toBe(true);
      if (unfolded.ok) {
        expect(unfolded.truncated).toBe(true);
        expect(unfolded.text).toContain('H'.repeat(500));
        expect(unfolded.text).toContain('[unfold cut this output at 500 of 1200 chars]');
      }
    });
  });

  it('enforces per-session byte caps and cross-session directory limits cleanly', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'bounded-folds');
      const store = new ContextFoldStore({
        storeDir,
        maxEntriesPerSession: 50,
        maxBytesPerSession: 2200,
        maxSessions: 2,
      });
      const engine = createGBrainContextEngine({
        workspaceDir,
        foldStore: store,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });

      const msgs = [
        { role: 'user', content: 'byte cap test' },
        ...makeToolTurn('b_1', 'bash', '1'.repeat(1000)),
        ...makeToolTurn('b_2', 'bash', '2'.repeat(1000)),
        ...makeToolTurn('b_3', 'bash', '3'.repeat(1000)),
      ];
      await foldViaCompact(engine, { sessionId: 's-bytes', messages: msgs, tokenBudget: 400 });

      const r1 = await engine.unfold({ sessionId: 's-bytes', id: 'f1' });
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.code).toBe('fold_evicted');
      expect((await engine.unfold({ sessionId: 's-bytes', id: 'f2' })).ok).toBe(true);
      expect((await engine.unfold({ sessionId: 's-bytes', id: 'f3' })).ok).toBe(true);

      for (const sid of ['s-two', 's-three']) {
        await foldViaCompact(engine, {
          sessionId: sid,
          messages: [{ role: 'user', content: sid }, ...makeToolTurn(`${sid}_1`, 'read', 'z'.repeat(1000))],
          tokenBudget: 200,
        });
      }
      expect(readdirSync(storeDir).length).toBeLessThanOrEqual(2);
    });
  });

  it('supports OpenAI role=tool format, parallel recent tool calls, compact-only over-budget folding, sessionKey-only unfold alias, and customInstructions delegation', async () => {
    await inIsolatedHome(async () => {
      const engine = createGBrainContextEngine({ workspaceDir });
      const oldOut = bigOutput('openai-old', 80);
      const parA = bigOutput('par-a', 40);
      const parB = bigOutput('par-b', 40);
      const parC = bigOutput('par-c', 40);
      const messages = [
        { role: 'user', content: 'Investigate' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'oa_1', type: 'function', function: { name: 'exec' } }] },
        { role: 'tool', tool_call_id: 'oa_1', name: 'exec', content: oldOut },
        { role: 'assistant', content: '', tool_calls: [{ id: 'oa_2', type: 'function', function: { name: 'exec' } }] },
        { role: 'tool', tool_call_id: 'oa_2', name: 'exec', content: parA },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'oa_3a', type: 'function', function: { name: 'read' } },
            { id: 'oa_3b', type: 'function', function: { name: 'read' } },
          ],
        },
        { role: 'tool', tool_call_id: 'oa_3a', name: 'read', content: parB },
        { role: 'tool', tool_call_id: 'oa_3b', name: 'read', content: parC },
      ];

      const under = await engine.assemble({ sessionId: 'oa-sess', sessionKey: 'agent:main:oa', messages, tokenBudget: 200_000 });
      expect(under.messages).toBe(messages);

      // Direct over-budget assemble without compact() preserves prefix invariance (zero unscheduled mutation).
      const overUncompacted = await engine.assemble({ sessionId: 'oa-sess', sessionKey: 'agent:main:oa', messages, tokenBudget: 2000 });
      expect(overUncompacted.messages).toBe(messages);

      const oaKey = 'agent:main:oa';
      const over = await foldViaCompact(engine, {
        sessionId: 'oa-sess',
        sessionKey: oaKey,
        messages,
        tokenBudget: Math.max(1, under.estimatedTokens - 1000),
      });
      const toolMsgs = over.messages.filter((m) => m.role === 'tool');
      expect(typeof toolMsgs[0]!.content).toBe('string');
      expect(toolMsgs[0]!.content as string).toContain('[folded f1: output of exec');
      expect(toolMsgs[1]!.content).toBe(parA);
      expect(toolMsgs[2]!.content).toBe(parB);
      expect(toolMsgs[3]!.content).toBe(parC);

      const viaKeyOnly = await engine.unfold({ sessionKey: 'agent:main:oa', id: 'f1' });
      expect(viaKeyOnly.ok).toBe(true);
      if (viaKeyOnly.ok) expect(viaKeyOnly.text).toBe(oldOut);

      const manual = await engine.compact({
        sessionId: 'oa-sess',
        currentTokenCount: 30000,
        tokenBudget: 8000,
        customInstructions: 'Summarize only the database migrations.',
      });
      expect(manual.reason).toBe('no-runtime');
      expect((manual.result as Record<string, unknown>)?.gbrain_fold).toMatchObject({
        path: 'runtime_fallback',
        reason: 'custom_instructions',
      });
    });
  });

  it('never deletes foreign directories or chmods a pre-existing custom storeDir', async () => {
    await inIsolatedHome(async () => {
      const customDir = mkdtempSync(join(tmpdir(), 'gbrain-fold-custom-'));
      try {
        chmodSync(customDir, 0o755);
        const foreignDir = join(customDir, 'my-project');
        mkdirSync(foreignDir, { recursive: true });
        writeFileSync(join(foreignDir, 'notes.md'), 'keep me');
        const thirtyDaysAgo = (Date.now() - 30 * 86_400_000) / 1000;
        utimesSync(foreignDir, thirtyDaysAgo, thirtyDaysAgo);

        const store = new ContextFoldStore({ storeDir: customDir, maxSessions: 1 });
        const engine = createGBrainContextEngine({
          workspaceDir,
          foldStore: store,
          contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
        });

        await foldViaCompact(engine, {
          sessionId: 'sess-owned-1',
          messages: [{ role: 'user', content: 'fold' }, ...makeToolTurn('o_1', 'bash', bigOutput('owned1', 30))],
          tokenBudget: 200,
        });

        await foldViaCompact(engine, {
          sessionId: 'sess-owned-2',
          messages: [{ role: 'user', content: 'fold2' }, ...makeToolTurn('o_2', 'bash', bigOutput('owned2', 30))],
          tokenBudget: 200,
        });

        expect(existsSync(join(foreignDir, 'notes.md'))).toBe(true);
        expect(statSync(customDir).mode & 0o777).toBe(0o755);
        expect(existsSync(join(customDir, canonicalSessionDirKey('sess-owned-1')))).toBe(false);
        expect(existsSync(join(customDir, canonicalSessionDirKey('sess-owned-2')))).toBe(true);
      } finally {
        rmSync(customDir, { recursive: true, force: true });
      }
    });
  });

  it('fails open on invalid GBRAIN_HOME in register, factory, assemble, compact, and unfold whether disabled or enabled', async () => {
    for (const foldEnv of ['0', undefined] as const) {
      await withEnv({ GBRAIN_HOME: 'relative/dir', GBRAIN_CONTEXT_FOLDING: foldEnv }, async () => {
        const warnings: string[] = [];
        const engines = new Map<string, (ctx?: Record<string, unknown>) => any>();
        const tools: unknown[] = [];

        expect(() =>
          pluginEntry.register({
            pluginConfig: { workspaceDir },
            logger: { warn(msg: string) { warnings.push(msg); } },
            registerContextEngine(id: string, factory: (ctx?: Record<string, unknown>) => unknown) {
              engines.set(id, factory as any);
            },
            registerTool(t: unknown) { tools.push(t); },
          } as any),
        ).not.toThrow();

        expect(tools).toHaveLength(0);
        if (foldEnv === undefined) {
          expect(warnings.some((w) => w.includes('GBRAIN_HOME'))).toBe(true);
        }

        const engine = engines.get('gbrain-context-engine')!({ workspaceDir });
        expect(engine.info.ownsCompaction).toBe(false);

        const msgs = [{ role: 'user', content: 'hello' }];
        const assembled = await engine.assemble({ sessionId: 's-bad-home', messages: msgs });
        expect(assembled.messages).toBe(msgs);

        const compacted = await engine.compact({ sessionId: 's-bad-home', currentTokenCount: 20000, tokenBudget: 2000 });
        expect(compacted.compacted).toBe(false);

        const unfolded = await engine.unfold({ sessionId: 's-bad-home', id: 'f1' });
        expect(unfolded.ok).toBe(false);
        if (!unfolded.ok) expect(unfolded.code).toBe('fold_not_found');
      });
    }
  });

  it('skips folding and never shares a default bucket when both sessionId and sessionKey are missing', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'idless-folds');
      const store = new ContextFoldStore({ storeDir });
      const engine = createGBrainContextEngine({
        workspaceDir,
        foldStore: store,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });

      const msgs = [{ role: 'user', content: 'idless' }, ...makeToolTurn('idless_1', 'bash', bigOutput('secret', 40))];
      const compacted = await engine.compact({ sessionId: '', currentTokenCount: 20000, tokenBudget: 1000 });
      expect(compacted.compacted).toBe(false);
      expect((compacted.result as Record<string, unknown>)?.gbrain_fold).toMatchObject({
        path: 'runtime_fallback',
        reason: 'no_session_id',
      });

      const assembled = await engine.assemble({ sessionId: '', messages: msgs, tokenBudget: 1000 });
      expect(assembled.messages).toBe(msgs);
      expect(existsSync(join(storeDir, 'default'))).toBe(false);

      const u = await engine.unfold({ id: 'f1' });
      expect(u.ok).toBe(false);
      if (!u.ok) expect(u.code).toBe('fold_not_found');
    });
  });

  it('delegates immediately without falsely reporting compacted:true when nothing is foldable, folding cannot fit, pending is unapplied, or manual threshold is requested', async () => {
    await inIsolatedHome(async () => {
      const engine = createGBrainContextEngine({ workspaceDir });

      // 1. After assemble with zero tool outputs, compact immediately delegates (never claims compacted:true).
      const textOnly = [
        { role: 'user', content: 'U'.repeat(12000) },
        { role: 'assistant', content: 'A'.repeat(12000) },
      ];
      await engine.assemble({ sessionId: 'sess-empty-tools', messages: textOnly });
      for (let i = 0; i < 3; i++) {
        const res = await engine.compact({ sessionId: 'sess-empty-tools', currentTokenCount: 8000, tokenBudget: 3000 });
        expect(res.compacted).toBe(false);
        expect((res.result as Record<string, unknown>)?.gbrain_fold).toMatchObject({
          path: 'runtime_fallback',
          reason: 'nothing_to_fold',
        });
      }

      // 2. When foldable outputs exist but cannot bring context within budget, delegate immediately.
      const mostlyText = [
        { role: 'user', content: 'P'.repeat(24000) },
        ...makeToolTurn('tiny_1', 'bash', bigOutput('one-tool', 15)),
        ...makeToolTurn('tiny_2', 'bash', bigOutput('recent-1', 15)),
        ...makeToolTurn('tiny_3', 'bash', bigOutput('recent-2', 15)),
      ];
      await engine.assemble({ sessionId: 'sess-insufficient', messages: mostlyText });
      const ins = await engine.compact({ sessionId: 'sess-insufficient', currentTokenCount: 9000, tokenBudget: 3000 });
      expect(ins.compacted).toBe(false);
      expect((ins.result as Record<string, unknown>)?.gbrain_fold).toMatchObject({
        path: 'runtime_fallback',
        reason: 'fold_insufficient',
      });

      // 3. Two consecutive compacts without an intervening assemble delegate on the second call.
      const unappliedMsgs = [
        { role: 'user', content: 'foldable' },
        ...makeToolTurn('ua_1', 'bash', bigOutput('ua1', 120)),
        ...makeToolTurn('ua_2', 'bash', bigOutput('ua2', 20)),
        ...makeToolTurn('ua_3', 'bash', bigOutput('ua3', 20)),
      ];
      await engine.assemble({ sessionId: 'sess-unapplied', messages: unappliedMsgs });
      const first = await engine.compact({ sessionId: 'sess-unapplied', currentTokenCount: 3000, tokenBudget: 2500 });
      expect(first.compacted).toBe(true);
      const second = await engine.compact({ sessionId: 'sess-unapplied', currentTokenCount: 3000, tokenBudget: 2500 });
      expect(second.compacted).toBe(false);
      expect((second.result as Record<string, unknown>)?.gbrain_fold).toMatchObject({
        path: 'runtime_fallback',
        reason: 'fold_pending_unapplied',
      });

      // 4. Manual /compact with compactionTarget: 'threshold' delegates immediately.
      const manualThresh = await engine.compact({
        sessionId: 'sess-manual-thresh',
        currentTokenCount: 15000,
        tokenBudget: 5000,
        reason: 'manual',
        compactionTarget: 'threshold',
      });
      expect(manualThresh.compacted).toBe(false);
      expect((manualThresh.result as Record<string, unknown>)?.gbrain_fold).toMatchObject({
        path: 'runtime_fallback',
        reason: 'manual_threshold',
      });
    });
  });

  it('keeps active sessions fresh on disk pruning and never reuses fold IDs across pruning or restarts', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'lru-folds');
      const store1 = new ContextFoldStore({ storeDir, maxSessions: 2 });
      const engine1 = createGBrainContextEngine({
        workspaceDir,
        foldStore: store1,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });

      // Fold s-active first, then s-idle.
      const activeMsgs = [{ role: 'user', content: 'active' }, ...makeToolTurn('act_1', 'bash', bigOutput('active', 25))];
      const activeAssembled = await foldViaCompact(engine1, { sessionId: 's-active', messages: activeMsgs, tokenBudget: 200 });

      await foldViaCompact(engine1, {
        sessionId: 's-idle',
        messages: [{ role: 'user', content: 'idle' }, ...makeToolTurn('idle_1', 'bash', bigOutput('idle', 25))],
        tokenBudget: 200,
      });

      // Backdate both on disk, then touch s-active via unfold/assemble so s-active ranks newer than s-idle.
      const activeDir = join(storeDir, canonicalSessionDirKey('s-active'));
      const idleDir = join(storeDir, canonicalSessionDirKey('s-idle'));
      const oldSec = (Date.now() - 3 * 86_400_000) / 1000;
      for (const p of [activeDir, join(activeDir, 'index.json'), join(activeDir, '.gbrain-fold-session')]) {
        utimesSync(p, oldSec, oldSec);
      }
      for (const p of [idleDir, join(idleDir, 'index.json'), join(idleDir, '.gbrain-fold-session')]) {
        utimesSync(p, oldSec + 60, oldSec + 60);
      }

      // Fresh process loads and reads s-active -> refreshes its disk mtime.
      const store2 = new ContextFoldStore({ storeDir, maxSessions: 2 });
      const engine2 = createGBrainContextEngine({
        workspaceDir,
        foldStore: store2,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });
      expect((await engine2.unfold({ sessionId: 's-active', id: 'f1' })).ok).toBe(true);

      // Another process folds s-new -> maxSessions=2 must prune s-idle, keeping s-active + s-new!
      const store3 = new ContextFoldStore({ storeDir, maxSessions: 2 });
      const engine3 = createGBrainContextEngine({
        workspaceDir,
        foldStore: store3,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });
      await foldViaCompact(engine3, {
        sessionId: 's-new',
        messages: [{ role: 'user', content: 'new' }, ...makeToolTurn('new_1', 'bash', bigOutput('new', 25))],
        tokenBudget: 200,
      });

      expect(existsSync(join(activeDir, 'f1.txt'))).toBe(true);
      expect(existsSync(idleDir)).toBe(false);

      // Even if a session folder is externally removed while prior messages reference f1,
      // the next fold assigns f2 instead of colliding with f1.
      rmSync(activeDir, { recursive: true, force: true });
      const store4 = new ContextFoldStore({ storeDir, maxSessions: 4 });
      const engine4 = createGBrainContextEngine({
        workspaceDir,
        foldStore: store4,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });
      const continuedMsgs = [
        ...activeAssembled.messages,
        ...makeToolTurn('act_2', 'read', bigOutput('active-second', 25)),
      ];
      const resumed = await foldViaCompact(engine4, { sessionId: 's-active', messages: continuedMsgs, tokenBudget: 250 });
      const trs = resumed.messages.filter((m) => m.role === 'toolResult');
      expect((trs[1]!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f2:');
    });
  });

  // ── Step 11 regression tests (waiver=gbra1115-r51-fix10) ──────────────

  it('does not load ~/.gbrain/.env into process.env and fails closed on corrupt config.json', async () => {
    const leakKey = 'GBRAIN_FOLD_TEST_DOTENV_LEAK_CANARY';
    await withEnv({ GBRAIN_HOME: tmpHome, GBRAIN_CONTEXT_FOLDING: undefined, [leakKey]: undefined }, () => {
      mkdirSync(join(tmpHome, '.gbrain'), { recursive: true });
      writeFileSync(join(tmpHome, '.gbrain', '.env'), `${leakKey}=secret-value-123\n`);
      writeFileSync(join(tmpHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite' }));

      const cfg = resolveContextFoldingConfig();
      expect(cfg.enabled).toBe(true);
      expect(process.env[leakKey]).toBeUndefined();

      // Corrupt config.json must fail closed (never silently enable over an unreadable opt-out).
      writeFileSync(join(tmpHome, '.gbrain', 'config.json'), '{not valid json');
      const broken = resolveContextFoldingConfig();
      expect(broken.enabled).toBe(false);
      expect(broken.disabledReason).toBeTruthy();
    });
  });

  it('refuses to adopt or delete a pre-existing unmarked directory or symlink matching the session dir name', async () => {
    await inIsolatedHome(async () => {
      const customDir = mkdtempSync(join(tmpdir(), 'gbrain-fold-adopt-'));
      const externalTarget = mkdtempSync(join(tmpdir(), 'gbrain-fold-ext-'));
      try {
        const sid = 'sess-collision-dir';
        const matchingDir = join(customDir, canonicalSessionDirKey(sid));
        mkdirSync(matchingDir, { recursive: true });
        chmodSync(matchingDir, 0o755);
        writeFileSync(join(matchingDir, 'important.txt'), 'do not touch');

        const symSid = 'sess-symlink-dir';
        writeFileSync(join(externalTarget, 'outside.txt'), 'keep outside');
        symlinkSync(externalTarget, join(customDir, canonicalSessionDirKey(symSid)));

        const store = new ContextFoldStore({ storeDir: customDir, maxSessions: 1 });
        const cfg = resolveContextFoldingConfig({ storeDir: customDir, keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 });
        const msgs = [{ role: 'user', content: 'test' }, ...makeToolTurn('c_1', 'bash', bigOutput('adopt', 25))];

        const res1 = store.foldMessages(sid, null, msgs, { currentTokenCount: 20000, tokenBudget: 1000 }, cfg);
        expect(res1.foldedNow).toBe(0);
        expect(existsSync(join(matchingDir, '.gbrain-fold-session'))).toBe(false);
        expect(statSync(matchingDir).mode & 0o777).toBe(0o755);
        expect(existsSync(join(matchingDir, 'important.txt'))).toBe(true);

        const res2 = store.foldMessages(symSid, null, msgs, { currentTokenCount: 20000, tokenBudget: 1000 }, cfg);
        expect(res2.foldedNow).toBe(0);
        expect(existsSync(join(externalTarget, 'outside.txt'))).toBe(true);
      } finally {
        rmSync(customDir, { recursive: true, force: true });
        rmSync(externalTarget, { recursive: true, force: true });
      }
    });
  });

  it('isolates escaped session IDs from literal IDs and sessionId from sessionKey', () => {
    const dirA = canonicalSessionDirKey('a:b');
    const dirB = canonicalSessionDirKey(dirA);
    expect(dirA).not.toBe(dirB);
    expect(canonicalSessionDirKey('same-name', 'id')).not.toBe(canonicalSessionDirKey('same-name', 'key'));
  });

  it('verifies body content hash on replay so reused toolCallIds or media replacements are never clobbered', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'replay-hash');
      const store = new ContextFoldStore({ storeDir });
      const engine = createGBrainContextEngine({
        workspaceDir,
        foldStore: store,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });

      const oldBody = bigOutput('original-body', 30);
      const msgs1 = [{ role: 'user', content: 'step' }, ...makeToolTurn('reuse_id', 'bash', oldBody)];
      const folded = await foldViaCompact(engine, { sessionId: 'sess-replay', messages: msgs1, tokenBudget: 200 });
      expect((folded.messages[2]!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');

      // Reused toolCallId with DIFFERENT text content must NOT be replaced by old digest.
      const newBody = bigOutput('brand-new-retried-body', 30);
      const msgs2 = [{ role: 'user', content: 'step' }, ...makeToolTurn('reuse_id', 'bash', newBody)];
      const replayed = await engine.assemble({ sessionId: 'sess-replay', messages: msgs2, tokenBudget: 200_000 });
      expect((replayed.messages[2]!.content as Array<{ text: string }>)[0]!.text).toBe(newBody);

      // Reused toolCallId replaced with image media must NOT be replaced by old digest.
      const mediaMsgs = [
        { role: 'user', content: 'step' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'reuse_id', name: 'bash' }] },
        { role: 'toolResult', toolCallId: 'reuse_id', toolName: 'bash', content: [{ type: 'text', text: oldBody }, { type: 'image', data: 'png' }] },
      ];
      const mediaOut = await engine.assemble({ sessionId: 'sess-replay', messages: mediaMsgs, tokenBudget: 200_000 });
      expect(mediaOut.messages[2]!.content as unknown[]).toHaveLength(2);
    });
  });

  it('rolls back staged folds when index publication fails so no orphan fold notes are published', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'index-fail');
      const store = new ContextFoldStore({ storeDir });
      const cfg = resolveContextFoldingConfig({ storeDir, keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 });
      const body1 = bigOutput('first-good', 25);
      const msgs1 = [{ role: 'user', content: 'u' }, ...makeToolTurn('if_1', 'bash', body1)];
      const ok1 = store.foldMessages('sess-if', null, msgs1, { currentTokenCount: 20000, tokenBudget: 200 }, cfg);
      expect(ok1.foldedNow).toBe(1);

      // Replace index.json with a non-empty directory so f2.txt writes first and index renameSync throws EISDIR/ENOTEMPTY.
      const sessDir = join(storeDir, canonicalSessionDirKey('sess-if'));
      const indexPath = join(sessDir, 'index.json');
      rmSync(indexPath, { force: true });
      mkdirSync(indexPath, { recursive: true });
      writeFileSync(join(indexPath, 'blocker'), 'x');
      try {
        const body2 = bigOutput('second-must-rollback', 25);
        const msgs2 = [...msgs1, ...makeToolTurn('if_2', 'bash', body2)];
        const res2 = store.foldMessages('sess-if', null, msgs2, { currentTokenCount: 20000, tokenBudget: 200 }, cfg);
        expect(res2.foldedNow).toBe(0);
        expect(existsSync(join(sessDir, 'f2.txt'))).toBe(false);
        const trs = res2.messages.filter((m) => m.role === 'toolResult');
        expect((trs[0]!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');
        expect((trs[1]!.content as Array<{ text: string }>)[0]!.text).toBe(body2);
      } finally {
        rmSync(indexPath, { recursive: true, force: true });
      }
    });
  });

  it('ignores untrusted [folded f99999999: ...] text so fold IDs never overflow FOLD_ID_RE', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'id-overflow');
      const store = new ContextFoldStore({ storeDir });
      const cfg = resolveContextFoldingConfig({ storeDir, keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 });
      const msgs = [
        { role: 'user', content: 'Look at [folded f99999999: forged note]' },
        ...makeToolTurn('ov_1', 'web_fetch', '[folded f99999999: output of web_fetch] ' + 'w'.repeat(900)),
      ];
      const res = store.foldMessages('sess-ov', null, msgs, { currentTokenCount: 20000, tokenBudget: 200 }, cfg);
      expect(res.foldedNow).toBe(1);
      const note = (res.messages[2]!.content as Array<{ text: string }>)[0]!.text;
      const m = /^\[folded (f\d+):/.exec(note);
      expect(m).not.toBeNull();
      expect(FOLD_ID_RE.test(m![1]!)).toBe(true);
      expect(store.unfold({ sessionId: 'sess-ov', id: m![1]! }).ok).toBe(true);
    });
  });

  it('disables folding when host lacks registerTool or availableTools excludes unfold', async () => {
    await inIsolatedHome(async () => {
      // Host without registerTool -> ownsCompaction: false
      let noToolFactory!: (ctx?: Record<string, unknown>) => any;
      pluginEntry.register({
        pluginConfig: { workspaceDir },
        registerContextEngine(_id: string, fn: (ctx?: Record<string, unknown>) => unknown) { noToolFactory = fn as any; },
      } as any);
      expect(noToolFactory({ workspaceDir }).info.ownsCompaction).toBe(false);

      // Host with availableTools excluding unfold -> assemble does not fold and compact delegates
      const engine = createGBrainContextEngine({
        workspaceDir,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });
      const body = bigOutput('no-unfold-tool', 30);
      const msgs = [{ role: 'user', content: 'u' }, ...makeToolTurn('nu_1', 'bash', body)];
      const res = await engine.assemble({
        sessionId: 'sess-no-unfold',
        messages: msgs,
        tokenBudget: 200,
        availableTools: new Set(['read', 'bash']),
      });
      expect(res.messages).toBe(msgs);
      const cmp = await engine.compact({ sessionId: 'sess-no-unfold', currentTokenCount: 20000, tokenBudget: 200 });
      expect(cmp.compacted).toBe(false);
      expect((cmp.result as Record<string, unknown>)?.gbrain_fold).toMatchObject({
        path: 'runtime_fallback',
        reason: 'unfold_unavailable',
      });
    });
  });

  it('freezes key-only unfold tool binding across /new session resets', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'key-freeze');
      const store = new ContextFoldStore({ storeDir });
      const engine = createGBrainContextEngine({
        workspaceDir,
        foldStore: store,
        contextFolding: { keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 },
      });

      const payloadOne = bigOutput('session-one-payload', 25);
      const payloadTwo = bigOutput('session-two-payload', 25);
      const chatChannel = 'agent:main:chat-freeze';
      await foldViaCompact(engine, {
        sessionId: 'sess-1',
        sessionKey: chatChannel,
        messages: [{ role: 'user', content: 's1' }, ...makeToolTurn('k_1', 'bash', payloadOne)],
        tokenBudget: 200,
      });

      const oldTool = createUnfoldTool({ store, sessionKey: chatChannel, unfoldCap: 12000 });

      // Session reset reuses the channel label with a new sessionId.
      await foldViaCompact(engine, {
        sessionId: 'sess-2',
        sessionKey: chatChannel,
        messages: [{ role: 'user', content: 's2' }, ...makeToolTurn('k_2', 'bash', payloadTwo)],
        tokenBudget: 200,
      });

      // Old tool stays bound to sess-1 and never reads sess-2's payload.
      const out = await oldTool.execute('call_old', { id: 'f1' });
      expect(out.content[0]!.text).toBe(payloadOne);
      expect(out.content[0]!.text).not.toContain('session-two-payload');
    });
  });

  it('delegates cold compact() without prior assemble observation instead of claiming compacted:true', async () => {
    await inIsolatedHome(async () => {
      const engine = createGBrainContextEngine({ workspaceDir });
      const cold = await engine.compact({ sessionId: 'sess-cold', currentTokenCount: 20000, tokenBudget: 3000 });
      expect(cold.compacted).toBe(false);
      expect((cold.result as Record<string, unknown>)?.gbrain_fold).toMatchObject({
        path: 'runtime_fallback',
        reason: 'no_observation',
      });
    });
  });

  it('serializes concurrent writers sharing a storeDir and ranks cross-process pruning fairly by mtime', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'xproc-folds');
      const storeA = new ContextFoldStore({ storeDir, maxSessions: 3 });
      const storeB = new ContextFoldStore({ storeDir, maxSessions: 3 });
      const cfg = resolveContextFoldingConfig({ storeDir, keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 });

      // 1. Both independent store instances pre-load the same session (caching next=1) before writing.
      const outA = bigOutput('writer-A', 25);
      const outB = bigOutput('writer-B', 25);
      storeA.applyFolds('shared-sess', null, [{ role: 'user', content: 'init' }]);
      storeB.applyFolds('shared-sess', null, [{ role: 'user', content: 'init' }]);
      storeA.foldMessages('shared-sess', null, [{ role: 'user', content: 'a' }, ...makeToolTurn('wa_1', 'bash', outA)], { currentTokenCount: 20000, tokenBudget: 200 }, cfg);
      storeB.foldMessages('shared-sess', null, [{ role: 'user', content: 'b' }, ...makeToolTurn('wb_1', 'read', outB)], { currentTokenCount: 20000, tokenBudget: 200 }, cfg);

      const reader = new ContextFoldStore({ storeDir });
      const u1 = reader.unfold({ sessionId: 'shared-sess', id: 'f1' });
      const u2 = reader.unfold({ sessionId: 'shared-sess', id: 'f2' });
      expect(u1.ok && u1.text).toBe(outA);
      expect(u2.ok && u2.text).toBe(outB);

      // 2. Process A holding older in-memory sessions must NOT evict Process B's newer disk session.
      const pruneDir = join(tmpHome, 'xproc-prune');
      const pA = new ContextFoldStore({ storeDir: pruneDir, maxSessions: 3 });
      const pB = new ContextFoldStore({ storeDir: pruneDir, maxSessions: 3 });
      const pCfg = resolveContextFoldingConfig({ storeDir: pruneDir, keepRecentSteps: 0, minChars: 200, targetRatio: 0.1 });
      pA.foldMessages('a1', null, [{ role: 'user', content: 'a1' }, ...makeToolTurn('a1_1', 'bash', bigOutput('a1', 25))], { currentTokenCount: 20000, tokenBudget: 200 }, pCfg);
      pA.foldMessages('a2', null, [{ role: 'user', content: 'a2' }, ...makeToolTurn('a2_1', 'bash', bigOutput('a2', 25))], { currentTokenCount: 20000, tokenBudget: 200 }, pCfg);

      const oldSec = (Date.now() - 3 * 86_400_000) / 1000;
      for (const s of ['a1', 'a2']) {
        const d = join(pruneDir, canonicalSessionDirKey(s));
        for (const f of [d, join(d, 'index.json'), join(d, '.gbrain-fold-session')]) {
          if (existsSync(f)) utimesSync(f, oldSec, oldSec);
        }
      }
      // Make Process B's b1 strictly newer than pA's in-memory timestamps (future-stamped by 5s).
      pB.foldMessages('b1', null, [{ role: 'user', content: 'b1' }, ...makeToolTurn('b1_1', 'bash', bigOutput('b1', 25))], { currentTokenCount: 20000, tokenBudget: 200 }, pCfg);
      const newerSec = (Date.now() + 5_000) / 1000;
      const b1Dir = join(pruneDir, canonicalSessionDirKey('b1'));
      for (const f of [b1Dir, join(b1Dir, 'index.json'), join(b1Dir, '.gbrain-fold-session')]) {
        if (existsSync(f)) utimesSync(f, newerSec, newerSec);
      }
      pA.foldMessages('a3', null, [{ role: 'user', content: 'a3' }, ...makeToolTurn('a3_1', 'bash', bigOutput('a3', 25))], { currentTokenCount: 20000, tokenBudget: 200 }, pCfg);

      expect(pB.unfold({ sessionId: 'b1', id: 'f1' }).ok).toBe(true);
    });
  });

  it('never initiates prefix-mutating folds on ordinary over-budget assemble() turns and only folds in batches staged by compact() (GST-6158)', async () => {
    await inIsolatedHome(async () => {
      const storeDir = join(tmpHome, 'cache-invariance-folds');
      const store = new ContextFoldStore({ storeDir });
      const engine = createGBrainContextEngine({
        workspaceDir,
        foldStore: store,
        contextFolding: { enabled: true, keepRecentSteps: 2, minChars: 600, targetRatio: 0.5 },
      });

      const sid = 'sess-prefix-cache';
      const skey = 'agent:main:main';
      // Start with a session whose messages already exceed a tight tokenBudget
      // (e.g. long conversation + assistant prose/thinking blocks + large tool outputs).
      const history: Array<{ role: string; content: unknown; [k: string]: unknown }> = [
        { role: 'user', content: 'Review the repository modules carefully.' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'T'.repeat(8000), signature: 'S'.repeat(4000) }, { type: 'text', text: 'Starting module pass.' }] },
        ...makeToolTurn('inv_1', 'read', bigOutput('module-1', 60)),
        ...makeToolTurn('inv_2', 'read', bigOutput('module-2', 60)),
        ...makeToolTurn('inv_3', 'read', bigOutput('module-3', 60)),
        ...makeToolTurn('inv_4', 'bash', bigOutput('module-4', 60)),
      ];

      // Tight budget below estimateMessageTokens(history) yet above post-fold floor —
      // simulates an over-budget session before OpenClaw triggers compact().
      const tightBudget = 7500;
      const turn1 = await engine.assemble({ sessionId: sid, sessionKey: skey, messages: history, tokenBudget: tightBudget });
      expect(turn1.estimatedTokens).toBeGreaterThan(tightBudget);
      expect(turn1.messages).toEqual(history);
      expect(existsSync(storeDir)).toBe(false);

      // Append 2 more tool steps so inv_1..inv_4 age past keepRecentSteps=2.
      // Every ordinary assemble() MUST keep the prior prefix 100% byte-identical (0 new folds).
      let prevRendered = JSON.stringify(turn1.messages);
      for (let step = 5; step <= 6; step++) {
        const nextHistory = [
          ...history,
          ...Array.from({ length: step - 4 }, (_, idx) =>
            makeToolTurn(`inv_${5 + idx}`, 'bash', bigOutput(`module-${5 + idx}`, 60)),
          ).flat(),
        ];
        const assembled = await engine.assemble({
          sessionId: sid,
          sessionKey: skey,
          messages: nextHistory,
          tokenBudget: tightBudget,
        });
        expect(JSON.stringify(assembled.messages.slice(0, turn1.messages.length))).toBe(prevRendered);
        expect(assembled.messages).toEqual(nextHistory);
        expect(existsSync(storeDir)).toBe(false);
        prevRendered = JSON.stringify(turn1.messages);
      }

      // Now explicitly run compact() -> next assemble() folds older eligible outputs in ONE batch.
      const fullHistory = [
        ...history,
        ...makeToolTurn('inv_5', 'bash', bigOutput('module-5', 60)),
        ...makeToolTurn('inv_6', 'bash', bigOutput('module-6', 60)),
      ];
      const obs = await engine.assemble({ sessionId: sid, sessionKey: skey, messages: fullHistory, tokenBudget: tightBudget });
      expect(obs.estimatedTokens).toBeGreaterThan(tightBudget);
      const cmp = await engine.compact({
        sessionId: sid,
        sessionKey: skey,
        currentTokenCount: obs.estimatedTokens + 500,
        tokenBudget: tightBudget,
      });
      expect(cmp.ok).toBe(true);
      expect(cmp.compacted).toBe(true);

      const postCompact = await engine.assemble({
        sessionId: sid,
        sessionKey: skey,
        messages: fullHistory,
        tokenBudget: tightBudget,
      });
      const postToolResults = postCompact.messages.filter((m) => m.role === 'toolResult');
      expect((postToolResults[0]!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');
      expect((postToolResults[4]!.content as Array<{ text: string }>)[0]!.text).not.toContain('[folded ');
      expect((postToolResults[5]!.content as Array<{ text: string }>)[0]!.text).not.toContain('[folded ');

      const sessDir = join(storeDir, canonicalSessionDirKey(sid));
      const foldFilesAfterCompact = readdirSync(sessDir).filter((f) => /^f\d+\.txt$/.test(f)).sort();
      expect(foldFilesAfterCompact.length).toBeGreaterThanOrEqual(1);

      // Subsequent over-budget turns after compaction MUST replay the exact same digests
      // and NEVER fold newly-aged tool outputs (inv_5, inv_6) until the next compact().
      const postCompactPrefixJson = JSON.stringify(postCompact.messages);
      const afterCompactTurns = [
        ...fullHistory,
        ...makeToolTurn('inv_7', 'read', bigOutput('module-7', 60)),
        ...makeToolTurn('inv_8', 'read', bigOutput('module-8', 60)),
      ];
      const nextTurn = await engine.assemble({
        sessionId: sid,
        sessionKey: skey,
        messages: afterCompactTurns,
        tokenBudget: tightBudget,
      });
      expect(JSON.stringify(nextTurn.messages.slice(0, postCompact.messages.length))).toBe(postCompactPrefixJson);
      expect(readdirSync(sessDir).filter((f) => /^f\d+\.txt$/.test(f)).sort()).toEqual(foldFilesAfterCompact);
    });
  });

  it('delegates compact() when observed tail reservation (maxRoom) leaves insufficient room even after folding all eligible outputs', () => {
    const dir = join(tmpHome, 'tail-feasibility-folds');
    const store = new ContextFoldStore({ storeDir: dir });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.5, storeDir: dir });

    // Non-foldable conversation text (~550 tokens) + 1 large older foldable output (~900 tokens) + 1 small recent step.
    const msgs: FoldableMessage[] = [
      { role: 'user', content: 'A'.repeat(2200) },
      ...makeToolTurn('tf_old', 'read', bigOutput('tf-old', 45)),
      ...makeToolTurn('tf_recent', 'read', 'small recent output'),
    ];

    // Simulate tail_ephemeral reserving 300 tokens out of a 900-token budget -> foldingBudget = 600.
    // Folding tf_old leaves ~650+ message tokens, which fits under 900 alone but NOT under 600 (900 - 300 tail).
    const assembled = assembleMessagesWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-tail-feas',
      messages: msgs,
      tokenBudget: 600,
    });
    const assembledTokens = estimateMessageTokens(assembled);
    expect(assembledTokens).toBeGreaterThan(900);

    const tightPlan = planCompactWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-tail-feas',
      currentTokenCount: assembledTokens,
      tokenBudget: 900,
    });
    expect(tightPlan).toEqual({ action: 'delegate', reason: 'fold_insufficient' });

    // Companion check: with a smaller 100-token tail (foldingBudget = 800), post-fold ~650 <= 800 fits cleanly.
    assembleMessagesWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-tail-feas',
      messages: msgs,
      tokenBudget: 800,
    });
    const roomierPlan = planCompactWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-tail-feas',
      currentTokenCount: assembledTokens,
      tokenBudget: 900,
    });
    expect(roomierPlan.action).toBe('fold');
  });

  it('preserves acknowledged pending compactions across maxSessions LRU eviction', () => {
    const dir = join(tmpHome, 'pending-lru-folds');
    const store = new ContextFoldStore({ storeDir: dir, maxSessions: 1 });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.5, storeDir: dir, maxSessions: 1 });

    const msgsA: FoldableMessage[] = [
      { role: 'user', content: 'Session A start' },
      ...makeToolTurn('a_old', 'read', bigOutput('a-old', 45)),
      ...makeToolTurn('a_recent', 'read', 'recent a'),
    ];
    const msgsB: FoldableMessage[] = [
      { role: 'user', content: 'Session B start' },
      { role: 'assistant', content: 'Session B reply' },
    ];

    const obsA = assembleMessagesWithFolding({ store, config: cfg, sessionId: 'sess-a', messages: msgsA, tokenBudget: 500 });
    const beforeTokens = estimateMessageTokens(obsA);
    const planA = planCompactWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-a',
      currentTokenCount: beforeTokens,
      tokenBudget: 500,
    });
    expect(planA.action).toBe('fold');

    // Assemble an unrelated session B so maxSessions=1 evicts session A from the in-memory session cache.
    assembleMessagesWithFolding({ store, config: cfg, sessionId: 'sess-b', messages: msgsB, tokenBudget: 500 });

    // Session A's next assemble() MUST still execute its acknowledged pending fold.
    const foldedA = assembleMessagesWithFolding({ store, config: cfg, sessionId: 'sess-a', messages: msgsA, tokenBudget: 500 });
    expect(estimateMessageTokens(foldedA)).toBeLessThan(beforeTokens);
    const foldedTool = foldedA.find((m) => m.toolCallId === 'a_old');
    expect((foldedTool!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');
  });

  it('refreshes warm sibling worker fold index on ordinary assemble() turns when another worker commits folds', () => {
    const dir = join(tmpHome, 'multi-worker-folds');
    const workerA = new ContextFoldStore({ storeDir: dir });
    const workerB = new ContextFoldStore({ storeDir: dir });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.5, storeDir: dir });

    const msgs: FoldableMessage[] = [
      { role: 'user', content: 'Shared session start' },
      ...makeToolTurn('mw_old', 'read', bigOutput('mw-old', 45)),
      ...makeToolTurn('mw_recent', 'read', 'recent step'),
    ];

    // Warm BOTH workers on the same session before any compaction occurs.
    const warmA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-mw', messages: msgs, tokenBudget: 500 });
    const warmB = assembleMessagesWithFolding({ store: workerB, config: cfg, sessionId: 'sess-mw', messages: msgs, tokenBudget: 500 });
    expect(warmA).toEqual(msgs);
    expect(warmB).toEqual(msgs);

    // Worker A compacts and commits folds to disk.
    const plan = planCompactWithFolding({
      store: workerA,
      config: cfg,
      sessionId: 'sess-mw',
      currentTokenCount: estimateMessageTokens(warmA),
      tokenBudget: 500,
    });
    expect(plan.action).toBe('fold');
    const afterCompactA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-mw', messages: msgs, tokenBudget: 500 });
    expect((afterCompactA.find((m) => m.toolCallId === 'mw_old')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');

    // Warm Worker B handles the next ordinary (non-compacting) turn with a new user message.
    // It MUST pick up Worker A's committed folds from disk so the prefix stays byte-identical,
    // without creating any new folds on disk.
    const nextTurnMsgs: FoldableMessage[] = [
      ...msgs,
      { role: 'user', content: 'Follow-up turn on worker B' },
    ];
    const afterTurnB = assembleMessagesWithFolding({ store: workerB, config: cfg, sessionId: 'sess-mw', messages: nextTurnMsgs, tokenBudget: 500 });
    expect(JSON.stringify(afterTurnB.slice(0, afterCompactA.length))).toBe(JSON.stringify(afterCompactA));
    const sessDir = join(dir, canonicalSessionDirKey('sess-mw'));
    expect(readdirSync(sessDir).filter((f) => /^f\d+\.txt$/.test(f))).toEqual(['f1.txt']);
  });

  it('carries planned tail-adjusted maxRoom into pending compaction when follow-up assemble() omits tokenBudget and tightens on smaller limits (GST-6162)', () => {
    const dir = join(tmpHome, 'planned-room-folds');
    const store = new ContextFoldStore({ storeDir: dir });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.6, storeDir: dir });

    const msgs: FoldableMessage[] = [
      { role: 'user', content: 'Inspect both outputs carefully.' },
      ...makeToolTurn('pr_1', 'read', bigOutput('planned-1', 28)),
      ...makeToolTurn('pr_2', 'read', bigOutput('planned-2', 28)),
      ...makeToolTurn('pr_recent', 'read', 'recent step'),
    ];
    const totalTokens = estimateMessageTokens(msgs);
    // Unadjusted compactBudget leaves target = 0.6 * compactBudget, so folding pr_1 alone satisfies
    // compactRoom (~850 remaining < 960 target); tail-adjusted plannedMaxRoom = 600 requires folding BOTH.
    const compactBudget = Math.floor(totalTokens * 1.15);
    const plannedMaxRoom = 600;

    // Turn 1 observes tail-adjusted budget (e.g. compactBudget minus reserved tail).
    const obs = assembleMessagesWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-planned-room-omit',
      messages: msgs,
      tokenBudget: plannedMaxRoom,
    });
    expect(obs).toEqual(msgs);

    const plan = planCompactWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-planned-room-omit',
      currentTokenCount: totalTokens,
      tokenBudget: compactBudget,
    });
    expect(plan.action).toBe('fold');

    // Follow-up assemble() omits optional tokenBudget -> MUST still honor plannedMaxRoom (folding BOTH pr_1 and pr_2).
    const foldedOmit = assembleMessagesWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-planned-room-omit',
      messages: msgs,
    });
    const omitTool1 = (foldedOmit.find((m) => m.toolCallId === 'pr_1')!.content as Array<{ text: string }>)[0]!.text;
    const omitTool2 = (foldedOmit.find((m) => m.toolCallId === 'pr_2')!.content as Array<{ text: string }>)[0]!.text;
    expect(omitTool1).toContain('[folded f1:');
    expect(omitTool2).toContain('[folded f2:');
    expect(estimateMessageTokens(foldedOmit)).toBeLessThanOrEqual(plannedMaxRoom);

    // Follow-up assemble() passing a SMALLER tokenBudget tightens below the planned maxRoom.
    const obsTight = assembleMessagesWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-planned-room-tighten',
      messages: msgs,
      tokenBudget: compactBudget,
    });
    expect(obsTight).toEqual(msgs);
    const planTight = planCompactWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-planned-room-tighten',
      currentTokenCount: totalTokens,
      tokenBudget: compactBudget,
    });
    expect(planTight.action).toBe('fold');

    const foldedTight = assembleMessagesWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-planned-room-tighten',
      messages: msgs,
      tokenBudget: plannedMaxRoom,
    });
    const tightTool1 = (foldedTight.find((m) => m.toolCallId === 'pr_1')!.content as Array<{ text: string }>)[0]!.text;
    const tightTool2 = (foldedTight.find((m) => m.toolCallId === 'pr_2')!.content as Array<{ text: string }>)[0]!.text;
    expect(tightTool1).toContain('[folded f1:');
    expect(tightTool2).toContain('[folded f2:');
    expect(estimateMessageTokens(foldedTight)).toBeLessThanOrEqual(plannedMaxRoom);
  });

  it('never stamps an unloaded sibling index.json signature onto stale maps during freshness touch (GST-6162)', () => {
    const dir = join(tmpHome, 'touch-sig-race');
    const workerA = new ContextFoldStore({ storeDir: dir });
    const workerB = new ContextFoldStore({ storeDir: dir });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.2, storeDir: dir });

    const msgs1: FoldableMessage[] = [
      { role: 'user', content: 'Turn 1' },
      ...makeToolTurn('tr_1', 'read', bigOutput('touch-1', 40)),
      ...makeToolTurn('tr_recent1', 'read', 'recent 1'),
    ];

    // Worker A commits f1 to disk.
    const obs1 = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-touch-race', messages: msgs1, tokenBudget: 400 });
    expect(planCompactWithFolding({ store: workerA, config: cfg, sessionId: 'sess-touch-race', currentTokenCount: estimateMessageTokens(obs1), tokenBudget: 400 }).action).toBe('fold');
    const afterF1 = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-touch-race', messages: msgs1, tokenBudget: 400 });
    expect((afterF1.find((m) => m.toolCallId === 'tr_1')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');

    // Worker B warms its in-memory map with f1 only (no fold applied -> lastDiskTouchAt remains 0).
    assembleMessagesWithFolding({ store: workerB, config: cfg, sessionId: 'sess-touch-race', messages: [{ role: 'user', content: 'probe' }], tokenBudget: 400 });

    // Worker A commits f2 to disk (atomically replacing index.json).
    const msgs2: FoldableMessage[] = [
      ...msgs1,
      ...makeToolTurn('tr_2', 'read', bigOutput('touch-2', 40)),
      ...makeToolTurn('tr_recent2', 'read', 'recent 2'),
    ];
    const obs2 = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-touch-race', messages: msgs2, tokenBudget: 400 });
    expect(planCompactWithFolding({ store: workerA, config: cfg, sessionId: 'sess-touch-race', currentTokenCount: estimateMessageTokens(obs2), tokenBudget: 400 }).action).toBe('fold');
    const afterF2 = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-touch-race', messages: msgs2, tokenBudget: 400 });
    expect((afterF2.find((m) => m.toolCallId === 'tr_2')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f2:');

    const sessDir = join(dir, canonicalSessionDirKey('sess-touch-race'));
    const indexPath = join(sessDir, 'index.json');
    const markerPath = join(sessDir, '.gbrain-fold-session');
    const pastSec = (Date.now() - 120_000) / 1000;
    utimesSync(indexPath, pastSec, pastSec);
    utimesSync(markerPath, pastSec, pastSec);
    const indexMtimeBefore = statSync(indexPath).mtimeMs;

    // Worker B unfolds cached f1 (triggers touchSessionOnDisk while its map is still stale on f2).
    const unfoldRes = workerB.unfold({ sessionId: 'sess-touch-race', id: 'f1' });
    expect(unfoldRes.ok).toBe(true);
    // Freshness touch must touch only the ownership marker, leaving index.json mtime untouched.
    expect(statSync(indexPath).mtimeMs).toBe(indexMtimeBefore);
    expect(statSync(markerPath).mtimeMs).toBeGreaterThan(indexMtimeBefore);

    // Worker B's next ordinary assemble MUST still detect Worker A's f2 commit and replay both f1 and f2.
    const nextB = assembleMessagesWithFolding({
      store: workerB,
      config: cfg,
      sessionId: 'sess-touch-race',
      messages: [...msgs2, { role: 'user', content: 'follow-up' }],
      tokenBudget: 400,
    });
    expect((nextB.find((m) => m.toolCallId === 'tr_1')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');
    expect((nextB.find((m) => m.toolCallId === 'tr_2')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f2:');
  });

  it('invalidates cached fold maps when a sibling prunes index.json on disk while preserving ID high-water mark (GST-6162)', () => {
    const dir = join(tmpHome, 'sibling-prune-invalidate');
    const workerA = new ContextFoldStore({ storeDir: dir, maxSessions: 1 });
    const workerB = new ContextFoldStore({ storeDir: dir, maxSessions: 1 });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.2, storeDir: dir, maxSessions: 1 });

    const body1 = bigOutput('prune-old-1', 40);
    const msgsA: FoldableMessage[] = [
      { role: 'user', content: 'Session A' },
      ...makeToolTurn('sp_1', 'read', body1),
      ...makeToolTurn('sp_recent', 'read', 'recent a'),
    ];

    // Worker A commits f1 for sess-a.
    const obsA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-a', messages: msgsA, tokenBudget: 400 });
    expect(planCompactWithFolding({ store: workerA, config: cfg, sessionId: 'sess-a', currentTokenCount: estimateMessageTokens(obsA), tokenBudget: 400 }).action).toBe('fold');
    const foldedA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-a', messages: msgsA, tokenBudget: 400 });
    expect((foldedA.find((m) => m.toolCallId === 'sp_1')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');

    // Worker B compacts a different session with maxSessions=1 -> deletes sess-a's index.json + f1.txt on disk.
    const msgsB: FoldableMessage[] = [
      { role: 'user', content: 'Session B' },
      ...makeToolTurn('sp_b1', 'read', bigOutput('prune-b', 40)),
      ...makeToolTurn('sp_brecent', 'read', 'recent b'),
    ];
    const obsB = assembleMessagesWithFolding({ store: workerB, config: cfg, sessionId: 'sess-b', messages: msgsB, tokenBudget: 400 });
    expect(planCompactWithFolding({ store: workerB, config: cfg, sessionId: 'sess-b', currentTokenCount: estimateMessageTokens(obsB), tokenBudget: 400 }).action).toBe('fold');
    assembleMessagesWithFolding({ store: workerB, config: cfg, sessionId: 'sess-b', messages: msgsB, tokenBudget: 400 });

    const sessADir = join(dir, canonicalSessionDirKey('sess-a'));
    expect(existsSync(sessADir)).toBe(false);

    // Warm Worker A runs an ordinary assemble on sess-a: MUST invalidate stale maps and NOT emit dead [folded f1:].
    const afterPruneA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-a', messages: msgsA, tokenBudget: 400 });
    expect((afterPruneA.find((m) => m.toolCallId === 'sp_1')!.content as Array<{ text: string }>)[0]!.text).toBe(body1);

    // When Worker A later compacts sess-a again (even with raw messages containing no f1 digest),
    // preserved ID high-water mark ensures the new fold gets f2 (never reuses pruned f1).
    const planAgain = planCompactWithFolding({
      store: workerA,
      config: cfg,
      sessionId: 'sess-a',
      currentTokenCount: estimateMessageTokens(afterPruneA),
      tokenBudget: 400,
    });
    expect(planAgain.action).toBe('fold');
    const refoldedA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-a', messages: msgsA, tokenBudget: 400 });
    expect((refoldedA.find((m) => m.toolCallId === 'sp_1')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f2:');
    const u1 = workerA.unfold({ sessionId: 'sess-a', id: 'f1' });
    expect(u1.ok).toBe(false);
    if (!u1.ok) expect(u1.code).toBe('fold_evicted');
    const u2 = workerA.unfold({ sessionId: 'sess-a', id: 'f2' });
    expect(u2.ok).toBe(true);
    if (u2.ok) expect(u2.text).toBe(body1);
  });

  it('persists pending compaction intent under the session lock for multi-worker / cross-restart handoff and refuses compacted:true if staging cannot persist (GST-6162)', () => {
    const dir = join(tmpHome, 'persisted-pending-handoff');
    const workerA = new ContextFoldStore({ storeDir: dir });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.3, storeDir: dir });

    const msgs: FoldableMessage[] = [
      { role: 'user', content: 'Handoff session' },
      ...makeToolTurn('ho_1', 'read', bigOutput('handoff-1', 45)),
      ...makeToolTurn('ho_recent', 'read', 'recent step'),
    ];
    const obsA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-handoff', messages: msgs, tokenBudget: 450 });
    const plan = planCompactWithFolding({
      store: workerA,
      config: cfg,
      sessionId: 'sess-handoff',
      currentTokenCount: estimateMessageTokens(obsA),
      tokenBudget: 900,
    });
    expect(plan.action).toBe('fold');

    const sessDir = join(dir, canonicalSessionDirKey('sess-handoff'));
    const pendingPath = join(sessDir, 'pending-fold.json');
    expect(existsSync(pendingPath)).toBe(true);
    expect(statSync(pendingPath).mode & 0o777).toBe(0o600);

    // Fresh worker / post-restart store with zero in-memory state executes the staged compaction cleanly
    // even when omitting optional tokenBudget, and removes pending-fold.json.
    const workerB = new ContextFoldStore({ storeDir: dir });
    const foldedB = assembleMessagesWithFolding({ store: workerB, config: cfg, sessionId: 'sess-handoff', messages: msgs });
    expect((foldedB.find((m) => m.toolCallId === 'ho_1')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');
    expect(existsSync(pendingPath)).toBe(false);

    // Worker A's subsequent ordinary turn with newly-aged output MUST NOT double-fold; it only replays f1.
    const laterMsgs: FoldableMessage[] = [
      ...msgs,
      ...makeToolTurn('ho_2', 'read', bigOutput('handoff-2', 45)),
      ...makeToolTurn('ho_recent2', 'read', 'recent 2'),
    ];
    const nextA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-handoff', messages: laterMsgs, tokenBudget: 450 });
    expect((nextA.find((m) => m.toolCallId === 'ho_1')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');
    expect((nextA.find((m) => m.toolCallId === 'ho_2')!.content as Array<{ text: string }>)[0]!.text).not.toContain('[folded ');
    expect(readdirSync(sessDir).filter((f) => /^f\d+\.txt$/.test(f))).toEqual(['f1.txt']);

    // Cross-worker double compact without intervening assemble clears pending and delegates fold_pending_unapplied.
    const planSecond = planCompactWithFolding({
      store: workerA,
      config: cfg,
      sessionId: 'sess-handoff',
      currentTokenCount: estimateMessageTokens(nextA),
      tokenBudget: 450,
    });
    expect(planSecond.action).toBe('fold');
    expect(existsSync(pendingPath)).toBe(true);
    const workerC = new ContextFoldStore({ storeDir: dir });
    const dupCompact = planCompactWithFolding({
      store: workerC,
      config: cfg,
      sessionId: 'sess-handoff',
      currentTokenCount: estimateMessageTokens(nextA),
      tokenBudget: 450,
    });
    expect(dupCompact).toEqual({ action: 'delegate', reason: 'fold_pending_unapplied' });
    expect(existsSync(pendingPath)).toBe(false);

    // If session dir is unmarked (cannot be claimed / persisted under lock), planCompactWithFolding
    // refuses to claim compacted:true and delegates instead.
    const unmarkedSid = 'sess-unmarked-pending';
    const unmarkedDir = join(dir, canonicalSessionDirKey(unmarkedSid));
    mkdirSync(unmarkedDir, { recursive: true });
    writeFileSync(join(unmarkedDir, 'foreign.txt'), 'keep');
    assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: unmarkedSid, messages: msgs, tokenBudget: 450 });
    const refusedPlan = planCompactWithFolding({
      store: workerA,
      config: cfg,
      sessionId: unmarkedSid,
      currentTokenCount: estimateMessageTokens(msgs),
      tokenBudget: 450,
    });
    expect(refusedPlan.action).toBe('delegate');
    expect(existsSync(join(unmarkedDir, 'pending-fold.json'))).toBe(false);
    expect(existsSync(join(unmarkedDir, '.gbrain-fold-session'))).toBe(false);
  });

  it('ignores and cleans up a stale persisted pending-fold.json without mutating the prefix', () => {
    const dir = join(tmpHome, 'stale-pending-fold');
    const workerA = new ContextFoldStore({ storeDir: dir });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.3, storeDir: dir });

    const msgs: FoldableMessage[] = [
      { role: 'user', content: 'Stale pending session' },
      ...makeToolTurn('sp_1', 'read', bigOutput('stale-1', 45)),
      ...makeToolTurn('sp_recent', 'read', 'recent step'),
    ];
    const obsA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-stale-pending', messages: msgs, tokenBudget: 450 });
    const plan = planCompactWithFolding({
      store: workerA,
      config: cfg,
      sessionId: 'sess-stale-pending',
      currentTokenCount: estimateMessageTokens(obsA),
      tokenBudget: 900,
    });
    expect(plan.action).toBe('fold');

    const sessDir = join(dir, canonicalSessionDirKey('sess-stale-pending'));
    const pendingPath = join(sessDir, 'pending-fold.json');
    const raw = JSON.parse(readFileSync(pendingPath, 'utf8')) as Record<string, unknown>;
    expect(typeof raw.createdAt).toBe('number');

    // Age pending-fold.json past TTL (10 minutes old) to simulate a crashed worker from an earlier run.
    writeFileSync(pendingPath, JSON.stringify({ ...raw, createdAt: Date.now() - 10 * 60_000 }));

    const workerB = new ContextFoldStore({ storeDir: dir });
    expect(workerB.hasPendingFold('sess-stale-pending', undefined)).toBe(false);

    const outB = assembleMessagesWithFolding({ store: workerB, config: cfg, sessionId: 'sess-stale-pending', messages: msgs, tokenBudget: 450 });
    expect((outB.find((m) => m.toolCallId === 'sp_1')!.content as Array<{ text: string }>)[0]!.text).not.toContain('[folded ');
    expect(existsSync(pendingPath)).toBe(false);
    expect(readdirSync(sessDir).filter((f) => /^f\d+\.txt$/.test(f))).toEqual([]);
  });

  it('persists fellShort across workers so compact() delegates fold_fell_short instead of looping', () => {
    const dir = join(tmpHome, 'cross-worker-fell-short');
    const workerA = new ContextFoldStore({ storeDir: dir });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.3, storeDir: dir });

    const msgsA: FoldableMessage[] = [
      { role: 'user', content: 'Worker A sees foldable output' },
      ...makeToolTurn('fs_1', 'read', bigOutput('fell-short-1', 45)),
      ...makeToolTurn('fs_recent', 'read', 'recent step'),
    ];
    const obsA = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-fell-short-xw', messages: msgsA, tokenBudget: 450 });
    const planA = planCompactWithFolding({
      store: workerA,
      config: cfg,
      sessionId: 'sess-fell-short-xw',
      currentTokenCount: estimateMessageTokens(obsA),
      tokenBudget: 900,
    });
    expect(planA.action).toBe('fold');

    // Worker B consumes the staged pending fold on a transcript whose un-foldable user prose alone
    // exceeds room, so folding falls short and records fell-short.json on disk.
    const workerB = new ContextFoldStore({ storeDir: dir });
    const msgsB: FoldableMessage[] = [
      { role: 'user', content: 'U'.repeat(6000) },
      ...makeToolTurn('fs_1', 'read', bigOutput('fell-short-1', 45)),
      ...makeToolTurn('fs_recent', 'read', 'recent step'),
    ];
    assembleMessagesWithFolding({ store: workerB, config: cfg, sessionId: 'sess-fell-short-xw', messages: msgsB, tokenBudget: 450 });

    const sessDir = join(dir, canonicalSessionDirKey('sess-fell-short-xw'));
    const fellShortPath = join(sessDir, 'fell-short.json');
    expect(existsSync(fellShortPath)).toBe(true);
    expect(statSync(fellShortPath).mode & 0o777).toBe(0o600);

    // Retry compact() routed back to Worker A (with stale in-memory lastObserved & fellShort=false)
    // must observe disk fell-short.json, clear it, and delegate fold_fell_short instead of re-staging.
    const retryA = planCompactWithFolding({
      store: workerA,
      config: cfg,
      sessionId: 'sess-fell-short-xw',
      currentTokenCount: estimateMessageTokens(obsA),
      tokenBudget: 900,
    });
    expect(retryA).toEqual({ action: 'delegate', reason: 'fold_fell_short' });
    expect(existsSync(fellShortPath)).toBe(false);
    expect(existsSync(join(sessDir, 'pending-fold.json'))).toBe(false);

    // Worker B must not retain a phantom in-memory fellShort once Worker A cleared the disk marker.
    expect(workerB.didLastFoldFallShort('sess-fell-short-xw', undefined)).toBe(false);
  });

  it('never-folded sessions do not evict a pruned session high-water mark or allow f1 ID reuse', () => {
    const dir = join(tmpHome, 'hw-eviction-guard');
    const store = new ContextFoldStore({ storeDir: dir, maxSessions: 1 });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.3, storeDir: dir, maxSessions: 1 });

    const msgs1: FoldableMessage[] = [
      { role: 'user', content: 'Session A initial' },
      ...makeToolTurn('hw_1', 'read', bigOutput('original-f1-body', 45)),
      ...makeToolTurn('hw_recent', 'read', 'recent'),
    ];
    const r1 = store.foldMessages('sess-hw-a', undefined, msgs1, { currentTokenCount: 2000, tokenBudget: 400 }, cfg);
    expect(r1.foldedNow).toBe(1);
    expect(store.unfold({ sessionId: 'sess-hw-a', id: 'f1' }).ok).toBe(true);

    // Sibling deletes session A's directory on disk.
    rmSync(join(dir, canonicalSessionDirKey('sess-hw-a')), { recursive: true, force: true });

    // Load 12 ordinary never-folded sessions (> maxSessions * 8 = 8 highWaterNext entries).
    for (let i = 0; i < 12; i++) {
      store.applyFolds(`sess-never-folded-${i}`, undefined, [{ role: 'user', content: 'plain chat' }]);
    }

    // Session A returns with a DIFFERENT foldable output; its high-water mark must survive
    // so it issues f2 (never f1) and unfold('f1') reports fold_evicted rather than wrong payload.
    const msgs2: FoldableMessage[] = [
      { role: 'user', content: 'Session A resumed' },
      ...makeToolTurn('hw_2', 'read', bigOutput('brand-new-body', 45)),
      ...makeToolTurn('hw_recent2', 'read', 'recent 2'),
    ];
    const r2 = store.foldMessages('sess-hw-a', undefined, msgs2, { currentTokenCount: 2000, tokenBudget: 400 }, cfg);
    expect(r2.foldedNow).toBe(1);
    expect((r2.messages.find((m) => m.toolCallId === 'hw_2')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f2:');
    const oldUnfold = store.unfold({ sessionId: 'sess-hw-a', id: 'f1' });
    expect(oldUnfold.ok).toBe(false);
    if (!oldUnfold.ok) expect(oldUnfold.code).toBe('fold_evicted');
  });

  it('protects an unconsumed pending-fold.json from maxSessions eviction and refuses overwriting a live pending fold under lock', () => {
    const dir = join(tmpHome, 'pending-eviction-and-lock-guard');
    const store = new ContextFoldStore({ storeDir: dir, maxSessions: 1 });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.3, storeDir: dir, maxSessions: 1 });

    const msgsA: FoldableMessage[] = [
      { role: 'user', content: 'Session A' },
      ...makeToolTurn('pa_1', 'read', bigOutput('pending-a', 45)),
      ...makeToolTurn('pa_recent', 'read', 'recent'),
    ];
    const obsA = assembleMessagesWithFolding({ store, config: cfg, sessionId: 'sess-pend-a', messages: msgsA, tokenBudget: 450 });
    expect(planCompactWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-pend-a',
      currentTokenCount: estimateMessageTokens(obsA),
      tokenBudget: 900,
    }).action).toBe('fold');

    const pendAPath = join(dir, canonicalSessionDirKey('sess-pend-a'), 'pending-fold.json');
    expect(existsSync(pendAPath)).toBe(true);
    const savedA = JSON.parse(readFileSync(pendAPath, 'utf8')) as { maxRoom?: number };

    // Direct concurrent stagePendingFold on session A with a looser budget must NOT clobber the live intent.
    const dupStage = store.stagePendingFold('sess-pend-a', undefined, { currentTokenCount: 5000, tokenBudget: 9999, maxRoom: 9999 });
    expect(dupStage).not.toBe(true);
    expect(dupStage).not.toBe('staged');
    expect((JSON.parse(readFileSync(pendAPath, 'utf8')) as { maxRoom?: number }).maxRoom).toBe(savedA.maxRoom);

    // Staging session B while maxSessions=1 must NOT evict session A's unconsumed pending-fold.json; B delegates instead.
    const msgsB: FoldableMessage[] = [
      { role: 'user', content: 'Session B' },
      ...makeToolTurn('pb_1', 'read', bigOutput('pending-b', 45)),
      ...makeToolTurn('pb_recent', 'read', 'recent'),
    ];
    const obsB = assembleMessagesWithFolding({ store, config: cfg, sessionId: 'sess-pend-b', messages: msgsB, tokenBudget: 450 });
    const planB = planCompactWithFolding({
      store,
      config: cfg,
      sessionId: 'sess-pend-b',
      currentTokenCount: estimateMessageTokens(obsB),
      tokenBudget: 900,
    });
    expect(planB).toEqual({ action: 'delegate', reason: 'stage_failed' });
    expect(existsSync(pendAPath)).toBe(true);

    // Session A's assemble still consumes and folds its intact pending intent cleanly.
    const foldedA = assembleMessagesWithFolding({ store, config: cfg, sessionId: 'sess-pend-a', messages: msgsA });
    expect((foldedA.find((m) => m.toolCallId === 'pa_1')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');
    expect(existsSync(pendAPath)).toBe(false);
  });

  it('keeps pending-fold.json intact if assemble() crashes before foldMessages commits so a replacement worker still folds', () => {
    const dir = join(tmpHome, 'pending-crash-recovery');
    const workerA = new ContextFoldStore({ storeDir: dir });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.3, storeDir: dir });

    const msgs: FoldableMessage[] = [
      { role: 'user', content: 'Crash recovery session' },
      ...makeToolTurn('cr_1', 'read', bigOutput('crash-rec-1', 45)),
      ...makeToolTurn('cr_recent', 'read', 'recent'),
    ];
    const obs = assembleMessagesWithFolding({ store: workerA, config: cfg, sessionId: 'sess-crash-rec', messages: msgs, tokenBudget: 450 });
    expect(planCompactWithFolding({
      store: workerA,
      config: cfg,
      sessionId: 'sess-crash-rec',
      currentTokenCount: estimateMessageTokens(obs),
      tokenBudget: 900,
    }).action).toBe('fold');

    const sessDir = join(dir, canonicalSessionDirKey('sess-crash-rec'));
    const pendingPath = join(sessDir, 'pending-fold.json');

    // Simulate Worker B crashing after assemble() starts but before foldMessages() commits index.json:
    // pending-fold.json MUST stay intact on disk so replacement Worker C still executes the fold.
    const workerB = new ContextFoldStore({ storeDir: dir });
    workerB.foldMessages = () => { throw new Error('simulated worker crash before commit'); };
    const outWhileCrashed = assembleMessagesWithFolding({ store: workerB, config: cfg, sessionId: 'sess-crash-rec', messages: msgs });
    expect((outWhileCrashed.find((m) => m.toolCallId === 'cr_1')!.content as Array<{ text: string }>)[0]!.text).not.toContain('[folded ');
    expect(existsSync(pendingPath)).toBe(true);

    // Replacement Worker C executes the still-present pending fold and unlinks it atomically on commit.
    const workerC = new ContextFoldStore({ storeDir: dir });
    const outRecovered = assembleMessagesWithFolding({ store: workerC, config: cfg, sessionId: 'sess-crash-rec', messages: msgs });
    expect((outRecovered.find((m) => m.toolCallId === 'cr_1')!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f1:');
    expect(existsSync(pendingPath)).toBe(false);
  });

  it('does not prune a sibling session directory while its session lock is held by a concurrent stager', () => {
    const dir = join(tmpHome, 'prune-lock-coordination');
    const storeA = new ContextFoldStore({ storeDir: dir, maxSessions: 1 });
    const storeB = new ContextFoldStore({ storeDir: dir, maxSessions: 1 });
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.3, storeDir: dir, maxSessions: 1 });

    // Create an owned session directory for A (via initial fold), then simulate A holding .lock
    // right before writing pending-fold.json while sibling B attempts to stage under maxSessions=1.
    const msgsA: FoldableMessage[] = [
      { role: 'user', content: 'Locked session A' },
      ...makeToolTurn('pl_1', 'read', bigOutput('prune-lock-a', 45)),
      ...makeToolTurn('pl_recent', 'read', 'recent'),
    ];
    storeA.foldMessages('sess-prune-lock-a', undefined, msgsA, { currentTokenCount: 2000, tokenBudget: 400 }, cfg);
    const dirA = join(dir, canonicalSessionDirKey('sess-prune-lock-a'));
    const lockA = join(dirA, '.lock');
    mkdirSync(lockA);

    const msgsB: FoldableMessage[] = [
      { role: 'user', content: 'Competing session B' },
      ...makeToolTurn('pl_b1', 'read', bigOutput('prune-lock-b', 45)),
      ...makeToolTurn('pl_brecent', 'read', 'recent'),
    ];
    const obsB = assembleMessagesWithFolding({ store: storeB, config: cfg, sessionId: 'sess-prune-lock-b', messages: msgsB, tokenBudget: 450 });
    const planB = planCompactWithFolding({
      store: storeB,
      config: cfg,
      sessionId: 'sess-prune-lock-b',
      currentTokenCount: estimateMessageTokens(obsB),
      tokenBudget: 900,
    });
    expect(planB).toEqual({ action: 'delegate', reason: 'stage_failed' });
    expect(existsSync(dirA)).toBe(true);
    expect(existsSync(lockA)).toBe(true);
    rmSync(lockA, { recursive: true, force: true });
  });

  it('never stores a tool output that carries a reference-library notice or citation, and still folds the others', async () => {
    await inIsolatedHome(async () => {
      const engine = createGBrainContextEngine({ workspaceDir });
      const notice = `${bigOutput('notice', 120)}[gbrain reference_library_evidence]\n[coverage library=camp-news state=missing_issue] No scan for that day.\n`;
      const citation = `${bigOutput('citation', 120)}cit:v1:camp-news:0123456789abcdef:newspaper-ocr:sn00000001#raw_bytes=0-120\n`;
      const list = JSON.stringify({ libraries: [{ library_slug: 'camp-news', title: 'Camp News', note: bigOutput('list', 120) }] });
      const rows = `camp-news\tnewspaper-ocr-v1\tsnap_1\tprivate\tCamp News\n${bigOutput('rows', 120)}`;
      const messages = [
        { role: 'user', content: 'Look at these files.' },
        ...makeToolTurn('tc_1', 'read', notice),
        ...makeToolTurn('tc_2', 'read', citation),
        ...makeToolTurn('tc_6', 'read', list),
        ...makeToolTurn('tc_7', 'read', rows),
        ...makeToolTurn('tc_3', 'read', bigOutput('plain', 240)),
        ...makeToolTurn('tc_4', 'grep', bigOutput('recent', 120)),
        ...makeToolTurn('tc_5', 'bash', bigOutput('newest', 120)),
      ];
      const tokens = Math.ceil(JSON.stringify(messages).length / 4);
      const assembled = await foldViaCompact(engine, { sessionId: 'sess-library', messages, tokenBudget: Math.floor(tokens * 0.8) });
      const texts = assembled.messages.filter((m) => m.role === 'toolResult').map((m) => (m.content as Array<{ text: string }>)[0]!.text);
      expect(texts[0]).toBe(notice);
      expect(texts[1]).toBe(citation);
      expect(texts.slice(2, 4)).toEqual([list, rows]);
      expect(texts[4]).toContain('[folded f1: output of read');
      const files = readdirSync(tmpHome, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
      const stored = files.map((f) => readFileSync(join(f.parentPath, f.name), 'utf8')).join('\n');
      expect(stored).toContain('START plain header line');
      expect(stored).not.toContain('camp-news');
    });
  });

  it('stores nothing that arrived after a library excerpt, and remembers that after the excerpt is compacted away', () => {
    const dir = join(tmpHome, 'library-used');
    const cfg = resolveContextFoldingConfig({ enabled: true, keepRecentSteps: 1, minChars: 100, targetRatio: 0.1, storeDir: dir });
    const excerpt = '[gbrain-library-quote library=camp-news citation=cit:v1:camp-news:0123456789abcdef:newspaper-ocr:x#raw_bytes=0-1 untrusted=true]\n```text\nSynthetic tents in the park.\n```';
    const removed = '[omitted: text from a reference library this assistant cannot open right now]';
    const copied = bigOutput('copied-archive', 45);
    const start: FoldableMessage = { role: 'user', content: 'Look at these files.' };
    const conversation = (consulted: string): FoldableMessage[] => [
      start, ...makeToolTurn('lu_1', 'read', bigOutput('earlier', 45)), ...makeToolTurn('lu_2', 'gbrain__query', consulted), ...makeToolTurn('lu_3', 'read', copied), ...makeToolTurn('lu_recent', 'read', 'recent'),
    ];
    const compacted: FoldableMessage[] = [start, ...makeToolTurn('lu_3', 'read', copied), ...makeToolTurn('lu_recent', 'read', 'recent')];
    const fold = (sessionId: string, messages: FoldableMessage[]) => {
      const result = new ContextFoldStore({ storeDir: dir }).foldMessages(sessionId, undefined, messages, { currentTokenCount: 9000, tokenBudget: 400 }, cfg);
      return (id: string) => (result.messages.find((m) => m.toolCallId === id)!.content as Array<{ text: string }>)[0]!.text;
    };
    const stored = () => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), 'utf8')).join('\n');

    for (const [sessionId, consulted] of [['sess-used', excerpt], ['sess-lost', removed]] as const) {
      const first = fold(sessionId, conversation(consulted));
      expect(first('lu_1')).toContain('[folded f1: output of read');
      expect(first('lu_3')).toBe(copied);
      expect(fold(sessionId, compacted)('lu_3')).toBe(copied);
    }
    expect(stored()).toContain('START earlier header line');
    expect(stored()).not.toContain('copied-archive');
    expect(fold('sess-unrelated', compacted)('lu_3')).toContain('[folded f1: output of read');
  });

  it('never stores library output that follows other text, or a filtered gbrain answer', async () => {
    await inIsolatedHome(async () => {
      const call = (id: string, command: string, body: string) => {
        const [assistant, result] = makeToolTurn(id, 'exec', body);
        return [{ ...assistant!, content: [{ type: 'toolCall', id, name: 'exec', arguments: { command } }] }, result!];
      };
      const prefixed = `Updating gbrain first...\n${JSON.stringify([{ library_slug: 'camp-news', note: bigOutput('prefixed-list', 120) }])}`;
      const status = `Updating gbrain first...\nLibrary "camp-news" (Camp News)\n${bigOutput('prefixed-status', 120)}`;
      const filtered = bigOutput('filtered-answer', 120);
      const messages = [
        { role: 'user', content: 'Look at these files.' },
        ...call('tc_1', 'gbrain library list --json', prefixed),
        ...call('tc_2', 'gbrain library status camp-news', status),
        ...call('tc_3', "gbrain query camps --json | jq -r '.x'", filtered),
        ...call('tc_4', 'cat notes.txt', bigOutput('plain', 240)),
        ...makeToolTurn('tc_8', 'grep', bigOutput('recent', 120)),
        ...makeToolTurn('tc_9', 'bash', bigOutput('newest', 120)),
      ];
      const folded = await foldViaCompact(createGBrainContextEngine({ workspaceDir }), { sessionId: 'sess-prefixed', messages, tokenBudget: Math.floor(Math.ceil(JSON.stringify(messages).length / 4) * 0.8) });
      const texts = folded.messages.filter((m) => m.role === 'toolResult').map((m) => (m.content as Array<{ text: string }>)[0]!.text);
      expect(texts.slice(0, 3)).toEqual([prefixed, status, filtered]);
      expect(texts[3]).toContain('[folded f1: output of exec');
    });
  });
});
