/**
 * An engine that does not enforce the brain's access policy itself (it reports a capability set without
 * `access_control`: no visibility, owner or folder filter in its store) must not answer a remote caller. MCP and HTTP
 * dispatch refuse such a call with `engine_capability_missing` before the engine is touched; the trusted local
 * CLI (`remote: false`) is not refused here.
 */
import { describe, expect, test } from 'bun:test';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { BrainEngine } from '../src/core/engine.ts';

/** An engine whose every member other than its kind and capability set records the touch and throws. */
function untouchableEngine(capabilities: ReadonlySet<string>) {
  const touched: string[] = [];
  const known: Record<string, unknown> = { kind: 'example', capabilities };
  const engine = new Proxy(known, {
    get(target, key) {
      if (typeof key === 'symbol' || key === 'then') return undefined;
      if (key in target) return target[key];
      touched.push(key);
      throw new Error(`engine member touched: ${key}`);
    },
  }) as unknown as BrainEngine;
  return { engine, touched };
}

function body(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe('remote dispatch on an engine without access control', () => {
  for (const remote of [true, undefined] as const) {
    test(`a remote call (remote: ${remote}) is refused before the engine is touched`, async () => {
      const { engine, touched } = untouchableEngine(new Set(['pages', 'keyword_search']));
      const result = await dispatchToolCall(engine, 'get_page', { slug: 'people/alice-example' }, remote === undefined ? {} : { remote });
      expect(result.isError).toBe(true);
      const answer = body(result);
      expect(answer.code ?? answer.error).toBe('engine_capability_missing');
      expect(answer.reason).toBe('access_control');
      expect(String(answer.message)).toContain('get_page for a remote caller');
      expect(String(answer.message)).toContain('so nothing ran');
      expect(touched).toEqual([]);
    });
  }

  test('a write from a remote caller is refused the same way', async () => {
    const { engine, touched } = untouchableEngine(new Set(['pages']));
    const result = await dispatchToolCall(engine, 'put_page', { slug: 'notes/x', content: '# X\n' }, { remote: true });
    expect(body(result).reason).toBe('access_control');
    expect(touched).toEqual([]);
  });

  test('the trusted local caller is not refused by this check', async () => {
    const { engine } = untouchableEngine(new Set(['pages']));
    const result = await dispatchToolCall(engine, 'get_page', { slug: 'a' }, { remote: false }).catch((e: unknown) => e);
    const reason = result && typeof result === 'object' && 'content' in result
      ? body(result as { content: Array<{ text: string }> }).reason : undefined;
    expect(reason).not.toBe('access_control');
  });

  // An engine that reports `access_control` is not refused here: the call is answered (or refused) by the engine's own members.
  test('an engine whose capabilities include access_control is not refused: the call proceeds and touches the engine', async () => {
    const { engine, touched } = untouchableEngine(new Set(['pages', 'keyword_search', 'access_control']));
    const result = await dispatchToolCall(engine, 'get_page', { slug: 'people/alice-example' }, { remote: true });
    const answer = body(result);
    expect({ reason: answer.reason, code: answer.code ?? answer.error }).toEqual({ reason: undefined, code: expect.not.stringContaining('engine_capability_missing') });
    expect(touched.length).toBeGreaterThan(0);
  });

  test('the same engine keeps the refusal when its capability set drops access_control again (fail closed both ways)', async () => {
    const { engine, touched } = untouchableEngine(new Set(['pages', 'keyword_search']));
    const result = await dispatchToolCall(engine, 'get_page', { slug: 'people/alice-example' }, { remote: true });
    expect(result.isError).toBe(true);
    expect(body(result).reason).toBe('access_control');
    expect(touched).toEqual([]);
  });
});
