/**
 * The local audit logs (`~/.gbrain/audit/<feature>-<isoyear>-W<ww>.jsonl`) file each event under the ISO week of its own
 * timestamp, but `readRecent(days)` read only two files, this week's and the week before, whatever `days` was. A longer
 * window lost every older event: `gbrain search stats --days 30` (and the admin `search_stats` op, up to 365 days)
 * reported `graph_signals.failures_count` for the last one or two weeks only, and "0 (fail-open events in window)" when
 * the failures were three weeks old. The reader now reads every week file the window touches.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: readRecent(days) returns every logged event inside the window, however many weeks it spans.
 *  - Regression: a reader that opens a fixed set of week files.
 *  - Why existing coverage misses it: the audit tests read windows of seven days or less.
 *  - Seam: GBRAIN_AUDIT_DIR (the existing test redirect); events are written through the writer itself.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { createAuditWriter } from '../src/core/audit/audit-writer.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readGraphSignalsStats } from '../src/core/search/telemetry.ts';

const DAY = 86_400_000;
const NOW = new Date('2026-12-17T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();

describe('audit readRecent covers its whole window', () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-audit-window-')); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  test('events 1 to 40 days old come back for every window that holds them', async () => {
    await withEnv({ GBRAIN_AUDIT_DIR: dir }, async () => {
      const writer = createAuditWriter<{ ts: string; age: number }>({ featureName: 'audit-window-test' });
      for (const age of [1, 10, 20, 28, 40]) writer.log({ age, ts: daysAgo(age) });
      expect(readdirSync(dir).filter(f => f.startsWith('audit-window-test-')).length).toBe(5);
      const ages = (days: number) => writer.readRecent(days, NOW).map(e => e.age).sort((a, b) => a - b);
      expect(ages(7)).toEqual([1]);
      expect(ages(14)).toEqual([1, 10]);
      expect(ages(30)).toEqual([1, 10, 20, 28]);
      expect(ages(365)).toEqual([1, 10, 20, 28, 40]);
      expect(ages(0.5)).toEqual([]);
    });
  });

  test('search stats over 30 days counts graph-signal failures older than two weeks', async () => {
    await withEnv({ GBRAIN_AUDIT_DIR: dir }, async () => {
      // The same writer graph-signals.ts logs its fail-open events with.
      const failures = createAuditWriter<{ ts: string; error_summary: string; top_k_size: number }>({ featureName: 'graph-signals-failures' });
      failures.log({ ts: new Date(Date.now() - 3 * DAY).toISOString(), error_summary: 'timeout reading neighbors', top_k_size: 10 });
      failures.log({ ts: new Date(Date.now() - 20 * DAY).toISOString(), error_summary: 'ECONNRESET during graph signals', top_k_size: 10 });
      const engine = new PGLiteEngine();
      await engine.connect({});
      try {
        await engine.initSchema();
        const stats = await readGraphSignalsStats(engine, 30);
        expect(stats.failures_count).toBe(2);
        expect(stats.failures_by_reason).toEqual({ timeout: 1, ECONNRESET: 1 });
        expect((await readGraphSignalsStats(engine, 7)).failures_count).toBe(1);
      } finally {
        await engine.disconnect();
      }
    });
  }, 60_000);
});
