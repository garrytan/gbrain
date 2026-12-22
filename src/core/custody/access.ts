/**
 * Requests from programs: MCP and the SDK. Each one that gets here leaves one line in the local audit log, written and read
 * back before the answer goes out. A caller never learns why it was refused, nor that something it may not see exists.
 */
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { mkdirPrivate } from '../atomic-write.ts';
import { computeIsoWeekFilename, resolveAuditDir } from '../audit/audit-writer.ts';
import type { CustodyDirs } from './change.ts';
import { readPolicy, type Action } from './policy.ts';
import { isStored, resolveGranted, type Resolved } from './resolver.ts';
import { custodyDirs } from './state.ts';
import { CREDENTIAL_ID, isText } from './types.ts';

/** Who asks. `allowed: false` is a caller that no policy can admit; the log names it all the same. */
export interface Caller { principal: string; allowed: boolean }
export class AuditUnavailableError extends Error { constructor(readonly folder: string) { super('The audit log cannot be written.'); } }

/** The line has to be there, whole, when this returns. Another program's lines may come before and after it. */
function writeAudit(line: { principal: string; action: string; id: string | null; outcome: 'allowed' | 'denied' }): void {
  const folder = resolveAuditDir(), now = new Date();
  const bytes = Buffer.from(`${JSON.stringify({ ts: now.toISOString(), ...line })}\n`);
  let fd: number | null = null;
  try {
    mkdirPrivate(folder);
    fd = openSync(join(folder, computeIsoWeekFilename('custody', now)), constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const before = fstatSync(fd);
    if (!before.isFile() || before.uid !== process.geteuid?.() || (before.mode & 0o077) !== 0) throw new Error('unsafe');
    if (writeSync(fd, bytes) !== bytes.length) throw new Error('short');
    fsyncSync(fd);
    const added = Buffer.alloc(fstatSync(fd).size - before.size);
    for (let at = 0, got = 1; at < added.length && got > 0; at += got) got = readSync(fd, added, at, added.length - at, before.size + at);
    if (!added.includes(bytes)) throw new Error('lost');
  } catch { throw new AuditUnavailableError(folder); } finally { if (fd !== null) closeSync(fd); }
}

async function ask<T>(caller: Caller, action: Action | 'reload', asked: string | null, sources: () => Promise<readonly string[]>, answer: (found: Resolved[]) => T | null): Promise<T | null> {
  const dirs = custodyDirs(), id = isText(CREDENTIAL_ID, asked) ? asked : null;
  let found: Resolved[] = [], failed = false;
  try {
    const policy = caller.allowed && (asked === null || id !== null) ? readPolicy(dirs.creds) : null;
    if (policy?.grants.length) found = await resolveGranted(dirs, policy, caller.principal, action === 'reload' ? 'metadata' : action, await sources(), id);
  }
  catch { failed = true; } // silent-read-ok: a store or policy that can't be read grants nothing, and gbrain custody doctor names the reason
  const result = failed ? null : answer(found);
  writeAudit({ principal: caller.principal, action, id: asked === null ? null : id !== null && isStored(dirs, id) ? id : 'unknown', outcome: result === null || found.length === 0 ? 'denied' : 'allowed' });
  return result;
}

/** Everything this caller may see. Empty also when it may see nothing. */
export const listFor = async (caller: Caller, sources: () => Promise<readonly string[]>): Promise<Resolved[]> => await ask(caller, 'metadata', null, sources, found => found) ?? [];
/** One credential, or null when the caller has no such grant. */
export const oneFor = (caller: Caller, action: Action, id: string, sources: () => Promise<readonly string[]>): Promise<Resolved | null> => ask(caller, action, id, sources, found => found[0] ?? null);

export async function reloadFor(caller: Caller, sources: () => Promise<readonly string[]>): Promise<void> { await ask(caller, 'reload', null, sources, found => found); }

export const auditRefused = (principal: string, action: string): void => writeAudit({ principal, action, id: null, outcome: 'denied' });
