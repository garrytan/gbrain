/**
 * What GBrain read at X with the app's key, per month (UTC), and the owner's limit in dollars.
 *
 * X charges per post and person it hands out, once a day for the same one. The count is GBrain's own: X's console has
 * the real bill. It is kept in a file beside the sign-in and not in the brain, so that putting an older brain back doesn't
 * forget what was spent, and one count holds for every brain on this computer that uses the key.
 *
 * What collecting was charged for today stands in a file beside it, so that reading it again is free in the count as it is
 * at X, whatever a brain has forgotten. Searches use that file and write nothing to it, because a search saves nothing: a
 * repeated one is counted each time.
 *
 * What a request may cost is counted before it is sent and corrected by what came: two processes never spend the same
 * dollars, and one that dies in between counts too much rather than too little. The limit has a file of its own, so that a
 * new count doesn't lift it.
 *
 * With a limit, searching stops at nine tenths of it and collecting at all of it, so that a month with many searches still
 * collects. Without one nothing stops, except at `DAY_POSTS`, which ends a fault that would read on and on.
 */
import { appendFileSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync, mkdirPrivate } from '../atomic-write.ts';
import { gbrainPath } from '../config.ts';
import { CollectorStoppedError } from '../connectors/saving.ts';
import { acquireFileLockSync } from '../skillpack/file-lock.ts';

export type XPurpose = 'collect' | 'search';

/** X's prices on January 1, 2027. An account's own posts cost a fifth, but only with the owner's sign-in. */
export const X_POST_USD = 0.005;
export const X_USER_USD = 0.01;
/** So many new posts a day for collecting, and so many for searching, and no more. Three times what the largest accounts get. */
export const DAY_POSTS = 50_000;
const SEARCH_SHARE = 0.9;
const WARN_SHARE = 0.8;
const MONTHS = 12;

export interface XCount { requests: number; posts: number; users: number }
interface UsageFile { months: Record<string, Record<XPurpose, XCount>>; day: { on: string } & Record<XPurpose, number> }

export interface XUsageReport {
  /** `2027-01`, in UTC. */
  month: string;
  collect: XCount;
  search: XCount;
  /** What X's list prices make of it. */
  dollars: number;
  limit: number | null;
  /** `near`: four fifths of the limit are used. `search_stopped`, then `stopped`: nothing more is asked this month. */
  state: 'ok' | 'near' | 'search_stopped' | 'stopped';
}

const nothing = (): XCount => ({ requests: 0, posts: 0, users: 0 });
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
const monthOf = (at: number) => dayOf(at).slice(0, 7);
const monthEnd = (at: number) => { const d = new Date(at); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
const dayEnd = (at: number) => Date.parse(`${dayOf(at)}T00:00:00Z`) + 86_400_000;
const countOf = (file: UsageFile, month: string) => (file.months[month] ??= { collect: nothing(), search: nothing() });
const dollarsOf = (count: XCount) => count.posts * X_POST_USD + count.users * X_USER_USD;

/** What a request may cost, counted until X has answered. */
export interface XHold {
  /** So many may be asked for. */
  size: number;
  /** X handed out these, each charged once a day. */
  settle(ids: readonly string[]): void;
  /** X handed out nothing. */
  release(): void;
}

const isCount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function isUsageFile(value: unknown): value is UsageFile {
  const { months, day } = (value ?? {}) as Partial<UsageFile>;
  return typeof months === 'object' && months !== null && typeof day?.on === 'string' && isCount(day.collect) && isCount(day.search)
    && Object.values(months).every(month => [month?.collect, month?.search].every(c => isCount(c?.requests) && isCount(c?.posts) && isCount(c?.users)));
}

export class XUsage {
  /** What X has charged for today, people as `u<id>`, so that reading it again isn't counted. */
  private readonly charged = new Set<string>();
  private chargedOn = '';
  /** How much of the file is in `charged`. */
  private chargedSize = -1;
  private readonly path: string;
  private readonly limitPath: string;
  private readonly chargedPath: string;
  private readonly now: () => number;

  constructor(private readonly opts: { path?: string; now?: () => number; dayPosts?: number } = {}) {
    this.path = opts.path ?? gbrainPath('connectors', 'x-usage.json');
    this.limitPath = join(dirname(this.path), 'x-limit.json');
    this.chargedPath = join(dirname(this.path), 'x-charged.txt');
    this.now = opts.now ?? Date.now;
  }

  report(): XUsageReport { return this.reportOf(this.load()); }

  /** The owner's limit for a month, for everything that reads with the key. Null takes it away. */
  setLimit(dollars: number | null): void {
    if (dollars === null) return rmSync(this.limitPath, { force: true });
    mkdirPrivate(dirname(this.limitPath));
    atomicWriteFileSync(this.limitPath, `${JSON.stringify({ usd_a_month: dollars })}\n`, { mode: 0o600 });
  }

  /**
   * Counts what a request may cost, before it is sent. Throws when fewer than `least` are left: X has no smaller request.
   * Asked for by ID, those X has charged for today are free. `isOwn`: the owner asks by hand, and no limit stops it.
   */
  hold(purpose: XPurpose, kind: 'posts' | 'users', want: { most: number; least: number } | { ids: readonly string[] }, { isOwn = false } = {}): XHold {
    const key = (id: string) => (kind === 'users' ? `u${id}` : id);
    const month = monthOf(this.now()), day = dayOf(this.now());
    let open = 0;
    const add = (file: UsageFile, by: number) => {
      const of = countOf(file, month)[purpose];
      of[kind] = Math.max(0, of[kind] + by);
      if (kind === 'posts' && file.day.on === day) file.day[purpose] = Math.max(0, file.day[purpose] + by);
    };
    const isFree = 'ids' in want && !want.ids.length;
    if (!isFree) this.write(file => {
      this.readCharged();
      const unpaid = 'ids' in want ? want.ids.filter(id => !this.charged.has(key(id))).length : null;
      const { most, least } = 'ids' in want ? { most: unpaid!, least: unpaid! } : want;
      if (most) open = isOwn ? most : Math.min(most, this.left(file, purpose, kind, least));
      add(file, open);
    });
    const size = open;
    const close = (ids: readonly string[]) => this.write(file => {
      // Written down first: a run that dies between the two has counted too much.
      const fresh = this.charge(purpose, ids.map(key));
      add(file, fresh - open);
      open = 0;
    });
    return { size, settle: close, release: () => { if (open) close([]); } };
  }

  private left(file: UsageFile, purpose: XPurpose, kind: 'posts' | 'users', least: number): number {
    const now = this.now();
    const today = kind === 'posts' ? (this.opts.dayPosts ?? DAY_POSTS) - file.day[purpose] : Infinity;
    if (today < least) {
      throw new CollectorStoppedError({ reason: 'run_limit', retryAt: dayEnd(now), message: `x: ${file.day[purpose]} new posts were read today, far more than usual, so ${purpose === 'search' ? 'searching' : 'collecting'} goes on tomorrow` });
    }
    const limit = this.limit();
    if (limit === null) return today;
    const left = Math.floor((limit * (purpose === 'search' ? SEARCH_SHARE : 1) - this.reportOf(file).dollars) / (kind === 'users' ? X_USER_USD : X_POST_USD) + 1e-6);
    if (left >= least) return Math.min(today, left);
    throw new CollectorStoppedError({ reason: 'run_limit', retryAt: monthEnd(now), message: purpose === 'search'
      ? `x: searching has used its part of this month's limit of $${limit}; the rest is kept for collecting`
      : `x: this month's limit of $${limit} is reached; collecting goes on next month` });
  }

  request(purpose: XPurpose): void {
    this.write(file => { countOf(file, monthOf(this.now()))[purpose].requests++; });
  }

  /** How many of `ids` X hasn't charged for today. In `write`, as is `readCharged`. */
  private charge(purpose: XPurpose, ids: readonly string[]): number {
    this.readCharged();
    const fresh = [...new Set(ids)].filter(id => !this.charged.has(id));
    for (const id of fresh) this.charged.add(id);
    if (purpose === 'collect' && fresh.length) {
      const text = `${fresh.join('\n')}\n`;
      if (this.chargedSize > 0) appendFileSync(this.chargedPath, text); else atomicWriteFileSync(this.chargedPath, `${this.chargedOn}\n${text}`, { mode: 0o600 });
      this.chargedSize = statSync(this.chargedPath).size;
    }
    return fresh.length;
  }

  private readCharged(): void {
    const today = dayOf(this.now());
    if (today !== this.chargedOn) { this.charged.clear(); this.chargedOn = today; this.chargedSize = -1; }
    const size = existsSync(this.chargedPath) ? statSync(this.chargedPath).size : 0;
    if (size === this.chargedSize) return;
    const [on, ...ids] = size ? readFileSync(this.chargedPath, 'utf8').split('\n') : [];
    if (on !== today) { this.chargedSize = 0; return; }
    for (const id of ids) this.charged.add(id);
    this.chargedSize = size;
  }

  private reportOf(file: UsageFile): XUsageReport {
    const month = monthOf(this.now());
    const { collect, search } = file.months[month] ?? { collect: nothing(), search: nothing() };
    const dollars = Math.round((dollarsOf(collect) + dollarsOf(search)) * 1000) / 1000;
    const limit = this.limit();
    return { month, collect, search, dollars, limit,
      state: limit === null || dollars < limit * WARN_SHARE ? 'ok' : dollars < limit * SEARCH_SHARE ? 'near' : dollars < limit ? 'search_stopped' : 'stopped' };
  }

  private load(): UsageFile {
    if (!existsSync(this.path)) return { months: {}, day: { on: '', collect: 0, search: 0 } };
    try {
      const file: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      if (isUsageFile(file)) return file;
    } catch { /* silent-read-ok: the error below says it */ }
    throw new Error(`x: the count of what was read (${this.path}) can't be read; move the file away to start a new count (a limit stays)`);
  }

  private limit(): number | null {
    if (!existsSync(this.limitPath)) return null;
    try {
      const { usd_a_month } = JSON.parse(readFileSync(this.limitPath, 'utf8')) as { usd_a_month?: unknown };
      if (isCount(usd_a_month)) return usd_a_month as number;
    } catch { /* silent-read-ok: the error below says it */ }
    throw new Error(`x: the limit for a month (${this.limitPath}) can't be read; set it again with --limit-usd`);
  }

  private write(by: (file: UsageFile) => void): void {
    mkdirPrivate(dirname(this.path));
    const lock = acquireFileLockSync(`${this.path}.lock`, { code: 'skillpack_state_locked', timeoutMs: 5_000, staleMs: 30_000 });
    try {
      const file = this.load();
      const today = dayOf(this.now());
      if (file.day.on !== today) file.day = { on: today, collect: 0, search: 0 };
      by(file);
      file.months = Object.fromEntries(Object.entries(file.months).sort().slice(-MONTHS));
      atomicWriteFileSync(this.path, `${JSON.stringify(file)}\n`, { mode: 0o600 });
    } finally { lock.release(); }
  }
}
