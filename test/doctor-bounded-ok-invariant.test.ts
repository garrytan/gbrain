/**
 * Regression tests for the report-time bounded-ok invariant (#7145):
 * an ok check whose top-level details report an early stop (capped: true,
 * partial: true, or complete: false) must never make a doctor report look healthy.
 *
 * 1. Protects: boundedOkAsUnknown and computeDoctorReport downgrade bounded ok checks
 *    to warn with boundUnknownDetails (health: unknown, reason: bound, exact: false),
 *    dropping ok-only severity, readiness_state, and fix.
 * 2. Fails when: a bounded ok check passes through computeDoctorReport as status 'ok'.
 * 3. Real seams: boundedOkAsUnknown, computeDoctorReport, and accessPagesReadByNobodyEntry.
 */
import { describe, expect, test } from 'bun:test';
import { computeDoctorReport, type Check } from '../src/commands/doctor.ts';
import { boundedOkAsUnknown } from '../src/commands/doctor/bounded-unknown.ts';
import { infoCheck } from '../src/commands/doctor/check-fix.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { accessPagesReadByNobodyEntry } from '../src/commands/doctor/checks/access-pages-read-by-nobody.ts';

const okWith = (details: Record<string, unknown>): Check => ({
  name: 'sample_check',
  status: 'ok',
  message: 'No issues found.',
  details,
});

describe('boundedOkAsUnknown', () => {
  test('converts ok checks with capped/partial/incomplete top-level details into warn/unknown', () => {
    const cases = [
      [{ capped: true }, 'capped'],
      [{ partial: true }, 'partial'],
      [{ complete: false }, 'complete'],
      [{ capped: true, bound: 'rows' }, 'rows'],
    ] as const;
    for (const [details, expectedBound] of cases) {
      const result = boundedOkAsUnknown(okWith({ scanned: 200, ...details }));
      expect(result.status).toBe('warn');
      expect(result.details).toMatchObject({
        scanned: 200,
        ...details,
        health: 'unknown',
        reason: 'bound',
        bound: expectedBound,
        exact: false,
      });
      expect(result.message).toContain('No issues found.');
      expect(result.message).toContain('unknown');
    }
  });

  test('strips ok-only severity, readiness_state, and fix from bounded info checks', () => {
    const check = infoCheck(
      'sample_check',
      'Nothing found within the budget.',
      'ok',
      { argv: ['gbrain', 'sample'] } as never,
      { partial: true },
    );
    const converted = boundedOkAsUnknown(check);
    expect(converted.status).toBe('warn');
    expect(converted.severity).toBeUndefined();
    expect(converted.readiness_state).toBeUndefined();
    expect(converted.fix).toBeUndefined();
  });

  test('leaves complete scans, non-ok checks, and sample-estimate ok checks untouched', () => {
    const unchanged: Check[] = [
      okWith({ scanned: 12, capped: false }),
      okWith({ partial: false, complete: true }),
      okWith({ sampled: 40, exact: false }),
      { name: 'sample_check', status: 'ok', message: 'All good.' },
      { name: 'sample_check', status: 'warn', message: 'Found 3.', details: { capped: true } },
    ];
    for (const check of unchanged) {
      expect(boundedOkAsUnknown(check)).toBe(check);
    }
  });
});

describe('computeDoctorReport enforces boundedOkAsUnknown', () => {
  test('a capped ok check shifts report status to warnings and deducts health_score', () => {
    const report = computeDoctorReport([
      { name: 'connection', status: 'ok', message: 'Connected' },
      {
        name: 'person_title_duplicates',
        status: 'ok',
        message: 'No pairs (200 examined).',
        details: { scanned: 200, capped: true, pairs: [] },
      },
    ]);
    expect(report.status).toBe('warnings');
    expect(report.health_score).toBeLessThan(100);
    const check = report.checks.find((c) => c.name === 'person_title_duplicates')!;
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({ health: 'unknown', reason: 'bound', bound: 'capped', exact: false });
    expect(check.fix_unavailable_reason).toBe('unstructured');
  });

  test('complete scans keep report healthy at score 100', () => {
    const report = computeDoctorReport([
      { name: 'connection', status: 'ok', message: 'Connected' },
      {
        name: 'person_title_duplicates',
        status: 'ok',
        message: 'No pairs (12 examined).',
        details: { scanned: 12, capped: false, pairs: [] },
      },
    ]);
    expect(report.status).toBe('healthy');
    expect(report.health_score).toBe(100);
  });

  test('access_pages_read_by_nobody statement timeout (partial: true) is reported warn/unknown in computeDoctorReport', async () => {
    const timeout = () => Promise.reject(new Error('canceling statement due to statement timeout'));
    const engine = new Proxy(
      { kind: 'pglite' },
      { get: (target: Record<string, unknown>, key: string) => (key in target ? target[key] : timeout) },
    );
    const checks = await accessPagesReadByNobodyEntry.run({ engine } as unknown as DoctorContext) as Check[];
    expect(checks[0]).toMatchObject({ status: 'ok', details: { partial: true } });
    const report = computeDoctorReport([
      { name: 'connection', status: 'ok', message: 'Connected' },
      ...checks,
    ]);
    expect(report.status).toBe('warnings');
    expect(report.checks.find((c) => c.name === 'access_pages_read_by_nobody')).toMatchObject({
      status: 'warn',
      details: { health: 'unknown', reason: 'bound', bound: 'partial', exact: false },
    });
  });
});
