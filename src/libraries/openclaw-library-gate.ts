/**
 * OpenClaw prompt gate: before each model call, removes text of reference libraries
 * this host can no longer read. A conversation that never used a library costs one
 * small folder check per call and no access lookup, so a brain without libraries is
 * never blocked. Node-loadable (no bun:* imports): it ships in the OpenClaw plugin.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gbrainPath, loadConfig } from '../core/config.ts';
import { getDirectPostgresEngine, isPostgres } from '../core/context/reflex.ts';
import { hookResolveSocketForConfig, IPC_UNAVAILABLE, readIpcSecretForConfig, requestContextPack } from '../core/context/resolve-ipc.ts';
import { readLibraryAccessDigests } from '../core/engine-sql/libraries.ts';
import { accessDigestsFor, accessStampHolds, isAccessStamp } from '../core/libraries/access-stamp.ts';
import { readHostLibrarySlugsWithoutServe } from '../core/libraries/host-access.ts';
import { isSummaryRole, libraryUseInMessages, removeRevokedLibraryText, type ScrubMessage, withoutNamedArguments, writtenAt } from '../core/libraries/prompt-scrub.ts';

const LOOKUP_TIMEOUT_MS = 600;
/** Sorts before every real time: an excerpt that carried no time could be anywhere. */
const UNKNOWN_START = -1;
const RECORD_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * One library whose text, title or coverage entered a session: when that was first written (null when
 * the message carried no time), and when its loss of access was first seen.
 */
interface UsedLibrary {
  firstAt: number | null;
  lostAt?: number;
  /** When it was first read over a token or for another person (null: no time known). */
  connectedAt?: number | null;
}

/** The libraries this host may read now and, when asked, what lets anyone read them over a connection (readLibraryAccessDigests). */
export type ReadableLibraries = ReadonlySet<string> & { access?: Readonly<Record<string, readonly string[]>> };
/** Null when that can't be determined. */
export type ReadLibrarySlugs = (opts: { access: boolean }) => Promise<ReadableLibraries | null>;

/** A result read over a connection is checked for the first time before the next model call, so an older one missed its first check. */
const FIRST_CHECK_MS = 5 * 60 * 1000;
/** Stands for a stamp that didn't arrive whole. It never holds. */
const DAMAGED_STAMP = 'damaged';

export async function readLibrarySlugsForHost({ access }: { access: boolean } = { access: false }): Promise<ReadableLibraries | null> {
  const lookup = async (): Promise<ReadableLibraries | null> => {
    const cfg = loadConfig();
    const member = process.env.GBRAIN_ENFORCED_MEMBER;
    const enforced = member === undefined ? {} : { enforcedMember: member };
    // The running serve goes first on both engines: only it knows the member it was started for (--stdio-member).
    const secret = readIpcSecretForConfig(cfg);
    const socket = secret ? await hookResolveSocketForConfig(cfg, process.env.GBRAIN_SOURCE) : null;
    if (secret && socket) {
      const res = await requestContextPack(socket, { secret, librarySlugsOnly: true, ...(access ? { libraryAccess: true } : {}), ...enforced });
      if (res !== IPC_UNAVAILABLE && 'ok' in res && res.ok && res.block?.librarySlugs) return Object.assign(new Set(res.block.librarySlugs), res.block.libraryAccess ? { access: res.block.libraryAccess } : {});
    }
    if (!isPostgres(cfg)) return null;
    const engine = await getDirectPostgresEngine(cfg);
    const slugs = engine ? await readHostLibrarySlugsWithoutServe(engine, enforced) : null;
    return slugs && Object.assign(new Set(slugs), access ? { access: await readLibraryAccessDigests(engine!) } : {});
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), LOOKUP_TIMEOUT_MS); }),
    ]);
  } catch { // silent-read-ok: null is the typed "unknown" answer, and the caller then removes the library text
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createLibraryPromptGate(deps: { readSlugs?: ReadLibrarySlugs; dir?: () => string; now?: () => number } = {}) {
  const readSlugs = deps.readSlugs ?? readLibrarySlugsForHost;
  const dir = deps.dir ?? (() => gbrainPath('library-sessions'));
  const now = deps.now ?? Date.now;
  const sessionDir = (sessionId: string) => join(dir(), createHash('sha256').update(sessionId).digest('hex').slice(0, 32));

  /** What this process saw each session use, for when its folder can't be written or read. */
  const seenHere = new Map<string, Set<string>>();

  /**
   * One empty file per fact, named `<slug>.<first|conn|lost>.<time>`, and the earliest time wins:
   * overlapping calls and processes on one session can add facts but never undo each other's.
   */
  const save = (sessionId: string, slug: string, fact: Fact, at: number | null): void => {
    const name = `${slug}.${fact}.${at === null ? 'unknown' : Math.max(0, Math.floor(at))}`;
    // A loss kept here could outlive the access that came back, so an unsaved one is found again on the next call.
    if (fact !== 'lost') seenHere.set(sessionId, (seenHere.get(sessionId) ?? new Set()).add(name));
    try {
      const folder = sessionDir(sessionId);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, name), '', { mode: 0o600 });
      pruneRecords(dir(), now() - RECORD_TTL_MS);
    } catch (err) {
      console.warn(`[gbrain-context] could not save which reference libraries this session used: ${(err as Error).message}`);
    }
  };
  /**
   * `<slug>.reads` has the stamp of every read over a connection this session was seen to make, and `<slug>.access` the
   * stamps that passed a check with digests of who could read the library then. Both outlive the excerpt, which compaction
   * can drop while keeping what it said, and are only appended to. Null when there is no such file.
   */
  const entriesOf = (sessionId: string, slug: string, kind: 'reads' | 'access') => {
    const file = join(sessionDir(sessionId), `${slug}.${kind}`);
    return { file, saved: statSync(file, { throwIfNoEntry: false }) ? readFileSync(file, 'utf8').split(' ') : null };
  };
  const readAccess = <T>(work: () => T, unknown: T): T => {
    try {
      return work();
    } catch (err) {
      console.warn(`[gbrain-context] could not tell who may still read a reference library this session used: ${(err as Error).message}`);
      return unknown;
    }
  };
  /** Notes new reads before anything is known about them, so one that fails or misses its check now is checked again later. */
  const noteReads = (sessionId: string, slug: string, stamps: readonly string[]): boolean => readAccess(() => {
    const { file, saved } = entriesOf(sessionId, slug, 'reads');
    const fresh = stamps.filter((stamp) => !saved?.includes(stamp));
    if (fresh.length > 0) appendFileSync(file, `${fresh.join(' ')} `, { mode: 0o600 });
    return true;
  }, false);
  /**
   * Whether everything that let someone read this library at each of the session's reads over a connection is still
   * there. Which token or person that was isn't known, so any loss counts. The first call that can check a read records
   * what it finds, and only if access is still what it was at that read (its stamp). Without a record of the library's
   * first read the answer is no, because what was allowed then can't be told.
   */
  const accessKept = (sessionId: string | null, slug: string, access: Readonly<Record<string, readonly string[]>>, stamps: readonly string[], firstSeen: () => boolean): boolean => {
    const holds = (stamp: string) => accessStampHolds(stamp, access, slug);
    if (sessionId === null) return firstSeen() && stamps.every(holds);
    const live = accessDigestsFor(access, slug);
    return readAccess(() => {
      const { file, saved } = entriesOf(sessionId, slug, 'access');
      const seen = [...entriesOf(sessionId, slug, 'reads').saved ?? [], ...stamps].filter((stamp) => stamp !== '');
      const unchecked = [...new Set(seen)].filter((stamp) => !saved?.includes(stamp));
      if (!unchecked.every(holds)) return false;
      if (!saved) {
        if (!firstSeen()) return false;
        writeFileSync(file, [...live, ...unchecked].join(' '), { mode: 0o600, flag: 'wx' });
        return true;
      }
      if (!saved.every((entry) => isAccessStamp(entry) || live.includes(entry))) return false;
      if (unchecked.length > 0) appendFileSync(file, ['', ...live.filter((digest) => !saved.includes(digest)), ...unchecked].join(' '));
      return true;
    }, false);
  };
  /** Access came back. Racing with a new loss only makes the next call record that loss later, which removes more. */
  const clearLoss = (sessionId: string, slug: string): void => {
    try {
      const folder = sessionDir(sessionId);
      for (const name of readdirSync(folder)) if (name.startsWith(`${slug}.lost.`)) rmSync(join(folder, name), { force: true });
    } catch (err) {
      console.warn(`[gbrain-context] could not save which reference libraries this session used: ${(err as Error).message}`);
    }
  };
  const load = (sessionId: string): { records: Map<string, UsedLibrary>; unreadable: boolean } => {
    const here = [...seenHere.get(sessionId) ?? []];
    try {
      const folder = sessionDir(sessionId);
      const names = recordNames(folder);
      if (names.length > 0) markFolderUsed(folder, new Date(now()));
      return { records: recordsOf([...names, ...here]), unreadable: false };
    } catch (err) {
      console.warn(`[gbrain-context] could not read which reference libraries this session used: ${(err as Error).message}`);
      return { records: recordsOf(here), unreadable: anyRecords() };
    }
  };
  /** Without a folder no session here ever used a library, so nothing is held back. */
  const anyRecords = (): boolean => {
    try {
      return statSync(dir(), { throwIfNoEntry: false }) !== undefined;
    } catch { // silent-read-ok: the gbrain folder itself can't be opened, so this brain can't be read at all
      return false;
    }
  };

  /** A session without an id keeps no record: its visible excerpts are still checked on every call. */
  return async function removeLostLibraryText<T extends ScrubMessage>(sessionId: string | null, lists: T[][]): Promise<T[][]> {
    const messages = lists[0] ?? [];
    const { excerpts, reported, named, connected, accessStamps } = libraryUseInMessages(messages);
    // A library list or a coverage notice counts like an excerpt: a later reply can repeat its title and dates.
    const seen = new Map(reported);
    for (const [slug, i] of excerpts) seen.set(slug, Math.min(i, reported.get(slug) ?? i));
    const { records: recorded, unreadable } = sessionId ? load(sessionId) : { records: new Map<string, UsedLibrary>(), unreadable: false };
    const used = new Map(recorded);
    for (const [slug, i] of seen) {
      const before = used.get(slug);
      const at = writtenAt(messages[i]!);
      // A fuller history can show an earlier excerpt than the one recorded.
      if (before && (before.firstAt === null || (at !== null && at >= before.firstAt))) continue;
      const first: UsedLibrary = { ...before, firstAt: at };
      used.set(slug, first);
      if (sessionId) save(sessionId, slug, 'first', at);
    }
    for (const [slug, i] of connected) {
      const before = used.get(slug)!;
      const at = writtenAt(messages[i]!);
      if (before.connectedAt === null || (before.connectedAt !== undefined && at !== null && at >= before.connectedAt)) continue;
      used.set(slug, { ...before, connectedAt: at });
      if (sessionId) save(sessionId, slug, 'conn', at);
    }
    const onlyNamed = named.filter((slug) => !used.has(slug));
    if (used.size === 0 && onlyNamed.length === 0 && !unreadable) return lists;
    const readable = await readSlugs({ access: [...used.values()].some((u) => u.connectedAt !== undefined) });
    const cuts: Array<{ slug: string; from: number; lostAt: number }> = [];
    // Which libraries it used is unknown, so every reply and summary could repeat a lost one.
    if (unreadable) cuts.push({ slug: '', from: 0, lostAt: now() });
    for (const [slug, { firstAt, lostAt, connectedAt }] of used) {
      const overConnection = connectedAt !== undefined;
      const stamps = [...accessStamps?.get(slug) ?? []].map((stamp) => (isAccessStamp(stamp) ? stamp : DAMAGED_STAMP));
      const noted = !sessionId || !overConnection || noteReads(sessionId, slug, stamps);
      // A serve that doesn't answer who may read over a connection leaves that unknown.
      const known = readable !== null && (!overConnection || !readable.has(slug) || readable.access !== undefined);
      if (known && readable.has(slug) && (!overConnection || noted && accessKept(sessionId, slug, readable.access!, stamps, () => recorded.get(slug)?.connectedAt === undefined && justRead(messages, connected.get(slug), now())))) {
        if (sessionId && lostAt !== undefined) clearLoss(sessionId, slug);
        continue;
      }
      const since = lostAt ?? now();
      // An unknown answer removes the text for this call only; the next answer decides what is recorded.
      if (sessionId && known && lostAt === undefined) save(sessionId, slug, 'lost', since);
      const from = Math.min(seen.get(slug) ?? Number.POSITIVE_INFINITY, recorded.has(slug) ? firstPossibleReply(messages, firstAt) : Number.POSITIVE_INFINITY);
      cuts.push({ slug, from, lostAt: since });
    }
    for (const slug of onlyNamed) if (!readable?.has(slug)) cuts.push({ slug, from: Number.POSITIVE_INFINITY, lostAt: now() });
    if (cuts.length === 0) return lists;
    const excerptsIn = lists.flat();
    const lost = cuts.map((cut) => cut.slug);
    return lists.map((list) => cuts.reduce<T[]>((acc, cut) => removeRevokedLibraryText(acc, { ...cut, excerptsIn }), list.map((m) => withoutNamedArguments(m, lost))));
  };
}

/**
 * Index of the first message that can follow the library's first excerpt. Compaction or
 * trimming can have dropped that excerpt and kept replies about it. A message without a
 * time counts as older only when a later one is known to be.
 */
function firstPossibleReply(messages: readonly ScrubMessage[], firstAt: number | null): number {
  if (firstAt === null) return 0;
  const times = messages.map((m) => (isSummaryRole(m.role) ? null : writtenAt(m)));
  const newer = times.findIndex((t) => t !== null && t >= firstAt);
  const afterOlder = times.findLastIndex((t) => t !== null && t < firstAt) + 1;
  return newer < 0 ? afterOlder : Math.min(newer, afterOlder);
}

/** Whether the first visible result read over a connection belongs to the running turn and isn't old. */
function justRead(messages: readonly ScrubMessage[], first: number | undefined, now: number): boolean {
  if (first === undefined) return false;
  const at = writtenAt(messages[first]!);
  return at === null ? !messages.slice(first).some((m) => m.role === 'user' && !(Array.isArray(m.content) && m.content.some((p) => p?.type === 'tool_result'))) : now - at <= FIRST_CHECK_MS;
}

function recordNames(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') return [];
    throw err;
  }
}

type Fact = 'first' | 'conn' | 'lost';

function recordsOf(names: readonly string[]): Map<string, UsedLibrary> {
  const times: Record<Fact, Map<string, number>> = { first: new Map(), conn: new Map(), lost: new Map() };
  const slugs = new Set<string>();
  for (const name of names) {
    const [, slug, fact, time] = /^(.+)\.(first|conn|lost)\.(\d+|unknown)$/.exec(name) ?? [];
    if (!slug) continue;
    slugs.add(slug);
    const of = times[fact as Fact];
    of.set(slug, Math.min(time === 'unknown' ? UNKNOWN_START : Number(time), of.get(slug) ?? Number.POSITIVE_INFINITY));
  }
  const known = (at: number) => (at === UNKNOWN_START ? null : at);
  return new Map([...slugs].sort().map((slug) => {
    const lostAt = times.lost.get(slug);
    const connectedAt = times.conn.get(slug);
    return [slug, {
      firstAt: known(times.first.get(slug) ?? UNKNOWN_START),
      ...(lostAt === undefined ? {} : { lostAt }),
      ...(connectedAt === undefined ? {} : { connectedAt: known(connectedAt) }),
    }];
  }));
}

/** Expiry counts from a session's last use, not from its last new record. */
function markFolderUsed(folder: string, at: Date): void {
  try {
    utimesSync(folder, at, at);
  } catch (err) {
    console.warn(`[gbrain-context] could not refresh which reference libraries this session used: ${(err as Error).message}`);
  }
}

function pruneRecords(dir: string, olderThan: number): void {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if ((statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Number.POSITIVE_INFINITY) < olderThan) rmSync(file, { force: true, recursive: true });
  }
}
