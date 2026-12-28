/**
 * Regression tests for #10948: progressive_batch_audit_health must report warn
 * with health: 'unknown' when the audit directory or a week file exists and
 * cannot be read, while preserving readable events and keeping a readable empty
 * or absent audit directory ok.
 *
 * 1. Protects: createAuditWriter.readRecentChecked and progressive_batch_audit_health
 *    distinguish unreadable audit paths/files from absent files.
 * 2. Fails when: filesystem read errors are silently treated as "no events".
 * 3. Real seams: createAuditWriter directly and the real doctor CLI subprocess.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuditWriter } from '../src/core/audit/audit-writer.ts';
import { computeProgressiveBatchAuditFilename } from '../src/core/progressive-batch/audit.ts';
import { withEnv } from './helpers/with-env.ts';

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

function runDoctorAuditCheck(auditDir: string): DoctorCheck {
  const result = spawnSync(
    process.execPath,
    ['src/cli.ts', 'doctor', '--only', 'progressive_batch_audit_health', '--no-migrate', '--json'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 120_000,
      env: {
        ...process.env,
        HOME: home,
        GBRAIN_HOME: join(home, '.gbrain'),
        GBRAIN_AUDIT_DIR: auditDir,
      },
    },
  );
  if (result.error) throw result.error;
  const line = (result.stdout ?? '').split('\n').filter((l) => l.trim().startsWith('{')).pop();
  if (!line) throw new Error(`no JSON envelope: ${(result.stderr ?? '').slice(0, 500)}`);
  const check = (JSON.parse(line).checks as DoctorCheck[]).find((c) => c.name === 'progressive_batch_audit_health');
  if (!check) throw new Error('progressive_batch_audit_health missing from doctor output');
  return check;
}

describe('createAuditWriter.readRecentChecked (#10948)', () => {
  test('distinguishes absent dir from non-directory, dangling symlink dir, and unreadable week files', async () => {
    const writer = createAuditWriter<{ ts: string; label: string }>({
      featureName: 'test-feature',
      errorLabel: 'test-feature',
    });
    const now = new Date('2026-12-09T12:00:00.000Z');

    const absent = await withEnv({ GBRAIN_AUDIT_DIR: join(home, 'does-not-exist') }, () => writer.readRecentChecked(7, now));
    expect(absent).toEqual({ events: [], unreadable: [] });

    const notDir = join(home, 'unit-file');
    writeFileSync(notDir, 'x');
    const fileRes = await withEnv({ GBRAIN_AUDIT_DIR: notDir }, () => writer.readRecentChecked(7, now));
    expect(fileRes).toEqual({ events: [], unreadable: ['audit directory: not a directory'] });

    const danglingDir = join(home, 'unit-dangling-dir');
    symlinkSync(join(home, 'missing-dir-target'), danglingDir);
    const danglingDirRes = await withEnv({ GBRAIN_AUDIT_DIR: danglingDir }, () => writer.readRecentChecked(7, now));
    expect(danglingDirRes).toEqual({ events: [], unreadable: ['audit directory: ENOENT'] });

    const partialDir = join(home, 'unit-partial');
    mkdirSync(partialDir, { recursive: true });
    const curFile = writer.computeFilename(now);
    const prevFile = writer.computeFilename(new Date(now.getTime() - 7 * 86_400_000));
    writeFileSync(join(partialDir, curFile), JSON.stringify({ ts: now.toISOString(), label: 'ok' }) + '\n');
    mkdirSync(join(partialDir, prevFile));
    const partialRes = await withEnv({ GBRAIN_AUDIT_DIR: partialDir }, () => writer.readRecentChecked(7, now));
    expect(partialRes.events).toEqual([{ ts: now.toISOString(), label: 'ok' }]);
    expect(partialRes.unreadable).toEqual([`${prevFile}: EISDIR`]);
  });

  test('reads known week files inside a traverse-only directory without directory-listing permission', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const writer = createAuditWriter<{ ts: string; label: string }>({
      featureName: 'test-traverse',
      errorLabel: 'test-traverse',
    });
    const now = new Date('2026-12-09T12:00:00.000Z');
    const dir = join(home, 'unit-traverse-only');
    mkdirSync(dir, { recursive: true });
    const curFile = writer.computeFilename(now);
    writeFileSync(join(dir, curFile), JSON.stringify({ ts: now.toISOString(), label: 'visible' }) + '\n');
    chmodSync(dir, 0o111);
    try {
      const checked = await withEnv({ GBRAIN_AUDIT_DIR: dir }, () => writer.readRecentChecked(7, now));
      expect(checked).toEqual({ events: [{ ts: now.toISOString(), label: 'visible' }], unreadable: [] });
      const plain = await withEnv({ GBRAIN_AUDIT_DIR: dir }, () => writer.readRecent(7, now));
      expect(plain).toEqual([{ ts: now.toISOString(), label: 'visible' }]);
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});

describe('progressive_batch_audit_health CLI (#10948)', () => {
  test('audit path pointing to a regular file reports warn with health unknown', () => {
    const notADir = join(home, 'cli-audit-file');
    writeFileSync(notADir, '');
    const check = runDoctorAuditCheck(notADir);
    expect(check.status).toBe('warn');
    expect(check.details?.health).toBe('unknown');
    expect(check.details?.exact).toBe(false);
    expect(check.message).toContain('Could not read the progressive-batch audit');
    expect(check.details?.unreadable).toEqual(['audit directory: not a directory']);
  }, 150_000);

  test('one unreadable week file keeps readable week events and abort breakdown', () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = computeProgressiveBatchAuditFilename(new Date());
      const dir = join(home, `cli-partial-${attempt}`);
      mkdirSync(dir, { recursive: true });
      const now = new Date();
      const event = {
        ts: now.toISOString(),
        schema_version: 1,
        operation_id: 'op-1',
        label: 'example',
        stage: 'trial',
        items_in_stage: 10,
        items_processed_cumulative: 10,
        total_items: 100,
        verdict: 'abort_data_quality',
        abort_reason: 'data_quality_sample_failed',
        error_rate: 0,
        cost_running_usd: 0,
        cost_projected_full_usd: 0,
        stage_ms: 1,
      };
      writeFileSync(join(dir, computeProgressiveBatchAuditFilename(now)), JSON.stringify(event) + '\n');
      const prevWeek = computeProgressiveBatchAuditFilename(new Date(now.getTime() - 7 * 86_400_000));
      mkdirSync(join(dir, prevWeek));
      const check = runDoctorAuditCheck(dir);
      if (computeProgressiveBatchAuditFilename(new Date()) !== before && attempt === 0) continue;
      expect(check.status).toBe('warn');
      expect(check.details?.health).toBe('unknown');
      expect(check.details?.unreadable).toEqual([`${prevWeek}: EISDIR`]);
      expect(check.details?.events_read).toBe(1);
      expect(check.details?.aborts_read).toBe(1);
      expect(check.details?.abort_breakdown).toBe('data_quality_sample_failed=1');
      return;
    }
  }, 300_000);

  test('dangling symlink week file is reported unreadable rather than absent', () => {
    const dir = join(home, 'cli-dangling-week');
    mkdirSync(dir, { recursive: true });
    const week = computeProgressiveBatchAuditFilename(new Date());
    symlinkSync(join(home, 'missing-week-target.jsonl'), join(dir, week));
    const check = runDoctorAuditCheck(dir);
    expect(check.status).toBe('warn');
    expect(check.details?.health).toBe('unknown');
    expect(check.details?.unreadable).toEqual([`${week}: ENOENT`]);
  }, 150_000);

  test('readable empty audit directory remains ok', () => {
    const dir = join(home, 'cli-empty-dir');
    mkdirSync(dir, { recursive: true });
    const check = runDoctorAuditCheck(dir);
    expect(check.status).toBe('ok');
    expect(check.message).toBe('No progressive-batch operations in the last 7 days');
  }, 150_000);
});
