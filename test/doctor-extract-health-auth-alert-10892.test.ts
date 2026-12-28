/**
 * #10892 (part 1): an active provider_auth extraction outage (repeated provider_auth halts
 * with zero completed rounds in the recent window) escalates extract_health to fail (P0) so
 * `gbrain doctor --alert` pages, while ordinary halt-rate warnings and recovered/historical
 * outages stay non-paging warn.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PAGE_CHECK_LEVELS, PAGE_CHECK_NAMES } from '../src/core/doctor-categories.ts';
import { HYGIENE_CHECK_NAMES, P0_CHECK_NAMES } from '../src/core/doctor-priority.ts';
import { classifyRunStop, upsertExtractRollup } from '../src/core/extract/rollup-writer.ts';
import { computeExtractHealthCheck } from '../src/commands/doctor/checks/extraction-sync.ts';
import { buildChecks, computeDoctorReport } from '../src/commands/doctor.ts';
import { alertRanChecks, alertRunArgs } from '../src/commands/doctor/alert.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const backends = testBackends();

describe('#10892 extract_health P0 priority and alert classification', () => {
  test('extract_health is P0 and pages only on fail (never on ordinary warn)', () => {
    expect(P0_CHECK_NAMES.has('extract_health')).toBe(true);
    expect(HYGIENE_CHECK_NAMES.has('extract_health')).toBe(false);
    expect(PAGE_CHECK_NAMES.has('extract_health')).toBe(true);
    expect(PAGE_CHECK_LEVELS.get('extract_health')).toBe('fail');
  });
});

for (const kind of backends) {
  describe(`#10892 active provider_auth outage paging (${kind})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      if (kind === 'pglite') {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        close = pg.close;
      }
    }, 120_000);

    afterAll(async () => {
      if (kind === 'pglite') await engine.disconnect();
      await close?.();
    });

    const clearRollup = () => engine.executeRaw('DELETE FROM extract_rollup_7d');
    const runAlert = async () => {
      const checks = await buildChecks(engine, alertRunArgs(['--alert', '--json']));
      return computeDoctorReport(checks, { alertRan: alertRanChecks(checks, 'standard') });
    };

    test('repeated recent provider_auth halts with zero completed rounds fail and page doctor --alert; recovery drops to non-paging warn', async () => {
      await clearRollup();
      for (let i = 0; i < 3; i++) {
        await upsertExtractRollup(engine, { kind: 'extract_atoms', source_id: 'default', ...classifyRunStop({ error: 'provider_auth' }) });
      }
      const failing = await computeExtractHealthCheck(engine);
      expect(failing.status).toBe('fail');
      expect(failing.details?.code).toBe('extract_provider_auth_outage');
      expect(failing.fix?.argv).toEqual(['gbrain', 'models', 'doctor', '--json']);

      const alertReport = await runAlert();
      expect(alertReport.alert?.level).toBe('act');
      expect(alertReport.alert?.items.some(i => i.check === 'extract_health' && i.code === 'extract_provider_auth_outage')).toBe(true);

      await upsertExtractRollup(engine, { kind: 'extract_atoms', source_id: 'default', ...classifyRunStop({ error: false }) });
      const recovered = await computeExtractHealthCheck(engine);
      expect(recovered.status).toBe('warn');
      const postRecoveryAlert = await runAlert();
      expect(postRecoveryAlert.alert?.items.some(i => i.check === 'extract_health')).toBe(false);
    }, 60_000);

    test('non-auth halt spikes, single transient provider_auth halt, and 4-day-old provider_auth halts stay non-paging warn', async () => {
      await clearRollup();
      for (let i = 0; i < 5; i++) {
        await upsertExtractRollup(engine, { kind: 'extract_atoms', source_id: 'default', ...classifyRunStop({ error: 'item_error' }) });
      }
      expect((await computeExtractHealthCheck(engine)).status).toBe('warn');
      expect((await runAlert()).alert?.items.some(i => i.check === 'extract_health')).toBe(false);

      await clearRollup();
      await upsertExtractRollup(engine, { kind: 'extract_atoms', source_id: 'default', ...classifyRunStop({ error: 'provider_auth' }) });
      expect((await computeExtractHealthCheck(engine)).status).toBe('warn');

      await clearRollup();
      await engine.executeRaw(
        `INSERT INTO extract_rollup_7d (kind, source_id, day, cost_usd, halt_count, eval_fail_count, eval_pass_count, round_completed_count, expected_limit_count, rollup_write_failures, halt_reasons, updated_at)
         VALUES ('extract_atoms', 'default', (now() AT TIME ZONE 'UTC')::date - 4, 0, 10, 0, 0, 0, 0, 0, '{"provider_auth": 10}'::jsonb, now())`,
      );
      expect((await computeExtractHealthCheck(engine)).status).toBe('warn');
      expect((await runAlert()).alert?.items.some(i => i.check === 'extract_health')).toBe(false);

      // Healthy budget/deadline-capped runs (expected_limit_count > 0) prove provider auth works
      // and must prevent false P0 extract_provider_auth_outage paging.
      await clearRollup();
      await engine.executeRaw(
        `INSERT INTO extract_rollup_7d (kind, source_id, day, cost_usd, halt_count, eval_fail_count, eval_pass_count, round_completed_count, expected_limit_count, rollup_write_failures, halt_reasons, updated_at)
         VALUES ('extract_atoms', 'default', (now() AT TIME ZONE 'UTC')::date, 0.25, 2, 0, 0, 0, 3, 0, '{"provider_auth": 2}'::jsonb, now())`,
      );
      const cappedCheck = await computeExtractHealthCheck(engine);
      expect(cappedCheck.status).toBe('warn');
      expect((cappedCheck.details as { code?: string })?.code).not.toBe('extract_provider_auth_outage');
      expect((await runAlert()).alert?.items.some(i => i.check === 'extract_health')).toBe(false);
    }, 60_000);
  });
}
