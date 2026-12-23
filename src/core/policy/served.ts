/**
 * The served-policy snapshot (three-features plan PR 3, item 6; R2-E, R2-O): one file, `<gbrain home>/policy/served.json`,
 * that a harness hook reads in milliseconds with no database open. It carries one brain-bound generation: each scope's
 * state, served revision, approval digest and approved rules, the enforcement mode, and the tool map. A prefilter list
 * beside it (prefilter.tsv) lets the shell prefilter exit before gbrain starts for a tool the map does not name.
 *
 * Published by temp file and rename, mode 0600 in a 0700 directory, by the CLI after any policy, enforcement or map
 * change and by gbrain serve at startup and on a timer. A reader accepts the file only when it is a regular file the
 * current user owns with no group or other access, of this schema, inside its freshness window; anything else is
 * malformed, missing or stale, each a distinct state. Integrity beyond that is not claimed for the file: approvals live
 * in the database, so the hook that cannot open it can check only syntax, schema, mode, owner and age. The file can
 * only tighten (hook.ts never lets a call through on the file alone), and serve and doctor compare it with the
 * approvals out of band (policy_served_mismatch). A process running as the same OS user can rewrite it; that limit is
 * stated in docs/guides/agent-policy.md.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { resolveGbrainHome } from '../gbrain-home.ts';
import { readBrainRef } from '../brain-ref.ts';
import { POLICY_SCOPES, resolvePolicy, type PolicyScope, type PolicyState } from './store.ts';
import { readEnforcement, UNKNOWN_BRAIN, type EnforcementMode } from './enforcement.ts';
import { prefilterLines, readToolMap, toolMapDigest, type ToolMapEntry } from './tool-map.ts';
import type { PolicyRule } from './fence.ts';

export const SERVED_SCHEMA_VERSION = 1;
/** An enforced snapshot older than this answers policy_served_stale. Serve republishes well inside it. */
export const SERVED_STALE_MS = 24 * 3600 * 1000;
/** How often gbrain serve republishes (and picks up a change another machine made on a shared brain). */
export const SERVED_REFRESH_MS = 5 * 60 * 1000;
/** The first publish waits this long after serve binds, so binding its sockets never touches the engine. */
export const SERVED_FIRST_PUBLISH_MS = 1000;

export interface ServedScope { scope: PolicyScope; state: PolicyState; revision: string | null; digest: string | null; authoritative: boolean; rules: PolicyRule[] }

export interface ServedSnapshot {
  schema_version: 1;
  brain: string | null;
  /** A digest of everything below written_at: two publications of the same policy share it. */
  generation: string;
  written_at: string;
  stale_after_ms: number;
  enforcement: { mode: EnforcementMode; unverified: boolean };
  scopes: ServedScope[];
  tool_map: ToolMapEntry[];
  tool_map_unverified: boolean;
}

export const policyDir = (home = resolveGbrainHome()): string => join(home, 'policy');
export const servedPath = (home?: string): string => join(policyDir(home), 'served.json');
export const prefilterPath = (home?: string): string => join(policyDir(home), 'prefilter.tsv');

/**
 * One generation of the served policy, projected to the scopes its reader may see (R2-F): the local hook reads both, and a
 * hosted fetch for a member carries only the company policy, so owner rules never reach a member's file.
 */
export async function buildServedSnapshot(engine: BrainEngine, opts: { now?: Date; scopes?: readonly PolicyScope[] } = {}): Promise<ServedSnapshot> {
  const now = opts.now ?? new Date();
  const scopes = POLICY_SCOPES.filter(s => !opts.scopes || opts.scopes.includes(s));
  const [served, enforcement, map, brain] = await Promise.all([Promise.all(scopes.map(s => resolvePolicy(engine, s))), readEnforcement(engine), readToolMap(engine), readBrainRef(engine)]);
  const body = {
    brain, enforcement: { mode: enforcement.mode, unverified: enforcement.unverified !== null },
    scopes: served.map(p => ({ scope: p.scope, state: p.state, revision: p.served_revision, digest: p.approval?.digest ?? null, authoritative: p.authoritative, rules: p.authoritative ? p.rules : [] })),
    tool_map: map.entries, tool_map_unverified: map.unverified,
  };
  const generation = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
  return { schema_version: SERVED_SCHEMA_VERSION, ...body, generation, written_at: now.toISOString(), stale_after_ms: SERVED_STALE_MS };
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** The prefilter's first line while nothing is enforced: stay silent until this epoch second, then gate by the map below it. */
export const PREFILTER_SILENT_UNTIL = '#silent-until';
/** The prefilter's first line while the policy is enforced, with the brain_ref: a hook enforced for that brain may skip what the map does not name. */
export const PREFILTER_ENFORCED_FOR = '#enforced-for';

/**
 * Write served.json and the prefilter list for one snapshot, published here or fetched from a hosted brain (hosted.ts).
 * Outside enforced mode the list opens with a silent-until line at the snapshot's staleness, so a machine whose copy
 * is never refreshed (enforcement turned on elsewhere, serve not running) gates by the map once that copy goes stale,
 * instead of staying silent for good.
 */
export function writeServedSnapshot(snapshot: ServedSnapshot, home?: string): void {
  const dir = policyDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const until = Math.floor((Date.parse(snapshot.written_at) + (snapshot.stale_after_ms || SERVED_STALE_MS)) / 1000);
  writeAtomic(prefilterPath(home), (snapshot.enforcement.mode === 'enforced' ? `${PREFILTER_ENFORCED_FOR}\t${snapshot.brain ?? UNKNOWN_BRAIN}\n` : `${PREFILTER_SILENT_UNTIL}\t${until}\n`) + prefilterLines(snapshot.tool_map));
  writeAtomic(servedPath(home), `${JSON.stringify(snapshot, null, 2)}\n`);
}

/** Write served.json and the prefilter list. Throws on failure; callers report policy_publication_failed. */
export async function publishServedPolicy(engine: BrainEngine, opts: { home?: string; now?: Date } = {}): Promise<{ path: string; generation: string; snapshot: ServedSnapshot }> {
  const snapshot = await buildServedSnapshot(engine, { now: opts.now });
  writeServedSnapshot(snapshot, opts.home);
  return { path: servedPath(opts.home), generation: snapshot.generation, snapshot };
}

/** Publish, never throwing: the CLI and serve report a failure and carry on (the hook then answers missing or stale). */
export async function tryPublishServedPolicy(engine: BrainEngine, opts: { home?: string; now?: Date } = {}): Promise<{ ok: true; generation: string } | { ok: false; code: 'policy_publication_failed'; message: string }> {
  try { return { ok: true, generation: (await publishServedPolicy(engine, opts)).generation }; }
  catch (e) { return { ok: false, code: 'policy_publication_failed', message: e instanceof Error ? e.message : String(e) }; }
}

/**
 * gbrain serve keeps served.json current: a second after startup and every SERVED_REFRESH_MS, it compares the file with the approvals
 * (R2-O, out of band: a difference means another writer changed the file or the policy changed elsewhere), logs
 * policy_served_mismatch with what differed, and publishes again. Each tick also settles the posts hooks spooled while
 * serve was down (post-spool.ts) and prunes old one-time approvals (approvals.ts). Never throws; unref'd.
 */
export function startServedPublisher(engine: BrainEngine, opts: { home?: string; everyMs?: number; log?: (line: string) => void; config?: GBrainConfig | null } = {}): { stop: () => void; tick: () => Promise<void> } {
  const log = opts.log ?? ((line: string) => process.stderr.write(line + '\n'));
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const check = await servedMismatch(engine, opts.home);
      if (check.state === 'mismatch') log('[policy] policy_served_mismatch: served.json differs from the approved policy in ' + check.differs.join(', ') + '; publishing it again');
    } catch { /* the publish below reports */ }
    try { await (await import('./saved-rules.ts')).holdSavedRules(engine); } catch (e) { log('[policy] saved send rules could not be copied: ' + (e instanceof Error ? e.message : String(e))); }
    const published = await tryPublishServedPolicy(engine, { home: opts.home });
    if (!published.ok) log('[policy] ' + published.code + ': ' + published.message);
    try {
      const spool = await (await import('./post-spool.ts')).replayPostSpool(engine, opts.config ?? null, opts.home);
      if (spool.kept) log('[policy] ' + spool.kept + ' spooled post-tool call(s) could not be settled yet; the next tick retries');
      await (await import('./approvals.ts')).pruneApprovalRecords(engine);
    } catch { /* the next tick retries */ }
  };
  const first = setTimeout(() => { void tick(); }, SERVED_FIRST_PUBLISH_MS);
  const timer = setInterval(() => { void tick(); }, opts.everyMs ?? SERVED_REFRESH_MS);
  (first as { unref?: () => void }).unref?.();
  (timer as { unref?: () => void }).unref?.();
  return { stop: () => { stopped = true; clearTimeout(first); clearInterval(timer); }, tick };
}

export type ServedRead =
  | { state: 'ok'; snapshot: ServedSnapshot }
  | { state: 'missing' | 'malformed'; detail: string }
  | { state: 'stale'; snapshot: ServedSnapshot; detail: string };

/** The first problem with a snapshot read from a file or fetched from a hosted brain, or null. */
export function servedShapeProblem(v: unknown): string | null {
  const s = v as Partial<ServedSnapshot> | null;
  if (!s || typeof s !== 'object') return 'not an object';
  if (s.schema_version !== SERVED_SCHEMA_VERSION) return `schema_version ${String(s.schema_version)} is not ${SERVED_SCHEMA_VERSION}`;
  if (typeof s.generation !== 'string' || typeof s.written_at !== 'string' || !Number.isFinite(Date.parse(s.written_at))) return 'generation or written_at is missing';
  if (!s.enforcement || !['advisory', 'enforced', 'host'].includes(s.enforcement.mode)) return 'enforcement.mode is missing';
  if (!Array.isArray(s.scopes) || s.scopes.some(x => !x || !Array.isArray(x.rules))) return 'scopes is not a list of rule sets';
  if (!Array.isArray(s.tool_map)) return 'tool_map is not a list';
  return null;
}

/** The hook's read: syntax, schema, mode 0600-or-stricter, owner and age. No database. */
export function readServedFile(home?: string, now = Date.now()): ServedRead {
  try {
    const path = servedPath(home);
    if (!existsSync(path)) return { state: 'missing', detail: 'no served.json yet' };
    const st = lstatSync(path);
    if (!st.isFile()) return { state: 'malformed', detail: 'served.json is not a regular file' };
    if (process.platform !== 'win32') {
      if ((st.mode & 0o077) !== 0) return { state: 'malformed', detail: 'served.json is readable or writable by other users' };
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { state: 'malformed', detail: 'served.json belongs to another user' };
    }
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const problem = servedShapeProblem(parsed);
    if (problem) return { state: 'malformed', detail: problem };
    const snapshot = parsed as ServedSnapshot;
    const age = now - Date.parse(snapshot.written_at);
    // Whatever its mode: an advisory copy nobody refreshed may be hiding enforcement turned on elsewhere.
    if (age > (snapshot.stale_after_ms || SERVED_STALE_MS) || age < -60_000) return { state: 'stale', snapshot, detail: `written ${snapshot.written_at}` };
    return { state: 'ok', snapshot };
  } catch (e) {
    return { state: 'malformed', detail: e instanceof SyntaxError ? 'served.json is not JSON' : 'served.json could not be read' };
  }
}

/** Out-of-band tamper and drift check (serve and doctor): what differs between the file and the approvals now. */
export async function servedMismatch(engine: BrainEngine, home?: string): Promise<{ state: ServedRead['state'] | 'mismatch'; differs: string[] }> {
  const read = readServedFile(home);
  if (!('snapshot' in read)) return { state: read.state, differs: [] };
  const want = await buildServedSnapshot(engine);
  const have = read.snapshot;
  const differs: string[] = [];
  if (have.brain !== want.brain) differs.push('brain');
  if (have.enforcement.mode !== want.enforcement.mode) differs.push('enforcement');
  for (const w of want.scopes) {
    const h = have.scopes.find((x: ServedScope) => x.scope === w.scope);
    if (!h || h.digest !== w.digest || h.revision !== w.revision || JSON.stringify(h.rules) !== JSON.stringify(w.rules)) differs.push(`${w.scope} policy`);
  }
  if (toolMapDigest(have.tool_map) !== toolMapDigest(want.tool_map)) differs.push('tool_map');
  return { state: differs.length ? 'mismatch' : read.state, differs };
}
