/**
 * `gbrain doctor` names pointers in the notes folders whose stored file is gone (#13447).
 *
 * 1. Protects: a person hears that a file he moved to the file storage can't be opened any more, instead of finding out when he needs it.
 * 2. Fails when: such a pointer goes unnamed, or a healthy, foreign or handwritten one, or a storage that doesn't answer, is called a loss.
 * 3. A remote caller never gets the check, because it names files.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Check } from '../src/commands/doctor.ts';
import { storedFilePointersEntry as entry } from '../src/commands/doctor/checks/stored-file-pointers.ts';
import { readRedirectPointer } from '../src/commands/files-redirect-checks.ts';
import { runFiles } from '../src/commands/files.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: BrainEngine, root: string, home: string, store: string, notes: string;
const put = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); return path; };
const setStorage = (storage: object | null) => put(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', ...(storage ? { storage } : {}) }));
const doctor = (ctx: object = {}) => withEnv({ GBRAIN_HOME: home }, async () => {
  const context = { engine, args: [], ...ctx } as never;
  const [check] = await entry.run(context) as Check[];
  expect(entry.appliesTo!(context)).toBe(!!check);
  return check ?? null;
});
async function files(...args: string[]) {
  const spies = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})];
  try { await withEnv({ GBRAIN_HOME: home }, () => runFiles(engine, args)); } finally { spies.forEach(spy => spy.mockRestore()); }
}
const pointer = (path: string, bucket = 'files') => `target: local://${bucket}/${path}\nbucket: ${bucket}\nstorage_path: ${path}\nhash: sha256:${'a'.repeat(64)}\n`;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' });
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-pointers-'));
  [home, store, notes] = [join(root, 'home'), join(root, 'store'), join(root, 'notes')];
  mkdirSync(store); mkdirSync(notes);
  setStorage({ backend: 'local', bucket: 'files', localPath: store });
  await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [notes]);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

test('a pointer whose stored file is gone is named, one that still has it is not', async () => {
  put(join(notes, 'plan', 'scan.mp4'), 'scan'); put(join(notes, 'plan', 'talk.mp4'), 'talk');
  await files('mirror', notes);
  await files('redirect', notes);
  expect(await doctor()).toMatchObject({ status: 'ok', details: { checked: 2, complete: true, missing: 0 } });

  const gone = readRedirectPointer(join(notes, 'plan', 'scan.mp4.redirect.yaml'))!.fields.storage_path!;
  rmSync(join(store, gone));
  const check = (await doctor())!;
  expect(check).toMatchObject({ status: 'warn', details: { checked: 2, missing: 1, samples: [{ source_id: 'default', file: 'plan/scan.mp4.redirect.yaml', storage_path: gone }] } });
  expect(check.message).toContain('default:plan/scan.mp4.redirect.yaml');
  expect(check.message).not.toContain('talk.mp4');

  put(join(notes, 'plan', 'scan.mp4'), 'scan');
  expect(await doctor()).toMatchObject({ status: 'ok' });
});

test('a pointer to another storage, a handwritten file and a hidden folder are no loss', async () => {
  put(join(notes, 'other.mp4.redirect.yaml'), pointer('other.mp4', 'another-bucket'));
  put(join(notes, 'own.redirect.yaml'), 'Remember to ask Alice about this one.\n');
  put(join(notes, '.trash', 'old.mp4.redirect.yaml'), pointer('old.mp4'));
  expect(await doctor()).toMatchObject({ status: 'ok', details: { checked: 0, missing: 0 } });
});

test('a storage that is not there or does not answer is unknown, never a loss', async () => {
  put(join(notes, 'scan.mp4.redirect.yaml'), pointer('scan.mp4'));
  renameSync(store, `${store}-unplugged`);
  expect(await doctor()).toMatchObject({ status: 'ok', readiness_state: 'unknown' });
  setStorage({ backend: 's3', bucket: 'files', endpoint: 'http://127.0.0.1:9', region: 'us-east-1', accessKeyId: 'test-key', secretAccessKey: 'test-secret' });
  put(join(notes, 'scan.mp4.redirect.yaml'), pointer('scan.mp4').replace('local://', 's3://'));
  const check = (await doctor())!;
  expect(check.message).toContain('Could not');
  expect(check.message).not.toContain('no longer there');
}, 60_000);

test('it stops at its time limit and says so', async () => {
  put(join(notes, 'scan.mp4.redirect.yaml'), pointer('scan.mp4'));
  expect(await doctor({ entryDeadlineAt: Date.now() - 1 })).toMatchObject({ status: 'ok', readiness_state: 'unknown', details: { complete: false } });
});

test('only the owner gets it, and only with a file storage', async () => {
  put(join(notes, 'scan.mp4.redirect.yaml'), pointer('scan.mp4'));
  expect(entry.ownerOnly).toBe(true);
  expect(await doctor({ remote: true })).toBeNull();
  setStorage(null);
  expect(await doctor()).toBeNull();
  put(join(home, '.gbrain', 'config.json'), '{ not json');
  expect(await doctor()).toBeNull();
});
