/**
 * `gbrain skillpack pack` promises a deterministic tarball: same content, same
 * SHA-256 "regardless of time-of-day or OS". The permission bits of each file
 * went into the archive as the checkout left them, so the same pack checked
 * out under umask 022 (0644 files) and under umask 002 (0664 files, the default
 * on many Linux desktops) packed to different SHA-256s.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';

import { extractTarball, packTarball } from '../src/core/skillpack/tarball.ts';

const SKIP_NO_GNU = (() => {
  const r = spawnSync('tar', ['--version'], { encoding: 'utf-8' });
  return r.status !== 0 || !r.stdout.includes('GNU');
})();

const root = mkdtempSync(join(tmpdir(), 'tarball-modes-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** One pack checkout with the modes a given umask leaves (files, dirs) and one executable script. */
function checkout(parent: string, fileMode: number, dirMode: number, execMode: number): string {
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

describe('packTarball — permission bits', () => {
  test.skipIf(SKIP_NO_GNU)('the same content packs to the same SHA-256 under umask 022 and 002', () => {
    const a = packTarball({ sourceDir: checkout('umask-022', 0o644, 0o755, 0o755), outPath: join(root, 'a.tgz') });
    const b = packTarball({ sourceDir: checkout('umask-002', 0o664, 0o775, 0o775), outPath: join(root, 'b.tgz') });
    expect(b.sha256).toBe(a.sha256);
  });

  test.skipIf(SKIP_NO_GNU)('an executable script stays executable after extract', () => {
    const packed = packTarball({ sourceDir: checkout('exec', 0o664, 0o775, 0o775), outPath: join(root, 'exec.tgz') });
    const dest = join(root, 'exec-out');
    extractTarball({ tgzPath: packed.outPath, destDir: dest });
    expect(statSync(join(dest, 'demo-pack', 'skills/demo/scripts/run.sh')).mode & 0o111).not.toBe(0);
    expect(statSync(join(dest, 'demo-pack', 'skills/demo/SKILL.md')).mode & 0o111).toBe(0);
  });
});
