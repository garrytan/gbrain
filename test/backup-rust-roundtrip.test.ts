/**
 * `gbrain backup create` and `backup restore` of a Rust brain (src/core/backup/rust-snapshot.ts). A seeded brain is
 * backed up through its owner, restored into a new root, and the restored brain is read in a fresh process.
 *
 * Needs the addon `bun run rust:build` writes (rust/target/addon); skips without it, and GBRAIN_TEST_RUST_ADDON_REQUIRED=1
 * (the Rust CI job) makes a missing addon an error. Fails on: an archive that records the container version as the store
 * version, a restore that reads the original tree, a restored store that differs from the snapshot before the restore
 * changes it, a restore step that changes more than it reports, an unfinished request or a missing purge that is
 * published, a refusal that leaves the retry in the dark.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as installState from '../src/core/agent-install/state.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore, verifyStoreDir } from '../src/core/rust-engine/store.ts';
import { hashFile, readBackupManifest } from '../src/core/backup/archive.ts';
import { createBackup as create, readMirrorForRestore, restoreBackup as restore, type RustBackupResult, type RustRestoreResult } from '../src/core/backup/rust-snapshot.ts';
import { PURGE_LAST_FILE, PURGE_MIRROR_FILE, purgeReplayExitCode, type PurgeReplayResult } from '../src/core/belief/purge-mirror.ts';
import { appendPurgeWithdrawn, readPurgeRecord } from '../src/core/belief/purge-record.ts';
import { brainDir, forgeArchive, liveAuthority, makeHome, queueWrite, seedBrain, QUEUED_REQUEST, WRITER } from './helpers/rust-backup-fixture.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

/** These tests all run on Rust brains, so the dispatchers answer the Rust shapes. */
const createBackup = (options: Parameters<typeof create>[0]): Promise<RustBackupResult> => create(options) as Promise<RustBackupResult>;
const restoreBackup = (options: Parameters<typeof restore>[0]): Promise<RustRestoreResult> => restore(options) as Promise<RustRestoreResult>;

let addon: RustAddon;
let temporary: string;
let count = 0;
const fresh = (name: string): string => join(temporary, `${name}-${++count}`);
const failure = async (promise: Promise<unknown>): Promise<Record<string, any>> => promise.then(() => { throw new Error('unexpectedly succeeded'); }, (error: Error) => error as never);

/** A seeded home, its archive from `createBackup`, and the original's record file hash. */
async function backedUp(extra?: (brain: any) => Promise<void>) {
  const root = fresh('home');
  makeHome(root);
  await seedBrain(addon, root, extra);
  const archive = `${root}.gbrain-backup`;
  const created = await createBackup({ output: archive, root, addon });
  return { root, archive, created };
}

(HAVE_ADDON ? describe : describe.skip)('Rust backup round trip', () => {
  beforeAll(async () => {
    temporary = mkdtempSync(join(tmpdir(), 'gbrain-rust-backup-'));
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  });
  afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

  test('a format-5 store: archive metadata keeps the container version apart from the store version', async () => {
    const { archive, created } = await backedUp();
    const manifest = readBackupManifest(archive) as Record<string, any>;
    expect(manifest.format_version).toBe(1);
    expect(manifest.kind).toBe('gbrain-rust');
    expect(manifest.store.engine_format_version).toBeGreaterThan(1);
    expect(manifest.entries.map((e: { path: string }) => e.path).sort()).toEqual(['config.json', 'files/memory/note.md', 'store/FORMAT', 'store/SNAPSHOT.json', 'store/records.redb']);
    expect(created.restore_blockers).toEqual([]);
  });

  test('restore: phase 1 equals the snapshot, phase 2 changes only what it reports, the brain id is fresh, a fresh process reads it', async () => {
    const { root, archive } = await backedUp();
    const before = hashFile(join(brainDir(root), 'records.redb'));
    const into = fresh('restored');
    const result = await restoreBackup({ archive, into, mode: 'new_brain', addon });
    expect(result).not.toHaveProperty('revoked');
    expect(result.quarantined_jobs).toBe(1);
    expect(result.brain_id.restored).not.toBe(result.brain_id.archived);
    expect(result.brain_id.archived).toBe((readBackupManifest(archive) as Record<string, any>).store.brain_id);
    expect(result.reconnect_required.join('\n')).toContain('gbrain auth register-client');
    expect(result.reconnect_required.join('\n')).not.toContain('Revoked by this restore');
    expect(hashFile(join(brainDir(root), 'records.redb'))).toEqual(before);
    const detached = JSON.parse(readFileSync(join(into, '.gbrain', 'restore-detached.json'), 'utf8'));
    const archived = JSON.parse(readFileSync(join(into, '.gbrain', 'restore-snapshot.json'), 'utf8'));
    expect(detached.detached_sources).toEqual(['ext']);
    expect(detached.rebased_sources).toEqual(['managed']);
    expect(detached.generation.snapshot).toBe(archived.generation);
    expect(detached.generation.restored).toBe(archived.generation + 1);
    const after = await verifyStoreDir(addon, brainDir(into));
    expect(after.verdict).toBe('ok');
    const moved = Object.keys({ ...archived.tags, ...after.tags }).filter(tag => archived.tags[tag]?.sha256 !== after.tags[tag]?.sha256).sort();
    // Only the records a restore step owns changed: config, the meta record (new brain id, rotated_from), pages (origins), sources, jobs, the commit sequence.
    expect(moved).toEqual(['43', '4d', '50', '53', '6d', '6f']);
    expect(JSON.parse(readFileSync(join(into, '.gbrain', 'config.json'), 'utf8'))).toMatchObject({ engine: 'rust', database_path: brainDir(into) });
    expect(readFileSync(join(into, 'memory', 'note.md'), 'utf8')).toContain('Preserve this file');
    // A fresh process reads the restored brain while the original tree cannot be read.
    chmodSync(join(root, '.gbrain'), 0);
    try {
      const child = Bun.spawn(['bun', 'run', join(import.meta.dir, 'helpers', 'rust-reopen.ts'), BUILT, brainDir(into), 'notes/a', 'zebra'], { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' });
      const out = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(JSON.parse(out)).toEqual({ title: 'Alpha note', hits: ['notes/a'], role: 'owner' });
    } finally { chmodSync(join(root, '.gbrain'), 0o700); }
  }, 120_000);

  describe('create through the brain owner', () => {
    const talk = async (child: ReturnType<typeof Bun.spawn>, line: string, lines: AsyncGenerator<string>): Promise<void> => {
      (child.stdin as { write(text: string): number }).write(`${line}\n`);
      (child.stdin as { flush(): void }).flush();
      expect((await lines.next()).value).toBe('ok');
    };
    async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
      const decoder = new TextDecoder(); let buffered = '';
      for await (const chunk of stream) {
        buffered += decoder.decode(chunk);
        for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) { yield buffered.slice(0, at); buffered = buffered.slice(at + 1); }
      }
    }
    async function owner(root: string) {
      const child = Bun.spawn(['bun', 'run', join(import.meta.dir, 'helpers', 'rust-owner-child.ts'), BUILT, brainDir(root)], { cwd: join(import.meta.dir, '..'), stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
      const lines = linesOf(child.stdout as ReadableStream<Uint8Array>);
      expect((await lines.next()).value).toBe('ready');
      return { child, lines, say: (line: string) => talk(child, line, lines) };
    }

    test('a client of the owner archives one generation while the owner keeps writing, and the owner is untouched', async () => {
      const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
      const o = await owner(root);
      try {
        await o.say('put early/1');
        const archive = `${root}.gbrain-backup`;
        let writing = true; let writes = 0;
        const writer = (async () => { while (writing) { await o.say(`put during/${writes++}`); } })();
        const created = await createBackup({ output: archive, root, addon });
        writing = false; await writer;
        expect(writes).toBeGreaterThan(1); // the owner took writes while the backup ran, so the archive below is not of an idle brain
        await o.say('put after/1');
        const into = fresh('restored');
        await restoreBackup({ archive, into, addon });
        const verdict = await verifyStoreDir(addon, brainDir(into));
        expect(verdict.verdict).toBe('ok');
        expect((readBackupManifest(archive) as Record<string, any>).store.generation).toBeGreaterThan(0);
        expect(created.restore_blockers).toEqual([]);
        const read = Bun.spawn(['bun', 'run', join(import.meta.dir, 'helpers', 'rust-reopen.ts'), BUILT, brainDir(into), 'early/1', 'early'], { cwd: join(import.meta.dir, '..'), stdout: 'pipe' });
        expect(JSON.parse(await new Response(read.stdout).text()).title).toBe('early/1');
        const late = Bun.spawn(['bun', 'run', join(import.meta.dir, 'helpers', 'rust-reopen.ts'), BUILT, brainDir(into), 'after/1', 'after'], { cwd: join(import.meta.dir, '..'), stdout: 'pipe' });
        expect(JSON.parse(await new Response(late.stdout).text()).title).toBeNull();
      } finally { (o.child.stdin as { write(t: string): number }).write('quit\n'); await o.child.exited; }
    }, 120_000);

    test('unfinished write work is retaken until it finishes; when it never does, create refuses writers_active and writes nothing', async () => {
      const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
      const o = await owner(root);
      try {
        await o.say(`admit ${QUEUED_REQUEST}`);
        const waited: string[][] = [];
        const created = await createBackup({ output: `${root}-drained.gbrain-backup`, root, addon, retake: { attempts: 3, waitMs: 10,
          onWait: async (_attempt, pending) => { waited.push(pending); await o.say(`finish ${QUEUED_REQUEST}`); } } });
        expect(waited).toEqual([['pending_requests 1']]);
        expect(created.restore_blockers).toEqual([]);
        await o.say(`admit ${QUEUED_REQUEST.replace(/1$/, '2')}`);
        const stuck = `${root}-stuck.gbrain-backup`;
        const error = await failure(createBackup({ output: stuck, root, addon, retake: { attempts: 2, waitMs: 5 } }));
        expect(error.code).toBe('writers_active');
        expect(error.message).toContain('pending_requests 1');
        expect(existsSync(stuck)).toBe(false);
        expect(readdirSync(temporary).filter(name => name.startsWith('.gbrain-backup-'))).toEqual([]);
      } finally { (o.child.stdin as { write(t: string): number }).write('quit\n'); await o.child.exited; }
    }, 120_000);
  });

  describe('restore refusals', () => {
    const refusal = async (archive: string, extra: Record<string, unknown> = {}) => {
      const into = fresh('refused');
      const error = await failure(restoreBackup({ archive, into, addon, ...extra }));
      return { into, error };
    };
    const reserved = (into: string) => JSON.parse(readFileSync(join(into, 'restore-receipt.json'), 'utf8'));

    test('an unfinished request refuses by name, publishes nothing, leaves a failed receipt, and an unchanged retry says restore_target_exists', async () => {
      const root = fresh('home'); makeHome(root); await seedBrain(addon, root, queueWrite);
      const archive = `${root}.gbrain-backup`;
      await forgeArchive(addon, root, archive);
      const { into, error } = await refusal(archive);
      expect(error).toMatchObject({ code: 'restore_step_unsupported', reason: 'pending_requests' });
      expect(error.message).toContain('Nothing was published');
      expect(error.detail).toMatch(/gbrain=\S+ addon_build=\S+ diagnostic=\S+/);
      expect(reserved(into)).toMatchObject({ state: 'failed', reason: 'restore_step_unsupported', refusal_reason: 'pending_requests' });
      expect(existsSync(join(into, '.gbrain'))).toBe(false);
      expect(readdirSync(into).filter(name => name.startsWith('.restore-'))).toHaveLength(1);
      expect((await failure(restoreBackup({ archive, into, addon }))).code).toBe('restore_target_exists');
    });

    test('live sign-in apps (an OAuth client, a local writer) refuse by name as archived_authority, publish nothing, and say how to go on', async () => {
      const root = fresh('home'); makeHome(root); await seedBrain(addon, root, liveAuthority);
      const created = await createBackup({ output: `${root}.gbrain-backup`, root, addon });
      expect(created.restore_blockers).toHaveLength(1);
      expect(created.restore_blockers[0]).toContain('archived_authority');
      const { into, error } = await refusal(created.archive);
      expect(error).toMatchObject({ code: 'restore_step_unsupported', reason: 'archived_authority' });
      expect(error.message).toContain('Nothing was published');
      expect(error.message).toContain(WRITER);
      expect(error.message).toContain('c1');
      expect(reserved(into)).toMatchObject({ state: 'failed', reason: 'restore_step_unsupported', refusal_reason: 'archived_authority' });
      expect(existsSync(join(into, '.gbrain'))).toBe(false);
    });

    test('a managed restore does not send the user to setup-in-agent.sh, which cannot set up a Rust brain', async () => {
      const { archive } = await backedUp();
      const into = fresh('restored');
      const result = await restoreBackup({ archive, into, addon });
      const text = result.reconnect_required.join('\n');
      expect(text).toContain('do not run it on this root');
      expect(text).toContain(`GBRAIN_HOME=${into}`);
      expect(reserved(into)).toMatchObject({ state: 'ready', launcher_ready: false, setup_required: false });
    });

    test('a receipt that cannot be finalized after the brain is published is a committed restore, reported as such, never a failed one', async () => {
      const { archive } = await backedUp();
      const into = fresh('restored');
      const real = installState.privateWrite;
      const written: string[] = [];
      const spy = spyOn(installState, 'privateWrite').mockImplementation((path: string, contents: string | Uint8Array, mode?: number) => {
        const state = path === join(into, 'restore-receipt.json') ? JSON.parse(String(contents)).state : null;
        if (state) written.push(state);
        if (state === 'ready') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        real(path, contents, mode);
      });
      try {
        const result = await restoreBackup({ archive, into, addon });
        expect(result.receipt_finalized).toBe(false);
        expect(result.reconnect_required[0]).toContain('receipt could not be finalized (ENOSPC)');
        expect(written).toEqual(['restoring', 'ready']); // the ready write was attempted and failed; no failed receipt followed
        expect(existsSync(join(into, '.gbrain', 'config.json'))).toBe(true);
        expect(readdirSync(into).filter(name => name.startsWith('.restore-'))).toHaveLength(0);
        expect(reserved(into).state).toBe('restoring');
      } finally { spy.mockRestore(); }
    });

    /** `rmSync` fails with EBUSY on the one `.restore-*` staging directory directly under `into`, and nowhere else. */
    function stagingBusy(into: string) {
      const real = fs.rmSync;
      const refused: string[] = [];
      const spy = spyOn(fs, 'rmSync').mockImplementation(((path: fs.PathLike, options?: fs.RmOptions) => {
        if (String(path).startsWith(join(into, '.restore-')) && !String(path).slice(join(into, '.restore-').length).includes('/')) {
          refused.push(String(path));
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
        return real(path, options);
      }) as typeof fs.rmSync);
      return { refused, spy };
    }

    test('a staging directory that cannot be removed after the brain is published is a committed restore with a warning, never a failed one', async () => {
      const { archive } = await backedUp();
      const into = fresh('restored');
      const { refused, spy } = stagingBusy(into);
      try {
        const result = await restoreBackup({ archive, into, addon });
        expect(refused).toHaveLength(1);
        expect(result.root).toBe(into);
        expect(result.receipt_finalized).toBeUndefined();
        expect(result.cleanup_warning).toContain(refused[0]);
        expect(result.cleanup_warning).toContain('EBUSY');
        expect(existsSync(join(into, '.gbrain', 'config.json'))).toBe(true);
        expect(reserved(into)).toMatchObject({ state: 'ready' });
        expect(readdirSync(into).filter(name => name.startsWith('.restore-'))).toEqual([refused[0].split('/').pop()!]);
      } finally { spy.mockRestore(); }
    });

    test('when the receipt could not be finalized either, a staging directory that stays does not turn the committed restore into a failure or hide receipt_finalized: false', async () => {
      const { archive } = await backedUp();
      const into = fresh('restored');
      const real = installState.privateWrite;
      const written: string[] = [];
      const receipt = spyOn(installState, 'privateWrite').mockImplementation((path: string, contents: string | Uint8Array, mode?: number) => {
        const state = path === join(into, 'restore-receipt.json') ? JSON.parse(String(contents)).state : null;
        if (state) written.push(state);
        if (state === 'ready') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        real(path, contents, mode);
      });
      const { refused, spy } = stagingBusy(into);
      try {
        const result = await restoreBackup({ archive, into, addon });
        expect(result.receipt_finalized).toBe(false);
        expect(result.reconnect_required[0]).toContain('receipt could not be finalized (ENOSPC)');
        expect(result.cleanup_warning).toContain(refused[0]);
        expect(written).toEqual(['restoring', 'ready']); // no failed receipt followed
        expect(existsSync(join(into, '.gbrain', 'config.json'))).toBe(true);
      } finally { spy.mockRestore(); receipt.mockRestore(); }
    });

    test('recovery mode and an addon without the restore step refuse before any folder is reserved', async () => {
      const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
      const archive = `${root}.gbrain-backup`;
      await forgeArchive(addon, root, archive);
      const recovery = await refusal(archive, { mode: 'recovery', confirmQuiesced: true, confirmBackupCompatible: true, confirmAuthorityReviewed: true });
      expect(recovery.error.reason).toBe('recovery_mode');
      const old = await refusal(archive, { addon: { Brain: class {}, Pool: class {} } });
      expect(old.error.reason).toBe('restore_addon_too_old');
      expect(existsSync(recovery.into) || existsSync(old.into)).toBe(false);
    });

    test('archive metadata that does not match the store is refused, whichever field disagrees', async () => {
      const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
      for (const field of ['generation', 'brain_id', 'engine_format_version']) {
        const archive = `${root}-${field}.gbrain-backup`;
        await forgeArchive(addon, root, archive, m => { m.store[field] = field === 'brain_id' ? 'someone-else' : m.store[field] + 1; });
        const { into, error } = await refusal(archive);
        expect(error.code).toBe('invalid_backup');
        expect(reserved(into).state).toBe('failed');
      }
    });

    test('restored bytes that are not the snapshot are refused before the restore changes anything', async () => {
      const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
      const archive = `${root}.gbrain-backup`;
      await forgeArchive(addon, root, archive, undefined, dir => {
        const file = join(dir, 'records.redb');
        const bytes = readFileSync(file);
        for (let at = 8192; at < bytes.length - 100; at += 97) bytes[at] = bytes[at]! ^ 0xff;
        writeFileSync(file, bytes);
      });
      const { into, error } = await refusal(archive);
      expect(error.code).toBe('restore_verify_failed');
      expect(reserved(into).state).toBe('failed');
      expect(existsSync(join(into, '.gbrain'))).toBe(false);
    });

    describe('purges, by request id', () => {
      const intent = (request: string, sources: Array<{ id: string; incarnation: string }>) => ({ kind: 'intent', request, request_id: 'r1', source_id: sources[0]!.id, source_incarnation: sources[0]!.incarnation,
        scope: 'page', recorded_at: new Date().toISOString(), purge_epoch: 1, slug: 'notes/a', facts: [], takes: [], lifetimes: [] });
      /** What GBrain keeps beside a record of these purges. */
      const marker = (requests: string[]) => JSON.stringify({ request: requests.at(-1) ?? null, request_id: 'r1', purges: requests.length, digest: createHash('sha256').update(requests.join('\n')).digest('hex'), recorded_at: new Date().toISOString() });
      async function withMirror(lines: (sources: Array<{ id: string; incarnation: string }>) => unknown[] | string | null) {
        const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
        const archive = `${root}.gbrain-backup`;
        await forgeArchive(addon, root, archive);
        const sources = (readBackupManifest(archive) as Record<string, any>).sources as Array<{ id: string; incarnation: string }>;
        const content = lines(sources);
        const mirror = join(root, '.gbrain', PURGE_MIRROR_FILE);
        if (content !== null) writeFileSync(mirror, typeof content === 'string' ? content : content.map(l => JSON.stringify(l)).join('\n') + '\n');
        if (Array.isArray(content)) writeFileSync(join(root, '.gbrain', PURGE_LAST_FILE), marker((content as Array<{ kind: string; request: string }>).filter(l => l.kind === 'intent').map(l => l.request)));
        return { root, archive };
      }
      const PURGE = '0c0c0c0c-0000-4000-8000-0000000000c1';

      test('a committed purge the snapshot lacks refuses purge_replay, whatever its time', async () => {
        const { archive } = await withMirror(s => [{ ...intent(PURGE, s), recorded_at: '2000-01-01T00:00:00.000Z' }, { kind: 'committed', request: PURGE, recorded_at: new Date().toISOString() }]);
        expect((await refusal(archive)).error).toMatchObject({ code: 'restore_step_unsupported', reason: 'purge_replay' });
      });
      test('a backup made by createBackup keeps every source incarnation, so a purge the snapshot lacks refuses purge_replay', async () => {
        const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
        const created = await createBackup({ output: `${root}.gbrain-backup`, root, addon });
        const sources = (readBackupManifest(created.archive) as Record<string, any>).sources as Array<{ id: string; incarnation: unknown }>;
        expect(sources.length).toBeGreaterThan(0);
        for (const source of sources) expect(typeof source.incarnation === 'string' && source.incarnation.length > 0).toBe(true);
        const line = { ...intent(PURGE, sources as Array<{ id: string; incarnation: string }>), recorded_at: '2000-01-01T00:00:00.000Z' };
        writeFileSync(join(root, '.gbrain', PURGE_MIRROR_FILE), [line, { kind: 'committed', request: PURGE }].map(l => JSON.stringify(l)).join('\n') + '\n');
        const { into, error } = await refusal(created.archive);
        expect(error).toMatchObject({ code: 'restore_step_unsupported', reason: 'purge_replay' });
        expect(existsSync(join(into, '.gbrain'))).toBe(false);
      });
      test('an archive whose source has no incarnation is refused as invalid before anything is reserved', async () => {
        const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
        const archive = `${root}.gbrain-backup`;
        await forgeArchive(addon, root, archive, metadata => { metadata.sources[0].incarnation = null; });
        const into = fresh('restored');
        expect((await failure(restoreBackup({ archive, into, addon }))).code).toBe('invalid_backup');
        expect(existsSync(join(into, '.gbrain'))).toBe(false);
      });
      test('a mirror line that cannot be matched is a damaged mirror: an intent with no incarnation, a committed line with no intent', async () => {
        const noIncarnation = await withMirror(s => [{ ...intent(PURGE, s), source_incarnation: undefined }, { kind: 'committed', request: PURGE }]);
        expect((await refusal(noIncarnation.archive)).error.reason).toBe('purge_mirror_unreadable');
        const orphan = await withMirror(() => [{ kind: 'committed', request: PURGE, recorded_at: new Date().toISOString() }]);
        expect((await refusal(orphan.archive)).error.reason).toBe('purge_mirror_unreadable');
      });
      test('an empty mirror incarnation, source id or request is a damaged mirror: the committed purge is not skipped and nothing is published', async () => {
        for (const field of ['source_incarnation', 'source_id', 'request'] as const) {
          const { archive } = await withMirror(s => {
            const line = { ...intent(PURGE, s), [field]: '' };
            return [line, { kind: 'committed', request: line.request }];
          });
          const { into, error } = await refusal(archive);
          expect(error).toMatchObject({ code: 'restore_step_unsupported', reason: 'purge_mirror_unreadable' });
          expect(existsSync(join(into, '.gbrain'))).toBe(false);
        }
      });
      test('an archive whose source inventory is not the verified store\'s (a source omitted, swapped or repeated) is refused invalid_backup, whatever the mirror says', async () => {
        const variants: Array<[string, (sources: Array<Record<string, any>>) => Array<Record<string, any>>]> = [
          ['omitted', () => []],
          ['swapped incarnation', sources => sources.map(s => ({ ...s, incarnation: '11111111-1111-4111-8111-111111111111' }))],
          ['repeated', sources => [...sources, sources[0]!]],
        ];
        for (const [name, change] of variants) {
          const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
          const real = `${root}.real.gbrain-backup`;
          await forgeArchive(addon, root, real);
          const sources = (readBackupManifest(real) as Record<string, any>).sources as Array<Record<string, any>>;
          writeFileSync(join(root, '.gbrain', PURGE_MIRROR_FILE), [{ ...intent(PURGE, sources as Array<{ id: string; incarnation: string }>), recorded_at: '2000-01-01T00:00:00.000Z' }, { kind: 'committed', request: PURGE }].map(l => JSON.stringify(l)).join('\n') + '\n');
          const forged = `${root}.forged.gbrain-backup`;
          await forgeArchive(addon, root, forged, metadata => { metadata.sources = change(metadata.sources); });
          const { into, error } = await refusal(forged);
          expect({ name, code: error.code }).toEqual({ name, code: 'invalid_backup' });
          expect(existsSync(join(into, '.gbrain'))).toBe(false);
        }
      });
      (process.getuid?.() === 0 ? test.skip : test)('a purge mirror that cannot be searched (EACCES) is unreadable, never absent: restore refuses purge_mirror_unreadable', async () => {
        const { root, archive } = await withMirror(s => [{ ...intent(PURGE, s), recorded_at: '2000-01-01T00:00:00.000Z' }, { kind: 'committed', request: PURGE }]);
        chmodSync(join(root, '.gbrain'), 0o000);
        try {
          const { into, error } = await refusal(archive);
          expect(error).toMatchObject({ code: 'restore_step_unsupported', reason: 'purge_mirror_unreadable' });
          expect(existsSync(join(into, '.gbrain'))).toBe(false);
        } finally { chmodSync(join(root, '.gbrain'), 0o700); }
      });
      test('an intent that never committed publishes, named unverified, as PGLite does', async () => {
        const { archive } = await withMirror(s => [intent(PURGE, s)]);
        const into = fresh('restored');
        const result = await restoreBackup({ archive, into, addon, confirmRecord: async () => true }) as { purge_replay: { state: string; replays: Array<{ request: string }> }; reconnect_required: string[] };
        expect(result.purge_replay).toMatchObject({ state: 'unverified', replays: [{ request: PURGE }] });
        expect(result.reconnect_required.join('\n')).toContain('never confirmed committed');
      });
      test('a damaged mirror refuses purge_mirror_unreadable; no mirror at all publishes as unavailable; a mirror for another incarnation is ignored', async () => {
        const damaged = await withMirror(() => '{not json\n');
        expect((await refusal(damaged.archive)).error.reason).toBe('purge_mirror_unreadable');
        const gone = await withMirror(() => null);
        rmSync(join(gone.root, '.gbrain', 'config.json'));
        const result = await restoreBackup({ archive: gone.archive, into: fresh('restored'), addon }) as { purge_replay: { state: string } };
        expect(result.purge_replay.state).toBe('unavailable');
        const other = await withMirror(s => [{ ...intent(PURGE, s), source_incarnation: '00000000-0000-4000-8000-000000000000' }, { kind: 'committed', request: PURGE }]);
        expect((await restoreBackup({ archive: other.archive, into: fresh('restored'), addon, confirmRecord: async () => true }) as { purge_replay: { state: string } }).purge_replay.state).toBe('none');
      });
      test('nothing is published while a record that names a purge may be an older copy, until the owner says it is not', async () => {
        const { archive } = await withMirror(s => [{ ...intent(PURGE, s), source_incarnation: '00000000-0000-4000-8000-000000000000' }, { kind: 'committed', request: PURGE }]);
        const { into, error } = await refusal(archive);
        expect(error).toMatchObject({ code: 'restore_step_unsupported', reason: 'purge_record_open' });
        expect(existsSync(join(into, '.gbrain'))).toBe(false);
        const { purge_replay } = await restoreBackup({ archive, into: fresh('restored'), addon, confirmRecord: async () => true }) as { purge_replay: PurgeReplayResult };
        expect(purge_replay).toMatchObject({ state: 'none', record_confirmed: true });
      });
      test('nothing is published without the record while the archived store itself holds a purge', async () => {
        const root = fresh('home'); makeHome(root); await seedBrain(addon, root);
        const store = await openRustStore(addon, join(root, '.gbrain', 'brain.rust'));
        try { await store.brain.insertFactPurge({ sourceId: 'default', visibility: 'world', subject: '*', factHash: 'h', requestId: PURGE }); } finally { await store.close(); }
        const archive = `${root}.gbrain-backup`;
        await forgeArchive(addon, root, archive);
        rmSync(join(root, '.gbrain', PURGE_MIRROR_FILE), { force: true });
        const { into, error } = await refusal(archive);
        expect(error).toMatchObject({ code: 'restore_step_unsupported', reason: 'purge_record_open' });
        expect(existsSync(join(into, '.gbrain'))).toBe(false);
        const { purge_replay } = await restoreBackup({ archive, into: fresh('restored'), addon, confirmRecord: async () => true }) as { purge_replay: PurgeReplayResult };
        expect(purge_replay.record_confirmed).toBe(true);
      });
      test('a record that lost its last purge restores as incomplete and names it; with no record and no sign of one, the restore warns', async () => {
        const named = async (last: string | null) => {
          const { root, archive } = await withMirror(() => null), into = fresh('restored');
          if (last) writeFileSync(join(root, '.gbrain', PURGE_LAST_FILE), marker([last]));
          const { purge_replay, reconnect_required } = await restoreBackup({ archive, into, addon, confirmRecord: async () => true }) as { purge_replay: PurgeReplayResult; reconnect_required: string[] };
          expect(JSON.parse(readFileSync(join(into, '.gbrain', PURGE_LAST_FILE), 'utf8')).request).toBeNull();
          return { purge_replay, exit: purgeReplayExitCode(purge_replay), said: reconnect_required.join('\n') };
        };
        const lost = await named(PURGE), never = await named(null);
        expect(lost).toMatchObject({ purge_replay: { state: 'incomplete', record: { state: 'incomplete', lost_requests: ['r1'] } }, exit: 19 });
        expect(lost.said).toContain('is incomplete: purge r1 is not in it any more');
        expect(never).toMatchObject({ purge_replay: { state: 'none', record: { state: 'missing' } }, exit: 0 });
        expect(never.said).toContain('GBrain cannot tell whether there were any');
        expect(never.said).toContain("This backup can't show what was purged after it was made.");
      });
    });
  });
});

/** The purge mirror is read before a restore decides what to replay; these need no addon, so they run where the round trip above is skipped. */
describe('the purge mirror a Rust restore reads', () => {
  let home: string;
  let count = 0;
  const intent = (request: string, extra: Record<string, unknown> = {}) => JSON.stringify({ kind: 'intent', request, source_id: 'default', source_incarnation: 'inc-1', ...extra });
  const committed = (request: string) => JSON.stringify({ kind: 'committed', request });
  /** A mirror file under a root that has a config (so an absent file means "no purges", not "root gone"). */
  const mirror = (lines: string[]): string => {
    const root = join(home, `root-${++count}`);
    mkdirSync(join(root, '.gbrain'), { recursive: true });
    writeFileSync(join(root, '.gbrain', 'config.json'), '{}');
    const path = join(root, '.gbrain', PURGE_MIRROR_FILE);
    writeFileSync(path, lines.map(l => `${l}\n`).join(''));
    return path;
  };
  beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-purge-mirror-')); });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('an intent and its commit are read as they were written', () => {
    const read = readMirrorForRestore(mirror([intent('r1'), committed('r1'), intent('r2')]));
    expect(read.state).toBe('ok');
    expect(read.state === 'ok' && read.lines.map(l => `${l.kind}:${l.request}`)).toEqual(['intent:r1', 'committed:r1', 'intent:r2']);
  });

  test('a purge the owner withdrew is not there to check', () => {
    const path = mirror([intent('r1'), committed('r1'), intent('r2'), committed('r2')]);
    expect(appendPurgeWithdrawn('r1', dirname(path))).toBe(true);
    const read = readMirrorForRestore(path);
    expect(read.state === 'ok' && read.lines.map(l => `${l.kind}:${l.request}`)).toEqual(['intent:r2', 'committed:r2']);
  });

  test('a damaged mark never takes out the purge it names', () => {
    const purges = [intent('r1'), committed('r1'), intent('r2'), committed('r2')], path = mirror(purges);
    appendPurgeWithdrawn('r1', dirname(path));
    const mark = readFileSync(path, 'utf8').trimEnd().split('\n').at(-1)!;
    for (const damaged of [mark.replace('"r1"', '"r2"'), mark.replace(/,"sum":"[^"]*"/, '')]) {
      expect(damaged).not.toBe(mark);
      const at = mirror([...purges, damaged]);
      expect(readMirrorForRestore(at)).toEqual({ state: 'corrupt' });
      const read = readPurgeRecord(at);
      expect([read.lines.length, read.withdrawn, read.damaged.at(-1)?.line]).toEqual([4, undefined, 5]);
    }
  });

  test('an absent mirror is "no purges" under a root that has a config, and "unavailable" when the root is gone', () => {
    const root = join(home, `root-${++count}`);
    mkdirSync(join(root, '.gbrain'), { recursive: true });
    expect(readMirrorForRestore(join(root, '.gbrain', PURGE_MIRROR_FILE))).toEqual({ state: 'unavailable' });
    writeFileSync(join(root, '.gbrain', 'config.json'), '{}');
    expect(readMirrorForRestore(join(root, '.gbrain', PURGE_MIRROR_FILE))).toEqual({ state: 'ok', lines: [] });
  });

  test('a mirror that cannot be trusted is corrupt, whichever way it is damaged', () => {
    const damaged = {
      'a line that is not JSON': ['{"kind":"intent"'],
      'an intent that names no source incarnation': [intent('r1', { source_incarnation: '' })],
      'an intent that names no source': [intent('r1', { source_id: undefined })],
      'a commit with no intent before it': [committed('r9')],
      'a line with no request': [JSON.stringify({ kind: 'intent', source_id: 'default', source_incarnation: 'inc-1' })],
      'a line that is not an object': ['null'],
    };
    for (const [name, lines] of Object.entries(damaged)) expect([name, readMirrorForRestore(mirror(lines))]).toEqual([name, { state: 'corrupt' }]);
  });
});
