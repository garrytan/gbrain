import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  importClaudeCodeUsage, ingestUsageRecords, querySessionDetail, querySummary,
  type ImportClaudeCodeOptions, type UsageEventRecord,
} from '../src/core/usage-ledger/index.ts';

const nowMs = Date.parse('2026-12-08T01:00:00Z');
const sessionId = 'example-session';
const model = 'claude-opus-5-5';
let gbrainHome: string;
beforeEach(() => { gbrainHome = mkdtempSync(join(tmpdir(), 'gbrain-cc-notice-')); });
afterEach(() => rmSync(gbrainHome, { recursive: true, force: true }));

function turn(id: string, model: string, usage = {}) {
  return JSON.stringify({
    type: 'assistant', sessionId, timestamp: nowMs,
    message: { id, role: 'assistant', model, usage: {
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage,
    } },
  });
}

function replay(lines: string[], window: Pick<ImportClaudeCodeOptions, 'sinceMs' | 'untilMs'> = {}) {
  const file = join(gbrainHome, 'session.jsonl');
  writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return importClaudeCodeUsage(file, { gbrainHome, format: 'jsonl', nowMs, ...window }).import;
}

function summary() {
  return querySummary({ gbrainHome, harness: 'claude_code', days: 30, timeZone: 'UTC', nowMs }).summary;
}

test('an API notice leaves the priced turn and its session cost intact', () => {
  const call = turn('call', model, { cache_creation_input_tokens: 100_000 });
  replay([call, turn('error', '<synthetic>')]);
  const { totals, daily, harnesses, clients, agentDistribution } = summary();
  for (const row of [totals, ...daily, ...harnesses, ...clients, ...agentDistribution]) {
    expect(row).toMatchObject({ costUsd: 0.5, turnCount: 1, unknownCostEvents: 0 });
  }
  expect(querySessionDetail(sessionId, { gbrainHome, harness: 'claude_code' }).session)
    .toMatchObject({ costUsd: 0.5, turnCount: 1, hasUnknownPricing: false });
});

test('unpriced model calls and token-bearing synthetic entries still report unknown spend', () => {
  replay([turn('unpriced', 'example-model'), turn('measured', '<synthetic>', { cache_read_input_tokens: 3 })]);
  expect(summary().totals).toMatchObject({ costUsd: null, turnCount: 2, unknownCostEvents: 2, totalTokens: 3 });
});

test('replay repairs stored notices only in the imported session and time window', () => {
  function legacyNotice(id: string, sid: string, ts: number): UsageEventRecord {
    return {
      contract_version: 'v1', record_type: 'usage_event', event_id: `cc:msg:${sid}:${id}`,
      harness: 'claude_code', session_id: sid, timestamp_ms: ts, model: '<synthetic>',
      input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
    };
  }
  ingestUsageRecords([
    legacyNotice('error', sessionId, nowMs), legacyNotice('prior', sessionId, nowMs - 1),
    legacyNotice('other', 'other-session', nowMs),
  ], { gbrainHome, nowMs });
  const notice = turn('error', '<synthetic>');
  replay([notice], { sinceMs: nowMs, untilMs: nowMs });
  expect(summary().totals).toMatchObject({ turnCount: 2, unknownCostEvents: 2 });
  const call = turn('call', model, { output_tokens: 1000 });
  replay([notice, call]);
  expect(replay([notice, call]).usage_events).toEqual({ inserted: 0, deduplicated: 1 });
  expect(summary().totals).toMatchObject({ turnCount: 2, unknownCostEvents: 1, knownCostUsd: 0.02 });
});
