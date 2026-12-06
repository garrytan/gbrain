/**
 * #10948: progressive_batch_audit_health reported ok ("No progressive-batch
 * operations in the last 7 days") when the audit directory could not be read,
 * because the audit reader treated every failed read like an absent file.
 *
 * Runs the real CLI in a subprocess with an isolated HOME. An unreadable audit
 * path (GBRAIN_AUDIT_DIR pointing at a regular file), or one unreadable week
 * file beside a readable one, must report warn with health unknown; a readable empty
 * audit directory must still report ok.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeProgressiveBatchAuditFilename } from '../src/core/progressive-batch/audit.ts';

interface DoctorCheck {
  name: string;
  status: string;
  message: string;
  details?: Record<string, unknown>;
}

let home = '';

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-10948-'));
});

afterAll(() => {
  if (home) rmSync(home, { recursive: true, force: true });
});

function runCheck(auditDir: string): DoctorCheck {
  const result = spawnSync(
    process.execPath,
    ['src/cli.ts', 'doctor', '--only', 'progressive_batch_audit_health', '--no-migrate', '--json'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, HOME: home, GBRAIN_HOME: join(home, '.gbrain'), GBRAIN_AUDIT_DIR: auditDir },
    },
  );
  if (result.error) throw result.error;
  const line = (result.stdout ?? '').split('\n').filter((l) => l.trim().startsWith('{')).pop();
  if (!line) throw new Error(`no JSON envelope: ${(result.stderr ?? '').slice(0, 500)}`);
  const check = (JSON.parse(line).checks as DoctorCheck[]).find((c) => c.name === 'progressive_batch_audit_health');
  if (!check) throw new Error('progressive_batch_audit_health missing from doctor output');
  return check;
}

describe('progressive_batch_audit_health (#10948)', () => {
  test('an unreadable audit path is health unknown, not ok', () => {
    const notADir = join(home, 'audit-is-a-file');
    writeFileSync(notADir, '');
    const check = runCheck(notADir);
    expect(check.status).toBe('warn');
    expect(check.details?.health).toBe('unknown');
    expect(check.message).toContain('Could not read the progressive-batch audit');
    expect(check.details?.unreadable).toEqual(['audit directory: not a directory']);
  }, 150000);

  test('one unreadable week keeps the readable week and its aborts', () => {
    // The CLI reads its own clock; if the ISO week rolls over during the run, set up and run again.
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = computeProgressiveBatchAuditFilename(new Date());
      const check = partialWeekRun(join(home, `audit-partial-${attempt}`));
      if (computeProgressiveBatchAuditFilename(new Date()) !== before && attempt === 0) continue;
      expect(check.status).toBe('warn');
      expect(check.details?.health).toBe('unknown');
      expect(check.details?.unreadable).toEqual([`${check.previousWeek}: EISDIR`]);
      expect(check.details?.events_read).toBe(1);
      expect(check.details?.abort_breakdown).toBe('data_quality_sample_failed=1');
      return;
    }
  }, 300000);

  test('a week file that is a link to nothing is unreadable, not absent', () => {
    const dir = join(home, 'audit-dangling');
    mkdirSync(dir, { recursive: true });
    const week = computeProgressiveBatchAuditFilename(new Date());
    symlinkSync(join(home, 'no-such-target.jsonl'), join(dir, week));
    const check = runCheck(dir);
    expect(check.status).toBe('warn');
    expect(check.details?.unreadable).toEqual([`${week}: ENOENT`]);
  }, 150000);

  function partialWeekRun(dir: string): DoctorCheck & { previousWeek: string } {
    mkdirSync(dir, { recursive: true });
    const now = new Date();
    const event = {
      ts: now.toISOString(), schema_version: 1, operation_id: 'op-1', label: 'example', stage: 'trial',
      items_in_stage: 10, items_processed_cumulative: 10, total_items: 100, verdict: 'abort_data_quality',
      abort_reason: 'data_quality_sample_failed', error_rate: 0, cost_running_usd: 0, cost_projected_full_usd: 0, stage_ms: 1,
    };
    writeFileSync(join(dir, computeProgressiveBatchAuditFilename(now)), JSON.stringify(event) + '\n');
    // The previous week's file name is a directory, so reading it fails with EISDIR.
    const previousWeek = computeProgressiveBatchAuditFilename(new Date(now.getTime() - 7 * 86400000));
    mkdirSync(join(dir, previousWeek));
    return { ...runCheck(dir), previousWeek };
  }

  test('a readable empty audit directory still reports ok', () => {
    const emptyDir = join(home, 'audit-empty');
    mkdirSync(emptyDir, { recursive: true });
    const check = runCheck(emptyDir);
    expect(check.status).toBe('ok');
    expect(check.message).toBe('No progressive-batch operations in the last 7 days');
  }, 150000);
});
