/**
 * Regression test for #12077: `gbrain notices` missing/invalid argument paths
 * emit a structured JSON usage error envelope under `--json` while preserving
 * explicit help, human output, and valid JSON subcommands.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = join(import.meta.dir, '..');

let tmpHome: string;

function runNotices(args: string[]) {
  return spawnSync('bun', ['run', 'src/cli.ts', 'notices', ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, GBRAIN_HOME: tmpHome, NODE_ENV: 'production' },
    encoding: 'utf8',
  });
}

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-notices-usage-test-'));
});

afterEach(() => {
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('gbrain notices --json usage errors (#12077)', () => {
  const invalidJsonCases: Array<{ label: string; args: string[]; messageMatch: RegExp }> = [
    { label: 'missing subcommand', args: ['--json'], messageMatch: /missing notices subcommand/i },
    { label: 'missing week1 action', args: ['week1', '--json'], messageMatch: /missing week1 action/i },
    { label: 'unknown week1 action', args: ['week1', 'other', '--json'], messageMatch: /unknown week1 action: other/i },
    { label: 'missing mute code', args: ['mute', '--json'], messageMatch: /missing notice code for 'mute'/i },
    { label: 'unknown mute code', args: ['mute', 'bogus_code', '--json'], messageMatch: /unknown notice code: bogus_code/i },
    { label: 'missing unmute code', args: ['unmute', '--json'], messageMatch: /missing notice code for 'unmute'/i },
    { label: 'unknown unmute code', args: ['unmute', 'bogus_code', '--json'], messageMatch: /unknown notice code: bogus_code/i },
    { label: 'unknown subcommand', args: ['bogus', '--json'], messageMatch: /unknown notices subcommand: bogus/i },
  ];

  for (const { label, args, messageMatch } of invalidJsonCases) {
    test(`${label} (${args.join(' ')}) returns structured invalid_params JSON envelope and exits 2`, () => {
      const res = runNotices(args);
      expect(res.status).toBe(2);
      const doc = JSON.parse(res.stdout);
      expect(doc.error).toBe('invalid_params');
      expect(doc.code).toBe('invalid_params');
      expect(doc.suggestion).toBe('Run: gbrain notices --help');
      expect(doc.class).toBe('caller');
      expect(doc.retryable).toBe(false);
      expect(doc.contract_version).toBe(1);
      expect(doc.message).toMatch(messageMatch);
      expect(res.stderr).toContain('Error [invalid_params]:');
      expect(res.stderr).toContain('Fix: Run: gbrain notices --help');
    });
  }

  test('explicit --help and -h still print help and exit 0 (with or without --json)', () => {
    for (const args of [['--help'], ['-h'], ['--help', '--json'], ['mute', '--help']]) {
      const res = runNotices(args);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('Usage:');
      expect(res.stdout).toContain('gbrain notices <mute|unmute> <code> [--json]');
    }
  });

  test('human (non-JSON) usage errors keep existing stdout/stderr and exit 2', () => {
    const missing = runNotices([]);
    expect(missing.status).toBe(2);
    expect(missing.stdout).toContain('Usage:');

    const badWeek1 = runNotices(['week1', 'other']);
    expect(badWeek1.status).toBe(2);
    expect(badWeek1.stdout).toBe('');
    expect(badWeek1.stderr).toContain('Unknown week1 action.');

    const badMute = runNotices(['mute']);
    expect(badMute.status).toBe(2);
    expect(badMute.stdout).toBe('');
    expect(badMute.stderr).toContain('Unknown notice or subcommand.');

    const badSub = runNotices(['bogus']);
    expect(badSub.status).toBe(2);
    expect(badSub.stdout).toBe('');
    expect(badSub.stderr).toContain('Unknown notice or subcommand.');
  });

  test('valid notices list, mute, and unmute --json paths still succeed', () => {
    const list1 = runNotices(['list', '--json']);
    expect(list1.status).toBe(0);
    const list1Doc = JSON.parse(list1.stdout);
    expect(Array.isArray(list1Doc.muted)).toBe(true);
    expect(Array.isArray(list1Doc.muteable)).toBe(true);
    expect(list1Doc.muted).toEqual([]);

    const muted = runNotices(['mute', 'week1_discovery', '--json']);
    expect(muted.status).toBe(0);
    const mutedDoc = JSON.parse(muted.stdout);
    expect(mutedDoc.code).toBe('week1_discovery');
    expect(mutedDoc.muted).toBe(true);
    expect(mutedDoc.muted_codes).toContain('week1_discovery');

    const unmuted = runNotices(['unmute', 'week1_discovery', '--json']);
    expect(unmuted.status).toBe(0);
    const unmutedDoc = JSON.parse(unmuted.stdout);
    expect(unmutedDoc.code).toBe('week1_discovery');
    expect(unmutedDoc.muted).toBe(false);
    expect(unmutedDoc.muted_codes).not.toContain('week1_discovery');
  });
});
