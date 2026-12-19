/**
 * The memory-verbs usage sidecar rotates at 10 MB: `logVerbUsage` renames `usage.jsonl` to `usage.jsonl.1` and starts a
 * new file. The readers read the new file only, so right after a rotation `gbrain protocol stats`, doctor's
 * memory_verbs_usage ("N verb calls in 30d") and memory_writeback's `remember_over_mcp_7d` counted almost nothing, and
 * the first verb call (the install-to-first-call figure) moved to the rotation. The window now reads the rotated file
 * too. The rotation is the real writer's, on a sidecar filled past the limit. Synthetic data only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a day window over the verb usage log counts the calls the sidecar still holds, across a rotation.
 *  - Regression: a reader of the current file alone.
 *  - Why existing coverage misses it: the usage-log tests write a few lines, never 10 MB.
 *  - Seam: __setUsageLogPathForTests (the module's own test seam) points the sidecar at a temp dir.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setUsageLogPathForTests, earliestVerbUsageTs, logVerbUsage, readVerbUsage } from '../src/core/verbs/usage-log.ts';
import { buildMemoryVerbsCheck } from '../src/commands/doctor/checks/verbs-reflex.ts';

const DAY = 86_400_000;
const OLD_CALLS = 60_000;

describe('verb usage readers count the calls before the last rotation', () => {
  let dir: string;
  let current: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-verb-usage-'));
    current = join(dir, 'usage.jsonl');
    __setUsageLogPathForTests(current);
  });
  afterEach(() => {
    __setUsageLogPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });
  afterAll(() => __setUsageLogPathForTests(null));

  /** Calls from 20 days ago to 3 days ago, enough to pass the 10 MB rotation size. */
  const fillPastRotation = () => {
    const start = Date.now() - 20 * DAY;
    const step = (17 * DAY) / OLD_CALLS;
    const lines: string[] = [];
    for (let i = 0; i < OLD_CALLS; i++) {
      lines.push(JSON.stringify({
        ts: new Date(start + i * step).toISOString(), brain_id: '/srv/brain-example/.gbrain', verb: i % 2 ? 'recall' : 'remember',
        surface: 'verbs', remote: true, ok: true, latency_ms: 12, source_id: 'default', ...(i % 2 ? {} : { remember_status: 'inserted' }),
      }));
    }
    writeFileSync(current, lines.join('\n') + '\n');
    expect(statSync(current).size).toBeGreaterThan(10 * 1024 * 1024);
    return new Date(start).toISOString();
  };
  /** One call through the real writer, which rotates the full sidecar first; it is fire-and-forget, so wait for it. */
  const callAndRotate = async () => {
    logVerbUsage({ verb: 'entity', surface: 'verbs', remote: true, ok: true, latency_ms: 5, source_id: 'default' });
    for (let i = 0; i < 200 && !(existsSync(join(dir, 'usage.jsonl.1')) && existsSync(current) && readFileSync(current, 'utf8').includes('"entity"')); i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    expect(existsSync(join(dir, 'usage.jsonl.1'))).toBe(true);
    expect(readFileSync(current, 'utf8').trim().split('\n')).toHaveLength(1);
  };

  test('after a rotation the 30-day window, the doctor line and the first call still see the rotated calls', async () => {
    const first = fillPastRotation();
    await callAndRotate();

    expect(await readVerbUsage({ days: 30 })).toHaveLength(OLD_CALLS + 1);
    expect((await buildMemoryVerbsCheck()).message).toStartWith(`${OLD_CALLS + 1} verb calls in 30d (`);
    expect(await earliestVerbUsageTs()).toBe(first);
    // The day window still applies across both files: nothing older than 3 days is in the last 2.
    expect((await readVerbUsage({ days: 2 })).map(e => e.verb)).toEqual(['entity']);
  }, 60_000);

  test('without a rotated file the reader is unchanged', async () => {
    writeFileSync(current, JSON.stringify({ ts: new Date().toISOString(), brain_id: '/srv/brain-example/.gbrain', verb: 'recall', surface: 'verbs', remote: false, ok: true, latency_ms: 3, source_id: 'default' }) + '\n');
    expect((await readVerbUsage({ days: 30 })).map(e => e.verb)).toEqual(['recall']);
    expect((await buildMemoryVerbsCheck()).message).toStartWith('1 verb calls in 30d (recall:1)');
  });
});
