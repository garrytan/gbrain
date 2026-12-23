/**
 * Shared SQL statements for Reference Libraries (v360).
 *
 * Single SQL source for both PGLite and PostgreSQL without violating the
 * raw-SQL ratchet outside engine-sql/. On RustEngine, executeRaw rejects
 * fail-closed with engine_capability_missing ('raw_sql') per R179.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { isReadOnlyEngine, ReadOnlyEngineViolationError } from '../read-only-state.ts';
import { unboundReadRule } from '../access/unbound-read-rule.ts';
import { readServesPolicy } from '../search/private-visibility.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';

export type LibrarySqlExec = Pick<BrainEngine, 'executeRaw'>;

export interface RawLibraryRow {
  library_id: string;
  library_slug: string;
  title: string;
  backend: 's3' | 'local';
  endpoint: string | null;
  region: string | null;
  bucket: string | null;
  prefix: string;
  local_path: string | null;
  credential_ref: string | null;
  adapter_id: string;
  manifest_path: string | null;
  status: 'attached' | 'disconnected';
  access_epoch: number | string;
  disconnect_epoch: number | string;
  active_snapshot_id: string | null;
  metadata_json: unknown;
  attached_at: unknown;
  updated_at: unknown;
  disconnected_at: unknown;
}

export interface RawLibraryGrantRow {
  library_id: string;
  principal: string;
  granted_by: string | null;
  granted_at: unknown;
  revoked_at: unknown;
  revoked_by: string | null;
}

export interface RawLibrarySessionTaintRow {
  session_id: string;
  library_slug: string;
  tainted_from_ts: unknown;
  updated_at: unknown;
}

export interface UpsertLibraryParams {
  libraryId: string;
  librarySlug: string;
  title: string;
  backend: 's3' | 'local';
  endpoint: string | null;
  region: string | null;
  bucket: string | null;
  prefix: string;
  localPath: string | null;
  credentialRef: string | null;
  adapterId: string;
  manifestPath: string | null;
  metadataJson: Record<string, unknown>;
}

export async function selectLibraryByIdOrSlug(
  exec: LibrarySqlExec,
  idOrSlug: string,
): Promise<RawLibraryRow | null> {
  const rows = await exec.executeRaw(
    `SELECT library_id, library_slug, title, backend, endpoint, region, bucket, prefix,
            local_path, credential_ref, adapter_id, manifest_path, status, access_epoch,
            disconnect_epoch, active_snapshot_id, metadata_json, attached_at, updated_at,
            disconnected_at
       FROM libraries
      WHERE library_id = $1 OR library_slug = $1
      LIMIT 1`,
    [idOrSlug],
  );
  return (rows[0] as unknown as RawLibraryRow | undefined) ?? null;
}

export async function selectAllLibraries(
  exec: LibrarySqlExec,
  opts?: { includeDisconnected?: boolean },
): Promise<RawLibraryRow[]> {
  if (opts?.includeDisconnected) {
    return (await exec.executeRaw(
      `SELECT library_id, library_slug, title, backend, endpoint, region, bucket, prefix,
              local_path, credential_ref, adapter_id, manifest_path, status, access_epoch,
              disconnect_epoch, active_snapshot_id, metadata_json, attached_at, updated_at,
              disconnected_at
         FROM libraries
        ORDER BY library_slug ASC`,
      [],
    )) as unknown as RawLibraryRow[];
  }
  return (await exec.executeRaw(
    `SELECT library_id, library_slug, title, backend, endpoint, region, bucket, prefix,
            local_path, credential_ref, adapter_id, manifest_path, status, access_epoch,
            disconnect_epoch, active_snapshot_id, metadata_json, attached_at, updated_at,
            disconnected_at
       FROM libraries
      WHERE status = 'attached'
      ORDER BY library_slug ASC`,
    [],
  )) as unknown as RawLibraryRow[];
}

/**
 * Set by the statement that attaches a library and never cleared. A search reads it with the config
 * rows it already loads, so a brain that never attached a library runs no statement on `libraries`.
 */
export const LIBRARIES_ATTACHED_KEY = 'libraries.attached';

export async function insertLibraryRow(
  exec: LibrarySqlExec,
  p: UpsertLibraryParams,
): Promise<RawLibraryRow> {
  const rows = await exec.executeRaw(
    `WITH marker AS (
      INSERT INTO config (key, value) VALUES ('libraries.attached', 'true')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    )
    INSERT INTO libraries (
      library_id, library_slug, title, backend, endpoint, region, bucket, prefix,
      local_path, credential_ref, adapter_id, manifest_path, status, access_epoch,
      disconnect_epoch, metadata_json
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8,
      $9, $10, $11, $12, 'attached', 1,
      0, $13::text::jsonb
    )
    RETURNING library_id, library_slug, title, backend, endpoint, region, bucket, prefix,
              local_path, credential_ref, adapter_id, manifest_path, status, access_epoch,
              disconnect_epoch, active_snapshot_id, metadata_json, attached_at, updated_at,
              disconnected_at`,
    [
      p.libraryId,
      p.librarySlug,
      p.title,
      p.backend,
      p.endpoint,
      p.region,
      p.bucket,
      p.prefix,
      p.localPath,
      p.credentialRef,
      p.adapterId,
      p.manifestPath,
      JSON.stringify(p.metadataJson),
    ],
  );
  return rows[0] as unknown as RawLibraryRow;
}

export async function reconnectLibraryRow(
  exec: LibrarySqlExec,
  p: UpsertLibraryParams,
): Promise<RawLibraryRow | null> {
  const rows = await exec.executeRaw(
    `WITH l AS (
       UPDATE libraries
          SET title = $3,
              backend = $4,
              endpoint = $5,
              region = $6,
              bucket = $7,
              prefix = $8,
              local_path = $9,
              credential_ref = $10,
              adapter_id = $11,
              manifest_path = $12,
              status = 'attached',
              access_epoch = access_epoch + 1,
              active_snapshot_id = NULL,
              metadata_json = $13::text::jsonb,
              updated_at = now(),
              disconnected_at = NULL
        WHERE library_id = $1 AND library_slug = $2 AND status = 'disconnected'
        RETURNING library_id, library_slug, title, backend, endpoint, region, bucket, prefix,
                  local_path, credential_ref, adapter_id, manifest_path, status, access_epoch,
                  disconnect_epoch, active_snapshot_id, metadata_json, attached_at, updated_at,
                  disconnected_at
     ),
     revoked_grants AS (
       UPDATE library_grants
          SET revoked_at = COALESCE(revoked_at, now()),
              revoked_by = COALESCE(revoked_by, 'reconnect')
        WHERE library_id IN (SELECT library_id FROM l) AND revoked_at IS NULL
        RETURNING library_id
     ),
     marker AS (
       INSERT INTO config (key, value) SELECT 'libraries.attached', 'true' FROM l
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
     )
     SELECT * FROM l`,
    [
      p.libraryId,
      p.librarySlug,
      p.title,
      p.backend,
      p.endpoint,
      p.region,
      p.bucket,
      p.prefix,
      p.localPath,
      p.credentialRef,
      p.adapterId,
      p.manifestPath,
      JSON.stringify(p.metadataJson),
    ],
  );
  return (rows[0] as unknown as RawLibraryRow | undefined) ?? null;
}

export async function updateLibraryActiveSnapshot(
  exec: LibrarySqlExec,
  libraryId: string,
  snapshotId: string,
  expectedDisconnectEpoch: number,
  metadataPatch?: Record<string, unknown>,
): Promise<RawLibraryRow | null> {
  const rows = await exec.executeRaw(
    `UPDATE libraries
        SET active_snapshot_id = $2,
            metadata_json = CASE WHEN $4::text IS NULL THEN metadata_json ELSE metadata_json || $4::text::jsonb END,
            updated_at = now()
      WHERE library_id = $1
        AND status = 'attached'
        AND disconnect_epoch = $3
      RETURNING library_id, library_slug, title, backend, endpoint, region, bucket, prefix,
                local_path, credential_ref, adapter_id, manifest_path, status, access_epoch,
                disconnect_epoch, active_snapshot_id, metadata_json, attached_at, updated_at,
                disconnected_at`,
    [libraryId, snapshotId, expectedDisconnectEpoch, metadataPatch ? JSON.stringify(metadataPatch) : null],
  );
  return (rows[0] as unknown as RawLibraryRow | undefined) ?? null;
}

/**
 * Atomically disconnect a library and revoke every grant on it in the same transaction,
 * advancing both access_epoch and disconnect_epoch so running processes fail closed immediately.
 */
export async function disconnectLibraryRows(
  exec: LibrarySqlExec,
  libraryId: string,
  actor: string,
): Promise<RawLibraryRow | null> {
  const rows = await exec.executeRaw(
    `WITH revoked_grants AS (
        UPDATE library_grants
           SET revoked_at = COALESCE(revoked_at, now()),
               revoked_by = COALESCE(revoked_by, $2)
         WHERE library_id = $1 AND revoked_at IS NULL
         RETURNING library_id
     )
     UPDATE libraries
        SET status = 'disconnected',
            access_epoch = access_epoch + 1,
            disconnect_epoch = disconnect_epoch + 1,
            active_snapshot_id = NULL,
            disconnected_at = now(),
            updated_at = now()
      WHERE library_id = $1
      RETURNING library_id, library_slug, title, backend, endpoint, region, bucket, prefix,
                local_path, credential_ref, adapter_id, manifest_path, status, access_epoch,
                disconnect_epoch, active_snapshot_id, metadata_json, attached_at, updated_at,
                disconnected_at`,
    [libraryId, actor],
  );
  return (rows[0] as unknown as RawLibraryRow | undefined) ?? null;
}

export async function upsertLibraryGrantRow(
  exec: LibrarySqlExec,
  libraryId: string,
  principal: string,
  grantedBy: string,
): Promise<{ grant: RawLibraryGrantRow; accessEpoch: number } | null> {
  const rows = await exec.executeRaw(
    `WITH l AS (
       UPDATE libraries
          SET access_epoch = access_epoch + 1,
              updated_at = now()
        WHERE library_id = $1 AND status = 'attached'
        RETURNING library_id, access_epoch
     ),
     g AS (
       INSERT INTO library_grants (library_id, principal, granted_by, granted_at, revoked_at, revoked_by)
       SELECT l.library_id, $2, $3, now(), NULL, NULL FROM l
       ON CONFLICT (library_id, principal) DO UPDATE
         SET granted_by = EXCLUDED.granted_by,
             granted_at = now(),
             revoked_at = NULL,
             revoked_by = NULL
       RETURNING library_id, principal, granted_by, granted_at, revoked_at, revoked_by
     )
     SELECT g.library_id, g.principal, g.granted_by, g.granted_at, g.revoked_at, g.revoked_by,
            l.access_epoch
       FROM g
       JOIN l ON l.library_id = g.library_id`,
    [libraryId, principal, grantedBy],
  );
  const row = rows[0] as unknown as (RawLibraryGrantRow & { access_epoch?: number | string }) | undefined;
  if (!row) return null;
  return {
    grant: row as RawLibraryGrantRow,
    accessEpoch: Number(row.access_epoch ?? 1),
  };
}

export async function revokeLibraryGrantRow(
  exec: LibrarySqlExec,
  libraryId: string,
  principal: string,
  revokedBy: string,
): Promise<{ revoked: boolean; accessEpoch: number }> {
  const rows = await exec.executeRaw(
    `WITH u AS (
       UPDATE library_grants
          SET revoked_at = now(),
              revoked_by = $3
        WHERE library_id = $1 AND principal = $2 AND revoked_at IS NULL
        RETURNING library_id
     ),
     l AS (
       UPDATE libraries
          SET access_epoch = access_epoch + 1,
              updated_at = now()
        WHERE library_id = $1
        RETURNING access_epoch
     )
     SELECT (SELECT count(*) FROM u) AS revoked_count, l.access_epoch FROM l`,
    [libraryId, principal, revokedBy],
  );
  const row = rows[0] as { revoked_count?: number | string; access_epoch?: number | string } | undefined;
  return {
    revoked: Number(row?.revoked_count ?? 0) > 0,
    accessEpoch: Number(row?.access_epoch ?? 1),
  };
}

export async function selectActiveLibraryGrantsForIds(
  exec: LibrarySqlExec,
  libraryIds: readonly string[],
): Promise<Map<string, RawLibraryGrantRow[]>> {
  const byLib = new Map<string, RawLibraryGrantRow[]>();
  if (libraryIds.length === 0) return byLib;
  const rows = (await exec.executeRaw(
    `SELECT library_id, principal, granted_by, granted_at, revoked_at, revoked_by
       FROM library_grants
      WHERE library_id = ANY($1::text[]) AND revoked_at IS NULL
      ORDER BY library_id ASC, principal ASC`,
    [libraryIds],
  )) as unknown as RawLibraryGrantRow[];
  for (const r of rows) {
    let arr = byLib.get(r.library_id);
    if (!arr) {
      arr = [];
      byLib.set(r.library_id, arr);
    }
    arr.push(r);
  }
  return byLib;
}

export async function selectLibraryGrants(
  exec: LibrarySqlExec,
  libraryId: string,
  opts?: { includeRevoked?: boolean },
): Promise<RawLibraryGrantRow[]> {
  if (opts?.includeRevoked) {
    return (await exec.executeRaw(
      `SELECT library_id, principal, granted_by, granted_at, revoked_at, revoked_by
         FROM library_grants WHERE library_id = $1 ORDER BY principal ASC`,
      [libraryId],
    )) as unknown as RawLibraryGrantRow[];
  }
  return (await exec.executeRaw(
    `SELECT library_id, principal, granted_by, granted_at, revoked_at, revoked_by
       FROM library_grants WHERE library_id = $1 AND revoked_at IS NULL ORDER BY principal ASC`,
    [libraryId],
  )) as unknown as RawLibraryGrantRow[];
}

export async function selectAttachedLibrariesForPrincipals(
  exec: LibrarySqlExec,
  principals: readonly string[],
): Promise<RawLibraryRow[]> {
  if (principals.length === 0) return [];
  const rows = await exec.executeRaw(
    `SELECT DISTINCT l.library_id, l.library_slug, l.title, l.backend, l.endpoint, l.region,
            l.bucket, l.prefix, l.local_path, l.credential_ref, l.adapter_id, l.manifest_path,
            l.status, l.access_epoch, l.disconnect_epoch, l.active_snapshot_id, l.metadata_json,
            l.attached_at, l.updated_at, l.disconnected_at
       FROM libraries l
       JOIN library_grants g ON g.library_id = l.library_id
      WHERE l.status = 'attached'
        AND g.revoked_at IS NULL
        AND g.principal = ANY($1::text[])
      ORDER BY l.library_slug ASC`,
    [principals],
  );
  return rows as unknown as RawLibraryRow[];
}

export async function selectGlobalLibraryEpoch(exec: LibrarySqlExec): Promise<number> {
  const rows = await exec.executeRaw(
    `SELECT COALESCE(SUM(access_epoch), 0) AS total_epoch FROM libraries`,
    [],
  );
  return Number((rows[0] as { total_epoch?: number | string } | undefined)?.total_epoch ?? 0);
}

export function sanitizeLibraryTaintSessionId(sessionId: string): string {
  const s = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120);
  return s && !/^\.+$/.test(s) ? s : '';
}

function taintSessionIdVariants(sessionId: string): string[] {
  const out = new Set<string>();
  if (sessionId) out.add(sessionId);
  const corpusSafe = sanitizeLibraryTaintSessionId(sessionId);
  if (corpusSafe && corpusSafe !== 'unknown') out.add(corpusSafe);
  const hookSafe = corpusSafe.replace(/^-+/, '');
  if (hookSafe && hookSafe !== 'unknown' && !/^\.+$/.test(hookSafe)) out.add(hookSafe);
  return [...out];
}

export async function upsertLibrarySessionTaintRow(
  exec: LibrarySqlExec,
  sessionId: string,
  librarySlug: string,
  taintedAtIso?: string,
): Promise<RawLibrarySessionTaintRow> {
  const sql = `INSERT INTO library_session_taint (session_id, library_slug, tainted_from_ts, updated_at)
     VALUES ($1, $2, COALESCE($3::timestamptz, now()), now())
     ON CONFLICT (session_id, library_slug) DO UPDATE
       SET tainted_from_ts = LEAST(library_session_taint.tainted_from_ts, EXCLUDED.tainted_from_ts),
           updated_at = now()
     RETURNING session_id, library_slug, tainted_from_ts, updated_at`;
  const primary = await exec.executeRaw(sql, [sessionId, librarySlug, taintedAtIso ?? null]);
  for (const alias of taintSessionIdVariants(sessionId)) {
    if (alias === sessionId) continue;
    await exec.executeRaw(sql, [alias, librarySlug, taintedAtIso ?? null]);
  }
  return primary[0] as unknown as RawLibrarySessionTaintRow;
}

export async function selectAllTaintedSessionIds(
  exec: LibrarySqlExec,
): Promise<Set<string>> {
  const rows = await exec.executeRaw(
    `SELECT DISTINCT session_id FROM library_session_taint`,
    [],
  );
  const ids = new Set<string>();
  for (const r of rows) {
    const raw = String((r as { session_id?: unknown }).session_id ?? '');
    if (!raw) continue;
    for (const v of taintSessionIdVariants(raw)) ids.add(v);
  }
  return ids;
}

export async function selectSessionTaintsBySessionId(
  exec: LibrarySqlExec,
  sessionId: string,
): Promise<RawLibrarySessionTaintRow[]> {
  const variants = taintSessionIdVariants(sessionId);
  if (variants.length === 0) return [];
  return (await exec.executeRaw(
    `SELECT DISTINCT ON (library_slug) session_id, library_slug, tainted_from_ts, updated_at
       FROM library_session_taint
      WHERE session_id = ANY($1::text[])
      ORDER BY library_slug ASC, tainted_from_ts ASC`,
    [variants],
  )) as unknown as RawLibrarySessionTaintRow[];
}

export async function recordLibrarySessionTaintSafe(
  exec: LibrarySqlExec,
  sessionId: string,
  librarySlug: string,
): Promise<void> {
  if (isReadOnlyEngine(exec) || typeof exec.executeRaw !== 'function') return;
  await upsertLibrarySessionTaintRow(exec, sessionId, librarySlug).catch((e) => {
    rethrowCapabilityRefusal(e);
    if (e instanceof ReadOnlyEngineViolationError) return;
    const pgCode = (e as { code?: unknown } | null)?.code;
    if (pgCode === '25006' || (e instanceof Error && /read[- ]only|read_only_sql_transaction/i.test(e.message))) return;
    if (isMissingSchemaObject(e, 'table', ['library_session_taint'])) return;
    throw e;
  });
}

/** Whether the credential a request came in on still works, by the rules it was let in with: not revoked, deleted or expired, and any member it is bound to still enabled. */
export async function readLibraryCredentialLive(
  exec: Pick<BrainEngine, 'executeRaw'>,
  credential: { kind: 'legacy_token' | 'oauth_client'; id: string; tokenHash: string },
): Promise<boolean> {
  const rows = credential.kind === 'legacy_token'
    ? await exec.executeRaw(`SELECT 1 FROM access_tokens c WHERE c.id::text = $1 AND c.revoked_at IS NULL
        AND (c.member_id IS NULL OR EXISTS (SELECT 1 FROM access_members m WHERE m.id = c.member_id AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL))`, [credential.id])
    : await exec.executeRaw(`SELECT 1 FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
        WHERE t.token_hash = $1 AND t.client_id = $2 AND t.token_type = 'access' AND t.expires_at > extract(epoch FROM now())
          AND c.deleted_at IS NULL
          AND (c.member_id IS NULL OR EXISTS (SELECT 1 FROM access_members m WHERE m.id = c.member_id AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL))`, [credential.tokenHash, credential.id]);
  return rows.length > 0;
}

const wholeBrainSources = (member: SqlFragment) => sqlFragment`FROM sources s WHERE NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)
       AND (NOT EXISTS (SELECT 1 FROM access_member_sources m WHERE m.source_id = s.id)
         OR EXISTS (SELECT 1 FROM access_member_sources m WHERE m.source_id = s.id AND m.member_id = ${member}))`;

/** The sources a connection of `member` would have to read to see the whole brain: every live source except other members' personal ones. */
export async function readWholeBrainSourceIds(exec: Pick<BrainEngine, 'executeRaw'>, member: string): Promise<string[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT s.id ${wholeBrainSources(sqlFragment`${member}`)}`);
  const rows = await exec.executeRaw<{ id: string }>(text, params);
  return rows.map((r) => r.id);
}

/** Whether any of these libraries, or with no slugs any library at all, was ever attached here. A disconnected one keeps its row, so it still counts. */
export async function anyLibraryKnown(exec: BrainEngine, slugs?: readonly string[]): Promise<boolean> {
  // A Rust brain holds no libraries, also when another process serves it and lists its SQL support here.
  if (typeof exec.executeRaw !== 'function' || lacksRawSql(exec) || exec.kind === 'rust') return false;
  try {
    const rows = slugs
      ? await exec.executeRaw(`SELECT 1 FROM libraries WHERE library_slug = ANY($1::text[]) LIMIT 1`, [[...slugs]])
      : await exec.executeRaw(`SELECT 1 FROM libraries LIMIT 1`, []);
    return rows.length > 0;
  } catch (e) {
    rethrowCapabilityRefusal(e);
    if (isMissingSchemaObject(e, 'table', ['libraries'])) return false;
    throw e;
  }
}

/** Whether a library was ever attached here; yes when that can't be read. */
export async function mayHaveLibrary(engine: BrainEngine): Promise<boolean> {
  try {
    return !!await engine.getConfig(LIBRARIES_ATTACHED_KEY) || await anyLibraryKnown(engine);
  } catch {
    return true;
  }
}

/**
 * Everything that lets someone read an attached library over a connection now, as short digests: its grants and
 * visibility (under its slug), and every live token, client, person, group membership, linked id and access setting
 * (under ''), each credential without a member that may read as itself (also one that can name whom it reads for, since it needn't), and, when the owner has a connection limited to a list of
 * sources, what the whole brain is (a new source narrows such a connection).
 * A digest that was there before and is missing now means someone may have lost access. Revoked rows can be
 * deleted, and leaving a group has no date, so only comparing the two finds every loss. The fields left out
 * change without changing what a token or client may read.
 */
export async function readLibraryAccessDigests(exec: LibrarySqlExec): Promise<Record<string, string[]>> {
  const { any, madeBefore } = unboundReadRule(await readServesPolicy(exec));
  const { text, params } = renderFragment(sqlFragment`WITH facts(scope, fact) AS (
       SELECT library_slug, 'library:' || library_id || ':' || COALESCE(metadata_json->>'visibility_scope', '') FROM libraries WHERE status = 'attached'
       UNION ALL SELECT l.library_slug, 'grant:' || g.principal FROM library_grants g JOIN libraries l ON l.library_id = g.library_id
                  WHERE l.status = 'attached' AND g.revoked_at IS NULL
       UNION ALL SELECT '', 'token:' || (to_jsonb(t) - ARRAY['last_used_at', 'name'])::text FROM access_tokens t WHERE t.revoked_at IS NULL
       UNION ALL SELECT '', 'client:' || (to_jsonb(c) - ARRAY['last_used_at', 'client_name', 'surface', 'surface_set_by'])::text FROM oauth_clients c WHERE c.deleted_at IS NULL
       UNION ALL SELECT '', 'member:' || m.id || ':' || m.labelled_only FROM access_members m WHERE m.disabled_at IS NULL AND m.tombstoned_at IS NULL
       UNION ALL SELECT '', 'group:' || group_id || ':' || member_id FROM access_group_members
       UNION ALL SELECT '', 'link:' || system || ':' || external_id || ':' || member_id FROM access_member_links
       UNION ALL SELECT '', 'sources:' || (SELECT string_agg(s.id, ' ' ORDER BY s.id) ${wholeBrainSources(sqlFragment`o.value`)}) FROM config o
                  WHERE o.key = 'access.owner_member' AND EXISTS (SELECT 1 FROM (
                    SELECT member_id, source_grant, source_id, federated_read FROM access_tokens WHERE revoked_at IS NULL
                    UNION ALL SELECT member_id, COALESCE(source_grant, 'unset'), source_id, federated_read FROM oauth_clients WHERE deleted_at IS NULL) c
                    WHERE c.member_id = o.value AND (c.source_grant <> 'default' OR c.source_id IS NOT NULL OR cardinality(c.federated_read) > 0))
       UNION ALL SELECT '', 'unbound:' || c.id FROM (
                    SELECT id::text AS id, extract(epoch FROM date_trunc('milliseconds', created_at)) < ${madeBefore}::float8 AS early, created_at IS NULL AS undated, member_id, reads_unscoped
                      FROM access_tokens WHERE revoked_at IS NULL
                    UNION ALL SELECT client_id, client_id_issued_at < floor(${madeBefore}::float8), client_id_issued_at IS NULL, member_id, reads_unscoped
                      FROM oauth_clients WHERE deleted_at IS NULL) c
                  WHERE c.member_id IS NULL AND c.reads_unscoped IS NULL
                    AND (${any}::boolean OR c.early OR (c.undated AND ${madeBefore}::float8 IS NOT NULL))
       UNION ALL SELECT '', 'setting:' || k || ':' || COALESCE((SELECT value FROM config WHERE key = k), '')
                  FROM unnest(ARRAY['access.owner_member', 'mcp.stdio_member', 'mcp.stdio_may_act_for', 'trust.read_policy']) AS k
     )
     SELECT scope, array_agg(left(md5(fact), 12)) AS digests FROM facts WHERE fact IS NOT NULL GROUP BY scope`);
  const rows = await exec.executeRaw<{ scope: string; digests: string[] }>(text, params);
  return Object.fromEntries(rows.map((r) => [r.scope, r.digests]));
}
