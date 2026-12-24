/**
 * #13540: serve's own log could stop serve. A rotation that failed (disk full, or a folder the service user can't
 * write to) or a line the disk refused threw out of console.error, and the process exited; so did every restart.
 *
 * 1. Protects: a failed write loses that line only; a failed rotation keeps writing to the same file, is noted once,
 *    is tried again after another max-bytes, and costs no older copy.
 * 2. Fails when: a log call throws, a rotation is lost for good, or a copy is lost to a rotation that failed.
 * 3. Existing coverage: serve-log-7246.test.ts (rotation and dedupe when the disk works).
 * 4. Real seams: real files, a folder without write permission, /dev/full, and a spawned process whose stderr is a file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ServeLogFile } from '../src/core/serve-log.ts';

const dirs: string[] = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'serve-log-13540-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) { chmodSync(dir, 0o755); rmSync(dir, { recursive: true, force: true }); } });
const line = (i: number) => `line ${String(i).padStart(3, '0')} ${'x'.repeat(90)}`;
const policy = { maxBytes: 1_000, maxFiles: 1, dedupeWindowMs: 0 };

describe('the serve log never stops serve (#13540)', () => {
  test('a rotation that fails keeps every line in the same file, says so once and is tried again', () => {
    const path = join(scratch(), 'serve.err');
    mkdirSync(`${path}.1`);
    const fd = openSync(path, 'a');
    try {
      const log = new ServeLogFile(fd, path, policy);
      for (let i = 0; i < 40; i++) log.write(`${line(i)}\n`);
      const written = readFileSync(path, 'utf8').trimEnd().split('\n');
      const notes = written.filter((l) => l.startsWith('[gbrain serve-log] could not rotate '));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain('still writing to it');
      expect(written.filter((l) => !l.startsWith('['))).toEqual(Array.from({ length: 40 }, (_, i) => line(i)));
      expect(existsSync(`${path}.rotating`)).toBe(false);

      rmSync(`${path}.1`, { recursive: true });
      for (let i = 40; i < 60; i++) log.write(`${line(i)}\n`);
      expect(statSync(`${path}.1`).isFile()).toBe(true);
      expect(statSync(path).size).toBeLessThanOrEqual(1_000);
      expect(readFileSync(path, 'utf8')).toContain(line(59));
    } finally { closeSync(fd); }
  });

  test.skipIf(process.getuid?.() === 0)('a folder serve cannot write to costs no older copy', () => {
    const dir = scratch(), path = join(dir, 'serve.err');
    writeFileSync(`${path}.1`, 'older\n');
    writeFileSync(`${path}.2`, 'oldest\n');
    const fd = openSync(path, 'a');
    chmodSync(dir, 0o555);
    try {
      const log = new ServeLogFile(fd, path, { ...policy, maxFiles: 2 });
      for (let i = 0; i < 40; i++) log.write(`${line(i)}\n`);
    } finally { closeSync(fd); }
    expect(readdirSync(dir).sort()).toEqual(['serve.err', 'serve.err.1', 'serve.err.2']);
    expect([readFileSync(`${path}.1`, 'utf8'), readFileSync(`${path}.2`, 'utf8')]).toEqual(['older\n', 'oldest\n']);
    expect(readFileSync(path, 'utf8')).toContain(line(39));
  });

  test.skipIf(process.platform !== 'linux')('a line the disk refuses is lost without an error', () => {
    const fd = openSync('/dev/full', 'a');
    try {
      for (const path of [null, '/dev/full']) expect(() => new ServeLogFile(fd, path, policy).write('a line\n')).not.toThrow();
    } finally { closeSync(fd); }
  });

  test('a process that starts on a full log it cannot rotate keeps running', async () => {
    const dir = scratch(), path = join(dir, 'serve.err'), script = join(dir, 'child.ts');
    writeFileSync(path, `${line(0)}\n`.repeat(20));
    mkdirSync(`${path}.1`);
    writeFileSync(script, [
      `import { installServeLogSink } from ${JSON.stringify(resolve('src/core/serve-log.ts'))};`,
      'installServeLogSink({ http: false });',
      "console.error('Starting GBrain MCP server');",
      "setTimeout(() => { console.error('still serving'); console.log('done'); }, 20);",
    ].join('\n'));
    const child = Bun.spawn(['sh', '-c', 'exec "$BUN" "$SCRIPT" 2>> "$DIR/serve.err"'], {
      stdout: 'pipe',
      env: { PATH: process.env.PATH, BUN: process.execPath, SCRIPT: script, DIR: dir, GBRAIN_SERVE_LOG_MAX_BYTES: '1000', GBRAIN_SERVE_LOG_MAX_FILES: '1' },
    });
    expect(await new Response(child.stdout).text()).toBe('done\n');
    expect(await child.exited).toBe(0);
    expect(readFileSync(path, 'utf8')).toContain('still serving');
  }, 30_000);
});
