/**
 * The purge record: one text-free line per purge, and one once it committed, in `<brain home>/purge-events.jsonl`, with a
 * marker beside it that says how many purges it was given and which. purge-mirror.ts replays it after a restore.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { type CreatedTimes, holdsPurge, listRecordedPurges } from '../engine-sql/facts-purge.ts';
import type { KeptFactRecord } from '../facts/owned-facts.ts';
import { flushDirectory } from '../fs-durable.ts';
import { opError } from '../ops/contract.ts';

/** `page_id`: the subject's page, which keeps its id through a rename. `added`: purged under this label only for what it is about, never for a holding page (PurgePlan.added). */
export interface PurgeMirrorFact { fact_hash: string; visibility: string; subject: string; partial?: true; page_id?: number; added?: true }
export interface PurgeMirrorIntent {
  kind: 'intent'; request: string; request_id: string; source_id: string; source_incarnation: string; scope: 'fact' | 'page';
  recorded_at: string; purge_epoch: number; slug?: string; content_hashes?: string[]; facts: PurgeMirrorFact[]; takes: string[]; lifetimes: string[];
  /** The rows a fact purge deleted: timeline entries name the facts. */
  fact_ids?: number[]; take_ids?: number[];
  /** The page a page purge deleted. */
  page_id?: number;
  /** When each row named by an id above was made: another brain can have given that number to a row of its own. */
  created?: CreatedTimes;
  /** The owner's copies of deleted pages that a page purge dropped (`copies`) and those it only took rows from (`cut`), as copyKeySql in persistence/kept-pages.ts names them. */
  copies?: string[]; cut?: string[];
  /** #13276: the facts a person confirmed that a page purge kept. Absent from a purge older than that. */
  kept?: KeptFactRecord[];
  /** The purged page was not open to everyone. */
  closed?: true;
}
/** `taken_back`: the owner took the finished purge back with `gbrain pages unpurge`. An earlier version reads that line as another `committed` one. */
export type PurgeMirrorLine = PurgeMirrorIntent | { kind: 'committed'; request: string; recorded_at: string; taken_back?: true };

export const PURGE_MIRROR_FILE = 'purge-events.jsonl';
export const purgeMirrorPath = (home = configDir()) => join(home, PURGE_MIRROR_FILE);

/** Beside the mirror, how many purges it was given, which, and the last one: shows that the mirror was lost, cut off or changed. */
export const PURGE_LAST_FILE = 'purge-events.last.json';

/** What a line ends with, over everything before it: a line changed on disk can still read well, and name another page or fact. */
const sumOf = (line: object): string => createHash('sha256').update(JSON.stringify(line)).digest('hex').slice(0, 16);

/** On disk in full when it returns, on a line of its own also after a line a crash cut short. Returns what takes the line off again. */
function writeMirrorLine(line: Record<string, unknown>, home: string): () => void {
  const path = purgeMirrorPath(home), whole = { ...line, recorded_at: new Date().toISOString() }, record = `${JSON.stringify({ ...whole, sum: sumOf(whole) })}\n`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a+', 0o600);
  let size = 0, text = record;
  // Only what this call wrote, as far as it got: another process may have added a line since.
  const undo = (): void => {
    const whole = readFileSync(path);
    if (whole.length > size && Buffer.from(text).subarray(0, whole.length - size).equals(whole.subarray(size))) truncateSync(path, size);
  };
  try {
    ({ size } = fstatSync(fd));
    const end = Buffer.alloc(1);
    if (size) readSync(fd, end, 0, 1, size - 1);
    if (size && end[0] !== 10) text = `\n${record}`;
    // Writes until everything is written or throws, on a full disk too.
    writeFileSync(fd, text);
    fsyncSync(fd);
  } catch (error) { try { undo(); } catch { /* the half line stays: the next one starts on its own, and a restore names this one */ } throw error; }
  finally { closeSync(fd); }
  chmodSync(path, 0o600);
  flushDirectory(dirname(path));
  return undo;
}

/** A purge by its two ids: `request` names it in the database, `request_id` to the user. */
export interface NamedPurge { request: string; request_id?: string }
interface PurgeMarker { request: string | null; request_id?: string; purges: number; digest: string; recorded_at: string; lost?: NamedPurge[]; gap?: true }
const requestsOf = (lines: readonly PurgeMirrorLine[]): string[] => [...new Set(lines.filter(l => l.kind === 'intent').map(l => l.request))];
const digestOf = (requests: readonly string[]): string => createHash('sha256').update(requests.join('\n')).digest('hex');
function writeMarker(marker: Omit<PurgeMarker, 'recorded_at'>, home: string): void {
  const path = join(home, PURGE_LAST_FILE), staged = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(staged, 'wx', 0o600);
    try { writeFileSync(fd, `${JSON.stringify({ ...marker, recorded_at: new Date().toISOString() })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(staged, path);
  } catch (error) { rmSync(staged, { force: true }); throw error; }
  flushDirectory(home);
}
/** For a restored brain: its record starts empty, and the purges until now are in its backup. */
export const startPurgeRecord = (home: string): void => writeMarker({ request: null, purges: 0, digest: digestOf([]) }, home);
/** Writes the marker for the record as it is. `known`: the purges this brain's database records; one the file lacks is named as lost. */
function markRecord(home: string, known: readonly NamedPurge[]): void {
  const { lines, lost, gap } = readWholeRecord(purgeMirrorPath(home)), requests = requestsOf(lines), here = new Set(requests);
  const last = lines.findLast((l): l is PurgeMirrorIntent => l.kind === 'intent'), missing = new Map([...lost, ...known.filter(p => !here.has(p.request))].map(p => [p.request, p]));
  writeMarker({ request: last?.request ?? null, ...(last ? { request_id: last.request_id } : {}), purges: requests.length, digest: digestOf(requests),
    ...(missing.size ? { lost: [...missing.values()] } : {}), ...(gap ? { gap: true } : {}) }, home);
}
/** Writes a missing marker from the live database, for a record from before there were markers. Returns whether it wrote one. */
export async function markExistingRecord(engine: Pick<BrainEngine, 'executeRaw'>, home = configDir()): Promise<boolean> {
  if (readPurgeRecord(purgeMirrorPath(home)).last !== undefined) return false;
  let known: NamedPurge[];
  // silent-read-ok: a schema from before purges were recorded, or a store without them; the next purge writes the marker
  try { known = await listRecordedPurges(engine.executeRaw.bind(engine)); } catch { return false; }
  markRecord(home, known);
  return true;
}

const purgeListeners = new Map<string, () => void>();
/** Calls `fn` after every purge intent line this process writes. One per `key` for the life of the process, so a reconnect adds none (engine-factory.ts: shadow mode's recordings). */
export function onPurgeIntent(fn: () => void, key: string): void { purgeListeners.set(key, fn); }

/**
 * Appends and fsyncs the `intent` line inside the purge transaction, before it commits. A mirror that cannot be
 * written refuses the purge with the typed `purge_mirror_unwritable` (review #22): committing without the line would
 * let a later restore bring the content back silently.
 */
export function appendPurgeIntent(line: Omit<PurgeMirrorIntent, 'recorded_at' | 'kind'>, home = configDir(), known: readonly NamedPurge[] = []): void {
  try {
    const undo = writeMirrorLine({ kind: 'intent', ...line }, home);
    try { markRecord(home, known); } catch (error) { undo(); throw error; }
    for (const fn of purgeListeners.values()) { try { fn(); } catch { /* a listener never fails a purge */ } }
  }
  catch (error) {
    throw opError('purge_mirror_unwritable', 'This purge could not record itself in the purge mirror, so nothing was purged.',
      `${purgeMirrorPath(home)} could not be written (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}). Make it a writable file owned by the brain's user (mode 0600), then run the purge again with a new request_id.`);
  }
}

/** Appends the `committed` line after the purge committed (the coordinator's after-commit step for a page purge). Best effort: a missing line reads as `unverified` at restore. */
export function appendPurgeCommitted(request: string, home = configDir()): boolean {
  try { writeMirrorLine({ kind: 'committed', request }, home); return true; } catch { return false; }
}

/**
 * The purges of this page that `gbrain pages unpurge` takes back in the record: those whose tombstones it cleared (`cleared`), and with
 * `page` every finished one of that name, for one an earlier version took back without noting it. Null when the record cannot be read.
 * With `page`, call it in the transaction that holds the source: a purge that finishes later is another one.
 */
export function purgesToTakeBack(cleared: readonly string[], page: { source_id: string; source_incarnation: string; slug: string } | null, home = configDir()): string[] | null {
  const { state, lines, taken_back } = readPurgeRecord(purgeMirrorPath(home));
  if (state === 'unreadable') return null;
  const finished = new Set(lines.filter(l => l.kind === 'committed').map(l => l.request));
  return requestsOf(lines.filter(l => l.kind === 'intent' && !taken_back?.includes(l.request) && (cleared.includes(l.request)
    || page !== null && l.scope === 'page' && l.source_id === page.source_id && l.source_incarnation === page.source_incarnation && l.slug === page.slug && finished.has(l.request))));
}
/** Notes that the owner took a purge back, after that committed. False when it could not be written: a restore from an older backup would then apply the purge. */
export function appendPurgeTakenBack(request: string, home = configDir()): boolean {
  try { writeMirrorLine({ kind: 'committed', request, taken_back: true }, home); return true; } catch { return false; }
}

export interface PurgeRecord {
  state: 'read' | 'empty' | 'missing' | 'unreadable';
  /** Every whole line of a purge that still counts. */
  lines: PurgeMirrorLine[];
  /** The purges their owner took back, which the marker counts too. Absent without one. */
  taken_back?: string[];
  /** Lines that are not whole, with the purge each names when that part can be read. */
  damaged: Array<{ line: number; request?: string; request_id?: string }>;
  /** The last purge the marker names: null for a restored brain without one since, absent without a marker. */
  last?: string | null;
  /** When the marker was written: what the record can speak for. */
  as_of?: string;
  /** Purges the record was given and does not hold, and purges it says finished but does not describe. */
  lost: NamedPurge[];
  /** The purges in the record are not the ones the marker counted, and nothing says which are missing. */
  gap?: true;
}
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/**
 * The whole line in a line that holds one: alone, or after one that was cut off (an earlier version wrote on without a line break).
 * A line without a checksum, from an earlier version, names no row: a replay then hides what it may mean and deletes no fact for it.
 */
function wholeLine(text: string): { line?: PurgeMirrorLine; cut?: string } {
  for (let at = 0; at >= 0; at = text.indexOf('{"kind":"', at + 1)) {
    try {
      const { sum, ...line } = JSON.parse(text.slice(at)) as PurgeMirrorLine & { sum?: string };
      if (sum !== undefined && sum !== sumOf(line)) continue;
      if (sum === undefined && line.kind === 'intent') { delete line.fact_ids; delete line.take_ids; delete line.page_id; delete line.created; delete line.copies; delete line.cut; for (const fact of line.facts ?? []) delete fact.page_id; }
      if (typeof line === 'object' && typeof line.request === 'string' && (line.kind === 'committed' || line.kind === 'intent')) return { line, ...(at ? { cut: text.slice(0, at) } : {}) };
    } catch { /* not from here */ }
  }
  return { cut: text };
}

/** Whether a purge says where and when it was: without its source or its time, no replay would find it. */
const isPlaced = (line: PurgeMirrorIntent): boolean => [line.source_id, line.source_incarnation].every(part => typeof part === 'string' && part !== '') && !Number.isNaN(Date.parse(line.recorded_at));

/** The purges that were taken back, without one whose page was purged again later: the same name with a text of that purge. */
function takenBack(lines: readonly PurgeMirrorLine[]): Set<string> {
  const at = new Map<string, number>(), finished = new Set<string>();
  for (const [index, line] of lines.entries()) if (line.kind === 'committed') { finished.add(line.request); if (line.taken_back) at.set(line.request, index); }
  const intents = lines.filter((l): l is PurgeMirrorIntent => l.kind === 'intent');
  const again = (purge: PurgeMirrorIntent, since: number) => lines.some((l, index) => index > since && l.kind === 'intent' && l.scope === 'page' && finished.has(l.request) && !at.has(l.request)
    && l.source_id === purge.source_id && l.source_incarnation === purge.source_incarnation && l.slug === purge.slug && l.content_hashes?.some(hash => purge.content_hashes?.includes(hash)));
  return new Set([...at].filter(([request, since]) => !intents.some(purge => purge.request === request && again(purge, since))).map(([request]) => request));
}

/** Reads what is left of a record, without the purges that were taken back. Only a whole `committed` line says that its purge finished: a damaged one may name another. */
export function readPurgeRecord(path: string): PurgeRecord {
  const record = readWholeRecord(path), back = takenBack(record.lines);
  return back.size ? { ...record, lines: record.lines.filter(l => !back.has(l.request)), lost: record.lost.filter(p => !back.has(p.request)), taken_back: [...back] } : record;
}

/** `readPurgeRecord` with every purge the marker counts. */
function readWholeRecord(path: string): PurgeRecord {
  const record: PurgeRecord = { state: 'read', lines: [], damaged: [], lost: [] };
  let marker: PurgeMarker | undefined;
  try {
    const read = JSON.parse(readFileSync(join(dirname(path), PURGE_LAST_FILE), 'utf8')) as PurgeMarker;
    if ((read.request === null || typeof read.request === 'string') && Number.isInteger(read.purges) && typeof read.digest === 'string') marker = read;
  } catch { /* silent-read-ok: without a marker the record cannot say whether it is whole, and `last` stays absent */ }
  if (marker) {
    record.last = marker.request;
    record.as_of = marker.recorded_at;
    record.lost = [...marker.lost ?? [], ...(marker.request ? [{ request: marker.request, ...(marker.request_id ? { request_id: marker.request_id } : {}) }] : [])];
    if (marker.gap) record.gap = true;
  }
  if (!existsSync(path)) record.state = 'missing';
  else {
    let text = '';
    try { text = readFileSync(path, 'utf8'); } catch { return { ...record, state: 'unreadable' }; }
    if (!text.trim()) record.state = 'empty';
    for (const [index, raw] of text.split('\n').entries()) {
      if (!raw.trim()) continue;
      const { line, cut } = wholeLine(raw);
      if (cut) {
        const request = new RegExp(`"request":"(${UUID})"`).exec(cut)?.[1], request_id = new RegExp(`"request_id":"(${UUID})"`).exec(cut)?.[1];
        record.damaged.push({ line: index + 1, ...(request ? { request } : {}), ...(request_id ? { request_id } : {}) });
      }
      if (!line) continue;
      record.lines.push(line);
      if (!cut && line.kind === 'intent' && !isPlaced(line)) record.damaged.push({ line: index + 1, request: line.request, ...(typeof line.request_id === 'string' ? { request_id: line.request_id } : {}) });
    }
  }
  const here = requestsOf(record.lines), named = new Set(here);
  const missing = [...record.lost, ...record.lines.filter(l => l.kind === 'committed').map(l => ({ request: l.request }))].filter(p => !named.has(p.request));
  record.lost = [...new Map(missing.map(p => [p.request, p])).values()];
  // A purge added after the marker was last written, by an earlier version or before a crash, is no loss. When only the last one is gone, it is named above.
  if (marker && ![here, [...here, marker.request ?? '']].some(requests => digestOf(requests.slice(0, marker.purges)) === marker.digest)) record.gap = true;
  return record;
}

/** The mirror's whole lines. Null when there is no file and no brain home, or it cannot be read at all. */
export function readPurgeMirror(path: string): PurgeMirrorLine[] | null {
  const { state, lines } = readPurgeRecord(path);
  return state === 'unreadable' || state === 'missing' && !existsSync(join(dirname(path), 'config.json')) ? null : lines;
}

/** Whether all that speaks against the record is that nothing beside it says how many purges it was given: what its owner may know. */
export const lacksOnlyMarker = (record: PurgeRecord): boolean => record.last === undefined && record.state !== 'unreadable' && !record.damaged.length && !record.lost.length;

/** Whether the record describes a purge, one that was taken back included. */
export const namesPurge = (record: PurgeRecord): boolean => record.taken_back !== undefined || record.lines.some(l => l.kind === 'intent');

/** What a restore can say about `record`: `whole` when every purge it was given is there and no line is damaged. A purge the restored database holds is not missing. */
export interface RecordCheck { whole: boolean; unmarked: boolean; damaged: PurgeRecord['damaged']; lost: NamedPurge[]; gap: boolean }
export async function checkRecord(tx: Pick<BrainEngine, 'executeRaw'>, record: PurgeRecord): Promise<RecordCheck> {
  const raw = tx.executeRaw.bind(tx), { damaged } = record, lost = [];
  for (const purge of record.lost) if (!damaged.some(d => d.request === purge.request) && !await holdsPurge(raw, purge.request)) lost.push(purge);
  const gap = record.gap === true;
  // Without a marker nothing says whether a later purge was cut off: with purges in the record or in the database there were some.
  const unmarked = record.last === undefined && (namesPurge(record) || await holdsPurge(raw, null));
  return { whole: !damaged.length && !lost.length && !gap && !unmarked && record.state !== 'unreadable', unmarked, damaged, lost, gap };
}
