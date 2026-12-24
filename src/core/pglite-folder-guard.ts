/**
 * Keeps an open PGLite datastore from writing into a brain folder that was replaced under it.
 *
 * Postgres keeps pages, file descriptors and its write log in memory. Once the owner puts another brain in this place
 * (moved in, deleted and copied in, or copied over the open files), one more write or the checkpoint at close mixes the
 * old brain into the new one, and nothing can take that back. So the check sits in the file layer, before every write:
 *
 * - the folder at this path is still the one that was opened. A pinned descriptor and the path are both read now, so a
 *   file system that hands out new inode numbers raises no alarm;
 * - `global/pg_control` still holds the bytes this instance read or wrote last. Every copy of a brain brings its own;
 * - the file being written is still the open one, with the size and modification time this instance left it with.
 *   Change time is not used: `chmod`, hard links and backup tools move it.
 *
 * The first miss is final: this instance writes nothing more to the folder and every later call gets the same error.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync, statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NodeFS } from '@electric-sql/pglite/nodefs';
import { BrainFolderReplacedError } from './pglite-lifecycle.ts';

/**
 * How a refused write leaves Postgres. A file error would not do: Postgres tries a failed write of its log again for ever,
 * and PGLite's statement loop drops every exception but its own long jump (this status), which it answers by calling into
 * the module once more. `retire` has made that call, like every other one, throw.
 */
class LeavePostgres extends Error { readonly status = 100; }
const CONTROL = 'global/pg_control';
/** Tools that put a modification time back do it in whole microseconds. */
const SAME_TIME_MS = 0.002;
const BLOCK = 8192;

interface Stat { ino: number; dev: number; size: number; mtimeMs: number }
interface OwnBlock { at: number; length: number; hash: number | bigint }
/** How this instance last saw a file; `own` is the last block it wrote there, 'any' when it changed it some other way. */
interface FileState { size: number; mtimeMs: number; own: OwnBlock | 'any' | null }
interface FsNode { mode: number }
interface FsStream { node: FsNode; nfd: number }
interface NodeOps {
  setattr(node: FsNode, attr: object): void;
  mknod(parent: FsNode, name: string, mode: number, dev: number): FsNode;
  rename(node: FsNode, parent: FsNode, name: string): void;
  unlink(parent: FsNode, name: string): void;
  rmdir(parent: FsNode, name: string): void;
  symlink(parent: FsNode, name: string, target: string): void;
}
interface StreamOps { write(stream: FsStream, buffer: { buffer: ArrayBuffer }, offset: number, length: number, position: number): number }
interface EmscriptenModule {
  [name: `_${string}`]: unknown;
  FS: {
    filesystems: { NODEFS: { realPath(node: FsNode): string; node_ops: NodeOps; stream_ops: StreamOps } };
  };
}

const gone = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
const sameFile = (a: Stat, b: Stat): boolean => a.ino === b.ino && a.dev === b.dev;
const sameState = (a: Pick<Stat, 'size' | 'mtimeMs'>, b: Stat): boolean => a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < SAME_TIME_MS;
const statOrNull = (path: string): Stat | null => { try { return statSync(path); } catch (error) { if (gone(error)) return null; throw error; } };

/** Watches one datastore folder from just before it is opened, under its lock, until it is closed. */
export class PgliteFolderGuard {
  /** The error every call gets once the folder is no longer the one that was opened. */
  replaced: BrainFolderReplacedError | null = null;
  private readonly root: string;
  private readonly named: string;
  private readonly controlPath: string;
  private released = false;
  private readonly pinned: number | null;
  private readonly opened: Stat;
  /**
   * A network or shared drive can report its own, later time for a write of ours; there, the last bytes we wrote decide
   * about a new time. They say nothing about the rest of the file, so on the system's own kind of disk a new time is enough.
   */
  private readonly exactTimes: boolean;
  private control: Buffer | null = null;
  private controlSeen: Stat | null = null;
  private readonly files = new Map<string, FileState>();
  private module: EmscriptenModule | null = null;

  /** `folder` is the canonical folder and must exist; `named` is the path the owner configured for it. */
  constructor(folder: string, named: string, private readonly onReplaced: (error: BrainFolderReplacedError) => void) {
    this.root = resolve(folder);
    this.named = resolve(named);
    this.controlPath = join(this.root, CONTROL);
    this.opened = statSync(this.root);
    let pinned: number | null = null;
    try { pinned = openSync(this.root, 'r'); } catch { /* Windows opens no folders; its file ids stay the same, so the recorded one does. */ }
    this.pinned = pinned;
    this.exactTimes = process.platform !== 'win32' && statfsSync(this.root).type === statfsSync('/').type;
    this.controlSeen = statOrNull(this.controlPath);
    if (this.controlSeen) this.control = readFileSync(this.controlPath);
    for (const entry of readdirSync(this.root, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      const now = entry.isFile() ? statOrNull(path) : null;
      if (now) this.files.set(path, { size: now.size, mtimeMs: now.mtimeMs, own: null });
    }
  }

  /** Throws the final error when the folder is no longer the one that was opened. */
  check(): void {
    if (this.replaced) throw this.replaced;
    let seen: string | null = null;
    if (this.released) return;
    try { seen = this.folderDifference(); } catch { /* A folder nobody can look at right now, like a network drive after a sleep, is not a replaced one. */ }
    if (seen) throw this.trip(seen);
  }

  /** Call once the datastore is closed: nothing may be written through this guard afterwards. */
  release(): void {
    if (this.released) return;
    this.released = true;
    if (this.pinned !== null) closeSync(this.pinned);
    this.files.clear();
  }

  /**
   * `options` for `PGlite.create`, with this guard as the file system. To build a new brain PGLite passes a copy of its
   * options to a second, in-memory instance, and the folder must not reach that one: hidden from the copy, it does not.
   */
  apply<T extends object>(options: T): T & { fs: NodeFS } {
    return Object.defineProperty({ ...options }, 'fs', { value: this.fileSystem(), enumerable: false }) as T & { fs: NodeFS };
  }

  /** PGLite's own Node file system with the check in front of everything that writes. */
  private fileSystem(): NodeFS {
    const wrap = (module: unknown): void => this.wrap(module as EmscriptenModule);
    return new (class extends NodeFS {
      override async init(...args: Parameters<NodeFS['init']>): ReturnType<NodeFS['init']> {
        const { emscriptenOpts } = await super.init(...args);
        return { emscriptenOpts: { ...emscriptenOpts, preRun: [...emscriptenOpts.preRun ?? [], wrap] } };
      }
    })(this.root);
  }

  private trip(seen: string): BrainFolderReplacedError {
    this.replaced = new BrainFolderReplacedError(this.named, seen);
    this.retire();
    this.onReplaced(this.replaced);
    return this.replaced;
  }

  /** No call into this Postgres runs again: it ends mid-write, so nothing in its memory can be trusted. */
  private retire(): void {
    const module = this.module;
    for (const name of module ? Object.keys(module) : []) {
      if (name.startsWith('_') && typeof module![name as `_${string}`] === 'function') module![name as `_${string}`] = () => { throw new LeavePostgres(this.replaced?.message); };
    }
  }

  private folderDifference(): string | null {
    const now = statOrNull(this.named);
    if (!now) return 'the folder is gone';
    if (!sameFile(now, this.pinned === null ? this.opened : fstatSync(this.pinned))) return 'another folder is in its place';
    if (!this.control || !this.controlSeen) return null;
    const control = statOrNull(this.controlPath);
    if (!control) return 'its files are gone';
    if (sameFile(control, this.controlSeen) && sameState(control, this.controlSeen)) return null;
    if (!readFileSync(this.controlPath).equals(this.control)) return 'another brain was copied over it';
    this.controlSeen = control;
    return null;
  }

  /** `fd` is the descriptor a write goes through; without one the path itself is about to change. */
  private fileDifference(path: string, fd?: number): string | null {
    const now = statOrNull(path);
    if (!now) return fd === undefined ? null : 'an open file is gone';
    if (fd !== undefined && !sameFile(now, fstatSync(fd))) return 'an open file was replaced';
    if (path === this.controlPath) return null;
    const last = this.files.get(path);
    // Postgres removes files of its write log it finds and no longer needs; a new brain's would be among them.
    if (!last) return 'a new file is in it';
    if (sameState(last, now)) return null;
    if (this.exactTimes || last.size !== now.size) return 'a file was changed';
    if (last.own !== 'any' && !(last.own && hashOf(path, last.own) === last.own.hash)) return 'a file was changed';
    this.files.set(path, { size: now.size, mtimeMs: now.mtimeMs, own: last.own });
    return null;
  }

  private wrap(module: EmscriptenModule): void {
    this.module = module;
    const { NODEFS } = module.FS.filesystems;
    const { node_ops: nodes, stream_ops: streams } = NODEFS;
    const { setattr, mknod, rename, unlink, rmdir, symlink } = nodes;
    const { write } = streams;
    const child = (parent: FsNode, name: string): string => join(NODEFS.realPath(parent), name);
    const allow = (path: string | null, fd?: number): void => {
      if (!this.replaced && !this.released) {
        let seen: string | null;
        try { seen = this.folderDifference() ?? (path === null ? null : this.fileDifference(path, fd)); }
        catch (error) { seen = `it can no longer be checked: ${(error as Error).message}`; }
        if (seen) this.trip(seen);
      }
      if (this.replaced || this.released) throw new LeavePostgres(this.replaced?.message);
    };
    const changed = (path: string): void => {
      const now = statOrNull(path);
      if (now) this.files.set(path, { size: now.size, mtimeMs: now.mtimeMs, own: 'any' });
      if (path === this.controlPath) { this.controlSeen = now; this.control ??= Buffer.alloc(0); }
    };
    streams.write = (stream, buffer, offset, length, position) => {
      const path = NODEFS.realPath(stream.node);
      allow(path, stream.nfd);
      const before = this.files.get(path)?.size ?? 0;
      const written = write(stream, buffer, offset, length, position);
      const now = fstatSync(stream.nfd);
      if (now.size !== Math.max(before, position + written)) this.trip('a file was changed');
      const tail = Math.min(written, BLOCK);
      const bytes = new Uint8Array(buffer.buffer, offset, written);
      this.files.set(path, { size: now.size, mtimeMs: now.mtimeMs, own: { at: position + written - tail, length: tail, hash: Bun.hash(bytes.subarray(written - tail)) } });
      if (path === this.controlPath) {
        const next = Buffer.alloc(Math.max(this.control?.length ?? 0, position + written));
        this.control?.copy(next);
        next.set(bytes, position);
        this.control = next;
        this.controlSeen = now;
      }
      return written;
    };
    nodes.setattr = (node, attr) => { const path = NODEFS.realPath(node); allow(path); setattr(node, attr); changed(path); };
    nodes.mknod = (parent, name, mode, dev) => { const path = child(parent, name); allow(path); const node = mknod(parent, name, mode, dev); changed(path); return node; };
    nodes.rename = (node, parent, name) => {
      const from = NODEFS.realPath(node), to = child(parent, name);
      allow(from);
      allow(to);
      const state = this.files.get(from);
      rename(node, parent, name);
      this.files.delete(from);
      if (state) this.files.set(to, state); else this.files.delete(to);
    };
    nodes.unlink = (parent, name) => { const path = child(parent, name); allow(path); unlink(parent, name); this.files.delete(path); };
    nodes.rmdir = (parent, name) => { allow(null); rmdir(parent, name); };
    nodes.symlink = (parent, name, target) => { allow(null); symlink(parent, name, target); };
  }
}

function hashOf(path: string, block: OwnBlock): number | bigint | null {
  const fd = openSync(path, 'r');
  try {
    const bytes = new Uint8Array(block.length);
    return readSync(fd, bytes, 0, block.length, block.at) === block.length ? Bun.hash(bytes) : null;
  } finally { closeSync(fd); }
}
