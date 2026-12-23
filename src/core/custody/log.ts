/** A local record of who took what out: ids and command names only. Also the trace of an unexpected failure. */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createAuditWriter } from '../audit/audit-writer.ts';
import { gbrainPath } from '../config.ts';
import { mkdirPrivate } from '../atomic-write.ts';
import { writeNewPrivateFile } from './change.ts';

interface CustodyUse { ts: string; action: string; ids: string[] }
const writer = createAuditWriter<CustodyUse>({ featureName: 'custody', errorLabel: 'custody audit', fileMode: 0o600 });

export function recordUse(action: string, ids: readonly string[]): void {
  writer.log({ action, ids: [...ids] });
}

/** Where it failed, never what it held: an error's message can quote file content, so only its kind and code locations are kept. */
export function writeTrace(error: unknown): string | null {
  try {
    const { name, code, syscall, stack } = error as NodeJS.ErrnoException;
    const word = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(value) ? value : 'unknown';
    const frames = (stack ?? '').split('\n').filter(line => /^\s+at [\w.<> ]*\(?[^\s'"]+:\d+:\d+\)?$/.test(line));
    const folder = gbrainPath('creds', 'logs');
    mkdirPrivate(folder, gbrainPath('creds'));
    const path = join(folder, `custody-internal-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.log`);
    writeNewPrivateFile(path, Buffer.from([`gbrain custody internal error`, `kind: ${word(name)}`, `code: ${word(code)}`, `step: ${word(syscall)}`, ...frames, ''].join('\n'), 'utf8'));
    return path;
  } catch { return null; }
}
