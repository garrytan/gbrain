/**
 * A gbrain process never writes into a brain folder that was replaced while it had it open.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Protects: a backup put back under an open engine stays byte for byte what the owner put there, a save after the
 *     swap fails with `brain_folder_replaced`, and ordinary work, reconnects and metadata changes raise no alarm.
 *  2. Regression: PGLite's checkpoint at close wrote the old brain's pages into the restored one (17 to 22 files), and
 *     `gbrain get` then failed with `missing chunk number 0 for toast value`. Every "stays as it is" test fails without
 *     the check in the file layer.
 *  3. Existing coverage misses it: the lock tests stop a second process, but the owner's `cp`, `mv` and `rm` take no lock.
 *  4. Seam: a real PGLiteEngine on a real folder; nothing in production exists for the test.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, symlinkSync, unlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { brainFolderReplaced } from '../src/core/pglite-lifecycle.ts';
import { cliRenderContext, toAgentError } from '../src/core/agent-output.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { classifyReconnectError } from '../src/commands/autopilot.ts';

let home: string;
let backup: string;
let nth = 0;
const engines: PGLiteEngine[] = [];

const open = async (dir: string): Promise<PGLiteEngine> => {
  const engine = new PGLiteEngine();
  engines.push(engine);
  await engine.connect({ database_path: dir });
  return engine;
};
const save = (engine: PGLiteEngine, text: string) => engine.executeRaw('INSERT INTO notes (body) VALUES ($1)', [text + ' lorem'.repeat(500)]);
const count = async (engine: PGLiteEngine) => Number((await engine.executeRaw<{ n: string }>('SELECT count(*) AS n FROM notes'))[0]!.n);
/** Every Postgres file with its bytes; gbrain's own lock and socket files in the folder are not part of the brain. */
const bytes = (dir: string) => Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).sort()
  .filter(name => !name.startsWith('.gbrain') && statSync(join(dir, name)).isFile())
  .map(name => [name, Bun.hash(readFileSync(join(dir, name))).toString()]));
/** A brain with 40 saves on top of the backup's 20, open and with work that is not yet in its files. */
const openOlderBrain = async (): Promise<{ dir: string; engine: PGLiteEngine }> => {
  const dir = join(home, `case-${nth++}`, 'brain.pglite');
  mkdirSync(join(dir, '..'));
  cpSync(backup, dir, { recursive: true, preserveTimestamps: true });
  const engine = await open(dir);
  for (let i = 0; i < 40; i++) await save(engine, `later ${i}`);
  return { dir, engine };
};

const swaps: Record<string, (dir: string) => void> = {
  'deleted, then copied in': dir => { rmSync(dir, { recursive: true }); cpSync(backup, dir, { recursive: true }); },
  'moved away, then copied in': dir => { renameSync(dir, `${dir}.old`); cpSync(backup, dir, { recursive: true, preserveTimestamps: true }); },
  'moved away, then moved in': dir => { cpSync(backup, `${dir}.new`, { recursive: true }); renameSync(dir, `${dir}.old`); renameSync(`${dir}.new`, dir); },
  'copied over': dir => cpSync(backup, dir, { recursive: true, force: true }),
  'copied over with the old times': dir => cpSync(backup, dir, { recursive: true, force: true, preserveTimestamps: true }),
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-folder-guard-'));
  backup = join(home, 'backup');
  const engine = await open(backup);
  await engine.executeRaw('CREATE TABLE notes (id serial PRIMARY KEY, body text)');
  for (let i = 0; i < 20; i++) await save(engine, `first ${i}`);
  await engine.disconnect();
}, 60_000);
afterAll(async () => {
  for (const engine of engines) await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

describe('the brain put in place stays as it is', () => {
  for (const [name, swap] of Object.entries(swaps)) {
    test(`${name}, then the old session just closes`, async () => {
      const { dir, engine } = await openOlderBrain();
      swap(dir);
      const placed = bytes(dir);
      await engine.disconnect();
      expect(bytes(dir)).toEqual(placed);
      const after = await open(dir);
      expect(await count(after)).toBe(20);
      await after.disconnect();
    }, 60_000);

    test(`${name}, then the old session works on: every call fails, nothing is written, another process can open it`, async () => {
      const { dir, engine } = await openOlderBrain();
      swap(dir);
      const placed = bytes(dir);
      await expect(save(engine, 'after')).rejects.toMatchObject({ code: 'brain_folder_replaced' });
      await expect(count(engine)).rejects.toMatchObject({ code: 'brain_folder_replaced' });
      await expect(engine.reconnect()).rejects.toMatchObject({ code: 'brain_folder_replaced' });
      await expect(engine.connect({ database_path: dir })).rejects.toMatchObject({ code: 'brain_folder_replaced' });
      expect(bytes(dir)).toEqual(placed);
      const after = await open(dir); // the old session is still there and no longer holds the lock
      await save(after, 'new');
      await engine.disconnect();
      expect(await count(after)).toBe(21);
      await after.disconnect();
    }, 60_000);
  }

  test('a swap in the middle of a transaction fails its commit', async () => {
    const { dir, engine } = await openOlderBrain();
    let placed: Record<string, string> = {};
    await expect(engine.transaction(async tx => {
      await tx.executeRaw('INSERT INTO notes (body) SELECT repeat(md5(i::text), 200) FROM generate_series(1, 200) i');
      swaps['copied over']!(dir);
      placed = bytes(dir);
      await tx.executeRaw('INSERT INTO notes (body) SELECT repeat(md5(i::text), 200) FROM generate_series(1, 5000) i');
    })).rejects.toMatchObject({ code: 'brain_folder_replaced' });
    await engine.disconnect();
    expect(bytes(dir)).toEqual(placed);
  }, 60_000);

  test('a copy that has reached only some files yet: the next write to one of them is refused', async () => {
    const { dir, engine } = await openOlderBrain();
    // Files outside pg_control, so only the check of the written file itself can see it.
    for (const part of ['pg_wal', 'base']) cpSync(join(backup, part), join(dir, part), { recursive: true, force: true });
    const placed = bytes(dir);
    await expect(save(engine, 'after')).rejects.toMatchObject({ code: 'brain_folder_replaced' });
    await engine.disconnect();
    expect(bytes(dir)).toEqual(placed);
  }, 60_000);

  test('a folder that is only moved away: the error says it is gone, and the moved brain opens where it is', async () => {
    const { dir, engine } = await openOlderBrain();
    renameSync(dir, `${dir}.moved`);
    const error = await save(engine, 'after').then(() => null, (e: Error) => e);
    expect(error?.message).toContain('the folder is gone');
    await engine.disconnect();
    expect(() => statSync(dir)).toThrow();
    rmSync(join(`${dir}.moved`, '.gbrain-lock'), { recursive: true }); // it names this test's own process, which is still running
    const moved = await open(`${dir}.moved`);
    expect(await count(moved)).toBe(60);
    await moved.disconnect();
  }, 60_000);

  test('the configured path leads to another folder now', async () => {
    const { dir, engine: first } = await openOlderBrain();
    await first.disconnect();
    const link = join(home, `link-${nth++}`);
    symlinkSync(join(dir, '..'), link);
    const engine = await open(join(link, 'brain.pglite'));
    const other = join(home, `case-${nth++}`);
    mkdirSync(other);
    cpSync(backup, join(other, 'brain.pglite'), { recursive: true });
    unlinkSync(link);
    symlinkSync(other, link);
    await expect(save(engine, 'after')).rejects.toMatchObject({ code: 'brain_folder_replaced' });
    await engine.disconnect();
  }, 60_000);
});

describe('what the caller is told', () => {
  test('a tool call after the swap answers brain_folder_replaced and asks the user, a read included', async () => {
    const { dir, engine } = await openOlderBrain();
    swaps['copied over']!(dir);
    expect(brainFolderReplaced(engine)?.code).toBe('brain_folder_replaced');
    for (const [name, args] of [['put_page', { slug: 'notes/a', content: 'x' }], ['search', { query: 'x' }]] as const) {
      const result = await dispatchToolCall(engine, name, args, { remote: true, transport: 'stdio' });
      const envelope = JSON.parse(result.content[0]!.text) as { code: string; retryable: boolean; fix: { next: string; user_message: string } };
      expect(result.isError).toBe(true);
      expect(envelope).toMatchObject({ code: 'brain_folder_replaced', retryable: false, fix: { next: 'ask_user' } });
      expect(envelope.fix.user_message).toContain('start a new one');
    }
    await engine.disconnect();
  }, 60_000);

  test('the terminal gets the same code, and autopilot ends instead of trying again', async () => {
    const { dir, engine } = await openOlderBrain();
    swaps['deleted, then copied in']!(dir);
    const error = brainFolderReplaced(engine);
    expect(toAgentError(error, { transport: 'cli', render: cliRenderContext() })).toMatchObject({ code: 'brain_folder_replaced', retryable: false });
    expect(classifyReconnectError(error)).toBe('unrecoverable');
    await engine.disconnect();
  }, 60_000);
});

describe('ordinary use raises no alarm', () => {
  test('saves, checkpoints, a bulk load, vacuum, dropped tables, a reconnect and a second open', async () => {
    const { dir, engine } = await openOlderBrain();
    await engine.executeRaw('INSERT INTO notes (body) SELECT repeat(md5(i::text), 100) FROM generate_series(1, 20000) i');
    await engine.executeRaw('CHECKPOINT');
    await engine.executeRaw('CREATE TABLE extra AS SELECT * FROM notes');
    await engine.executeRaw('DELETE FROM notes WHERE id > 1000');
    await engine.executeRaw('VACUUM FULL notes');
    await engine.executeRaw('DROP TABLE extra');
    await engine.executeRaw('CHECKPOINT');
    await engine.reconnect();
    await save(engine, 'after the reconnect');
    const kept = await count(engine);
    await engine.disconnect();
    const again = await open(dir);
    expect(await count(again)).toBe(kept);
    await again.disconnect();
    await again.connect({ database_path: dir }); // the same engine opens it a second time
    expect(await count(again)).toBe(kept);
    await again.disconnect();
  }, 120_000);

  test('backup tools and permissions: chmod, hard links and times put back in microseconds', async () => {
    const { dir, engine } = await openOlderBrain();
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter(name => !name.startsWith('.gbrain') && statSync(join(dir, name)).isFile());
    mkdirSync(join(home, 'links'));
    files.forEach((name, i) => {
      const path = join(dir, name);
      chmodSync(path, 0o600);
      linkSync(path, join(home, 'links', String(i)));
      const { atimeMs, mtimeMs } = statSync(path);
      utimesSync(path, atimeMs / 1000, Math.floor(mtimeMs * 1000) / 1_000_000);
    });
    await save(engine, 'after the tools');
    await engine.disconnect();
    const again = await open(dir);
    expect(await count(again)).toBe(61);
    await again.disconnect();
  }, 60_000);

  const otherDisk = process.platform === 'linux' && existsSync('/dev/shm') && statfsSync('/dev/shm').type !== statfsSync('/').type;
  test.skipIf(!otherDisk)('a shared drive that reports a later time for our own writes', async () => {
    const root = mkdtempSync('/dev/shm/gbrain-folder-guard-');
    try {
      const dir = join(root, 'brain.pglite');
      cpSync(backup, dir, { recursive: true });
      const engine = await open(dir);
      await save(engine, 'one');
      const later = Date.now() / 1000 + 5;
      const log = readdirSync(join(dir, 'pg_wal')).filter(name => name.length === 24).sort()[0]!;
      for (const name of ['global/pg_control', `pg_wal/${log}`]) utimesSync(join(dir, name), later, later);
      await save(engine, 'two');
      await engine.disconnect();
      const again = await open(dir);
      expect(await count(again)).toBe(22);
      swaps['copied over']!(dir);
      await expect(save(again, 'after')).rejects.toMatchObject({ code: 'brain_folder_replaced' });
      await again.disconnect();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  test('a new brain is built in the folder, and an in-memory brain has none to watch', async () => {
    const dir = join(home, `new-${nth++}`);
    const engine = await open(dir);
    await engine.executeRaw('CREATE TABLE notes (id serial PRIMARY KEY, body text)');
    await save(engine, 'one');
    await engine.disconnect();
    const again = await open(dir);
    expect(await count(again)).toBe(1);
    await again.disconnect();
    const memory = new PGLiteEngine();
    engines.push(memory);
    await memory.connect({});
    expect(brainFolderReplaced(memory)).toBeNull();
    await memory.disconnect();
  }, 60_000);
});
