/**
 * The files outside a brain's managed paths through `gbrain backup create` and `gbrain backup restore`
 * (backup/source-files.ts).
 *
 * 1. Protects: a restore on a machine that lost everything else brings back every database row, each source's files as they
 *    were on disk (also uncommitted, untracked and ignored ones) and the attachments, and connecting the files again keeps
 *    the pages and facts that are only in the database.
 * 2. Fails when: a file or a row is missing after the restore, or a file is left out without being named.
 * 3. Real seams: the CLI in child processes on a new brain and on one the previous release made, a real archive, and the
 *    original home is gone before the restore. The Rust arm needs the addon.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { collectSourceFiles, giveBackNames } from '../src/core/backup/source-files.ts';
import { archiveExclusion } from '../src/core/backup/snapshot.ts';
import { createBackup, restoreBackup } from '../src/core/backup/rust-snapshot.ts';
import { PHYSICAL_ROOT_MARKER } from '../src/core/persistence/root-metadata.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { runCli, type CliResult } from './helpers/cli-spawn.ts';
import { PROVIDER_ENV_KEYS } from './helpers/provider-env.ts';
import { previousReleaseBrain } from './helpers/upgrade-from-previous-release.ts';
import { makeHome, seedBrain } from './helpers/rust-backup-fixture.ts';

let temporary: string;
beforeAll(() => { temporary = mkdtempSync(join(tmpdir(), 'gbrain-source-files-')); });
afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

const keyless = Object.fromEntries(PROVIDER_ENV_KEYS.map(key => [key, undefined]));
async function cli(home: string, args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  const result = await runCli(args, { home, timeoutMs: 120_000, env: { ...keyless, ...env } });
  expect(result.exitCode, `gbrain ${args.join(' ')}\n${result.stdout}\n${result.stderr}`).toBe(0);
  return result;
}
const json = async (home: string, args: string[]): Promise<any> => JSON.parse((await cli(home, args)).stdout);

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}
function put(folder: string, files: Record<string, string | Uint8Array>): void {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); }
}
/** Every file under a folder, by its path in it. */
function tree(folder: string, at = ''): Record<string, string> {
  return Object.assign({}, ...readdirSync(join(folder, at), { withFileTypes: true }).map(entry => {
    const path = at ? `${at}/${entry.name}` : entry.name;
    return entry.isDirectory() ? tree(folder, path) : { [path]: readFileSync(join(folder, path)).toString('base64') };
  }));
}

type Tables = Record<string, Array<Record<string, unknown>>>;
/** Every row of every table, in a fixed order. */
async function tables(root: string): Promise<Tables> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: join(root, '.gbrain', 'brain.pglite') });
  try {
    const names = await engine.executeRaw<{ name: string }>(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`);
    const result: Tables = {};
    for (const { name } of names) result[name] = (await engine.executeRaw<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM "${name}" t ORDER BY 1`)).map(r => JSON.parse(r.row));
    return result;
  } finally { await engine.disconnect(); }
}

/** The only tables a restore changes, on purpose: it detaches the sources, gives the brain a new id and stops old writers and unfinished work. */
const CHANGED_BY_RESTORE = ['config', 'persistence_brain', 'persistence_effects', 'persistence_host_bindings', 'persistence_local_writers', 'persistence_requests', 'persistence_source_bindings',
  'persistence_worktrees', 'persistence_writer_protocols', 'shared_skill_policies', 'shared_skill_state', 'sources'];
/** What must hold rows before the backup, or the comparison proves nothing. */
const FILLED = ['pages', 'content_chunks', 'facts', 'links', 'timeline_entries', 'files', 'page_versions', 'sources'];

const BIG = 'A long page. '.repeat(20_000);
const VAULT = {
  'people/alice-example.md': '---\ntype: person\ntitle: Alice Example\n---\n# Alice Example\n\nWorks at [Acme](../companies/acme-example.md).\n',
  'companies/acme-example.md': '---\ntype: company\ntitle: Acme Example\n---\n# Acme Example\n',
  'notes/big.md': `---\ntype: note\ntitle: Big\n---\n${BIG}\n`,
  '.gitignore': 'ignored/\n',
};
const LATER = {
  'companies/acme-example.md': '---\ntype: company\ntitle: Acme Example\n---\n# Acme Example\n\nEdited, not committed.\n',
  'notes/untracked.md': '# Never added to Git\n',
  'ignored/private.md': '# Ignored by Git\n',
  'backup/kept.md': '# An ordinary folder called backup\n',
  'media/photo.bin': new Uint8Array(200_000).map((_, i) => (i * 7) % 251),
  ...(process.platform === 'win32' ? {} : { 'Q3: plans?/What now?.md': '# A name some systems refuse\n', 'Q3: plans?/con.md': '# Another\n' }),
};

describe.each(['new', 'previous release'] as const)('a %s brain', made => {
  test('comes back from its archive alone: every row, every file, and nothing is lost when the files are connected again', async () => {
    const home = made === 'new' ? mkdtempSync(join(temporary, 'new-')) : (await previousReleaseBrain('pglite', 'content-directory')).home;
    if (made === 'new') await cli(home, ['init', '--pglite', '--no-embedding']);
    const inVault = { GBRAIN_SOURCE: 'vault' };
    const vault = join(home, 'vault'), attachments = join(home, 'attachments');
    put(vault, VAULT);
    git(vault, 'init', '-q', '-b', 'main'); git(vault, 'add', '-A'); git(vault, 'commit', '-qm', 'first');
    await cli(home, ['sources', 'add', 'vault', '--path', vault]);
    await cli(home, ['sync', '--source', 'vault', '--yes']);
    await cli(home, ['put', 'notes/only-in-the-database', '--content', '# Only in the database\n\nSaved through the CLI.\n'], inVault);
    rmSync(join(vault, 'notes/only-in-the-database.md'), { force: true });
    await cli(home, ['remember', 'Alice Example prefers tea', '--entity', 'people/alice-example', '--source', 'vault', '--provenance', 'test']);
    await cli(home, ['timeline-add', 'people/alice-example', '2026-10-01', 'Met Alice Example'], inVault);
    const configPath = join(home, '.gbrain', 'config.json');
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, 'utf8')), storage: { backend: 'local', bucket: 'files', localPath: attachments } }));
    put(vault, LATER);
    await cli(home, ['files', 'upload', join(vault, 'media/photo.bin'), '--page', 'people/alice-example', '--source', 'vault']);
    const files = { vault: tree(vault), attachments: tree(attachments) };
    symlinkSync(join(home, 'elsewhere.md'), join(vault, 'notes', 'link.md'));
    put(vault, { '.env': 'KEY=value\n' });
    const before = await tables(home);
    for (const name of FILLED) expect(before[name]!.length, name).toBeGreaterThan(0);
    const archive = join(temporary, `${made.replace(' ', '-')}.gbrain-backup`);
    const created = await json(home, ['backup', 'create', '--output', archive, '--json']);
    const omitted = (created.manifest.omitted as string[]).join('\n');
    expect(omitted).toContain('links and special files: notes/link.md.');
    expect(omitted).toContain('credential/environment filename: .env.');

    renameSync(home, `${home}-lost`);
    const into = join(temporary, `restored-${made.replace(' ', '-')}`);
    const restored = await json(temporary, ['backup', 'restore', archive, '--into', into, '--json']);
    const after = await tables(into);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(Object.keys(before).filter(name => !Bun.deepEquals(after[name], before[name], true)).filter(name => !CHANGED_BY_RESTORE.includes(name))).toEqual([]);
    expect(after.sources!.map(s => [s.id, s.local_path])).toEqual(before.sources!.map(s => [s.id, null]));

    const back = join(into, 'restored-sources', 'vault');
    expect(tree(back)).toEqual(Object.fromEntries(Object.entries(files.vault).filter(([path]) => !path.startsWith('.git/') && path !== PHYSICAL_ROOT_MARKER)));
    expect(tree(join(into, 'restored-attachments'))).toEqual(files.attachments);
    expect((await cli(into, ['files', 'verify'])).stdout).toContain('1 files verified, 0 mismatches, 0 missing');
    expect(restored.reconnect_required.join('\n')).toContain(`Source vault: its files from the backup are in ${back}, not connected yet.`);

    // docs/guides/in-agent-setup.md#connect-the-restored-files
    git(back, 'init', '-q', '-b', 'main'); git(back, 'add', '-A'); git(back, 'commit', '-qm', 'Restored from backup');
    const { enabled } = await json(into, ['sources', 'writer', 'status', 'vault', '--json']);
    if (enabled) {
      await cli(into, ['auth', 'local-writer', 'register', 'cli']);
      const { admin_state } = await json(into, ['sources', 'writer', 'status', 'vault', '--json']);
      await cli(into, ['sources', 'writer', 'claim', 'vault', '--path', back, '--admin-intent', 'writer_claim', '--expected-state', admin_state, '--json']);
    } else await cli(into, ['sources', 'add', 'vault', '--path', back, '--force']);
    await runCli(['sync', '--source', 'vault', '--yes', ...(enabled ? [] : ['--full'])], { home: into, timeoutMs: 120_000, env: keyless });
    const connected = await tables(into);
    const slugs = (rows: Tables): unknown[] => rows.pages!.filter(p => p.source_id === 'vault' && p.deleted_at === null).map(p => p.slug).sort();
    expect(slugs(connected)).toEqual(expect.arrayContaining(slugs(before)));
    expect(slugs(connected)).toContain('notes/untracked');
    expect(new Set(slugs(connected)).size).toBe(slugs(connected).length);
    expect(connected.facts!.map(f => f.fact)).toEqual(before.facts!.map(f => f.fact));
    expect((await cli(into, ['get', 'notes/only-in-the-database'])).stdout).toContain('Saved through the CLI.');
  }, 300_000);
});

/** Collects the files of made-up sources the way `backup create` does. */
function collect(root: string, sources: Array<{ id: string; local_path: string | null }>, used: Array<{ path: string; size: number }> = [], managedPaths: string[] = []) {
  const work = mkdtempSync(join(temporary, 'work-'));
  const result = collectSourceFiles({ root, work, sources: sources.map(s => ({ ...s, managed_relative_path: null })), managedPaths, storagePath: null, used, exclusion: archiveExclusion });
  return { ...result, paths: result.files.map(f => f.path) };
}
const GIB = 1024 ** 3;

describe('which files are collected', () => {
  test('without room for everything, notes go first and the rest is named', () => {
    const root = mkdtempSync(join(temporary, 'full-'));
    put(root, { 'v/video.bin': 'x'.repeat(5000), 'v/small.bin': 'x', 'v/note.md': 'n'.repeat(3000) });
    const { paths, omitted } = collect(root, [{ id: 'v', local_path: join(root, 'v') }], [{ path: 'database.tar', size: 8 * GIB - 4000 }]);
    // On a disk with less than 8 GiB free nothing fits, and everything is named instead.
    if (statfsSync(root).bavail * statfsSync(root).bsize > 9 * GIB) expect(paths).toEqual(['files/restored-sources/v/note.md', 'files/restored-sources/v/small.bin']);
    expect(omitted.join()).toContain('over the room left in the archive or on the disk: ');
    expect(omitted.join()).toContain('video.bin');
  });

  test('a folder inside another source is archived once, and a missing one is named', () => {
    const root = mkdtempSync(join(temporary, 'nested-'));
    put(root, { 'v/a.md': 'a', 'v/code/b.md': 'b' });
    const { paths, sources, omitted } = collect(root, [{ id: 'inner', local_path: join(root, 'v/code') }, { id: 'outer', local_path: join(root, 'v') }, { id: 'gone', local_path: join(root, 'gone') }]);
    expect(paths.sort()).toEqual(['files/restored-sources/outer/a.md', 'files/restored-sources/outer/code/b.md']);
    expect(sources).toEqual({ outer: 'restored-sources/outer', inner: 'restored-sources/outer/code' });
    expect(omitted).toEqual([`External source gone: ${join(root, 'gone')} (its files are not in this backup: the folder is not on this machine).`]);
  });

  test('the files of a source an earlier restore left unconnected stay in the next backup; a connected one does not come back connected', () => {
    const root = mkdtempSync(join(temporary, 'again-'));
    put(root, { 'restored-sources/v/a.md': 'a' });
    expect(collect(root, [{ id: 'v', local_path: null }]).paths).toEqual(['files/restored-sources/v/a.md']);
    expect(collect(root, [{ id: 'v', local_path: join(root, 'restored-sources/v') }]).managed).toEqual(['restored-sources/v-2']);
    expect(collect(root, [{ id: 'v', local_path: null }], [], ['restored-sources/v'])).toMatchObject({ paths: [], sources: { v: 'restored-sources/v' } });
  });

  test.skipIf(process.platform !== 'linux')('two names that differ only in case both come back', () => {
    const root = mkdtempSync(join(temporary, 'case-'));
    put(root, { 'v/Note.md': 'upper', 'v/note.md': 'lower', 'v/Dir/x.md': '1', 'v/dir/x.md': '2' });
    const { files, names, managed } = collect(root, [{ id: 'v', local_path: join(root, 'v') }]);
    const unpacked = mkdtempSync(join(temporary, 'unpacked-'));
    for (const { path, file } of files) put(unpacked, { [path.slice(6)]: readFileSync(file) });
    const { paths, notices } = giveBackNames(unpacked, files.map(f => f.path.slice(6)), managed, names);
    expect(tree(join(unpacked, 'restored-sources/v'))).toEqual(tree(join(root, 'v')));
    expect(paths.sort()).toEqual(['restored-sources/v/Dir/x.md', 'restored-sources/v/Note.md', 'restored-sources/v/dir/x.md', 'restored-sources/v/note.md']);
    expect(notices).toEqual([]);
  });

  test('an archive cannot use a name to write outside its folder or over another file', () => {
    const unpacked = mkdtempSync(join(temporary, 'names-'));
    const own = ['../../out.md', '/out.md', 'a/../../../out.md', 'taken.md', ''];
    const archived = own.map((_, i) => `restored-sources/v/.renamed-by-backup/${i}-x.md`);
    put(unpacked, { 'restored-sources/v/taken.md': 'first', ...Object.fromEntries(archived.map(path => [path, 'x'])) });
    const { paths, notices } = giveBackNames(unpacked, archived, ['restored-sources/v'], Object.fromEntries(archived.map((path, i) => [path, own[i]!])));
    expect(paths).toEqual(archived);
    expect(notices).toHaveLength(own.length);
    expect(Object.keys(tree(unpacked)).sort()).toEqual([...archived, 'restored-sources/v/taken.md'].sort());
    expect(readFileSync(join(unpacked, 'restored-sources/v/taken.md'), 'utf8')).toBe('first');
  });
});

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);

test.skipIf(!HAVE_ADDON)('a Rust brain brings the files back too', async () => {
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const root = join(temporary, 'rust-home'), vault = join(temporary, 'rust-vault'), into = join(temporary, 'rust-restored');
  makeHome(root);
  put(vault, { 'a.md': '# On disk only\n', 'What now?.md': '# Odd name\n' });
  await seedBrain(addon, root, brain => brain.upsertSource({ id: 'vault', name: 'vault', local_path: vault, config: {} }));
  await createBackup({ output: `${root}.gbrain-backup`, root, addon });
  rmSync(root, { recursive: true });
  const files = tree(vault);
  rmSync(vault, { recursive: true });
  const result = await restoreBackup({ archive: `${root}.gbrain-backup`, into, mode: 'new_brain', addon });
  expect(tree(join(into, 'restored-sources', 'vault'))).toEqual(files);
  expect(result.reconnect_required.join('\n')).toContain('Source vault: its files from the backup are in ');
  expect(result.reconnect_required.join('\n')).toContain('External source ext: /somewhere/else (its files are not in this backup');
});
