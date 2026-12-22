/**
 * OpenClaw prompt gate: before each model call, removes text of reference libraries
 * this host can no longer read. A conversation that never used a library costs one
 * small file check per session and no access lookup, so a brain without libraries is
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
 * Libraries whose text entered a session: when its first excerpt was written (null when
 * the message carried no time), and when each one's loss of access was first seen.
 */
interface SessionLibraries { firstAt: Record<string, number | null>; lostAt: Record<string, number> }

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
  const fileFor = (sessionId: string) => join(dir(), `${createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}.json`);

  const save = (sessionId: string, record: SessionLibraries): void => {
    try {
      const file = fileFor(sessionId);
      mkdirSync(dir(), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
      renameSync(tmp, file);
      pruneRecords(dir(), now() - RECORD_TTL_MS);
    } catch (err) {
      console.warn(`[gbrain-context] could not save which reference libraries this session used: ${(err as Error).message}`);
    }
  };

  /** A session without an id keeps no record: its visible excerpts are still checked on every call. */
  return async function removeLostLibraryText<T extends ScrubMessage>(sessionId: string | null, lists: T[][]): Promise<T[][]> {
    const messages = lists[0] ?? [];
    const seen = librarySlugsInMessages(messages);
    const record = sessionId ? readRecord(fileFor(sessionId)) : { firstAt: {}, lostAt: {} };
    const slugs = [...new Set([...Object.keys(record.firstAt), ...seen.keys()])].sort();
    if (slugs.length === 0) return lists;
    const readable = await readSlugs();
    const next: SessionLibraries = { firstAt: {}, lostAt: {} };
    for (const slug of slugs) {
      next.firstAt[slug] = slug in record.firstAt ? record.firstAt[slug]! : writtenAt(messages[seen.get(slug)!]!);
      // An unknown answer removes the text for this call only; the next answer decides what is recorded.
      const lostAt = readable?.has(slug) ? undefined : record.lostAt[slug] ?? (readable ? now() : undefined);
      if (lostAt !== undefined) next.lostAt[slug] = lostAt;
    }
    if (sessionId && JSON.stringify(next) !== JSON.stringify(record)) save(sessionId, next);
    const lost = readable ? Object.keys(next.lostAt) : slugs;
    const cuts = lost.map((slug) => ({
      slug,
      from: firstExcerptIndex(messages, slug in record.firstAt ? record.firstAt[slug]! : undefined, seen.get(slug)),
      lostAt: next.lostAt[slug] ?? now(),
    }));
    return lists.map((list) => cuts.reduce<T[]>((acc, cut) => removeRevokedLibraryText(acc, cut), list));
  };
}

/** Where a library's text starts in these messages. Compaction can have dropped the first excerpt and kept replies about it. */
function firstExcerptIndex(messages: readonly ScrubMessage[], recordedAt: number | null | undefined, seenAt: number | undefined): number {
  if (recordedAt === undefined) return seenAt ?? 0;
  if (recordedAt !== null) {
    const i = messages.findIndex((m) => !isSummaryRole(m.role) && (writtenAt(m) ?? Number.NEGATIVE_INFINITY) >= recordedAt);
    return Math.min(i < 0 ? 0 : i, seenAt ?? Number.POSITIVE_INFINITY);
  }
  return messages.some((m) => isSummaryRole(m.role)) ? 0 : seenAt ?? 0;
}

function readRecord(file: string): SessionLibraries {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<SessionLibraries>;
    return { firstAt: parsed.firstAt ?? {}, lostAt: parsed.lostAt ?? {} };
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== 'ENOENT') console.warn(`[gbrain-context] ignoring an unreadable reference library record: ${(err as Error).message}`);
    return { firstAt: {}, lostAt: {} };
  }
}

function pruneRecords(dir: string, olderThan: number): void {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if ((statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Number.POSITIVE_INFINITY) < olderThan) rmSync(file, { force: true });
  }
}
