/** Calls of the system's C library that the runtime has no function for. */
type Kind = 'i32' | 'i64' | 'u64' | 'ptr';
type Value = number | string | Uint8Array;
type Call = (...values: Value[]) => { result: number; errno: number };
const loaded = new Map<string, Call | null>();
const LIBRARIES = process.platform === 'darwin' ? ['libSystem.B.dylib'] : ['libc.so.6', 'libc.so', `libc.musl-${process.arch === 'x64' ? 'x86_64' : 'aarch64'}.so.1`];

/** Null where the system has no such call. The caller then does without, or refuses. */
export function systemCall(name: string, args: readonly Kind[], returns: 'i32' | 'i64' = 'i32'): Call | null {
  const known = loaded.get(name);
  if (known !== undefined) return known;
  let call: Call | null = null;
  for (const library of LIBRARIES) try {
    const { dlopen, FFIType, ptr, read } = require('bun:ffi') as typeof import('bun:ffi');
    const error = process.platform === 'darwin' ? '__error' : '__errno_location';
    const { symbols } = dlopen(library, { [name]: { args: args.map(kind => FFIType[kind]), returns: FFIType[returns] }, [error]: { args: [], returns: FFIType.ptr } }) as unknown as { symbols: Record<string, (...values: unknown[]) => number | bigint> };
    call = (...values) => {
      const held = values.map(value => typeof value === 'string' ? Buffer.from(`${value}\0`) : value);
      const result = Number(symbols[name]!(...held.map(value => typeof value === 'number' ? value : ptr(value))));
      return { result, errno: read.i32(symbols[error]!() as never, 0) };
    };
    break;
  } catch { /* silent-read-ok: the next spelling of the C library */ }
  loaded.set(name, call);
  return call;
}

export type Moved = 'moved' | 'exists' | 'refused';
const HERE = process.platform === 'darwin' ? -2 : -100;
const EEXIST = 17;
const NEW = process.platform === 'darwin' ? 4 : 1;
const SWAP = 2;
const LOCK_NOW = 2 | 4, BUSY = process.platform === 'darwin' ? 35 : 11;
const renames = (): Call | null => process.platform === 'darwin' ? systemCall('renameatx_np', ['i32', 'ptr', 'i32', 'ptr', 'i32']) : systemCall('syscall', ['i64', 'i32', 'ptr', 'i32', 'ptr', 'i32'], 'i64');
let plain = false;
/** A disk or system whose renames always replace, as on NFS. */
export function __setPlainRenamesForTest(on: boolean): void { plain = on; }
function rename(folder: number, from: string, to: string, how: number): Moved {
  if (plain) return 'refused';
  const call = renames(), done = process.platform === 'darwin' ? call?.(folder, from, folder, to, how) : call?.(process.arch === 'x64' ? 316 : 276, folder, from, folder, to, how);
  return !done ? 'refused' : done.result === 0 ? 'moved' : done.errno === EEXIST ? 'exists' : 'refused';
}
/** Moves something to a name that must be free, in one step. `refused` when the disk or the system can't. The names are in an open folder, or paths. */
export const moveToFree = (from: string, to: string, folder = HERE): Moved => rename(folder, from, to, NEW);
/** Two files change places in one step: each path always has a file, and neither is lost. False when the disk or the system can't, or one is gone. */
export const exchange = (one: string, other: string): boolean => rename(HERE, one, other, SWAP) === 'moved';
/** An advisory lock on an open file, without waiting. False only when somebody else has it. */
export function lockFile(fd: number): boolean {
  const done = systemCall('flock', ['i32', 'i32'])?.(fd, LOCK_NOW);
  return !done || done.result === 0 || done.errno !== BUSY;
}
