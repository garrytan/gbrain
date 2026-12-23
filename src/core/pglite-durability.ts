/**
 * Makes a persistent PGLite brain survive a power cut (#13537). PGLite starts Postgres with fsync off, and its Node
 * filesystem has no sync call, so turning fsync on alone still leaves every commit in the operating system's cache.
 * `durablePgliteOptions` turns fsync on, picks `wal_sync_method=fsync` (the default, fdatasync, is an empty function in
 * PGLite's runtime) and gives the filesystem a sync call that reaches the disk. In-memory brains keep PGLite's defaults.
 */
import type { Extension } from '@electric-sql/pglite';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from './engine.ts';
import type { EmbeddedPgliteOptions } from './pglite-embedded-assets.ts';

/** `fcntl` command that makes a Mac's drive empty its own cache; `fsync` there only hands the data to the drive. */
const F_FULLFSYNC = 51;
/** What a filesystem that cannot sync at all answers. The brain then runs as it did before, not refuses to open. */
const SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

let fullSync: ((fd: number) => boolean) | null | undefined;

function macFullSync(): ((fd: number) => boolean) | null {
  if (fullSync !== undefined) return fullSync;
  fullSync = null;
  if (process.platform !== 'darwin' || typeof Bun === 'undefined') return fullSync;
  try {
    const { dlopen, FFIType } = require('bun:ffi') as typeof import('bun:ffi');
    const { symbols } = dlopen('libSystem.B.dylib', { fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    fullSync = fd => symbols.fcntl(fd, F_FULLFSYNC) !== -1;
  } catch { /* fsync below is the best this process can do */ }
  return fullSync;
}

/**
 * A Mac's full sync empties the drive's whole cache, so only the files Postgres waits on before it goes on need one: the
 * write-ahead log and pg_control. Everything a checkpoint wrote before them reaches the drive through the plain sync and
 * the disk with the next of these, which Postgres always asks for before it relies on that checkpoint.
 */
const ORDERING_FILE = /(?:^|[\\/])(?:pg_wal(?:[\\/]|$)|global[\\/]pg_control$)/;

/** Puts an open file's data on the disk, or throws the filesystem's error. */
export function syncFd(fd: number, path: string): void {
  if (ORDERING_FILE.test(path) && macFullSync()?.(fd)) return;
  try { fsyncSync(fd); }
  catch (error) { if (!SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) throw error; }
}

function syncPath(path: string, directory: boolean): void {
  if (directory && process.platform === 'win32') return; // Windows cannot sync a directory.
  const fd = openSync(path, directory || process.platform !== 'win32' ? 'r' : 'r+');
  try { syncFd(fd, path); } finally { closeSync(fd); }
}

/**
 * Postgres stops its server when a file cannot be synced, because what it already wrote may be gone. PGLite's backend
 * cannot stop: it stays half-alive and the next query never returns. So this process stops, before anyone is told that
 * the save worked, and the next open recovers from the write-ahead log.
 */
function stopAfterFailedSync(path: string, error: Error): never {
  try {
    writeSync(2, `Error [storage_error]: gbrain could not write its database to the disk (${error.message}), so it stopped. The save in progress is not confirmed.\n`
      + `File: ${path}\nFix: check the disk for free space and errors, then run the command or start gbrain serve again.\n`);
  } finally { process.exit(1); }
}

interface NodeFsStream { nfd?: number | null; node: { mode: number } }
interface NodeFsModule {
  FS: {
    isDir(mode: number): boolean;
    filesystems: { NODEFS: {
      realPath(node: NodeFsStream['node']): string;
      tryFSOperation<T>(run: () => T): T;
      stream_ops: { fsync?: (stream: NodeFsStream) => number };
    } };
  };
}

const nodeFsSync: Extension = {
  name: 'gbrain_node_fs_sync',
  setup: async (_pg, emscriptenOpts) => ({
    emscriptenOpts: { ...emscriptenOpts, preRun: [...(emscriptenOpts.preRun ?? []), (mod: NodeFsModule) => {
      const { FS } = mod;
      const { NODEFS } = FS.filesystems;
      NODEFS.stream_ops.fsync = stream => NODEFS.tryFSOperation(() => {
        const path = NODEFS.realPath(stream.node);
        if (typeof stream.nfd !== 'number') { syncPath(path, FS.isDir(stream.node.mode)); return 0; } // a directory: Postgres judges the error
        try { syncFd(stream.nfd, path); } catch (error) { stopAfterFailedSync(path, error as Error); }
        return 0;
      });
    }] },
  }),
};

/** The options for a brain in a directory: every confirmed commit is on the disk. */
export function durablePgliteOptions(options: EmbeddedPgliteOptions): EmbeddedPgliteOptions {
  return {
    ...options,
    extensions: { ...options.extensions, gbrain_node_fs_sync: nodeFsSync } as EmbeddedPgliteOptions['extensions'],
    startParams: [...options.startParams, '-c', 'fsync=on', '-c', 'wal_sync_method=fsync'],
  };
}

const notWaitingForDisk = new WeakSet<BrainEngine>();

/**
 * For a command that owns its process and saves many pages before it reports any (`gbrain import`): commits stop waiting
 * for the disk one by one, and `syncCommits` waits once for all of them. The log keeps its order, so a cut in between
 * leaves a sound brain without the last, unreported, commits. Never for `serve`, where the same session confirms other
 * callers' saves. A transaction that sets `synchronous_commit` to `on` itself still waits.
 */
export async function withCommitsSyncedTogether<T>(engine: BrainEngine, run: () => Promise<T>): Promise<T> {
  if (engine.kind !== 'pglite') return run();
  await engine.executeRaw('SET synchronous_commit = off');
  notWaitingForDisk.add(engine);
  try { return await run(); } finally {
    await syncCommits(engine);
    notWaitingForDisk.delete(engine);
    await engine.executeRaw('SET synchronous_commit = on');
  }
}

/** Puts every finished commit on the disk. Inside `withCommitsSyncedTogether`, call it before a result is reported or a resume file names pages as done. */
export async function syncCommits(engine: BrainEngine): Promise<void> {
  if (notWaitingForDisk.has(engine)) await engine.executeRaw("SELECT pg_logical_emit_message(false, 'gbrain', 'sync', true)"); // `true` flushes the log up to here
}

/** True for a directory PGLite is about to create a database in. */
export function isNewDataDir(dataDir: string): boolean {
  return !existsSync(join(dataDir, 'PG_VERSION'));
}

/** Syncs a brain directory just created: initdb writes its files before the filesystem above has its sync call. */
export function syncNewDataDir(dataDir: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.isFile()) syncPath(join(dir, entry.name), false);
    }
    syncPath(dir, true);
  };
  walk(dataDir);
  syncPath(dirname(dataDir), true);
  syncPath(join(dataDir, 'global', 'pg_control'), false); // last, so a Mac's full sync covers every file above
}

/**
 * A power cut can leave `postmaster.pid` empty, and Postgres then refuses to start. The caller holds the brain's kernel
 * lock, so no other gbrain process is starting on it and the empty file names nobody. A file with a process ID in it
 * is Postgres's to judge.
 */
export function preparePgliteDirAfterPowerCut(dataDir: string): void {
  const file = join(dataDir, 'postmaster.pid');
  if (!existsSync(file) || statSync(file).size !== 0) return;
  unlinkSync(file);
  console.warn([
    'gbrain opened this brain after it was cut off, probably by a power failure or a system crash.',
    `    What it did: removed the empty lock file ${file}. Nothing else was changed.`,
    '    Saves from just before the cut may be missing. If the notes are still in your Markdown folder, run',
    '    `gbrain import <folder>` to bring those back. Saves that were only in the database cannot be brought back that way.',
  ].join('\n'));
}
