import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

type McpOut = { content: Array<{ text: string }>; isError?: boolean };
const auth = {
  token: 'test-token',
  clientId: 'wave1-agent',
  principal: { kind: 'oauth_client', id: 'wave1-agent' },
  scopes: ['read', 'write'],
  sourceId: 'default',
  allowedSources: ['default'],
};

let engine: PGLiteEngine;

async function callTool(op: string, params: Record<string, unknown>) {
  const out = (await dispatchToolCall(
    engine as never,
    op,
    { request_id: randomUUID(), ...params },
    { remote: true, transport: 'stdio', sourceId: 'default', auth } as never,
  )) as McpOut;
  return { isError: out.isError === true, json: JSON.parse(out.content[0]!.text) };
}

const utcDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const countFacts = async (fact: string) =>
  (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM facts WHERE fact = $1', [fact]))[0]!.n;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('sync.write_through', 'false');
  await engine.executeRaw(
    "INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('wave1-agent', 'Wave1 Agent', 'read write', 'default')",
  );
  const res = await callTool('put_page', {
    slug: 'people/alice-example',
    content: '---\ntitle: Alice Example\ntype: person\n---\nAlice Example.\n',
  });
  expect(res.isError).toBe(false);
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#13064: remember rejects ttl ending on or before valid_from', () => {
  test('refuses relative ttl expiring before a future valid_from and stores nothing', async () => {
    const fact = 'Alice is out of office for ten days';
    const out = await callTool('remember', {
      entity: 'people/alice-example',
      provenance: 'email',
      fact,
      valid_from: utcDay(60),
      ttl: '10d',
    });
    expect(out.isError).toBe(true);
    expect(out.json.code).toBe('invalid_params');
    expect(await countFacts(fact)).toBe(0);
  }, 60_000);

  test('refuses absolute ttl before or equal to valid_from and stores nothing', async () => {
    const beforeFact = 'Alice leads the pilot';
    const equalFact = 'Alice joins the summit';
    const beforeOut = await callTool('remember', {
      entity: 'people/alice-example',
      provenance: 'email',
      fact: beforeFact,
      valid_from: '2030-06-01',
      ttl: '2030-03-01',
    });
    const equalOut = await callTool('remember', {
      entity: 'people/alice-example',
      provenance: 'email',
      fact: equalFact,
      valid_from: '2030-06-01',
      ttl: '2030-06-01',
    });
    expect(beforeOut.isError).toBe(true);
    expect(beforeOut.json.code).toBe('invalid_params');
    expect(equalOut.isError).toBe(true);
    expect(equalOut.json.code).toBe('invalid_params');
    expect(await countFacts(beforeFact)).toBe(0);
    expect(await countFacts(equalFact)).toBe(0);
  }, 60_000);

  test('refuses remember batch if any item has ttl ending before valid_from and stores none', async () => {
    const okFact = 'Alice joins the steering committee';
    const badFact = 'Alice chairs the quarterly review';
    const out = await callTool('remember', {
      provenance: 'email',
      items: [
        { entity: 'people/alice-example', fact: okFact },
        { entity: 'people/alice-example', fact: badFact, valid_from: utcDay(60), ttl: '10d' },
      ],
    });
    expect(out.isError).toBe(true);
    expect(out.json.code).toBe('invalid_params');
    expect((await countFacts(okFact)) + (await countFacts(badFact))).toBe(0);
  }, 60_000);

  test('allows ttl strictly after valid_from and ttl without valid_from', async () => {
    const closedPast = await callTool('remember', {
      entity: 'people/alice-example',
      provenance: 'email',
      fact: 'Alice visited Lisbon',
      valid_from: '2025-06-01',
      ttl: '2025-06-10',
    });
    const futureSpan = await callTool('remember', {
      entity: 'people/alice-example',
      provenance: 'email',
      fact: 'Alice teaches the spring seminar',
      valid_from: '2030-03-01',
      ttl: '2030-06-01',
    });
    const ttlOnly = await callTool('remember', {
      entity: 'people/alice-example',
      provenance: 'email',
      fact: 'Alice is in Berlin this week',
      ttl: '7d',
    });
    expect([closedPast.json.status, futureSpan.json.status, ttlOnly.json.status]).toEqual([
      'inserted',
      'inserted',
      'inserted',
    ]);
  }, 60_000);
});
