/**
 * Who used which key of `gbrain serve --http` on the opt-in rust-next engine, when and from where. It is the machine's own record and no part of the brain: a private SQLite file beside the server's other
 * files, in no backup. The owner reads it with the calls that read `mcp_request_log` on PostgreSQL and PGLite (mountRequestLogApi), and both keep it for the same time.
 */
import { Database } from 'bun:sqlite';
import type { Express } from 'express';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { mkdirPrivate } from '../../core/atomic-write.ts';
import { loadConfigFileOnly, type GBrainConfig } from '../../core/config.ts';
import { MAX_KEYS_OF_A_NAME, MAX_REQUEST_ADDRESSES, type RequestAddress, type RequestLogFilter, type RequestLogReads } from '../../core/engine-sql/request-log.ts';
import { MCP_LOG_PRUNE_TICK_MS, parseMcpLogRetentionDays } from '../../core/mcp-request-log-retention.ts';
import { REFUSED_CALL } from '../../core/mcp-usage.ts';
import { opError } from '../../core/ops/contract.ts';
import type { RequestCaller } from '../../core/request-caller.ts';
import { REQUEST_LOG_DAYS, givenSettings } from '../../core/rust-next/search-settings.ts';
import { ADMIN_TOKEN_SHAPE, serveDir } from '../../core/serve-service.ts';
import type { ListedSource } from '../../core/source-state.ts';
import { isNewRefusal } from '../../mcp/request-log.ts';
import { assertPrivateFile, createPrivateFile } from '../../relay/store-sqlite-open.ts';

/** `token`: which key, by the start of its SHA-256. A name can come back with another key. */
export interface Call { key: string; token: string; operation: string; ms: number; /** What went wrong, if anything did. */ error?: string; status?: string }

const TABLES = `
  CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, token_name TEXT NOT NULL, operation TEXT NOT NULL, latency_ms INTEGER NOT NULL, status TEXT NOT NULL, error_message TEXT,
    client_address TEXT, client_address_kind TEXT, client_app TEXT, token_id TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS calls_of_a_key ON calls (token_name, created_at);
  CREATE INDEX IF NOT EXISTS calls_of_a_token ON calls (token_id, created_at);
  CREATE INDEX IF NOT EXISTS calls_by_time ON calls (created_at);
  CREATE TABLE IF NOT EXISTS pruned (one INTEGER PRIMARY KEY CHECK (one = 1), through TEXT NOT NULL);`;
const PRUNE_BATCH = 10_000;
const APPS = [1, 2, 3, 4, 5];

/** Nothing is deleted while config.json can't be read, or once the brain is back on its old engine, which has the setting then: it may say that everything is kept. */
const daysKept = (config: GBrainConfig | null): number | null => {
  if (!config || (config.engine as string | undefined) !== 'rust-next') return null;
  const given = givenSettings(config)[REQUEST_LOG_DAYS];
  return parseMcpLogRetentionDays(given == null ? undefined : String(given));
};

export class RequestLog implements RequestLogReads {
  private readonly db: Database;

  constructor(path = join(serveDir(), 'request-log.sqlite'), private readonly config: () => GBrainConfig | null = loadConfigFileOnly) {
    mkdirPrivate(dirname(path));
    createPrivateFile(path);
    assertPrivateFile(path, 'the request log');
    this.db = new Database(path, { readwrite: true, create: false, strict: true });
    try {
      // A call waits no longer than this for another program that holds the file. Its row is lost then, not its answer.
      for (const first of ['PRAGMA busy_timeout = 50', 'PRAGMA journal_mode = WAL', 'PRAGMA synchronous = NORMAL', TABLES]) this.db.run(first);
    } catch (e) { this.db.close(); throw e; }
  }

  add({ key, token, operation, ms, error, status = error === undefined ? 'success' : 'error' }: Call, from: RequestCaller, at = new Date()): void {
    this.db.query('INSERT INTO calls (token_name, operation, latency_ms, status, error_message, client_address, client_address_kind, client_app, token_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(key, operation, ms, status, error ?? null, from.address, from.kind, from.app, token, at.toISOString());
  }

  /** A try with a key that opens nothing. It is written down if the log knows the key from when it did. */
  addRefused(token: string, from: RequestCaller): void {
    const was = this.db.query<{ token_name: string }, [string]>('SELECT token_name FROM calls WHERE token_id = ? ORDER BY created_at DESC LIMIT 1').get(token);
    if (was && isNewRefusal(token, from.address)) this.add({ key: was.token_name, token, operation: REFUSED_CALL, ms: 0, status: 'auth_failed', error: 'This key was revoked.' }, from);
  }

  /** Deletes what is older than the owner wants it kept. */
  async prune(now = Date.now()): Promise<void> {
    const days = daysKept(this.config());
    if (days === null) return;
    const before = new Date(now - days * 86_400_000).toISOString();
    const batch = this.db.transaction(() => {
      const last = this.db.query<{ at: string | null }, [string, number]>('SELECT max(created_at) AS at FROM (SELECT created_at FROM calls WHERE created_at < ? ORDER BY created_at LIMIT ?)').get(before, PRUNE_BATCH)?.at;
      if (last == null) return false;
      this.db.query('DELETE FROM calls WHERE created_at <= ?').run(last);
      this.db.query('INSERT INTO pruned VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET through = max(through, excluded.through)').run(last);
      return true;
    });
    while (batch.immediate()) await Bun.sleep(0);
  }

  async kept() {
    return { retention_days: daysKept(this.config()), pruned_before: this.db.query<{ through: string }, []>('SELECT through FROM pruned').get()?.through ?? null };
  }

  async page({ agent, operation, status, address, tokenId }: RequestLogFilter, limit: number, offset: number) {
    const wanted = Object.entries({ token_name: agent, operation, status, client_address: address, token_id: tokenId }).filter((e): e is [string, string | null] => e[1] !== undefined);
    const where = ['1', ...wanted.map(([column]) => `${column} IS ?`)].join(' AND '), values = wanted.map(([, value]) => value);
    return {
      rows: this.db.query<Record<string, unknown>, (string | number | null)[]>(`SELECT id, token_name, token_name AS agent_name, operation, latency_ms, status, NULL AS params, error_message, created_at, client_address,
        coalesce(client_address_kind, 'not_recorded') AS client_address_kind, client_app, token_id FROM calls WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...values, limit, offset),
      total: this.db.query<{ n: number }, (string | null)[]>(`SELECT count(*) AS n FROM calls WHERE ${where}`).get(...values)!.n,
    };
  }

  async addresses(agent: string, tokenId: string | null = null) {
    const rows = this.db.query<Omit<RequestAddress, 'client_apps'> & { total: number } & Record<`app${number}`, string | null>, [string, string | null, number]>(`
      WITH by_app AS (
        SELECT client_address, client_app, max(client_address_kind) AS kind, min(created_at) AS first_seen, max(created_at) AS last_seen, max(id) AS last_id, count(*) AS calls, sum(status <> 'success') AS failed_calls,
               row_number() OVER (PARTITION BY client_address ORDER BY client_app IS NULL, max(created_at) DESC, max(id) DESC) AS place
          FROM calls WHERE token_name = ?1 AND (?2 IS NULL OR token_id = ?2) GROUP BY client_address, client_app
      )
      SELECT client_address, coalesce(max(kind), 'not_recorded') AS client_address_kind, min(first_seen) AS first_seen, max(last_seen) AS last_seen, sum(calls) AS calls, sum(failed_calls) AS failed_calls,
             count(*) OVER () AS total, ${APPS.map(n => `max(CASE WHEN place = ${n} THEN client_app END) AS app${n}`).join(', ')}
        FROM by_app GROUP BY client_address ORDER BY max(last_seen) DESC, max(last_id) DESC LIMIT ?3`).all(agent, tokenId, MAX_REQUEST_ADDRESSES);
    return {
      addresses: rows.map(({ client_address, client_address_kind, first_seen, last_seen, calls, failed_calls, ...row }) => ({
        client_address, client_address_kind, first_seen, last_seen, calls, failed_calls, client_apps: APPS.map(n => row[`app${n}`]).filter((app): app is string => app != null),
      })),
      total: rows[0]?.total ?? 0,
      token_ids: this.db.query<{ token_id: string }, [string, string | null, number]>('SELECT token_id FROM calls WHERE token_name = ?1 AND (?2 IS NULL OR token_id = ?2) GROUP BY token_id ORDER BY max(created_at) DESC, max(id) DESC LIMIT ?3')
        .all(agent, tokenId, MAX_KEYS_OF_A_NAME).map(key => key.token_id),
    };
  }
}

const say = (line: string) => { process.stderr.write(`[gbrain serve] ${line}\n`); };

/** The log of a running server, kept as short as the owner wants it. A log that can't be written stops no call: the server says so once. */
export function keepRequestLog(): { add: (call: Call, from: RequestCaller) => void; addRefused: (token: string, from: RequestCaller) => void; reads: RequestLogReads } {
  let log: RequestLog | undefined, isSilent = false;
  const failed = (e: unknown) => { if (!isSilent) say(`Who uses which key can't be written down: ${(e as Error).message}`); isSilent = true; };
  const open = () => (log ??= new RequestLog());
  const prune = async () => { try { await open().prune(); } catch (e) { failed(e); } };
  void prune();
  setInterval(prune, MCP_LOG_PRUNE_TICK_MS).unref();
  return {
    add: (call, from) => { try { open().add(call, from); } catch (e) { failed(e); } },
    addRefused: (token, from) => { try { open().addRefused(token, from); } catch (e) { failed(e); } },
    reads: { page: async (...asked) => open().page(...asked), addresses: async (...asked) => open().addresses(...asked), kept: async () => open().kept() },
  };
}

/** The owner's sign-in and his reads, of the log and of the list of sources, if he set a credential for it as on the other engines. Without one nobody can sign in. */
export async function mountOwner(app: Express, port: number, reads: RequestLogReads, sources: () => Promise<ListedSource[]>): Promise<void> {
  const credential = process.env.GBRAIN_ADMIN_BOOTSTRAP_TOKEN?.trim();
  if (!credential) return;
  if (!ADMIN_TOKEN_SHAPE.test(credential)) throw opError('config_error', 'GBRAIN_ADMIN_BOOTSTRAP_TOKEN has to have at least 32 characters, and only letters, digits, _ and -.', 'Make one with: openssl rand -hex 32');
  const [{ default: cookieParser }, { SavedAdminSessions }, { createAdminLimiters }, { createRequireAdmin, mountAdminLogin, mountRequestLogApi, mountSourcesApi }] = await Promise.all([
    import('cookie-parser'), import('../../commands/serve-http-admin-sessions.ts'), import('../../commands/serve-http-admin-limits.ts'), import('../../commands/serve-http-admin-api.ts'),
  ]);
  const bootstrapHash = createHash('sha256').update(credential).digest('hex');
  const adminSessions = new SavedAdminSessions({ port, ownerCredential: bootstrapHash });
  app.use('/admin', cookieParser(), adminSessions.readOwnCookie, (_req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' }); next(); });
  mountAdminLogin(app, { adminLimits: createAdminLimiters(), bootstrapHash, adminSessions, adminCookie: (req, maxAge) => ({ httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge, path: '/admin' }) });
  const requireAdmin = createRequireAdmin(adminSessions);
  mountRequestLogApi(app, requireAdmin, reads);
  mountSourcesApi(app, requireAdmin, sources);
}
