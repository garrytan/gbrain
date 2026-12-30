/** #14075: `gbrain migrate --to pglite --force` copies the brain at the target before it deletes it, and names the copy. */
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { currentExitCode } from '../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { migrate, onTarget, output, source, targetPath, useTwoBrains } from './helpers/migrate-two-brains.ts';

const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} text`, timeline: '', frontmatter: {} });
const keptFolders = () => readdirSync(dirname(targetPath)).filter(name => name.startsWith(`${basename(targetPath)}.kept-`));

describe('gbrain migrate --to pglite --force keeps the old brain (#14075)', () => {
  useTwoBrains();

  test('the folder it names opens as the brain that was there', async () => {
    await source.putPage('notes/new', page('New'));
    await onTarget(async t => {
      await t.putPage('notes/old', page('Old'));
      await t.executeRaw("INSERT INTO facts (source_id, fact, source) VALUES ('default', 'only copy of this fact', 'cli:remember')");
    });
    // A gbrain serve that was killed leaves its socket behind.
    using _socket = Bun.listen({ unix: join(targetPath, '.gbrain-persistence.sock'), socket: { data() {} } });
    await migrate('--force');
    expect(currentExitCode()).toBe(0);
    expect(await onTarget(async t => [(await t.getPage('notes/new'))?.title, await t.getPage('notes/old')])).toEqual(['New', null]);
    const [kept, ...more] = keptFolders();
    expect(more).toEqual([]);
    expect(output.join('\n')).toContain(join(dirname(targetPath), kept!));
    const old = new PGLiteEngine();
    await old.connect({ database_path: join(dirname(targetPath), kept!) });
    try {
      expect((await old.getPage('notes/old'))?.compiled_truth).toBe('Old text');
      expect(await old.executeRaw('SELECT fact FROM facts')).toEqual([{ fact: 'only copy of this fact' }]);
    } finally { await old.disconnect(); }
  }, 120_000);

  test('a copy made in a second that already has one is kept beside it', async () => {
    await source.putPage('notes/new', page('New'));
    await onTarget(t => t.putPage('notes/old', page('Old')));
    // Another --force copy holds the name of every second this run can reach.
    const taken = Array.from({ length: 120 }, (_, s) => `${basename(targetPath)}.kept-${new Date(Date.now() + s * 1000).toISOString().replace(/\D/g, '').slice(0, 14)}`);
    for (const name of taken) {
      mkdirSync(join(dirname(targetPath), name));
      writeFileSync(join(dirname(targetPath), name, 'earlier-copy'), 'kept');
    }
    await migrate('--force');
    expect(currentExitCode()).toBe(0);
    const [kept, ...more] = keptFolders().filter(name => !taken.includes(name));
    expect(more).toEqual([]);
    expect(taken.map(name => `${name}-2`)).toContain(kept!);
    expect(output.join('\n')).toContain(join(dirname(targetPath), kept!));
    for (const name of taken) expect(readdirSync(join(dirname(targetPath), name))).toEqual(['earlier-copy']);
    const old = new PGLiteEngine();
    await old.connect({ database_path: join(dirname(targetPath), kept!) });
    try { expect((await old.getPage('notes/old'))?.compiled_truth).toBe('Old text'); } finally { await old.disconnect(); }
  }, 120_000);

  test('an empty target leaves no copy behind', async () => {
    await source.putPage('notes/new', page('New'));
    await migrate('--force');
    expect(currentExitCode()).toBe(0);
    expect(keptFolders()).toEqual([]);
  }, 120_000);

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('deletes nothing when the copy cannot be made', async () => {
    await source.putPage('notes/new', page('New'));
    await onTarget(t => t.putPage('notes/old', page('Old')));
    const parent = dirname(targetPath);
    chmodSync(parent, 0o500);
    try { await expect(migrate('--force')).rejects.toThrow('deleted nothing there'); } finally { chmodSync(parent, 0o700); }
    expect(await onTarget(async t => (await t.getPage('notes/old'))?.compiled_truth)).toBe('Old text');
  }, 120_000);
});
