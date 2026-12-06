/**
 * #7145 at report time: a check that says ok while its own details say its scan
 * stopped early (capped / partial / incomplete) is reported as warn with health
 * unknown, so a check whose bound branch is missing cannot report clear
 * (the shape of #10826 and #11055).
 */
import { describe, expect, test } from 'bun:test';
import { computeDoctorReport, type Check } from '../src/commands/doctor.ts';
import { boundedOkAsUnknown } from '../src/commands/doctor/bounded-unknown.ts';
import { infoCheck } from '../src/commands/doctor/check-fix.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { accessPagesReadByNobodyEntry } from '../src/commands/doctor/checks/access-pages-read-by-nobody.ts';

const okWith = (details: Record<string, unknown>): Check => ({ name: 'x', status: 'ok', message: 'No pairs found.', details });

describe('boundedOkAsUnknown', () => {
  test('an ok check whose details say the scan stopped early becomes warn, health unknown', () => {
    for (const [details, bound] of [[{ capped: true }, 'capped'], [{ partial: true }, 'partial'], [{ complete: false }, 'complete'], [{ capped: true, bound: 'rows' }, 'rows']] as const) {
      const c = boundedOkAsUnknown(okWith({ scanned: 200, ...details }));
      expect(c.status).toBe('warn');
      expect(c.details).toMatchObject({ scanned: 200, ...details, health: 'unknown', reason: 'bound', bound, exact: false });
      expect(c.message).toContain('No pairs found.');
      expect(c.message).toContain('unknown');
    }
  });

  test('an info check that stopped early loses its info severity, readiness and ok-state fix', () => {
    const c = boundedOkAsUnknown(infoCheck('x', 'Nothing found within the budget.', 'ok', { argv: ['gbrain', 'x'] } as never, { partial: true }));
    expect(c.status).toBe('warn');
    expect(c.severity).toBeUndefined();
    expect(c.readiness_state).toBeUndefined();
    expect(c.fix).toBeUndefined();
  });

  test('a complete scan, a non-ok check and an estimate are unchanged', () => {
    for (const c of [
      okWith({ scanned: 12, capped: false, pairs: [] }),
      okWith({ partial: false, complete: true }),
      okWith({ sampled: 40, exact: false }),
      { name: 'x', status: 'ok', message: 'fine' } as Check,
      { name: 'x', status: 'warn', message: 'found 3', details: { capped: true } } as Check,
    ]) expect(boundedOkAsUnknown(c)).toBe(c);
  });
});

describe('computeDoctorReport applies it to every check', () => {
  test('a capped ok no longer makes the report healthy (scored like any bound unknown: a warning)', () => {
    const report = computeDoctorReport([
      { name: 'connection', status: 'ok', message: 'Connected' },
      { name: 'person_title_duplicates', status: 'ok', message: 'No pairs (200 examined).', details: { scanned: 200, capped: true, pairs: [] } },
    ]);
    expect(report.status).toBe('warnings');
    expect(report.health_score).toBeLessThan(100);
    const check = report.checks.find(c => c.name === 'person_title_duplicates')!;
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({ health: 'unknown', reason: 'bound', bound: 'capped' });
  });

  test('a report of complete scans is unchanged', () => {
    const report = computeDoctorReport([
      { name: 'connection', status: 'ok', message: 'Connected' },
      { name: 'person_title_duplicates', status: 'ok', message: 'No pairs (12 examined).', details: { scanned: 12, capped: false, pairs: [] } },
    ]);
    expect(report.status).toBe('healthy');
    expect(report.health_score).toBe(100);
  });

  test('a real check that ran out of time (access_pages_read_by_nobody, partial: true) is not reported healthy', async () => {
    const timeout = () => Promise.reject(new Error('canceling statement due to statement timeout'));
    const engine = new Proxy({ kind: 'pglite' }, { get: (t: Record<string, unknown>, k: string) => (k in t ? t[k] : timeout) });
    const checks = await accessPagesReadByNobodyEntry.run({ engine } as unknown as DoctorContext) as Check[];
    expect(checks[0]).toMatchObject({ status: 'ok', details: { partial: true } });
    const report = computeDoctorReport([{ name: 'connection', status: 'ok', message: 'Connected' }, ...checks]);
    expect(report.status).toBe('warnings');
    expect(report.checks.find(c => c.name === 'access_pages_read_by_nobody')).toMatchObject({ status: 'warn', details: { health: 'unknown', bound: 'partial' } });
  });
});
