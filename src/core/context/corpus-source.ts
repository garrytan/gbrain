/**
 * corpus-source.ts — #6268 (W13 P3.4, R14): the one source a captured
 * session's corpus files belong to.
 *
 * Every corpus writer (the engine-free hook, the OpenClaw context engine)
 * stamps the session's source into each file NAME and writes it into the
 * spool subdirectory (`corpus-segments.ts` CORPUS_SPOOL_SUBDIR). The source
 * is resolved ONCE per session and frozen in `<sessionId>.source.json` beside
 * the session's spool files: later captures of the same session reuse it even
 * when the environment, dotfile or brain config changed in between.
 *
 * Resolution order at write time (engine-free): GBRAIN_SOURCE, then the
 * `.gbrain-source` dotfile walked up from the session's cwd. When neither
 * fires, the record stays unresolved (it keeps the cwd) and files are stamped
 * CORPUS_UNRESOLVED_STAMP; a lane that holds the brain may freeze it later:
 * the serve's own bound source when the hook reaches it over IPC (what an
 * unpinned hook's IPC requests already resolve to), or, at sweep time, the
 * registered source whose local_path contains the recorded cwd (tier 4, active
 * over archived; the client-side tiers already ran). No fallback tier counts:
 * a session tier 4 does not place stays unresolved until the operator mapping
 * fills it, except on a brain with exactly one source, which resolves to that
 * source without freezing. A frozen source is never changed except by nobody:
 * the operator mapping fills only unresolved records.
 *
 * Extraction side (`resolveCorpusFileSource`, engine-holding callers): a
 * spool file uses its stamp (unresolved ⇒ the frozen record); a top-level
 * legacy file is held unless durable evidence names its source (a legacy
 * writeback stamp, a frozen spool record for the same session, or a brain with
 * exactly one source). The source must exist and be active, and the first
 * engine resolution binds the source's incarnation to the session: a source
 * deleted and recreated under the same id holds the session's files. A
 * read-only resolution (dry runs) freezes no record and binds no incarnation.
 *
 * ENGINE-FREE at module load: the engine-side helper takes the engine as an
 * argument and lazy-imports the resolver.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { IpcPathConfig } from './resolve-ipc.ts';
import { pruneDir } from '../sync.ts';
import {
  CORPUS_PROGRESS_SUFFIX,
  CORPUS_UNRESOLVED_STAMP,
  SESSION_SOURCE_LOCK_SUFFIX,
  SESSION_SOURCE_SUFFIX,
  corpusFileSessionId,
  corpusFileStamp,
  corpusSpoolDir,
  ensureCorpusSpoolDir,
  isCorpusSourceStamp,
  parseCorpusProgress,
  parseWbFileName,
  sessionCorpusFileName,
  sessionSourceFileName,
} from './corpus-segments.ts';
import { hookSessionCwd } from '../session-cwd.ts';

export type SessionSourceTier = 'env' | 'dotfile' | 'serve' | 'engine' | 'operator';

export interface SessionSourceRecord {
  version: 1;
  session_id: string;
  /** Null while unresolved. */
  source_id: string | null;
  tier: SessionSourceTier | null;
  /** The session's working directory at first capture (the deferred resolver's input). */
  cwd: string | null;
  harness: string;
  created_at: string;
  resolved_at: string | null;
  /** `sources.incarnation` bound at the first engine-side resolution. */
  source_incarnation: string | null;
}

const LOCK_ATTEMPTS = 40;
const LOCK_RETRY_MS = 25;
const LOCK_STALE_MS = 30_000;

function recordPath(spoolDir: string, sessionId: string): string {
  return join(spoolDir, sessionSourceFileName(sessionId));
}

function isValidRealSource(id: unknown): id is string {
  return isCorpusSourceStamp(id) && id !== CORPUS_UNRESOLVED_STAMP;
}

function parseRecord(raw: string): SessionSourceRecord | null {
  let r: SessionSourceRecord;
  try { r = JSON.parse(raw) as SessionSourceRecord; } catch { return null; }
  if (!r || typeof r !== 'object' || r.version !== 1 || typeof r.session_id !== 'string') return null;
  if (r.source_id !== null && !isValidRealSource(r.source_id)) return null;
  if (r.source_incarnation !== null && r.source_incarnation !== undefined && typeof r.source_incarnation !== 'string') return null;
  if (typeof r.cwd !== 'string' || r.cwd.includes('\0')) r.cwd = null;
  if (r.source_incarnation === undefined) r.source_incarnation = null;
  return r;
}

type ProgressSource = { status: 'absent' | 'unbound' | 'invalid' }
  | { status: 'bound'; id: string; incarnation: string };

function readProgressSourceSync(full: string): ProgressSource {
  try {
    const progress = parseCorpusProgress(readFileSync(full + CORPUS_PROGRESS_SUFFIX, 'utf8'));
    if (!progress) return { status: 'invalid' };
    if (progress.source == null) return { status: 'unbound' };
    const { id, incarnation } = progress.source;
    return id && incarnation ? { status: 'bound', id, incarnation } : { status: 'invalid' };
  } catch (e) {
    return { status: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'invalid' };
  }
}

type SessionSourceStatus = { status: 'absent' | 'invalid' } | { status: 'ok'; record: SessionSourceRecord };

function readSessionSourceStatus(spoolDir: string, sessionId: string): SessionSourceStatus {
  try {
    const record = parseRecord(readFileSync(recordPath(spoolDir, sessionId), 'utf8'));
    return record ? { status: 'ok', record } : { status: 'invalid' };
  } catch (e) {
    return { status: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'invalid' };
  }
}

/** The session's record; null when absent or not a valid v1 record (an invalid record is never guessed). */
export function readSessionSource(spoolDir: string, sessionId: string): SessionSourceRecord | null {
  const result = readSessionSourceStatus(spoolDir, sessionId);
  return result.status === 'ok' ? result.record : null;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Compare-and-set under an O_EXCL lock: `next` sees the current record and
 * returns its replacement, or null to keep it. Returns the record that stands
 * afterwards (null when none exists or the lock stayed busy). Never throws.
 */
function updateSessionSource(
  spoolDir: string,
  sessionId: string,
  next: (cur: SessionSourceRecord | null) => SessionSourceRecord | null,
): SessionSourceRecord | null {
  const path = recordPath(spoolDir, sessionId);
  const lock = join(spoolDir, sessionSourceFileName(sessionId).slice(0, -SESSION_SOURCE_SUFFIX.length) + SESSION_SOURCE_LOCK_SUFFIX);
  try { mkdirSync(spoolDir, { recursive: true, mode: 0o700 }); } catch { return null; }
  let locked = false;
  for (let i = 0; i < LOCK_ATTEMPTS && !locked; i++) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      locked = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return readSessionSource(spoolDir, sessionId);
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
        else sleepSync(LOCK_RETRY_MS);
      } catch { /* lock vanished: retry */ }
    }
  }
  if (!locked) return readSessionSource(spoolDir, sessionId);
  try {
    const cur = readSessionSource(spoolDir, sessionId);
    const proposed = next(cur);
    if (!proposed) return cur;
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(proposed) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
    return proposed;
  } catch {
    return readSessionSource(spoolDir, sessionId);
  } finally {
    rmSync(lock, { force: true });
  }
}

function freshRecord(sessionId: string, cwd: string | null, harness: string): SessionSourceRecord {
  return {
    version: 1, session_id: sessionId, source_id: null, tier: null, cwd, harness,
    created_at: new Date().toISOString(), resolved_at: null, source_incarnation: null,
  };
}

/** The engine-free tiers (GBRAIN_SOURCE, then the cwd's dotfile walk); null when neither names a real source. */
async function engineFreeSessionSource(cwd: string | null): Promise<{ sourceId: string; tier: SessionSourceTier } | null> {
  const { resolveSourceIdEngineFree } = await import('../source-resolver.ts');
  let id: string | null;
  try {
    id = resolveSourceIdEngineFree(null, cwd ?? hookSessionCwd());
  } catch {
    return null;
  }
  if (!isValidRealSource(id)) return null;
  const env = process.env.GBRAIN_SOURCE;
  return { sourceId: id, tier: env && env === id ? 'env' : 'dotfile' };
}

/**
 * The session's stamp for its next corpus file, freezing the source on first
 * use. An existing record wins over a fresh resolution (frozen at session
 * start). Never throws: any failure stamps the file unresolved.
 */
export async function openSessionSource(
  corpusDir: string,
  sessionId: string,
  opts: { cwd: string | null; harness: string },
): Promise<{ stamp: string; record: SessionSourceRecord | null }> {
  try {
    const spool = corpusSpoolDir(corpusDir);
    const existing = readSessionSource(spool, sessionId);
    if (existing) return { stamp: existing.source_id ?? CORPUS_UNRESOLVED_STAMP, record: existing };
    const resolved = await engineFreeSessionSource(opts.cwd);
    const record = updateSessionSource(spool, sessionId, (cur) => cur ? null : {
      ...freshRecord(sessionId, opts.cwd, opts.harness),
      ...(resolved ? { source_id: resolved.sourceId, tier: resolved.tier, resolved_at: new Date().toISOString() } : {}),
    });
    return { stamp: record?.source_id ?? CORPUS_UNRESOLVED_STAMP, record };
  } catch {
    return { stamp: CORPUS_UNRESOLVED_STAMP, record: null };
  }
}

/** A capture writer's view of its session: the spool dir and the frozen stamp (`source` unset while unresolved). */
export async function openSessionCorpus(
  root: string,
  sessionId: string,
  meta: { cwd: string | null; harness: string },
): Promise<{ root: string; dir: string; stamp: string; source?: string }> {
  const dir = ensureCorpusSpoolDir(root);
  const { stamp } = await openSessionSource(root, sessionId, meta);
  return { root, dir, stamp, ...(stamp !== CORPUS_UNRESOLVED_STAMP ? { source: stamp } : {}) };
}

/**
 * Target spool file path for SessionEnd capture. If an earlier turn of the same
 * session already wrote `<sid>.src-_unresolved.txt` before the session record
 * froze, reuse that basename so resumed sessions overwrite in place and keep
 * their `.progress` sidecar ([A6]) instead of splitting across two corpus files.
 */
export function resolveSessionCorpusFilePath(spoolDir: string, sessionId: string, stamp: string): string {
  const stamped = join(spoolDir, sessionCorpusFileName(sessionId, stamp));
  if (stamp !== CORPUS_UNRESOLVED_STAMP && !existsSync(stamped)) {
    const unresolved = join(spoolDir, sessionCorpusFileName(sessionId, CORPUS_UNRESOLVED_STAMP));
    if (existsSync(unresolved)) {
      const progressSource = readProgressSourceSync(unresolved);
      if (progressSource.status !== 'bound' || progressSource.id === stamp) return unresolved;
    }
  }
  return stamped;
}

/**
 * Freeze an UNRESOLVED (or missing) record to `sourceId`. A record that
 * already names a source keeps it. Returns the record that stands.
 */
export function freezeSessionSource(
  corpusDir: string,
  sessionId: string,
  sourceId: string,
  tier: SessionSourceTier,
  defaults: { cwd?: string | null; harness?: string; onlyExisting?: boolean; sourceIncarnation?: string | null } = {},
): SessionSourceRecord | null {
  const spool = corpusSpoolDir(corpusDir);
  if (!isValidRealSource(sourceId)) return readSessionSource(spool, sessionId);
  if (defaults.onlyExisting) {
    const existing = readSessionSource(spool, sessionId);
    if (!existing || existing.source_id) return existing;
  }
  const incarnation = typeof defaults.sourceIncarnation === 'string' && defaults.sourceIncarnation.length > 0 ? defaults.sourceIncarnation : null;
  return updateSessionSource(spool, sessionId, (cur) => {
    if (cur?.source_id || (defaults.onlyExisting && !cur)) return null;
    return {
      ...(cur ?? freshRecord(sessionId, defaults.cwd ?? null, defaults.harness ?? 'unknown')),
      source_id: sourceId,
      tier,
      resolved_at: new Date().toISOString(),
      ...(incarnation ? { source_incarnation: incarnation } : {}),
    };
  });
}

/** Bind the source incarnation once; a record bound to another incarnation stays as it is. */
function bindIncarnation(spoolDir: string, sessionId: string, sourceId: string, incarnation: string): SessionSourceRecord | null {
  return updateSessionSource(spoolDir, sessionId, (cur) =>
    cur && cur.source_id === sourceId && cur.source_incarnation === null ? { ...cur, source_incarnation: incarnation } : null);
}

export type CorpusFileLocation = 'spool' | 'legacy';

export type CorpusSourceHold =
  | 'corpus_source_unresolved'
  | 'corpus_legacy_unstamped'
  | 'corpus_stamp_missing'
  | 'corpus_source_missing'
  | 'corpus_source_archived'
  | 'corpus_source_incarnation_changed'
  | 'corpus_path_unresolvable';

export type CorpusFileSource =
  | { ok: true; sourceId: string; incarnation: string; via: 'stamp' | 'session_record' | 'sole_source' }
  | { ok: false; reason: CorpusSourceHold };

interface CorpusSourceRow {
  id: string;
  local_path: string | null;
  archived: boolean;
  incarnation: string;
}

interface CorpusSourceSnapshot {
  byId: Map<string, CorpusSourceRow>;
  soleSourceId: string | null;
  registered: Array<{ id: string; local_path: string; archived: boolean }>;
  resolvedPathsPromise: Promise<string[]> | null;
  sessionCache: Map<string, SessionSourceStatus>;
  cwdMatchCache: Map<string, { id: string; archived: boolean } | null>;
}

async function loadCorpusSourceSnapshot(engine: BrainEngine): Promise<CorpusSourceSnapshot> {
  const rows = await engine.executeRaw<CorpusSourceRow>(
    'SELECT id, local_path, archived, incarnation::text AS incarnation FROM sources ORDER BY id',
  );
  const byId = new Map<string, CorpusSourceRow>();
  const registered: Array<{ id: string; local_path: string; archived: boolean }> = [];
  for (const row of rows) {
    byId.set(row.id, row);
    if (typeof row.local_path === 'string' && isAbsolute(row.local_path)) {
      registered.push({ id: row.id, local_path: row.local_path, archived: row.archived === true });
    }
  }
  return {
    byId,
    soleSourceId: rows.length === 1 ? rows[0].id : null,
    registered,
    resolvedPathsPromise: null,
    sessionCache: new Map(),
    cwdMatchCache: new Map(),
  };
}

async function matchCwdInSnapshot(
  snapshot: CorpusSourceSnapshot,
  cwd: string,
  cache: boolean,
): Promise<{ id: string; archived: boolean } | null> {
  if (snapshot.registered.length === 0 || typeof cwd !== 'string' || !cwd || cwd.includes('\0')) return null;
  if (cache && snapshot.cwdMatchCache.has(cwd)) return snapshot.cwdMatchCache.get(cwd) ?? null;
  const [{ realpathOrResolveAsync }, { matchResolvedLocalPaths }] = await Promise.all([
    import('../path-confine.ts'),
    import('../source-resolver.ts'),
  ]);
  if (!snapshot.resolvedPathsPromise) {
    snapshot.resolvedPathsPromise = Promise.all(snapshot.registered.map(r => realpathOrResolveAsync(r.local_path)));
  }
  let cwdResolved: string;
  let resolvedPaths: string[];
  try {
    [cwdResolved, resolvedPaths] = await Promise.all([
      realpathOrResolveAsync(cwd),
      snapshot.resolvedPathsPromise,
    ]);
  } catch { // silent-read-ok: invalid or unresolvable cwd treated as no registered local_path match
    if (cache) snapshot.cwdMatchCache.set(cwd, null);
    return null;
  }
  const best = matchResolvedLocalPaths(snapshot.registered, resolvedPaths, cwdResolved);
  const match = best ? { id: best.id, archived: best.archived } : null;
  if (cache) snapshot.cwdMatchCache.set(cwd, match);
  return match;
}

async function resolveCorpusFileSourceWithSnapshot(
  snapshot: CorpusSourceSnapshot,
  corpusDir: string,
  name: string,
  location: CorpusFileLocation,
  opts: { readOnly?: boolean; cache?: boolean } = {},
): Promise<CorpusFileSource> {
  const spool = corpusSpoolDir(corpusDir);
  const sessionId = corpusFileSessionId(name);
  const stamp = corpusFileStamp(name);
  const cache = opts.cache === true && opts.readOnly === true;
  let status = cache ? snapshot.sessionCache.get(sessionId) : undefined;
  if (!status) {
    status = readSessionSourceStatus(spool, sessionId);
    if (cache) snapshot.sessionCache.set(sessionId, status);
  }
  if (status.status === 'invalid') return { ok: false, reason: 'corpus_source_unresolved' };
  let record = status.status === 'ok' ? status.record : null;
  let candidate: string | null = null;
  let via: 'stamp' | 'session_record' | 'sole_source' = 'stamp';

  if (location === 'spool') {
    if (!stamp) return { ok: false, reason: 'corpus_stamp_missing' };
    if (stamp !== CORPUS_UNRESOLVED_STAMP) candidate = stamp;
    else {
      via = 'session_record';
      candidate = record?.source_id ?? null;
      if (!candidate && record?.cwd) {
        const match = await matchCwdInSnapshot(snapshot, record.cwd, cache);
        const deferred = match && !match.archived ? match.id : null;
        if (deferred && opts.readOnly) candidate = deferred;
        else if (deferred) {
          const deferredInc = snapshot.byId.get(deferred)?.incarnation ?? null;
          candidate = (record = freezeSessionSource(corpusDir, sessionId, deferred, 'engine', { sourceIncarnation: deferredInc }))?.source_id ?? null;
        }
        else if ((candidate = snapshot.soleSourceId)) via = 'sole_source';
      }
      if (!candidate) return { ok: false, reason: 'corpus_source_unresolved' };
    }
  } else {
    const wbStamp = parseWbFileName(name)?.sourceId;
    if (wbStamp && isValidRealSource(wbStamp)) candidate = wbStamp;
    else if (record?.source_id) {
      candidate = record.source_id;
      via = 'session_record';
    } else {
      candidate = snapshot.soleSourceId;
      if (!candidate) return { ok: false, reason: 'corpus_legacy_unstamped' };
      via = 'sole_source';
    }
  }

  const row = snapshot.byId.get(candidate);
  if (!row) return { ok: false, reason: 'corpus_source_missing' };
  if (row.archived) return { ok: false, reason: 'corpus_source_archived' };
  const incarnation = row.incarnation;
  if (record?.source_id === candidate) {
    const bound = record.source_incarnation ?? (opts.readOnly ? null : bindIncarnation(spool, sessionId, candidate, incarnation)?.source_incarnation) ?? incarnation;
    if (bound !== incarnation) return { ok: false, reason: 'corpus_source_incarnation_changed' };
  }
  return { ok: true, sourceId: candidate, incarnation, via };
}

/**
 * Serve-side freeze of an existing UNRESOLVED session record (#6268, #11486).
 * Preserves Tier-4 local_path source selection (active match freezes to its
 * source with tier 'engine'; archived-only match stays held per #7868) and
 * refuses to guess on Postgres when `refuseAmbiguousServe` is set and another
 * non-default source-keyed serve is simultaneously live. Never falls through
 * to `serveSource` on a failed DB lookup.
 */
export async function freezeSessionSourceFromServe(
  engine: BrainEngine,
  corpusDir: string,
  sessionId: string,
  serveSource: string,
  opts: { ipcConfig?: IpcPathConfig | null; refuseAmbiguousServe?: boolean; tier4?: boolean } = {},
): Promise<SessionSourceRecord | null> {
  if (!sessionId || sessionId === 'unknown' || !isValidRealSource(serveSource)) return null;
  const spool = corpusSpoolDir(corpusDir);
  const existing = readSessionSource(spool, sessionId);
  if (!existing || existing.source_id) return existing;

  let progressSource: { id: string; incarnation: string } | undefined;
  let files: string[];
  try { files = readdirSync(spool); } catch { return existing; }
  for (const file of files) {
    if (!file.endsWith('.txt' + CORPUS_PROGRESS_SUFFIX)) continue;
    const name = file.slice(0, -CORPUS_PROGRESS_SUFFIX.length);
    if (corpusFileSessionId(name) !== sessionId) continue;
    const prior = readProgressSourceSync(join(spool, name));
    if (prior.status === 'invalid') return existing;
    if (prior.status !== 'bound') continue;
    if (progressSource && (progressSource.id !== prior.id || progressSource.incarnation !== prior.incarnation)) return existing;
    progressSource = prior;
  }
  const snapshot = await loadCorpusSourceSnapshot(engine);
  if (progressSource) {
    if (opts.tier4 === false && progressSource.id !== serveSource) return existing;
    const prevRow = snapshot.byId.get(progressSource.id);
    if (prevRow && !prevRow.archived && prevRow.incarnation === progressSource.incarnation) {
      return freezeSessionSource(corpusDir, sessionId, prevRow.id, opts.tier4 === false ? 'serve' : 'engine', {
        onlyExisting: true,
        sourceIncarnation: prevRow.incarnation,
      });
    }
    return existing;
  }

  if (opts.tier4 !== false && existing.cwd) {
    const match = await matchCwdInSnapshot(snapshot, existing.cwd, false);
    if (match) {
      if (match.archived) return existing;
      const matchedRow = snapshot.byId.get(match.id);
      if (!matchedRow || matchedRow.archived) return existing;
      return freezeSessionSource(corpusDir, sessionId, matchedRow.id, 'engine', {
        onlyExisting: true,
        sourceIncarnation: matchedRow.incarnation,
      });
    }
  }
  const serveRow = snapshot.byId.get(serveSource);
  if (!serveRow || serveRow.archived) return existing;

  if (opts.refuseAmbiguousServe && serveSource !== 'default' && opts.ipcConfig) {
    const { resolveSocketPathForConfig, socketHasLiveListener } = await import('./resolve-ipc.ts');
    const legacy = resolveSocketPathForConfig(opts.ipcConfig);
    if (legacy) {
      for (const row of snapshot.byId.values()) {
        if (row.id === serveSource || row.archived) continue;
        const keyed = resolveSocketPathForConfig(opts.ipcConfig, 'resolve', row.id);
        if (keyed && keyed !== legacy && (await socketHasLiveListener(keyed))) return existing;
        const read = resolveSocketPathForConfig(opts.ipcConfig, 'read', row.id);
        if (read && read !== legacy && (await socketHasLiveListener(read))) return existing;
      }
    }
  }

  return freezeSessionSource(corpusDir, sessionId, serveSource, 'serve', {
    onlyExisting: true,
    sourceIncarnation: serveRow.incarnation,
  });
}

export type CorpusPassHoldReason = CorpusSourceHold | 'corpus_source_changed' | 'writer_coordinator_required';

/**
 * Read-only, per-pass classifier sharing the exact decision logic of
 * `resolveCorpusFileSource(..., { readOnly: true })`. Loads the `sources`
 * snapshot once and memoizes session records and cwd realpath matches so the
 * sweep can skip held files before consuming `batchLimit` slots (#11486).
 */
export async function createCorpusSourceClassifier(
  engine: BrainEngine,
  corpusDir: string,
  isWriterRefused?: (sourceId: string) => Promise<boolean>,
): Promise<(name: string, location: CorpusFileLocation) => Promise<CorpusPassHoldReason | null>> {
  const snapshot = await loadCorpusSourceSnapshot(engine);
  const spool = corpusSpoolDir(corpusDir);
  return async (name, location) => {
    try {
      const res = await resolveCorpusFileSourceWithSnapshot(snapshot, corpusDir, name, location, { readOnly: true, cache: true });
      if (!res.ok) return res.reason;
      const progressSource = readProgressSourceSync(join(location === 'spool' ? spool : corpusDir, name));
      if (progressSource.status === 'bound' && (progressSource.id !== res.sourceId || progressSource.incarnation !== res.incarnation)) {
        return 'corpus_source_changed';
      }
      if (await isWriterRefused?.(res.sourceId)) return 'writer_coordinator_required';
      return null;
    } catch { // silent-read-ok: isolate per-file classification errors so one malformed record never aborts the corpus pass
      return 'corpus_source_unresolved';
    }
  };
}

/**
 * The source a corpus file's facts, links and manifest belong to, or the
 * typed reason it is held (no sidecar: the file waits for evidence or an
 * operator mapping). Never the caller's pass source. `readOnly` writes no
 * session record.
 */
export async function resolveCorpusFileSource(
  engine: BrainEngine,
  corpusDir: string,
  name: string,
  location: CorpusFileLocation,
  opts: { readOnly?: boolean } = {},
): Promise<CorpusFileSource> {
  const snapshot = await loadCorpusSourceSnapshot(engine);
  return resolveCorpusFileSourceWithSnapshot(snapshot, corpusDir, name, location, opts);
}

export interface CorpusSourceHolds {
  /** Corpus files outside the spool (top-level or nested, `.txt` or `.md`) with no evidence of their source. */
  legacy_unstamped: number;
  /** Spool files stamped unresolved whose session record still names no source (on a sole-source brain, only those with no recorded cwd). */
  unresolved: number;
  /** Session ids among both. */
  sessions: string[];
}

/**
 * Doctor/CLI view of the held files that only an operator mapping can
 * release (a multi-source brain's legacy files and unresolved sessions).
 * Walks what dream discovery walks (#7849): every `.txt` and `.md` file under
 * the corpus, nested folders included, with sync's descent pruning; a file
 * directly in the spool is a spool file, any other is legacy, as routing reads
 * it. Engine-free; `soleSource` is the caller's `SELECT id FROM sources`
 * answer. `includeIngested` also lists sessions the sweep already extracted:
 * dream synthesis holds them too until their source is known (#7805).
 */
export function listCorpusSourceHolds(corpusDir: string, soleSource: boolean, opts: { includeIngested?: boolean } = {}): CorpusSourceHolds {
  const out: CorpusSourceHolds = { legacy_unstamped: 0, unresolved: 0, sessions: [] };
  const spool = corpusSpoolDir(corpusDir);
  const sessions = new Set<string>();
  const scan = (dir: string) => {
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const present = new Set(entries.map(entry => entry.name));
    const location: CorpusFileLocation = dir === spool ? 'spool' : 'legacy';
    for (const entry of entries) {
      const name = entry.name;
      if (entry.isDirectory()) { if (pruneDir(name, dir)) scan(join(dir, name)); continue; }
      if (!(name.endsWith('.txt') || name.endsWith('.md')) || (!opts.includeIngested && present.has(name + '.ingested'))) continue;
      const sid = corpusFileSessionId(name);
      const record = readSessionSource(spool, sid);
      if (record?.source_id) continue;
      if (location === 'spool') {
        if (corpusFileStamp(name) !== CORPUS_UNRESOLVED_STAMP || (soleSource && record?.cwd)) continue;
        out.unresolved++;
      } else {
        const wb = parseWbFileName(name)?.sourceId;
        if ((wb && isValidRealSource(wb)) || soleSource) continue;
        out.legacy_unstamped++;
      }
      sessions.add(sid);
    }
  };
  scan(corpusDir);
  out.sessions = [...sessions].sort();
  return out;
}

/**
 * Operator mapping (`gbrain sweep --assign-corpus`): freeze every held
 * session (or one) to `sourceId`. Frozen records are never changed.
 * Returns the sessions that now name `sourceId` because of this call.
 */
export function assignCorpusSessions(corpusDir: string, sessionIds: string[], sourceId: string): string[] {
  const assigned: string[] = [];
  for (const sid of sessionIds) {
    const before = readSessionSource(corpusSpoolDir(corpusDir), sid);
    if (before?.source_id) continue;
    const after = freezeSessionSource(corpusDir, sid, sourceId, 'operator');
    if (after?.source_id === sourceId && after.tier === 'operator') assigned.push(sid);
  }
  return assigned;
}
