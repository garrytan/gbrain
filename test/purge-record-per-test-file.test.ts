/**
 * 1. Protects: test files that share one process and one scratch home do not share a purge record, so a purge in one
 *    file never makes the next file's brain look like a restored copy that lacks it (`purge_replay_required`).
 * 2. Fails when: gbrain-home-preload.ts stops clearing the record between files, or clears one outside the temp directory.
 * 3. Real seams: a real `bun test` process over two files with the real preload, and the real record paths.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { purgeMirrorPath, PURGE_LAST_FILE } from '../src/core/belief/purge-record.ts';

const PRELOAD = resolve(import.meta.dir, 'helpers', 'gbrain-home-preload.ts');

function run(temp: 'inside' | 'outside'): { code: number; left: boolean[] } {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-purge-record-files-'));
  try {
    const home = join(dir, 'home'), brainHome = join(home, '.gbrain');
    const files = [purgeMirrorPath(brainHome), join(brainHome, PURGE_LAST_FILE)];
    mkdirSync(brainHome, { recursive: true });
    mkdirSync(join(dir, 'tmp'));
    const list = JSON.stringify(files);
    writeFileSync(join(dir, 'a.test.ts'), `import { test } from 'bun:test'; import { writeFileSync } from 'node:fs'; test('writes', () => { for (const f of ${list}) writeFileSync(f, 'x'); });`);
    writeFileSync(join(dir, 'b.test.ts'), `import { expect, test } from 'bun:test'; import { existsSync } from 'node:fs'; test('starts without it', () => { expect(${list}.map(f => existsSync(f))).toEqual([false, false]); });`);
    const ran = Bun.spawnSync([process.execPath, 'test', '--preload', PRELOAD, './a.test.ts', './b.test.ts'], { cwd: dir, env: { ...process.env, GBRAIN_HOME: home, TMPDIR: temp === 'inside' ? dir : join(dir, 'tmp') }, stdout: 'pipe', stderr: 'pipe' });
    return { code: ran.exitCode, left: files.map(f => existsSync(f)) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a test file starts without the purge record of the file before it', () => {
  expect(run('inside').code).toBe(0);
});

test('a purge record outside the temp directory is left alone', () => {
  expect(run('outside')).toEqual({ code: 1, left: [true, true] });
});
