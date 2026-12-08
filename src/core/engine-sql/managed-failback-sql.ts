/**
 * The old primary's side of a managed failback (src/core/engine-swap/managed-failback.ts) that is plain, constant SQL: the
 * identity and publication columns the preconditions compare, each source's incarnation, the primary page ids of a set of
 * `(source, slug)` pairs, the two id sequences, and the mode record. PGLite and Postgres run them through `executeRaw`. The
 * statements that depend on a relation's columns stay in the engine-swap module, which builds them from the catalog.
 */
import type { BrainEngine } from '../engine.ts';
import { disableRowSecurityForTransaction } from './managed-carry-reads.ts';

type Db = Pick<BrainEngine, 'executeRaw'>;
type Text = Record<string, string | null>;

/** Exact login ownership, not membership, SUPERUSER, BYPASSRLS, or SET ROLE. Returns no owner names or content. */
export async function verifyFailbackDatabaseOwner(db: Db): Promise<boolean> {
  const [row] = await db.executeRaw<{ owned: boolean }>(`SELECT
    session_user = current_user AND current_user = pg_catalog.pg_get_userbyid(d.datdba)
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
      AND (c.relowner <> d.datdba OR pg_catalog.row_security_active(c.oid))) AS owned
    FROM pg_catalog.pg_database d WHERE d.datname = current_database()`);
  return row?.owned === true;
}

/** Connection identity only; never returned to the caller or recorded in evidence. */
export async function failbackDatabaseIdentity(db: Db): Promise<string> {
  const [row] = await db.executeRaw<{ identity: string }>(`SELECT current_database() || ':' ||
    COALESCE(inet_server_addr()::text, 'local') || ':' || COALESCE(inet_server_port()::text, 'local') || ':' ||
    (SELECT brain_id::text FROM persistence_brain WHERE singleton = 1) AS identity`);
  if (!row?.identity) throw new Error('failback owner identity unavailable');
  return row.identity;
}

/**
 * The primary's `persistence_brain` identity and publication columns as text (an empty object when the row is missing).
 * The cutoff is ISO-8601 in UTC whatever the session's TimeZone and DateStyle.
 */
export async function readBrainIdentityText(db: Db): Promise<Text> {
  const [row] = await db.executeRaw<Text>(`SELECT brain_id::text AS brain_id,
      to_char(writer_version_cutoff AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS writer_version_cutoff,
      writer_protocol_floor::text AS writer_protocol_floor, skill_bundles_enabled::text AS skill_bundles_enabled FROM persistence_brain WHERE singleton = 1`);
  return row ?? {};
}

/** Every source id with its current incarnation, archived sources included. */
export async function readSourceIncarnations(db: Db): Promise<Array<{ id: string; incarnation: string }>> {
  return db.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation::text AS incarnation FROM sources');
}

/** The page id (as text) of each `(source_id, slug)` pair whose page exists and is not deleted. */
export async function readPageIdsBySlug(db: Db, sourceIds: readonly string[], slugs: readonly string[]): Promise<Array<{ source_id: string; slug: string; id: string }>> {
  return db.executeRaw<{ source_id: string; slug: string; id: string }>(
    'SELECT p.source_id, p.slug, p.id::text AS id FROM pages p JOIN unnest($1::text[], $2::text[]) AS t(source_id, slug) ON p.source_id = t.source_id AND p.slug = t.slug WHERE p.deleted_at IS NULL',
    [[...sourceIds], [...slugs]]);
}

/** Raises the request sequence and the effect id sequence to at least the largest value the carried rows hold. */
export async function raiseManagedIdSequences(db: Db): Promise<void> {
  await db.executeRaw(`SELECT setval('persistence_requests_sequence_seq', GREATEST((SELECT COALESCE(max(sequence), 1) FROM persistence_requests), (SELECT last_value FROM persistence_requests_sequence_seq), 1))`);
  await db.executeRaw(`SELECT setval('persistence_effects_id_seq', GREATEST((SELECT COALESCE(max(id), 1) FROM persistence_effects), (SELECT last_value FROM persistence_effects_id_seq), 1))`);
}

/** Locks the mode record for this transaction, then sets the three columns a mode change owns. Identity and publication are left as they are. */
export async function writeModeRecordText(db: Db, mode: { enabled: string | null; mode_epoch: string | null; activated_at: string | null }): Promise<void> {
  await db.executeRaw('SELECT 1 FROM persistence_brain WHERE singleton = 1 FOR UPDATE');
  await db.executeRaw('UPDATE persistence_brain SET enabled = $1::text::boolean, mode_epoch = $2::text::bigint, activated_at = $3::text::timestamptz WHERE singleton = 1',
    [mode.enabled, mode.mode_epoch, mode.activated_at]);
}

/**
 * Registers protocol 2 for each listed worktree that is active, at its current owner and owner epoch: the request
 * trigger (gbrain_guard_request_protocol) refuses a skill-bundle request row whose worktree has no such registration.
 */
export async function registerWriterProtocols(db: Db, worktreeIds: readonly string[]): Promise<void> {
  if (!worktreeIds.length) return;
  await db.executeRaw(`INSERT INTO persistence_writer_protocols (worktree_id, host_id, owner_epoch, protocol_version)
      SELECT w.id, w.owner_host_id, w.owner_epoch, 2 FROM persistence_worktrees w WHERE w.id = ANY($1::uuid[]) AND w.state = 'active'
    ON CONFLICT (worktree_id, host_id) DO UPDATE SET owner_epoch = EXCLUDED.owner_epoch, protocol_version = 2, registered_at = now()`, [[...worktreeIds]]);
}

/** Runs `fn` in a transaction that sees every row: a read a row-security policy would filter fails instead of returning fewer rows. */
export async function withEveryRow<T>(engine: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return engine.transaction(async tx => {
    await disableRowSecurityForTransaction(tx);
    return fn(tx);
  });
}
