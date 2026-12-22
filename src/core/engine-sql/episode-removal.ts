import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { DEFAULT_EPISODE_CLEANUP_CLAIM_TTL_MS } from '../episodes/removal-schema.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;
type TxCapable = Raw & Partial<Pick<BrainEngine, 'transaction'>>;

export type EpisodeRemovalSchemaState = 'present' | 'absent' | 'partial';

export type SourceCleanupOperation = 'remove' | 'purge' | 'expired_purge';

export interface SourceEpisodeEnrollment {
  sourceId: string;
  sourceIncarnation: string;
  epoch: string;
  project: string | null;
  tenant: string | null;
  room: string | null;
  mode: string | null;
  revision: string | null;
  removalEpoch: string | null;
}

export interface SourceCleanupClaim {
  sourceIncarnation: string;
  claimId: string;
  sourceId: string;
  operation: SourceCleanupOperation;
  holder: string;
  claimedAt: string;
  expiresAt: string;
}

export interface ClaimSourceCleanupOpts {
  sourceId: string;
  claimId: string;
  operation: SourceCleanupOperation;
  holder: string;
  expectedIncarnation?: string;
  expiredArchiveOnly?: boolean;
  ttlMs?: number;
}

export type SourceCleanupClaimResult =
  | { status: 'claimed'; claim: SourceCleanupClaim }
  | { status: 'enrolled'; enrollment: SourceEpisodeEnrollment }
  | { status: 'busy'; activeClaim: SourceCleanupClaim }
  | { status: 'not_found' }
  | { status: 'source_changed'; actualIncarnation: string }
  | { status: 'not_expired'; sourceIncarnation: string }
  | { status: 'schema_absent' };

export type SourceCleanupVerifyResult =
  | { status: 'held'; claim: SourceCleanupClaim }
  | { status: 'enrolled'; enrollment: SourceEpisodeEnrollment }
  | { status: 'claim_lost' }
  | { status: 'schema_absent' };

export type EnableInterlockResult =
  | { ok: true; sourceIncarnation: string }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'archived'; sourceIncarnation: string }
  | { ok: false; reason: 'source_changed'; sourceIncarnation: string }
  | { ok: false; reason: 'cleanup_claimed'; sourceIncarnation: string; claim: SourceCleanupClaim };

interface EnrollmentDbRow {
  source_id: string;
  source_incarnation: string;
  epoch: string;
  project: string | null;
  tenant: string | null;
  room: string | null;
  mode: string | null;
  revision: string | null;
  removal_epoch: string | null;
}

interface ClaimDbRow {
  source_incarnation: string;
  claim_id: string;
  source_id: string;
  operation: SourceCleanupOperation;
  holder: string;
  claimed_at: Date | string;
  expires_at: Date | string;
}

const SCHEMA_PROBE_SQL = `
SELECT
  (to_regclass('episode_enrollments') IS NOT NULL) AS enrollments,
  (to_regclass('episode_source_cleanup_claims') IS NOT NULL) AS claims
`;

const INSPECT_SOURCE_ENROLLMENTS_SQL = `
SELECT
  s.id AS source_id,
  e.source_incarnation::text AS source_incarnation,
  e.epoch,
  e.project,
  e.tenant,
  e.room,
  e.mode,
  e.revision::text AS revision,
  e.removal_epoch::text AS removal_epoch
FROM sources s
JOIN episode_enrollments e ON e.source_incarnation = s.incarnation
WHERE s.id = $1
ORDER BY e.epoch
`;

const INSPECT_INCARNATION_ENROLLMENT_SQL = `
SELECT
  s.id AS source_id,
  e.source_incarnation::text AS source_incarnation,
  e.epoch,
  e.project,
  e.tenant,
  e.room,
  e.mode,
  e.revision::text AS revision,
  e.removal_epoch::text AS removal_epoch
FROM episode_enrollments e
JOIN sources s ON s.incarnation = e.source_incarnation
WHERE e.source_incarnation = $1::uuid
LIMIT 1
`;

const LOCK_SOURCE_FOR_CLEANUP_SQL = `
SELECT
  id,
  incarnation::text AS incarnation,
  archived,
  (archived = true
    AND archived_at > '1970-01-02'::timestamptz
    AND archive_expires_at > '1970-01-02'::timestamptz
    AND archive_expires_at <= now()) AS expired
FROM sources
WHERE id = $1
FOR UPDATE
`;

const UPSERT_CLEANUP_CLAIM_SQL = `
INSERT INTO episode_source_cleanup_claims
  (source_incarnation, claim_id, source_id, operation, holder, claimed_at, expires_at)
VALUES (
  $1::uuid,
  $2::uuid,
  $3,
  $4,
  $5,
  now(),
  now() + ($6::double precision * interval '1 millisecond')
)
ON CONFLICT (source_incarnation) DO UPDATE
  SET claim_id = EXCLUDED.claim_id,
      source_id = EXCLUDED.source_id,
      operation = EXCLUDED.operation,
      holder = EXCLUDED.holder,
      claimed_at = now(),
      expires_at = EXCLUDED.expires_at
  WHERE episode_source_cleanup_claims.claim_id = EXCLUDED.claim_id
     OR episode_source_cleanup_claims.expires_at <= now()
RETURNING
  source_incarnation::text AS source_incarnation,
  claim_id::text AS claim_id,
  source_id,
  operation,
  holder,
  claimed_at,
  expires_at
`;

const READ_ACTIVE_CLEANUP_CLAIM_SQL = `
SELECT
  source_incarnation::text AS source_incarnation,
  claim_id::text AS claim_id,
  source_id,
  operation,
  holder,
  claimed_at,
  expires_at
FROM episode_source_cleanup_claims
WHERE source_incarnation = $1::uuid
  AND expires_at > now()
LIMIT 1
`;

const REAP_EXPIRED_CLEANUP_CLAIM_SQL = `
DELETE FROM episode_source_cleanup_claims
WHERE source_incarnation = $1::uuid
  AND expires_at <= now()
`;

const RENEW_CLEANUP_CLAIM_SQL = `
UPDATE episode_source_cleanup_claims
   SET expires_at = now() + ($3::double precision * interval '1 millisecond')
 WHERE source_incarnation = $1::uuid
   AND claim_id = $2::uuid
   AND expires_at > now()
RETURNING
  source_incarnation::text AS source_incarnation,
  claim_id::text AS claim_id,
  source_id,
  operation,
  holder,
  claimed_at,
  expires_at
`;

const RELEASE_CLEANUP_CLAIM_SQL = `
DELETE FROM episode_source_cleanup_claims
WHERE source_incarnation = $1::uuid
  AND claim_id = $2::uuid
RETURNING source_incarnation::text AS source_incarnation
`;

function isoTime(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapEnrollment(row: EnrollmentDbRow): SourceEpisodeEnrollment {
  return {
    sourceId: row.source_id,
    sourceIncarnation: row.source_incarnation,
    epoch: row.epoch,
    project: row.project ?? null,
    tenant: row.tenant ?? null,
    room: row.room ?? null,
    mode: row.mode ?? null,
    revision: row.revision ?? null,
    removalEpoch: row.removal_epoch ?? null,
  };
}

function mapClaim(row: ClaimDbRow): SourceCleanupClaim {
  return {
    sourceIncarnation: row.source_incarnation,
    claimId: row.claim_id,
    sourceId: row.source_id,
    operation: row.operation,
    holder: row.holder,
    claimedAt: isoTime(row.claimed_at),
    expiresAt: isoTime(row.expires_at),
  };
}

function validTtlMs(raw?: number): number {
  const ttl = raw ?? DEFAULT_EPISODE_CLEANUP_CLAIM_TTL_MS;
  return Number.isFinite(ttl) && ttl >= 1 ? Math.trunc(ttl) : DEFAULT_EPISODE_CLEANUP_CLAIM_TTL_MS;
}

export function partialSchemaError(detail: string) {
  return opError(
    'migrations_pending',
    'Episode removal safeguard schema is partially installed, so source lifecycle stopped rather than running unguarded.',
    `Apply pending database migrations with gbrain apply-migrations --yes so both episode_enrollments and episode_source_cleanup_claims are present, then retry. (${detail})`,
    { fix: { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'host_admin', requires_exclusive: false, why: 'Checks pending schema migrations on this brain, read-only.' } },
  );
}

function txRawExecutor(tx: Raw): Raw {
  const candidate = tx as { kind?: string; _pageTransaction?: boolean };
  if (candidate.kind !== 'pglite' || candidate._pageTransaction !== true) return tx;
  if (Object.prototype.hasOwnProperty.call(tx, 'executeRaw')) return tx;
  let cursor = Object.getPrototypeOf(tx) as object | null;
  let shadowed = false;
  for (let depth = 0; cursor && depth < 32; depth++) {
    if (Object.prototype.hasOwnProperty.call(cursor, 'executeRaw')) {
      const isPrototype = Object.prototype.hasOwnProperty.call(cursor, 'constructor');
      if (!isPrototype) {
        shadowed = true;
      } else if (shadowed) {
        const fn = (cursor as { executeRaw?: Raw['executeRaw'] }).executeRaw;
        return typeof fn === 'function' ? { executeRaw: fn.bind(tx) } : tx;
      } else {
        return tx;
      }
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  return tx;
}

export async function readEpisodeRemovalSchemaState(exec: Raw): Promise<EpisodeRemovalSchemaState> {
  const raw = txRawExecutor(exec);
  const [row] = await raw.executeRaw<{ enrollments?: boolean; claims?: boolean }>(SCHEMA_PROBE_SQL);
  const hasEnrollments = row?.enrollments === true;
  const hasClaims = row?.claims === true;
  if (hasEnrollments && hasClaims) return 'present';
  if (hasEnrollments || hasClaims) return 'partial';
  return 'absent';
}

export async function inspectSourceEpisodeEnrollments(exec: Raw, sourceId: string): Promise<SourceEpisodeEnrollment[]> {
  const raw = txRawExecutor(exec);
  const schema = await readEpisodeRemovalSchemaState(raw);
  if (schema === 'absent') return [];
  if (schema === 'partial') throw partialSchemaError(`source ${sourceId}`);
  const rows = await raw.executeRaw<EnrollmentDbRow>(INSPECT_SOURCE_ENROLLMENTS_SQL, [sourceId]);
  return rows.map(mapEnrollment);
}

export async function inspectIncarnationEpisodeEnrollment(exec: Raw, sourceIncarnation: string): Promise<SourceEpisodeEnrollment | null> {
  const raw = txRawExecutor(exec);
  const schema = await readEpisodeRemovalSchemaState(raw);
  if (schema === 'absent') return null;
  if (schema === 'partial') throw partialSchemaError(`incarnation ${sourceIncarnation}`);
  const [row] = await raw.executeRaw<EnrollmentDbRow>(INSPECT_INCARNATION_ENROLLMENT_SQL, [sourceIncarnation]);
  return row ? mapEnrollment(row) : null;
}

export async function claimSourceCleanupInTx(tx: Raw, opts: ClaimSourceCleanupOpts): Promise<SourceCleanupClaimResult> {
  const exec = txRawExecutor(tx);
  const schema = await readEpisodeRemovalSchemaState(exec);
  if (schema === 'absent') return { status: 'schema_absent' };
  if (schema === 'partial') throw partialSchemaError(`source ${opts.sourceId}`);

  const [src] = await exec.executeRaw<{ id: string; incarnation: string; archived: boolean; expired: boolean }>(
    LOCK_SOURCE_FOR_CLEANUP_SQL,
    [opts.sourceId],
  );
  if (!src) return { status: 'not_found' };
  if (opts.expectedIncarnation && src.incarnation !== opts.expectedIncarnation) {
    return { status: 'source_changed', actualIncarnation: src.incarnation };
  }
  if (opts.expiredArchiveOnly && src.expired !== true) {
    return { status: 'not_expired', sourceIncarnation: src.incarnation };
  }

  const [enrolled] = await exec.executeRaw<EnrollmentDbRow>(INSPECT_INCARNATION_ENROLLMENT_SQL, [src.incarnation]);
  if (enrolled) return { status: 'enrolled', enrollment: mapEnrollment(enrolled) };

  const [claimed] = await exec.executeRaw<ClaimDbRow>(UPSERT_CLEANUP_CLAIM_SQL, [
    src.incarnation,
    opts.claimId,
    src.id,
    opts.operation,
    opts.holder,
    validTtlMs(opts.ttlMs),
  ]);
  if (claimed) return { status: 'claimed', claim: mapClaim(claimed) };

  const [active] = await exec.executeRaw<ClaimDbRow>(READ_ACTIVE_CLEANUP_CLAIM_SQL, [src.incarnation]);
  if (active) return { status: 'busy', activeClaim: mapClaim(active) };

  const [retried] = await exec.executeRaw<ClaimDbRow>(UPSERT_CLEANUP_CLAIM_SQL, [
    src.incarnation,
    opts.claimId,
    src.id,
    opts.operation,
    opts.holder,
    validTtlMs(opts.ttlMs),
  ]);
  if (retried) return { status: 'claimed', claim: mapClaim(retried) };
  const [activeAfter] = await exec.executeRaw<ClaimDbRow>(READ_ACTIVE_CLEANUP_CLAIM_SQL, [src.incarnation]);
  if (activeAfter) return { status: 'busy', activeClaim: mapClaim(activeAfter) };
  return { status: 'not_found' };
}

export async function claimSourceCleanup(engine: TxCapable, opts: ClaimSourceCleanupOpts): Promise<SourceCleanupClaimResult> {
  const schema = await readEpisodeRemovalSchemaState(engine);
  if (schema === 'absent') return { status: 'schema_absent' };
  if (schema === 'partial') throw partialSchemaError(`source ${opts.sourceId}`);
  if (typeof engine.transaction !== 'function') {
    throw partialSchemaError(`engine transaction unavailable for cleanup claim on ${opts.sourceId}`);
  }
  return engine.transaction((tx) => claimSourceCleanupInTx(tx, opts));
}

export async function verifyAndRenewSourceCleanupClaimInTx(
  tx: Raw,
  opts: { sourceId: string; sourceIncarnation: string; claimId: string; ttlMs?: number },
): Promise<SourceCleanupVerifyResult> {
  const exec = txRawExecutor(tx);
  const schema = await readEpisodeRemovalSchemaState(exec);
  if (schema === 'absent') return { status: 'schema_absent' };
  if (schema === 'partial') throw partialSchemaError(`source ${opts.sourceId}`);

  const [enrolled] = await exec.executeRaw<EnrollmentDbRow>(INSPECT_INCARNATION_ENROLLMENT_SQL, [opts.sourceIncarnation]);
  if (enrolled) return { status: 'enrolled', enrollment: mapEnrollment(enrolled) };

  const [renewed] = await exec.executeRaw<ClaimDbRow>(RENEW_CLEANUP_CLAIM_SQL, [
    opts.sourceIncarnation,
    opts.claimId,
    validTtlMs(opts.ttlMs),
  ]);
  if (renewed) return { status: 'held', claim: mapClaim(renewed) };
  return { status: 'claim_lost' };
}

export async function releaseSourceCleanupClaim(
  exec: Raw,
  opts: { sourceIncarnation: string; claimId: string },
): Promise<boolean> {
  const raw = txRawExecutor(exec);
  const schema = await readEpisodeRemovalSchemaState(raw);
  if (schema !== 'present') return false;
  const rows = await raw.executeRaw<{ source_incarnation: string }>(RELEASE_CLEANUP_CLAIM_SQL, [
    opts.sourceIncarnation,
    opts.claimId,
  ]);
  return rows.length > 0;
}

export async function assertNoSourceCleanupClaimForIncarnationInTx(
  tx: Raw,
  sourceIncarnation: string,
): Promise<{ ok: true; sourceIncarnation: string } | { ok: false; reason: 'cleanup_claimed'; sourceIncarnation: string; claim: SourceCleanupClaim }> {
  const exec = txRawExecutor(tx);
  const schema = await readEpisodeRemovalSchemaState(exec);
  if (schema !== 'present') throw partialSchemaError(`enable interlock on incarnation ${sourceIncarnation}`);

  await exec.executeRaw(REAP_EXPIRED_CLEANUP_CLAIM_SQL, [sourceIncarnation]);
  const [active] = await exec.executeRaw<ClaimDbRow>(READ_ACTIVE_CLEANUP_CLAIM_SQL, [sourceIncarnation]);
  if (active) {
    return { ok: false, reason: 'cleanup_claimed', sourceIncarnation, claim: mapClaim(active) };
  }
  return { ok: true, sourceIncarnation };
}

export async function assertNoSourceCleanupClaimForEnableInTx(
  tx: Raw,
  opts: { sourceId: string; expectedIncarnation?: string },
): Promise<EnableInterlockResult> {
  const exec = txRawExecutor(tx);
  const schema = await readEpisodeRemovalSchemaState(exec);
  if (schema !== 'present') throw partialSchemaError(`enable interlock on source ${opts.sourceId}`);

  const [src] = await exec.executeRaw<{ id: string; incarnation: string; archived: boolean }>(
    LOCK_SOURCE_FOR_CLEANUP_SQL,
    [opts.sourceId],
  );
  if (!src) return { ok: false, reason: 'not_found' };
  if (opts.expectedIncarnation && src.incarnation !== opts.expectedIncarnation) {
    return { ok: false, reason: 'source_changed', sourceIncarnation: src.incarnation };
  }
  if (src.archived === true) {
    return { ok: false, reason: 'archived', sourceIncarnation: src.incarnation };
  }

  await exec.executeRaw(REAP_EXPIRED_CLEANUP_CLAIM_SQL, [src.incarnation]);
  const [active] = await exec.executeRaw<ClaimDbRow>(READ_ACTIVE_CLEANUP_CLAIM_SQL, [src.incarnation]);
  if (active) {
    return { ok: false, reason: 'cleanup_claimed', sourceIncarnation: src.incarnation, claim: mapClaim(active) };
  }
  return { ok: true, sourceIncarnation: src.incarnation };
}
