/**
 * What GBrain read at X with the app's key, per month (UTC), and the owner's limit in dollars.
 *
 * X charges per post and person it hands out, once a day for the same one. The count is GBrain's own: X's console has
 * the real bill. It is kept in a file beside the sign-in and not in the brain, so that putting an older brain back doesn't
 * forget what was spent, and one count holds for every brain on this computer that uses the key.
 *
 * With a limit, searching stops at nine tenths of it and collecting at all of it, so that a month with many searches still
 * collects. Without one nothing stops, except at `DAY_POSTS`, which ends a fault that would read on and on.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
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
interface UsageFile { months: Record<string, Record<XPurpose, XCount>>; day: { on: string } & Record<XPurpose, number>; limit_usd?: number }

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
const dollarsOf = (count: XCount) => count.posts * X_POST_USD + count.users * X_USER_USD;

export class XUsage {
  /** What X has charged for today, people as `u<id>`, so that reading it again isn't counted. */
  private readonly charged = new Set<string>();
  private chargedOn = '';
  private readonly path: string;
  private readonly now: () => number;

  constructor(private readonly opts: { path?: string; now?: () => number; dayPosts?: number } = {}) {
    this.path = opts.path ?? gbrainPath('connectors', 'x-usage.json');
    this.now = opts.now ?? Date.now;
  }

  report(): XUsageReport { return this.reportOf(this.load()); }

  /** The owner's limit for a month, for everything that reads with the key. Null takes it away. */
  setLimit(dollars: number | null): void {
    this.write(file => { if (dollars === null) delete file.limit_usd; else file.limit_usd = dollars; });
  }

  /**
   * How many posts may be asked for now, at most `want`. Throws when fewer than `least` are left: X has no smaller request.
   * A person counts as two posts.
   */
  allowed(purpose: XPurpose, want: number, least: number): number {
    const file = this.load();
    const now = this.now();
    if (file.day.on === dayOf(now) && file.day[purpose] >= (this.opts.dayPosts ?? DAY_POSTS)) {
      throw new CollectorStoppedError({ reason: 'run_limit', retryAt: dayEnd(now), message: `x: ${file.day[purpose]} new posts were read today, far more than usual, so ${purpose === 'search' ? 'searching' : 'collecting'} goes on tomorrow` });
    }
    const limit = file.limit_usd ?? null;
    if (limit === null) return want;
    const left = Math.floor((limit * (purpose === 'search' ? SEARCH_SHARE : 1) - this.reportOf(file).dollars) / X_POST_USD + 1e-6);
    if (left >= least) return Math.min(want, left);
    throw new CollectorStoppedError({ reason: 'run_limit', retryAt: monthEnd(now), message: purpose === 'search'
      ? `x: searching has used its part of this month's limit of $${limit}; the rest is kept for collecting`
      : `x: this month's limit of $${limit} is reached; collecting goes on next month` });
  }

  request(purpose: XPurpose): void { this.change(purpose, count => { count.requests++; }); }

  /** Counts posts X handed out, each once a day. */
  read(purpose: XPurpose, ids: readonly string[]): void {
    const fresh = this.charge(ids);
    if (fresh) this.change(purpose, (count, file) => { count.posts += fresh; file.day[purpose] += fresh; });
  }

  readUsers(purpose: XPurpose, ids: readonly string[]): void {
    const fresh = this.charge(ids.map(id => `u${id}`));
    if (fresh) this.change(purpose, count => { count.users += fresh; });
  }

  private charge(ids: readonly string[]): number {
    this.startDay();
    const before = this.charged.size;
    for (const id of ids) this.charged.add(id);
    return this.charged.size - before;
  }

  /** Which of `ids` are charged for today, for the next run. */
  chargedToday(ids: Iterable<string>): { on: string; ids: string[] } {
    this.startDay();
    return { on: this.chargedOn, ids: [...ids].filter(id => this.charged.has(id)) };
  }

  rememberCharged(from: { on: string; ids: readonly string[] } | undefined): void {
    this.startDay();
    if (from?.on === this.chargedOn) for (const id of from.ids) this.charged.add(id);
  }

  private startDay(): void {
    const today = dayOf(this.now());
    if (today !== this.chargedOn) this.charged.clear();
    this.chargedOn = today;
  }

  private reportOf(file: UsageFile): XUsageReport {
    const month = monthOf(this.now());
    const { collect, search } = file.months[month] ?? { collect: nothing(), search: nothing() };
    const dollars = Math.round((dollarsOf(collect) + dollarsOf(search)) * 1000) / 1000;
    const limit = file.limit_usd ?? null;
    return { month, collect, search, dollars, limit,
      state: limit === null || dollars < limit * WARN_SHARE ? 'ok' : dollars < limit * SEARCH_SHARE ? 'near' : dollars < limit ? 'search_stopped' : 'stopped' };
  }

  private load(): UsageFile {
    if (!existsSync(this.path)) return { months: {}, day: { on: '', collect: 0, search: 0 } };
    try { return JSON.parse(readFileSync(this.path, 'utf8')) as UsageFile; } catch {
      throw new Error(`x: the count of what was read (${this.path}) can't be read; move the file away to start a new count`);
    }
  }

  private change(purpose: XPurpose, by: (count: XCount, file: UsageFile) => void): void {
    this.write(file => by((file.months[monthOf(this.now())] ??= { collect: nothing(), search: nothing() })[purpose], file));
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
