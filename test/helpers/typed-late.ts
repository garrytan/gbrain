import { expect } from 'bun:test';
import { closeSync, existsSync, openSync, readFileSync, writeSync } from 'node:fs';
import { sweepReplacedFiles } from '../../src/core/replace-file.ts';
import { accessOf, limitAccess } from './file-access.ts';

export const TYPED_LATE = 'Typed by a person.\n';
/**
 * What a page's file holds when somebody opened it before `run`, which replaces or removes it, and wrote into it afterwards
 * (src/core/replace-file.ts). Call it with the GBRAIN_HOME that `run` uses. `seen` looks at the file before the text goes in.
 * The same people can open the file afterwards.
 */
export async function typedDuring(path: string, run: () => unknown, seen?: () => void): Promise<string> {
  const fd = openSync(path, 'a'), access = limitAccess(path);
  try { await run(); if (existsSync(path)) expect(accessOf(path)).toBe(access); seen?.(); writeSync(fd, TYPED_LATE); } finally { closeSync(fd); }
  await sweepReplacedFiles();
  return readFileSync(path, 'utf8');
}
