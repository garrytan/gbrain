/**
 * The one way to change part of a file the user also edits (a resolver, AGENTS.md, a bootstrap script): read it exactly or
 * refuse, then replace it in one step, and only when it still holds what was read.
 */
import { accessSync, constants, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { atomicWriteTextFile, resolveWriteTarget } from './bootstrap/atomic-write.ts';
import { lossyRewriteRefusal } from './lossy-rewrite.ts';

export interface UserFile {
  /** The file itself, wherever a link at the given path led when it was read. */
  path: string;
  /** The file's text, '' when there is no file. */
  text: string;
  /** Writes `next`, with the bytes that were read copied to `backupPath` first. */
  write(next: string, backupPath?: string): void;
}

/** Throws `file_not_utf8` for a file gbrain cannot read exactly; `write` throws `file_changed` when someone saved it meanwhile. */
export function openUserFile(path: string): UserFile {
  const refusal = lossyRewriteRefusal(path, '\uFFFD');
  if (refusal) throw refusal;
  const target = resolveWriteTarget(path);
  const read = () => (existsSync(target) ? readFileSync(target) : null);
  const before = read();
  return {
    path: target,
    text: before?.toString('utf8') ?? '',
    write(next, backupPath) {
      if (before) accessSync(path, constants.W_OK); // the rename below would also replace a file made read-only
      if (backupPath && before) writeFileSync(backupPath, before, { mode: 0o600, flag: 'wx' }); // never over an earlier copy
      atomicWriteTextFile(path, next, { freshMode: 0o644, beforeReplace: () => {
        const now = read();
        if (resolveWriteTarget(path) !== target || resolveWriteTarget(target) !== target || (before === null ? now !== null : !now?.equals(before))) {
          throw Object.assign(new Error(`${path} changed while gbrain was editing it, so it was left unchanged. Run this again.`), { code: 'file_changed' });
        }
      } });
    },
  };
}
