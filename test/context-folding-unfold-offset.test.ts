/**
 * A folded tool output is replaced in context by a note that says "Call unfold with id ... to read it in full", and the
 * unfold tool is described as "Read in full a tool output that was folded". For an output longer than the unfold cap
 * (12,000 characters by default) unfold returned the first 12,000 characters and took no argument to read past them, so
 * the rest of the stored output (the end of a long test log, where the failures are) was out of reach for the rest of
 * the session. unfold now takes an `offset`, and a cut output names the offset that reads on.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: every character of a folded output can be read back through unfold, one cap at a time.
 *  - Regression: an unfold that always starts at the first character.
 *  - Why existing coverage misses it: context-folding checks that a long output is cut at the cap, not what follows it.
 *  - Seam: none; the output is folded through assemble() and compact() and read back through engine.unfold and the tool.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { createGBrainContextEngine, __resetSdkLoadStateForTests } from '../src/core/context-engine.ts';
import { ContextFoldStore, createUnfoldTool } from '../src/core/context/folding.ts';

const CAP = 12_000;
/** A test log of about 30,000 characters whose one failure sits past the first cap and is neither its first nor last line. */
function testLog(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 400; i++) {
    lines.push(i === 250 ? 'not ok 250 - failure marker: expected 3, received 4 at test/tail.test.ts:17' : `ok ${i} - payload test ${i} ${'.'.repeat(50)}`);
  }
  lines.push('# tests 400, pass 399, fail 1');
  return lines.join('\n') + '\n';
}

describe('unfold reads a long folded output past its cap', () => {
  let home: string;
  let workspaceDir: string;
  let storeDir: string;
  beforeEach(() => {
    __resetSdkLoadStateForTests();
    home = mkdtempSync(join(tmpdir(), 'gbrain-unfold-offset-home-'));
    workspaceDir = mkdtempSync(join(tmpdir(), 'gbrain-unfold-offset-ws-'));
    storeDir = mkdtempSync(join(tmpdir(), 'gbrain-unfold-offset-store-'));
    mkdirSync(join(workspaceDir, 'memory'), { recursive: true });
    writeFileSync(join(workspaceDir, 'memory', 'heartbeat-state.json'), JSON.stringify({ userAwake: true }));
  });
  afterEach(() => {
    for (const dir of [home, workspaceDir, storeDir]) rmSync(dir, { recursive: true, force: true });
  });

  const inHome = <T>(fn: () => T | Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_CONTEXT_FOLDING: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, fn);

  async function foldLongOutput(store: ContextFoldStore, body: string) {
    const engine = createGBrainContextEngine({ workspaceDir, foldStore: store, contextFolding: { keepRecentSteps: 0, minChars: 600, targetRatio: 0.1 } });
    const messages = [
      { role: 'user', content: 'run the tests' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'call-tests', name: 'exec', arguments: { cmd: 'bun test' } }] },
      { role: 'toolResult', toolCallId: 'call-tests', toolName: 'exec', content: [{ type: 'text', text: body }] },
      { role: 'assistant', content: [{ type: 'text', text: 'The run finished.' }] },
    ];
    const sessionId = 'unfold-offset';
    const tokenBudget = 4_000;
    const observed = await engine.assemble({ sessionId, messages, tokenBudget });
    const compacted = await engine.compact({ sessionId, currentTokenCount: Math.max(observed.estimatedTokens, tokenBudget + 1), tokenBudget });
    expect(compacted.compacted).toBe(true);
    const folded = await engine.assemble({ sessionId, messages, tokenBudget });
    const note = JSON.stringify(folded.messages);
    expect(note).toContain('[folded f1:');
    expect(note).not.toContain('failure marker');
    return { engine, sessionId };
  }

  it('engine.unfold reads the whole output, one cap at a time, from the offset each cut names', async () => {
    await inHome(async () => {
      const body = testLog();
      expect(body.length).toBeGreaterThan(2 * CAP);
      const store = new ContextFoldStore({ storeDir });
      const { engine, sessionId } = await foldLongOutput(store, body);

      const windows = [];
      for (const offset of [0, CAP, 2 * CAP]) {
        const res = await engine.unfold({ sessionId, id: 'f1', ...(offset ? { offset } : {}) });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        // Each call returns the part of the stored output that starts at its offset, not the first part again.
        expect(res.text.slice(0, 120)).toBe(body.slice(offset, offset + 120));
        windows.push(res);
      }
      const [first, second, last] = windows as Array<Extract<Awaited<ReturnType<typeof engine.unfold>>, { ok: true }>>;
      expect(first!.text).toContain(`[unfold cut this output at ${CAP} of ${body.length} chars]`);
      expect(first!.text).toContain(`offset ${CAP}`);
      expect(first!.text).not.toContain('failure marker');
      expect([first!.offset, first!.nextOffset, first!.truncated]).toEqual([0, CAP, true]);
      expect([second!.offset, second!.nextOffset, second!.truncated]).toEqual([CAP, 2 * CAP, true]);
      expect([last!.offset, last!.nextOffset, last!.truncated]).toEqual([2 * CAP, null, false]);
      const cut = (text: string) => text.slice(0, text.lastIndexOf('\n[unfold cut this output at'));
      expect(cut(first!.text) + cut(second!.text) + last!.text).toBe(body);
      expect(second!.text).toContain('failure marker: expected 3, received 4');
    });
  });

  it('the unfold tool takes the offset, and an offset past the end says where the output ends', async () => {
    await inHome(async () => {
      const body = testLog();
      const store = new ContextFoldStore({ storeDir });
      const { sessionId } = await foldLongOutput(store, body);
      const tool = createUnfoldTool({ store, sessionId, unfoldCap: CAP });
      expect(tool.parameters.properties).toHaveProperty('offset');

      const second = await tool.execute('call-2', { id: 'f1', offset: CAP });
      expect(second.content[0]!.text.startsWith(body.slice(CAP, CAP + 200))).toBe(true);
      expect(second.details).toMatchObject({ ok: true, id: 'f1', offset: CAP, next_offset: 2 * CAP, truncated: true });

      const last = await tool.execute('call-3', { id: 'f1', offset: 2 * CAP });
      expect(last.content[0]!.text).toBe(body.slice(2 * CAP));
      expect(last.details).toMatchObject({ ok: true, offset: 2 * CAP, next_offset: null, truncated: false });

      const past = await tool.execute('call-4', { id: 'f1', offset: body.length + 5 });
      expect(past.content[0]!.text).toBe(`[unfold: this output ends at ${body.length} chars]`);
    });
  });

  it('a cut never falls inside a character: one that straddles the cap opens the next part whole', async () => {
    await inHome(async () => {
      const body = `${'x'.repeat(CAP - 1)}\u{1F680} launched\n${'y'.repeat(CAP)}\n`;
      const store = new ContextFoldStore({ storeDir });
      const { sessionId } = await foldLongOutput(store, body);
      const tool = createUnfoldTool({ store, sessionId, unfoldCap: CAP });
      const first = await tool.execute('call-1', { id: 'f1' });
      expect(Buffer.from(first.content[0]!.text, 'utf8').toString('utf8')).toBe(first.content[0]!.text); // no half of a pair
      const second = await tool.execute('call-2', { id: 'f1', offset: (first.details as { next_offset: number }).next_offset });
      expect(second.content[0]!.text.startsWith('\u{1F680} launched')).toBe(true);
    });
  });
});
