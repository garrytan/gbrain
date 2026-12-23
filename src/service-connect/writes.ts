/**
 * What keeps a change from reaching a service twice. Before a change is sent,
 * a note is on disk (~/.gbrain/service-writes/, 0600), and it goes away only
 * once the agent has the answer. While it is there, no agent can use that tool
 * on that account: either the change is still being made, or its answer is lost
 * and the owner has to look first. A retry is often worded differently, so only
 * an owner can tell it apart.
 *
 * Each tool on an account has one file, which only one process can create, so
 * the file is the lock too. Nothing breaks it: not a crash, a clock that jumps,
 * a computer that slept or a process number used again. Those can only change
 * whether the refusal says "wait" or "ask the owner". Notes hold no content.
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync, mkdirPrivate } from '../core/atomic-write.ts';
import { gbrainPath } from '../core/config.ts';
import { flushDirectory } from '../core/fs-durable.ts';
import { readPrivateText } from '../core/harness/credentials.ts';
import type { Principal } from './grants.ts';
import { agentRefusal, ownerRefusal } from './refusal.ts';

interface Target { service: string; account: string; tool: string }
interface WriteNote extends Principal, Target { id: string; at: string; pid: number; lost?: true }
export interface Write { id: string; path: string }
/** `note` is missing when the file can't be read, for example after a crash while it was being written. */
export interface LostWrite { id: string; path: string; note?: Omit<WriteNote, 'id' | 'pid' | 'lost'> }

const MAX_BYTES = 8 * 1024;
/** Longer than any call may take, so an older note can't belong to a call that is still running. */
const IN_FLIGHT_MS = 90_000;
const CLOCK_SKEW_MS = 5_000;

const folder = () => gbrainPath('service-writes');
const pathOf = (to: Target) => join(folder(), `${createHash('sha256').update(JSON.stringify([to.service, to.account, to.tool])).digest('hex').slice(0, 24)}.json`);
const stem = (path: string) => path.slice(dirname(path).length + 1, -'.json'.length);

const isNote = (n: Partial<Record<keyof WriteNote, unknown>> | null): n is WriteNote => !!n && Number.isInteger(n.pid) && !Number.isNaN(Date.parse(String(n.at)))
  && [n.id, n.service, n.account, n.tool, n.user, n.brain, n.client].every(v => typeof v === 'string' && v !== '');

function read(path: string): WriteNote | undefined {
  try {
    const raw = JSON.parse(readPrivateText(path, MAX_BYTES));
    return isNote(raw) ? raw : undefined;
  } catch { return undefined; } // silent-read-ok: the caller treats a file it can't read as a change with an unknown result
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** A time in the future means that the clock was set back, so it proves nothing. */
const within = (at: number, limitMs: number) => at - Date.now() < CLOCK_SKEW_MS && Date.now() - at < limitMs;

/** Whether the change may still be under way, as far as anyone can tell. */
function underWay(path: string): boolean {
  const note = read(path);
  if (note) return note.lost !== true && within(Date.parse(note.at), IN_FLIGHT_MS) && running(note.pid);
  try { return within(lstatSync(path).mtimeMs, CLOCK_SKEW_MS); } catch { return true; } // silent-read-ok: the note was removed while we looked, so its change has just finished
}

/** Put the note on disk, or refuse. Nothing may be sent before this returns. */
export function beginWrite(who: Principal, to: Target): Write {
  const path = pathOf(to);
  const note: WriteNote = { id: randomBytes(6).toString('hex'), user: who.user, brain: who.brain, client: who.client, service: to.service, account: to.account, tool: to.tool, at: new Date().toISOString(), pid: process.pid };
  let fd: number | undefined;
  try {
    const first = !existsSync(folder());
    mkdirPrivate(folder());
    if (first) flushDirectory(dirname(folder()));
    fd = openSync(path, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(note, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    flushDirectory(folder());
    return { id: note.id, path };
  } catch (e) {
    if (fd === undefined && (e as NodeJS.ErrnoException).code === 'EEXIST') throw inTheWay(path, to);
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* silent-read-ok: it was closed already */ }
      rmSync(path, { force: true });
    }
    throw ownerRefusal('service_write_not_recorded', `Nothing was sent, because GBrain could not save the note that keeps a change from being sent twice: ${(e as Error).message}.`, 'Ask the owner to check ~/.gbrain/service-writes and the free space on the disk.');
  }
}

function inTheWay(path: string, to: Target) {
  if (underWay(path)) {
    return agentRefusal('service_write_in_progress', `Nothing was sent. Another change with ${to.tool} in ${to.service}, account ${to.account}, is being made right now, and they go one at a time.`, 'Wait for its result, then send this one.', ['gbrain', 'services', 'writes', '--json']);
  }
  const lost = read(path);
  return ownerRefusal('service_write_unconfirmed', `Nothing was sent. ${lost?.client ?? 'An agent'} used ${to.tool} in ${to.service}, account ${to.account}${lost ? `, at ${lost.at}` : ''}, and nobody knows whether that change happened.`,
    `Ask the owner to open ${to.service} as ${to.account}, look for what ${to.tool} changed${lost ? ` around ${lost.at}` : ''}, and then run the command.`, ['gbrain', 'services', 'clear-write', lost?.id ?? stem(path)]);
}

/** False once the owner cleared this note, which happens only when the computer slept in the middle of a call. */
export const stillNoted = (w: Write) => read(w.path)?.id === w.id;

/** The agent has the answer, or the change certainly did not happen. */
export function endWrite(w: Write): void { if (stillNoted(w)) rmSync(w.path, { force: true }); }

/** The answer is gone. If this can't be saved, the note still blocks the tool and turns into a lost one by its age. */
export function loseWrite(w: Write): void {
  const note = read(w.path);
  if (note?.id === w.id) atomicWriteFileSync(w.path, `${JSON.stringify({ ...note, lost: true }, null, 2)}\n`, { mode: 0o600 });
}

/** The changes nobody has an answer for. */
export function lostWrites(): LostWrite[] {
  if (!existsSync(folder())) return [];
  return readdirSync(folder()).filter(f => f.endsWith('.json')).map(f => join(folder(), f)).filter(path => !underWay(path)).map(path => {
    const note = read(path);
    if (!note) return { id: stem(path), path };
    const { id, pid: _pid, lost: _lost, ...shown } = note;
    return { id, path, note: shown };
  });
}

/** The owner has looked in the service. */
export function clearWrite(w: LostWrite): void { if ((read(w.path)?.id ?? stem(w.path)) === w.id) rmSync(w.path, { force: true }); }
