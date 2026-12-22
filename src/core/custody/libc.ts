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
