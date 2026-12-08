/**
 * GST-4356: agents called correct with fact_id and corrected_fact but no rule, read "correct needs rule" and retried
 * until they invented a rule. A fact fix with no stated rule now gets a refusal whose fix.mcp is the remember call that
 * replaces the wrong fact, and entity accepts an empty names list beside name as the single-card call it means.
 *
 * Keyless repo-less PGLite brain, no model calls (tripwire). Synthetic names only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __resetBackupNoticeForTests, dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetBackupRefreshForTests } from '../src/core/backup/coverage.ts';
import { __resetFactsDrainNoticesForTests } from '../src/core/facts/drain.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { operationsByName } from '../src/core/operations.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let tripwire: Tripwire;
let home = '';

const stdio = async (op: string, params: Record<string, unknown>) => {
  const out = await withEnv({ GBRAIN_HOME: home, GBRAIN_BACKUP_CHECK: '0' }, () =>
    dispatchToolCall(engine, op, params, { remote: true, transport: 'stdio', sourceId: 'default' } as never),
  );
  expect(out.content[0]?.text).toBeDefined();
  const json: any = JSON.parse(out.content[0]!.text);
  return { isError: out.isError === true, json };
};

const resetNoticeState = () => {
  __resetBackupNoticeForTests();
  __resetBackupRefreshForTests();
  __resetFactsDrainNoticesForTests();
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-correct-refusals-'));
  tripwire = installTripwire();
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

beforeEach(resetNoticeState);
afterEach(resetNoticeState);

afterAll(async () => {
  tripwire.dispose();
  await engine.disconnect();
  if (home) rmSync(home, { recursive: true, force: true });
});

describe('correct without a rule (GST-4356)', () => {
  test('a fact fix with no rule is refused with the remember call that replaces the fact, and that call works', async () => {
    const seeded = await handleToolCall(engine, 'remember', { fact: 'Alice Example is the CTO.', entity: 'people/alice-example', provenance: 'test seed', request_id: 'seed-4356' }) as { id: string | number };
    const wrong = String(seeded.id);
    const r = await stdio('correct', { fact_id: wrong, corrected_fact: 'Alice Example is VP Engineering.', entity: 'people/alice-example' });
    expect({ isError: r.isError, code: r.json.code }).toEqual({ isError: true, code: 'invalid_params' });
    expect(r.json.message).toContain('correct needs rule');
    expect(r.json.fix?.mcp).toEqual({ tool: 'remember', arguments: { fact: 'Alice Example is VP Engineering.', replaces: wrong, entity: 'people/alice-example', provenance: 'the user\'s correction' } });
    expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM config WHERE key LIKE $1', ['%rules%']))[0]?.n ?? 0).toBe(0);

    const fixed = await stdio(r.json.fix.mcp.tool, r.json.fix.mcp.arguments);
    expect(fixed.isError).toBe(false);
    const live = await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE entity_slug = $1 AND expired_at IS NULL ORDER BY id', ['people/alice-example']);
    expect(live.map(f => f.fact)).toEqual(['Alice Example is VP Engineering.']);
  });

  test('the remember fix keeps the source_id the caller named, so replaces finds the fact there', async () => {
    const r = await stdio('correct', { fact_id: '7', corrected_fact: 'Alice Example is VP Engineering.', source_id: 'source-a' });
    expect(r.json.fix?.mcp?.arguments?.source_id).toBe('source-a');
  });

  test('a call with no rule and no fact fix points at remember, never at an invented rule', async () => {
    const r = await stdio('correct', { entity: 'people/alice-example' });
    expect({ isError: r.isError, code: r.json.code }).toEqual({ isError: true, code: 'invalid_params' });
    expect(r.json.suggestion).toContain('only when the user states a standing rule');
    expect(r.json.suggestion).toContain('remember');
    expect(r.json.fix?.mcp?.tool).not.toBe('remember');
  });

  test('the tool definition says rule is required and must be the user\'s words', () => {
    const correct = operationsByName.correct!;
    expect(correct.params.rule!.description).toBe('Required; the user\'s words.');
    expect(correct.description).toContain('remember with replaces');
  });
});

describe('entity with an empty names list beside name (GST-4356)', () => {
  test('is the single-card call', async () => {
    const r = await stdio('entity', { name: 'Alice Example', names: [] });
    expect(r.isError).toBe(false);
    expect(r.json.results).toBeUndefined();
    expect('found' in r.json).toBe(true);
  });

  test('name beside a non-empty names list is still refused', async () => {
    const r = await stdio('entity', { name: 'Alice Example', names: ['Bob Example'] });
    expect({ isError: r.isError, code: r.json.code }).toEqual({ isError: true, code: 'invalid_params' });
  });
});
