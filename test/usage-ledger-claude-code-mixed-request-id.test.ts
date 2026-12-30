import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importClaudeCodeUsage } from '../src/core/usage-ledger/index.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-usage-cc-mixed-'));
afterAll(() => {
  try {
    rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows SQLite WAL handle cleanup can briefly hold temp directory locks.
  }
});

function chunk(requestId: string | undefined, outputTokens: number, i: number, messageId = 'message-1'): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'session-1',
    requestId,
    timestamp: 1700000000000 + i,
    message: { id: messageId, model: 'claude-sonnet', usage: { input_tokens: 10, output_tokens: outputTokens } },
  });
}

function importLines(name: string, lines: string[]) {
  const home = join(ROOT, name);
  mkdirSync(home, { recursive: true });
  const transcript = join(home, 'transcript.jsonl');
  writeFileSync(transcript, lines.join('\n'));
  return importClaudeCodeUsage(transcript, { gbrainHome: home }).import.usage_events;
}

describe('Claude Code import collapses chunks of one message with partial requestId', () => {
  test('chunk without requestId followed by chunk with requestId collapses to one event', () => {
    expect(importLines('first-bare', [chunk(undefined, 1, 0), chunk('request-1', 2, 1)])).toEqual({
      inserted: 1,
      deduplicated: 0,
    });
  });

  test('chunk with requestId followed by chunk without requestId collapses to one event', () => {
    expect(importLines('first-keyed', [chunk('request-1', 1, 0), chunk(undefined, 2, 1)])).toEqual({
      inserted: 1,
      deduplicated: 0,
    });
  });

  test('control: fully keyed chunks collapse and distinct messages stay separate', () => {
    expect(importLines('all-keyed', [chunk('request-1', 1, 0), chunk('request-1', 2, 1)])).toEqual({
      inserted: 1,
      deduplicated: 0,
    });
    expect(importLines('two-messages', [chunk(undefined, 1, 0), chunk('request-2', 2, 1, 'message-2')])).toEqual({
      inserted: 2,
      deduplicated: 0,
    });
  });
});
