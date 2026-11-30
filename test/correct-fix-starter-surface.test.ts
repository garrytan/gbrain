/**
 * GST-4356 follow-up: correct's refusal for a fact fix with no rule names remember {fact, replaces}. On the starter surface
 * replaces was off the schema and refused at dispatch, so the fix was dropped and the call it named failed with
 * param_not_on_surface: the loop GST-4356 closed stayed open there. replaces is now on the reviewed starter list.
 *
 * Keyless repo-less PGLite brain, no model calls (tripwire). Synthetic names only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { operations } from '../src/core/operations.ts';
import { allowedOpNames, filterOpsForSurface } from '../src/mcp/surface.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';

let engine: PGLiteEngine;
let tripwire: Tripwire;

const starter = async (op: string, params: Record<string, unknown>) => {
  const out = await dispatchToolCall(engine, op, params,
    { remote: true, transport: 'stdio', surface: 'starter', allowedOps: allowedOpNames(operations, 'starter'), sourceId: 'default' });
  const text = out.content.map((c: { text: string }) => c.text).join('\n');
  let json: any = {};
  try { json = JSON.parse(text); } catch { /* prose */ }
  return { isError: out.isError === true, json };
};

beforeAll(async () => {
  tripwire = installTripwire();
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  tripwire.dispose();
  await engine.disconnect();
});

describe('correct without a rule on the starter surface', () => {
  test('the refusal keeps its remember fix, and that call replaces the fact', async () => {
    const seeded = await handleToolCall(engine, 'remember', { fact: 'Alice Example is the CTO.', entity: 'people/alice-example', provenance: 'test seed', request_id: 'seed-starter' }) as { id: string | number };
    const wrong = String(seeded.id);
    const r = await starter('correct', { fact_id: wrong, corrected_fact: 'Alice Example is VP Engineering.', entity: 'people/alice-example' });
    expect({ isError: r.isError, code: r.json.code }).toEqual({ isError: true, code: 'invalid_params' });
    expect(r.json.fix?.next).toBe('run');
    expect(r.json.fix?.mcp).toEqual({ tool: 'remember', arguments: { fact: 'Alice Example is VP Engineering.', replaces: wrong, entity: 'people/alice-example', provenance: 'the user\'s correction' } });

    const fixed = await starter(r.json.fix.mcp.tool, r.json.fix.mcp.arguments);
    expect({ isError: fixed.isError, code: fixed.json.code }).toEqual({ isError: false, code: undefined });
    const live = await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE entity_slug = $1 AND expired_at IS NULL ORDER BY id', ['people/alice-example']);
    expect(live.map(f => f.fact)).toEqual(['Alice Example is VP Engineering.']);
  });

  test('a batch item may pass replaces too, through the same target checks', async () => {
    const seeded = await handleToolCall(engine, 'remember', { fact: 'Bob Example lives in Lisbon.', entity: 'people/bob-example', provenance: 'test seed', request_id: 'seed-starter-batch' }) as { id: string | number };
    const batch = await starter('remember', { items: [{ fact: 'Bob Example lives in Porto.', entity: 'people/bob-example', provenance: 'the user\'s correction', replaces: String(seeded.id) }] });
    expect({ isError: batch.isError, code: batch.json.code }).toEqual({ isError: false, code: undefined });
    const live = await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE entity_slug = $1 AND expired_at IS NULL ORDER BY id', ['people/bob-example']);
    expect(live.map(f => f.fact)).toEqual(['Bob Example lives in Porto.']);
  });

  test('replaces stays off the starter schema, so the starter tool list does not grow', () => {
    expect(filterOpsForSurface(operations.filter(op => op.name === 'remember'), 'starter')[0]!.params).not.toHaveProperty('replaces');
  });
});
