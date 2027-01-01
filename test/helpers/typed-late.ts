import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { sweepReplacedFiles } from '../../src/core/replace-file.ts';

export const TYPED_LATE = 'Typed by a person.\n';
/**
 * What a page's file holds when somebody opened it before `run`, which replaces or removes it, and wrote into it afterwards
 * (src/core/replace-file.ts). Call it with the GBRAIN_HOME that `run` uses. `seen` looks at the file before the text goes in.
 */
export async function typedDuring(path: string, run: () => unknown, seen?: () => void): Promise<string> {
  const fd = openSync(path, 'a');
  try { await run(); seen?.(); writeSync(fd, TYPED_LATE); } finally { closeSync(fd); }
  await sweepReplacedFiles();
  return readFileSync(path, 'utf8');
}
