/**
 * Persistence state reads: one SQL implementation for both engines (GBRA-import-path).
 *
 * The write guards that run on every direct import read three things here: whether the
 * brain is managed (`persistence_brain`), whether a source is git-canonical (`sources`),
 * and the local writer registration the maintenance attribution names
 * (`persistence_brain`, `persistence_local_writers`). The statements are the text the
 * callers sent through `executeRaw` before; interpretation (the `storage_error` refusal for
 * a malformed singleton, the permission checks on a writer row) stays with the callers in
 * `src/core/persistence/`. A caller running on a transaction engine reads on that
 * transaction.
 */
import type { LegacyUnscopedRead } from './brands.ts';
import type { SqlExecutor } from './executor.ts';
import { sqlFragment, trustedSql } from './fragment.ts';

/** The plain managed-mode statement. `group-publish.ts` memoizes this exact text, so every plain reader sends it unchanged. */
export const MANAGED_MODE_SQL = 'SELECT enabled FROM persistence_brain WHERE singleton=1';
/** The same read as a scalar subquery (a JSON array of `{enabled}` rows) for a statement that folds it into other work. */
export const MANAGED_MODE_ROWS_JSON_SQL = `(SELECT COALESCE(json_agg(json_build_object('enabled', b.enabled)), '[]'::json) FROM persistence_brain b WHERE b.singleton = 1)`;
/**
 * The combined sync routing statement's mode subquery lives here so `persistence_brain.enabled` keeps one canonical
 * engine-sql home. `$1` is the source id; the left join deliberately returns one null-source row when it is absent.
 */
export const SYNC_DISPATCH_SQL = `SELECT s.id, s.archived, s.config, s.incarnation::text AS incarnation, s.local_path,
  EXISTS(SELECT 1 FROM persistence_source_bindings b WHERE b.source_id=s.id AND b.source_incarnation=s.incarnation) AS claimed,
  EXISTS(SELECT 1 FROM source_ingestion_receipts r WHERE r.source_id=s.id AND r.source_incarnation=s.incarnation AND r.profile='company-brain') AS company_receipt,
  (SELECT COALESCE(jsonb_agg(enabled), '[]'::jsonb) FROM persistence_brain WHERE singleton=1) AS modes
  FROM (SELECT $1::text AS want) w LEFT JOIN sources s ON s.id=w.want`;

/** `MANAGED_MODE_ROWS_JSON_SQL` as constant fragment text, for a statement that folds the managed-mode rows into other work. */
export const managedModeRowsJson = trustedSql(MANAGED_MODE_ROWS_JSON_SQL);

/** A local writer's grant: the sources, operations, scopes and slug prefixes its credential may use. */
export interface LocalGrant { sourceIds: string[]; operations: string[] | null; scopes: string[]; slugPrefixes: string[] | null; }
/** One `persistence_local_writers` row as the registration and verification checks read it. */
export interface LocalWriterRow { lane: string; credential_hash: string; grant_ceiling: LocalGrant; revoked_at: unknown }
/** A local writer registration to insert; `credentialHash` is the sha256 of the credential and `grant` its ceiling. */
export interface LocalWriterInsert { id: string; lane: string; credentialHash: string; grant: LocalGrant }

/** The `persistence_brain` singleton rows' `enabled` values, as stored: callers refuse anything but exactly one boolean. */
export async function readManagedModeRows(exec: LegacyUnscopedRead): Promise<Array<{ enabled: unknown }>> {
  return exec.executeRaw<{ enabled: unknown }>(MANAGED_MODE_SQL);
}

/** True when the source's `config.canonical` is `git` (a strict source); false for any other value and for an unknown source. */
export async function getSourceStrictness(exec: LegacyUnscopedRead, sourceId: string): Promise<boolean> {
  const [row] = await exec.executeRaw<{ strict: boolean }>(`SELECT COALESCE(config->>'canonical','')='git' AS strict FROM sources WHERE id=$1`, [sourceId]);
  return row?.strict === true;
}

/** The persistence identity (`brain_id`), or null when the schema has no `persistence_brain` row. */
export async function readPersistenceBrainId(exec: LegacyUnscopedRead): Promise<string | null> {
  const [brain] = await exec.executeRaw<{ brain_id: string }>('SELECT brain_id FROM persistence_brain WHERE singleton=1');
  return brain ? brain.brain_id : null;
}

/** The registration row of a local writer, or undefined; `lock` appends `FOR SHARE` so a revocation waits for the reader. */
export async function readLocalWriterRow(exec: LegacyUnscopedRead, id: string, opts: { lock?: boolean } = {}): Promise<LocalWriterRow | undefined> {
  const { rows: [row] } = await exec.run<LocalWriterRow>(
    sqlFragment`SELECT lane,credential_hash,grant_ceiling,revoked_at FROM persistence_local_writers WHERE id=${id}::uuid${opts.lock ? trustedSql(' FOR SHARE') : sqlFragment``}`);
  return row;
}

/** The local receipt authority projection: the existing receipt SELECT, without credential material. */
export type LocalWriterReceiptGrant = Pick<LocalWriterRow, 'lane' | 'revoked_at' | 'grant_ceiling'>;
export async function localWriterReceiptGrant(exec: LegacyUnscopedRead, id: string, opts: { lock?: boolean } = {}): Promise<LocalWriterReceiptGrant | undefined> {
  const statements = { plain: 'SELECT lane,revoked_at,grant_ceiling FROM persistence_local_writers WHERE id=$1::uuid', locked: 'SELECT lane,revoked_at,grant_ceiling FROM persistence_local_writers WHERE id=$1::uuid FOR SHARE' } as const;
  const [row] = await exec.executeRaw<LocalWriterReceiptGrant>(statements[opts.lock ? 'locked' : 'plain'], [id]);
  return row;
}

/** Inserts a local writer registration unless one conflicts on its id or credential hash; true when this call inserted it. */
export async function insertLocalWriterRow(exec: SqlExecutor, row: LocalWriterInsert): Promise<boolean> {
  const inserted = await exec.executeRaw<{ id: string }>(`INSERT INTO persistence_local_writers(id,lane,credential_hash,grant_ceiling)
    VALUES($1::uuid,$2,$3,$4::text::jsonb) ON CONFLICT DO NOTHING RETURNING id`, [row.id, row.lane, row.credentialHash, JSON.stringify(row.grant)]);
  return inserted.length > 0;
}

/** Revokes a local writer registration (a second revoke keeps the first time); true when the registration exists. */
export async function revokeLocalWriterRow(exec: SqlExecutor, id: string): Promise<boolean> {
  const rows = await exec.executeRaw('UPDATE persistence_local_writers SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1::uuid RETURNING id', [id]);
  return rows.length === 1;
}

/** A local writer replacement: the registration file's old id and credential hash, and the next registration of the same lane. */
export interface LocalWriterRotation { oldId: string; oldCredentialHash: string; next: LocalWriterInsert }

/**
 * Replaces a local writer on the caller's transaction (persistence/identity.ts rotateLocalWriter): locks the old row and,
 * unless it is registered to another lane or credential, inserts the next registration and revokes the old one. False,
 * with nothing written, on that mismatch; the caller throws, so its transaction rolls back as before. The statements and
 * parameters are the ones rotateLocalWriter sent through `executeRaw`.
 */
export async function rotateLocalWriterRow(exec: SqlExecutor, rotation: LocalWriterRotation): Promise<boolean> {
  const { oldId, next } = rotation;
  const [prior] = await exec.executeRaw<{ credential_hash: string; lane: string }>(
    'SELECT credential_hash,lane FROM persistence_local_writers WHERE id=$1::uuid FOR UPDATE', [oldId]);
  if (prior && (prior.lane !== next.lane || prior.credential_hash !== rotation.oldCredentialHash)) return false;
  await exec.executeRaw(`INSERT INTO persistence_local_writers(id,lane,credential_hash,grant_ceiling)
        VALUES($1::uuid,$2,$3,$4::text::jsonb)`, [next.id, next.lane, next.credentialHash, JSON.stringify(next.grant)]);
  await exec.executeRaw('UPDATE persistence_local_writers SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1::uuid', [oldId]);
  return true;
}

export interface LocalWriterListRow { id: string; lane: string; grant_ceiling: LocalGrant; revoked_at: Date | null; created_at: Date }

export async function listLocalWriters(exec: LegacyUnscopedRead, opts: { before: string | null; limit: number }): Promise<LocalWriterListRow[]> {
  return exec.executeRaw<LocalWriterListRow>(`SELECT id,lane,grant_ceiling,revoked_at,created_at FROM persistence_local_writers
      WHERE ($1::uuid IS NULL OR id<$1::uuid) ORDER BY id DESC LIMIT $2`, [opts.before, opts.limit]);
}
