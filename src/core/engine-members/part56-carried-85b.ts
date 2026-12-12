/** Part 5/6 members the 8.5 wake, token and job callers call, carried from the part 5/6 donor, declared here so 8.5 stands on its own. */
import type * as JobsWake from '../engine-sql/jobs-wake.ts';
import type { ActiveAccessTokenRow } from '../engine-sql/access-tokens.ts';
import type { JobRow } from '../engine-sql/jobs.ts';

export interface Part56Carried85bMembers {
  /** Register a cron name (`gbrain wakeshift cron add`); a name already registered stays. */
  addWakeCron(name: string): Promise<void>;
  /** Every Wakeshift watch counted by state and last error (`gbrain wakeshift status`), in byte order with a NULL error last. */
  countWakeWatches(): Promise<Array<{ state: string; last_error: string | null; n: number }>>;
  /** The tokens not yet revoked whose id or name is `target`, by id (names are not unique, so there may be several). */
  findActiveAccessTokens(target: string): Promise<ActiveAccessTokenRow[]>;
  /** One minion job row by id, or null. */
  getJob(id: number): Promise<JobRow | null>;
  /** Whether a cron name is registered. */
  hasWakeCron(name: string): Promise<boolean>;
  /** The registered crons by name (byte order) with each one's last reported run. */
  listWakeCrons(): Promise<JobsWake.WakeCronRow[]>;
  /** Record one cron run, drop that cron's runs older than 30 days, and say whether the name is registered. */
  recordWakeCronRun(run: { name: string; status: string; finishedAt: string | null }): Promise<{ registered: boolean }>;
  /** Unregister a cron name and end the open watches on it; the watches that ended. */
  removeWakeCron(name: string): Promise<JobsWake.EndedWakeWatch[]>;
  /** Set or clear one token's read floor by row id. A tier outside the six is a constraint error (23514). */
  setAccessTokenMinTrust(id: string, tier: string | null): Promise<void>;
}
