/**
 * #12138: a disk that stops taking writes must not get a healthy PGLite brain marked as damaged. Real brains under a
 * real file-size limit (`ulimit -f`, EFBIG): the WASM runtime aborts at open there exactly as it does on a torn WAL.
 *
 * .serial: PGLite cold starts, console patching and child processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { statusReasonForError } from '../src/commands/serve-status.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { EngineConfig } from '../src/core/types.ts';

const TIMEOUT = 120_000;
const config = (dir: string) => ({ engine: 'pglite', database_path: dir }) as EngineConfig;
let root = '';
let crashed = '';

/** A brain as a kill leaves it: copied while open, so its newest page is only in the WAL and the next open must write. */
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-full-disk-')));
  const live = join(root, 'live', 'brain.pglite');
  mkdirSync(dirname(live), { recursive: true });
  const engine = new PGLiteEngine();
  await engine.connect(config(live));
  await engine.initSchema();
  await engine.db.exec('CHECKPOINT');
  await engine.putPage('notes/alice-example', { type: 'note', title: 'Alice', compiled_truth: 'only in the WAL', timeline: '' });
  crashed = join(root, 'crashed.pglite');
  cpSync(live, crashed, { recursive: true, filter: source => basename(source) !== '.gbrain-lock' });
  await engine.disconnect();
}, TIMEOUT);
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

function brain(name: string): string {
  const dir = join(root, name, 'brain.pglite');
  cpSync(crashed, dir, { recursive: true });
  return dir;
}
const siblings = (dir: string) => readdirSync(dirname(dir)).filter(name => /repair/.test(name));
function damageWal(dir: string): void {
  for (const name of readdirSync(join(dir, 'pg_wal')).filter(f => /^[0-9A-F]{24}$/.test(f))) writeFileSync(join(dir, 'pg_wal', name), Buffer.alloc(16 * 1024 * 1024, 0xff));
}
async function readAlice(dir: string): Promise<{ text: string | undefined; repaired: boolean }> {
  const engine = new PGLiteEngine();
  await engine.connect(config(dir));
  try { return { text: (await engine.getPage('notes/alice-example'))?.compiled_truth, repaired: engine.walRepairReceipt !== null }; }
  finally { await engine.disconnect(); }
}
describe('a PGLite brain on a disk that takes no writes', () => {
  test('the open names the disk and leaves no block; with space back the brain opens with its data and no repair', async () => {
    const dir = brain('full');
    const script = `const { PGLiteEngine } = await import(${JSON.stringify(join(import.meta.dir, '../src/core/pglite-engine.ts'))});
      try { await new PGLiteEngine().connect({ engine: 'pglite', database_path: ${JSON.stringify(dir)} }); console.log('{}'); }
      catch (e) { console.log(JSON.stringify({ code: e.code, reason: e.reason, message: e.message })); }
      process.exit(0);`;
    const { GBRAIN_PGLITE_WAL_REPAIR: _off, ...env } = process.env;
    const child = Bun.spawnSync(['bash', '-c', 'ulimit -f 128 && exec "$0" -e "$1"', process.execPath, script], { env, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
    const error = JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!);
    expect(error).toMatchObject({ code: 'disk_unwritable', reason: 'EFBIG' });
    expect(statusReasonForError(error)).toBe('brain_unopenable');
    expect(error.message).not.toMatch(/damaged|corrupt|pglite-repair/);
    expect(siblings(dir)).toEqual([]);
    expect(await readAlice(dir)).toEqual({ text: 'only in the WAL', repaired: false });
  }, TIMEOUT);

  test.skipIf(process.getuid?.() === 0)('write-ahead log files this user cannot write are named, not reset', async () => {
    const dir = brain('wal-readonly');
    const segments = readdirSync(join(dir, 'pg_wal')).filter(f => /^[0-9A-F]{24}$/.test(f)).map(f => join(dir, 'pg_wal', f));
    for (const segment of segments) chmodSync(segment, 0o400);
    await expect(readAlice(dir)).rejects.toMatchObject({ code: 'disk_unwritable', reason: 'EACCES' });
    expect(siblings(dir)).toEqual([]);
    for (const segment of segments) chmodSync(segment, 0o600);
    expect(await readAlice(dir)).toEqual({ text: 'only in the WAL', repaired: false });
  }, TIMEOUT);

  test('a brain that really is damaged is still repaired automatically', async () => {
    const dir = brain('damaged');
    damageWal(dir);
    expect((await readAlice(dir)).repaired).toBe(true);
  }, TIMEOUT);
});
