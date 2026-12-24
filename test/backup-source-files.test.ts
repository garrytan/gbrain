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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkedRelativePath, writeInstallReceipt } from '../src/core/agent-install/state.ts';
import { extractFromBackup, readBackupManifest, writeBackupArchive } from '../src/core/backup/archive.ts';
import { leaveOutActingFiles } from '../src/core/backup/restored-files.ts';
import { collectOutsideFiles, giveBackNames, publishWithOutside, type BackupSize, type SkippedSources } from '../src/core/backup/source-files.ts';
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

async function withEngine<T>(root: string, fn: (engine: PGLiteEngine) => Promise<T>): Promise<T> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: join(root, '.gbrain', 'brain.pglite') });
  try { return await fn(engine); } finally { await engine.disconnect(); }
}

type Tables = Record<string, Array<Record<string, unknown>>>;
/** Every row of every table, in a fixed order. */
async function tables(root: string): Promise<Tables> {
  return withEngine(root, async engine => {
    const names = await engine.executeRaw<{ name: string }>(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`);
    const result: Tables = {};
    for (const { name } of names) result[name] = (await engine.executeRaw<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM "${name}" t ORDER BY 1`)).map(r => JSON.parse(r.row));
    return result;
  });
}

/** The only tables a restore changes, on purpose: it detaches the sources, gives the brain a new id and stops old writers and unfinished work. */
const CHANGED_BY_RESTORE = ['config', 'persistence_brain', 'persistence_counters', 'persistence_effects', 'persistence_host_bindings', 'persistence_local_writers', 'persistence_requests', 'persistence_source_bindings',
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
    put(vault, { '.env': 'KEY=value\n', '.cache/x': 'x' });
    const before = await tables(home);
    for (const name of FILLED) expect(before[name]!.length, name).toBeGreaterThan(0);
    const archive = join(temporary, `${made.replace(' ', '-')}.gbrain-backup`);
    const created = await json(home, ['backup', 'create', '--output', archive, '--json']);
    const omitted = (created.manifest.omitted as string[]).join('\n');
    expect(omitted).toContain('links and special files: notes/link.md.');
    expect(omitted).toContain('cache or browser profile: .cache.');
    expect(created.manifest.entries.map((e: { path: string }) => e.path)).toContain('files/restored-sources/vault/.env');

    const lean = await cli(home, ['backup', 'create', '--output', `${archive}-lean`, '--skip-source', 'vault']);
    expect(lean.stderr).toContain('Backup size: about ');
    expect(lean.stdout).toContain('because it was made with --skip-source vault');

    renameSync(home, `${home}-lost`);
    const into = join(temporary, `restored-${made.replace(' ', '-')}`);
    const restored = await json(temporary, ['backup', 'restore', archive, '--into', into, '--json']);
    expect(restored.reconnect_required.join('\n')).toContain('Left out restored-sources/vault/.env');
    // What the restore leaves out is named and can be fetched from the backup.
    expect(restored.reconnect_required.join('\n')).toContain('gbrain backup extract <backup file> --file');
    const env = join(temporary, `${made.replace(' ', '-')}.env`);
    await cli(temporary, ['backup', 'extract', archive, '--file', 'restored-sources/vault/.env', '--output', env]);
    expect(readFileSync(env, 'utf8')).toBe('KEY=value\n');
    expect((await runCli(['backup', 'extract', archive, '--file', 'restored-sources/vault/.env', '--output', env], { home: temporary, env: keyless })).exitCode).toBe(1);
    const after = await tables(into);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(Object.keys(before).filter(name => !Bun.deepEquals(after[name], before[name], true)).filter(name => !CHANGED_BY_RESTORE.includes(name))).toEqual([]);
    // A write whose Git commit was still queued is closed by the restore and gives back the space it had reserved, and nothing else changes.
    const reserved = (rows: Tables[string]) => rows.reduce((sum, row) => sum + Number(row.terminal_reservation), 0);
    const given = reserved(before.persistence_requests!) - reserved(after.persistence_requests!);
    expect(after.persistence_counters).toEqual(before.persistence_counters!.map(row =>
      String(row.key).startsWith('worktree:') ? row : { ...row, terminal_bytes: Number(row.terminal_bytes) - given }));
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
function collect(root: string, sources: Array<{ id: string; local_path: string | null }>, options: { used?: number; managedPaths?: string[]; config?: Record<string, unknown>; skip?: SkippedSources; onSize?: (size: BackupSize) => void } = {}) {
  const work = mkdtempSync(join(temporary, 'work-'));
  const result = collectOutsideFiles({ root, work, sources: sources.map(s => ({ ...s, managed_relative_path: null })), managedPaths: options.managedPaths ?? [],
    config: (options.config ?? {}) as never, used: [{ path: 'database.tar', size: options.used ?? 0 }], skip: options.skip, onSize: options.onSize });
  return { ...result, paths: result.files.map(f => f.path.slice(6)).sort() };
}
/** Unpacks collected files and gives them their names back, as a restore does. */
function restoreFiles({ files, names, managed }: ReturnType<typeof collect>) {
  const unpacked = mkdtempSync(join(temporary, 'unpacked-'));
  for (const { path, file } of files) put(unpacked, { [path.slice(6)]: readFileSync(file) });
  return { unpacked, ...giveBackNames(unpacked, files.map(f => f.path.slice(6)), managed, names) };
}
const CAP = 8 * 1024 ** 3;
const room = (root: string): boolean => statfsSync(root).bavail * statfsSync(root).bsize > CAP + 1024 ** 3;

describe('which files are collected', () => {
  test('without room for everything, notes go first and every other file is named', () => {
    const root = mkdtempSync(join(temporary, 'full-'));
    const videos = Array.from({ length: 25 }, (_, i) => `video-${i}.bin`);
    put(root, { 'v/small.bin': 'x', 'v/note.md': 'n'.repeat(3000), ...Object.fromEntries(videos.map(name => [`v/${name}`, 'x'.repeat(5000)])) });
    const { paths, omitted, leftOut } = collect(root, [{ id: 'v', local_path: join(root, 'v') }], { used: CAP - 8500 });
    // On a disk with less than 8 GiB free nothing fits, and everything is named instead.
    if (room(root)) expect(paths).toEqual(['restored-sources/v/note.md', 'restored-sources/v/small.bin']);
    expect(omitted.join()).toContain('source_files_left_out in the backup file lists all of them');
    expect(Object.values(leftOut).flat()).toEqual(expect.arrayContaining(videos));
  });

  test('the configuration the archive also holds is counted', () => {
    const root = mkdtempSync(join(temporary, 'config-'));
    put(root, { 'v/note.md': 'n'.repeat(55) });
    const sizes: BackupSize[] = [];
    // Nothing fits, so the source is not listed as included.
    expect(collect(root, [{ id: 'v', local_path: join(root, 'v') }], { used: CAP - 55, config: { engine: 'pglite' }, onSize: size => { sizes.push(size); } })).toMatchObject({ paths: [], sources: {} });
    expect(sizes[0]!.fits).toBe(false);
  });

  test('a folder inside another source is archived once, and a missing one is named', () => {
    const root = mkdtempSync(join(temporary, 'nested-'));
    put(root, { 'v/a.md': 'a', 'v/code/b.md': 'b' });
    const { paths, sources, omitted } = collect(root, [{ id: 'inner', local_path: join(root, 'v/code') }, { id: 'outer', local_path: join(root, 'v') }, { id: 'gone', local_path: join(root, 'gone') }]);
    expect(paths).toEqual(['restored-sources/outer/a.md', 'restored-sources/outer/code/b.md']);
    expect(sources).toEqual({ outer: 'restored-sources/outer', inner: 'restored-sources/outer/code' });
    expect(omitted).toEqual([`External source gone: ${join(root, 'gone')} (its files are not in this backup: the folder is not on this machine).`]);
  });

  test('a source connected to a folder of an earlier restore gets another one, also when it is the folder of all of them', () => {
    const root = mkdtempSync(join(temporary, 'again-'));
    put(root, { 'restored-sources/v/a.md': 'a' });
    expect(collect(root, [{ id: 'v', local_path: join(root, 'restored-sources/v') }])).toMatchObject({ paths: ['restored-sources-2/v/a.md'], sources: { v: 'restored-sources-2/v' } });
    expect(collect(root, [{ id: 'all', local_path: join(root, 'restored-sources') }])).toMatchObject({ paths: ['restored-sources-2/all/v/a.md'], managed: ['restored-sources-2/all'] });
  });

  test('whatever an earlier restore left here is archived, and once', () => {
    const root = mkdtempSync(join(temporary, 'left-'));
    put(root, { 'restored-sources-2/v/a.md': 'a' });
    expect(collect(root, [{ id: 'v', local_path: join(root, 'restored-sources-2/v') }])).toMatchObject({ paths: ['restored-sources/v/a.md'], managed: ['restored-sources/v'] });
    put(root, { 'restored-names/1-What_now_.md': 'odd', 'restored-attachments/b.png': 'b' });
    expect(collect(root, [{ id: 'v', local_path: null }]).paths).toEqual(['restored-attachments/b.png', 'restored-names/1-What_now_.md', 'restored-sources/v/a.md']);
    rmSync(join(root, 'restored-names'), { recursive: true }); rmSync(join(root, 'restored-attachments'), { recursive: true });
    expect(collect(root, [{ id: 'v', local_path: null }], { managedPaths: ['restored-sources-2/v'] }).paths).toEqual([]);
  });

  test('ordinary files that look like the work of a backup are archived; an unfinished backup is named', () => {
    const root = mkdtempSync(join(temporary, 'plans-'));
    put(root, { 'v/.gbrain-backup-plan.md': 'plan', 'v/.gbrain-backup-plans/a.md': 'a', 'v/restored-names': 'mine', 'v/.gbrain-backup-aB3dE6/database.tar': 'x' });
    const { paths, omitted } = collect(root, [{ id: 'v', local_path: join(root, 'v') }]);
    expect(paths).toEqual(['restored-sources/v/.gbrain-backup-plan.md', 'restored-sources/v/.gbrain-backup-plans/a.md', 'restored-sources/v/restored-names']);
    expect(omitted.join()).toContain('work folder of an unfinished backup: .gbrain-backup-aB3dE6.');
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a folder of an earlier restore that cannot be read is named', () => {
    const root = mkdtempSync(join(temporary, 'closed-'));
    put(root, { 'restored-sources/v/a.md': 'a' });
    chmodSync(join(root, 'restored-sources'), 0);
    try { expect(collect(root, []).omitted.join()).toContain('EACCES'); } finally { chmodSync(join(root, 'restored-sources'), 0o700); }
  });

  test('a file called like a folder the backup uses does not stop the restore', () => {
    const root = mkdtempSync(join(temporary, 'same-'));
    put(root, { 'v/.renamed-by-backup': 'mine', 'v/restored-names': 'mine' });
    const { unpacked, notices } = restoreFiles(collect(root, [{ id: 'v', local_path: join(root, 'v') }]));
    expect([tree(join(unpacked, 'restored-sources/v')), notices]).toEqual([tree(join(root, 'v')), []]);
  });

  test.skipIf(process.platform === 'win32')('names and ids that an archive refuses come back', () => {
    const root = mkdtempSync(join(temporary, 'aux-'));
    put(root, { 'v/What now?.md': '1', 'v/con.md': '2', 'v/restored-names/a.md': '3' });
    mkdirSync(join(root, 'empty'));
    const got = collect(root, [{ id: 'aux', local_path: join(root, 'v') }, { id: 'nul', local_path: join(root, 'empty') }]);
    for (const path of [...got.managed, ...got.paths]) expect(checkedRelativePath(path)).toBe(path);
    const { unpacked, managed, notices } = restoreFiles(got);
    expect(tree(join(unpacked, got.sources.aux!))).toEqual(tree(join(root, 'v')));
    expect(readdirSync(unpacked)).toEqual(['restored-sources']);
    expect([managed.length, notices]).toEqual([2, []]);
  });

  test.skipIf(process.platform !== 'linux')('two names that differ only in case both come back', () => {
    const root = mkdtempSync(join(temporary, 'case-'));
    put(root, { 'v/Note.md': 'upper', 'v/note.md': 'lower', 'v/Dir/x.md': '1', 'v/dir/x.md': '2' });
    const { unpacked, paths, notices } = restoreFiles(collect(root, [{ id: 'v', local_path: join(root, 'v') }]));
    expect(tree(join(unpacked, 'restored-sources/v'))).toEqual(tree(join(root, 'v')));
    expect(paths.sort()).toEqual(['restored-sources/v/Dir/x.md', 'restored-sources/v/Note.md', 'restored-sources/v/dir/x.md', 'restored-sources/v/note.md']);
    expect(notices).toEqual([]);
  });

  test('an archive cannot use a name to write outside its folder, over another file, or to leave folders Git would open', () => {
    const unpacked = mkdtempSync(join(temporary, 'names-'));
    const own = ['restored-sources/v/../../out.md', '/out.md', 'elsewhere/out.md', 'restored-sources/v/taken.md', '',
      `restored-sources/v/objects/${'o'.repeat(300)}`, `restored-sources/v/refs/${'r'.repeat(300)}/x`, `restored-sources/v/refs/a/${'r'.repeat(300)}/x`];
    const archived = own.map((_, i) => `restored-names/${i}-x.md`), kept = ['restored-sources/v/taken.md', 'restored-sources/v/HEAD', 'restored-sources/v/config'];
    put(unpacked, Object.fromEntries([...archived, ...kept].map(path => [path, 'first'])));
    const managed = ['restored-sources/v', 'restored-names'];
    const got = giveBackNames(unpacked, [...archived, ...kept], managed, Object.fromEntries(archived.map((path, i) => [path, own[i]!])));
    expect(got).toMatchObject({ paths: [...archived, ...kept], managed });
    expect(got.notices).toHaveLength(own.length);
    leaveOutActingFiles(unpacked, got.paths, got.managed);
    expect(readdirSync(join(unpacked, 'restored-sources/v')).sort()).toEqual(['HEAD', 'config', 'taken.md']);
    expect(readdirSync(unpacked).sort()).toEqual(['restored-names', 'restored-sources']);
  });

  test('an archive cannot use a name to empty folders Git would open', () => {
    for (const inside of ['restored-sources/v', 'restored-names']) {
      const unpacked = mkdtempSync(join(temporary, 'emptied-'));
      const archived = ['HEAD', 'config', 'objects/1', 'refs/1'].map(name => `${inside}/${name}`), managed = ['restored-sources/v', 'restored-names'];
      put(unpacked, Object.fromEntries(archived.map(path => [path, 'x'])));
      const got = giveBackNames(unpacked, archived, managed, { [`${inside}/objects/1`]: 'restored-sources/v/f1.md', [`${inside}/refs/1`]: 'restored-sources/v/f2.md' });
      leaveOutActingFiles(unpacked, got.paths, got.managed);
      expect(existsSync(join(unpacked, inside))).toBe(false);
    }
  });

  test.skipIf(process.platform === 'win32')('a file where a name needs a folder keeps the archived name', () => {
    const unpacked = mkdtempSync(join(temporary, 'file-'));
    put(unpacked, { 'restored-sources/v/Foo': 'file', 'restored-names/1-x.md': 'x' });
    const paths = ['restored-sources/v/Foo', 'restored-names/1-x.md'];
    expect(giveBackNames(unpacked, paths, ['restored-sources/v', 'restored-names'], { 'restored-names/1-x.md': 'restored-sources/v/Foo/bar/x.md' }).paths).toEqual(paths);
  });

  test('the owner can leave out a folder or all of them, and the size is known before anything is copied', () => {
    const root = mkdtempSync(join(temporary, 'skip-'));
    put(root, { 'v/a.md': 'a', 'v/media/film.bin': 'x'.repeat(5000), 'w/c.md': 'c', 'store/s.bin': 's' });
    const sources = [{ id: 'media', local_path: join(root, 'v/media') }, { id: 'v', local_path: join(root, 'v') }, { id: 'w', local_path: join(root, 'w') }];
    const config = { storage: { backend: 'local', localPath: join(root, 'store') } };
    const sizes: BackupSize[] = [], onSize = (size: BackupSize): void => { sizes.push(size); };
    const some = collect(root, sources, { config, skip: ['media'], used: 10, onSize });
    expect(some.paths).toEqual(['restored-attachments/s.bin', 'restored-sources/v/a.md', 'restored-sources/w/c.md']);
    expect(some.sources).toEqual({ v: 'restored-sources/v', w: 'restored-sources/w' });
    expect(some.omitted.join()).toContain(`External source media: ${join(root, 'v/media')} (its files are not in this backup, because it was made with --skip-source media).`);
    const none = collect(root, sources, { config, skip: 'all', used: 10, onSize });
    expect(none).toMatchObject({ paths: [], managed: [], sources: {}, config });
    expect(none.omitted.join()).toContain('--no-source-files');
    collect(root, sources, { config, used: CAP, onSize });
    expect(sizes.map(s => s.total - s.database)).toEqual([3, 0, 5003]);
    expect(sizes[1]!.database - 10).toBeLessThan(5000);
    expect(sizes[2]).toMatchObject({ fits: false, folders: [{ name: 'External source v', bytes: 5001 }, { bytes: 1 }, { bytes: 1 }] });
    // Another source with the same folder keeps it in, and the answer says so.
    const shared = collect(root, [...sources, { id: 'twin', local_path: join(root, 'w') }], { skip: ['twin'] });
    expect(shared.sources.twin).toBe('restored-sources/w');
    expect(shared.omitted.join()).toContain('The files that belong there stay in this backup');
    // A source folder in the attachment store can hold the attachments of other sources.
    const inStore = collect(root, [...sources, { id: 'part', local_path: join(root, 'store') }], { config, skip: ['part', 'v', 'w', 'media'] });
    expect(inStore.paths).toEqual(['restored-attachments/s.bin']);
    put(root, { 'store/people/photo.jpg': 'p' });
    const below = collect(root, [{ id: 'exclude', local_path: join(root, 'store/people') }], { config, skip: ['exclude'] });
    expect(below.paths).toEqual(['restored-attachments/people/photo.jpg', 'restored-attachments/s.bin']);
    expect(below.omitted.join()).toContain('The files that belong there stay in this backup');
    if (process.platform !== 'win32') {
      put(root, { 'store/a\\b/photo.jpg': 'p' });
      const odd = collect(root, [{ id: 'exclude', local_path: join(root, 'store/a\\b') }], { config, skip: ['exclude'] });
      expect(odd.paths).toHaveLength(3);
      expect(odd.omitted.join()).toContain('The files that belong there stay in this backup');
    }
    put(root, { 'restored-sources/kept.md': 'k' });
    expect(collect(root, [{ id: 'big', local_path: join(root, 'restored-sources') }], { skip: ['big'] }).paths).toEqual([]);
    expect(() => collect(root, sources, { skip: ['w', 'typo'] })).toThrow('No source with a folder of its own is called typo');
  });

  test('a disk that refuses the larger archive still gets the database, and the backup says so', async () => {
    const root = mkdtempSync(join(temporary, 'limit-'));
    put(root, { 'v/a.md': 'a' });
    const outside = collect(root, [{ id: 'v', local_path: join(root, 'v') }]);
    const refuse = (code: string) => publishWithOutside(outside, root, {} as never, async given => {
      if (given.files.length) throw Object.assign(new Error(code), { code });
      return given;
    });
    expect(await refuse('EFBIG')).toMatchObject({ files: [], managed: [], sources: {} });
    expect((await refuse('ENOSPC')).omitted.join()).toContain('No source files and no local attachments from outside the managed folders are in this backup');
    await expect(refuse('EIO')).rejects.toThrow('EIO');
  });
});

describe('backup after backup on PGLite', () => {
  /** A brain with one source outside, and an in-agent install receipt when `installed`. */
  async function brain(root: string, folder: string, installed: boolean): Promise<void> {
    mkdirSync(join(root, '.gbrain'), { recursive: true });
    const database = join(root, '.gbrain', 'brain.pglite');
    await withEngine(root, async engine => {
      await engine.initSchema();
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('notes', 'notes', $1, '{}')`, [folder]);
    });
    writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: database, embedding_disabled: true }));
    if (!installed) return;
    put(root, { 'memory/a.md': 'managed' });
    writeInstallReceipt({ format_version: 1, installation_id: crypto.randomUUID(), root, harness: 'grok-bot', source_id: 'default', database_path: database, state: 'ready', initialized: true, adopted: false,
      managed_paths: ['memory'], owned_files: {}, native: { skill_id: 's', routine_id: 'r', verification: 'unverified' }, search_mode_confirmation_required: false, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  }
  const archived = (archive: string): string[] => readBackupManifest(archive).entries.map(e => e.path).filter(path => path.startsWith('files/restored'));

  test.each([false, true])('the files stay in every later backup and none fails (in-agent install: %p)', async installed => {
    const at = (name: string): string => join(temporary, `cycle-${installed}-${name}`);
    const [first, second, third] = [at('1'), at('2'), at('3')];
    put(at('folder'), { 'a.md': 'a', 'picture.bin': 'p', ...(process.platform === 'win32' ? {} : { 'What now?.md': 'odd' }) });
    const files = tree(at('folder'));
    await brain(first, at('folder'), installed);
    await createBackup({ output: `${first}.bak`, root: first });
    await restoreBackup({ archive: `${first}.bak`, into: second });
    // Not connected yet.
    await createBackup({ output: `${second}.bak`, root: second });
    expect(archived(`${second}.bak`)).toEqual(archived(`${first}.bak`));
    // Connected to the restored folder, then restored again.
    await withEngine(second, engine => engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'notes'`, [join(second, 'restored-sources', 'notes')]));
    await createBackup({ output: `${second}-connected.bak`, root: second });
    await restoreBackup({ archive: `${second}-connected.bak`, into: third });
    expect(tree(join(third, 'restored-sources-2', 'notes'))).toEqual(files);
    const last = await createBackup({ output: `${third}.bak`, root: third });
    expect(archived(`${third}.bak`)).toHaveLength(Object.keys(files).length);
    expect((last.manifest.sources as Array<Record<string, unknown>>).find(s => s.id === 'notes')!.archived_files).toBe('restored-sources/notes');
    // The folder can go once its files are elsewhere.
    rmSync(join(third, 'restored-sources-2'), { recursive: true });
    const gone = await createBackup({ output: `${third}-gone.bak`, root: third });
    expect((gone.manifest.omitted as string[]).join()).toContain('External source notes: ');
  }, 180_000);
});

test('a file or folder can be copied out of a backup under the name the restore prints', async () => {
  const at = mkdtempSync(join(temporary, 'extract-')), archive = join(at, 'x.bak');
  put(at, { a: 'first', b: 'second', c: 'third' });
  const write = (names: Record<string, string>, output = archive) => writeBackupArchive(output, { source_names: names }, [
    { path: 'database.tar', file: join(at, 'a') }, { path: 'files/s/.git/HEAD', file: join(at, 'b') }, { path: 'files/s/.git/refs/x', file: join(at, 'c') }, { path: 'files/restored-names/1-_env', file: join(at, 'b') }]);
  await write({ 'restored-names/1-_env': 's/What now?/.env' });
  expect(extractFromBackup(archive, 's/.git', join(at, 'git')).files).toBe(2);
  expect([readFileSync(join(at, 'git/HEAD'), 'utf8'), readFileSync(join(at, 'git/refs/x'), 'utf8')]).toEqual(['second', 'third']);
  extractFromBackup(archive, 's/What now?/.env', join(at, 'env'));
  expect(readFileSync(join(at, 'env'), 'utf8')).toBe('second');
  expect(() => extractFromBackup(archive, 's/.gi', join(at, 'none'))).toThrow('is not in this backup');
  expect(() => extractFromBackup(archive, 's/.git', join(at, 'git'))).toThrow('already exists');
  // What appears at the output while the files are copied stays, and so does nothing of ours beside it.
  const own = (to: string, name: string) => () => put(to, { [name]: 'my own' });
  expect(() => extractFromBackup(archive, 's/.git', join(at, 'late-folder'), own(at, 'late-folder/mine'))).toThrow('already exists');
  expect(tree(join(at, 'late-folder'))).toEqual({ mine: Buffer.from('my own').toString('base64') });
  expect(() => extractFromBackup(archive, 's/What now?/.env', join(at, 'late-file'), own(at, 'late-file'))).toThrow('already exists');
  expect(readFileSync(join(at, 'late-file'), 'utf8')).toBe('my own');
  expect(readdirSync(at).filter(name => name.startsWith('.gbrain-extract-'))).toEqual([]);
  if (process.platform !== 'win32') {
    await write({ 'restored-names/1-_env': 's/.git/a\\b' }, join(at, 'backslash'));
    expect(extractFromBackup(join(at, 'backslash'), 's/.git', join(at, 'with-backslash')).files).toBe(3);
    expect(readFileSync(join(at, 'with-backslash', 'a\\b'), 'utf8')).toBe('second');
  }
  // A name in a crafted backup cannot lead out of the new folder.
  await write({ 'restored-names/1-_env': 's/../../escaped' }, join(at, 'crafted'));
  expect(() => extractFromBackup(join(at, 'crafted'), 's', join(at, 'crafted-out'))).toThrow('Invalid file name inventory');
  expect([existsSync(join(at, 'crafted-out')), existsSync(join(temporary, 'escaped'))]).toEqual([false, false]);
  const bytes = readFileSync(archive);
  bytes[bytes.length - 1]! ^= 1;
  writeFileSync(join(at, 'damaged'), bytes);
  expect(() => extractFromBackup(join(at, 'damaged'), 's/What now?/.env', join(at, 'bad'))).toThrow('checksum mismatch');
  expect(existsSync(join(at, 'bad'))).toBe(false);
});

test.skipIf(process.platform === 'win32')('a source with only odd names still has its place in the backup', () => {
  const root = mkdtempSync(join(temporary, 'odd-'));
  put(root, { 'v/What now?.md': 'odd' });
  expect(collect(root, [{ id: 'v', local_path: join(root, 'v') }]).sources).toEqual({ v: 'restored-sources/v' });
});

test.skipIf(process.platform === 'win32')('a source file with a very long path does not stop the restore, and its bytes come back', async () => {
  const root = join(temporary, 'long'), folder = join(temporary, 'long-folder'), part = 'n'.repeat(200);
  put(folder, { 'a.md': 'a' });
  // As long as this system lets a path be; the restore needs room for its own folders in front of it.
  const limit = process.platform === 'darwin' ? 1000 : 4080;
  let deep = '';
  while (join(folder, deep, part, 'deep.md').length < limit) deep = join(deep, part);
  put(folder, { [join(deep, 'deep.md')]: '# Deep\n' });
  mkdirSync(join(root, '.gbrain'), { recursive: true });
  await withEngine(root, async engine => {
    await engine.initSchema();
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('notes', 'notes', $1, '{}')`, [folder]);
  });
  writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(root, '.gbrain', 'brain.pglite'), embedding_disabled: true }));
  await createBackup({ output: `${root}.bak`, root });
  const into = join(temporary, `long-restored-${'r'.repeat(100)}`);
  await restoreBackup({ archive: `${root}.bak`, into });
  expect(readFileSync(join(into, 'restored-sources', 'notes', 'a.md'), 'utf8')).toBe('a');
  const kept = [join(into, 'restored-names'), join(into, 'restored-sources')].filter(existsSync).flatMap(at => Object.values(tree(at)));
  expect(kept.sort()).toEqual(Object.values(tree(folder)).sort());
}, 180_000);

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
  const again = await createBackup({ output: `${into}.gbrain-backup`, root: into, addon });
  expect(again.manifest.entries.filter(e => e.path.startsWith('files/restored'))).toHaveLength(2);
});
