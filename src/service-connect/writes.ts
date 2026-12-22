/**
 * The record that keeps a change from reaching a service twice
 * (~/.gbrain/service-writes.json, 0600). A note is on disk before a change is
 * sent and goes away once the agent has its answer. A note left behind means
 * nobody knows whether the change happened: that tool then refuses every
 * further change on the account, for every agent, until the owner has looked.
 * A retry is often worded differently, so only an owner can tell it apart.
 *
 * Notes hold no content. The fingerprint is keyed with a random key per file
 * and only tells two identical changes in flight apart.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { atomicWriteFileSync } from '../core/atomic-write.ts';
import { gbrainPath } from '../core/config.ts';
import { withVaultLockAsync } from '../core/creds/vault.ts';
import { readPrivateText } from '../core/harness/credentials.ts';
import type { Principal } from './grants.ts';
import { agentRefusal, ownerRefusal } from './refusal.ts';

export interface WriteNote extends Principal { id: string; service: string; account: string; tool: string; at: string; pid: number; fingerprint: string; lost?: true }
interface WriteRecord { version: 1; key: string; writes: WriteNote[] }

const MAX_BYTES = 1024 * 1024;
/** Longer than any call may take, so an older note can't belong to a call that is still running. */
const IN_FLIGHT_MS = 90_000;

export const writesPath = () => gbrainPath('service-writes.json');

const isNote = (n: Partial<Record<keyof WriteNote, unknown>> | null) => !!n && Number.isInteger(n.pid) && !Number.isNaN(Date.parse(String(n.at)))
  && [n.id, n.service, n.account, n.tool, n.fingerprint, n.user, n.brain, n.client].every(v => typeof v === 'string' && v !== '');

function read(path: string): WriteRecord {
  if (!existsSync(path)) return { version: 1, key: randomBytes(32).toString('hex'), writes: [] };
  try {
    const raw = JSON.parse(readPrivateText(path, MAX_BYTES)) as WriteRecord | null;
    if (raw?.version !== 1 || typeof raw.key !== 'string' || !/^[0-9a-f]{64}$/.test(raw.key) || !Array.isArray(raw.writes) || !raw.writes.every(isNote)) throw new Error('not a list of changes');
    return raw;
  } catch (e) {
    throw ownerRefusal('service_write_record_invalid', `The record of changes can't be read, so no change was sent: ${e instanceof SyntaxError ? 'invalid JSON' : (e as Error).message}.`,
      'Ask the owner to look at ~/.gbrain/service-writes.json, and to check the services for changes whose result is unknown before moving it away.');
  }
}

function edit<T>(path: string, change: (record: WriteRecord) => T): Promise<T> {
  return withVaultLockAsync(path, () => {
    const record = read(path);
    const result = change(record);
    atomicWriteFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    return result;
  });
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
const isLost = (n: WriteNote) => n.lost === true || Date.now() - Date.parse(n.at) > IN_FLIGHT_MS || !running(n.pid);

/** The same arguments in another order are the same change. */
const ordered = (v: unknown): unknown => Array.isArray(v) ? v.map(ordered)
  : v !== null && typeof v === 'object' ? Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, ordered(x)])
    : v;

/** Put the note on disk, or refuse. Nothing may be sent before this returns. */
export function beginWrite(who: Principal, to: { service: string; account: string; tool: string }, args: unknown, path = writesPath()): Promise<string> {
  return edit(path, record => {
    const fingerprint = createHmac('sha256', record.key).update(JSON.stringify([to.service, to.account, to.tool, ordered(args ?? {})])).digest('hex');
    const same = record.writes.filter(n => n.service === to.service && n.account === to.account && n.tool === to.tool);
    const lost = same.find(isLost);
    if (lost) {
      throw ownerRefusal('service_write_unconfirmed', `Nothing was sent. ${lost.client} used ${to.tool} in ${to.service}, account ${to.account}, at ${lost.at}, and nobody knows whether that change happened.`,
        `Ask the owner to open ${to.service} as ${to.account}, look for what ${to.tool} changed around ${lost.at}, and then run the command.`, ['gbrain', 'services', 'clear-write', lost.id]);
    }
    if (same.some(n => n.fingerprint === fingerprint)) {
      throw agentRefusal('service_write_in_progress', `Nothing was sent. The same change to ${to.service} is being made right now.`, 'Wait for its result before deciding whether to send it again.', ['gbrain', 'services', 'writes', '--json']);
    }
    const id = randomBytes(6).toString('hex');
    record.writes.push({ id, ...who, ...to, at: new Date().toISOString(), pid: process.pid, fingerprint });
    return id;
  });
}

/** The agent has the answer, or the change certainly did not happen. */
export const endWrite = (id: string, path = writesPath()) => edit(path, r => { r.writes = r.writes.filter(n => n.id !== id); });

/** The answer is gone. If even this can't be saved, the note turns into a lost one by its age. */
export const loseWrite = (id: string, path = writesPath()) => edit(path, r => { for (const n of r.writes) if (n.id === id) n.lost = true; });

/** The changes nobody has an answer for, without their fingerprints. */
export const lostWrites = (path = writesPath()) => read(path).writes.filter(isLost).map(({ id, service, account, tool, user, brain, client, at }) => ({ id, service, account, tool, user, brain, client, at }));
