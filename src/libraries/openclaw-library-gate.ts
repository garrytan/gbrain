/**
 * OpenClaw prompt gate: before each model call, removes text of reference libraries
 * this host can no longer read. A conversation that never used a library costs one
 * small folder check per call and no access lookup, so a brain without libraries is
 * never blocked. Node-loadable (no bun:* imports): it ships in the OpenClaw plugin.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gbrainPath, loadConfig } from '../core/config.ts';
import { getDirectPostgresEngine, isPostgres } from '../core/context/reflex.ts';
import { IPC_UNAVAILABLE, readIpcSecretForConfig, requestContextPack, resolveSocketPathForConfig } from '../core/context/resolve-ipc.ts';
import { readHostLibrarySlugs } from '../core/libraries/host-access.ts';
import { isSummaryRole, librarySlugsInMessages, removeRevokedLibraryText, type ScrubMessage, writtenAt } from '../core/libraries/prompt-scrub.ts';

const LOOKUP_TIMEOUT_MS = 600;
const RECORD_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * One library whose text entered a session: when its first excerpt was written (null when
 * the message carried no time), and when its loss of access was first seen.
 */
interface UsedLibrary { firstAt: number | null; lostAt?: number }

/** The libraries this host may read now, or null when that can't be determined. */
export type ReadLibrarySlugs = () => Promise<ReadonlySet<string> | null>;

export async function readLibrarySlugsForHost(): Promise<ReadonlySet<string> | null> {
  const lookup = async (): Promise<ReadonlySet<string> | null> => {
    const cfg = loadConfig();
    if (isPostgres(cfg)) {
      const engine = await getDirectPostgresEngine(cfg);
      const enforcedMember = process.env.GBRAIN_ENFORCED_MEMBER;
      return engine ? new Set(await readHostLibrarySlugs(engine, enforcedMember === undefined ? {} : { enforcedMember })) : null;
    }
    const secret = cfg ? readIpcSecretForConfig(cfg) : null;
    const socket = cfg ? resolveSocketPathForConfig(cfg) : null;
    if (!secret || !socket) return null;
    const res = await requestContextPack(socket, { secret, librarySlugsOnly: true });
    if (res === IPC_UNAVAILABLE || !('ok' in res) || !res.ok || !res.block?.librarySlugs) return null;
    return new Set(res.block.librarySlugs);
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

  /** One file per library, so two processes on one session never overwrite each other's libraries. */
  const save = (sessionId: string, slug: string, used: UsedLibrary): void => {
    try {
      const folder = sessionDir(sessionId);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = join(folder, `${slug}.json`);
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(used), { mode: 0o600 });
      renameSync(tmp, file);
      pruneRecords(dir(), now() - RECORD_TTL_MS);
    } catch (err) {
      console.warn(`[gbrain-context] could not save which reference libraries this session used: ${(err as Error).message}`);
    }
  };
  const load = (sessionId: string): Map<string, UsedLibrary> => {
    try {
      return readRecords(sessionDir(sessionId));
    } catch (err) {
      console.warn(`[gbrain-context] could not read which reference libraries this session used: ${(err as Error).message}`);
      return new Map();
    }
  };

  /** A session without an id keeps no record: its visible excerpts are still checked on every call. */
  return async function removeLostLibraryText<T extends ScrubMessage>(sessionId: string | null, lists: T[][]): Promise<T[][]> {
    const messages = lists[0] ?? [];
    const seen = librarySlugsInMessages(messages);
    const recorded = sessionId ? load(sessionId) : new Map<string, UsedLibrary>();
    const used = new Map(recorded);
    for (const [slug, i] of seen) {
      const before = used.get(slug);
      const at = writtenAt(messages[i]!);
      // A fuller history can show an earlier excerpt than the one recorded.
      if (before && (before.firstAt === null || (at !== null && at >= before.firstAt))) continue;
      const first: UsedLibrary = { ...before, firstAt: at };
      used.set(slug, first);
      if (sessionId) save(sessionId, slug, first);
    }
    if (used.size === 0) return lists;
    const readable = await readSlugs();
    const cuts: Array<{ slug: string; from: number; lostAt: number }> = [];
    for (const [slug, { firstAt, lostAt }] of used) {
      if (readable?.has(slug)) {
        if (sessionId && lostAt !== undefined) save(sessionId, slug, { firstAt });
        continue;
      }
      const since = lostAt ?? now();
      // An unknown answer removes the text for this call only; the next answer decides what is recorded.
      if (sessionId && readable && lostAt === undefined) save(sessionId, slug, { firstAt, lostAt: since });
      const from = Math.min(seen.get(slug) ?? Number.POSITIVE_INFINITY, recorded.has(slug) ? firstPossibleReply(messages, firstAt) : Number.POSITIVE_INFINITY);
      cuts.push({ slug, from, lostAt: since });
    }
    return lists.map((list) => cuts.reduce<T[]>((acc, cut) => removeRevokedLibraryText(acc, cut), list));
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

function readRecords(folder: string): Map<string, UsedLibrary> {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') return new Map();
    throw err;
  }
  const out = new Map<string, UsedLibrary>();
  for (const name of names.sort()) {
    if (name.endsWith('.json')) out.set(name.slice(0, -'.json'.length), readRecord(join(folder, name)));
  }
  return out;
}

/** An unreadable record still names its library: treat its text as possibly anywhere. */
function readRecord(file: string): UsedLibrary {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<UsedLibrary>;
    return { firstAt: parsed.firstAt ?? null, ...(typeof parsed.lostAt === 'number' ? { lostAt: parsed.lostAt } : {}) };
  } catch { // silent-read-ok: firstAt null is the typed "unknown start", which removes more text, never less
    return { firstAt: null };
  }
}

function pruneRecords(dir: string, olderThan: number): void {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if ((statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Number.POSITIVE_INFINITY) < olderThan) rmSync(file, { force: true, recursive: true });
  }
}
