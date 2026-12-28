/**
 * Regression test for #12236 on PGLite:
 *  1) Shared session-TimeZone matrix (UTC, America/Los_Angeles, Asia/Tokyo, America/Havana)
 *  2) Real host TZ subprocesses (TZ=America/Los_Angeles and TZ=Asia/Tokyo) where PGLite
 *     inherits the host timezone as Etc/GMT+8 / Etc/GMT-9.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerBareDateUtcSuite } from './helpers/bare-date-utc-scenarios.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine?.disconnect();
}, 60_000);

registerBareDateUtcSuite('pglite', () => engine);

describe('pglite host TZ inheritance (#12236)', () => {
  const probeScript = `
    import { PGLiteEngine } from './src/core/pglite-engine.ts';
    import { entityTimeline } from './src/core/entity-views.ts';
    const engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    try {
      const [{ tz }] = await engine.executeRaw("SELECT current_setting('TimeZone') AS tz");
      await engine.putPage('people/host-tz-example', {
        type: 'person',
        title: 'Host TZ Example',
        compiled_truth: 'Host TZ Example works in operations.',
      });
      for (const [ts, text] of [
        ['2026-06-17T00:00:00Z', 'day D-1'],
        ['2026-06-18T00:00:00Z', 'day D midnight'],
        ['2026-06-18T22:30:00Z', 'day D evening'],
        ['2026-06-19T00:00:00Z', 'day D+1 midnight'],
      ]) {
        await engine.executeRaw(
          \`INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
           VALUES ('default', 'people/host-tz-example', $1, 'fact', 'test', 'world', 1, $2::timestamptz)\`,
          [text, ts],
        );
      }
      const tl = await entityTimeline(engine, 'people/host-tz-example', {
        sourceIds: ['default'],
        worldOnlyFacts: false,
        excludePrivate: false,
        after: '2026-06-18',
        before: '2026-06-18',
      });

      const putAt = async (slug, ts) => {
        await engine.putPage(slug, { type: 'meeting', title: slug, compiled_truth: slug });
        await engine.addTag(slug, 'host-tz-tag');
        await engine.executeRaw('UPDATE pages SET updated_at = $1::timestamptz WHERE slug = $2', [ts, slug]);
      };
      for (let d = 2; d <= 15; d++) {
        const dd = String(d).padStart(2, '0');
        await putAt('meetings/b-' + dd + '-a', '2026-12-' + dd + 'T01:30:00Z');
        await putAt('meetings/b-' + dd + '-b', '2026-12-' + dd + 'T23:15:00Z');
      }
      for (let i = 0; i < 3; i++) await putAt('meetings/prev-' + i, '2026-12-15T20:00:00Z');
      for (const [i, ts] of [
        '2026-12-16T00:30:00Z',
        '2026-12-16T03:00:00Z',
        '2026-12-16T06:00:00Z',
        '2026-12-16T12:00:00Z',
        '2026-12-16T18:00:00Z',
      ].entries()) {
        await putAt('meetings/t-' + i, ts);
      }
      const anomalies = await engine.findAnomalies({ since: '2026-12-16', lookback_days: 14, sigma: 1.0 });
      const tagRow = anomalies.find((r) => r.cohort_kind === 'tag' && r.cohort_value === 'host-tz-tag');
      console.log(JSON.stringify({
        tz,
        facts: tl.events.filter((e) => e.kind === 'fact').map((e) => e.text),
        anomalyCount: tagRow?.count ?? null,
        anomalyMean: tagRow ? Number(tagRow.baseline_mean.toFixed(6)) : null,
      }));
    } finally {
      await engine.disconnect();
    }
  `;

  for (const hostTz of ['America/Los_Angeles', 'Asia/Tokyo']) {
    test(`real host TZ=${hostTz} parses bare dates in UTC`, async () => {
      const childEnv: Record<string, string | undefined> = { ...process.env, TZ: hostTz };
      delete childEnv.PGTZ;
      const proc = Bun.spawn([process.execPath, '-e', probeScript], {
        cwd: process.cwd(),
        env: childEnv,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode, stderr).toBe(0);
      const lastLine = stdout.trim().split('\n').pop()!;
      const parsed = JSON.parse(lastLine) as {
        tz: string;
        facts: string[];
        anomalyCount: number | null;
        anomalyMean: number | null;
      };
      expect(parsed.tz).not.toBe('UTC');
      expect(parsed.facts).toEqual(['day D midnight', 'day D evening']);
      expect(parsed.anomalyCount).toBe(5);
      expect(parsed.anomalyMean).toBe(Number((31 / 14).toFixed(6)));
    }, 120_000);
  }
});
