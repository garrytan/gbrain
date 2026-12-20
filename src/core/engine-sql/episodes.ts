import type { BrainEngine } from '../engine.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { digest, failure } from '../episodes/validate.ts';
import type { EpisodeObservation, EpisodeScope } from '../episodes/types.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { isReadOnlyEngine } from '../read-only-state.ts';
import { topologyPrincipal, lockTopologyPrincipal } from '../persistence/topology-locks.ts';
import { assertNoSourceCleanupClaimForEnableInTx } from './episode-removal.ts';
import { renderFragment, sqlFragment } from './fragment.ts';

export interface EpisodeProgress {
  cursor: Record<string, unknown>;
  stamp: number;
  attempts: number;
  due: number;
  gaps: Record<string, number>;
  last?: Record<string, unknown>;
}

export interface EpisodeState {
  enrolled: string;
  readers: string[];
  retention: number;
  retained_events?: number;
  daily: { day: string; bytes: number; events: number };
  inputs: Record<string, EpisodeProgress>;
  next: number;
  sealed?: number;
  manifest?: string;
  asOf?: string;
  finished?: boolean;
  personal_default?: boolean;
  historical?: { fingerprint: string; next: number; cursor: Record<string, unknown>; done: boolean; page: number };
}

export interface EpisodeEnrollment extends EpisodeScope {
  source_incarnation: string;
  epoch: string;
  mode: 'enabled' | 'disabled' | 'revoked';
  revision: number;
  removal_epoch: number;
  policy_hash: string;
  state: EpisodeState;
  clock: string;
}

export class EpisodeStore {
  constructor(private readonly db: BrainEngine) {
    if (lacksRawSql(db)) throw failure('episodes_unsupported');
  }

  async source(source: string) {
    const gate = await assertNoSourceCleanupClaimForEnableInTx(this.db, { sourceId: source });
    if (!gate.ok) throw failure(gate.reason === 'cleanup_claimed' ? 'episodes_busy' : 'episodes_unavailable');
    return gate.sourceIncarnation;
  }

  async list() {
    return this.db.executeRaw<{ source_id: string; project: string; mode: string }>(
      `SELECT s.id AS source_id,e.project,e.mode FROM episode_enrollments e
       JOIN sources s ON s.incarnation=e.source_incarnation ORDER BY s.id LIMIT 100`);
  }

  async enrollment(source: string, lock: 'read' | 'write' | 'purge' | 'purge-read' = 'read'): Promise<EpisodeEnrollment | null> {
    const includeArchived = lock === 'purge' || lock === 'purge-read';
    const mode = isReadOnlyEngine(this.db)
      ? sqlFragment``
      : lock === 'read' || lock === 'purge-read'
        ? sqlFragment`FOR SHARE OF s,e`
        : sqlFragment`FOR UPDATE OF s,e`;
    const { text, params } = renderFragment(sqlFragment`SELECT s.id AS source_id, e.*, clock_timestamp() AS clock
       FROM sources s JOIN episode_enrollments e ON s.incarnation=e.source_incarnation
       WHERE s.id=${source} AND (NOT s.archived OR ${includeArchived}) ${mode}`);
    const [row] = await this.db.executeRaw<EpisodeEnrollment>(text, params);
    return row ? { ...row, revision: Number(row.revision), removal_epoch: Number(row.removal_epoch), clock: new Date(row.clock).toISOString() } : null;
  }

  async sourceHasAnyPages(sourceId: string): Promise<boolean> {
    const occupied = await this.db.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 LIMIT 1', [sourceId]);
    return occupied.length > 0;
  }

  async setConfig(key: string, value: string): Promise<void> {
    await this.db.setConfig(key, value);
  }

  async enroll(scope: EpisodeScope, incarnation: string, epoch: string, hash: string, state: EpisodeState) {
    if (!(state.personal_default === true && scope.source_id === 'default') && await this.sourceHasAnyPages(scope.source_id)) {
      throw failure('episodes_invalid');
    }
    await this.db.executeRaw(
      `INSERT INTO episode_enrollments (source_incarnation,epoch,project,tenant,room,policy_hash,state)
       VALUES ($1,$2,$3,$4,$5,$6,$7::text::jsonb)`,
      [incarnation, epoch, scope.project, scope.tenant, scope.room, hash, JSON.stringify(state)]);
  }

  async save(e: EpisodeEnrollment, opts?: { policyHash?: string }) {
    const updated = opts?.policyHash !== undefined
      ? await this.db.executeRaw(
          `UPDATE episode_enrollments SET state=$1::text::jsonb, mode=$2, revision=revision+1, removal_epoch=$3, policy_hash=$4
           WHERE epoch=$5 AND revision=$6 RETURNING revision`,
          [JSON.stringify(e.state), e.mode, e.removal_epoch, opts.policyHash, e.epoch, e.revision])
      : await this.db.executeRaw(
          `UPDATE episode_enrollments SET state=$1::text::jsonb, mode=$2, revision=revision+1, removal_epoch=$3
           WHERE epoch=$4 AND revision=$5 RETURNING revision`,
          [JSON.stringify(e.state), e.mode, e.removal_epoch, e.epoch, e.revision]);
    if (!updated.length) throw failure('episodes_generation_changed');
    if (opts?.policyHash !== undefined) e.policy_hash = opts.policyHash;
    e.revision++;
  }

  async clampRetention(e: EpisodeEnrollment, retentionDays: number): Promise<number> {
    const updated = await this.db.executeRaw<{ c: number }>(
      `WITH clamped AS (
         UPDATE episode_evidence
         SET expires_at = LEAST(
           expires_at,
           COALESCE(NULLIF(data->>'first_available_at', '')::timestamptz, $2::timestamptz) + $3::int * interval '1 day',
           $2::timestamptz + $3::int * interval '1 day'
         )
         WHERE epoch = $1
           AND expires_at > LEAST(
             COALESCE(NULLIF(data->>'first_available_at', '')::timestamptz, $2::timestamptz) + $3::int * interval '1 day',
             $2::timestamptz + $3::int * interval '1 day'
           )
         RETURNING 1
       ) SELECT count(*)::int AS c FROM clamped`,
      [e.epoch, e.clock, retentionDays]);
    return Number(updated[0]?.c ?? 0);
  }

  async trimToRetainedLimit(e: EpisodeEnrollment, maxRetained: number): Promise<number> {
    const [result] = await this.db.executeRaw<{ removed: number; sealed: number }>(
      `WITH excess AS (
         DELETE FROM episode_evidence
         WHERE epoch = $1 AND ctid IN (
           SELECT ctid FROM episode_evidence
           WHERE epoch = $1 AND expires_at > $2::timestamptz
           ORDER BY revision DESC, event_id DESC, variant_hash DESC
           OFFSET $3
         )
         RETURNING event_id
       ), seals AS (
         INSERT INTO episode_replay_seals(epoch, locator)
         SELECT $1, sha256(convert_to($1::text || ':' || event_id, 'UTF8')) FROM excess
         ON CONFLICT DO NOTHING RETURNING 1
       ) SELECT (SELECT count(*)::int FROM excess) AS removed, (SELECT count(*)::int FROM seals) AS sealed`,
      [e.epoch, e.clock, maxRetained]);
    if (result.removed) {
      e.removal_epoch++;
      e.state.sealed = (e.state.sealed ?? 0) + result.sealed;
    }
    return result.removed;
  }

  async append(e: EpisodeEnrollment, rows: EpisodeObservation[]) {
    if (!rows.length) return { inserted: 0, conflicts: 0, bytes: 0 };
    if ((e.state.sealed ?? 0) >= 1000000) throw failure('episodes_limit');
    const records = rows.map(row => {
      const { first_available_at: _, ...stable } = row;
      const canonical = JSON.stringify(stable, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
      return { event_id: row.event_id, variant_hash: digest(canonical), data: row };
    });
    const result = await this.db.executeRaw<{event_id: string; size: number}>(
      `INSERT INTO episode_evidence (epoch,event_id,variant_hash,revision,data,expires_at)
       SELECT $1,event_id,variant_hash,$2,data,$3::timestamptz + $4::int * interval '1 day'
       FROM jsonb_to_recordset($5::text::jsonb) AS x(event_id text,variant_hash text,data jsonb)
       WHERE NOT EXISTS (SELECT 1 FROM episode_replay_seals r
         WHERE r.epoch=$1 AND r.locator=sha256(convert_to($1::text || ':' || x.event_id,'UTF8')))
       AND NOT EXISTS (SELECT 1 FROM episode_evidence expired
         WHERE expired.epoch=$1 AND expired.event_id=x.event_id AND expired.expires_at <= $3::timestamptz)
       ON CONFLICT DO NOTHING RETURNING event_id,octet_length(data::text) AS size`,
      [e.epoch, e.revision + 1, e.clock, e.state.retention, JSON.stringify(records)]);
    const conflicts = result.length ? await this.db.executeRaw(
      `SELECT event_id FROM episode_evidence WHERE epoch=$1 AND event_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))
       GROUP BY event_id HAVING COUNT(*)>1`, [e.epoch, JSON.stringify(result.map(r => r.event_id))]) : [];
    return { inserted: result.length, conflicts: conflicts.length, bytes: result.reduce((n, r) => n + Number(r.size), 0) };
  }

  async read(e: EpisodeEnrollment, revision: number) {
    const cap = e.state.retained_events ?? 50000;
    const rows = await this.db.executeRaw<{data: EpisodeObservation}>(
      `SELECT data FROM episode_evidence WHERE epoch=$1 AND revision <= $2 AND expires_at > $3::timestamptz
       ORDER BY revision,event_id,variant_hash LIMIT $4`, [e.epoch, revision, e.clock, cap + 1]);
    if (rows.length > cap) throw failure('episodes_limit');
    return rows.map(r => r.data);
  }

  async stats(e: EpisodeEnrollment, revision = e.revision) {
    const [row] = await this.db.executeRaw<{count: number; bytes: number; expiry: string | null}>(
      `SELECT count(*)::int AS count,coalesce(sum(octet_length(data::text)),0)::bigint AS bytes,min(expires_at) AS expiry
       FROM episode_evidence WHERE epoch=$1 AND revision <= $2 AND expires_at > $3::timestamptz`, [e.epoch, revision, e.clock]);
    return { count: Number(row.count), bytes: Number(row.bytes), expiry: row.expiry ? new Date(row.expiry).toISOString() : null };
  }

  async hasExpired(e: EpisodeEnrollment): Promise<boolean> {
    const rows = await this.db.executeRaw(
      'SELECT 1 FROM episode_evidence WHERE epoch=$1 AND expires_at <= $2::timestamptz LIMIT 1',
      [e.epoch, e.clock],
    );
    return rows.length > 0;
  }

  async prune(e: EpisodeEnrollment) {
    const [result] = await this.db.executeRaw<{removed: number; sealed: number}>(
      `WITH expired AS (
         DELETE FROM episode_evidence WHERE epoch=$1 AND ctid IN
           (SELECT ctid FROM episode_evidence WHERE epoch=$1 AND expires_at <= $2::timestamptz LIMIT 500)
         RETURNING event_id
       ), seals AS (
         INSERT INTO episode_replay_seals(epoch,locator)
         SELECT $1, sha256(convert_to($1::text || ':' || event_id,'UTF8')) FROM expired
         ON CONFLICT DO NOTHING RETURNING 1
       ) SELECT (SELECT count(*)::int FROM expired) AS removed, (SELECT count(*)::int FROM seals) AS sealed`, [e.epoch, e.clock]);
    if (result.removed) {
      e.removal_epoch++;
      e.state.sealed = (e.state.sealed ?? 0) + result.sealed;
    }
    return result.removed;
  }

  async purge(e: EpisodeEnrollment) {
    await this.db.executeRaw('DELETE FROM episode_enrollments WHERE epoch=$1 AND source_incarnation=$2', [e.epoch, e.source_incarnation]);
  }
}

export function episodeTransaction<T>(engine: BrainEngine, run: (store: EpisodeStore) => Promise<T>) {
  if (lacksRawSql(engine)) throw failure('episodes_unsupported');
  return engine.transaction(tx => run(new EpisodeStore(tx)));
}

export async function episodeOwner(engine: BrainEngine) {
  if (lacksRawSql(engine)) throw failure('episodes_unsupported');
  if (!await managedPersistenceEnabled(engine)) return;
  try {
    const id = await topologyPrincipal(engine);
    const grant = (await engine.readLocalWriterRow(id))?.grant_ceiling;
    if (!grant || !grant.sourceIds.includes('*') || grant.operations !== null || grant.slugPrefixes !== null ||
      !grant.scopes.includes('read') || !grant.scopes.includes('write')) throw failure('episodes_owner_required');
    return id;
  } catch { throw failure('episodes_owner_required'); }
}

export async function episodeWriter<T>(engine: BrainEngine, run: (store: EpisodeStore) => Promise<T>) {
  const principal = await episodeOwner(engine);
  return engine.transaction(async tx => {
    if (principal) await lockTopologyPrincipal(tx, principal);
    else if (await managedPersistenceEnabled(tx)) throw failure('episodes_owner_required');
    return run(new EpisodeStore(tx));
  });
}
