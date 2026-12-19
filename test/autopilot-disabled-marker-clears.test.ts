/**
 * The generated wrapper's self-disable guard writes `autopilot-disabled` after
 * three consecutive runs without the repo, and `autopilot --status` reports
 * DISABLED with exit 2 while the marker exists. On the linux-cron target the
 * job is never taken out of rotation: cron runs the wrapper every five minutes,
 * and once the repo is back the wrapper starts the daemon again. The marker
 * must not outlive that. Runs the real generated wrapper with bash; the gbrain
 * it execs is a stub that records its arguments.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { withEnv } from './helpers/with-env.ts';
import { writeWrapperScript, autopilotDisabledMarkerPath } from '../src/commands/autopilot.ts';

let root: string;
let home: string;
let repo: string;
let bin: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'autopilot-marker-'));
  home = join(root, 'home');
  repo = join(root, 'notes');
  bin = join(root, 'bin');
  mkdirSync(home); mkdirSync(repo); mkdirSync(bin);
  writeFileSync(join(bin, 'gbrain'), `#!/bin/sh\necho "$@" >> '${join(root, 'gbrain-ran')}'\n`, { mode: 0o755 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the linux-cron wrapper and the disabled marker', () => {
  test('a run that finds the repo again clears the marker left by its absence', async () => {
    await withEnv({ HOME: home, GBRAIN_HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}` }, async () => {
      const wrapper = writeWrapperScript(repo, 'linux-cron');
      const marker = autopilotDisabledMarkerPath();
      const cron = () => spawnSync('bash', [wrapper], { env: { ...process.env }, encoding: 'utf-8' });

      rmSync(repo, { recursive: true });
      for (let i = 0; i < 3; i++) expect(cron().status).toBe(0);
      expect(readFileSync(marker, 'utf-8')).toContain('repo path gone');
      expect(existsSync(join(root, 'gbrain-ran'))).toBe(false);

      mkdirSync(repo);
      expect(cron().status).toBe(0);
      expect(readFileSync(join(root, 'gbrain-ran'), 'utf-8')).toContain(`autopilot --repo ${repo}`);
      expect(existsSync(marker)).toBe(false);
    });
  });

  test('two misses still write no marker, and a third still does', async () => {
    await withEnv({ HOME: home, GBRAIN_HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}` }, async () => {
      const wrapper = writeWrapperScript(repo, 'linux-cron');
      const marker = autopilotDisabledMarkerPath();
      rmSync(repo, { recursive: true });
      spawnSync('bash', [wrapper], { env: { ...process.env } });
      spawnSync('bash', [wrapper], { env: { ...process.env } });
      expect(existsSync(marker)).toBe(false);
      spawnSync('bash', [wrapper], { env: { ...process.env } });
      expect(existsSync(marker)).toBe(true);
    });
  });
});
