/**
 * The Live Context block states the local hour with its UTC offset. The offset was the local hour minus the UTC hour,
 * folded into -12..+12, so a zone ahead of UTC by more than 12 hours came out on the other side of the date line
 * (Auckland in summer, UTC+13, read UTC-11:00) and a zone with a half-hour or 45-minute offset was rounded to a whole
 * hour that changed at the half hour (Kolkata, UTC+05:30, read UTC+06:00 then UTC+05:00 within one local hour).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the Time line names the zone's real offset, and stays byte-identical within a local hour (#9998).
 *  - Regression: an offset derived from the hours alone, which drops the minutes and the date.
 *  - Why existing coverage misses it: context-engine-clock-9998 checks one whole-hour zone west of UTC.
 *  - Seam: none; the clock is set with setSystemTime and the zone comes from the workspace heartbeat file.
 */
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';

const dirs: string[] = [];

function workspace(timezone: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-utc-offset-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'memory'), { recursive: true });
  writeFileSync(join(dir, 'memory', 'heartbeat-state.json'), JSON.stringify({
    userAwake: true,
    currentLocation: { city: 'Example City', timezone, source: 'user-confirmed' },
  }));
  return dir;
}

async function timeLineAt(timezone: string, iso: string): Promise<string> {
  setSystemTime(new Date(iso));
  const result = await createGBrainContextEngine({ workspaceDir: workspace(timezone) })
    .assemble({ sessionId: 'utc-offset', messages: [], tokenBudget: 100_000 });
  const line = (result.systemPromptAddition ?? '').split('\n').find(l => l.startsWith('- **Time:**'));
  expect(line).toBeDefined();
  return line!;
}

describe('Live Context UTC offset', () => {
  afterEach(() => {
    setSystemTime();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('zones more than 12 hours ahead of UTC keep their side of the date line', async () => {
    expect(await timeLineAt('Pacific/Auckland', '2026-12-17T21:30:00Z'))
      .toBe('- **Time:** 2026-12-18, between 10:00 and 10:59 UTC+13:00 (Pacific/Auckland)');
    expect(await timeLineAt('Pacific/Auckland', '2026-12-17T01:30:00Z'))
      .toBe('- **Time:** 2026-12-17, between 14:00 and 14:59 UTC+13:00 (Pacific/Auckland)');
    expect(await timeLineAt('Pacific/Tongatapu', '2026-12-17T21:30:00Z'))
      .toBe('- **Time:** 2026-12-18, between 10:00 and 10:59 UTC+13:00 (Pacific/Tongatapu)');
    expect(await timeLineAt('Pacific/Kiritimati', '2026-12-17T21:30:00Z'))
      .toBe('- **Time:** 2026-12-18, between 11:00 and 11:59 UTC+14:00 (Pacific/Kiritimati)');
  });

  test('half-hour and 45-minute offsets keep their minutes', async () => {
    expect(await timeLineAt('Asia/Kolkata', '2026-12-17T04:45:00Z'))
      .toBe('- **Time:** 2026-12-17, between 10:00 and 10:59 UTC+05:30 (Asia/Kolkata)');
    expect(await timeLineAt('Asia/Kathmandu', '2026-12-17T04:20:00Z'))
      .toBe('- **Time:** 2026-12-17, between 10:00 and 10:59 UTC+05:45 (Asia/Kathmandu)');
    expect(await timeLineAt('America/St_Johns', '2026-12-17T14:45:00Z'))
      .toBe('- **Time:** 2026-12-17, between 11:00 and 11:59 UTC-03:30 (America/St_Johns)');
    expect(await timeLineAt('Australia/Adelaide', '2026-12-17T03:45:00Z'))
      .toBe('- **Time:** 2026-12-17, between 14:00 and 14:59 UTC+10:30 (Australia/Adelaide)');
  });

  test('a half-hour zone gives one block for the whole local hour (#9998)', async () => {
    const lines = [];
    for (const iso of ['2026-12-17T04:30:00Z', '2026-12-17T04:59:59Z', '2026-12-17T05:00:00Z', '2026-12-17T05:29:59Z']) {
      lines.push(await timeLineAt('Asia/Kolkata', iso));
    }
    expect(new Set(lines).size).toBe(1);
    expect(lines[0]).toBe('- **Time:** 2026-12-17, between 10:00 and 10:59 UTC+05:30 (Asia/Kolkata)');
  });

  test('whole-hour zones on both sides of UTC are unchanged', async () => {
    expect(await timeLineAt('America/Los_Angeles', '2026-12-17T08:30:00Z'))
      .toBe('- **Time:** 2026-12-17, between 00:00 and 00:59 UTC-08:00 (America/Los_Angeles)');
    expect(await timeLineAt('Asia/Tokyo', '2026-12-16T15:30:00Z'))
      .toBe('- **Time:** 2026-12-17, between 00:00 and 00:59 UTC+09:00 (Asia/Tokyo)');
    expect(await timeLineAt('Pacific/Pago_Pago', '2026-12-17T10:30:00Z'))
      .toBe('- **Time:** 2026-12-16, between 23:00 and 23:59 UTC-11:00 (Pacific/Pago_Pago)');
    expect(await timeLineAt('UTC', '2026-12-17T00:30:00Z'))
      .toBe('- **Time:** 2026-12-17, between 00:00 and 00:59 UTC+00:00 (UTC)');
  });
});
