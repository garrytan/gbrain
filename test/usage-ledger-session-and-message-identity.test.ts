/**
 * #14960: the chunks of one Claude Code message are one usage event also when only some carry the request id, within a
 * file, across files, across imports, and in a ledger an earlier gbrain counted twice.
 * #14963: a session the list shows is looked up alone, not together with a session whose raw id is that name.
 * Reported by @Masashi-Ono0611.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importClaudeCodeUsage, ingestUsageRecords, querySessionDetail, querySessions, querySessionTimeSeries } from '../src/core/usage-ledger/index.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-usage-identity-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const T0 = Date.now() - 60_000;

const chunk = (requestId: string | undefined, output: number, at: number, message = 'message-1') => JSON.stringify({
  type: 'assistant', sessionId: 'session-1', requestId, timestamp: T0 + at,
  message: { id: message, model: 'claude-sonnet', usage: { input_tokens: 10, output_tokens: output } },
});

function ledger(name: string) {
  const home = join(ROOT, name);
  mkdirSync(join(home, 'in'), { recursive: true });
  return {
    write: (file: string, ...lines: string[]) => { writeFileSync(join(home, 'in', file), lines.join('\n')); return join(home, 'in', file); },
    dir: join(home, 'in'),
    load: (path: string, window: { sinceMs?: number; untilMs?: number } = {}) => importClaudeCodeUsage(path, { gbrainHome: home, ...window }).import.usage_events,
    turns: () => { const s = querySessions({ gbrainHome: home }).sessions[0]!; return { turns: s.turnCount, input: s.inputTokens, output: s.outputTokens }; },
  };
}

describe('one Claude Code message is one usage event', () => {
  for (const [name, lines] of [
    ['bare-first', [chunk(undefined, 1, 0), chunk('request-1', 2, 1)]],
    ['keyed-first', [chunk('request-1', 1, 0), chunk(undefined, 2, 1)]],
    ['all-keyed', [chunk('request-1', 1, 0), chunk('request-1', 2, 1)]],
  ] as const) {
    test(name, () => {
      const l = ledger(name);
      expect(l.load(l.write('a.jsonl', ...lines))).toEqual({ inserted: 1, deduplicated: 0 });
      expect(l.turns()).toEqual({ turns: 1, input: 10, output: 2 });
    });
  }

  test('two messages stay two events', () => {
    const l = ledger('two');
    expect(l.load(l.write('a.jsonl', chunk(undefined, 1, 0), chunk('request-2', 2, 1, 'message-2')))).toEqual({ inserted: 2, deduplicated: 0 });
  });

  test('its chunks in two files of one import', () => {
    const l = ledger('files');
    l.write('a.jsonl', chunk(undefined, 1, 0));
    l.write('b.jsonl', chunk('request-1', 2, 1));
    l.load(l.dir);
    expect(l.turns()).toEqual({ turns: 1, input: 10, output: 2 });
  });

  test('a session imported again after the chunk with the request id was written', () => {
    const l = ledger('grown');
    l.load(l.write('a.jsonl', chunk(undefined, 1, 0)));
    expect(l.turns()).toEqual({ turns: 1, input: 10, output: 1 });
    l.load(l.write('a.jsonl', chunk(undefined, 1, 0), chunk('request-1', 2, 1)));
    expect(l.turns()).toEqual({ turns: 1, input: 10, output: 2 });
  });

  test('a time window that holds only the chunk without a request id', () => {
    const l = ledger('window');
    const file = l.write('a.jsonl', chunk(undefined, 1, 0), chunk('request-1', 2, 10_000));
    l.load(file, { untilMs: T0 + 5_000 });
    l.load(file, { sinceMs: T0 + 5_000 });
    expect(l.turns()).toEqual({ turns: 1, input: 10, output: 2 });
  });

  test('a ledger that already counted it twice is put right by the next import', () => {
    const l = ledger('healed');
    const file = l.write('a.jsonl', chunk(undefined, 1, 0), chunk('request-1', 2, 1));
    const twice = { contract_version: 'v1' as const, record_type: 'usage_event' as const, harness: 'claude_code', session_id: 'session-1',
      session_key: 'claude_code:session:session-1', provider: 'anthropic', model: 'claude-sonnet', input_tokens: 10 };
    ingestUsageRecords([
      { ...twice, event_id: 'cc:msg:session-1:message-1', timestamp_ms: T0, output_tokens: 1 },
      { ...twice, event_id: 'cc:req:request-1', timestamp_ms: T0 + 1, output_tokens: 2 },
    ], { gbrainHome: join(ROOT, 'healed') });
    expect(l.turns().turns).toBe(2);
    l.load(file);
    expect(l.turns()).toEqual({ turns: 1, input: 10, output: 2 });
  });
});

test('a session the list shows is looked up alone', () => {
  const opts = { gbrainHome: join(ROOT, 'listed') };
  for (const [session_key, session_id, harness] of [['rose', 'bud', 'sample'], ['sail', 'rose', 'sample'], ['mast', 'rose', 'other']] as const) {
    const common = { contract_version: 'v1' as const, harness, session_key, session_id, timestamp_ms: T0 };
    ingestUsageRecords([
      { ...common, record_type: 'usage_event', event_id: session_key, provider: 'local', model: 'sample', input_tokens: 4, output_tokens: 3 },
      { ...common, record_type: 'tool_event', event_id: `tool-${session_key}`, tool_name: session_key, success: true, duration_ms: 2 },
    ], opts);
  }
  expect(querySessions(opts).sessions).toHaveLength(3);
  for (const o of [opts, { ...opts, harness: 'sample' }]) {
    const rose = querySessionDetail('rose', o).session!;
    expect([rose.turnCount, rose.inputTokens, rose.toolUsage.map((t) => t.toolName)]).toEqual([1, 4, ['rose']]);
    expect(querySessionTimeSeries('rose', o).series.points).toHaveLength(1);
  }
  // A name the list doesn't show, in that harness or at all, is still read as a raw id.
  expect(querySessionDetail('bud', opts).session?.sessionKey).toBe('rose');
  expect(querySessionDetail('rose', { ...opts, harness: 'other' }).session?.sessionKey).toBe('mast');
  expect(querySessionDetail('gone', opts).session).toBeNull();
});
