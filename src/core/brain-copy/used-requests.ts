/**
 * The request ids of saves that were made in the brain before it moved to another engine. That engine knows none of them, and an agent that lost an answer
 * sends the same call again: carried out once more, it would bring an old text back, or delete what was written since. So such a call is refused.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { configDir } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationError } from '../ops/contract.ts';

const folder = () => join(configDir(), 'moved-over');
/** One line each: `<id>\t<state>`. */
const HERE = 'requests-before-the-move';
/** For each brain on the Rust engine that was brought back, a line with its salt and its people, and then a line for each request, as its store names it. */
const THERE = 'requests-on-the-rust-engine';
const AT_ONCE = 20_000;

/** Writes down what was asked of this brain by somebody who can ask again. What gbrain gives itself to do isn't among it. */
export async function keepRequests(engine: BrainEngine): Promise<void> {
  const lines = [''];
  for (let after = '0'; ;) {
    const some = await engine.executeRaw<{ sequence: string; id: string; state: string }>(
      `SELECT sequence::text AS sequence, COALESCE(client_request_id, request_id::text) AS id, state FROM persistence_requests
        WHERE sequence > $1::bigint AND operation <> 'submit_job' AND principal_kind <> 'application' ORDER BY sequence LIMIT ${AT_ONCE}`, [after]);
    lines.push(...some.map(r => `${r.id}\t${r.state}`));
    if (some.length < AT_ONCE) break;
    after = some.at(-1)!.sequence;
  }
  write(HERE, lines);
}

const write = (name: string, lines: string[]) => { mkdirSync(folder(), { recursive: true, mode: 0o700 }); atomicWriteFileSync(join(folder(), name), `${lines.join('\n')}\n`, { mode: 0o600 }); };
const next = () => join(folder(), `${THERE}.next`);

/** What the Rust engine was asked. It counts once `countRequestsThere` says so, because until then that engine can still be the one in use. */
export function keepRequestsThere({ salt, requests }: { salt: string; requests: string[] }, members: string[]): void {
  const before = existsSync(join(folder(), THERE)) ? readFileSync(join(folder(), THERE), 'utf8').trimEnd().split('\n') : [];
  write(`${THERE}.next`, [...before, JSON.stringify({ salt, members }), ...requests]);
}
export function countRequestsThere(): void {
  if (existsSync(next())) renameSync(next(), join(folder(), THERE));
}
/** For a way back that is given up, or the next one. */
export const dropRequestsThere = () => rmSync(next(), { force: true });

const read = new Map<string, { is: string; bytes: Buffer }>();
/** The file as it is now. A server that runs for weeks reads it once. */
function bytesOf(name: string): Buffer | undefined {
  const path = join(folder(), name);
  let is: string;
  try { const s = statSync(path); is = `${s.ino} ${s.size} ${s.mtimeMs}`; } catch { return undefined; }
  const had = read.get(path);
  if (had?.is === is) return had.bytes;
  const bytes = readFileSync(path);
  read.set(path, { is, bytes });
  return bytes;
}

const sha = (salt: Buffer, parts: string[]) => {
  const all = createHash('sha256').update(salt);
  for (const part of parts) {
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(Buffer.byteLength(part)));
    all.update(size).update(part);
  }
  return all.digest('hex');
};
/** As `number` in gbrain-save and `request_key` in gbrain-records name it: by who asked, and the local owner and somebody without a name have names there too. */
function wasAskedThere(id: string): boolean {
  const bytes = bytesOf(THERE);
  if (!bytes) return false;
  for (let at = bytes.indexOf('{'); at !== -1; at = bytes.indexOf('{', at)) {
    const head = bytes.indexOf('\n', at), end = bytes.indexOf('{', head), all = bytes.subarray(head, end === -1 ? undefined : end);
    const { salt, members } = JSON.parse(bytes.subarray(at, head).toString()) as { salt: string; members: string[] };
    for (const who of ['', '?', ...members]) {
      const number = sha(Buffer.alloc(0), [who, id]).slice(0, 32);
      if (all.includes(`\n${sha(Buffer.from(salt, 'hex'), ['request', number]).slice(0, 32)}\n`)) return true;
    }
    at = head;
  }
  return false;
}

const refused = (what: string, other: string): OperationError => opError('idempotency_conflict', `This request_id was used in this brain before it moved ${other}, and that call is over${what}. It isn't carried out a second time, and nothing was done now.`,
  'Read the page or fact first: somebody may have changed or deleted it since. If it still has to be saved, send the call with a new request_id.');

/** Refuses, on the Rust engine, a call from before the move. */
export function refuseAskedBefore(id: unknown): void {
  if (typeof id !== 'string' || id === '' || /\s/.test(id)) return;
  const bytes = bytesOf(HERE), lines = [id, id.toLowerCase()].map(x => `\n${x}\t`), at = bytes ? Math.max(...lines.map(l => bytes.indexOf(l))) : -1;
  if (at === -1 && !wasAskedThere(id)) return;
  const state = at === -1 ? '' : bytes!.subarray(bytes!.indexOf('\t', at) + 1, bytes!.indexOf('\n', at + 1)).toString();
  throw refused(state === 'committed' ? ': it was saved' : state === '' ? '' : `: nothing was saved (${state})`, 'to the Rust engine');
}
/** Refuses, in a brain that was brought back, a call from when it was on the Rust engine. */
export function refuseAskedThere(id: string): void {
  if (wasAskedThere(id)) throw refused('', 'back from the Rust engine');
}
