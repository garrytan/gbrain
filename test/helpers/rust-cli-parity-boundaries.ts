import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { refusalIn, type Refusal } from './rust-parity-proof.ts';

/** Successful MCP results are content, even when that content resembles an error envelope. */
export function refusalForMcpReply(reply: { isError: boolean; text: string }): Refusal | null {
  return reply.isError ? refusalIn(reply.text) : null;
}

/**
 * Serialize a successful export's regular files only. `lstat` rejects links before a read can follow them, and an
 * export directory is not allowed to contain device, socket, FIFO, or other special entries.
 */
export function exportTreeBytes(dir: string): Buffer {
  if (!existsSync(dir)) return Buffer.alloc(0);
  const files: string[] = [];
  const walk = (current: string): void => {
    const entry = lstatSync(current);
    if (entry.isSymbolicLink()) throw new Error(`export contains a symbolic link: ${relative(dir, current) || '.'}`);
    if (entry.isDirectory()) {
      for (const name of readdirSync(current).sort()) walk(join(current, name));
      return;
    }
    if (!entry.isFile()) throw new Error(`export contains a non-regular file: ${relative(dir, current) || '.'}`);
    files.push(current);
  };
  walk(dir);
  return Buffer.concat(files.flatMap((file) => {
    const bytes = readFileSync(file);
    return [Buffer.from(`== ${relative(dir, file)} (${bytes.length} bytes)\n`, 'utf8'), bytes, Buffer.from('\n')];
  }));
}
