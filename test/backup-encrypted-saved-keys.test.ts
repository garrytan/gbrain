/** A PGLite backup takes the encrypted saved keys along, never readable ones, and older archives still restore. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateWrite } from '../src/core/agent-install/state.ts';
import { readBackupArchive, writeBackupArchive } from '../src/core/backup/archive.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { FileVaultBackend, type CredentialEntry } from '../src/core/creds/vault.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { cleanMachines, machine, owner, piped, type Machine } from './helpers/custody-home.ts';

const KEY = 'fake-backup-openai-key-000000';
/** What 0.60.875.0 wrote: 18 entries, each with a website, a user name, a title and how it was saved. The OpenAI one gets another name, because KEY has that. */
const OLDER = Object.values<CredentialEntry>(JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'credentials-0.60.875.json'), 'utf8')).credentials)
  .map(entry => entry.id === 'openai:default' ? { ...entry, id: 'anthropic:default', provider: 'anthropic' } : entry);
const details = ({ meta }: { meta: object }) => { const { url, username, title, saved_as } = meta as Record<string, unknown>; return [url, username, title, saved_as]; };
const NOTE = '# A note in a folder of its own\n';
let a: Machine;
const file = (home: string) => join(home, '.gbrain', 'credentials.json');

beforeAll(async () => {
  a = machine();
  mkdirSync(a.gbrain, { recursive: true, mode: 0o700 });
  const database_path = join(a.gbrain, 'brain.pglite');
  privateWrite(join(a.gbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path, embedding_disabled: true }));
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path });
  const notes = join(a.root, 'notes');
  mkdirSync(notes);
  writeFileSync(join(notes, 'note.md'), NOTE);
  try {
    await engine.initSchema();
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', ['notes', notes]);
  } finally { await engine.disconnect(); }
  await new FileVaultBackend(file(a.home)).put({ id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: '2026-01-01T00:00:00.000Z' } });
  for (const entry of OLDER) await new FileVaultBackend(file(a.home)).put(entry);
});
afterAll(cleanMachines);

test('readable saved keys stay out of the backup and are named, and it restores without them', async () => {
  const output = join(a.root, 'plain.gbrain-backup');
  const { manifest } = await createPgliteBackup({ output, root: a.home });
  expect(JSON.stringify(manifest)).not.toContain(KEY);
  expect(readFileSync(output).includes(KEY)).toBe(false);
  expect(manifest).not.toHaveProperty('saved_keys');
  expect((manifest as unknown as { omitted: string[] }).omitted.join('\n')).toContain('(.gbrain/credentials.json) are not included');
  const into = join(a.root, 'restored-plain');
  await restorePgliteBackup({ archive: output, into });
  expect(existsSync(file(into))).toBe(false);
}, 120_000);

test('encrypted saved keys come back on another computer with the recovery key and its owner\'s yes', async () => {
  const keyFile = join(a.root, 'recovery.key'), unchecked = '--allow-unchecked-destination'; // the helper opens no brain to ask for its sources
  expect((await a.run(['init', '--recovery-out', keyFile, unchecked])).exit).toBe(0);
  const key = readFileSync(keyFile, 'utf8').trim();
  rmSync(keyFile);
  expect((await a.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
  const output = join(a.root, 'brain.gbrain-backup'), custody = join(a.root, 'custody.age');
  await createPgliteBackup({ output, root: a.home });
  const work = join(a.root, 'opened');
  mkdirSync(work);
  expect(JSON.stringify(await readBackupArchive(output, work))).not.toContain(KEY);
  const { bundle_sha256 } = (await a.run(['backup', '--out', custody])).json;

  const b = machine();
  rmSync(b.home, { recursive: true });
  await restorePgliteBackup({ archive: output, into: b.home });
  expect(statSync(file(b.home)).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(b.home, 'restored-sources', 'notes', 'note.md'), 'utf8')).toBe(NOTE);
  // The computer that made the backup still has its machine key, and the restored file stays closed all the same.
  expect((await new FileVaultBackend(file(a.home)).get('openai:default'))!.secret.token).toBe(KEY);
  await expect(new FileVaultBackend(file(b.home)).list()).rejects.toMatchObject({ code: 'vault_key_unavailable' });

  const restore = ['restore', custody, '--recovery-key-stdin'];
  const plan = (await b.run(restore, piped(key))).json;
  expect((await b.run([...restore, unchecked, '--apply', '--expect', plan.hash], piped(key))).json).toMatchObject({ ok: true });
  const accept = ['accept', 'saved-keys', '--bundle-sha256', bundle_sha256];
  const preview = (await b.run(accept)).json;
  expect((await b.run([...accept, '--apply', '--expect', preview.hash], owner)).exit).toBe(0);
  const there = new FileVaultBackend(file(b.home));
  expect((await there.get('openai:default'))!.secret.token).toBe(KEY);
  expect(OLDER.filter(entry => details(entry).every(value => typeof value === 'string'))).toHaveLength(18);
  for (const entry of OLDER) {
    const back = (await there.get(entry.id))!;
    expect([entry.id, back.secret, details(back)]).toEqual([entry.id, entry.secret, details(entry)]);
  }
}, 180_000);

test('an archive with changed saved keys is refused', async () => {
  const work = join(a.root, 'changed');
  mkdirSync(work);
  const manifest = await readBackupArchive(join(a.root, 'brain.gbrain-backup'), work);
  const { format_version: _version, entries, ...metadata } = manifest;
  const saved = metadata.saved_keys as { file: string; sha256: string };
  const changed = join(a.root, 'changed.gbrain-backup');
  await writeBackupArchive(changed, { ...metadata, saved_keys: { ...saved, file: saved.file.replace('"body": "', '"body": "A') } }, entries.map(entry => ({ path: entry.path, file: join(work, entry.path) })));
  await expect(restorePgliteBackup({ archive: changed, into: join(a.root, 'never') })).rejects.toThrow('Invalid saved keys');
  expect(existsSync(join(a.root, 'never', '.gbrain'))).toBe(false);
}, 120_000);

test('a damaged saved-keys file is not passed on', async () => {
  const good = JSON.parse(readFileSync(file(a.home), 'utf8'));
  writeFileSync(join(a.root, 'good.json'), JSON.stringify(good));
  const broken = [JSON.stringify({ ...good, body: '' }), JSON.stringify({ ...good, body: good.body.slice(0, -8) }), JSON.stringify(good).slice(0, -20)];
  for (const [index, text] of broken.entries()) {
    writeFileSync(file(a.home), text);
    const { manifest } = await createPgliteBackup({ output: join(a.root, `damaged-${index}.gbrain-backup`), root: a.home });
    expect(manifest).not.toHaveProperty('saved_keys');
    expect((manifest as unknown as { omitted: string[] }).omitted.join('\n')).toContain('the file is damaged');
  }
}, 120_000);

test('saved keys that this computer cannot open go along and are named as not checked', async () => {
  const kept = readFileSync(join(a.root, 'good.json'), 'utf8');
  writeFileSync(file(a.home), kept);
  rmSync(a.keys, { recursive: true });
  const { manifest } = await createPgliteBackup({ output: join(a.root, 'unchecked.gbrain-backup'), root: a.home });
  expect(manifest).toHaveProperty('saved_keys');
  expect((manifest as unknown as { omitted: string[] }).omitted.join('\n')).toContain('could not check that they open');
}, 120_000);
