/**
 * gbrain's usage telemetry, client side (docs/guides/telemetry.md).
 *
 * Off unless the person answered yes. After an off answer, or with GBRAIN_TELEMETRY=off,
 * nothing here writes a file or opens a connection. Before any answer, setup
 * and upgrade events wait in a local pending file that is sent only after a
 * yes and deleted on off.
 * At anonymous or community tier:
 *   - setup, upgrade, doctor and consent events append to events.jsonl
 *     (kept 30 days, at most 500);
 *   - command, operation, error-code and crash counts collect in memory and
 *     land in counts/<day>.json, one bucket per transport, build and traffic
 *     source, each folded into one
 *     daily_rollup per finished day at send time;
 *   - a detached gbrain telemetry sync posts at most once per 6 hours, up to
 *     100 events and 45,000 bytes, with a 10 s timeout.
 * Every field passes an allowlist: fixed values from enums.json, versions by
 * pattern, error codes from the registry and names from gbrain's own command
 * and operation tables, checked by the callers. Nothing from a page, a query,
 * a path or an error message is ever a field. Files live under
 * <GBRAIN_HOME>/.gbrain/telemetry, mode 0600, written by atomic rename.
 */
import { randomUUID } from 'crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { configDir, isThinClient, loadConfigFileOnly, type GBrainConfig } from '../config.ts';
import { VERSION } from '../../version.ts';
import { isNewerVersion } from '../semver.ts';
import enumsJson from './enums.json';
import { canonicalEndpointKey, telemetryEndpoint, type TelemetryEndpoint } from './endpoint.ts';

export type Tier = 'off' | 'anonymous' | 'community';
export type Transport = 'none' | 'stdio' | 'http';
type Row = Record<string, unknown>;
type CountMap = Record<string, number>;
interface Bucket { consent_epoch?: number; command_counts?: CountMap; operation_counts?: CountMap; error_code_counts?: CountMap; crash_counts?: CountMap }
/** Keyed by transport|version|source, the build and traffic source that counted them. */
type DayCounts = Record<string, Bucket>;

/** epoch moves on every consent change and forget; a write captured under an older epoch is dropped. */
export interface Settings {
  tier: Tier;
  installation_id?: string;
  answered_at?: string;
  last_run_version?: string;
  epoch?: number;
  endpoint_url?: string;
  installation_endpoint_url?: string;
  installation_ids?: Record<string, string>;
  legacy_installation_id?: string;
  /** Set when a new install turned anonymous on without an answer; cleared by any answer. */
  default_on_at?: string;
  /** With default_on_at: no send before this time, so a person can read the notice first. */
  first_send_after?: string;
}
interface State { last_attempt_at?: string; last_sent_at?: string; last_status?: number | 'offline'; client_errors?: number }

export const ENUMS: Record<string, readonly string[]> = enumsJson;
const IDENT_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const VERSION_RE = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}(\.[0-9]{1,6})?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const DAY_MS = 86_400_000;
export const SYNC_INTERVAL_MS = 6 * 3_600_000;
export const MAX_BATCH_EVENTS = 100;
export const MAX_BATCH_BYTES = 45_000;
const EVENT_TTL_MS = 30 * DAY_MS;
const MAX_QUEUED_EVENTS = 500;
const MAX_SENT_RECORDS = 20;
const DROP_AFTER_CLIENT_ERRORS = 3;
const LOCK_STALE_MS = 30_000;
const TRANSPORTS: readonly Transport[] = ['none', 'stdio', 'http'];
const COUNT_KEYS = ['command_counts', 'operation_counts', 'error_code_counts', 'crash_counts'] as const;

export function telemetryDir(): string {
  return join(configDir(), 'telemetry');
}
// nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- every caller passes a fixed file name; telemetryDir() is configDir()/telemetry
const file = (name: string) => join(telemetryDir(), name);
// nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- day is strictly YYYY-MM-DD from countDays() (DAY_RE) or dayOf()
const countFile = (day: string) => join(file('counts'), `${day}.json`);

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}
const isPlainObject = (v: unknown): v is Row => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
type JsonReadResult<T> = { ok: true; value: T } | { ok: false; kind: 'missing' | 'io' | 'corrupt' };
function readJsonObjectAt<T extends Record<string, unknown>>(path: string): JsonReadResult<T> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return { ok: false, kind: code === 'ENOENT' ? 'missing' : 'io' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { ok: false, kind: 'corrupt' };
    return { ok: true, value: parsed as T };
  } catch {
    return { ok: false, kind: 'corrupt' };
  }
}
function readJsonAt<T>(path: string, fallback: T): T {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return (isPlainObject(parsed) ? parsed : fallback) as T;
  } catch {
    return fallback;
  }
}
const readJson = <T>(name: string, fallback: T) => readJsonAt(file(name), fallback);
const writeJson = (name: string, value: unknown) => writeAtomic(file(name), `${JSON.stringify(value)}\n`);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function lockHolderState(path: string): 'live' | 'gone' | 'dead' {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8').trim();
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'gone' : 'dead';
  }
  if (!/^[1-9][0-9]*$/.test(raw)) return 'dead';
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid === process.pid) return 'dead';
  try {
    process.kill(pid, 0);
    return 'live';
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM' ? 'live' : 'dead';
  }
}
const LIVE_LOCK_WAIT_MS = 5_000;
function acquire(name: string, attempts: number, waitForLiveHolder = false): string | null {
  const path = file(name);
  try { mkdirSync(telemetryDir(), { recursive: true, mode: 0o700 }); } catch { return null; } // silent-read-ok: unwritable telemetry dir skips lock rather than breaking the CLI
  const liveDeadline = Date.now() + LIVE_LOCK_WAIT_MS;
  for (let i = 0; ; i++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      try { writeFileSync(fd, `${process.pid}\n`); } finally { closeSync(fd); }
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return null;
      const holder = lockHolderState(path);
      if (holder === 'gone' && i + 1 < attempts + 5) continue;
      if (holder !== 'live') {
        try {
          if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) unlinkSync(path);
        } catch { /* gone already */ }
      }
      const keepWaiting = i + 1 < attempts || (waitForLiveHolder && holder === 'live' && Date.now() < liveDeadline);
      if (!keepWaiting) return null;
      sleepSync(20);
    }
  }
}
function release(path: string): void {
  try { unlinkSync(path); } catch { /* gone already */ }
}
function withQueueLock(fn: () => void): void {
  const lock = acquire('queue.lock', 5);
  if (!lock) return;
  try { fn(); } finally { release(lock); }
}
/**
 * Read-modify-write of settings.json on a fresh read under queue.lock, so two
 * writers never overwrite each other's change (an upgrade note never undoes a
 * concurrent `telemetry off`). `change` returns null to write nothing. Without
 * the lock an optional write is skipped; a required one (a consent choice, a
 * confirmed forget) is written anyway.
 */
function updateSettings(change: (s: Settings) => Settings | null, required: boolean, after?: (prev: Settings, next: Settings) => void): Settings | null {
  const lock = acquire('queue.lock', 50, required);
  if (!lock && !required) return null;
  try {
    const prev = readSettings();
    const next = change(prev);
    if (next) {
      writeJson('settings.json', next);
      after?.(prev, next);
    }
    return next;
  } finally {
    if (lock) release(lock);
  }
}

const switchedOn = (v: string | undefined) => !!v && !/^(0|false|no|off)$/i.test(v.trim());
const CI_VARS = ['CI', 'CONTINUOUS_INTEGRATION', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'JENKINS_URL', 'TEAMCITY_VERSION', 'TF_BUILD'];
export const inCi = (): boolean => CI_VARS.some(k => switchedOn(process.env[k]));
/** GBRAIN_TELEMETRY=off (or 0, false, no) or DO_NOT_TRACK, whatever the setting says; CI too while nobody answered. */
export function forcedOff(): boolean {
  const { GBRAIN_TELEMETRY: choice } = process.env;
  if (choice?.trim() && !switchedOn(choice) || switchedOn(process.env.DO_NOT_TRACK)) return true;
  return inCi() && !!readSettings().default_on_at;
}
/** A default nobody answered sends nothing for its first day; an unreadable time sends nothing at all. */
const heldBack = (s: Settings, now: number) => !!s.default_on_at && !(now >= Date.parse(s.first_send_after ?? ''));
function readInstallationIds(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const canon = canonicalEndpointKey(k);
    if (canon && typeof v === 'string' && UUID_RE.test(v)) out[canon] = v;
  }
  return out;
}

export function readSettings(): Settings {
  const s = readJson<Partial<Settings>>('settings.json', {});
  const out: Settings = {
    tier: s.tier === 'anonymous' || s.tier === 'community' ? s.tier : 'off',
  };
  if (typeof s.installation_id === 'string' && UUID_RE.test(s.installation_id)) out.installation_id = s.installation_id;
  if (typeof s.answered_at === 'string') out.answered_at = s.answered_at;
  if (typeof s.last_run_version === 'string') out.last_run_version = s.last_run_version;
  if (typeof s.epoch === 'number' && Number.isInteger(s.epoch)) out.epoch = s.epoch;
  if (typeof s.endpoint_url === 'string') {
    const ep = canonicalEndpointKey(s.endpoint_url);
    if (ep) out.endpoint_url = ep;
  }
  if (typeof s.installation_endpoint_url === 'string') {
    const idEp = canonicalEndpointKey(s.installation_endpoint_url);
    if (idEp) out.installation_endpoint_url = idEp;
  }
  const ids = readInstallationIds(s.installation_ids);
  if (out.installation_id && !out.installation_endpoint_url) {
    const owner = Object.entries(ids).find(([, id]) => id === out.installation_id)?.[0];
    if (owner) out.installation_endpoint_url = owner;
  }
  if (Object.keys(ids).length) out.installation_ids = ids;
  if (typeof s.legacy_installation_id === 'string' && UUID_RE.test(s.legacy_installation_id)) {
    out.legacy_installation_id = s.legacy_installation_id;
  }
  if (s.default_on_at !== undefined) out.default_on_at = String(s.default_on_at);
  if (typeof s.first_send_after === 'string') out.first_send_after = s.first_send_after;
  return out;
}
export function currentTier(): Tier {
  return forcedOff() ? 'off' : readSettings().tier;
}

const epochOf = (s: Settings) => s.epoch ?? 0;
const rowEpoch = (r: Row | Bucket): number => (typeof r.consent_epoch === 'number' && Number.isInteger(r.consent_epoch) ? r.consent_epoch : 0);
/** Whether data captured at `epoch` may still be written or sent: the tier is on and no consent change or forget came since. */
const stillConsented = (epoch: number) => {
  const s = readSettings();
  return !forcedOff() && s.tier !== 'off' && epochOf(s) === epoch;
};
// Exact canonical endpoint equality (both default and explicit overrides, including loopback).

/**
 * Returns the exact installation UUID bound to `canon`, or undefined if none is
 * bound to that endpoint. Never returns an ID belonging to another endpoint or
 * an unbound legacy ID.
 */
function boundIdForCanonical(canon: string, s: Settings): string | undefined {
  const mapped = s.installation_ids?.[canon];
  if (mapped && UUID_RE.test(mapped)) return mapped;
  if (s.installation_id && s.installation_endpoint_url === canon && UUID_RE.test(s.installation_id)) {
    return s.installation_id;
  }
  return undefined;
}

/**
 * Checks that both consent and (for community tier) the active install ID belong
 * to `endpoint`, so a community batch can never carry another server's or an
 * unbound legacy ID.
 */
function endpointMatchesForSync(endpoint: TelemetryEndpoint, s: Settings): boolean {
  const canon = canonicalEndpointKey(endpoint.url);
  if (!canon || s.endpoint_url !== canon) return false;
  if (s.tier !== 'community') return true;
  if (boundIdForCanonical(canon, s)) return true;
  // Allow minting a fresh ID at sync time only when no active ID exists yet
  // (e.g., right after forget while still community).
  return !s.installation_id;
}

function installationIdsWithActive(s: Settings): Record<string, string> {
  const ids = { ...(s.installation_ids ?? {}) };
  if (s.installation_id && s.installation_endpoint_url && !ids[s.installation_endpoint_url]) {
    ids[s.installation_endpoint_url] = s.installation_id;
  }
  return ids;
}

let tierCache: { dir: string; tier: Tier; epoch: number; at: number } | null = null;
function cachedTier(): { tier: Tier; epoch: number } {
  const now = Date.now();
  const dir = telemetryDir();
  if (!tierCache || tierCache.dir !== dir || now - tierCache.at > 60_000) tierCache = { dir, tier: currentTier(), epoch: epochOf(readSettings()), at: now };
  return tierCache;
}

const SENDABLE_FILES = ['events.jsonl', 'counts', 'sent.jsonl'];
/** Called under queue.lock from a settings change, so no send or count flush lands between the change and the delete. */
function clearFiles(names: readonly string[]): void {
  pending = {};
  for (const name of names) rmSync(file(name), { recursive: true, force: true });
}

function maxOnDiskEpoch(): number {
  let max = 0;
  for (const e of readQueue()) max = Math.max(max, rowEpoch(e));
  for (const day of countDays()) {
    const r = readJsonObjectAt<DayCounts>(countFile(day));
    if (!r.ok) continue;
    for (const b of Object.values(r.value)) {
      if (isPlainObject(b)) max = Math.max(max, rowEpoch(b));
    }
  }
  return max;
}

/**
 * The person's answer. Off deletes everything queued, held and sent; switching
 * between anonymous and community deletes what was queued under the old tier,
 * so nothing recorded under one answer goes out under another. First consent
 * promotes only pre-answer pending.jsonl, never pre-existing queue/count files
 * left behind if settings.json was lost or corrupted.
 */
export function setTier(tier: Tier): Settings {
  const endpoint = telemetryEndpoint();
  const canon = endpoint ? canonicalEndpointKey(endpoint.url) : null;
  let resetRetryState = false;
  const next = updateSettings((s) => {
    const n: Settings = { ...s, tier, answered_at: new Date().toISOString() };
    delete n.default_on_at;
    delete n.first_send_after;
    const ids = installationIdsWithActive(s);
    const endpointChanged = tier !== 'off' && !!s.answered_at && s.endpoint_url !== (canon ?? undefined);
    resetRetryState = tier === 'off' || endpointChanged;
    if (tier !== 'off') {
      if (canon) n.endpoint_url = canon;
      else delete n.endpoint_url;
    }
    if (tier === 'community') {
      const mappedIds = new Set(Object.values(ids));
      if (s.installation_id && !s.installation_endpoint_url && !mappedIds.has(s.installation_id) && !n.legacy_installation_id) {
        n.legacy_installation_id = s.installation_id;
      }
      if (canon) {
        const existing = ids[canon];
        const id = existing ?? randomUUID();
        ids[canon] = id;
        n.installation_id = id;
        n.installation_endpoint_url = canon;
      } else {
        delete n.installation_id;
        delete n.installation_endpoint_url;
      }
    }
    if (Object.keys(ids).length) n.installation_ids = ids;
    else delete n.installation_ids;
    if (tier !== 'off') n.last_run_version ??= VERSION;
    const orphanedSendables = !s.answered_at && SENDABLE_FILES.some(f => existsSync(file(f)));
    if (orphanedSendables) {
      n.epoch = Math.max(epochOf(s), maxOnDiskEpoch(), Date.now()) + 1;
    } else if (tier === 'off' || endpointChanged || (s.tier !== tier && (s.tier !== 'off' || !!s.answered_at))) {
      n.epoch = epochOf(s) + 1;
    }
    return n;
  }, true, (prev, n) => {
    if (epochOf(n) !== epochOf(prev) || !prev.answered_at) {
      clearFiles(tier === 'off' ? [...SENDABLE_FILES, 'pending.jsonl'] : SENDABLE_FILES);
    }
    if (resetRetryState && existsSync(file('state.json'))) {
      const prevState = readJson<State>('state.json', {});
      if (prevState.client_errors) writeJson('state.json', { ...prevState, client_errors: 0 });
    }
    if (tier === 'off' || forcedOff() || !endpoint) return;
    const now = Date.now();
    const activeEpoch = epochOf(n);
    const consent = sanitize({ ...environmentFields(), event_type: 'consent', answer: tier });
    const existing = prev.answered_at ? readQueue().filter(e => freshAt(now)(e) && rowEpoch(e) === activeEpoch) : [];
    const released = prev.answered_at ? [] : readHeld(now).map(e => ({ ...e, consent_epoch: activeEpoch }));
    const queued = [...existing, ...released];
    if (consent) queued.push({ qid: randomUUID(), ts: hourStamp(now), consent_epoch: activeEpoch, ...consent });
    writeQueue(queued.slice(-MAX_QUEUED_EVENTS));
    rmSync(file('pending.jsonl'), { force: true });
  })!;
  tierCache = null;
  return next;
}

const FIRST_SEND_DELAY_MS = DAY_MS;
/**
 * A new install's default (new-install.ts decides): anonymous, no install id,
 * no answer recorded and no consent event. Anything saved before wins, and
 * what was held before the notice is dropped. The first send waits a day.
 */
export function turnOnForNewInstall(now = Date.now()): boolean {
  const endpoint = telemetryEndpoint();
  const canon = endpoint ? canonicalEndpointKey(endpoint.url) : null;
  if (!canon || forcedOff() || existsSync(file('settings.json'))) return false;
  const saved = updateSettings(s => (existsSync(file('settings.json')) ? null : {
    ...s, tier: 'anonymous', endpoint_url: canon, last_run_version: VERSION, epoch: now,
    default_on_at: new Date(now).toISOString(), first_send_after: new Date(now + FIRST_SEND_DELAY_MS).toISOString(),
  }), false, () => clearFiles([...SENDABLE_FILES, 'pending.jsonl']));
  tierCache = null;
  return saved !== null;
}

const oneOf = (key: string, v: unknown) => (typeof v === 'string' && ENUMS[key].includes(v) ? v : undefined);
const matching = (re: RegExp) => (v: unknown) => (typeof v === 'string' && re.test(v) ? v : undefined);
const intIn = (lo: number, hi: number) => (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : undefined);
function countMap(keyOk: (k: string) => boolean) {
  return (v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    const out: CountMap = {};
    for (const [k, c] of Object.entries(v as Row)) {
      if (keyOk(k) && typeof c === 'number' && Number.isInteger(c) && c > 0) out[k] = c;
    }
    return Object.keys(out).length ? out : undefined;
  };
}
const FIELDS: Record<string, (v: unknown) => unknown> = {
  event_type: v => oneOf('event_type', v),
  gbrain_version: matching(VERSION_RE),
  os: v => oneOf('os', v) ?? 'other',
  arch: v => oneOf('arch', v) ?? 'other',
  bun_version: matching(/^[0-9]{1,3}\.[0-9]{1,3}$/),
  install_method: v => oneOf('install_method', v),
  deployment: v => oneOf('deployment', v),
  git_backed: v => (typeof v === 'boolean' ? v : undefined),
  source: v => oneOf('source', v),
  harness: v => oneOf('harness', v),
  step: v => oneOf('step', v),
  outcome: v => oneOf('outcome', v),
  error_code: matching(IDENT_RE),
  embedding: v => oneOf('embedding', v),
  duration_s: intIn(0, 86_400),
  from_version: matching(VERSION_RE),
  to_version: matching(VERSION_RE),
  channel: v => oneOf('channel', v),
  score_band: v => oneOf('score_band', v),
  failing_checks: v => {
    const ids = Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string' && IDENT_RE.test(c)).slice(0, 10) : [];
    return ids.length ? ids : undefined;
  },
  mode: v => oneOf('mode', v),
  brain_size_band: v => oneOf('brain_size_band', v),
  rollup_day: matching(DAY_RE),
  transport: v => oneOf('transport', v),
  command_counts: countMap(k => IDENT_RE.test(k)),
  operation_counts: countMap(k => IDENT_RE.test(k)),
  error_code_counts: countMap(k => IDENT_RE.test(k)),
  crash_counts: countMap(k => ENUMS.crash_class.includes(k)),
  answer: v => oneOf('answer', v),
};

/** Keeps only allowlisted fields with allowed values; null when the event has no type or version. */
export function sanitize(e: Row): Row | null {
  const out: Row = {};
  for (const [k, v] of Object.entries(e)) {
    const check = FIELDS[k];
    if (!check || v === undefined || v === null) continue;
    const kept = check(v);
    if (kept !== undefined) out[k] = kept;
  }
  return out.event_type && out.gbrain_version ? out : null;
}

export function deploymentOf(cfg: GBrainConfig | null, transport: Transport = 'none'): string {
  if (transport === 'http') return 'self_hosted_http';
  if (isThinClient(cfg)) {
    let host = '';
    try { host = new URL(cfg?.remote_mcp?.mcp_url ?? '').hostname; } catch { /* unknown */ }
    return /(^|\.)gbrain\.io$/.test(host) ? 'thin_client_hosted' : 'thin_client_self_hosted';
  }
  if (cfg?.engine === 'pglite') return 'local_pglite';
  if (cfg?.engine === 'postgres') return 'local_postgres';
  return 'unknown';
}

function installMethod(): string {
  const exec = process.execPath ?? '';
  if (!/[/\\](bun|node)(\.exe)?$/.test(exec)) return 'release_binary';
  const entry = (process.argv[1] ?? '').replace(/\\/g, '/');
  if (entry.includes('/install/global/node_modules/')) return 'bun_global';
  if (entry.includes('/node_modules/')) return 'npm';
  if (existsSync(join(import.meta.dir, '..', '..', '..', '.git'))) return 'git_clone';
  return 'unknown';
}

function trafficSource(): string {
  const label = oneOf('source', process.env.GBRAIN_TELEMETRY_SOURCE?.trim());
  if (label) return label;
  if (process.env.NODE_ENV === 'test') return 'test';
  if (process.env.CI) return 'ci';
  return 'live';
}

function environmentFields(transport: Transport = 'none'): Row {
  const bun = /^([0-9]+)\.([0-9]+)/.exec(typeof Bun !== 'undefined' ? Bun.version : '');
  return {
    gbrain_version: VERSION,
    os: process.platform,
    arch: process.arch,
    bun_version: bun ? `${bun[1]}.${bun[2]}` : undefined,
    install_method: installMethod(),
    deployment: deploymentOf(loadConfigFileOnly(), transport),
    source: trafficSource(),
  };
}

const hourStamp = (now: number) => new Date(Math.floor(now / 3_600_000) * 3_600_000).toISOString();
const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

function readQueue(): Row[] {
  let text = '';
  try { text = readFileSync(file('events.jsonl'), 'utf8'); } catch { return []; } // silent-read-ok: no queue file is an empty queue, and an unreadable one sends nothing
  return text.split('\n').filter(Boolean).flatMap((line) => {
    try {
      const parsed: unknown = JSON.parse(line);
      return isPlainObject(parsed) ? [parsed] : [];
    } catch { return []; }
  });
}
const freshAt = (now: number) => (e: Row) => isPlainObject(e) && typeof e.ts === 'string' && now - Date.parse(e.ts) < EVENT_TTL_MS;
const writeQueue = (rows: Row[]) => writeAtomic(file('events.jsonl'), rows.map(r => `${JSON.stringify(r)}\n`).join(''));

/** Queue one event. Never throws; does nothing at tier off or with no telemetry address. */
export function recordEvent(fields: Row): void {
  try {
    const endpoint = telemetryEndpoint();
    if (!endpoint) return;
    const settings = readSettings();
    if (forcedOff() || settings.tier === 'off') {
      if (HELD_TYPES.has(String(fields.event_type)) && awaitingAnswer()) holdForAnswer(fields);
      return;
    }
    if (!endpointMatchesForSync(endpoint, settings)) return;
    const clean = sanitize({ ...environmentFields(), ...fields });
    if (!clean) return;
    const now = Date.now();
    const activeEpoch = epochOf(settings);
    withQueueLock(() => {
      if (!stillConsented(activeEpoch) || !endpointMatchesForSync(endpoint, readSettings())) return;
      const kept = readQueue().filter(e => freshAt(now)(e) && rowEpoch(e) === activeEpoch).slice(-(MAX_QUEUED_EVENTS - 1));
      writeQueue([...kept, { qid: randomUUID(), ts: hourStamp(now), consent_epoch: activeEpoch, ...clean }]);
    });
  } catch { /* silent-read-ok: telemetry never breaks a command, and a failed read sends nothing */ }
}

/**
 * Before the person answers, setup and upgrade events wait in pending.jsonl
 * (at most 50, 7 days). A yes moves them into the queue; off deletes them.
 * Nothing in that file is sent unless the person says yes, and nothing is
 * held when no gbrain home exists yet (a refused setup creates no directory).
 */
const HELD_TYPES = new Set(['setup', 'upgrade']);
const MAX_HELD_EVENTS = 50;
const HELD_TTL_MS = 7 * DAY_MS;

export function awaitingAnswer(): boolean {
  return !forcedOff() && !readSettings().answered_at;
}

function readHeld(now: number): Row[] {
  let text = '';
  try { text = readFileSync(file('pending.jsonl'), 'utf8'); } catch { return []; } // silent-read-ok: no held file holds nothing, and an unreadable one releases nothing
  return text.split('\n').filter(Boolean).flatMap((line) => {
    try {
      const parsed: unknown = JSON.parse(line);
      return isPlainObject(parsed) ? [parsed] : [];
    } catch { return []; }
  }).filter(e => typeof e.ts === 'string' && now - Date.parse(e.ts) < HELD_TTL_MS);
}

function holdForAnswer(fields: Row): void {
  if (!existsSync(configDir())) return;
  const clean = sanitize({ ...environmentFields(), ...fields });
  if (!clean) return;
  const now = Date.now();
  withQueueLock(() => {
    if (readSettings().answered_at) return;
    const kept = readHeld(now).slice(-(MAX_HELD_EVENTS - 1));
    writeAtomic(file('pending.jsonl'), [...kept, { qid: randomUUID(), ts: hourStamp(now), ...clean }].map(r => `${JSON.stringify(r)}\n`).join(''));
  });
}

export function heldEvents(now = Date.now()): Row[] {
  return readSettings().answered_at ? [] : readHeld(now);
}

let pending: DayCounts = {};
let pendingEpoch = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function bump(transport: Transport, map: (typeof COUNT_KEYS)[number], key: string): void {
  try {
    if (!IDENT_RE.test(key) && map !== 'crash_counts') return;
    const consent = cachedTier();
    if (consent.tier === 'off') return;
    if (consent.epoch !== pendingEpoch) {
      pending = {};
      pendingEpoch = consent.epoch;
    }
    const bucket = (pending[`${transport}|${VERSION}|${trafficSource()}`] ??= {});
    const counts = (bucket[map] ??= {});
    counts[key] = (counts[key] ?? 0) + 1;
    if (!flushTimer) {
      flushTimer = setTimeout(flushCounts, 60_000);
      flushTimer.unref?.();
    }
  } catch { /* silent-read-ok: telemetry never breaks a command, and a failed read sends nothing */ }
}
/** Callers pass only names from gbrain's command table. */
export const countCommand = (name: string) => bump('none', 'command_counts', name);
/** Callers pass only names from gbrain's operation table. */
export const countOperation = (name: string, transport: Transport) => bump(transport, 'operation_counts', name);
/** Callers pass only codes from the error registry. */
export const countErrorCode = (code: string) => bump('none', 'error_code_counts', code);
export const countCrash = (className: unknown) => bump('none', 'crash_counts', oneOf('crash_class', className) ?? 'other');

/** Writes the in-memory counts to today's counts file. */
export function flushCounts(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const batch = pending;
  const epoch = pendingEpoch;
  pending = {};
  const endpoint = telemetryEndpoint();
  if (!Object.keys(batch).length || !endpoint) return;
  try {
    const path = countFile(dayOf(Date.now()));
    const restorePending = () => {
      if (pendingEpoch !== epoch) return;
      for (const [bucketKey, add] of Object.entries(batch)) {
        const into = (pending[bucketKey] ??= {});
        for (const key of COUNT_KEYS) {
          for (const [name, n] of Object.entries(add[key] ?? {})) {
            const counts = (into[key] ??= {});
            counts[name] = (counts[name] ?? 0) + n;
          }
        }
      }
    };
    withQueueLock(() => {
      if (!stillConsented(epoch) || !endpointMatchesForSync(endpoint, readSettings())) return;
      const read = readJsonObjectAt<DayCounts>(path);
      if (!read.ok && read.kind === 'io') {
        restorePending();
        return;
      }
      const stored: DayCounts = read.ok ? read.value : {};
      for (const [k, b] of Object.entries(stored)) {
        if (!isPlainObject(b) || rowEpoch(b) !== epoch) delete stored[k];
      }
      for (const [bucketKey, add] of Object.entries(batch)) {
        const into = (stored[bucketKey] ??= { consent_epoch: epoch });
        into.consent_epoch = epoch;
        for (const key of COUNT_KEYS) {
          for (const [name, n] of Object.entries(add[key] ?? {})) {
            const counts = (into[key] ??= {});
            counts[name] = (counts[name] ?? 0) + n;
          }
        }
      }
      writeAtomic(path, JSON.stringify(stored));
    });
  } catch { /* silent-read-ok: telemetry never breaks a command, and a failed read sends nothing */ }
}

function countDays(): string[] {
  try {
    return readdirSync(file('counts')).map(f => f.replace(/\.json$/, '')).filter(d => DAY_RE.test(d)).sort();
  } catch { // silent-read-ok: no counts folder holds no finished days
    return [];
  }
}

export interface Batch { events: Row[]; qids: string[]; buckets: Array<[string, string]>; bytes: number }

function makeStamper(settings: Settings, canon?: string | null): (ts: unknown, row: Row) => Row {
  let id: string | undefined;
  if (settings.tier === 'community') {
    const activeCanon = canon === undefined ? (telemetryEndpoint() ? canonicalEndpointKey(telemetryEndpoint()!.url) : null) : canon;
    id = activeCanon
      ? boundIdForCanonical(activeCanon, settings)
      : (settings.installation_id && !settings.installation_endpoint_url && UUID_RE.test(settings.installation_id) ? settings.installation_id : undefined);
  }
  return (ts: unknown, row: Row): Row => ({ v: 1, ts, ...row, tier: settings.tier, ...(id ? { installation_id: id } : {}) });
}

function rowFitsBatch(row: Row): boolean {
  return 2 + Buffer.byteLength(JSON.stringify(row)) + 1 <= MAX_BATCH_BYTES;
}

/**
 * What the usage notice names (src/commands/usage-counts.ts), plus the envelope
 * (event_type, source, rollup_day, answer). The anonymous tier sends nothing else.
 */
const ANONYMOUS_FIELDS = new Set([
  'event_type', 'source', 'rollup_day', 'answer', 'gbrain_version', 'from_version', 'to_version', 'install_method', 'os', 'arch',
  'step', 'outcome', 'duration_s', 'harness', 'error_code', 'brain_size_band', 'command_counts', 'operation_counts', 'error_code_counts',
]);

function forTier(clean: Row, tier: Tier): Row {
  if (tier !== 'anonymous') return clean;
  const row = Object.fromEntries(Object.entries(clean).filter(([k]) => ANONYMOUS_FIELDS.has(k)));
  if (clean.event_type === 'doctor') row.outcome = clean.failing_checks ? 'error' : 'success';
  return row;
}

function buildRollupRow(day: string, bucketKey: string, counts: Bucket, settings: Settings, stamp: (ts: unknown, row: Row) => Row): Row | null {
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return null;
  if (rowEpoch(counts) !== epochOf(settings)) return null;
  const parts = bucketKey.split('|');
  if (parts.length !== 3) return null;
  const [transport, version, source] = parts as [Transport, string, string];
  if (!TRANSPORTS.includes(transport) || !version || !source) return null;
  const clean = sanitize({ ...environmentFields(transport), gbrain_version: version, source, ...counts, event_type: 'daily_rollup', rollup_day: day, transport });
  if (!clean || clean.gbrain_version !== version || clean.source !== source) return null;
  const row = forTier(clean, settings.tier);
  if (!COUNT_KEYS.some(k => row[k])) return null;
  const stamped = stamp(`${day}T12:00:00.000Z`, row);
  return rowFitsBatch(stamped) ? stamped : null;
}

function buildEventRow(e: Row, now: number, settings: Settings, stamp: (ts: unknown, row: Row) => Row): Row | null {
  if (!freshAt(now)(e) || rowEpoch(e) !== epochOf(settings)) return null;
  const clean = sanitize(e);
  if (!clean) return null;
  const stamped = stamp(e.ts, forTier(clean, settings.tier));
  return rowFitsBatch(stamped) ? stamped : null;
}

/** The exact JSON array the next send would post: queued events first, then finished days' rollups. */
export function buildBatch(settings: Settings = readSettings(), now = Date.now(), canon?: string | null): Batch {
  const today = dayOf(now);
  const oldest = dayOf(now - EVENT_TTL_MS);
  const stamp = makeStamper(settings, canon);
  const candidates: Array<{ row: Row; qid?: string; bucket?: [string, string] }> = [];
  for (const e of readQueue()) {
    const row = buildEventRow(e, now, settings, stamp);
    if (row) candidates.push({ row, qid: String(e.qid) });
  }
  for (const day of countDays().filter(d => d < today && d > oldest)) {
    const read = readJsonObjectAt<DayCounts>(countFile(day));
    if (!read.ok) continue;
    for (const [bucketKey, counts] of Object.entries(read.value)) {
      const row = buildRollupRow(day, bucketKey, counts, settings, stamp);
      if (row) candidates.push({ row, bucket: [day, bucketKey] });
    }
  }
  const batch: Batch = { events: [], qids: [], buckets: [], bytes: 2 };
  for (const c of candidates) {
    const size = Buffer.byteLength(JSON.stringify(c.row)) + 1;
    if (batch.events.length >= MAX_BATCH_EVENTS || batch.bytes + size > MAX_BATCH_BYTES) break;
    batch.events.push(c.row);
    batch.bytes += size;
    if (c.qid) batch.qids.push(c.qid);
    if (c.bucket) batch.buckets.push(c.bucket);
  }
  return batch;
}

/** Under queue.lock: remove what a send settled and prune rows/buckets that can never be sent, unless consent changed. */
function removeSent(batch: Batch, now: number, settings: Settings, sentWith?: number, canon?: string | null): void {
  const epoch = epochOf(settings);
  const stamp = makeStamper(settings, canon);
  withQueueLock(() => {
    if (!stillConsented(epoch)) return;
    if (sentWith) recordSent(batch.events, sentWith, now);
    const sent = new Set(batch.qids);
    const keptEvents = readQueue().filter(e => !sent.has(String(e.qid)) && buildEventRow(e, now, settings, stamp) !== null);
    if (existsSync(file('events.jsonl')) || keptEvents.length > 0) writeQueue(keptEvents);
    const today = dayOf(now);
    const oldest = dayOf(now - EVENT_TTL_MS);
    for (const day of countDays()) {
      const path = countFile(day);
      if (day <= oldest) { rmSync(path, { force: true }); continue; }
      const read = readJsonObjectAt<DayCounts>(path);
      if (!read.ok) {
        if (read.kind === 'corrupt' && day < today) rmSync(path, { force: true });
        continue;
      }
      const stored = read.value;
      if (day >= today) {
        let changed = false;
        for (const [k, b] of Object.entries(stored)) {
          if (!isPlainObject(b) || rowEpoch(b) !== epoch) { delete stored[k]; changed = true; }
        }
        if (!changed) continue;
        if (Object.keys(stored).length) writeAtomic(path, JSON.stringify(stored));
        else rmSync(path, { force: true });
        continue;
      }
      const gone = new Set(batch.buckets.filter(([d]) => d === day).map(([, t]) => t));
      for (const [k, b] of Object.entries(stored)) {
        if (gone.has(k) || buildRollupRow(day, k, b, settings, stamp) === null) delete stored[k];
      }
      if (Object.keys(stored).length) writeAtomic(path, JSON.stringify(stored));
      else rmSync(path, { force: true });
    }
  });
}

function recordSent(events: Row[], http: number, now: number): void {
  let lines: string[] = [];
  try { lines = readFileSync(file('sent.jsonl'), 'utf8').split('\n').filter(Boolean); } catch { /* silent-read-ok: the first send has no record yet */ }
  lines.push(JSON.stringify({ sent_at: new Date(now).toISOString(), http, events }));
  writeAtomic(file('sent.jsonl'), `${lines.slice(-MAX_SENT_RECORDS).join('\n')}\n`);
}

export function sentRecords(): Row[] {
  try {
    return readFileSync(file('sent.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Row);
  } catch { // silent-read-ok: no record file means nothing was sent
    return [];
  }
}

export function syncDue(now = Date.now()): boolean {
  const last = readJson<State>('state.json', {}).last_attempt_at;
  return !last || !(now - Date.parse(last) < SYNC_INTERVAL_MS);
}

/** True when a background send would have something to do: tier on, an endpoint, the 6-hour window open and a non-empty queue. */
export function shouldSpawnSync(now = Date.now()): boolean {
  try {
    const endpoint = telemetryEndpoint();
    const settings = readSettings();
    if (forcedOff() || settings.tier === 'off' || !endpoint || !endpointMatchesForSync(endpoint, settings) || heldBack(settings, now) || !syncDue(now)) return false;
    const today = dayOf(now);
    return (existsSync(file('events.jsonl')) && statSync(file('events.jsonl')).size > 0) || countDays().some(d => d < today);
  } catch { // silent-read-ok: a failed check starts no send
    return false;
  }
}

export type SyncStatus = 'off' | 'blocked' | 'busy' | 'too_soon' | 'empty' | 'sent' | 'kept' | 'dropped' | 'refused_forgotten' | 'endpoint_mismatch';
export interface SyncOutcome { status: SyncStatus; http?: number; events?: number; bound_endpoint?: string | null; endpoint?: string }

/**
 * One send. A 2xx clears what was sent; a 429, a 5xx or no connection keeps it
 * for the next window; any other 4xx keeps it twice and drops it the third time.
 */
export async function syncTelemetry(opts: { force?: boolean; now?: number } = {}): Promise<SyncOutcome> {
  if (currentTier() === 'off') return { status: 'off' };
  const endpoint = telemetryEndpoint();
  if (!endpoint) return { status: 'blocked' };
  const canon = canonicalEndpointKey(endpoint.url);
  if (!canon) return { status: 'blocked' };
  const initial = readSettings();
  if (!endpointMatchesForSync(endpoint, initial)) {
    return { status: 'endpoint_mismatch', bound_endpoint: initial.endpoint_url ?? null, endpoint: canon };
  }
  flushCounts();
  const lock = acquire('sync.lock', 1);
  if (!lock) return { status: 'busy' };
  try {
    const now = opts.now ?? Date.now();
    if ((!opts.force && !syncDue(now)) || heldBack(readSettings(), now)) return { status: 'too_soon' };
    let settings = readSettings();
    if (forcedOff() || settings.tier === 'off') return { status: 'off' };
    if (!endpointMatchesForSync(endpoint, settings)) {
      return { status: 'endpoint_mismatch', bound_endpoint: settings.endpoint_url ?? null, endpoint: canon };
    }
    if (settings.tier === 'community' && !settings.installation_id) {
      settings = updateSettings((s) => {
        if (s.tier !== 'community' || s.installation_id || !endpointMatchesForSync(endpoint, s)) return null;
        const ids = installationIdsWithActive(s);
        const id = ids[canon] ?? randomUUID();
        ids[canon] = id;
        return { ...s, installation_id: id, installation_endpoint_url: canon, installation_ids: ids };
      }, true) ?? readSettings();
      if (settings.tier === 'off') return { status: 'off' };
    }
    const queueLock = acquire('queue.lock', 50);
    if (!queueLock) return { status: 'busy' };
    let batch: Batch;
    let usedId: string | undefined;
    try {
      settings = readSettings();
      if (forcedOff() || settings.tier === 'off') return { status: 'off' };
      if (!endpointMatchesForSync(endpoint, settings)) {
        return { status: 'endpoint_mismatch', bound_endpoint: settings.endpoint_url ?? null, endpoint: canon };
      }
      usedId = settings.tier === 'community' ? boundIdForCanonical(canon, settings) : undefined;
      batch = buildBatch(settings, now, canon);
    } finally {
      release(queueLock);
    }
    const epoch = epochOf(settings);
    if (!batch.events.length) {
      removeSent(batch, now, settings, undefined, canon);
      if (stillConsented(epoch)) {
        writeJson('state.json', { ...readJson<State>('state.json', {}), last_attempt_at: new Date(now).toISOString() });
      }
      return { status: 'empty' };
    }
    const payload = JSON.stringify(batch.events);
    // Persist last_attempt_at BEFORE entering the short pre-fetch queue.lock so no disk writes sit between consent recheck and fetch().
    if (stillConsented(epoch)) {
      writeJson('state.json', { ...readJson<State>('state.json', {}), last_attempt_at: new Date(now).toISOString() });
    }
    let reqPromise: Promise<Response> | null = null;
    const sendLock = acquire('queue.lock', 50);
    if (!sendLock) return { status: 'busy' };
    try {
      const latest = readSettings();
      if (forcedOff() || latest.tier === 'off') return { status: 'off' };
      if (!endpointMatchesForSync(endpoint, latest)) return { status: 'endpoint_mismatch', bound_endpoint: latest.endpoint_url ?? null, endpoint: canon };
      const latestId = latest.tier === 'community' ? boundIdForCanonical(canon, latest) : undefined;
      if (epochOf(latest) !== epoch || latest.tier !== settings.tier || latestId !== usedId) return { status: 'busy' };
      try {
        reqPromise = fetch(`${endpoint.url}/functions/v1/gbrain-telemetry-ingest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', apikey: endpoint.key },
          body: payload,
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
      } catch { // silent-read-ok: synchronous fetch failure is treated as offline and keeps the batch for the next window
        reqPromise = null;
      }
    } finally {
      release(sendLock);
    }
    let http = 0;
    let ingestBody: Row | null = null;
    if (reqPromise) {
      try {
        const res = await reqPromise;
        http = res.status;
        if (http >= 200 && http < 300) {
          const text = await res.text().catch(() => '');
          try {
            const parsed: unknown = JSON.parse(text);
            if (isPlainObject(parsed)) ingestBody = parsed;
          } catch { /* silent-read-ok: non-JSON 2xx response falls back to status-only handling */ }
        } else {
          await res.arrayBuffer().catch(() => undefined);
        }
      } catch { /* silent-read-ok: offline or timed out keeps the batch for the next window */ }
    }
    const base = { ...readJson<State>('state.json', {}), last_attempt_at: new Date(now).toISOString(), last_status: http || ('offline' as const) };
    if (http >= 200 && http < 300) {
      const refusedForgotten = typeof ingestBody?.refused_forgotten === 'number' && ingestBody.refused_forgotten > 0 ? ingestBody.refused_forgotten : 0;
      const accepted = typeof ingestBody?.accepted === 'number' ? ingestBody.accepted : batch.events.length;
      if (refusedForgotten > 0) {
        let shouldClear = false;
        updateSettings((s) => {
          if (!usedId) return null;
          const ids = installationIdsWithActive(s);
          const hasMapped = ids[canon] === usedId;
          const isActive = s.installation_id === usedId;
          if (!hasMapped && !isActive) return null;
          if (hasMapped) delete ids[canon];
          shouldClear = s.endpoint_url === canon && (epochOf(s) === epoch || s.tier === 'community');
          const { installation_id: _retired, installation_endpoint_url: _retiredEp, installation_ids: _oldIds, ...rest } = s;
          const next: Settings = {
            ...rest,
            ...(!isActive && s.installation_id ? { installation_id: s.installation_id, ...(s.installation_endpoint_url ? { installation_endpoint_url: s.installation_endpoint_url } : {}) } : {}),
            ...(Object.keys(ids).length ? { installation_ids: ids } : {}),
            ...(shouldClear ? { epoch: epochOf(s) + 1 } : {}),
          };
          return next;
        }, true, () => {
          if (shouldClear) clearFiles(SENDABLE_FILES);
        });
        tierCache = null;
        if (shouldClear && !forcedOff()) {
          writeJson('state.json', { ...base, ...(accepted > 0 ? { last_sent_at: new Date(now).toISOString() } : {}), client_errors: 0 });
        }
        return { status: 'refused_forgotten', http, events: batch.events.length };
      }
      removeSent(batch, now, settings, http, canon);
      if (stillConsented(epoch)) writeJson('state.json', { ...base, last_sent_at: new Date(now).toISOString(), client_errors: 0 });
      return { status: 'sent', http, events: batch.events.length };
    }
    if (http >= 400 && http < 500 && http !== 429) {
      const errors = (base.client_errors ?? 0) + 1;
      if (errors >= DROP_AFTER_CLIENT_ERRORS) {
        removeSent(batch, now, settings, undefined, canon);
        if (stillConsented(epoch)) writeJson('state.json', { ...base, client_errors: 0 });
        return { status: 'dropped', http, events: batch.events.length };
      }
      if (stillConsented(epoch)) writeJson('state.json', { ...base, client_errors: errors });
      return { status: 'kept', http, events: batch.events.length };
    }
    if (stillConsented(epoch)) writeJson('state.json', base);
    return { status: 'kept', ...(http ? { http } : {}), events: batch.events.length };
  } finally {
    release(lock);
  }
}

export type ForgetStatus = 'no_id' | 'blocked' | 'busy' | 'forgotten' | 'failed' | 'endpoint_mismatch';

/**
 * Asks the server to delete this install's row and blank its id on stored
 * events, then deletes the local id, the local queue and the record of past
 * sends (it names the old id), so nothing recorded
 * under the old id goes out under a new one. Works at any tier and ignores the
 * send window; refuses while a send holds sync.lock, so no in-flight post can
 * land after the server forgot the id. The tier is unchanged.
 */
function pickForgetTarget(endpoint: TelemetryEndpoint, canon: string, s: Settings): { id: string; key: string | null } | null {
  const bound = boundIdForCanonical(canon, s);
  if (bound) return { id: bound, key: canon };
  if (!endpoint.isDefault) {
    const mappedIds = new Set(Object.values(s.installation_ids ?? {}));
    if (s.installation_id && !s.installation_endpoint_url && !mappedIds.has(s.installation_id)) return { id: s.installation_id, key: null };
    if (s.legacy_installation_id && !mappedIds.has(s.legacy_installation_id)) return { id: s.legacy_installation_id, key: null };
  }
  return null;
}

function hasSavedInstallationId(s: Settings): boolean {
  return Boolean(
    s.installation_id
    || s.legacy_installation_id
    || (s.installation_ids && Object.keys(s.installation_ids).length > 0),
  );
}

function firstBoundEndpointForMismatch(s: Settings): string | null {
  if (s.installation_id && s.installation_endpoint_url) return s.installation_endpoint_url;
  const keys = Object.keys(s.installation_ids ?? {});
  if (keys.length > 0) return keys[0]!;
  return null;
}

export async function forgetInstallation(): Promise<{
  status: ForgetStatus;
  http?: number;
  events_cleared?: number;
  bound_endpoint?: string | null;
  endpoint?: string;
  local_queue_kept?: true;
  remaining_endpoints?: number;
}> {
  const settings = readSettings();
  const endpoint = telemetryEndpoint();
  const hasAnyId = hasSavedInstallationId(settings);
  if (!endpoint) return hasAnyId || settings.tier === 'community' ? { status: 'blocked' } : { status: 'no_id' };
  if (!hasAnyId) return { status: 'no_id' };
  const canon = canonicalEndpointKey(endpoint.url);
  if (!canon) return { status: 'blocked' };
  if (!pickForgetTarget(endpoint, canon, settings)) {
    return { status: 'endpoint_mismatch', bound_endpoint: firstBoundEndpointForMismatch(settings), endpoint: canon };
  }
  const lock = acquire('sync.lock', 1);
  if (!lock) return { status: 'busy' };
  try {
    const latest = readSettings();
    if (!hasSavedInstallationId(latest)) return { status: 'no_id' };
    const target = pickForgetTarget(endpoint, canon, latest);
    if (!target) {
      return { status: 'endpoint_mismatch', bound_endpoint: firstBoundEndpointForMismatch(latest), endpoint: canon };
    }
    let res: Response;
    try {
      res = await fetch(`${endpoint.url}/functions/v1/gbrain-telemetry-ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: endpoint.key },
        body: JSON.stringify({ forget: target.id }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return { status: 'failed' };
    }
    const body = (await res.json().catch(() => ({}))) as Row;
    if (!res.ok || body.forgotten !== true) return { status: 'failed', http: res.status };
    let clearedQueue = false;
    let remainingEndpoints = 0;
    updateSettings((s) => {
      const ids = installationIdsWithActive(s);
      let changed = false;
      if (target.key && ids[target.key] === target.id) {
        delete ids[target.key];
        changed = true;
      }
      const next: Settings = { ...s };
      if (Object.keys(ids).length) next.installation_ids = ids;
      else delete next.installation_ids;
      if (s.installation_id === target.id) {
        delete next.installation_id;
        delete next.installation_endpoint_url;
        changed = true;
      }
      if (s.legacy_installation_id === target.id) {
        delete next.legacy_installation_id;
        changed = true;
      }
      if (!changed) return null;
      const matchesActiveQueue = target.key ? s.endpoint_url === target.key : !s.endpoint_url;
      if (matchesActiveQueue) {
        clearedQueue = true;
        next.epoch = epochOf(s) + 1;
      }
      const unboundActive = next.installation_id && !next.installation_endpoint_url ? 1 : 0;
      const legacyCount = next.legacy_installation_id ? 1 : 0;
      remainingEndpoints = Object.keys(ids).length + unboundActive + legacyCount;
      return next;
    }, true, () => {
      if (clearedQueue) clearFiles(SENDABLE_FILES);
    });
    tierCache = null;
    return {
      status: 'forgotten',
      http: res.status,
      events_cleared: typeof body.events_cleared === 'number' ? body.events_cleared : 0,
      ...(clearedQueue ? {} : { local_queue_kept: true as const }),
      ...(remainingEndpoints > 0 ? { remaining_endpoints: remainingEndpoints } : {}),
    };
  } finally {
    release(lock);
  }
}

export const PULSE_MAX_AGE_MS = 2 * 3_600_000;
const PULSE_MAX_FUTURE_SKEW_MS = 5 * 60_000;
const PULSE_NUMERIC_FIELDS = ['window_days', 'events', 'community_installs', 'ceiling_refusals'] as const;
const PULSE_ARRAY_FIELDS = ['setup', 'upgrades', 'error_codes', 'commands', 'doctor_bands', 'doctor_by_size'] as const;

export type PulseResult = { ok: true; stale: boolean; data: Row } | { ok: false; reason: 'blocked' | 'offline' | 'unavailable'; http?: number };

function parseValidPulse(data: unknown, now: number): { refreshedMs: number } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Row;
  if (d.status !== 'ok') return null;
  if (typeof d.max_version !== 'string' || !VERSION_RE.test(d.max_version)) return null;
  for (const k of PULSE_NUMERIC_FIELDS) {
    const v = d[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || (k === 'window_days' && v <= 0)) return null;
  }
  for (const k of PULSE_ARRAY_FIELDS) {
    if (!Array.isArray(d[k])) return null;
  }
  if (typeof d.refreshed_at !== 'string') return null;
  const refreshedMs = Date.parse(d.refreshed_at);
  if (!Number.isFinite(refreshedMs) || refreshedMs > now + PULSE_MAX_FUTURE_SKEW_MS) return null;
  return { refreshedMs };
}

/** The public aggregate. Requires valid aggregate fields and a fresh refreshed_at; anything else is stale or unavailable, never zeros. */
export async function fetchPulse(now = Date.now()): Promise<PulseResult> {
  const endpoint = telemetryEndpoint();
  if (!endpoint) return { ok: false, reason: 'blocked' };
  let res: Response;
  try {
    res = await fetch(`${endpoint.url}/functions/v1/gbrain-telemetry-pulse`, { headers: { apikey: endpoint.key }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  } catch {
    return { ok: false, reason: 'offline' };
  }
  const data = (await res.json().catch(() => null)) as Row | null;
  if (!res.ok) return { ok: false, reason: 'unavailable', http: res.status };
  const parsed = parseValidPulse(data, now);
  if (!parsed || !data) return { ok: false, reason: 'unavailable', http: res.status };
  const expired = now - parsed.refreshedMs > PULSE_MAX_AGE_MS;
  return { ok: true, stale: data.stale === true || expired, data };
}

/**
 * The first run of a newer version at tier on records one upgrade event. An
 * older build running after a newer one (the old `gbrain upgrade` process
 * finishing after its post-upgrade child, or two installs sharing one
 * GBRAIN_HOME) records nothing and never moves last_run_version back.
 */
export function noteRunVersion(channel?: string): void {
  try {
    const endpoint = telemetryEndpoint();
    if (currentTier() === 'off' || !endpoint) return;
    const settled = (s: Settings) => s.last_run_version === VERSION || (!!s.last_run_version && isNewerVersion(VERSION, s.last_run_version));
    const current = readSettings();
    if (!endpointMatchesForSync(endpoint, current) || settled(current)) return;
    let from: string | undefined;
    updateSettings((s) => {
      if (s.tier === 'off' || !endpointMatchesForSync(endpoint, s) || settled(s)) return null;
      from = s.last_run_version;
      return { ...s, last_run_version: VERSION };
    }, false);
    if (from && VERSION_RE.test(from)) {
      recordEvent({ event_type: 'upgrade', from_version: from, to_version: VERSION, outcome: 'success', channel: oneOf('channel', channel) ?? 'unknown' });
    }
  } catch { /* silent-read-ok: telemetry never breaks a command, and a failed read sends nothing */ }
}

export function scoreBand(score: number): string {
  if (score < 30) return '0-29';
  if (score < 50) return '30-49';
  if (score < 70) return '50-69';
  if (score < 90) return '70-89';
  return '90-100';
}
export function sizeBand(pages: number | null): string | undefined {
  if (pages === null || !Number.isFinite(pages) || pages < 0) return undefined;
  if (pages === 0) return '0';
  if (pages < 100) return '1-99';
  if (pages < 1000) return '100-999';
  if (pages < 10_000) return '1k-9.9k';
  return '10k+';
}

/** At most one doctor event per day: the score band, up to 10 failing check ids and the brain size band. */
export function recordDoctor(input: { score: number; failing: readonly string[]; pages: number | null; mode?: 'manual' | 'autopilot' | 'alert' }): void {
  try {
    const endpoint = telemetryEndpoint();
    const settings = readSettings();
    if (forcedOff() || settings.tier === 'off' || !endpoint || !endpointMatchesForSync(endpoint, settings)) return;
    const today = dayOf(Date.now());
    if (readJson<{ day?: string }>('doctor.json', {}).day === today) return;
    writeJson('doctor.json', { day: today });
    recordEvent({ event_type: 'doctor', score_band: scoreBand(input.score), failing_checks: [...input.failing], brain_size_band: sizeBand(input.pages), mode: input.mode ?? 'manual' });
  } catch { /* silent-read-ok: telemetry never breaks a command, and a failed read sends nothing */ }
}

export function harnessOf(name: string | undefined): string | undefined {
  if (!name) return undefined;
  return oneOf('harness', name.replace(/-/g, '_')) ?? 'other';
}

export interface TelemetryStatus {
  tier: Tier;
  forced_off_by_env: boolean;
  answered: boolean;
  default_on: boolean;
  first_send_after: string | null;
  installation_id: string | null;
  queued_events: number;
  held_events: number;
  count_days: number;
  last_attempt_at: string | null;
  last_sent_at: string | null;
  last_status: number | 'offline' | null;
  endpoint: string | null;
  bound_endpoint: string | null;
  endpoint_mismatch: boolean;
  dir: string;
}

export function telemetryStatus(now = Date.now()): TelemetryStatus {
  const settings = readSettings();
  const state = readJson<State>('state.json', {});
  const endpoint = telemetryEndpoint();
  const tier = currentTier();
  let host: string | null = null;
  try { host = endpoint ? new URL(endpoint.url).host : null; } catch { host = null; }
  const boundEndpoint = settings.endpoint_url ?? null;
  const mismatch = tier !== 'off' && Boolean(endpoint) && !endpointMatchesForSync(endpoint!, settings);
  return {
    tier,
    forced_off_by_env: forcedOff(),
    answered: !!settings.answered_at,
    default_on: !!settings.default_on_at,
    first_send_after: settings.first_send_after ?? null,
    installation_id: settings.installation_id ?? null,
    queued_events: tier === 'off' ? 0 : readQueue().filter(e => freshAt(now)(e) && rowEpoch(e) === epochOf(settings)).length,
    held_events: heldEvents(now).length,
    count_days: tier === 'off' ? 0 : countDays().filter((day) => {
      const stored = readJsonAt<DayCounts>(countFile(day), {});
      return Object.values(stored).some((b) => b && typeof b === 'object' && rowEpoch(b) === epochOf(settings));
    }).length,
    last_attempt_at: state.last_attempt_at ?? null,
    last_sent_at: state.last_sent_at ?? null,
    last_status: state.last_status ?? null,
    endpoint: mismatch ? null : host,
    bound_endpoint: boundEndpoint,
    endpoint_mismatch: mismatch,
    dir: telemetryDir(),
  };
}
