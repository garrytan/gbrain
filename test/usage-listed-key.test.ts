import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ingestUsageRecords,
  querySessionDetail,
  querySessions,
  querySessionTimeSeries,
} from '../src/core/usage-ledger/index.ts';

test('listed session key takes precedence over a matching raw session_id', () => {
  const gbrainHome = mkdtempSync(join(tmpdir(), 'ledger-key-'));
  const opts = { gbrainHome };
  try {
    for (const [session_key, session_id] of [
      ['rose', 'bud'],
      ['sail', 'rose'],
    ] as const) {
      const common = {
        contract_version: 'v1' as const,
        harness: 'sample',
        session_key,
        session_id,
        timestamp_ms: Date.now(),
      };
      ingestUsageRecords(
        [
          {
            ...common,
            record_type: 'usage_event',
            event_id: session_key,
            provider: 'local',
            model: 'sample',
            input_tokens: 4,
            output_tokens: 3,
          },
          {
            ...common,
            record_type: 'tool_event',
            event_id: 'tool-' + session_key,
            tool_name: session_key,
            success: true,
            duration_ms: 2,
          },
        ],
        opts,
      );
    }
    expect(querySessions(opts).sessions).toHaveLength(2);
    expect(querySessionDetail('bud', opts).session?.turnCount).toBe(1);
    for (const options of [opts, { ...opts, harness: 'sample' }]) {
      const detail = querySessionDetail('rose', options).session;
      expect(detail?.turnCount).toBe(1);
      expect(detail?.toolUsage.map(t => t.toolName)).toEqual(['rose']);
      expect(querySessionTimeSeries('rose', options).series.points).toHaveLength(1);
    }
  } finally {
    try {
      rmSync(gbrainHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows SQLite WAL handle cleanup can briefly hold locks on the temp dir.
    }
  }
});
