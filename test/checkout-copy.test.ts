/**
 * #7671: a brain whose folder was copied, restored, moved or cloned again. Before, every such folder refused all writes
 * with an answer nobody could act on, and a save handed in then was gone; a home at a new path opened an empty database.
 *
 * Protects:
 * - GBrain goes on by itself in one case only: a copy at the same path, on the computer that made this brain's identity,
 *   whose every page agrees with the database. A shared Postgres, another computer, a clone, a moved or an older folder ask;
 * - each refusal says that nothing was saved and names one command, `gbrain sources set-path`, and writes nothing anywhere;
 * - after that command no sync puts older text over newer or removes a page, and the text stays where the two differ;
 * - of two folders that answer to one identity, only the one taken over last writes; the other is refused at its next write.
 * Seams: an activated brain with one plain or Git source; the folder is replaced on disk between two writes. PGLite
 * always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { loadConfig, type GBrainConfig } from '../src/core/config.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { admitWrite, claimNextWrite, getWriteRequestById } from '../src/core/persistence/journal.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { performPlainDirectorySync } from '../src/commands/sync/plain-directory.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { recordAdoption } from '../src/core/engine-sql/checkout-copy.ts';
import { adoptCheckoutInPlace } from '../src/core/persistence/checkout-copy.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { acquireNativeLock } from '../src/core/persistence/native-lock.ts';
import { acceptWriterTransfer, claimWorktree, getWorktreeBinding, prepareWriterTransfer } from '../src/core/persistence/ownership.ts';
import { PHYSICAL_ROOT_MARKER, physicalRootReservationPath } from '../src/core/persistence/physical-root-record.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { consumerIdentity, probeLiveFullConsumer, startConsumerHeartbeat } from '../src/core/persistence/consumer-heartbeat.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { parseRescopeTokenArgs, rescopeLegacyToken } from '../src/core/grants/legacy-token.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { stuckRecoveryFixture } from './helpers/stuck-recovery-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
const page = (body: string) => `---\ntype: note\ntitle: Example\n---\n\n${body}\n`;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const inode = (path: string) => statSync(path, { bigint: true }).ino.toString();

for (const kind of testBackends()) describe(`saving after a brain's folder was copied, restored, moved or cloned (${kind})`, () => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-checkout-copy-')));
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => {
    await withEnv({ GBRAIN_HOME: directory }, () => disposePersistenceConsumer(engine));
    if (close) await close(); else await engine.disconnect();
    rmSync(directory, { recursive: true, force: true });
  });

  interface Fixture { home: string; root: string; source: string; auth: AuthInfo }
  async function fixture(run: (f: Fixture) => Promise<void>, opts: { git?: boolean } = {}): Promise<void> {
    const home = join(directory, randomUUID()), root = join(home, 'notes'), source = `copy-${randomUUID().slice(0, 8)}`;
    mkdirSync(root, { recursive: true });
    if (opts.git) {
      writeFileSync(join(root, 'readme.md'), page('Readme.'));
      git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid');
      git(root, 'config', 'commit.gpgsign', 'false'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'init');
    }
    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, async () => {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [source, root]);
      await claimWorktree(engine, source, root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await registerLocalWriter(engine, 'cli');
      const minted = await mintLegacyToken(engine, { name: `bot-${source}`, scopes: ['read', 'write'], takesHolders: ['world'] });
      await rescopeLegacyToken(engine, parseRescopeTokenArgs([`bot-${source}`, '--sources', source, '--private-pages', 'granted-sources']));
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
      try { await run({ home, root, source, auth }); } finally { await disposePersistenceConsumer(engine); }
    });
  }
  /** One write as an agent over HTTP sends it: `remote: true`, a token of this source only. */
  async function call(f: Fixture, op: string, args: Record<string, unknown>) {
    const out = await dispatchToolCall(engine, op, args, { remote: true, transport: 'http', sourceId: f.source, auth: f.auth });
    const text = (out.content[0] as { text: string }).text;
    return { isError: out.isError === true, text, body: JSON.parse(text) as Record<string, any> };
  }
  const revisionOf = async (f: Fixture, slug: string) => (await call(f, 'get_page', { slug })).body.revision as string;
  const save = (f: Fixture, slug: string, body = `${slug} body.`) => call(f, 'put_page', { slug, content: page(body) });
  async function expectSaved(f: Fixture, slug: string, root = f.root): Promise<void> {
    const out = await save(f, slug);
    expect({ slug, error: out.body.error ?? null, state: out.body.state }).toEqual({ slug, error: null, state: 'committed' });
    expect(readFileSync(join(root, `${slug}.md`), 'utf8')).toContain(`${slug} body.`);
    expect((await call(f, 'get_page', { slug })).body.compiled_truth).toContain(`${slug} body.`);
  }
  /** Nothing in the folder or the database, the reason, and the one command. */
  async function expectRefused(f: Fixture, slug: string): Promise<void> {
    const out = await save(f, slug);
    expect({ isError: out.isError, code: out.body.code, detail: out.body.detail }).toEqual({ isError: true, code: 'recovery_required', detail: 'physical_root_directory_changed' });
    expect(out.body.suggestion).toStartWith('Nothing was saved.');
    expect(out.body.fix).toMatchObject({ argv: ['gbrain', 'sources', 'set-path', f.source], next: 'tell_user_to_run', actor: 'user' });
    expect(out.text).not.toContain(f.root);
    expect(existsSync(join(f.root, `${slug}.md`))).toBe(false);
    expect((await call(f, 'get_page', { slug })).body.error).toBe('page_not_found');
  }
  const confirm = (f: Fixture, path?: string) => runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: f.source, ...(path ? { path } : {}) });
  /** The folder is deleted and a copy of `from` put in its place. */
  async function replaceFolder(f: Fixture, from = f.root): Promise<void> {
    await disposePersistenceConsumer(engine);
    const next = `${f.root}.next`;
    cpSync(from, next, { recursive: true });
    const before = inode(f.root);
    rmSync(f.root, { recursive: true }); renameSync(next, f.root);
    expect(inode(f.root)).not.toBe(before);
  }

  const sync = (f: Fixture, full = false) => {
    const opts = { sourceId: f.source, noPull: true, noEmbed: true, noExtract: true, full };
    return existsSync(join(f.root, '.git')) ? performManagedSync(engine, opts) : performPlainDirectorySync(engine, opts, f.root, true);
  };
  const textOf = async (f: Fixture, slug: string) => (await call(f, 'get_page', { slug })).body.compiled_truth as string;
  async function edit(f: Fixture, slug: string, body: string): Promise<void> {
    const out = await call(f, 'put_page', { slug, content: page(body), expected_revision: await revisionOf(f, slug) });
    expect({ slug, error: out.body.error ?? null, state: out.body.state }).toEqual({ slug, error: null, state: 'committed' });
  }
  const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', message, '--allow-empty'); };
  /** A save when the source's recorded folder is gone: nothing is written, and the command asks for the folder's new place. */
  async function expectFolderAsked(f: Fixture, slug: string, folders: string[]): Promise<void> {
    const out = await save(f, slug);
    expect({ isError: out.isError, code: out.body.code, detail: out.body.detail }).toEqual({ isError: true, code: 'recovery_required', detail: 'source_checkout_missing' });
    expect(out.body.suggestion).toStartWith('Nothing was saved.');
    expect(out.body.fix.argv).toEqual(['gbrain', 'sources', 'set-path', f.source, '<folder>']);
    for (const folder of [f.root, ...folders]) expect(existsSync(join(folder, `${slug}.md`))).toBe(false);
  }

  test('a copy at the same path with the same pages: a PGLite brain goes on by itself, a shared Postgres asks', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await replaceFolder(f);
    if (kind === 'postgres') {
      await expectRefused(f, 'notes/refused');
      expect(await confirm(f)).toMatchObject({ folder_check: { agrees: true } });
    }
    await expectSaved(f, 'notes/after');
    expect(readJson(join(f.root, PHYSICAL_ROOT_MARKER)).inode).toBe(inode(f.root));
    expect(readJson(physicalRootReservationPath(f.root)).initialInode).toBe(inode(f.root));
    const remembered = await call(f, 'remember', { fact: 'The example uses the blue plan.', provenance: 'example, 2026-01-01', entity: 'notes/before' });
    expect({ error: remembered.body.error ?? null }).toEqual({ error: null });
  }), 60_000);

  test('a fresh clone at the same path, after a rename and a background sync: refused, and set-path makes it the folder', () => fixture(async f => {
    await sync(f);
    await disposePersistenceConsumer(engine);
    const old = join(f.home, 'notes.old');
    renameSync(f.root, old);
    await expect(sync(f)).rejects.toThrow();
    git(f.home, 'clone', '-q', old, f.root);
    expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
    await expectRefused(f, 'notes/refused');
    expect(existsSync(join(old, 'notes/refused.md'))).toBe(false);
    expect(await confirm(f)).toMatchObject({ local_path: f.root, folder_check: { agrees: true } });
    await expectSaved(f, 'notes/after');
    expect(existsSync(join(old, 'notes/after.md'))).toBe(false);
  }, { git: true }), 60_000);

  test('a copy made before the first sync: nothing can be compared, so set-path comes first', () => fixture(async f => {
    await replaceFolder(f);
    expect((await sync(f)).status).toBe('blocked_by_failures');
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: true } });
    expect(await sync(f)).toMatchObject({ status: 'first_sync', added: 1 });
    await expectSaved(f, 'notes/after');
  }, { git: true }), 60_000);

  test('a renamed folder: nothing is written at either place, and set-path moves the source there', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    const moved = join(f.home, 'renamed'), worktree = (await getWorktreeBinding(engine, f.source))!.worktree_id;
    await disposePersistenceConsumer(engine);
    renameSync(f.root, moved);
    await expectFolderAsked(f, 'notes/refused', [moved]);
    expect(await confirm(f, moved)).toMatchObject({ local_path: moved, folder_check: { agrees: true } });
    await expectSaved(f, 'notes/after', moved);
    expect(existsSync(f.root)).toBe(false);
    expect(await getWorktreeBinding(engine, f.source)).toMatchObject({ worktree_id: worktree, local_path: moved });
  }), 60_000);

  test('set-path while a write is prepared: the write goes to the new place, and the old one stays gone', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    const moved = join(f.home, 'renamed');
    let confirmed: unknown;
    installFaultHook(async point => {
      if (point !== 'consumer:prepared' || confirmed !== undefined) return;
      confirmed = null;
      renameSync(f.root, moved);
      confirmed = await confirm(f, moved);
    });
    try { await expectSaved(f, 'notes/after', moved); } finally { installFaultHook(undefined); }
    expect(confirmed).toMatchObject({ local_path: moved });
    expect(existsSync(f.root)).toBe(false);
  }), 60_000);

  test('a copy beside the old place while the real folder moved elsewhere: never the copy, and a wrong set-path can be put right', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await disposePersistenceConsumer(engine);
    const copy = join(f.home, 'notes.bak'), moved = join(f.home, 'documents', 'notes');
    cpSync(f.root, copy, { recursive: true }); mkdirSync(dirname(moved)); renameSync(f.root, moved);
    await expectFolderAsked(f, 'notes/refused', [copy, moved]);
    expect(await confirm(f, copy)).toMatchObject({ local_path: copy });
    await expectSaved(f, 'notes/in-copy', copy);
    expect(await confirm(f, moved)).toMatchObject({ local_path: moved, folder_check: { agrees: false, pages_kept: 1, sample: ['notes/in-copy'] } });
    await expectSaved(f, 'notes/after', moved);
    expect(existsSync(join(copy, 'notes/after.md'))).toBe(false);
    expect(await textOf(f, 'notes/in-copy')).toContain('notes/in-copy body.');
  }), 60_000);

  test('a home at a new path: set-path follows the folder that moved with it, a symlink on the way included', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await disposePersistenceConsumer(engine);
    const home = `${f.home}-new`, link = `${f.home}-link`, moved = join(home, 'notes');
    renameSync(f.home, home); symlinkSync(home, link);
    await withEnv({ GBRAIN_HOME: link }, async () => {
      await expectFolderAsked(f, 'notes/refused', [moved]);
      expect(await confirm(f, moved)).toMatchObject({ local_path: moved, folder_check: { agrees: true } });
      await expectSaved(f, 'notes/after', moved);
      await disposePersistenceConsumer(engine);
      await expectSaved(f, 'notes/later', moved);
      expect((await getWorktreeBinding(engine, f.source))!.coordination_path!.startsWith(join(home, '.gbrain'))).toBe(true);
      await disposePersistenceConsumer(engine);
    });
    expect(existsSync(f.home)).toBe(false);
  }), 60_000);

  test('a copied home on another computer, or on one that cannot show which it is: refused until set-path', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await replaceFolder(f);
    const identity = join(f.home, '.gbrain', 'persistence', 'host.json'), minted = readJson(identity);
    for (const changed of [{ machine_id: '0'.repeat(32) }, { machine_id: null }, { hostname: 'another-example' }]) {
      writeJson(identity, { ...minted, minted_under: { ...minted.minted_under, ...changed } });
      await expectRefused(f, 'notes/other-computer');
      expect(readJson(join(f.root, PHYSICAL_ROOT_MARKER)).inode).not.toBe(inode(f.root));
    }
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: true } });
    await expectSaved(f, 'notes/after');
  }), 60_000);

  /** The folder and a copy of it on another computer that answers to the same identity; `swap` changes the computer. */
  function twoComputers(f: Fixture) {
    const beside = physicalRootReservationPath(f.root), original = join(f.home, 'original'), clone = join(f.home, 'clone');
    mkdirSync(clone); cpSync(f.root, join(clone, 'n'), { recursive: true }); cpSync(beside, join(clone, 'r'));
    return { original, clone, swap: async (away: string, back: string) => {
      await disposePersistenceConsumer(engine);
      mkdirSync(away); renameSync(f.root, join(away, 'n')); renameSync(beside, join(away, 'r'));
      renameSync(join(back, 'n'), f.root); renameSync(join(back, 'r'), beside); rmSync(back, { recursive: true });
    } };
  }

  test('a clone and its original with one identity: only the folder set-path took last may write, and the original can be taken back', () => fixture(async f => {
    await expectSaved(f, 'notes/shared', f.root);
    const { original, clone, swap } = twoComputers(f);
    await swap(original, clone);
    if (kind === 'postgres') await expectRefused(f, 'notes/from-clone');
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: true } });
    await expectSaved(f, 'notes/from-clone');
    await edit(f, 'notes/shared', 'The corrected text.');
    writeFileSync(join(f.root, 'notes/by-hand.md'), page('The line typed in the clone.'));
    expect((await sync(f)).status).toBe('synced');

    await swap(clone, original);
    await expectRefused(f, 'notes/from-original');
    writeFileSync(join(f.root, 'notes/by-hand.md'), page('The older line.'));
    for (const full of [false, true]) await expect(sync(f, full)).rejects.toMatchObject({ code: 'recovery_required', detail: 'physical_root_directory_changed' });
    expect(await textOf(f, 'notes/shared')).toContain('The corrected text.');
    expect(await textOf(f, 'notes/by-hand')).toContain('The line typed in the clone.');
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: false, pages_kept: 3 } });
    await expectSaved(f, 'notes/from-original');
    for (const full of [false, true]) expect((await sync(f, full)).status).toBe('blocked_by_failures');
    expect(await textOf(f, 'notes/shared')).toContain('The corrected text.');

    await swap(original, clone);
    await expectRefused(f, 'notes/from-clone-again');
  }), 90_000);

  test('a self-transfer after set-path keeps the other computer out of the folder', () => fixture(async f => {
    const handOver = async (opts: { selfTransfer: true; relocated?: true }) => {
      await disposePersistenceConsumer(engine);
      const prepared = await prepareWriterTransfer(engine, f.source, undefined, undefined, opts);
      await acceptWriterTransfer(engine, f.source, f.root, prepared.owner_epoch, prepared.manifest.digest, undefined, undefined, opts);
    };
    await expectSaved(f, 'notes/shared');
    const { original, clone, swap } = twoComputers(f);
    await swap(original, clone);
    await confirm(f);
    await handOver({ selfTransfer: true });
    await expectSaved(f, 'notes/from-clone');
    rmSync(physicalRootReservationPath(f.root)); // a deploy lost it (#14802): the folder's stamp still says which takeover it holds
    await expectSaved(f, 'notes/after-a-deploy');
    await swap(clone, original);
    await expectRefused(f, 'notes/from-original');
    await handOver({ selfTransfer: true, relocated: true });
    await expectSaved(f, 'notes/from-original');
    await swap(original, clone);
    await expectRefused(f, 'notes/from-clone-again');
  }), 90_000);

  test('the same for a handover to a computer with another host id and back', () => fixture(async f => {
    const handOver = async (root: string, from: string, to: string) => {
      await disposePersistenceConsumer(engine);
      const prepared = await prepareWriterTransfer(engine, f.source, from);
      await acceptWriterTransfer(engine, f.source, root, prepared.owner_epoch, prepared.manifest.digest, to);
    };
    await expectSaved(f, 'notes/shared');
    const { original, clone, swap } = twoComputers(f);
    await swap(original, clone);
    await confirm(f);
    const here = (await getWorktreeBinding(engine, f.source))!.owner_host_id!, there = randomUUID(), far = join(f.home, 'far', 'notes');
    cpSync(f.root, far, { recursive: true }); rmSync(join(far, PHYSICAL_ROOT_MARKER));
    await handOver(far, here, there);
    await handOver(f.root, there, here);
    await expectSaved(f, 'notes/from-clone');
    await swap(clone, original);
    await expectRefused(f, 'notes/from-original');
  }), 90_000);

  test('the original\'s server wakes up while writes wait for the clone: it leaves them, and their commits, to the clone', () => fixture(async f => {
    await expectSaved(f, 'notes/shared');
    const { original, clone, swap } = twoComputers(f);
    await swap(original, clone);
    await confirm(f);
    await expectSaved(f, 'notes/from-clone');
    await disposePersistenceConsumer(engine);
    const binding = (await getWorktreeBinding(engine, f.source))!, hostId = binding.owner_host_id!, content = page('Waiting.');
    const ctx = { engine, remote: false, sourceId: f.source, config: { engine: engine.kind }, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
    const authority = await submissionAuthority(ctx, 'put_page', f.source, binding.source_incarnation, 'notes/waiting');
    const admission = { principal: authority.principal, authority, operation: 'put_page', sourceId: f.source, sourceIncarnation: binding.source_incarnation, slug: 'notes/waiting',
      worktreeId: binding.worktree_id, topologyGeneration: binding.topology_generation, callerIntent: { content }, intent: { content } };
    const waiting = await admitWrite(engine, admission);
    const effects = async () => engine.executeRaw<{ state: string }>("SELECT state FROM persistence_effects WHERE source_id=$1 AND kind='git'", [f.source]);
    await engine.executeRaw("UPDATE persistence_effects SET state='queued',attempts=0,outcome=NULL WHERE source_id=$1 AND kind='git'", [f.source]);
    expect((await effects()).length).toBeGreaterThan(0);

    await swap(clone, original);
    expect(await claimNextWrite(engine, hostId)).toBeNull();
    await expect(admitWrite(engine, { ...admission, slug: 'notes/other' })).rejects.toMatchObject({ code: 'recovery_required', detail: 'physical_root_directory_changed' });
    expect((await admitWrite(engine, { ...admission, requestId: waiting.request_id })).id).toBe(waiting.id);
    for (let pass = 0; pass < 12; pass++) {
      await engine.executeRaw('UPDATE persistence_effects SET next_attempt_at=now() WHERE source_id=$1', [f.source]);
      await runPersistenceEffects(engine, { engine: engine.kind } as GBrainConfig, { hostId });
    }
    expect(new Set((await effects()).map(effect => effect.state))).toEqual(new Set(['queued']));
    expect((await getWriteRequestById(engine, waiting.id))!.state).toBe('queued');

    await swap(original, clone);
    expect((await claimNextWrite(engine, hostId))!.id).toBe(waiting.id);
  }, { git: true }), 60_000);

  if (kind === 'postgres') test('a computer leaves the writes of a folder it does not hold to the one that does, also for another folder of a brain taken over there, and no process waits for it', () => fixture(async f => {
    await expectSaved(f, 'notes/shared');
    const { original, clone, swap } = twoComputers(f);
    await disposePersistenceConsumer(engine);
    const binding = (await getWorktreeBinding(engine, f.source))!, hostId = binding.owner_host_id!, content = page('Waiting.');
    const ctx = { engine, remote: false, sourceId: f.source, config: { engine: engine.kind }, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
    const authority = await submissionAuthority(ctx, 'put_page', f.source, binding.source_incarnation, 'notes/waiting');
    const waiting = await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: f.source, sourceIncarnation: binding.source_incarnation, slug: 'notes/waiting',
      worktreeId: binding.worktree_id, topologyGeneration: binding.topology_generation, callerIntent: { content }, intent: { content } });
    const other = randomUUID(), row = { pid: process.pid + 100_000, nonce: other };
    const serve = async () => {
      const beat = startConsumerHeartbeat(engine, hostId, { kind: 'serve', mode: 'full', everyMs: 1_000_000, identity: { ...consumerIdentity(), ...row, boot_id: null }, report: () => ({ restart_required: false, root_barrier_age_ms: null }) });
      try { await beat.renew(); return (await probeLiveFullConsumer(engine, hostId))?.nonce ?? null; } finally { await beat.stop(); }
    };
    expect(await serve()).toBe(other);
    await swap(original, clone);
    await engine.executeRaw(`INSERT INTO persistence_worktrees SELECT (jsonb_populate_record(w, jsonb_build_object('id', $2::text))).* FROM persistence_worktrees w WHERE id=$1::uuid`, [binding.worktree_id, other]);
    await engine.executeRaw('INSERT INTO config(key,value) VALUES($1,$2)', [`checkout_adoption.${other}`, '1:taken']);
    try {
      expect(await claimNextWrite(engine, hostId)).toBeNull();
      expect((await getWriteRequestById(engine, waiting.id))!.state).toBe('queued');
      expect(await serve()).toBeNull();
      await expectRefused(f, 'notes/refused');
      await expect(admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: f.source, sourceIncarnation: binding.source_incarnation, slug: 'notes/refused',
        worktreeId: binding.worktree_id, topologyGeneration: binding.topology_generation, callerIntent: { content }, intent: { content } })).rejects.toMatchObject({ detail: 'physical_root_directory_changed' });
      const elsewhere = randomUUID();
      await engine.executeRaw('UPDATE persistence_worktrees SET owner_host_id=$2::uuid WHERE id=$1::uuid', [binding.worktree_id, elsewhere]);
      try {
        const sent = await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: f.source, sourceIncarnation: binding.source_incarnation, slug: 'notes/for-the-new-owner',
          worktreeId: binding.worktree_id, topologyGeneration: binding.topology_generation, callerIntent: { content }, intent: { content } });
        expect(sent.state).toBe('queued');
      } finally { await engine.executeRaw('UPDATE persistence_worktrees SET owner_host_id=$2::uuid WHERE id=$1::uuid', [binding.worktree_id, hostId]); }
      await swap(clone, original);
      expect((await claimNextWrite(engine, hostId))!.id).toBe(waiting.id);
      expect(await serve()).toBe(other);
    } finally {
      await engine.executeRaw('DELETE FROM config WHERE key=$1', [`checkout_adoption.${other}`]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id=$1::uuid', [other]);
    }
  }), 60_000);

  test('the first computer takes its folder back at its own place, after another one took a copy over elsewhere', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await disposePersistenceConsumer(engine);
    const beside = physicalRootReservationPath(f.root), mine = join(f.home, 'mine'), theirs = join(f.home, 'theirs');
    mkdirSync(mine); renameSync(f.root, join(mine, 'n')); cpSync(beside, join(mine, 'r')); cpSync(join(mine, 'n'), theirs, { recursive: true });
    expect(await confirm(f, theirs)).toMatchObject({ local_path: theirs });
    await expectSaved(f, 'notes/theirs', theirs);
    await disposePersistenceConsumer(engine);
    renameSync(join(mine, 'n'), f.root); renameSync(join(mine, 'r'), beside);
    expect(await confirm(f, f.root)).toMatchObject({ local_path: f.root, folder_check: { agrees: false, pages_kept: 1 } });
    await expectSaved(f, 'notes/after');
  }), 60_000);

  test('an original that prepared its write before the clone took over is refused when it publishes', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    const worktree = (await getWorktreeBinding(engine, f.source))!;
    let taken = false;
    installFaultHook(async point => {
      if (point !== 'consumer:prepared' || taken) return;
      taken = true;
      await recordAdoption(engine, worktree.worktree_id, `${worktree.owner_epoch}:${randomUUID()}`);
    });
    try { await expectRefused(f, 'notes/late'); } finally { installFaultHook(undefined); }
    expect(taken).toBe(true);
    await confirm(f);
    await expectSaved(f, 'notes/after');
  }), 60_000);

  test('a save that was interrupted before the copy: set-path takes the folder over and the save is finished there; a moved folder has to go back first', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await disposePersistenceConsumer(engine);
    const half = await stuckRecoveryFixture(engine, []).stuck({ prior: null, after: page('notes/half body.'), disk: 'Half.', slug: 'notes/half', at: { sourceId: f.source, root: f.root } });
    rmSync(half.path);
    const moved = join(f.home, 'moved');
    renameSync(f.root, moved);
    await expect(confirm(f, moved)).rejects.toThrow('was interrupted in the folder');
    renameSync(moved, f.root);
    await replaceFolder(f);
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: true } });
    await expectSaved(f, 'notes/after');
    expect(await engine.executeRaw('SELECT state,recovery FROM persistence_requests WHERE id=$1::uuid', [half.id])).toEqual([{ state: 'committed', recovery: null }]);
    expect(readFileSync(half.path, 'utf8')).toContain('notes/half body.');
  }), 60_000);

  test('an older folder under a newer database: refused, and after set-path no sync puts older text over newer or removes a page', () => fixture(async f => {
    for (const slug of ['notes/kept', 'notes/changed', 'notes/twice']) await expectSaved(f, slug);
    expect((await sync(f)).status).toBe('synced');
    const old = join(f.home, 'backup');
    cpSync(f.root, old, { recursive: true });
    await edit(f, 'notes/changed', 'The newer text.');
    await expectSaved(f, 'notes/newer');
    await replaceFolder(f, old);
    await expectRefused(f, 'notes/refused');
    const refused = await call(f, 'remember', { fact: 'The example uses the red plan.', provenance: 'example, 2026-01-02', entity: 'notes/kept' });
    expect(refused).toMatchObject({ isError: true, body: { code: 'unavailable', detail: 'physical_root_directory_changed', fix: { argv: ['gbrain', 'sources', 'set-path', f.source] } } });
    expect(refused.body.suggestion).toStartWith('Nothing was saved.');
    expect(readFileSync(join(f.root, 'notes/kept.md'), 'utf8')).toBe(readFileSync(join(old, 'notes/kept.md'), 'utf8'));

    const taken = await confirm(f) as { folder_check: { sample: string[]; note: string } };
    expect(taken).toMatchObject({ local_path: f.root, folder_check: { agrees: false, first_difference: 'page notes/newer has no file in it', pages_kept: 2 } });
    expect(taken.folder_check.sample.sort()).toEqual(['notes/changed', 'notes/newer']);
    expect(taken.folder_check.note).toContain(`gbrain repair file-drift --source ${f.source} --slug notes/newer --slug notes/changed --prefer database`);
    expect(await engine.executeRaw("SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND text_projection_revision IS DISTINCT FROM knowledge_revision", [f.source])).toEqual([]);
    const onTop = await call(f, 'put_page', { slug: 'notes/changed', content: page('Newer still.'), expected_revision: await revisionOf(f, 'notes/changed') });
    expect({ isError: onTop.isError, code: onTop.body.code }).toEqual({ isError: true, code: 'source_changed' });
    await expectSaved(f, 'notes/after');
    const expectKept = async () => {
      for (const slug of ['notes/kept', 'notes/twice', 'notes/newer', 'notes/after']) expect(await textOf(f, slug)).toContain(`${slug} body.`);
      expect(await textOf(f, 'notes/changed')).toContain('The newer text.');
    };
    for (const full of [false, true]) { expect((await sync(f, full)).status).toBe('blocked_by_failures'); await expectKept(); }
    writeFileSync(join(f.root, 'notes/changed.md'), page('A hand edit on the older text.'));
    for (const full of [false, true]) { expect((await sync(f, full)).status).toBe('blocked_by_failures'); await expectKept(); }
    expect(readFileSync(join(f.root, 'notes/changed.md'), 'utf8')).toContain('A hand edit on the older text.');
    writeFileSync(join(f.root, 'notes/kept.md'), page('A hand edit on a page both hold.'));
    expect((await sync(f)).status).toBe('blocked_by_failures');
    expect(await textOf(f, 'notes/kept')).toContain('A hand edit on a page both hold.');
  }), 90_000);

  test('an older copy behind a link at the old place: set-path compares it like any other, and no sync puts its text over newer', () => fixture(async f => {
    for (const slug of ['notes/kept', 'notes/changed']) await expectSaved(f, slug);
    expect((await sync(f)).status).toBe('synced');
    const copy = { ...f, root: join(f.home, 'copy') };
    cpSync(f.root, copy.root, { recursive: true });
    await edit(f, 'notes/changed', 'The newer text.');
    await disposePersistenceConsumer(engine);
    renameSync(f.root, `${f.root}.old`); symlinkSync(copy.root, f.root);
    expect(await confirm(f)).toMatchObject({ local_path: copy.root, folder_check: { agrees: false, pages_kept: 1, sample: ['notes/changed'] } });
    await expectSaved(copy, 'notes/after');
    for (const full of [false, true]) { await sync(copy, full); expect(await textOf(f, 'notes/changed')).toContain('The newer text.'); }
  }), 60_000);

  test('while another process works in the folder, set-path does not take over the copy behind a link without comparing it', () => fixture(async f => {
    await expectSaved(f, 'notes/changed');
    const copy = { ...f, root: join(f.home, 'copy') };
    cpSync(f.root, copy.root, { recursive: true });
    await edit(f, 'notes/changed', 'The newer text.');
    await disposePersistenceConsumer(engine);
    renameSync(f.root, `${f.root}.old`); symlinkSync(copy.root, f.root);
    const lock = (await acquireNativeLock((await getWorktreeBinding(engine, f.source))!.coordination_path!, { timeoutMs: 5_000 }))!;
    const released = Bun.sleep(7_000).then(() => lock.release()); // longer than one wait for the lock, shorter than two
    await expect(confirm(f)).rejects.toMatchObject({ code: 'write_pending' });
    await released;
    expect(await confirm(f)).toMatchObject({ local_path: copy.root, folder_check: { agrees: false, sample: ['notes/changed'] } });
    await sync(copy, true);
    expect(await textOf(f, 'notes/changed')).toContain('The newer text.');
  }), 60_000);

  test('the same in a Git checkout, for text the database went back to and a commit made later', () => fixture(async f => {
    const slug = 'notes/turned', file = join(f.root, `${slug}.md`);
    mkdirSync(dirname(file)); writeFileSync(file, page('First text.')); commit(f.root, 'first'); await sync(f);
    writeFileSync(file, page('Second text.')); commit(f.root, 'second'); await sync(f);
    const old = join(f.home, 'backup');
    await disposePersistenceConsumer(engine); cpSync(f.root, old, { recursive: true });
    await edit(f, slug, 'First text.');
    await expectSaved(f, 'notes/newer');
    await replaceFolder(f, old);
    await expectRefused(f, 'notes/refused');
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: false, pages_kept: 2 } });
    for (const full of [false, true]) expect((await sync(f, full)).status).toBe('synced');
    expect(await textOf(f, slug)).toContain('First text.');
    commit(f.root, 'later'); writeFileSync(join(f.root, 'readme.md'), page('A later readme.')); commit(f.root, 'readme');
    for (const full of [false, true]) expect((await sync(f, full)).status).toBe('synced');
    expect(await textOf(f, slug)).toContain('First text.');
    expect(await textOf(f, 'notes/newer')).toContain('notes/newer body.');
    expect(await textOf(f, 'readme')).toContain('A later readme.');
  }, { git: true }), 90_000);

  test('a Git commit the replaced folder held up is due as soon as set-path took the folder', () => fixture(async f => {
    await sync(f);
    await expectSaved(f, 'notes/newer');
    await disposePersistenceConsumer(engine);
    commit(f.root, 'later');
    const next = `${f.root}.next`;
    git(f.home, 'clone', '-q', f.root, next);
    rmSync(f.root, { recursive: true }); renameSync(next, f.root);
    const work = () => engine.executeRaw<{ waits: boolean }>(`SELECT e.state='queued' AND e.next_attempt_at>now()+interval '5 seconds' AS waits FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE r.source_id=$1 AND e.kind='git'`, [f.source]);
    await engine.executeRaw(`UPDATE persistence_effects e SET state='queued',error_code='recovery_required',next_attempt_at=now()+interval '30 seconds' FROM persistence_requests r WHERE r.id=e.request_id AND r.source_id=$1 AND e.kind='git'`, [f.source]);
    expect(await work()).toEqual([{ waits: true }]);
    await confirm(f);
    expect(await work()).toEqual([{ waits: false }]);
    await sync(f);
    expect(await textOf(f, 'notes/newer')).toContain('notes/newer body.');
  }, { git: true }), 60_000);

  test('a clone with commits GBrain has not read yet: set-path leaves them to the next sync', () => fixture(async f => {
    await sync(f);
    await disposePersistenceConsumer(engine);
    const next = `${f.root}.next`;
    git(f.home, 'clone', '-q', f.root, next);
    writeFileSync(join(next, 'readme.md'), page('The newer readme.')); commit(next, 'newer');
    rmSync(f.root, { recursive: true }); renameSync(next, f.root);
    await expectRefused(f, 'notes/refused');
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: false, newer_in_folder: 1 } });
    await sync(f);
    expect(await textOf(f, 'readme')).toContain('The newer readme.');
  }, { git: true }), 60_000);

  test('a source that takes its text from Git alone: set-path refuses an older folder instead of letting the next sync roll it back', () => fixture(async f => {
    await sync(f);
    const old = join(f.home, 'backup');
    await disposePersistenceConsumer(engine); cpSync(f.root, old, { recursive: true });
    writeFileSync(join(f.root, 'readme.md'), page('The newer readme.')); commit(f.root, 'newer'); await sync(f);
    await disposePersistenceConsumer(engine);
    await engine.executeRaw(`UPDATE sources SET config=COALESCE(config,'{}'::jsonb)||'{"canonical":"git"}'::jsonb WHERE id=$1`, [f.source]);
    const newest = join(f.home, 'newest'); cpSync(f.root, newest, { recursive: true });
    await replaceFolder(f, old);
    await expect(confirm(f)).rejects.toMatchObject({ code: 'recovery_required', message: expect.stringContaining('is older than what GBrain last saved') });
    expect(await textOf(f, 'readme')).toContain('The newer readme.');
    git(f.root, 'pull', '-q', newest, 'main');
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: true } });
  }, { git: true }), 60_000);

  test('an older text below more than a hundred newer saves is found: every page is compared', () => fixture(async f => {
    await expectSaved(f, 'notes/changed');
    const older = readFileSync(join(f.root, 'notes/changed.md'));
    await edit(f, 'notes/changed', 'The newer text.');
    for (let n = 0; n < 105; n++) await save(f, `inbox/n${n}`);
    const partly = join(f.home, 'partly');
    cpSync(f.root, partly, { recursive: true }); writeFileSync(join(partly, 'notes/changed.md'), older);
    await replaceFolder(f, partly);
    await expectRefused(f, 'notes/refused');
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: false, first_difference: 'page notes/changed differs from its file', pages_kept: 1 } });
    expect(await textOf(f, 'notes/changed')).toContain('The newer text.');
  }), 240_000);

  for (const git of [false, true]) test(`a ${git ? 'Git' : 'plain'} folder that brings a deleted page back is not adopted, and the page stays deleted after set-path`, () => fixture(async f => {
    await expectSaved(f, 'notes/kept'); await expectSaved(f, 'notes/deleted');
    const old = join(f.home, 'backup');
    cpSync(f.root, old, { recursive: true });
    expect((await call(f, 'delete_page', { slug: 'notes/deleted', expected_revision: await revisionOf(f, 'notes/deleted') })).body.error ?? null).toBeNull();
    await replaceFolder(f, old);
    await expectRefused(f, 'notes/refused');
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: false, deleted_pages_with_a_file: 1 } });
    for (const full of [false, true]) expect((await sync(f, full)).status).toBe(git ? full ? 'synced' : 'first_sync' : 'blocked_by_failures');
    expect((await call(f, 'get_page', { slug: 'notes/deleted' })).isError).toBe(true);
  }, { git }), 60_000);

  for (const [older, how] of [[true, 'the deletion synced first'], [true, 'both merged at once'], [true, 'in a third folder'], [true, 'in a third folder without it'], [false, '']] as const) test(older ? `a page a Git sync deleted stays deleted when an older folder brings its file back, until a later commit does (${how})` : 'a page a Git sync deleted returns when a later commit in the folder brought its file back', () => fixture(async f => {
    const file = join(f.root, 'gone.md'), next = join(f.home, 'next');
    writeFileSync(file, page('The page that goes.')); commit(f.root, 'add'); await sync(f);
    if (older) { cpSync(f.root, next, { recursive: true }); if (how !== 'in a third folder') { writeFileSync(join(next, 'own.md'), page('Only in the older folder.')); commit(next, 'own'); } }
    rmSync(file); commit(f.root, 'delete'); await sync(f);
    const deletedAt = Date.now(), newest = join(f.home, 'newest'); cpSync(f.root, newest, { recursive: true });
    if (older && !how.startsWith('in a third folder')) { writeFileSync(join(f.root, 'unpushed.md'), page('Only on the first computer.')); commit(f.root, 'unpushed'); await sync(f); }
    const gone = async () => (await call(f, 'get_page', { slug: 'gone' })).body.error ?? null;
    expect(await gone()).toBe('page_not_found');
    if (!older) { cpSync(f.root, next, { recursive: true }); writeFileSync(join(next, 'gone.md'), page('The page that goes.')); commit(next, 'back'); }
    await replaceFolder(f, next);
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: false, deleted_pages_with_a_file: 1 } });
    for (const full of [false, true]) { await sync(f, full); expect(await gone()).toBe(older ? 'page_not_found' : null); }
    if (!older) return;
    const back = (folder: string) => { writeFileSync(join(folder, 'gone.md'), page('The page that goes.')); commit(folder, 'back'); };
    if (how.startsWith('in a third folder')) {
      while (Date.now() < deletedAt + 1_500) await Bun.sleep(100);
      if (how === 'in a third folder') back(newest);
      await replaceFolder(f, newest);
      await confirm(f);
      if (how !== 'in a third folder') back(f.root);
    } else if (how === 'the deletion synced first') {
      git(f.root, 'pull', '-q', '--no-rebase', '--no-edit', newest, 'main');
      await sync(f); expect(await gone()).toBe('page_not_found');
      back(f.root);
    } else {
      back(newest);
      writeFileSync(join(f.root, 'local.md'), page('Only here.')); commit(f.root, 'local');
      await sync(f); expect(await gone()).toBe('page_not_found');
      git(f.root, 'pull', '-q', '--no-rebase', '--no-edit', newest, 'main');
    }
    await sync(f); expect(await gone()).toBeNull();
  }, { git: true }), 90_000);

  test('the same in a folder of a Git checkout, whose page paths start at the checkout', () => fixture(async f => {
    const source = `${f.source}-sub`, folder = join(f.root, 'sub');
    mkdirSync(join(folder, 'notes'), { recursive: true });
    writeFileSync(join(folder, 'notes/kept.md'), page('Kept.'));
    commit(f.root, 'sub');
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [source, folder]);
    await claimWorktree(engine, source, folder);
    await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,source_path,deleted_at) VALUES($1,'notes/deleted','note','Deleted','Deleted.','sub/notes/deleted.md',now())`, [source]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await performManagedSync(engine, { sourceId: source, noPull: true, noEmbed: true, noExtract: true });
    const adopt = async () => { const binding = (await getWorktreeBinding(engine, source))!; return adoptCheckoutInPlace(engine, binding, binding.owner_host_id!); };
    await replaceFolder(f);
    writeFileSync(join(folder, 'notes/deleted.md'), page('Deleted.'));
    const started = Date.now();
    expect(await adopt()).toBe('unproven');
    const readAgainAfter = Math.max(1_000, 4 * (Date.now() - started)) + 100;
    rmSync(join(folder, 'notes/deleted.md'));
    await Bun.sleep(readAgainAfter);
    expect(await adopt()).toBe(kind === 'pglite' ? 'adopted' : 'unproven');
  }, { git: true }), 60_000);

  test('a committed page missing from such a folder, with paths and names from the checkout: its text is kept, not taken for a later deletion', () => fixture(async f => {
    const source = `${f.source}-sub`, folder = join(f.root, 'sub');
    mkdirSync(folder); writeFileSync(join(folder, 'kept.md'), page('Kept.')); writeFileSync(join(folder, 'other.md'), page('Other.')); commit(f.root, 'sub');
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{"slug_root_mode":"git-root"}'::jsonb)`, [source, folder]);
    await claimWorktree(engine, source, folder);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await performManagedSync(engine, { sourceId: source, noPull: true, noEmbed: true, noExtract: true });
    expect(await engine.executeRaw('SELECT slug,source_path FROM pages WHERE source_id=$1 ORDER BY slug', [source])).toEqual(['sub/kept', 'sub/other'].map(slug => ({ slug, source_path: `${slug}.md` })));
    await replaceFolder(f);
    rmSync(join(folder, 'kept.md'));
    expect(await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: source, dryRun: true })).toMatchObject({ folder_check: { agrees: false, pages_kept: 1, sample: ['sub/kept'] } });
  }, { git: true }), 60_000);

  test('a stamp another computer wrote into this folder (a synced folder) is never replaced by itself', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await disposePersistenceConsumer(engine);
    const marker = join(f.root, PHYSICAL_ROOT_MARKER), stamp = readJson(marker);
    const foreign = { ...stamp, inode: (BigInt(stamp.inode) + 7n).toString(), birth: (BigInt(stamp.birth) + 5_000_000_000n).toString() };
    writeJson(marker, foreign);
    await expectRefused(f, 'notes/refused');
    expect(readJson(marker)).toEqual(foreign);
  }), 60_000);

  test('the same when the folder beside it is synced too: a folder older than the one its records name is no copy', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await disposePersistenceConsumer(engine);
    const marker = join(f.root, PHYSICAL_ROOT_MARKER), stamp = readJson(marker), beside = physicalRootReservationPath(f.root), reservation = readJson(beside);
    const other = { inode: (BigInt(stamp.inode) + 7n).toString(), birth: (BigInt(stamp.birth) + 5_000_000_000n).toString() };
    writeJson(marker, { ...stamp, ...other }); writeJson(beside, { ...reservation, initialInode: other.inode, initialBirth: other.birth });
    await expectRefused(f, 'notes/refused');
    expect(readJson(marker)).toEqual({ ...stamp, ...other });
  }), 60_000);

  test('an older folder at a new place: the dry run of set-path names the difference and changes nothing', () => fixture(async f => {
    await expectSaved(f, 'notes/kept');
    const old = join(directory, `${f.source}-backup`);
    cpSync(f.root, old, { recursive: true });
    await expectSaved(f, 'notes/newer');
    await disposePersistenceConsumer(engine);
    rmSync(f.root, { recursive: true });
    const marker = readJson(join(old, PHYSICAL_ROOT_MARKER)), revision = await revisionOf(f, 'notes/newer');
    expect(await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: f.source, path: old, dryRun: true }))
      .toMatchObject({ dry_run: true, folder_check: { agrees: false, first_difference: 'page notes/newer has no file in it', pages_kept: 1 } });
    expect((await getWorktreeBinding(engine, f.source))!.local_path).toBe(f.root);
    expect(readJson(join(old, PHYSICAL_ROOT_MARKER))).toEqual(marker);
    expect(await revisionOf(f, 'notes/newer')).toBe(revision);
    expect(await confirm(f, old)).toMatchObject({ local_path: old, folder_check: { agrees: false } });
    await expectSaved(f, 'notes/after', old);
  }), 60_000);

  test('a read-only mirror without a commit is not adopted by itself: file names alone prove nothing', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await disposePersistenceConsumer(engine);
    await engine.executeRaw(`UPDATE sources SET config=COALESCE(config,'{}'::jsonb)||'{"mirror_read_only":true}'::jsonb WHERE id=$1`, [f.source]);
    rmSync(f.root, { recursive: true }); mkdirSync(join(f.home, 'decoy')); mkdirSync(join(f.root, 'notes'), { recursive: true });
    writeFileSync(join(f.root, 'notes/before.md'), 'Another project.\n');
    const binding = (await getWorktreeBinding(engine, f.source))!;
    expect(await adoptCheckoutInPlace(engine, binding, binding.owner_host_id!)).toBe('unproven');
    expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
  }), 60_000);

  test('an unrelated folder without ownership records and with nothing to compare is not adopted', () => fixture(async f => {
    await disposePersistenceConsumer(engine);
    rmSync(f.root, { recursive: true }); mkdirSync(join(f.home, 'decoy')); mkdirSync(f.root);
    writeFileSync(join(f.root, 'unrelated.md'), 'Another project.\n');
    await expectRefused(f, 'notes/refused');
    expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
  }), 60_000);
});

describe('a brain home copied to another path', () => {
  test('the config that still names the old database path opens the database beside it, never a new empty one', async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-config-moved-')));
    try {
      const config = join(home, '.gbrain', 'config.json'), beside = join(home, '.gbrain', 'brain.pglite'), gone = join(home, 'old-home', '.gbrain', 'brain.pglite');
      mkdirSync(beside, { recursive: true });
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
        mkdirSync(join(home, '.gbrain', 'persistence'));
        writeJson(join(home, '.gbrain', 'persistence', 'host.json'), { version: 1, id: randomUUID(), minted_under: { home: '/example', gbrain_home: join(home, 'old-home'), hostname: 'example', machine_id: null } });
        const opened = (recorded: string) => { writeJson(config, { engine: 'pglite', database_path: recorded }); return loadConfig()?.database_path; };
        expect(opened(gone)).toBe(beside);
        mkdirSync(gone, { recursive: true });
        expect(opened(gone)).toBe(gone);
        const otherDisk = join(home, 'unmounted-disk', '.gbrain', 'brain.pglite');
        expect(opened(otherDisk)).toBe(otherDisk);
        const elsewhere = join(home, 'elsewhere', 'other.pglite');
        expect(opened(elsewhere)).toBe(elsewhere);
        expect(dirname(beside)).toBe(join(home, '.gbrain'));
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
