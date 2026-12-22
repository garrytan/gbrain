/**
 * #13398: `gbrain repair import-originals` gives back the text of notes that an older gbrain rewrote when it imported them.
 * Fails when: it misses an earlier text, alters its bytes, looks for a note in the wrong folder, writes anywhere but the new
 * folder, accepts a folder a sync would import, shows the notes of a removed source under a reused id, or answers a member.
 * PGLite always; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseRepairArgs } from '../src/commands/repair.ts';
import { importOriginalsLines, runRepairImportOriginals } from '../src/commands/repair-import-originals.ts';
import { performSync } from '../src/commands/sync.ts';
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
});
