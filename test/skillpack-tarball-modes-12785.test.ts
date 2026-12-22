/**
 * #12785: packTarball must pass --mode=u=rwX,go=rX to GNU tar so identical pack trees
 * checked out under umask 022 vs 002 produce the exact same tarball SHA-256 while
 * preserving executable bits on scripts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { extractTarball, packTarball } from '../src/core/skillpack/tarball.ts';

const SKIP_NO_GNU = !['gtar', '/opt/homebrew/opt/gnu-tar/libexec/gnubin/tar', '/usr/local/opt/gnu-tar/libexec/gnubin/tar', 'tar'].some((bin) => {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf-8' });
  return r.status === 0 && (r.stdout || '').includes('GNU');
});

const root = mkdtempSync(join(tmpdir(), 'tarball-modes-12785-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeCheckout(parent: string, fileMode: number, dirMode: number, execMode: number): string {
  const src = join(root, parent, 'demo-pack');
  mkdirSync(join(src, 'skills', 'demo', 'scripts'), { recursive: true });
  writeFileSync(join(src, 'skillpack.json'), JSON.stringify({ name: 'demo-pack', version: '0.1.0' }, null, 2));
  writeFileSync(join(src, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n\nDemo.\n');
  writeFileSync(join(src, 'skills', 'demo', 'scripts', 'run.sh'), '#!/bin/sh\necho demo\n');
  for (const f of ['skillpack.json', 'skills/demo/SKILL.md']) chmodSync(join(src, f), fileMode);
  chmodSync(join(src, 'skills/demo/scripts/run.sh'), execMode);
  for (const d of ['', 'skills', 'skills/demo', 'skills/demo/scripts']) chmodSync(join(src, d), dirMode);
  return src;
}

describe('packTarball permission normalization (#12785)', () => {
  test.skipIf(SKIP_NO_GNU)('identical trees under umask 022 and 002 yield identical tarball SHA-256', () => {
    const a = packTarball({ sourceDir: makeCheckout('umask-022', 0o644, 0o755, 0o755), outPath: join(root, 'a.tgz') });
    const b = packTarball({ sourceDir: makeCheckout('umask-002', 0o664, 0o775, 0o775), outPath: join(root, 'b.tgz') });
    expect(b.sha256).toBe(a.sha256);
  });

  test.skipIf(SKIP_NO_GNU)('preserves executable bit on scripts while keeping plain files non-executable', () => {
    const packed = packTarball({ sourceDir: makeCheckout('exec', 0o664, 0o775, 0o775), outPath: join(root, 'exec.tgz') });
    const dest = join(root, 'exec-out');
    extractTarball({ tgzPath: packed.outPath, destDir: dest });
    expect(statSync(join(dest, 'demo-pack', 'skills/demo/scripts/run.sh')).mode & 0o111).not.toBe(0);
    expect(statSync(join(dest, 'demo-pack', 'skills/demo/SKILL.md')).mode & 0o111).toBe(0);
  });

  test.skipIf(SKIP_NO_GNU)('strips setgid/sticky bits on directories so bind-mount checkouts match normal checkouts', () => {
    const normal = packTarball({ sourceDir: makeCheckout('normal-dir', 0o644, 0o755, 0o755), outPath: join(root, 'normal.tgz') });
    const setgidDir = makeCheckout('setgid-dir', 0o664, 0o2775, 0o775);
    const setgid = packTarball({ sourceDir: setgidDir, outPath: join(root, 'setgid.tgz') });
    expect(setgid.sha256).toBe(normal.sha256);
  });
});
