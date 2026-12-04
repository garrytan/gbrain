/**
 * GBRA-156: a per-request opt-out for `_meta.brain_hot_memory`.
 *
 * 1. Protects: under a member token, every successful tool call carries
 *    `_meta.brain_hot_memory` with recent facts from the token's write source
 *    (a member's private source). A channel or shared session asks for none
 *    with `_meta.hot_memory: "off"`, set on the MCP request (beside
 *    `arguments`) or inside the tool arguments, and gets no block. Without
 *    the opt-out the block is unchanged.
 * 2. Fails when: an opted-out call still carries the block, or a call
 *    without the opt-out (or with another value) loses it.
 * 3. Existing coverage (facts-context-injection, serve-http-meta) pins that
 *    the block appears and its visibility filter; nothing could turn it off
 *    per request.
 * 4. No production seam: the production serve-http app, a real legacy token
 *    granted two sources, and dispatch with the options stdio passes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall, hotMemoryOffIn } from '../src/mcp/dispatch.ts';
import { getBrainHotMemoryMeta, __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { callTool, rpc, startServeHttp, type LiveServeHttp, type ToolResultWire } from './helpers/live-mcp-servers.ts';
import { asOwner } from './helpers/owner-tier.ts';

const MEMBER_SOURCE = 'hm-private-alice-example';
const CHANNEL_SOURCE = 'hm-channel-a';
const FACT = 'alice-example prefers async standups';

let engine: PGLiteEngine;
let app: LiveServeHttp;
let token: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  for (const id of [MEMBER_SOURCE, CHANNEL_SOURCE]) await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
  await asOwner(engine, tx => tx.insertFact({ fact: FACT, kind: 'preference', entity_slug: 'people/alice-example', visibility: 'world', source: 'test' }, { source_id: MEMBER_SOURCE }));
  token = (await mintLegacyToken(engine, { name: 'hm-member-alice', scopes: ['read'], takesHolders: ['world'], sourceGrant: [MEMBER_SOURCE, CHANNEL_SOURCE] })).token;
  app = await startServeHttp(engine);
}, 60_000);

afterAll(async () => {
  await app?.close();
  await engine?.disconnect();
});

function hotFacts(r: ToolResultWire): string[] | null {
  const block = r._meta?.brain_hot_memory as { source_id: string; facts: Array<{ fact: string }> } | undefined;
  if (!block) return null;
  expect(block.source_id).toBe(MEMBER_SOURCE);
  return block.facts.map(f => f.fact);
}

async function callWithRequestMeta(meta: Record<string, unknown>): Promise<ToolResultWire> {
  const r = await rpc(app.base, token, 'tools/call', { name: 'search', arguments: { query: 'standups' }, _meta: meta });
  expect(r.status).toBe(200);
  return r.body.result as ToolResultWire;
}

describe('_meta.brain_hot_memory lean default, opt-in and opt-out (serve-http, member token)', () => {
  test('by default lean MCP omits the block; model tool args (include_meta or argument _meta) never enable it, while request-level _meta restores it', async () => {
    __resetHotMemoryCacheForTests();
    expect(hotFacts(await callTool(app.base, token, 'search', { query: 'standups' }))).toBeNull();
    expect(hotFacts(await callTool(app.base, token, 'list_pages', {}))).toBeNull();
    expect(hotFacts(await callTool(app.base, token, 'search', { query: 'standups', include_meta: true }))).toBeNull();
    expect(hotFacts(await callTool(app.base, token, 'list_pages', { _meta: { include_meta: true } }))).toBeNull();
    expect(hotFacts(await callTool(app.base, token, 'list_pages', { _meta: { hot_memory: 'on' } }))).toBeNull();
    expect(hotFacts(await callWithRequestMeta({ include_meta: true }))).toContain(FACT);
  });

  test('request-level _meta.hot_memory "off" drops the block even when _meta.include_meta is true', async () => {
    const r = await callWithRequestMeta({ hot_memory: 'off', include_meta: true, session_id: 'channel-session' });
    expect(r.isError).toBeFalsy();
    expect(hotFacts(r)).toBeNull();
  });

  test('_meta.hot_memory "off" inside the tool arguments drops the block even when request-level _meta.include_meta is true', async () => {
    const res = await rpc(app.base, token, 'tools/call', {
      name: 'search',
      arguments: { query: 'standups', _meta: { hot_memory: 'off' } },
      _meta: { include_meta: true },
    });
    expect(res.status).toBe(200);
    const r = res.body.result as ToolResultWire;
    expect(r.isError).toBeFalsy();
    expect(hotFacts(r)).toBeNull();
  });

  test('_meta.hot_memory "on" opts in; unrecognized values keep the lean default', async () => {
    expect(hotFacts(await callWithRequestMeta({ hot_memory: 'on' }))).toContain(FACT);
    expect(hotFacts(await callWithRequestMeta({ hot_memory: false }))).toBeNull();
  });
});

describe('dispatch honours hotMemoryOff from the transport (stdio options)', () => {
  const opts = { remote: true, transport: 'stdio' as const, sourceId: MEMBER_SOURCE, takesHoldersAllowList: ['world'], metaHook: getBrainHotMemoryMeta };

  test('lean default omits the block; with includeMeta it is present, and hotMemoryOff still drops it', async () => {
    __resetHotMemoryCacheForTests();
    expect(((await dispatchToolCall(engine, 'get_stats', {}, opts))._meta as any)?.brain_hot_memory).toBeUndefined();
    expect(((await dispatchToolCall(engine, 'get_stats', {}, { ...opts, includeMeta: true }))._meta as any)?.brain_hot_memory).toBeDefined();
    const off = await dispatchToolCall(engine, 'get_stats', {}, { ...opts, includeMeta: true, hotMemoryOff: true });
    expect(off.isError).toBeFalsy();
    expect((off._meta as any)?.brain_hot_memory).toBeUndefined();
  });

  test('hotMemoryOffIn reads only the exact "off" value', () => {
    expect(hotMemoryOffIn({ _meta: { hot_memory: 'off' } })).toBe(true);
    for (const v of [undefined, {}, { _meta: null }, { _meta: { hot_memory: 'OFF' } }, { _meta: { hot_memory: false } }]) expect(hotMemoryOffIn(v)).toBe(false);
  });
});
