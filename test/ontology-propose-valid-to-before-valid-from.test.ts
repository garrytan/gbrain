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
    params,
    { remote: true, transport: 'stdio', sourceId: 'default', auth } as never,
  )) as McpOut;
  return { isError: out.isError === true, json: JSON.parse(out.content[0]!.text) };
}

async function currentRoles(slug: string): Promise<string[]> {
  const res = (await callTool('ontology_get', { entity: slug })).json;
  return (Array.isArray(res) ? res : [])
    .filter((v: { dimension: string }) => v.dimension === 'role')
    .map((v: { value: string }) => String(v.value).replace(/^\[quoted[^\]]*\]\n```text\n|\n```$/g, ''));
}

async function seedAdvisor(slug: string) {
  expect((await callTool('put_page', {
    request_id: randomUUID(),
    slug,
    content: '---\ntitle: Example Person\ntype: person\n---\nBio.\n',
  })).isError).toBe(false);
  expect((await callTool('ontology_propose', {
    entity: slug,
    dimension: 'role',
    value: 'advisor',
    valid_from: '2026-01-01',
    visibility: 'world',
  })).json.action).toBe('inserted');
  expect(await currentRoles(slug)).toEqual(['advisor']);
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('sync.write_through', 'false');
  await engine.executeRaw(
    "INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('wave1-agent', 'Wave1 Agent', 'read write', 'default')",
  );
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#13064: ontology_propose rejects valid_to <= valid_from', () => {
  test('refuses valid_to before valid_from without ending current role', async () => {
    const slug = 'people/alice-example';
    await seedAdvisor(slug);
    const out = await callTool('ontology_propose', {
      entity: slug,
      dimension: 'role',
      value: 'manager',
      valid_from: '2026-06-01',
      valid_to: '2026-03-01',
      visibility: 'world',
    });
    expect(out.isError).toBe(true);
    expect(out.json.code).toBe('invalid_params');
    expect(await currentRoles(slug)).toEqual(['advisor']);
  }, 60_000);

  test('refuses valid_to equal to valid_from without ending current role', async () => {
    const slug = 'people/bob-example';
    await seedAdvisor(slug);
    const out = await callTool('ontology_propose', {
      entity: slug,
      dimension: 'role',
      value: 'manager',
      valid_from: '2026-06-01',
      valid_to: '2026-06-01',
      visibility: 'world',
    });
    expect(out.isError).toBe(true);
    expect(out.json.code).toBe('invalid_params');
    expect(await currentRoles(slug)).toEqual(['advisor']);
  }, 60_000);

  test('allows open valid_to and strictly later valid_to', async () => {
    const slugOpen = 'people/carol-example';
    await seedAdvisor(slugOpen);
    expect((await callTool('ontology_propose', {
      entity: slugOpen,
      dimension: 'role',
      value: 'manager',
      valid_from: '2026-06-01',
      visibility: 'world',
    })).json.action).toBe('superseded_prior');
    expect(await currentRoles(slugOpen)).toEqual(['manager']);

    const slugLater = 'people/dave-example';
    await seedAdvisor(slugLater);
    const out = await callTool('ontology_propose', {
      entity: slugLater,
      dimension: 'role',
      value: 'manager',
      valid_from: '2030-03-01',
      valid_to: '2030-06-01',
      visibility: 'world',
    });
    expect(out.isError).toBe(false);
    expect(await currentRoles(slugLater)).toEqual(['advisor']);
  }, 60_000);

  test('refuses non-ISO Postgres date literals and extreme dates without ending current role or throwing RangeError', async () => {
    const slug = 'people/erin-example';
    await seedAdvisor(slug);
    for (const params of [
      { valid_from: '2026-06-01', valid_to: '20260301' },
      { valid_from: '2026-06-01', valid_to: 'epoch' },
      { valid_from: '2026-06-01', valid_to: '-infinity' },
      { valid_from: 'epoch', valid_to: '2026-06-01' },
      { valid_from: '+275760-09-13', valid_to: '2026-06-01' },
      { valid_from: '9999-12-31', valid_to: '9999-12-30' },
      { valid_from: '2026-06-01', valid_to: '2026-06-01T00:00:00' },
      { valid_from: '2026-06-01T12:00:00', valid_to: '2026-06-01T12:00:00Z' },
    ]) {
      const out = await callTool('ontology_propose', {
        entity: slug,
        dimension: 'role',
        value: 'manager',
        visibility: 'world',
        ...params,
      });
      expect(out.isError).toBe(true);
      expect(out.json.code).toBe('invalid_params');
    }
    expect(await currentRoles(slug)).toEqual(['advisor']);
  }, 60_000);

  test('normalizes offset-less valid_from/valid_to to UTC before DB write under non-UTC session TimeZone', async () => {
    const slug = 'people/frank-example';
    await seedAdvisor(slug);
    await engine.executeRaw("SELECT set_config('TimeZone', 'America/Los_Angeles', false)");
    try {
      const out = await callTool('ontology_propose', {
        entity: slug,
        dimension: 'role',
        value: 'interim',
        valid_from: '2030-06-01T00:00:00',
        valid_to: '2030-06-01T02:00:00Z',
        visibility: 'world',
      });
      expect(out.isError).toBe(false);
      const rows = await engine.executeRaw<{ valid_from: string; valid_until: string }>(
        "SELECT valid_from, valid_until FROM facts WHERE entity_slug = 'people/frank-example' AND value = 'interim' ORDER BY id DESC LIMIT 1",
      );
      expect(rows.length).toBe(1);
      const fromIso = new Date(rows[0]!.valid_from).toISOString();
      const untilIso = new Date(rows[0]!.valid_until).toISOString();
      expect(fromIso).toBe('2030-06-01T00:00:00.000Z');
      expect(untilIso).toBe('2030-06-01T02:00:00.000Z');
      expect(Date.parse(untilIso)).toBeGreaterThan(Date.parse(fromIso));
    } finally {
      await engine.executeRaw("SELECT set_config('TimeZone', 'UTC', false)");
    }
  }, 60_000);
});
