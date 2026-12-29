/**
 * A fact saved with no `valid_from` whose provenance states one day is dated by that day.
 *
 * 1. Protects: agents name the day in `provenance` and leave `valid_from` out, so the fact read as undated: outside every
 *    `recall --since` window and ranked by the day it was saved. The date also reaches the fence cell, so a rebuild keeps it.
 * 2. Fails when: the day is dropped, a guess is made from two days or a coming one, a stated `valid_from` loses to it, or
 *    saving the same claim again under another day adds a copy.
 * 3. Real seams: remember and recall dispatched as MCP does, on PGLite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { provenanceDate } from '../src/core/ai/date-grounding.ts';

const ENTITY = 'things/fictional-kiln';
let engine: PGLiteEngine;
async function call(op: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await dispatchToolCall(engine, op, args, { remote: false, sourceId: 'default' });
  expect(result.isError).toBeFalsy();
  return JSON.parse(result.content[0]!.text) as Record<string, any>;
}
const day = async (fact: string) => {
  const [row] = await engine.executeRaw<{ valid_from: Date | string | null }>('SELECT valid_from FROM facts WHERE fact = $1 AND expired_at IS NULL', [fact]);
  return row!.valid_from === null ? null : new Date(row!.valid_from).toISOString().slice(0, 10);
};

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 180_000);
afterAll(async () => { await engine.disconnect(); });

describe('provenanceDate', () => {
  const now = new Date('2026-03-10T12:00:00Z');
  const of = (s: unknown) => provenanceDate(s, now)?.toISOString().slice(0, 10) ?? null;
  test('takes the one day the line states', () => {
    expect(of('Slack #launch 2026-03-02')).toBe('2026-03-02');
    expect(of('call 2026-03-02T09:30:00Z, notes in meetings/2026-03-02-sync')).toBe('2026-03-02');
    expect(of('chat 2026-03-11')).toBe('2026-03-11'); // already tomorrow east of UTC
  });
  test('states nothing for no day, two days, an invalid or a coming one', () => {
    for (const s of ['user', 'reviews 2026-03-01 and 2026-03-02', 'chat 2026-02-30', 'plan for 2026-06-01', 'build 12026-03-021', undefined]) expect(of(s)).toBeNull();
  });
});

describe('remember with no valid_from', () => {
  test('a day in provenance dates the fact, in the row and in its fence cell', async () => {
    const page = await call('put_page', { slug: ENTITY, content: '---\ntype: note\ntitle: Fictional kiln\ndate: 2024-03-05\n---\n# Fictional kiln\n' });
    expect(page).toBeTruthy();
    const fact = 'The fictional kiln was relined.';
    await call('remember', { fact, provenance: 'chat with alice-example 2024-06-07', entity: ENTITY });
    expect(await day(fact)).toBe('2024-06-07'); // nearer to the fact than the page's own date
    const cell = parseFactsFence((await engine.getPage(ENTITY))!.compiled_truth).facts.find(f => f.claim === fact)!;
    expect(cell.validFrom).toBe('2024-06-07');
    const recalled = await call('recall', { entity: ENTITY, since: '2024-06-01T00:00:00Z' });
    expect(recalled.facts.map((f: { fact: string }) => f.fact)).toEqual([fact]);
  });

  test('a stated valid_from wins, and provenance without a single day leaves the fact as before', async () => {
    await call('remember', { fact: 'The fictional kiln was sold.', provenance: 'chat 2024-06-07', valid_from: '2023-01-02' });
    expect(await day('The fictional kiln was sold.')).toBe('2023-01-02');
    await call('remember', { fact: 'The fictional kiln has a dent.', provenance: 'chats 2024-06-07 and 2024-06-08' });
    expect(await day('The fictional kiln has a dent.')).toBeNull();
  });

  test('the same claim told again on another day stays one fact', async () => {
    const fact = 'The fictional kiln runs on gas.';
    await call('remember', { fact, provenance: 'chat 2024-06-07', entity: ENTITY });
    expect((await call('remember', { fact, provenance: 'chat 2024-07-08', entity: ENTITY })).status).toBe('duplicate');
    expect(await day(fact)).toBe('2024-06-07');
  });
});
