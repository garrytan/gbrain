/**
 * Unit & integration tests for D1 OpenClaw context folding + unfold(id) (GST-5100).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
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
  formatFoldDigest,
  resolveContextFoldingConfig,
} from '../src/core/context/folding.ts';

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
      await engine1.compact({ sessionId: 'sess-A', sessionKey: 'agent:main:chat-a', currentTokenCount: 20000, tokenBudget: 2000 });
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
      await engine2.compact({ sessionId: 'sess-A', currentTokenCount: 20000, tokenBudget: 2000 });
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

      await engine.compact({ sessionId: 'sess-evict', currentTokenCount: 50000, tokenBudget: 2000 });
      await engine.assemble({ sessionId: 'sess-evict', messages });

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
      const engine = createGBrainContextEngine({ workspaceDir });
      const smallMessages = [
        { role: 'user', content: 'A'.repeat(20000) },
        { role: 'assistant', content: 'B'.repeat(20000) },
      ];

      const c1 = await engine.compact({ sessionId: 'sess-fb', currentTokenCount: 15000, tokenBudget: 8000 });
      expect(c1.ok).toBe(true);
      expect(c1.compacted).toBe(true);

      await engine.assemble({ sessionId: 'sess-fb', messages: smallMessages });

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
      await engine.compact({ sessionId: 'plugin-sess', sessionKey: 'agent:main:plugin', currentTokenCount: 25000, tokenBudget: 3000 });
      await engine.assemble({ sessionId: 'plugin-sess', sessionKey: 'agent:main:plugin', messages });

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

      await engine.compact({ sessionId: 'sess-edge', currentTokenCount: 20000, tokenBudget: 2000 });
      const res = await engine.assemble({ sessionId: 'sess-edge', messages });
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
      await engine.compact({ sessionId: 's-bytes', currentTokenCount: 20000, tokenBudget: 1000 });
      await engine.assemble({ sessionId: 's-bytes', messages: msgs });

      const r1 = await engine.unfold({ sessionId: 's-bytes', id: 'f1' });
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.code).toBe('fold_evicted');
      expect((await engine.unfold({ sessionId: 's-bytes', id: 'f2' })).ok).toBe(true);
      expect((await engine.unfold({ sessionId: 's-bytes', id: 'f3' })).ok).toBe(true);

      for (const sid of ['s-two', 's-three']) {
        await engine.compact({ sessionId: sid, currentTokenCount: 20000, tokenBudget: 1000 });
        await engine.assemble({
          sessionId: sid,
          messages: [{ role: 'user', content: sid }, ...makeToolTurn(`${sid}_1`, 'read', 'z'.repeat(1000))],
        });
      }
      expect(readdirSync(storeDir).length).toBeLessThanOrEqual(2);
    });
  });

  it('supports OpenAI role=tool format, parallel recent tool calls, direct over-budget assemble, sessionKey-only unfold alias, and customInstructions delegation', async () => {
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

      const over = await engine.assemble({ sessionId: 'oa-sess', sessionKey: 'agent:main:oa', messages, tokenBudget: 2000 });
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

        await engine.compact({ sessionId: 'sess-owned-1', currentTokenCount: 20000, tokenBudget: 1000 });
        await engine.assemble({
          sessionId: 'sess-owned-1',
          messages: [{ role: 'user', content: 'fold' }, ...makeToolTurn('o_1', 'bash', bigOutput('owned1', 30))],
        });

        await engine.compact({ sessionId: 'sess-owned-2', currentTokenCount: 20000, tokenBudget: 1000 });
        await engine.assemble({
          sessionId: 'sess-owned-2',
          messages: [{ role: 'user', content: 'fold2' }, ...makeToolTurn('o_2', 'bash', bigOutput('owned2', 30))],
        });

        expect(existsSync(join(foreignDir, 'notes.md'))).toBe(true);
        expect(statSync(customDir).mode & 0o777).toBe(0o755);
        expect(existsSync(join(customDir, 'sess-owned-1'))).toBe(false);
        expect(existsSync(join(customDir, 'sess-owned-2'))).toBe(true);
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
      const first = await engine.compact({ sessionId: 'sess-unapplied', currentTokenCount: 15000, tokenBudget: 5000 });
      expect(first.compacted).toBe(true);
      const second = await engine.compact({ sessionId: 'sess-unapplied', currentTokenCount: 15000, tokenBudget: 5000 });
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
      await engine1.compact({ sessionId: 's-active', currentTokenCount: 20000, tokenBudget: 1000 });
      const activeAssembled = await engine1.assemble({ sessionId: 's-active', messages: activeMsgs });

      await engine1.compact({ sessionId: 's-idle', currentTokenCount: 20000, tokenBudget: 1000 });
      await engine1.assemble({
        sessionId: 's-idle',
        messages: [{ role: 'user', content: 'idle' }, ...makeToolTurn('idle_1', 'bash', bigOutput('idle', 25))],
      });

      // Backdate both on disk, then touch s-active via unfold/assemble so s-active ranks newer than s-idle.
      const oldSec = (Date.now() - 3 * 86_400_000) / 1000;
      utimesSync(join(storeDir, 's-active'), oldSec, oldSec);
      utimesSync(join(storeDir, 's-active', 'index.json'), oldSec, oldSec);
      utimesSync(join(storeDir, 's-idle'), oldSec + 60, oldSec + 60);
      utimesSync(join(storeDir, 's-idle', 'index.json'), oldSec + 60, oldSec + 60);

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
      await engine3.compact({ sessionId: 's-new', currentTokenCount: 20000, tokenBudget: 1000 });
      await engine3.assemble({
        sessionId: 's-new',
        messages: [{ role: 'user', content: 'new' }, ...makeToolTurn('new_1', 'bash', bigOutput('new', 25))],
      });

      expect(existsSync(join(storeDir, 's-active', 'f1.txt'))).toBe(true);
      expect(existsSync(join(storeDir, 's-idle'))).toBe(false);

      // Even if a session folder is externally removed while prior messages reference f1,
      // the next fold assigns f2 instead of colliding with f1.
      rmSync(join(storeDir, 's-active'), { recursive: true, force: true });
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
      await engine4.compact({ sessionId: 's-active', currentTokenCount: 20000, tokenBudget: 1000 });
      const resumed = await engine4.assemble({ sessionId: 's-active', messages: continuedMsgs });
      const trs = resumed.messages.filter((m) => m.role === 'toolResult');
      expect((trs[1]!.content as Array<{ text: string }>)[0]!.text).toContain('[folded f2:');
    });
  });
});
