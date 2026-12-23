/**
 * Makes a persistent PGLite brain survive a power cut (#13537). PGLite starts Postgres with fsync off, and its Node
 * filesystem has no sync call, so turning fsync on alone still leaves every commit in the operating system's cache.
 * `durablePgliteOptions` turns fsync on, picks `wal_sync_method=fsync` (the default, fdatasync, is an empty function in
 * PGLite's runtime) and gives the filesystem a sync call that reaches the disk. In-memory brains keep PGLite's defaults.
 */
import type { Extension } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from './engine.ts';
import type { EmbeddedPgliteOptions } from './pglite-embedded-assets.ts';

/** `fcntl` command that makes a Mac's drive empty its own cache; `fsync` there only hands the data to the drive. */
const F_FULLFSYNC = 51;
/** What a filesystem that cannot sync at all answers. The brain then runs as it did before, not refuses to open. */
const SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

/** The same answer from a Mac's full sync, as errno: ENODEV, EINVAL, ENOTTY, ENOTSUP, ENOSYS, EOPNOTSUPP. */
const FULL_SYNC_UNSUPPORTED = new Set([19, 22, 25, 45, 78, 102]);
const EINTR = 4;

/** Runs the full sync on an open file and returns its errno, 0 when it worked. */
export type FullSync = (fd: number) => number;
let fullSync: FullSync | null | undefined;

function macFullSync(): FullSync | null {
  if (fullSync !== undefined) return fullSync;
  fullSync = null;
  if (process.platform !== 'darwin' || typeof Bun === 'undefined') return fullSync;
  try {
    const { dlopen, FFIType, read } = require('bun:ffi') as typeof import('bun:ffi');
    const { symbols } = dlopen('libSystem.B.dylib', {
      fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      __error: { args: [], returns: FFIType.ptr },
    });
    fullSync = fd => symbols.fcntl(fd, F_FULLFSYNC) !== -1 ? 0 : read.i32(symbols.__error()!);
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
export function syncFd(fd: number, path: string, full: FullSync | null = macFullSync()): void {
  if (full && ORDERING_FILE.test(path)) {
    let errno = full(fd);
    while (errno === EINTR) errno = full(fd);
    if (errno === 0) return;
    if (!FULL_SYNC_UNSUPPORTED.has(errno)) throw Object.assign(new Error(`the drive refused a full sync, errno ${errno}`), { code: 'EIO', errno });
  }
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
        try {
          if (typeof stream.nfd === 'number') syncFd(stream.nfd, path);
          else syncPath(path, FS.isDir(stream.node.mode)); // NODEFS opens no file for a directory
        } catch (error) { stopAfterFailedSync(path, error as Error); }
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
const lastSyncFailed = new WeakSet<BrainEngine>();

/**
 * For a step in a command that owns its process and saves many pages before it reports any (`gbrain import`): commits
 * stop waiting for the disk one by one, and all of them are on the disk when this returns or throws. The log keeps its
 * order, so a cut in between leaves a sound brain without the last, unreported, commits. Never for `serve`, where the
 * same session confirms other callers' saves. A transaction that sets `synchronous_commit` to `on` itself still waits.
 */
export async function withCommitsSyncedTogether<T>(engine: BrainEngine, run: () => Promise<T>): Promise<T> {
  if (engine.kind !== 'pglite' || notWaitingForDisk.has(engine)) return run();
  await engine.executeRaw('SET synchronous_commit = off');
  notWaitingForDisk.add(engine);
  try { return await run(); } finally {
    try { await syncCommits(engine); lastSyncFailed.delete(engine); } catch (error) { lastSyncFailed.add(engine); throw error; } finally {
      notWaitingForDisk.delete(engine);
      await engine.executeRaw('SET synchronous_commit = on');
    }
  }
}

/** Puts every finished commit on the disk. Inside `withCommitsSyncedTogether`, call it before a resume file names pages as done. */
export async function syncCommits(engine: BrainEngine): Promise<void> {
  if (notWaitingForDisk.has(engine)) await engine.executeRaw("SELECT pg_logical_emit_message(false, 'gbrain', 'sync', true)"); // `true` flushes the log up to here
}

/** True after `withCommitsSyncedTogether` could not put its last commits on the disk: a resume file must not name them. */
export const commitsMayBeUnsynced = (engine: BrainEngine): boolean => lastSyncFailed.has(engine);

/** True for a directory PGLite is about to create a database in. */
export function isNewDataDir(dataDir: string): boolean {
  return !existsSync(join(dataDir, 'PG_VERSION'));
}

const cannotOpen = (error: unknown): boolean => {
  const { code = '', syscall } = error as NodeJS.ErrnoException;
  return syscall === 'open' && (code === 'EACCES' || code === 'EPERM');
};

/** Syncs a folder, so that the names in it survive a cut. One this process may not open is left to its owner. */
export function syncFolderEntries(dir: string): void {
  try { syncPath(dir, true); } catch (error) { if (!cannotOpen(error)) throw error; }
}

/** The disk failed before the database was opened: nothing was changed, and a WAL repair would not help. */
export class PgliteDiskSyncError extends Error {
  readonly code = 'storage_error';
  constructor(path: string, cause: Error) {
    super(`gbrain could not sync its database to the disk, so it did not open it (${cause.message}).\nFile: ${path}\nFix: check the disk for free space and errors, then try again.`, { cause });
    this.name = 'PgliteDiskSyncError';
  }
}

/** An error before the open is the disk's. Left as it is, the open would read its text, path included, for signs of a damaged log. */
function orDiskError<T>(path: string, run: () => T): T {
  try { return run(); } catch (error) { throw new PgliteDiskSyncError(path, error as Error); }
}

/**
 * A file next to the brain directory, written after a clean close. It names the `pg_control` of that moment, so a copy, a restore or an older gbrain makes it
 * wrong. Only a brain whose files were all synced gets one, and a file of that name that is not ours is left alone.
 */
const markerPath = (dataDir: string): string => `${dataDir}.gbrain-synced`;
const MARKER_HEADER = 'gbrain power-cut marker v1\n';
function markerFor(dataDir: string): string {
  const { ino, ctimeNs, size } = statSync(join(dataDir, 'global', 'pg_control'), { bigint: true });
  return `${MARKER_HEADER}${ino}:${ctimeNs}:${size}\n`;
}
/** The marker's text, '' without one, null when something else has its name. */
function readMarker(dataDir: string): string | null {
  const file = markerPath(dataDir);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return '';
  const text = stat.isFile() && stat.size < 200 ? readFileSync(file, 'utf8') : '';
  return text.startsWith(MARKER_HEADER) ? text : null;
}

/** For a clean close of a brain `syncDataDir` returned for: the next open need not sync it all again. */
export function markDataDirSynced(dataDir: string): void {
  try {
    if (readMarker(dataDir) === null) return;
    const next = `${markerPath(dataDir)}.${randomUUID()}`;
    writeFileSync(next, markerFor(dataDir), { flag: 'wx' });
    syncPath(next, false);
    renameSync(next, markerPath(dataDir));
  } catch { /* the next open syncs everything */ }
}

/**
 * Puts a whole brain directory on the disk before anything relies on it, or throws. Postgres trusts the files a clean
 * shutdown left, but they may never have been synced: initdb and every release before this one ran without, and so does a
 * copy. The folders above are synced too, because a new brain's own folder can be as new as the brain.
 */
export function syncDataDir(dataDir: string): void {
  try { if (readMarker(dataDir) === markerFor(dataDir)) return; } catch { /* sync everything */ }
  const sync = (path: string, directory: boolean, required = true): void => {
    try { syncPath(path, directory); } catch (error) {
      if (required || !cannotOpen(error)) throw new PgliteDiskSyncError(path, error as Error);
    }
  };
  const walk = (dir: string): void => {
    for (const entry of orDiskError(dir, () => readdirSync(dir, { withFileTypes: true }))) {
      if (entry.name === '.gbrain-lock') continue; // rewritten all the time by the lock's heartbeat
      if (dir === dataDir && entry.name === 'lost+found') continue; // a mount root's own folder, which only root may read
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.isFile()) sync(join(dir, entry.name), false, dir !== dataDir || entry.name === 'PG_VERSION'); // the other files at the top hold settings, not data
    }
    sync(dir, true);
  };
  walk(dataDir);
  for (let dir = dirname(dataDir); ; dir = dirname(dir)) {
    try { syncFolderEntries(dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EROFS') throw new PgliteDiskSyncError(dir, error as Error); // nothing new can be in a read-only folder
    }
    if (dir === dirname(dir)) break;
  }
  sync(join(dataDir, 'global', 'pg_control'), false); // last, so a Mac's full sync covers every file above
}

/**
 * A power cut can leave `postmaster.pid` empty, and Postgres then refuses to start. The caller holds the brain's kernel
 * lock, so no other gbrain process is starting on it and the empty file names nobody. A file with a process ID in it
 * is Postgres's to judge.
 */
export function preparePgliteDirAfterPowerCut(dataDir: string): void {
  const file = join(dataDir, 'postmaster.pid');
  const stat = orDiskError(file, () => lstatSync(file, { throwIfNoEntry: false }));
  if (!stat?.isFile() || stat.size !== 0) return;
  orDiskError(file, () => unlinkSync(file));
  console.warn([
    'gbrain opened this brain after it was cut off, probably by a power failure or a system crash.',
    `    What it did: removed the empty lock file ${file}. Nothing else was changed.`,
    '    Saves from just before the cut may be missing. If the notes are still in your Markdown folder, run',
    '    `gbrain import <folder>` to bring those back. Saves that were only in the database cannot be brought back that way.',
  ].join('\n'));
}
