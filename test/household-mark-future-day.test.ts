import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { calendarDay } from '../src/core/household/assess.ts';
import { dateOfDay, dayNumber } from '../src/core/household/record.ts';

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

const dayInZone = (offset: number, tz = 'UTC') => dateOfDay(dayNumber(calendarDay(Date.now(), tz)) + offset);

async function nextDue(title: string) {
  const items = (await callTool('household_due', { include: 'all' })).json.items as Array<{
    title: string;
    next_due: string;
  }>;
  return items.find(i => i.title === title)?.next_due ?? null;
}

async function addRecord(params: Record<string, unknown>) {
  const out = await callTool('household_add', { request_id: randomUUID(), ...params });
  expect(out.isError).toBe(false);
  return out.json.slug as string;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('sync.write_through', 'false');
  await engine.setConfig('brain.timezone', 'UTC');
  await engine.executeRaw(
    "INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('wave1-agent', 'Wave1 Agent', 'read write', 'default')",
  );
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#13064 cid=7920626906: household_mark rejects future cadence-restarting on date', () => {
  test('refuses supply bought > tomorrow and preserves existing restock date', async () => {
    const slug = await addRecord({ kind: 'supply', title: 'Coffee beans', cadence: '30d', last_done: dayInZone(-20) });
    expect(await nextDue('Coffee beans')).toBe(dayInZone(10));
    const out = await callTool('household_mark', {
      request_id: randomUUID(),
      slug,
      event: 'bought',
      on: dayInZone(365),
    });
    expect(out.isError).toBe(true);
    expect(out.json.code).toBe('invalid_params');
    expect(await nextDue('Coffee beans')).toBe(dayInZone(10));
  }, 60_000);

  test('refuses appointment done 2 days ahead and preserves next date', async () => {
    const slug = await addRecord({ kind: 'appointment', title: 'Dental check', cadence: '6m', last_done: dayInZone(-170) });
    const before = await nextDue('Dental check');
    const out = await callTool('household_mark', {
      request_id: randomUUID(),
      slug,
      event: 'done',
      on: dayInZone(2),
    });
    expect(out.isError).toBe(true);
    expect(out.json.code).toBe('invalid_params');
    expect(await nextDue('Dental check')).toBe(before);
  }, 60_000);

  test('accepts today and tomorrow (1-day timezone slack) in the brain timezone', async () => {
    await engine.setConfig('brain.timezone', 'America/Los_Angeles');
    try {
      const tz = 'America/Los_Angeles';
      const tea = await addRecord({ kind: 'supply', title: 'Green tea', cadence: '30d', last_done: dayInZone(-25, tz) });
      expect((await callTool('household_mark', { request_id: randomUUID(), slug: tea, event: 'bought' })).isError).toBe(false);
      expect(await nextDue('Green tea')).toBe(dayInZone(30, tz));

      const rice = await addRecord({ kind: 'supply', title: 'Brown rice', cadence: '30d', last_done: dayInZone(-25, tz) });
      expect((await callTool('household_mark', { request_id: randomUUID(), slug: rice, event: 'bought', on: dayInZone(1, tz) })).isError).toBe(false);
      expect(await nextDue('Brown rice')).toBe(dayInZone(31, tz));

      const salt = await addRecord({ kind: 'supply', title: 'Sea salt', cadence: '30d', last_done: dayInZone(-25, tz) });
      const tooFar = await callTool('household_mark', { request_id: randomUUID(), slug: salt, event: 'bought', on: dayInZone(2, tz) });
      expect(tooFar.isError).toBe(true);
      expect(tooFar.json.code).toBe('invalid_params');
    } finally {
      await engine.setConfig('brain.timezone', 'UTC');
    }
  }, 60_000);
});
