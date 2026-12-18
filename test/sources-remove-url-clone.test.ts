/**
 * Every removal of an unmanaged source deletes the clone gbrain made for it, as the `sources_remove` operation always
 * did: `gbrain sources remove`, `gbrain sources purge <id>` and the expired-archive purge used to leave a `--url` clone
 * in `$GBRAIN_HOME/clones/<id>`, after which `gbrain sources add <id> --url` failed with "destination ... appeared
 * mid-flight". `--keep-storage` keeps it; a source whose checkout is not under the clone root, a symlink, and the clone
 * root itself are never deleted.
 *
 * Classic (unmanaged) PGLite brain; each source row is the one `sources add --url` writes (`remote_url`,
 * `managed_clone: true`, local_path under the clone root), with a directory standing in for the clone (no network).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { purgeExpiredSources } from '../src/core/destructive-guard.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { runSources } from '../src/commands/sources.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let root: string;
let clones: string;
let env: Record<string, string>;

type Window = 'active' | 'archived' | 'expired';

/** A source row as `sources add <id> --url` writes it, its clone a directory at `dir` (default: the clone root's <id>). */
async function urlSource(id: string, window: Window = 'active', dir = join(clones, id), config: Record<string, unknown> = {}): Promise<string> {
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', 'one.md'), `---\ntype: note\ntitle: One\n---\n\nA note in ${id}.\n`);
  const archive = window === 'active' ? 'false, NULL, NULL'
    : window === 'archived' ? "true, now(), now() + interval '72 hours'"
    : "true, now() - interval '73 hours', now() - interval '1 hour'";
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config, archived, archived_at, archive_expires_at) VALUES ($1, $1, $2, $3::jsonb, ${archive})`,
    [id, dir, JSON.stringify({ remote_url: `https://example.invalid/${id}.git`, managed_clone: true, federated: false, ...config })]);
  await engine.putPage('notes/one', { type: 'note', title: 'One', compiled_truth: `A note in ${id}.`, timeline: '' }, { sourceId: id });
  return dir;
}

/** runSources ends a refused command with process.exit; turn that into a throw so a refusal fails the test. */
async function sources(args: string[]): Promise<void> {
  const exit = process.exit;
  process.exit = ((code?: number) => { throw new Error(`gbrain sources ${args.join(' ')} exited ${code}`); }) as typeof process.exit;
  try { await withEnv(env, () => runSources(engine, args)); } finally { process.exit = exit; }
}

const registered = async (id: string) => (await engine.executeRaw('SELECT 1 FROM sources WHERE id = $1', [id])).length > 0;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-url-clone-'));
  clones = join(root, '.gbrain', 'clones');
  mkdirSync(clones, { recursive: true });
  // `sources remove` also tears down `sources harden` scaffolding; a crontab stand-in keeps it off the real table.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'crontab'), '#!/bin/sh\ncase "$1" in\n  -l) [ -f "$CRONTAB_FILE" ] && cat "$CRONTAB_FILE" || exit 1 ;;\n  -) cat > "$CRONTAB_FILE" ;;\n  *) exit 2 ;;\nesac\n', { mode: 0o755 });
  env = { GBRAIN_HOME: root, PATH: `${bin}:${process.env.PATH ?? ''}`, CRONTAB_FILE: join(root, 'crontab.txt') };
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

describe('the clone of a removed --url source', () => {
  test('gbrain sources remove deletes it', async () => {
    const clone = await urlSource('viaremove');
    await sources(['remove', 'viaremove', '--confirm-destructive']);
    expect(await registered('viaremove')).toBe(false);
    expect(existsSync(clone)).toBe(false);
  });

  test('gbrain sources remove --keep-storage keeps it', async () => {
    const clone = await urlSource('kept');
    await sources(['remove', 'kept', '--confirm-destructive', '--keep-storage']);
    expect(await registered('kept')).toBe(false);
    expect(existsSync(join(clone, 'notes', 'one.md'))).toBe(true);
  });

  test('gbrain sources purge <id> deletes it', async () => {
    const clone = await urlSource('viapurge', 'archived');
    await sources(['purge', 'viapurge', '--confirm-destructive']);
    expect(await registered('viapurge')).toBe(false);
    expect(existsSync(clone)).toBe(false);
  });

  test('the expired-archive purge deletes it, and a github mirror as before', async () => {
    const clone = await urlSource('viasweep', 'expired');
    const mirror = await urlSource('mirror', 'expired', join(clones, 'mirror-github'), { remote_url: undefined, managed_clone: undefined, kind: 'github', gh_managed: true });
    const kept = await urlSource('stillarchived', 'archived');
    const result = await withEnv(env, () => purgeExpiredSources(engine));
    expect(result.purged.sort()).toEqual(['mirror', 'viasweep']);
    expect(existsSync(clone)).toBe(false);
    expect(existsSync(mirror)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  test('the sources_remove operation deletes it, as before', async () => {
    const clone = await urlSource('viaop');
    expect(await withEnv(env, () => removeSource(engine, { id: 'viaop', confirmDestructive: true }))).toMatchObject({ clone_removed: true });
    expect(existsSync(clone)).toBe(false);
  });

  test('a checkout outside the clone root, a symlinked clone and the clone root itself are never deleted', async () => {
    const own = await urlSource('usertree', 'active', join(root, 'work', 'usertree'));
    await sources(['remove', 'usertree', '--confirm-destructive']);
    expect(existsSync(join(own, 'notes', 'one.md'))).toBe(true);

    const target = join(root, 'work', 'linked-target');
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(clones, 'linked'));
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('linked', 'linked', $1, '{"remote_url":"https://example.invalid/linked.git","managed_clone":true}'::jsonb)`, [join(clones, 'linked')]);
    await sources(['remove', 'linked', '--confirm-destructive']);
    expect(existsSync(join(clones, 'linked'))).toBe(true);
    expect(existsSync(target)).toBe(true);

    const other = await urlSource('neighbour');
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('rooted', 'rooted', $1, '{"remote_url":"https://example.invalid/rooted.git","managed_clone":true}'::jsonb)`, [clones]);
    await withEnv(env, () => removeSource(engine, { id: 'rooted', confirmDestructive: true }));
    expect(existsSync(join(other, 'notes', 'one.md'))).toBe(true);
  });
});
