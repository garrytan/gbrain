/** A PGLite backup takes the encrypted saved keys along, never readable ones, and older archives still restore. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateWrite } from '../src/core/agent-install/state.ts';
import { readBackupArchive } from '../src/core/backup/archive.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { isSealedVault } from '../src/core/creds/vault-seal.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { cleanMachines, machine, owner, piped, type Machine } from './helpers/custody-home.ts';

const KEY = 'fake-backup-openai-key-000000';
let a: Machine;
const file = (home: string) => join(home, '.gbrain', 'credentials.json');

beforeAll(async () => {
  a = machine();
  mkdirSync(a.gbrain, { recursive: true, mode: 0o700 });
  const database_path = join(a.gbrain, 'brain.pglite');
  privateWrite(join(a.gbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path, embedding_disabled: true }));
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path });
  try { await engine.initSchema(); } finally { await engine.disconnect(); }
  await new FileVaultBackend(file(a.home)).put({ id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: '2026-01-01T00:00:00.000Z' } });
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
  expect(readFileSync(file(b.home), 'utf8')).toBe(readFileSync(file(a.home), 'utf8'));
  expect(statSync(file(b.home)).mode & 0o777).toBe(0o600);
  rmSync(a.keys, { recursive: true });
  await expect(new FileVaultBackend(file(b.home)).list()).rejects.toMatchObject({ code: 'vault_key_unavailable' });

  const restore = ['restore', custody, '--recovery-key-stdin'];
  const plan = (await b.run(restore, piped(key))).json;
  expect((await b.run([...restore, unchecked, '--apply', '--expect', plan.hash], piped(key))).json).toMatchObject({ ok: true });
  const accept = ['accept', 'saved-keys', '--bundle-sha256', bundle_sha256];
  const preview = (await b.run(accept)).json;
  expect((await b.run([...accept, '--apply', '--expect', preview.hash], owner)).exit).toBe(0);
  expect((await new FileVaultBackend(file(b.home)).get('openai:default'))!.secret.token).toBe(KEY);
}, 180_000);

test('a damaged saved-keys file is not passed on', async () => {
  const good = JSON.parse(readFileSync(file(a.home), 'utf8'));
  writeFileSync(file(a.home), JSON.stringify({ ...good, body: '' }));
  expect(isSealedVault(readFileSync(file(a.home), 'utf8'))).toBe(false);
  const { manifest } = await createPgliteBackup({ output: join(a.root, 'damaged.gbrain-backup'), root: a.home });
  expect(manifest).not.toHaveProperty('saved_keys');
}, 120_000);
