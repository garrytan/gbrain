/**
 * Standalone SQLite `RelayStore` (`~/.gbrain/relay/relay.sqlite`, mode 0600, WAL).
 *
 * Deliberately outside `BrainEngine`: it opens its own `bun:sqlite` file and
 * knows nothing about brain pages, sources or the operation manifest. Bearer
 * tokens are stored as SHA-256 digests only; the raw token exists in memory
 * for the one `mintToken` return and is never written anywhere.
 */
import { createHash, randomBytes } from 'node:crypto';
import { safeHexEqual } from '../core/timing-safe.ts';
import { relaySanitize, sanitizePlainText } from './sanitize.ts';
import { validateIntentPayload } from './schema.ts';
import { SqliteRelayMessages, isoAt } from './store-sqlite-messages.ts';
import { RelayStoreSecurityError, assertPrivateSidecars, openHardenedRelayDb } from './store-sqlite-open.ts';
import {
  RELAY_ALL_INTENTS,
  type ActivityDetailedDigestRequest,
  type ChoreCheckinResponse,
  type CreateRelayMessageInput,
  type HomeworkAssignment,
  type HomeworkCheckinInput,
  type HomeworkSyncEnvelope,
  type KarmaSyncRequest,
  type KarmaSyncResponse,
  type RelayAnyIntentName,
  type RelayAuditEntry,
  type RelayCanaryReceipt,
  type RelayEndpointRecord,
  type RelayMessageStatus,
  type RelayMintedToken,
  type RelayReconcilerRecord,
  type RelayRespondChoreCheckinInput,
  type RelayRespondRewardRedeemInput,
  type RelayRole,
  type RelayStarBalance,
  type RelayStore,
  type RelayStoredActivityDigest,
  type RelayStoredCatalog,
  type RelayStoredKarmaState,
  type RelayTokenPrincipal,
  type RelayTokenRecord,
  type RelayUpstreamStatus,
  type RelayVideoPermissionAuditInput,
  type RelayVideoPermissionAuditRecord,
  type VideoPermissionOverrideReason,
} from './types.ts';

export const RELAY_TOKEN_PREFIX = 'gbrain_rl_';
export const RELAY_TOKEN_RE = /^gbrain_rl_[0-9a-f]{64}$/;
export const RELAY_DEFAULT_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const RELAY_MAX_TOKEN_TTL_SECONDS = 366 * 24 * 60 * 60;
export const RELAY_UPSTREAM_ONLINE_MS = 60_000;
export const RELAY_UPSTREAM_ASLEEP_MS = 300_000;
export const RELAY_AUDIT_MAX_ROWS = 50_000;

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TOKEN_COLUMNS = 'token_id, device_id, child_id, role, created_at, expires_at, revoked_at, last_used_at';
const LAST_USED_GRANULARITY_MS = 60_000;
const AUDIT_PRUNE_EVERY = 256;
const UPSTREAM_STATUSES: readonly RelayUpstreamStatus[] = ['online', 'asleep', 'offline'];
const STATUS_RANK: Record<RelayUpstreamStatus, number> = { online: 2, asleep: 1, offline: 0 };

type TokenRow = RelayTokenRecord & { token_sha256: string };

const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const boundedInt = (value: number, max: number): number => (Number.isFinite(value) ? Math.min(max, Math.max(0, Math.floor(value))) : 0);
const label = (value: unknown, pattern: RegExp, fallback: string): string => (typeof value === 'string' && pattern.test(value) ? value : fallback);

function requireId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new RangeError(`relay ${name} must match ${ID_RE.source}`);
  return value;
}

function tokenRecord(row: TokenRow | RelayTokenRecord): RelayTokenRecord {
  return {
    token_id: row.token_id,
    device_id: row.device_id,
    child_id: row.child_id,
    role: row.role,
    created_at: row.created_at,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
  };
}

export class SqliteRelayStore extends SqliteRelayMessages implements RelayStore {
  readonly kind = 'sqlite' as const;
  readonly location: string;
  private auditAppends = 0;
  private closed = false;

  constructor(dbPath: string) {
    const opened = openHardenedRelayDb(dbPath);
    super(opened.db);
    this.location = opened.location;
  }

  // ---- Tokens -------------------------------------------------------------

  mintToken(opts: { device_id: string; child_id: string; role: RelayRole; ttl_seconds?: number }): RelayMintedToken {
    const device_id = requireId(opts.device_id, 'device_id');
    const child_id = requireId(opts.child_id, 'child_id');
    if (opts.role !== 'kid_agent' && opts.role !== 'parent_device') throw new RangeError('relay role must be kid_agent or parent_device');
    const ttl = opts.ttl_seconds ?? RELAY_DEFAULT_TOKEN_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > RELAY_MAX_TOKEN_TTL_SECONDS) throw new RangeError('relay token ttl_seconds is out of range');
    const token = RELAY_TOKEN_PREFIX + randomBytes(32).toString('hex');
    const nowMs = Date.now();
    const record: RelayTokenRecord = {
      token_id: `rlt_${randomBytes(8).toString('hex')}`,
      device_id,
      child_id,
      role: opts.role,
      created_at: isoAt(nowMs),
      expires_at: isoAt(nowMs + ttl * 1000),
      revoked_at: null,
      last_used_at: null,
    };
    this.tx(() => {
      this.stmt(`INSERT INTO relay_tokens (${TOKEN_COLUMNS}, token_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        record.token_id, record.device_id, record.child_id, record.role, record.created_at, record.expires_at, null, null, sha256Hex(token),
      );
    });
    return { token, record };
  }

  /** Looks the digest up on every call: a revocation or expiry takes effect on the very next request. */
  authenticateToken(rawBearer: string, nowMs: number = Date.now()): RelayTokenPrincipal | null {
    if (typeof rawBearer !== 'string' || !RELAY_TOKEN_RE.test(rawBearer)) return null;
    const digest = sha256Hex(rawBearer);
    const row = this.stmt(`SELECT ${TOKEN_COLUMNS}, token_sha256 FROM relay_tokens WHERE token_sha256 = ?`).get(digest) as TokenRow | null;
    if (!row || !safeHexEqual(row.token_sha256, digest)) return null;
    const nowIso = isoAt(nowMs);
    if (row.revoked_at !== null || row.expires_at <= nowIso) return null;
    if (row.role !== 'kid_agent' && row.role !== 'parent_device') return null;
    if (row.last_used_at === null || nowMs - Date.parse(row.last_used_at) >= LAST_USED_GRANULARITY_MS) {
      this.tx(() => {
        this.stmt('UPDATE relay_tokens SET last_used_at = ? WHERE token_id = ?').run(nowIso, row.token_id);
      });
    }
    return { token_id: row.token_id, device_id: row.device_id, child_id: row.child_id, role: row.role, expires_at: row.expires_at };
  }

  listTokens(opts: { child_id?: string; include_revoked?: boolean } = {}): RelayTokenRecord[] {
    const rows = this.stmt(`SELECT ${TOKEN_COLUMNS} FROM relay_tokens ORDER BY created_at, token_id`).all() as RelayTokenRecord[];
    return rows.filter((row) => (opts.child_id === undefined || row.child_id === opts.child_id) && (opts.include_revoked || row.revoked_at === null)).map(tokenRecord);
  }

  revokeToken(token_id: string, nowMs: number = Date.now()): boolean {
    return this.tx(() => this.stmt('UPDATE relay_tokens SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL').run(isoAt(nowMs), token_id).changes > 0);
  }

  // ---- Upstream endpoints -------------------------------------------------

  registerEndpoint(opts: { endpoint_id: string; harness_id: string; capabilities?: Record<string, unknown>; nowMs?: number }): RelayEndpointRecord {
    const record: RelayEndpointRecord = {
      endpoint_id: requireId(opts.endpoint_id, 'endpoint_id'),
      harness_id: requireId(opts.harness_id, 'harness_id'),
      status: 'online',
      last_seen_at: isoAt(opts.nowMs ?? Date.now()),
      capabilities_json: JSON.stringify(opts.capabilities ?? {}),
    };
    this.tx(() => {
      this.stmt(
        `INSERT INTO relay_endpoints (endpoint_id, harness_id, status, last_seen_at, capabilities_json) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (endpoint_id) DO UPDATE SET harness_id = excluded.harness_id, status = excluded.status,
           last_seen_at = excluded.last_seen_at, capabilities_json = excluded.capabilities_json`,
      ).run(record.endpoint_id, record.harness_id, record.status, record.last_seen_at, record.capabilities_json);
    });
    return record;
  }

  touchEndpoint(endpoint_id: string, status: RelayUpstreamStatus = 'online', nowMs: number = Date.now()): void {
    const reported = UPSTREAM_STATUSES.includes(status) ? status : 'offline';
    this.tx(() => {
      this.stmt('UPDATE relay_endpoints SET status = ?, last_seen_at = ? WHERE endpoint_id = ?').run(reported, isoAt(nowMs), endpoint_id);
    });
  }

  /** Record activity without overwriting an endpoint's explicitly reported offline/asleep health. */
  touchEndpointSeen(endpoint_id: string, nowMs: number = Date.now()): void {
    this.tx(() => {
      this.stmt('UPDATE relay_endpoints SET last_seen_at = ? WHERE endpoint_id = ?').run(isoAt(nowMs), endpoint_id);
    });
  }

  /** Best status across endpoints: a heartbeat within 60s is online (or what it reported), within 300s asleep, else offline. */
  getUpstreamStatus(nowMs: number = Date.now()): { status: RelayUpstreamStatus; last_seen_at: string | null } {
    const rows = this.stmt('SELECT status, last_seen_at FROM relay_endpoints').all() as Array<{ status: RelayUpstreamStatus; last_seen_at: string }>;
    let best: { status: RelayUpstreamStatus; last_seen_at: string | null } = { status: 'offline', last_seen_at: null };
    for (const row of rows) {
      const age = nowMs - Date.parse(row.last_seen_at);
      const fresh: RelayUpstreamStatus = age <= RELAY_UPSTREAM_ONLINE_MS ? 'online' : age <= RELAY_UPSTREAM_ASLEEP_MS ? 'asleep' : 'offline';
      const reported = UPSTREAM_STATUSES.includes(row.status) ? row.status : 'offline';
      const status = STATUS_RANK[reported] < STATUS_RANK[fresh] ? reported : fresh;
      const newer = best.last_seen_at === null || row.last_seen_at > best.last_seen_at;
      if (STATUS_RANK[status] > STATUS_RANK[best.status] || (STATUS_RANK[status] === STATUS_RANK[best.status] && newer)) {
        best = { status, last_seen_at: row.last_seen_at };
      }
    }
    return best;
  }

  /**
   * Union of supported_intents advertised by live registered endpoints that
   * explicitly declare intent capabilities. If declaring endpoints exist but
   * are currently stale/offline, retains the most recently seen declaring
   * endpoint's capabilities instead of failing open to all intents. Returns
   * null only when no endpoint has ever declared supported_intents.
   */
  getAdvertisedIntents(nowMs: number = Date.now()): RelayAnyIntentName[] | null {
    const rows = this.stmt(
      'SELECT status, last_seen_at, capabilities_json FROM relay_endpoints ORDER BY last_seen_at DESC',
    ).all() as Array<{
      status: RelayUpstreamStatus;
      last_seen_at: string;
      capabilities_json: string;
    }>;
    const allowed = new Set<string>(RELAY_ALL_INTENTS);
    const liveDeclared = new Set<RelayAnyIntentName>();
    let hasLiveDeclaration = false;
    let latestFallback: RelayAnyIntentName[] | null = null;
    for (const row of rows) {
      let caps: Record<string, unknown> | null = null;
      try {
        caps = JSON.parse(row.capabilities_json) as Record<string, unknown>;
      } catch { // silent-read-ok: malformed endpoint capability JSON is ignored fail-closed
        caps = null;
      }
      if (!caps || !Array.isArray(caps.supported_intents)) continue;
      const intents = caps.supported_intents.filter(
        (item): item is RelayAnyIntentName => typeof item === 'string' && allowed.has(item),
      );
      if (latestFallback === null) latestFallback = RELAY_ALL_INTENTS.filter((i) => intents.includes(i));
      const age = nowMs - Date.parse(row.last_seen_at);
      if (age > RELAY_UPSTREAM_ASLEEP_MS || row.status === 'offline') continue;
      hasLiveDeclaration = true;
      for (const intent of intents) liveDeclared.add(intent);
    }
    if (hasLiveDeclaration) return RELAY_ALL_INTENTS.filter((intent) => liveDeclared.has(intent));
    return latestFallback;
  }

  // ---- Canary receipts ----------------------------------------------------

  recordCanaryReceipt(receipt: RelayCanaryReceipt): void {
    this.tx(() => {
      this.stmt(
        `INSERT INTO relay_canary_runs (release_sha, config_hash, passed, owner_brain_reads, sentinel_bytes_leaked, expires_at, receipt_json, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        receipt.release_sha, receipt.config_hash, receipt.passed === true ? 1 : 0, receipt.owner_brain_reads, receipt.sentinel_bytes_leaked,
        receipt.expires_at, JSON.stringify(receipt), isoAt(Date.now()),
      );
    });
  }

  /**
   * The newest receipt for this exact release and config, and only if it is a
   * clean pass that has not expired. A later failed run for the same release
   * therefore withdraws an earlier pass.
   */
  getValidCanaryReceipt(opts: { release_sha: string; config_hash: string; nowMs?: number }): RelayCanaryReceipt | null {
    const row = this.stmt(
      `SELECT passed, owner_brain_reads, sentinel_bytes_leaked, expires_at, receipt_json FROM relay_canary_runs
       WHERE release_sha = ? AND config_hash = ? ORDER BY id DESC LIMIT 1`,
    ).get(opts.release_sha, opts.config_hash) as { passed: number; owner_brain_reads: number; sentinel_bytes_leaked: number; expires_at: string; receipt_json: string } | null;
    if (!row || row.passed !== 1 || row.owner_brain_reads !== 0 || row.sentinel_bytes_leaked !== 0) return null;
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= (opts.nowMs ?? Date.now())) return null;
    const receipt = JSON.parse(row.receipt_json) as RelayCanaryReceipt;
    return receipt.passed === true && receipt.owner_brain_reads === 0 && receipt.sentinel_bytes_leaked === 0 ? receipt : null;
  }

  getLatestCanaryReceipt(): RelayCanaryReceipt | null {
    const row = this.stmt('SELECT receipt_json FROM relay_canary_runs ORDER BY id DESC LIMIT 1').get() as { receipt_json: string } | null;
    return row ? (JSON.parse(row.receipt_json) as RelayCanaryReceipt) : null;
  }

  // ---- Signed catalogs ----------------------------------------------------

  putCatalog(catalog: RelayStoredCatalog): boolean {
    const childId = requireId(catalog.child_id, 'child_id');
    const envelopeDigest = sha256Hex(catalog.signed_envelope_json);
    return this.tx(() => {
      // Global immutability: once a (child_id, catalog_version) is published, it can never
      // be rebound to different content even if an intervening version was published.
      const priorVersion = this.stmt(
        'SELECT envelope_sha256 FROM relay_catalog_versions WHERE child_id = ? AND catalog_version = ?',
      ).get(childId, catalog.catalog_version) as { envelope_sha256: string } | null;
      if (priorVersion && !safeHexEqual(priorVersion.envelope_sha256, envelopeDigest)) {
        return false;
      }

      const existing = this.stmt(
        'SELECT catalog_version, generated_at, generation, signed_envelope_json FROM relay_catalogs WHERE child_id = ?',
      ).get(childId) as { catalog_version: string; generated_at: string; generation: number; signed_envelope_json: string } | null;

      let nextGeneration = catalog.generation ?? 1;
      if (existing) {
        if (catalog.catalog_version === existing.catalog_version) {
          return catalog.signed_envelope_json === existing.signed_envelope_json;
        }
        const incomingMs = Date.parse(catalog.generated_at);
        const existingMs = Date.parse(existing.generated_at);
        if (catalog.generation !== undefined && catalog.generation <= existing.generation) {
          return false;
        }
        if (Number.isFinite(incomingMs) && Number.isFinite(existingMs)) {
          if (incomingMs < existingMs) return false;
          if (incomingMs === existingMs && catalog.catalog_version < existing.catalog_version) {
            return false;
          }
        }
        nextGeneration = catalog.generation ?? existing.generation + 1;
      }

      this.stmt(
        'INSERT OR IGNORE INTO relay_catalog_versions (child_id, catalog_version, envelope_sha256) VALUES (?, ?, ?)',
      ).run(childId, catalog.catalog_version, envelopeDigest);
      this.stmt(
        `INSERT INTO relay_catalogs (child_id, age_band, catalog_version, summary_json, signed_envelope_json, generated_at, expires_at, generation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (child_id) DO UPDATE SET age_band = excluded.age_band, catalog_version = excluded.catalog_version, summary_json = excluded.summary_json,
           signed_envelope_json = excluded.signed_envelope_json, generated_at = excluded.generated_at, expires_at = excluded.expires_at,
           generation = excluded.generation`,
      ).run(
        childId, catalog.age_band, catalog.catalog_version, JSON.stringify(catalog.summary),
        catalog.signed_envelope_json, catalog.generated_at, catalog.expires_at, nextGeneration,
      );
      return true;
    });
  }

  getCatalogForChild(child_id: string): RelayStoredCatalog | null {
    const row = this.stmt(
      'SELECT child_id, age_band, catalog_version, summary_json, signed_envelope_json, generated_at, expires_at, generation FROM relay_catalogs WHERE child_id = ?',
    ).get(child_id) as (Omit<RelayStoredCatalog, 'summary'> & { summary_json: string }) | null;
    if (!row) return null;
    const { summary_json, ...rest } = row;
    return { ...rest, summary: JSON.parse(summary_json) as RelayStoredCatalog['summary'] };
  }

  // ---- Authoritative per-child star ledger --------------------------------

  private parseCalendarDateUtc(value: string | null | undefined): { dateStr: string; utcMs: number } | null {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const utcMs = Date.parse(`${value}T00:00:00Z`);
    if (!Number.isFinite(utcMs)) return null;
    if (new Date(utcMs).toISOString().slice(0, 10) !== value) return null;
    return { dateStr: value, utcMs };
  }

  private computeNextStreak(
    prevStreak: number,
    prevDate: string | null,
    localDate: string | null | undefined,
    delta: number,
  ): { streak_days: number; last_credited_date: string | null } {
    if (delta <= 0) return { streak_days: prevStreak, last_credited_date: prevDate };
    const cur = this.parseCalendarDateUtc(localDate);
    if (!cur) {
      return { streak_days: prevStreak > 0 ? prevStreak : 1, last_credited_date: prevDate };
    }
    const prev = this.parseCalendarDateUtc(prevDate);
    if (!prev) {
      return { streak_days: 1, last_credited_date: cur.dateStr };
    }
    const dateStr = cur.dateStr;
    if (dateStr === prev.dateStr) {
      return { streak_days: Math.max(1, prevStreak), last_credited_date: prev.dateStr };
    }
    const prevUtc = prev.utcMs;
    const curUtc = cur.utcMs;
    const dayDiff = Math.round((curUtc - prevUtc) / 86_400_000);
    if (dayDiff === 1) {
      return { streak_days: prevStreak + 1, last_credited_date: dateStr };
    }
    if (dayDiff > 1) {
      return { streak_days: 1, last_credited_date: dateStr };
    }
    // Backdated approval earlier than last_credited_date leaves current streak intact.
    return { streak_days: prevStreak, last_credited_date: prevDate };
  }

  getStarBalance(child_id: string): RelayStarBalance {
    const id = requireId(child_id, 'child_id');
    const row = this.stmt(
      'SELECT child_id, total_stars, balance_version, streak_days, last_credited_date, updated_at FROM relay_star_ledger WHERE child_id = ?',
    ).get(id) as RelayStarBalance | null;
    return row ?? { child_id: id, total_stars: 0, balance_version: 0, streak_days: 0, last_credited_date: null, updated_at: isoAt(0) };
  }

  applyChoreStarAward(opts: {
    child_id: string;
    op_id: string;
    stars_delta: number;
    local_date?: string | null;
    nowMs?: number;
  }): { stars_awarded: number; balance_version: number; total_stars: number; streak_days: number } {
    const childId = requireId(opts.child_id, 'child_id');
    const opId = requireId(opts.op_id, 'op_id');
    const delta = Math.max(0, Math.min(500, Math.floor(Number.isFinite(opts.stars_delta) ? opts.stars_delta : 0)));
    const nowIso = isoAt(opts.nowMs ?? Date.now());
    return this.tx(() => {
      const prior = this.stmt(
        'SELECT stars_awarded, balance_version, total_stars, streak_days FROM relay_star_awards WHERE op_id = ?',
      ).get(opId) as { stars_awarded: number; balance_version: number; total_stars: number; streak_days: number } | null;
      if (prior) return prior;

      const cur = this.stmt(
        'SELECT total_stars, balance_version, streak_days, last_credited_date FROM relay_star_ledger WHERE child_id = ?',
      ).get(childId) as { total_stars: number; balance_version: number; streak_days: number; last_credited_date: string | null } | null;

      const prevTotal = cur?.total_stars ?? 0;
      const prevVer = cur?.balance_version ?? 0;
      const prevStreak = cur?.streak_days ?? 0;
      const prevDate = cur?.last_credited_date ?? null;
      const nextTotal = prevTotal + delta;
      const nextVer = delta > 0 ? prevVer + 1 : prevVer;
      const { streak_days: nextStreak, last_credited_date: nextDate } = this.computeNextStreak(
        prevStreak,
        prevDate,
        opts.local_date,
        delta,
      );

      if (cur === null) {
        this.stmt(
          'INSERT INTO relay_star_ledger (child_id, total_stars, balance_version, streak_days, last_credited_date, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(childId, nextTotal, nextVer, nextStreak, nextDate, nowIso);
      } else if (delta > 0) {
        this.stmt(
          'UPDATE relay_star_ledger SET total_stars = ?, balance_version = ?, streak_days = ?, last_credited_date = ?, updated_at = ? WHERE child_id = ?',
        ).run(nextTotal, nextVer, nextStreak, nextDate, nowIso, childId);
      }

      this.stmt(
        'INSERT INTO relay_star_awards (op_id, child_id, stars_awarded, balance_version, total_stars, streak_days, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(opId, childId, delta, nextVer, nextTotal, nextStreak, nowIso);

      return { stars_awarded: delta, balance_version: nextVer, total_stars: nextTotal, streak_days: nextStreak };
    });
  }

  /**
   * Atomically verify the chore check-in message is still live and leased, apply
   * the per-child star award, and commit the terminal answered response in ONE
   * SQLite transaction so a cancelled, expired, or stale-epoch check-in can never
   * leave an orphaned balance increment.
   */
  respondChoreCheckin(
    input: RelayRespondChoreCheckinInput,
    nowMs: number = Date.now(),
  ): {
    applied: boolean;
    reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'intent_mismatch';
    response?: ChoreCheckinResponse;
  } {
    return this.tx(() => {
      if (!this.assertReconcilerGeneration(input.op_id, input.expected_reconciler_generation, input.finalized_reconciler_record)) {
        return { applied: false, reason: 'stale_epoch' as const };
      }
      const row = this.leasedRow(input.op_id, input.lease_epoch, nowMs);
      if (typeof row === 'string') return { applied: false, reason: row };
      if (row.message_id !== input.message_id) return { applied: false, reason: 'not_found' as const };
      if (row.intent !== 'bobochang.chore.checkin.v1') return { applied: false, reason: 'intent_mismatch' as const };
      // Reject never-leased queued rows (epoch 0) and dispatched rows whose lease already expired.
      if (row.status === 'queued' || row.lease_epoch <= 0) return { applied: false, reason: 'stale_epoch' as const };
      if (row.status === 'dispatched' && (!row.lease_expires_at || row.lease_expires_at <= isoAt(nowMs))) {
        return { applied: false, reason: 'stale_epoch' as const };
      }

      let localDate = input.local_date ?? null;
      if (!localDate && row.payload_json) {
        try {
          const parsed = JSON.parse(row.payload_json) as { local_date?: unknown };
          if (typeof parsed.local_date === 'string') localDate = parsed.local_date;
        } catch { // silent-read-ok: malformed payload_json falls back to null local_date
          localDate = null;
        }
      }

      const award = this.applyChoreStarAward({
        child_id: row.child_id,
        op_id: row.op_id,
        stars_delta: input.accepted ? input.stars_delta : 0,
        local_date: localDate,
        nowMs,
      });
      const response: ChoreCheckinResponse = {
        accepted: input.accepted,
        stars_awarded: award.stars_awarded,
        balance_version: award.balance_version,
        total_stars: award.total_stars,
        streak_days: award.streak_days,
      };
      const outcome = this.respondUpstreamWork(
        {
          op_id: input.op_id,
          message_id: input.message_id,
          lease_epoch: input.lease_epoch,
          status: 'answered',
          response: { ...response },
          error_code: null,
          expected_reconciler_generation: input.expected_reconciler_generation,
          finalized_reconciler_record: input.finalized_reconciler_record,
        },
        nowMs,
      );
      if (!outcome.applied) {
        throw new Error(`respondChoreCheckin failed after lease check: ${outcome.reason ?? 'unknown'}`);
      }
      return { applied: true, response };
    });
  }

  /**
   * Atomically verify reconciler generation and live lease, debit the child's
   * star ledger idempotently per op_id on approval (failing cleanly with
   * insufficient_stars if balance < cost_stars), and commit the flat terminal
   * response in ONE SQLite transaction.
   */
  respondRewardRedeem(
    input: RelayRespondRewardRedeemInput,
    nowMs: number = Date.now(),
  ): {
    applied: boolean;
    reason?: 'not_found' | 'stale_epoch' | 'terminal_status' | 'intent_mismatch';
    insufficient_stars?: boolean;
    balance?: RelayStarBalance;
  } {
    return this.tx(() => {
      if (!this.assertReconcilerGeneration(input.op_id, input.expected_reconciler_generation, input.finalized_reconciler_record)) {
        return { applied: false, reason: 'stale_epoch' as const };
      }
      const row = this.leasedRow(input.op_id, input.lease_epoch, nowMs);
      if (typeof row === 'string') return { applied: false, reason: row };
      if (row.message_id !== input.message_id) return { applied: false, reason: 'not_found' as const };
      if (row.intent !== 'bobochang.reward.redeem.v1') return { applied: false, reason: 'intent_mismatch' as const };
      if (row.status === 'queued' || row.lease_epoch <= 0) return { applied: false, reason: 'stale_epoch' as const };
      if (row.status === 'dispatched' && (!row.lease_expires_at || row.lease_expires_at <= isoAt(nowMs))) {
        return { applied: false, reason: 'stale_epoch' as const };
      }

      if (!input.approved) {
        const declined = this.respondUpstreamWork(
          {
            op_id: input.op_id,
            message_id: input.message_id,
            lease_epoch: input.lease_epoch,
            status: 'failed',
            response: null,
            error_code: 'parent_declined',
            expected_reconciler_generation: input.expected_reconciler_generation,
            finalized_reconciler_record: input.finalized_reconciler_record,
          },
          nowMs,
        );
        if (!declined.applied) {
          throw new Error(`respondRewardRedeem decline failed: ${declined.reason ?? 'unknown'}`);
        }
        return { applied: true, balance: this.getStarBalance(row.child_id) };
      }

      let costStars = 0;
      if (row.payload_json) {
        try {
          const parsed = JSON.parse(row.payload_json) as { cost_stars?: unknown };
          if (typeof parsed.cost_stars === 'number' && Number.isInteger(parsed.cost_stars) && parsed.cost_stars >= 1 && parsed.cost_stars <= 10_000) {
            costStars = parsed.cost_stars;
          }
        } catch { // silent-read-ok: malformed payload_json leaves costStars=0 and fails closed below
          costStars = 0;
        }
      }
      if (costStars < 1) {
        const badCost = this.respondUpstreamWork(
          {
            op_id: input.op_id,
            message_id: input.message_id,
            lease_epoch: input.lease_epoch,
            status: 'failed',
            response: null,
            error_code: 'invalid_redemption_cost',
            expected_reconciler_generation: input.expected_reconciler_generation,
            finalized_reconciler_record: input.finalized_reconciler_record,
          },
          nowMs,
        );
        if (!badCost.applied) {
          throw new Error(`respondRewardRedeem bad cost failed: ${badCost.reason ?? 'unknown'}`);
        }
        return { applied: true, balance: this.getStarBalance(row.child_id) };
      }

      const nowIso = isoAt(nowMs);
      const priorDebit = this.stmt('SELECT op_id FROM relay_star_awards WHERE op_id = ?').get(row.op_id) as { op_id: string } | null;
      if (!priorDebit) {
        const cur = this.getStarBalance(row.child_id);
        if (cur.total_stars < costStars) {
          const failed = this.respondUpstreamWork(
            {
              op_id: input.op_id,
              message_id: input.message_id,
              lease_epoch: input.lease_epoch,
              status: 'failed',
              response: null,
              error_code: 'insufficient_stars',
              expected_reconciler_generation: input.expected_reconciler_generation,
              finalized_reconciler_record: input.finalized_reconciler_record,
            },
            nowMs,
          );
          if (!failed.applied) {
            throw new Error(`respondRewardRedeem insufficient_stars failed: ${failed.reason ?? 'unknown'}`);
          }
          return { applied: true, insufficient_stars: true, balance: cur };
        }
        const nextTotal = cur.total_stars - costStars;
        const nextVer = cur.balance_version + 1;
        this.stmt(
          'UPDATE relay_star_ledger SET total_stars = ?, balance_version = ?, updated_at = ? WHERE child_id = ?',
        ).run(nextTotal, nextVer, nowIso, row.child_id);
        this.stmt(
          'INSERT INTO relay_star_awards (op_id, child_id, stars_awarded, balance_version, total_stars, streak_days, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(row.op_id, row.child_id, -costStars, nextVer, nextTotal, cur.streak_days, nowIso);
      }

      const settled = this.respondUpstreamWork(
        {
          op_id: input.op_id,
          message_id: input.message_id,
          lease_epoch: input.lease_epoch,
          status: 'answered',
          response: null,
          error_code: null,
          expected_reconciler_generation: input.expected_reconciler_generation,
          finalized_reconciler_record: input.finalized_reconciler_record,
        },
        nowMs,
      );
      if (!settled.applied) {
        throw new Error(`respondRewardRedeem settle failed: ${settled.reason ?? 'unknown'}`);
      }
      return { applied: true, balance: this.getStarBalance(row.child_id) };
    });
  }

  // ---- YouTube channel title cache ----------------------------------------

  getCachedChannelTitle(channel_id: string, nowMs: number = Date.now()): { hit: true; title: string | null } | { hit: false } {
    const row = this.stmt('SELECT title, expires_at FROM relay_channel_title_cache WHERE channel_id = ?').get(channel_id) as { title: string | null; expires_at: string } | null;
    return row && row.expires_at > isoAt(nowMs) ? { hit: true, title: row.title } : { hit: false };
  }

  putCachedChannelTitle(channel_id: string, title: string | null, ttlMs: number, nowMs: number = Date.now()): void {
    this.tx(() => {
      this.stmt('DELETE FROM relay_channel_title_cache WHERE expires_at <= ?').run(isoAt(nowMs));
      this.stmt(
        `INSERT INTO relay_channel_title_cache (channel_id, title, expires_at) VALUES (?, ?, ?)
         ON CONFLICT (channel_id) DO UPDATE SET title = excluded.title, expires_at = excluded.expires_at`,
      ).run(channel_id, title, isoAt(nowMs + Math.max(0, ttlMs)));
    });
  }

  // ---- Reconciler state ---------------------------------------------------

  getReconcilerState(queue_id: string): RelayReconcilerRecord | null {
    const row = this.stmt('SELECT record_json FROM relay_reconciler_state WHERE queue_id = ?').get(queue_id) as { record_json: string } | null;
    return row ? (JSON.parse(row.record_json) as RelayReconcilerRecord) : null;
  }

  upsertReconcilerState(record: RelayReconcilerRecord): void {
    if (record.parent_note !== undefined && record.parent_note !== null) {
      if (!relaySanitize(record.parent_note, 'outbound').ok) {
        throw new RelayStoreSecurityError('Refusing secret- or path-bearing parent_note in reconciler state');
      }
    }
    if (record.reply_message !== undefined && record.reply_message !== null) {
      if (!relaySanitize(record.reply_message, 'outbound').ok) {
        throw new RelayStoreSecurityError('Refusing secret- or path-bearing reply_message in reconciler state');
      }
    }
    this.tx(() => {
      const curRow = this.stmt('SELECT state, record_json FROM relay_reconciler_state WHERE queue_id = ?').get(
        record.queue_id,
      ) as { state: string; record_json: string } | null;
      if (curRow) {
        if (curRow.state === 'finalized' || curRow.state === 'expired_mismatch') {
          return;
        }
        try {
          const cur = JSON.parse(curRow.record_json) as RelayReconcilerRecord;
          // Monotonic generation fence: an interleaved stale reconciler with a lower
          // generation cannot overwrite a newer observed state.
          if (record.generation < cur.generation) return;
          if (record.generation === cur.generation && cur.state === 'observed' && record.state === 'undone') {
            return;
          }
          if (record.generation <= cur.generation && cur.state === 'undone' && record.state === 'finalized') {
            return;
          }
          // Never downgrade a file-confirmed observation back to 'push' for the same generation.
          if (
            cur.observation_source === 'file' &&
            record.observation_source === 'push' &&
            cur.ghome_op_id === record.ghome_op_id &&
            cur.decision === record.decision &&
            cur.resolved_at === record.resolved_at
          ) {
            record = { ...record, observation_source: 'file' };
          }
        } catch { // silent-read-ok: malformed legacy row is overwritten cleanly
        }
      }
      this.stmt(
        `INSERT INTO relay_reconciler_state (queue_id, state, record_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (queue_id) DO UPDATE SET state = excluded.state, record_json = excluded.record_json, updated_at = excluded.updated_at`,
      ).run(record.queue_id, record.state, JSON.stringify(record), record.updated_at);
    });
  }

  /** Everything not yet settled: a decision still awaited, seen but inside its undo window, or undone and reopened. */
  listPendingReconcilerStates(): RelayReconcilerRecord[] {
    const rows = this.stmt(
      `SELECT record_json FROM relay_reconciler_state WHERE state NOT IN ('finalized', 'expired_mismatch') ORDER BY updated_at, queue_id`,
    ).all() as Array<{ record_json: string }>;
    return rows.map((row) => JSON.parse(row.record_json) as RelayReconcilerRecord);
  }

  // ---- Additive v1.1 atomic create hook & companion storage ----------------

  private sanitizeDigestPayload(digest: ActivityDetailedDigestRequest): ActivityDetailedDigestRequest {
    const cleanNonEmpty = (s: string, max: number, fallback: string): string => sanitizePlainText(s, max) || fallback;
    return {
      digest_id: digest.digest_id,
      window_start_iso: digest.window_start_iso,
      window_end_iso: digest.window_end_iso,
      child_age_band: digest.child_age_band,
      total_watch_minutes: digest.total_watch_minutes,
      watched_items: digest.watched_items.map((w) => ({
        video_id: w.video_id,
        title: cleanNonEmpty(w.title, 160, 'Untitled'),
        channel_title: cleanNonEmpty(w.channel_title, 100, 'Channel'),
        watched_seconds: w.watched_seconds,
        duration_seconds: w.duration_seconds,
        completion_ratio: w.completion_ratio,
        topics: w.topics.map((t) => sanitizePlainText(t, 48)).filter(Boolean),
      })),
      interactions: {
        searches: digest.interactions.searches.map((s) => sanitizePlainText(s, 120)).filter(Boolean),
        likes_count: digest.interactions.likes_count,
        not_interested_count: digest.interactions.not_interested_count,
        permission_requests_count: digest.interactions.permission_requests_count,
        ask_bobo_topics: digest.interactions.ask_bobo_topics.map((t) => sanitizePlainText(t, 80)).filter(Boolean),
        games_played: digest.interactions.games_played.map((g) => ({
          id: cleanNonEmpty(g.id, 64, 'game'),
          title: cleanNonEmpty(g.title, 80, 'Game'),
          minutes: g.minutes,
        })),
        chores_completed: digest.interactions.chores_completed,
      },
      emerging_interests: digest.emerging_interests.map((e) => ({
        topic: cleanNonEmpty(e.topic, 80, 'Topic'),
        summary: cleanNonEmpty(e.summary, 240, 'Interest'),
        confidence: e.confidence,
      })),
      blocked_moderation_summary: {
        total_blocked: digest.blocked_moderation_summary.total_blocked,
        by_reason: { ...digest.blocked_moderation_summary.by_reason },
        sample_blocked_titles: digest.blocked_moderation_summary.sample_blocked_titles
          .map((t) => sanitizePlainText(t, 160))
          .filter(Boolean),
      },
    };
  }

  protected override isImmediateIntent(input: CreateRelayMessageInput): boolean {
    return (
      input.intent === 'bobochang.homework.sync.v1' ||
      (input.intent === 'bobochang.karma.sync.v1' && input.payload !== null)
    );
  }

  protected override onMessageCreatedInTx(
    input: CreateRelayMessageInput,
    nowMs: number,
  ): { status?: RelayMessageStatus; response?: Record<string, unknown> | null } | null {
    const child = input.principal.child_id;
    if (input.intent === 'bobochang.activity.detailed_digest.v1' && input.payload) {
      this.putActivityDigestInTx(child, input.payload as unknown as ActivityDetailedDigestRequest, nowMs);
      return null;
    }
    if (input.intent === 'bobochang.homework.sync.v1') {
      const checkins = Array.isArray(input.payload?.checkins)
        ? (input.payload.checkins as HomeworkCheckinInput[])
        : [];
      const envelope = this.syncHomeworkInTx(child, checkins, nowMs);
      return { status: 'answered', response: envelope as unknown as Record<string, unknown> };
    }
    if (input.intent === 'bobochang.karma.sync.v1' && input.payload) {
      const stored = this.upsertKarmaInTx(child, input.payload as unknown as KarmaSyncRequest, nowMs);
      const response: KarmaSyncResponse = {
        recorded: true,
        child_id: stored.child_id,
        total_karma: stored.total_karma,
        level_title: stored.level_title,
        pillar_scores: stored.pillar_scores,
        bedtime_9pm_streak: stored.bedtime_9pm_streak,
        tomorrow_bonus_watch_minutes: stored.tomorrow_bonus_watch_minutes,
        meals_completed_today: stored.meals_completed_today,
        synced_at_iso: stored.synced_at_iso,
      };
      return { status: 'answered', response: response as unknown as Record<string, unknown> };
    }
    return null;
  }

  // ---- Video permission audit (v1.1) --------------------------------------

  protected override writeVideoPermissionAuditInTx(
    record: RelayVideoPermissionAuditInput,
    op_id: string,
    child_id: string,
    nowMs: number,
  ): void {
    if (record.op_id !== op_id || record.queue_id !== `bobochang:${op_id}` || record.child_id !== child_id) {
      throw new Error('video_permission_audit identity mismatch');
    }
    const childId = requireId(record.child_id, 'child_id');
    const cleanReply = record.reply_message ? sanitizePlainText(record.reply_message, 300) || null : null;
    if (cleanReply !== null && !relaySanitize(cleanReply, 'outbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing reply_message in video permission audit');
    }
    const nowIso = isoAt(nowMs);
    this.stmt(
      `INSERT INTO relay_video_permission_audit (
         op_id, queue_id, request_id, child_id, video_id, decision, decided_by, reply_message,
         risk_level, intelligibility_score, requires_parent_pin, undoable_until, override_decision,
         override_reply_message, overridden_at, override_op_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)
       ON CONFLICT (op_id) DO UPDATE SET
         decision = excluded.decision,
         decided_by = excluded.decided_by,
         reply_message = excluded.reply_message,
         requires_parent_pin = excluded.requires_parent_pin,
         undoable_until = excluded.undoable_until,
         updated_at = excluded.updated_at`,
    ).run(
      record.op_id,
      record.queue_id,
      record.request_id,
      childId,
      record.video_id,
      record.decision,
      record.decided_by,
      cleanReply,
      record.risk_level,
      record.intelligibility_score,
      record.requires_parent_pin ? 1 : 0,
      record.undoable_until,
      nowIso,
      nowIso,
    );
  }

  recordVideoPermissionAudit(
    record: RelayVideoPermissionAuditInput,
    nowMs: number = Date.now(),
  ): RelayVideoPermissionAuditRecord {
    return this.tx(() => {
      this.writeVideoPermissionAuditInTx(record, record.op_id, record.child_id, nowMs);
      return this.getVideoPermissionAudit(record.op_id)!;
    });
  }

  private mapVideoPermissionAuditRow(
    row: Omit<RelayVideoPermissionAuditRecord, 'requires_parent_pin'> & { requires_parent_pin: number | boolean },
  ): RelayVideoPermissionAuditRecord {
    return {
      ...row,
      requires_parent_pin: Boolean(row.requires_parent_pin),
    };
  }

  getVideoPermissionAudit(op_id: string): RelayVideoPermissionAuditRecord | null {
    const row = this.stmt(
      `SELECT op_id, queue_id, request_id, child_id, video_id, decision, decided_by, reply_message,
              risk_level, intelligibility_score, requires_parent_pin, undoable_until, override_decision,
              override_reply_message, overridden_at, override_op_id, created_at, updated_at
       FROM relay_video_permission_audit WHERE op_id = ?`,
    ).get(op_id) as (Omit<RelayVideoPermissionAuditRecord, 'requires_parent_pin'> & { requires_parent_pin: number }) | null;
    return row ? this.mapVideoPermissionAuditRow(row) : null;
  }

  listVideoPermissionAudits(child_id: string, limit: number = 50): RelayVideoPermissionAuditRecord[] {
    const childId = requireId(child_id, 'child_id');
    const capped = Math.min(200, Math.max(1, Math.floor(limit)));
    const rows = this.stmt(
      `SELECT op_id, queue_id, request_id, child_id, video_id, decision, decided_by, reply_message,
              risk_level, intelligibility_score, requires_parent_pin, undoable_until, override_decision,
              override_reply_message, overridden_at, override_op_id, created_at, updated_at
       FROM relay_video_permission_audit WHERE child_id = ? ORDER BY created_at DESC LIMIT ?`,
    ).all(childId, capped) as Array<
      Omit<RelayVideoPermissionAuditRecord, 'requires_parent_pin'> & { requires_parent_pin: number }
    >;
    return rows.map((row) => this.mapVideoPermissionAuditRow(row));
  }

  overrideVideoPermissionAudit(input: {
    op_id: string;
    decision: 'approved_by_dad' | 'declined_by_dad' | 'undo';
    reply_message: string | null;
    pin_verified?: boolean;
    override_op_id?: string | null;
    nowMs?: number;
  }): {
    applied: boolean;
    reason?: VideoPermissionOverrideReason;
    audit?: RelayVideoPermissionAuditRecord;
  } {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = isoAt(nowMs);
    const cleanReply = input.reply_message ? sanitizePlainText(input.reply_message, 300) || null : null;
    if (cleanReply !== null && !relaySanitize(cleanReply, 'outbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing reply_message in video permission override');
    }
    const cleanOpId = input.override_op_id ? sanitizePlainText(input.override_op_id, 128) || null : null;
    return this.tx(() => {
      const existing = this.getVideoPermissionAudit(input.op_id);
      if (!existing) return { applied: false, reason: 'not_found' as const };
      if (existing.decided_by !== 'ai_policy') return { applied: false, reason: 'not_ai_decision' as const };
      const msgRow = this.stmt('SELECT status FROM relay_messages WHERE op_id = ?').get(input.op_id) as { status: string } | null;
      if (!msgRow || msgRow.status !== 'answered') {
        return { applied: false, reason: 'message_not_answered' as const };
      }
      const deadlineMs = existing.undoable_until ? Date.parse(existing.undoable_until) : NaN;
      if (!Number.isFinite(deadlineMs) || nowMs > deadlineMs) {
        return { applied: false, reason: 'window_expired' as const };
      }

      if (input.decision === 'undo') {
        if (existing.override_decision === null) {
          return { applied: false, reason: 'not_overridden' as const };
        }
        this.stmt(
          `UPDATE relay_video_permission_audit
           SET override_decision = NULL, override_reply_message = NULL, overridden_at = NULL, override_op_id = NULL, updated_at = ?
           WHERE op_id = ?`,
        ).run(nowIso, input.op_id);
        this.appendFollowupAnsweredEventInTx(
          input.op_id,
          {
            decision: existing.decision,
            decided_by: 'ai_policy',
            reply_message: existing.reply_message,
            undoable_until: existing.undoable_until,
            video_id: existing.video_id,
          },
          nowIso,
        );
        return { applied: true, audit: this.getVideoPermissionAudit(input.op_id)! };
      }

      if (existing.requires_parent_pin && input.decision === 'approved_by_dad' && input.pin_verified !== true) {
        return { applied: false, reason: 'parent_pin_required' as const };
      }

      if (existing.override_decision !== null) {
        const isDistinctNewer =
          cleanOpId !== null &&
          existing.override_op_id !== cleanOpId &&
          (existing.override_decision !== input.decision || existing.override_reply_message !== cleanReply);
        if (!isDistinctNewer) {
          return { applied: false, reason: 'already_overridden' as const };
        }
      }

      this.stmt(
        `UPDATE relay_video_permission_audit
         SET override_decision = ?, override_reply_message = ?, overridden_at = ?, override_op_id = ?, updated_at = ?
         WHERE op_id = ?`,
      ).run(input.decision, cleanReply, nowIso, cleanOpId, nowIso, input.op_id);

      this.appendFollowupAnsweredEventInTx(
        input.op_id,
        {
          decision: input.decision,
          decided_by: 'parent',
          reply_message: cleanReply,
          undoable_until: existing.undoable_until,
          video_id: existing.video_id,
        },
        nowIso,
      );

      return { applied: true, audit: this.getVideoPermissionAudit(input.op_id)! };
    });
  }

  // ---- Detailed activity digests (v1.1) -----------------------------------

  private putActivityDigestInTx(
    child_id: string,
    digest: ActivityDetailedDigestRequest,
    nowMs: number,
  ): RelayStoredActivityDigest {
    const childId = requireId(child_id, 'child_id');
    const valid = validateIntentPayload('bobochang.activity.detailed_digest.v1', 'request', digest);
    if (!valid.ok) throw new RangeError(valid.message);
    if (!relaySanitize(digest, 'inbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing detailed activity digest');
    }
    const sanitized = this.sanitizeDigestPayload(digest);
    const startMs = Date.parse(sanitized.window_start_iso);
    const endMs = Date.parse(sanitized.window_end_iso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      throw new RangeError('Invalid detailed activity digest window timestamps');
    }
    const normalized: ActivityDetailedDigestRequest = {
      ...sanitized,
      window_start_iso: isoAt(startMs),
      window_end_iso: isoAt(endMs),
    };
    const payloadJson = JSON.stringify(normalized);
    const existing = this.stmt(
      'SELECT payload_json FROM relay_activity_digests WHERE child_id = ? AND digest_id = ?',
    ).get(childId, normalized.digest_id) as { payload_json: string } | null;
    if (existing) {
      if (existing.payload_json !== payloadJson) {
        throw new RangeError(`Conflicting payload for existing digest_id "${normalized.digest_id}"`);
      }
      return this.getActivityDigest(childId, normalized.digest_id)!;
    }
    const nowIso = isoAt(nowMs);
    this.stmt(
      `INSERT INTO relay_activity_digests (
         child_id, digest_id, window_start_iso, window_end_iso, child_age_band,
         total_watch_minutes, payload_json, recorded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      childId,
      normalized.digest_id,
      normalized.window_start_iso,
      normalized.window_end_iso,
      normalized.child_age_band,
      normalized.total_watch_minutes,
      payloadJson,
      nowIso,
    );
    return this.getActivityDigest(childId, normalized.digest_id)!;
  }

  putActivityDigest(
    child_id: string,
    digest: ActivityDetailedDigestRequest,
    nowMs: number = Date.now(),
  ): RelayStoredActivityDigest {
    return this.tx(() => this.putActivityDigestInTx(child_id, digest, nowMs));
  }

  getActivityDigest(child_id: string, digest_id: string): RelayStoredActivityDigest | null {
    const childId = requireId(child_id, 'child_id');
    const row = this.stmt(
      `SELECT child_id, digest_id, window_start_iso, window_end_iso, child_age_band,
              total_watch_minutes, payload_json, recorded_at
       FROM relay_activity_digests WHERE child_id = ? AND digest_id = ?`,
    ).get(childId, digest_id) as {
      child_id: string;
      digest_id: string;
      window_start_iso: string;
      window_end_iso: string;
      child_age_band: 'age_6_8' | 'age_9_12';
      total_watch_minutes: number;
      payload_json: string;
      recorded_at: string;
    } | null;
    if (!row) return null;
    return {
      child_id: row.child_id,
      digest_id: row.digest_id,
      window_start_iso: row.window_start_iso,
      window_end_iso: row.window_end_iso,
      child_age_band: row.child_age_band,
      total_watch_minutes: row.total_watch_minutes,
      payload: JSON.parse(row.payload_json) as ActivityDetailedDigestRequest,
      recorded_at: row.recorded_at,
    };
  }

  listActivityDigests(opts: {
    child_id: string;
    since_iso?: string;
    until_iso?: string;
    limit?: number;
  }): RelayStoredActivityDigest[] {
    const childId = requireId(opts.child_id, 'child_id');
    const capped = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 20)));
    const params: Array<string | number> = [childId];
    let sql = `SELECT child_id, digest_id, window_start_iso, window_end_iso, child_age_band,
                      total_watch_minutes, payload_json, recorded_at
               FROM relay_activity_digests WHERE child_id = ?`;
    if (opts.since_iso) {
      const sinceMs = Date.parse(opts.since_iso);
      if (!Number.isFinite(sinceMs)) throw new RangeError('Invalid since_iso timestamp');
      sql += ' AND window_end_iso >= ?';
      params.push(isoAt(sinceMs));
    }
    if (opts.until_iso) {
      const untilMs = Date.parse(opts.until_iso);
      if (!Number.isFinite(untilMs)) throw new RangeError('Invalid until_iso timestamp');
      sql += ' AND window_start_iso <= ?';
      params.push(isoAt(untilMs));
    }
    sql += ' ORDER BY window_end_iso DESC, digest_id DESC LIMIT ?';
    params.push(capped);
    const rows = this.stmt(sql).all(...params) as Array<{
      child_id: string;
      digest_id: string;
      window_start_iso: string;
      window_end_iso: string;
      child_age_band: 'age_6_8' | 'age_9_12';
      total_watch_minutes: number;
      payload_json: string;
      recorded_at: string;
    }>;
    return rows.map((row) => ({
      child_id: row.child_id,
      digest_id: row.digest_id,
      window_start_iso: row.window_start_iso,
      window_end_iso: row.window_end_iso,
      child_age_band: row.child_age_band,
      total_watch_minutes: row.total_watch_minutes,
      payload: JSON.parse(row.payload_json) as ActivityDetailedDigestRequest,
      recorded_at: row.recorded_at,
    }));
  }

  // ---- Sanitized per-child homework snapshots & check-ins (v1.1) ----------

  putHomeworkSnapshot(snapshot: HomeworkSyncEnvelope, nowMs: number = Date.now()): HomeworkSyncEnvelope {
    const preValid = validateIntentPayload('bobochang.homework.sync.v1', 'response', snapshot);
    if (!preValid.ok) throw new RangeError(preValid.message);
    const childId = requireId(snapshot.child_id, 'child_id');
    const syncedMs = Date.parse(snapshot.synced_at_iso);
    if (!Number.isFinite(syncedMs)) throw new RangeError('Invalid homework snapshot synced_at_iso');
    const syncedAtUtc = isoAt(syncedMs);
    const sanitizedAssignments: HomeworkAssignment[] = snapshot.assignments.map((a) => ({
      assignment_id: a.assignment_id,
      source: a.source,
      course_name: sanitizePlainText(a.course_name, 100) || 'Course',
      title: sanitizePlainText(a.title, 160) || 'Assignment',
      due_at_iso: a.due_at_iso,
      status: a.status,
      estimated_minutes: a.estimated_minutes,
      reward_karma_points: a.reward_karma_points,
      reward_bonus_watch_minutes: a.reward_bonus_watch_minutes,
      url_redacted: true,
    }));
    const normalizedEnvelope: HomeworkSyncEnvelope = {
      child_id: childId,
      synced_at_iso: syncedAtUtc,
      assignments: sanitizedAssignments,
    };
    const postValid = validateIntentPayload('bobochang.homework.sync.v1', 'response', normalizedEnvelope);
    if (!postValid.ok) throw new RangeError(postValid.message);
    if (!relaySanitize(normalizedEnvelope, 'outbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing homework snapshot');
    }
    const nowIso = isoAt(nowMs);
    const incomingIds = new Set(sanitizedAssignments.map((a) => a.assignment_id));
    return this.tx(() => {
      const existing = this.stmt(
        'SELECT synced_at_iso FROM relay_homework_snapshots WHERE child_id = ?',
      ).get(childId) as { synced_at_iso: string } | null;
      if (existing) {
        const existingMs = Date.parse(existing.synced_at_iso);
        if (Number.isFinite(existingMs) && syncedMs < existingMs) {
          throw new RangeError('Stale homework snapshot rejected: synced_at_iso is older than stored snapshot');
        }
      }
      this.stmt(
        `INSERT INTO relay_homework_snapshots (child_id, synced_at_iso, assignments_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (child_id) DO UPDATE SET
           synced_at_iso = excluded.synced_at_iso,
           assignments_json = excluded.assignments_json,
           updated_at = excluded.updated_at`,
      ).run(childId, syncedAtUtc, JSON.stringify(sanitizedAssignments), nowIso);

      const verifiedIds = new Set(
        sanitizedAssignments.filter((a) => a.status === 'verified_done').map((a) => a.assignment_id),
      );
      const existingCheckins = this.stmt(
        'SELECT assignment_id FROM relay_homework_checkins WHERE child_id = ?',
      ).all(childId) as Array<{ assignment_id: string }>;
      for (const row of existingCheckins) {
        if (!incomingIds.has(row.assignment_id) || verifiedIds.has(row.assignment_id)) {
          this.stmt('DELETE FROM relay_homework_checkins WHERE child_id = ? AND assignment_id = ?').run(
            childId,
            row.assignment_id,
          );
        }
      }
      return this.buildHomeworkEnvelopeInTx(childId, nowMs)!;
    });
  }

  private buildHomeworkEnvelopeInTx(childId: string, nowMs: number): HomeworkSyncEnvelope | null {
    const snap = this.stmt(
      'SELECT synced_at_iso, assignments_json FROM relay_homework_snapshots WHERE child_id = ?',
    ).get(childId) as { synced_at_iso: string; assignments_json: string } | null;
    if (!snap) return null;
    const rawAssignments = JSON.parse(snap.assignments_json) as HomeworkAssignment[];
    const checkinRows = this.stmt(
      'SELECT assignment_id FROM relay_homework_checkins WHERE child_id = ?',
    ).all(childId) as Array<{ assignment_id: string }>;
    const checkedIds = new Set(checkinRows.map((r) => r.assignment_id));
    const merged: HomeworkAssignment[] = rawAssignments.map((a) => {
      if (a.status === 'verified_done') return a;
      if (checkedIds.has(a.assignment_id)) return { ...a, status: 'submitted_by_kid' };
      return a;
    });
    return {
      child_id: childId,
      synced_at_iso: snap.synced_at_iso || isoAt(nowMs),
      assignments: merged,
    };
  }

  getHomeworkSnapshot(child_id: string): HomeworkSyncEnvelope | null {
    const childId = requireId(child_id, 'child_id');
    return this.buildHomeworkEnvelopeInTx(childId, Date.now());
  }

  private syncHomeworkInTx(
    child_id: string,
    checkins: HomeworkCheckinInput[],
    nowMs: number,
  ): HomeworkSyncEnvelope {
    const childId = requireId(child_id, 'child_id');
    const nowIso = isoAt(nowMs);
    const snap = this.stmt(
      'SELECT assignments_json FROM relay_homework_snapshots WHERE child_id = ?',
    ).get(childId) as { assignments_json: string } | null;
    if (snap && checkins.length > 0) {
      const known = new Map<string, HomeworkAssignment>();
      for (const a of JSON.parse(snap.assignments_json) as HomeworkAssignment[]) {
        known.set(a.assignment_id, a);
      }
      for (const ci of checkins) {
        const match = known.get(ci.assignment_id);
        if (!match || match.status === 'verified_done') continue;
        this.stmt(
          `INSERT INTO relay_homework_checkins (child_id, assignment_id, completed_at, self_checked, needs_parent_review, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (child_id, assignment_id) DO UPDATE SET
             completed_at = excluded.completed_at,
             self_checked = excluded.self_checked,
             needs_parent_review = excluded.needs_parent_review,
             updated_at = excluded.updated_at`,
        ).run(
          childId,
          ci.assignment_id,
          ci.completed_at,
          ci.self_checked ? 1 : 0,
          ci.needs_parent_review ? 1 : 0,
          nowIso,
        );
      }
    }
    return this.buildHomeworkEnvelopeInTx(childId, nowMs) ?? {
      child_id: childId,
      synced_at_iso: nowIso,
      assignments: [],
    };
  }

  syncHomeworkForChild(
    child_id: string,
    checkins: HomeworkCheckinInput[],
    nowMs: number = Date.now(),
  ): HomeworkSyncEnvelope {
    return this.tx(() => this.syncHomeworkInTx(child_id, checkins, nowMs));
  }

  // ---- Conscientious-citizen karma & bedtime bonus state (v1.1) -----------

  private upsertKarmaInTx(
    child_id: string,
    payload: KarmaSyncRequest,
    nowMs: number,
  ): RelayStoredKarmaState {
    const childId = requireId(child_id, 'child_id');
    const valid = validateIntentPayload('bobochang.karma.sync.v1', 'request', payload);
    if (!valid.ok) throw new RangeError(valid.message);
    if (payload.child_id !== undefined && payload.child_id !== childId) {
      throw new RelayStoreSecurityError('Karma payload child_id does not match authenticated child');
    }
    if (!relaySanitize(payload, 'inbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing karma payload');
    }
    const nowIso = isoAt(nowMs);
    const levelTitle = sanitizePlainText(payload.level_title, 80) || 'Citizen';
    const recentEvents = payload.recent_events.map((e) => ({
      event_id: e.event_id,
      pillar: e.pillar,
      title: sanitizePlainText(e.title, 120) || 'Good deed',
      points: e.points,
      occurred_at_iso: e.occurred_at_iso,
    }));
    const state: RelayStoredKarmaState = {
      child_id: childId,
      total_karma: payload.total_karma,
      level_title: levelTitle,
      pillar_scores: { ...payload.pillar_scores },
      bedtime_9pm_streak: payload.bedtime_9pm_streak,
      tomorrow_bonus_watch_minutes: payload.tomorrow_bonus_watch_minutes,
      meals_completed_today: payload.meals_completed_today,
      recent_events: recentEvents,
      synced_at_iso: nowIso,
      updated_at: nowIso,
    };
    this.stmt(
      `INSERT INTO relay_karma_state (
         child_id, total_karma, level_title, bedtime_9pm_streak,
         tomorrow_bonus_watch_minutes, meals_completed_today, state_json, synced_at_iso, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (child_id) DO UPDATE SET
         total_karma = excluded.total_karma,
         level_title = excluded.level_title,
         bedtime_9pm_streak = excluded.bedtime_9pm_streak,
         tomorrow_bonus_watch_minutes = excluded.tomorrow_bonus_watch_minutes,
         meals_completed_today = excluded.meals_completed_today,
         state_json = excluded.state_json,
         synced_at_iso = excluded.synced_at_iso,
         updated_at = excluded.updated_at`,
    ).run(
      childId,
      state.total_karma,
      state.level_title,
      state.bedtime_9pm_streak,
      state.tomorrow_bonus_watch_minutes,
      state.meals_completed_today,
      JSON.stringify(state),
      nowIso,
      nowIso,
    );
    return state;
  }

  upsertKarmaState(
    child_id: string,
    payload: KarmaSyncRequest,
    nowMs: number = Date.now(),
  ): RelayStoredKarmaState {
    return this.tx(() => this.upsertKarmaInTx(child_id, payload, nowMs));
  }

  getKarmaState(child_id: string): RelayStoredKarmaState | null {
    const childId = requireId(child_id, 'child_id');
    const row = this.stmt('SELECT state_json FROM relay_karma_state WHERE child_id = ?').get(childId) as { state_json: string } | null;
    return row ? (JSON.parse(row.state_json) as RelayStoredKarmaState) : null;
  }

  // ---- Audit ---------------------------------------------------------------

  /** Metadata only. Free-form fields are reduced to fixed alphabets so a method name or payload can never land here. */
  appendAudit(entry: RelayAuditEntry): void {
    const intent = (RELAY_ALL_INTENTS as readonly string[]).includes(entry.intent ?? '') ? entry.intent : null;
    this.tx(() => {
      this.stmt('INSERT INTO relay_audit (at, token_id, child_id, tool, intent, status, bytes, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        label(entry.at, /^[0-9TZ:.+-]{10,40}$/, isoAt(Date.now())),
        entry.token_id === null ? null : label(entry.token_id, ID_RE, 'invalid'),
        entry.child_id === null ? null : label(entry.child_id, ID_RE, 'invalid'),
        label(entry.tool, /^[a-z_/]{1,64}$/, 'other'),
        intent,
        label(entry.status, /^[a-z0-9_]{1,64}$/, 'other'),
        boundedInt(entry.bytes, 1_000_000_000),
        boundedInt(entry.latency_ms, 1_000_000_000),
      );
      if (++this.auditAppends % AUDIT_PRUNE_EVERY === 0) {
        this.stmt('DELETE FROM relay_audit WHERE id <= (SELECT MAX(id) FROM relay_audit) - ?').run(RELAY_AUDIT_MAX_ROWS);
      }
    });
  }

  listAudit(limit: number = 100): RelayAuditEntry[] {
    return this.stmt('SELECT at, token_id, child_id, tool, intent, status, bytes, latency_ms FROM relay_audit ORDER BY id DESC LIMIT ?').all(
      Math.min(1000, Math.max(1, Math.floor(limit))),
    ) as RelayAuditEntry[];
  }

  /** Re-check that the WAL sidecars are still private (they are created lazily, after open). */
  verifyFilePermissions(): void {
    if (this.location !== ':memory:') assertPrivateSidecars(this.location);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export function openSqliteRelayStore(dbPath: string): SqliteRelayStore {
  return new SqliteRelayStore(dbPath);
}
