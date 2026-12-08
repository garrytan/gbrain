/**
 * Server-side observation of the shadow seed's Postgres transactions for the e2e piece-cap tests
 * (test/e2e/shadow-seed-pieces.test.ts, shadow-seed-pg17.test.ts): a sampler that watches chosen backends from its own
 * connection, and a one-shot check of whether a backend still holds a transaction.
 */
import postgres from '#postgres';

export const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** Watches the backends in `watch` of database `db` from its own direct connection every ~100 ms. */
export class Sampler {
  readonly watch = new Set<number>();
  readonly idleTooLong: string[] = [];
  readonly seen = new Set<number>();
  maxAgeMs = 0;
  private stopped = false;
  private loop: Promise<void>;
  private constructor(private readonly sql: ReturnType<typeof postgres>, private readonly db: string) { this.loop = this.run(); }
  static start(url: string, db: string): Sampler { return new Sampler(postgres(url, { max: 1, prepare: false }), db); }
  private async run(): Promise<void> {
    while (!this.stopped) {
      try {
        const rows = await this.sql<Array<{ pid: number; state: string; age: number; idle_ms: number }>>`
          SELECT pid, state, (extract(epoch FROM now() - xact_start) * 1000)::float8 AS age, (extract(epoch FROM now() - state_change) * 1000)::float8 AS idle_ms
          FROM pg_stat_activity WHERE datname = ${this.db} AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`;
        for (const r of rows) {
          if (!this.watch.has(r.pid)) continue;
          this.seen.add(r.pid);
          this.maxAgeMs = Math.max(this.maxAgeMs, r.age);
          // A gap of milliseconds between two statements of one transaction is not a hold; 300 ms of nothing is.
          if (r.state.startsWith('idle in transaction') && r.idle_ms > 300) this.idleTooLong.push(`pid ${r.pid} ${r.state} for ${Math.round(r.idle_ms)} ms`);
        }
      } catch { /* the database may be dropped under it at teardown */ }
      await sleep(100);
    }
  }
  async stop(): Promise<void> { this.stopped = true; await this.loop; await this.sql.end({ timeout: 2 }); }
}

/** Whether backend `pid` still shows an open transaction, asked on a connection of its own to `adminUrl`. */
export async function backendHoldsTransaction(adminUrl: string, pid: number): Promise<boolean> {
  const admin = postgres(adminUrl, { max: 1, prepare: false });
  try { return (await admin`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid} AND xact_start IS NOT NULL`).length > 0; } finally { await admin.end({ timeout: 2 }); }
}
