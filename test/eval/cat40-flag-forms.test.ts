/**
 * The model ladder reads every value flag as `--name value` or `--name=value`, the two forms its strict flag check
 * accepts. Before this, its own flag() read only the spaced form, so `--out=<dir>` wrote to the default directory,
 * `--world=<file>` ran the default world and `--step=<step>` skipped the confirmation-ledger guard. particle-1 needs a
 * granted paid window on every world, and the window unit is a budget flag, so a resume under a new window is the same
 * experiment. Keyless: provider keys are blanked by the test preload and every run here stops before a provider call.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateHardWorld } from '../../eval/generators/model-ladder-hard.ts';
import { experimentFlags, flag, main } from '../../eval/runner/cat40-model-ladder.ts';

const dir = mkdtempSync(join(tmpdir(), 'cat40-flag-forms-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('cat40 ladder flag forms', () => {
  test('flag() reads both forms, the = form first, and keeps an empty = value', () => {
    expect(flag(['--out', 'a'], '--out')).toBe('a');
    expect(flag(['--out=a'], '--out')).toBe('a');
    expect(flag(['--out=a=b'], '--out')).toBe('a=b');
    expect(flag(['--paid-window='], '--paid-window')).toBe('');
    expect(flag(['--outdir=x'], '--out')).toBeUndefined();
    expect(flag(['--scripted'], '--out')).toBeUndefined();
  });

  test('--paid-window is a budget flag: a resume under a new window unit is the same experiment', () => {
    expect(experimentFlags(['--models', 'particle-1', '--paid-window', 'u1'])).toEqual({ '--models': 'particle-1' });
    expect(experimentFlags(['--models', 'particle-1', '--paid-window=u2'])).toEqual({ '--models': 'particle-1' });
  });

  test('--out=<dir> sets the output directory', async () => {
    const out = join(dir, 'eq-out');
    expect(existsSync(out)).toBe(false);
    await main(['--scripted', '--arms', 'oracle', '--tasks', 'A01', `--out=${out}`, '--preflight']);
    expect(existsSync(out)).toBe(true);
  }, 60_000);

  test('--world=<file> reads that world: a Hard world refuses particle-1 by its own rule, not the v1 default\'s', async () => {
    const file = join(dir, 'hard-world.json');
    writeFileSync(file, JSON.stringify(generateHardWorld(20261127)));
    await expect(main([`--world=${file}`, '--models', 'particle-1', '--judge', 'claude-opus-5-5', '--arms', 'fs', `--out=${join(dir, 'hard')}`, '--paid-window=u1', '--preflight'])).rejects.toThrow('particle-1 does not run on Hard worlds');
  }, 60_000);

  test('--step=<step> is read: on a v1 world it is refused as a Hard-only flag instead of silently dropped', async () => {
    await expect(main(['--scripted', '--arms', 'oracle', '--step=confirm-1', `--out=${join(dir, 'step')}`, '--preflight'])).rejects.toThrow('--step applies to Hard worlds only');
  }, 60_000);

  test('particle-1 on a v1 world needs a granted paid window, in either form', async () => {
    const base = ['--models', 'particle-1', '--judge', 'claude-opus-5-5', '--arms', 'oracle', '--tasks', 'A01', `--out=${join(dir, 'v1')}`, '--preflight'];
    await expect(main(base)).rejects.toThrow('particle-1 runs only inside a granted paid window');
    for (const unit of ['--paid-window=$PAID_WINDOW', '--paid-window=']) await expect(main([...base, unit])).rejects.toThrow('granted paid window');
    for (const window of [['--paid-window=u1'], ['--paid-window', 'u1']]) {
      const err = await main([...base, ...window]).then(() => null, e => e as Error);
      expect(err?.message ?? '').not.toContain('granted paid window');
    }
  }, 60_000);
});
