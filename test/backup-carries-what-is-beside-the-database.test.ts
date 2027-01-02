/**
 * What a person made that is not a row of a page comes back from `gbrain backup restore`, or the backup says that it does not.
 *
 * 1. The notes folder of a brain without a folder on its default source (`sync.repo_path`, what `gbrain import` reads) travels,
 *    once, and not a second time when it belongs to another source.
 * 2. The brain's own schema packs travel, so its page types still resolve on the new computer.
 * 3. A save that was accepted but not finished is named by the restore, with its text, unless something purged after the
 *    backup may have been in it.
 * 4. The key of the secret store does not travel, and the backup and the restore name it.
 * 5. The messages of chat apps that are on no page yet do not travel, and both name their file.
 * The real commands run in child processes; the old brain is moved away before the restore.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readBackupManifest } from '../src/core/backup/archive.ts';
import { checkedSchemaPacks, collectSchemaPacks } from '../src/core/backup/beside-the-database.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { admitWrite } from '../src/core/persistence/journal.ts';
import { openQueue } from '../src/core/messages/queue.ts';
import { operations } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { openRepoBrain } from './helpers/backup-brain.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const NOTE = '---\ntitle: Alice Example\n---\nNot committed anywhere.\n';
const UNFINISHED = '---\ntype: note\ntitle: Half saved\n---\nAccepted, and never finished.\n';
const KEY = 'a1'.repeat(8);
let temporary: string, home: string, archive: string, restored: string, created: string, pack: string, reconnect: string[];

async function cli(at: string, ...args: string[]): Promise<string> {
  const result = await runCli(args, { home: at, timeoutMs: 120_000 });
  expect({ args, exit: result.exitCode, output: result.exitCode === 0 ? '' : result.stdout + result.stderr }).toEqual({ args, exit: 0, output: '' });
  return result.stdout;
}
const put = (folder: string, name: string) => { mkdirSync(dirname(join(folder, name)), { recursive: true }); writeFileSync(join(folder, name), NOTE); };

/** A save that is accepted and waits to be published. */
async function halfSave(engine: BrainEngine, sourceId: string, slug: string, content: string): Promise<void> {
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [sourceId]);
  const [writer] = await engine.executeRaw<{ id: string }>('SELECT id FROM persistence_local_writers WHERE revoked_at IS NULL LIMIT 1');
  const principal = { kind: 'local_cli' as const, id: writer!.id };
  await admitWrite(engine, { principal, operation: 'put_page', targetKind: 'page', protocolVersion: 1, sourceId, sourceIncarnation: source!.incarnation,
    worktreeId: null, topologyGeneration: null, slug, callerIntent: {}, intent: { slug, content },
    authority: { version: 1, principal, remote: false, sourceId, sourceIncarnation: source!.incarnation, scopes: ['read', 'write'], operations: null, slugPrefixes: null } });
}

beforeAll(async () => {
  temporary = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-beside-database-')));
  home = join(temporary, 'lost'); archive = join(temporary, 'brain.gbrain-backup'); restored = join(temporary, 'restored');
  put(join(home, 'notes'), 'people/alice-example.md');
  await cli(home, 'init', '--pglite', '--no-embedding', '--db-only');
  await cli(home, 'config', 'set', 'sync.repo_path', join(home, 'notes'));
  await cli(home, 'schema', 'fork', 'gbrain-base', 'field-notes');
  await cli(home, 'schema', 'use', 'field-notes');
  await cli(home, 'put', 'notes/kept', '--content', '---\ntype: note\ntitle: Kept\n---\n\nKept.');
  await openRepoBrain(home, async engine => {
    await halfSave(engine, 'default', 'notes/half-saved', UNFINISHED);
    await engine.executeRaw(`INSERT INTO secret_store (id,source_id,rule,ciphertext,nonce,tag,key_id,value_mac) VALUES ('ss_ba9876543210','default','example','x','x','x',$1,$2)`, [KEY, '0'.repeat(64)]);
  });
  mkdirSync(join(home, '.gbrain', 'secret-store', 'spool'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'secret-store', 'spool', 'ss_0123456789ab.json'), '{}');
  openQueue('whatsapp', join(home, '.gbrain', 'messages')).close();
  created = await cli(home, 'backup', 'create', '--output', archive);
  pack = readFileSync(join(home, '.gbrain', 'schema-packs', 'field-notes', 'pack.json'), 'utf8');
  renameSync(home, `${home}-computer`);
  reconnect = JSON.parse(await cli(temporary, 'backup', 'restore', archive, '--into', restored, '--json')).reconnect_required;
}, 300_000);
afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

describe('the notes folder in sync.repo_path', () => {
  test('is archived for the default source and comes back', () => {
    expect(readFileSync(join(restored, 'restored-sources', 'default', 'people', 'alice-example.md'), 'utf8')).toBe(NOTE);
  });

  test('is archived once, as the source it belongs to', async () => {
    const at = join(temporary, 'shared'), vault = join(at, 'vault'), copy = join(temporary, 'shared.gbrain-backup');
    put(vault, 'people/alice-example.md');
    await cli(at, 'init', '--pglite', '--no-embedding', '--db-only');
    await cli(at, 'sources', 'add', 'vault', '--path', vault, '--force');
    for (const folder of [vault, join(vault, 'people')]) {
      await cli(at, 'config', 'set', 'sync.repo_path', folder);
      rmSync(copy, { force: true });
      await cli(at, 'backup', 'create', '--output', copy);
      const manifest = readBackupManifest(copy) as unknown as { entries: Array<{ path: string }> };
      expect(manifest.entries.map(e => e.path).filter(p => p.endsWith('alice-example.md'))).toEqual(['files/restored-sources/vault/people/alice-example.md']);
    }
  }, 240_000);
});

describe("the brain's own schema packs", () => {
  test('come back byte for byte and resolve as the active pack', async () => {
    const file = join(restored, '.gbrain', 'schema-packs', 'field-notes', 'pack.json');
    expect(readFileSync(file, 'utf8')).toBe(pack);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await cli(restored, 'schema', 'active')).toContain('Active pack: field-notes');
  }, 60_000);

  test('are in the inventory and not among the files, which an older gbrain refuses', () => {
    const manifest = readBackupManifest(archive);
    expect(manifest.schema_packs).toEqual([{ name: 'field-notes', file: 'pack.json', content: pack }]);
    expect(manifest.entries.filter(entry => entry.path.includes('schema-packs'))).toEqual([]);
  });

  test('one that is too large is named, and the others still travel', () => {
    const at = join(temporary, 'large');
    for (const [name, content] of [['big', 'x'.repeat(5 * 1024 * 1024)], ['field-notes', pack]] as const) {
      mkdirSync(join(at, 'schema-packs', name), { recursive: true });
      writeFileSync(join(at, 'schema-packs', name, 'pack.yaml'), content);
    }
    const collected = collectSchemaPacks(at);
    expect(collected.packs.map(p => p.name)).toEqual(['field-notes']);
    expect(collected.omitted).toEqual([expect.stringContaining('Schema pack big is not included, because it is too large')]);
  });

  test('an older archive has none, and one that names a path outside the packs is refused', () => {
    expect(checkedSchemaPacks(undefined)).toEqual([]);
    for (const crafted of [{ name: '../escape', file: 'pack.json', content: '{}' }, { name: 'field-notes', file: '../config.json', content: '{}' }]) {
      expect(() => checkedSchemaPacks([crafted])).toThrow('Invalid schema pack inventory');
    }
  });
});

test('a save that was accepted but not finished is named, and its text is kept for the owner', () => {
  expect(reconnect.filter(line => line.includes('put_page notes/half-saved in source default'))).toEqual([expect.stringContaining('Save them again')]);
  const file = join(restored, '.gbrain', 'restore-detached.json');
  expect(JSON.parse(readFileSync(file, 'utf8')).unfinished_saves).toMatchObject([{ operation: 'put_page', slug: 'notes/half-saved', intent: { content: UNFINISHED } }]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test('a save that something purged after the backup may concern does not bring its text back', async () => {
  const at = join(temporary, 'purged'), copy = join(temporary, 'purged.gbrain-backup'), into = join(temporary, 'purged-restored');
  await cli(at, 'init', '--pglite', '--no-embedding', '--db-only');
  await cli(at, 'sources', 'add', 'work');
  await cli(at, 'put', 'notes/kept', '--content', UNFINISHED);
  await openRepoBrain(at, async engine => {
    await halfSave(engine, 'default', 'notes/purged-page', '---\ntype: note\ntitle: Gone\n---\nThe walrus pot.\n');
    await halfSave(engine, 'default', 'notes/stays', UNFINISHED);
    await halfSave(engine, 'work', 'notes/holds-a-fact', '---\ntype: note\ntitle: Gone\n---\nalice-example keeps the heron map\n');
  });
  await cli(at, 'backup', 'create', '--output', copy);
  await openRepoBrain(at, async engine => { await engine.executeRaw("UPDATE persistence_requests SET state='cancelled',completed_at=now() WHERE state='queued'"); });
  await cli(at, 'put', 'notes/purged-page', '--content', '---\ntype: note\ntitle: Gone\n---\nThe walrus pot.\n');
  await openRepoBrain(at, async engine => {
    const context = { engine, config: { engine: 'pglite' as const }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false as const };
    const run = async (name: string, sourceId: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: at }, async () =>
      await operations.find(op => op.name === name)!.handler({ ...context, sourceId }, params) as Record<string, any>);
    const fact = await run('remember', 'work', { fact: 'alice-example keeps the heron map', entity: 'people/alice-example', provenance: 'test' });
    const plan = await run('purge_fact', 'work', { id: fact.id, dry_run: true });
    await run('purge_fact', 'work', { id: fact.id, confirm: plan.confirm_token, expected_revision: plan.expected_revision, request_id: randomUUID() });
    const [page] = await engine.executeRaw<{ revision: string }>("SELECT knowledge_revision::text AS revision FROM pages WHERE slug='notes/purged-page'");
    await run('delete_page', 'default', { slug: 'notes/purged-page', purge: true, expected_revision: page!.revision, request_id: randomUUID() });
    await disposePersistenceConsumer(engine);
  });
  const restore = await runCli(['backup', 'restore', copy, '--into', into, '--json'], { home: temporary, timeoutMs: 120_000 });
  expect(restore.exitCode).toBe(19); // neither purged thing is in this backup, so a person has to look
  const said = JSON.parse(restore.stdout).reconnect_required.join('\n');
  const kept = readFileSync(join(into, '.gbrain', 'restore-detached.json'), 'utf8');
  expect(JSON.parse(kept).unfinished_saves.map((save: { slug: string }) => save.slug)).toEqual(['notes/stays']);
  expect(kept).not.toMatch(/walrus|heron/);
  expect(said).toContain('put_page notes/stays');
  expect(said).toContain('2 more save(s) had not finished');
  await openRepoBrain(into, async engine => {
    expect((await engine.executeRaw<{ slug: string }>("SELECT slug FROM persistence_requests WHERE intent::text ~ 'walrus|heron'"))).toEqual([]);
  });
}, 300_000);

test('the key of the secret store and the originals still waiting are named, and neither travels', () => {
  for (const said of [created, reconnect.join('\n')]) {
    expect(said).toContain(`The secret store key ${KEY} is not included. This backup holds 1 redacted original(s)`);
    expect(said).toContain('1 redacted original(s) are not included, because they still wait');
  }
  expect(existsSync(join(restored, '.gbrain', 'secret-store'))).toBe(false);
});

test('the file with the chat messages that are on no page yet is named', () => {
  for (const said of [created, reconnect.join('\n')]) expect(said).toContain('.gbrain/messages/whatsapp/queue.sqlite is not included.');
  expect(existsSync(join(restored, '.gbrain', 'messages'))).toBe(false);
});
