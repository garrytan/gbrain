/** The Sync freshness gate compares two commits measured on the same machine, so a slower processor alone never fails it (#7338). */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareCell, type Measurement } from '../../scripts/bench/sync-freshness-lib.ts';

const REPO = join(import.meta.dir, '..', '..');
const p50s = (...values: Array<number | null>): Measurement[] => values.map(p50_ms => ({ p50_ms, counted: [], warmup_ms: null, ...(p50_ms === null ? { reason: 'a counted rep never became visible' } : {}) }));

describe('compareCell', () => {
  test('a slower machine slows both commits and passes; the same slowdown of one commit fails', () => {
    expect(compareCell(p50s(456, 401, 430), p50s(420, 410, 440), 1.25)).toMatchObject({ p50_ms: 430, baseline_ms: 420, pass: true });
    const slower = compareCell(p50s(456, 401, 430), p50s(302, 300, 310), 1.25);
    expect(slower).toMatchObject({ p50_ms: 430, baseline_ms: 302, ratio: 1.424, pass: false });
    expect(slower.reason).toContain("1.424 times the baseline commit's 302 ms (limit 1.25)");
  });
  test('the limit itself passes and anything above it fails', () => {
    expect(compareCell(p50s(500), p50s(400), 1.25).pass).toBe(true);
    expect(compareCell(p50s(500.1), p50s(400), 1.25).pass).toBe(false);
  });
  test('one slow measurement of three does not decide; a rep that never became visible does, on either commit', () => {
    expect(compareCell(p50s(400, 900, 410), p50s(400, 405, 410), 1.25).pass).toBe(true);
    expect(compareCell(p50s(400, null, 410), p50s(400, 405, 410), 1.25)).toMatchObject({ pass: false, reason: 'this commit: a counted rep never became visible' });
    expect(compareCell(p50s(400, 405, 410), p50s(400, null, 410), 1.25)).toMatchObject({ pass: false, reason: 'baseline commit: a counted rep never became visible' });
    expect(compareCell(p50s(400), [], 1.25).pass).toBe(false);
  });
});

test('the gate names the baseline commit and refuses to run without a checkout of exactly that commit', () => {
  const { commit } = JSON.parse(readFileSync(join(REPO, 'scripts/bench/sync-freshness-baseline.json'), 'utf8'));
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
  for (const args of [[], ['--baseline-dir', REPO]]) {
    const r = spawnSync(process.execPath, [join(REPO, 'scripts/bench/sync-freshness-gate.ts'), ...args], { cwd: REPO, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`git worktree add --detach DIR ${commit}`);
  }
});
