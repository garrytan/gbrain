/**
 * #13398: `gbrain repair import-originals` gives back the text of notes that an older gbrain rewrote when it imported them.
 * Fails when: it misses an earlier text, alters its bytes, looks for a note in the wrong folder, writes anywhere but the new
 * folder, accepts a folder a sync would import or a commit would share (also one a link leads to while it runs), reads or writes outside
 * the source and the new folder, migrates the database for a flag it refuses, shows the notes of a removed source under a reused
 * id, stops at one note, says there is nothing to recover when there was, or answers a member.
 * PGLite always; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseRepairArgs } from '../src/commands/repair.ts';
import { importOriginalsLines, runRepairImportOriginals } from '../src/commands/repair-import-originals.ts';
import { performSync } from '../src/commands/sync.ts';
import { isCliReadOnlyConnect } from '../src/core/cli-read-only.ts';
import { importManagedFile } from '../src/core/persistence/import-mutations.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { withEnv } from './helpers/with-env.ts';

const S = 'notes-example';
const backends = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];
const NOTES: Record<string, string> = {
  'notes/bom.md': '\uFEFF---\ntitle: Marked\ntype: note\n---\n\nText.\n',
  'notes/plain.md': '# Garden plan\n\nPlant the beans in May.\n',
  'notes/spaces.md': '---\ntitle: Spaces\ntype: note\n---\n\n\n\n    indented code first\n\nEnd without newline   ',
  'notes/windows.md': '---\r\ntitle: Windows note\r\ntype: note\r\n---\r\n\r\nFirst line.\r\n\r\nSecond line.  \r\n',
  'people/alice-example.md': '---\n# reviewed by hand\ntitle: Alice Example\ntype: person\nzip: 02134\nversion: 1.10\n---\n\nWorks at acme-example.\n',
};
/** What an older gbrain left in place of a note. */
const rewritten = (path: string) => `---\ntitle: Rewritten\ntype: note\n---\n\nRewritten ${path}\n`;

interface Vault extends ManagedBrain { dir: string; out: string; write(path: string, text: string): void; read(path: string): string }
const vault = (url: string | undefined, run: (v: Vault) => Promise<void>) => managedBrain(async brain => {
  const dir = join(brain.root, '..', 'vault');
  const write = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  for (const [path, text] of Object.entries(NOTES)) write(path, text);
  expect(await runManagedSourceLifecycle(brain.engine, { operation: 'add', sourceId: S, path: dir })).toMatchObject({ state: 'committed' });
  await run({ ...brain, dir, out: join(brain.root, '..', 'recovered'), write, read: path => readFileSync(join(dir, path), 'utf8') });
}, { databaseUrl: url });
const sync = (v: Vault) => performSync(v.engine, { sourceId: S, noPull: true, noEmbed: true });

describe.each(backends.map(url => [url ? 'postgres' : 'pglite', url] as const))('gbrain repair import-originals (%s)', (_name, url) => {
  test('gives back the bytes a re-rendering import replaced, and a sync keeps them', () => vault(url, async v => {
    await sync(v);
    const paths = Object.keys(NOTES);
    expect(await runRepairImportOriginals(v.engine, { source: S })).toMatchObject({ originals: [], out: null });
    for (const path of paths) v.write(path, rewritten(path));
    await sync(v);
    const before = paths.map(v.read);
    expect(await runRepairImportOriginals(v.engine, { source: S })).toMatchObject({ out: null, originals: paths.map(path => ({ path, note: 'differs' })) });
    expect(existsSync(v.out)).toBe(false);
    const found = await runRepairImportOriginals(v.engine, { source: S, out: v.out });
    expect(found.originals.map(({ path, exact }) => ({ path, exact }))).toEqual(paths.map(path => ({ path, exact: true })));
    expect(importOriginalsLines(found).join('\n')).toContain(`exact bytes: ${v.out}`);
    expect(paths.map(v.read)).toEqual(before);
    expect(statSync(v.out).mode & 0o777).toBe(0o700);
    for (const { path, written } of found.originals) {
      expect(readFileSync(written!, 'utf8')).toBe(NOTES[path]!);
      expect(statSync(written!).mode & 0o777).toBe(0o600);
      v.write(path, readFileSync(written!, 'utf8'));
    }
    await sync(v);
    for (const path of paths) expect(v.read(path)).toBe(NOTES[path]!);
    rmSync(join(v.dir, 'notes/plain.md'));
    expect((await runRepairImportOriginals(v.engine, { source: S })).originals).toContainEqual(expect.objectContaining({ path: 'notes/plain.md', note: 'missing' }));
  }), 180_000);

  test('writes only to a folder that does not exist yet and is outside every source', () => vault(url, async v => {
    await sync(v);
    v.write('notes/plain.md', rewritten('notes/plain.md'));
    mkdirSync(v.out);
    await expect(runRepairImportOriginals(v.engine, { source: S, out: v.out })).rejects.toThrow('already exists');
    for (const name of ['recovered', '..drafts', 'notes/recovered']) {
      await expect(runRepairImportOriginals(v.engine, { source: S, out: join(v.dir, name) })).rejects.toThrow('inside the source folder');
      expect(existsSync(join(v.dir, name))).toBe(false);
    }
    await expect(runRepairImportOriginals(v.engine, { source: S, out: join(v.out, 'a/b') })).rejects.toThrow('parent folder does not exist');
  }), 180_000);

  test('finds a note where it is when its page is named after a folder above the source', () => vault(url, async v => {
    v.write('scoped.md', 'Text without a header.\n');
    expect(await importManagedFile(v.engine, join(v.dir, 'scoped.md'), 'vault/scoped.md', { sourceId: S, noEmbed: true, slugRoot: dirname(v.dir) })).toMatchObject({ slug: 'vault/scoped', status: 'imported' });
    expect((await runRepairImportOriginals(v.engine, { source: S })).originals).toEqual([]);
    v.write('scoped.md', rewritten('scoped.md'));
    expect((await runRepairImportOriginals(v.engine, { source: S })).originals).toMatchObject([{ path: 'scoped.md', note: 'differs' }]);
  }), 180_000);

  test('does not show the notes of a removed source when another folder is registered under its id', () => vault(url, async v => {
    await sync(v);
    expect(await runManagedSourceLifecycle(v.engine, { operation: 'remove', sourceId: S, confirmDestructive: true })).toMatchObject({ state: 'committed' });
    const other = join(v.root, '..', 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'only.md'), 'Another folder.\n');
    expect(await runManagedSourceLifecycle(v.engine, { operation: 'add', sourceId: S, path: other })).toMatchObject({ state: 'committed' });
    expect(await v.engine.executeRaw(`SELECT 1 FROM persistence_requests WHERE source_id=$1 AND intent->>'path'='notes/plain.md'`, [S])).not.toEqual([]);
    expect(await runRepairImportOriginals(v.engine, { source: S, out: v.out })).toMatchObject({ originals: [], out: null });
    expect(existsSync(v.out)).toBe(false);
  }), 180_000);

  test('gives back an uncommitted note of a Git checkout, and leaves committed text to the Git history', () => managedBrain(async brain => {
    const git = (...args: string[]) => execFileSync('git', ['-C', brain.root, '-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { stdio: 'pipe' });
    const file = (path: string) => join(brain.root, path);
    const working = () => performSync(brain.engine, { sourceId: 'default', noPull: true, noEmbed: true, workingTree: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(file('committed.md'), NOTES['notes/plain.md']!);
    git('add', 'committed.md');
    git('commit', '-qm', 'notes');
    const drafts = { 'draft.md': NOTES['people/alice-example.md']!, 'windows.md': NOTES['notes/windows.md']! };
    for (const [path, text] of Object.entries(drafts)) writeFileSync(file(path), text);
    await working();
    for (const path of ['committed.md', ...Object.keys(drafts)]) writeFileSync(file(path), rewritten(path));
    const out = join(brain.root, '..', 'recovered');
    const { originals } = await runRepairImportOriginals(brain.engine, { source: 'default', out });
    expect(originals.map(({ path, exact }) => ({ path, exact }))).toEqual(Object.keys(drafts).map(path => ({ path, exact: true })));
    for (const { path, written } of originals) expect(readFileSync(written!, 'utf8')).toBe(drafts[path as keyof typeof drafts]);
    expect(importOriginalsLines({ kind: 'import-originals', source_id: 'default', originals: [], out: null }).join('\n')).toContain('Git history');
    for (const name of ['new', 'notes']) await expect(runRepairImportOriginals(brain.engine, { source: 'default', out: file(name) })).rejects.toThrow('nothing was written');
  }, { databaseUrl: url }), 180_000);

  test('knows the folder of a default source that records none itself, and refuses to write into it', () => managedBrain(async brain => {
    const file = join(brain.root, 'same.md');
    writeFileSync(file, 'Unchanged.\n');
    await importManagedFile(brain.engine, file, 'same.md', { sourceId: 'default', noEmbed: true });
    expect((await runRepairImportOriginals(brain.engine, { source: 'default' })).originals).toEqual([]);
    const configured = join(brain.root, '..', 'configured');
    mkdirSync(configured);
    await brain.engine.setConfig('sync.repo_path', configured);
    for (const folder of [brain.root, configured]) {
      await expect(runRepairImportOriginals(brain.engine, { source: 'default', out: join(folder, 'recovered') })).rejects.toThrow('inside the source folder');
      expect(existsSync(join(folder, 'recovered'))).toBe(false);
    }
  }, { databaseUrl: url, setup: async ({ engine, root }) => {
    await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
    await engine.setConfig('sync.repo_path', root);
  } }), 180_000);

  test('refuses the folder of a source that is missing right now, and the rest of its Git checkout', () => vault(url, async v => {
    await sync(v);
    rmSync(v.dir, { recursive: true });
    await expect(runRepairImportOriginals(v.engine, { source: S, out: v.dir })).rejects.toThrow('inside the source folder');
    expect(existsSync(v.dir)).toBe(false);
    const team = join(v.root, '..', 'shared', 'notes');
    mkdirSync(team, { recursive: true });
    expect(await runManagedSourceLifecycle(v.engine, { operation: 'add', sourceId: 'team-example', path: team })).toMatchObject({ state: 'committed' });
    rmSync(dirname(team), { recursive: true });
    await expect(runRepairImportOriginals(v.engine, { source: S, out: dirname(team) })).rejects.toThrow('would hold the source folder');
    expect(existsSync(dirname(team))).toBe(false);
    const checkout = join(v.root, '..', 'checkout');
    mkdirSync(join(checkout, 'docs'), { recursive: true });
    writeFileSync(join(checkout, 'docs/page.md'), 'A page.\n');
    const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { stdio: 'pipe' });
    for (const args of [['init', '-q', '-b', 'main'], ['add', 'docs/page.md'], ['commit', '-qm', 'docs']]) git(...args);
    expect(await runManagedSourceLifecycle(v.engine, { operation: 'add', sourceId: 'docs-example', path: join(checkout, 'docs') })).toMatchObject({ state: 'committed' });
    await expect(runRepairImportOriginals(v.engine, { source: S, out: join(checkout, 'recovered') })).rejects.toThrow('Git checkout');
    rmSync(join(checkout, 'docs'), { recursive: true });
    await expect(runRepairImportOriginals(v.engine, { source: S, out: join(checkout, 'recovered') })).rejects.toThrow('Git checkout');
  }), 180_000);

  test('does not follow a folder or link that appears at --out or inside it while it runs', () => vault(url, async v => {
    await sync(v);
    for (const path of ['notes/plain.md', 'notes/spaces.md']) v.write(path, rewritten(path));
    const elsewhere = join(v.root, '..', 'elsewhere');
    mkdirSync(join(elsewhere, 'parent'), { recursive: true });
    /** The command with `change` done when it asks for the `nth` text. */
    const during = (out: string, nth: number, change: () => void) => {
      let asked = 0;
      return runRepairImportOriginals(new Proxy(v.engine, { get: (engine, key) => key !== 'executeRaw' ? Reflect.get(engine, key, engine)
        : (query: string, params?: unknown[]) => { if (query.includes('AS content FROM persistence_requests') && ++asked === nth) change(); return engine.executeRaw(query, params); } }), { source: S, out });
    };
    const notes = () => readdirSync(v.dir, { recursive: true }).length, before = notes();
    await expect(during(v.out, 1, () => symlinkSync(v.dir, v.out))).rejects.toThrow('already exists');
    rmSync(v.out);
    await expect(during(v.out, 1, () => mkdirSync(v.out, { mode: 0o777 }))).rejects.toThrow('already exists');
    expect(readdirSync(v.out)).toEqual([]);
    rmSync(v.out, { recursive: true });
    symlinkSync(join(elsewhere, 'not-there'), v.out);
    await expect(runRepairImportOriginals(v.engine, { source: S, out: v.out })).rejects.toThrow('already exists');
    rmSync(v.out);
    const parent = join(v.root, '..', 'parent');
    mkdirSync(parent);
    await expect(during(join(parent, 'recovered'), 1, () => { rmSync(parent, { recursive: true }); symlinkSync(v.dir, parent); })).rejects.toThrow('inside the source folder');
    expect(notes()).toBe(before);
    await expect(during(v.out, 2, () => { rmSync(join(v.out, 'notes'), { recursive: true }); symlinkSync(elsewhere, join(v.out, 'notes')); })).rejects.toThrow('is a link now');
    expect(readdirSync(elsewhere, { recursive: true }).filter(name => statSync(join(elsewhere, String(name))).isFile())).toEqual([]);
  }), 180_000);

  test('reads and writes nothing outside the source and the new folder for a journal row that names such a path', () => vault(url, async v => {
    await sync(v);
    writeFileSync(join(v.dir, '..', 'outside.md'), 'Outside.\n');
    const [row] = await v.engine.executeRaw<{ id: string }>(`SELECT id::text AS id FROM persistence_requests WHERE source_id=$1 AND intent->>'path'='notes/plain.md'`, [S]);
    const rows = (path: string, hash: string) => new Proxy(v.engine, { get: (engine, key) => key !== 'executeRaw' ? Reflect.get(engine, key, engine)
      : (query: string, params?: unknown[]) => query.includes('DISTINCT ON') ? Promise.resolve([{ id: row!.id, path, hash, at: '2026-12-01T00:00:00Z' }]) : engine.executeRaw(query, params) });
    for (const [path, hash] of [['../outside.md', 'a'.repeat(64)], ['/outside.md', 'a'.repeat(64)], ['notes/plain.md', '/../../x']] as const) {
      for (const out of [undefined, v.out]) await expect(runRepairImportOriginals(rows(path, hash), { source: S, ...(out ? { out } : {}) })).rejects.toThrow('names no note inside the source folder');
    }
    expect(existsSync(v.out)).toBe(false);
    rmSync(join(v.dir, 'notes/plain.md'));
    mkdirSync(join(v.dir, 'notes/plain.md'));
    expect((await runRepairImportOriginals(v.engine, { source: S })).originals).toMatchObject([{ path: 'notes/plain.md', note: 'missing' }]);
  }), 180_000);

  test('writes a note with a long name, and says when a text was deleted while it ran', () => vault(url, async v => {
    const long = `notes/${'n'.repeat(240)}.md`;
    v.write(long, 'A long name.\n');
    await sync(v);
    for (const path of [long, 'notes/plain.md']) v.write(path, rewritten(path));
    const { originals } = await runRepairImportOriginals(v.engine, { source: S, out: v.out });
    expect(originals.map(({ path, exact }) => ({ path, exact }))).toEqual([long, 'notes/plain.md'].map(path => ({ path, exact: true })));
    let kept = 1;
    const deletes = new Proxy(v.engine, { get: (engine, key) => key !== 'executeRaw' ? Reflect.get(engine, key, engine)
      : (query: string, params?: unknown[]) => query.includes('AS content FROM persistence_requests') && kept-- <= 0 ? Promise.resolve([]) : engine.executeRaw(query, params) });
    const partly = await runRepairImportOriginals(deletes, { source: S, out: `${v.out}-2` });
    expect(partly.originals.map(({ path, written }) => ({ path, written: !!written }))).toEqual([{ path: long, written: true }, { path: 'notes/plain.md', written: false }]);
    expect(importOriginalsLines(partly).join('\n')).toContain('1 text(s) were not written');
    const none = await runRepairImportOriginals(deletes, { source: S, out: `${v.out}-3` });
    expect(importOriginalsLines(none).join('\n')).toContain('Nothing was written.\n2 text(s) were not written');
    expect(existsSync(`${v.out}-3`)).toBe(false);
  }), 180_000);

  test('is refused for a member, listing or writing', () => vault(url, async v => {
    await sync(v);
    v.write('notes/plain.md', rewritten('notes/plain.md'));
    await withEnv({ GBRAIN_ENFORCED_MEMBER: 'alice-example' }, async () => {
      for (const opts of [{ source: S }, { source: S, out: v.out }]) await expect(runRepairImportOriginals(v.engine, opts)).rejects.toThrow('GBRAIN_ENFORCED_MEMBER');
    });
    expect(existsSync(v.out)).toBe(false);
  }), 180_000);
});

test('the command takes a source and never --apply', () => {
  expect(parseRepairArgs(['import-originals', '--source', S, '--out', '/tmp/new'])).toMatchObject({ kind: 'import-originals', source: S, out: '/tmp/new' });
  expect(() => parseRepairArgs(['import-originals'])).toThrow('--source');
  expect(() => parseRepairArgs(['import-originals', '--source', S, '--apply'])).toThrow('--apply');
  for (const flag of ['--apply', '--yes']) for (const args of [['import-originals', '--source', S, flag], [flag, 'import-originals', '--source', S], ['--json', 'import-originals', '--source', S, flag], [`--source=${S}`, 'import-originals', flag], ['--source', S, 'import-originals', flag]]) {
    expect(() => parseRepairArgs(args)).toThrow(`${flag} does not apply to gbrain repair import-originals`);
    expect({ args, readOnly: isCliReadOnlyConnect('repair', args) }).toEqual({ args, readOnly: true });
  }
  for (const flag of ['--source', '--slug', '--session', '--principal']) for (const args of [['file-drift', flag, 'import-originals', '--apply'], [flag, 'import-originals', 'agent-session-facts', '--apply', '--yes']]) {
    expect({ args, readOnly: isCliReadOnlyConnect('repair', args) }).toEqual({ args, readOnly: false });
  }
});
