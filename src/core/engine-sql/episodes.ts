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
  historical?: { fingerprint: string; next: number; cursor: Record<string, unknown>; done: boolean; page: number };
  /** Rows and bytes the partition holds, expired rows included, kept by this store for enrollment `revision` (stats). */
  stored?: { events: number; bytes: number; revision: number };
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

  async enroll(scope: EpisodeScope, incarnation: string, epoch: string, hash: string, state: EpisodeState) {
    const occupied = await this.db.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 LIMIT 1', [scope.source_id]);
    if (occupied.length) throw failure('episodes_invalid');
    await this.db.executeRaw(
      `INSERT INTO episode_enrollments (source_incarnation,epoch,project,tenant,room,policy_hash,state)
       VALUES ($1,$2,$3,$4,$5,$6,$7::text::jsonb)`,
      [incarnation, epoch, scope.project, scope.tenant, scope.room, hash, JSON.stringify(state)]);
  }

  async save(e: EpisodeEnrollment) {
    // A save adds and removes no evidence, so totals kept for this revision hold for the next one. A writer that
    // does not keep them leaves them behind its revision, and the next stats() counts again.
    if (e.state.stored?.revision === e.revision) e.state.stored.revision = e.revision + 1;
    const updated = await this.db.executeRaw(
      `UPDATE episode_enrollments SET state=$1::text::jsonb, mode=$2, revision=revision+1, removal_epoch=$3
       WHERE epoch=$4 AND revision=$5 RETURNING revision`,
      [JSON.stringify(e.state), e.mode, e.removal_epoch, e.epoch, e.revision]);
    if (!updated.length) throw failure('episodes_generation_changed');
    e.revision++;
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
    const bytes = result.reduce((n, r) => n + Number(r.size), 0);
    if (e.state.stored?.revision === e.revision) {
      e.state.stored.events += result.length;
      e.state.stored.bytes += bytes;
    }
    return { inserted: result.length, conflicts: conflicts.length, bytes };
  }

  async read(e: EpisodeEnrollment, revision: number) {
    return (await this.snapshot(e, revision)).rows;
  }

  /** Snapshot `revision`: its rows, with their count and earliest expiry (a query's coverage), in one read. */
  async snapshot(e: EpisodeEnrollment, revision: number) {
    const cap = e.state.retained_events ?? 50000;
    const rows = await this.db.executeRaw<{data: EpisodeObservation; expires_at: string | Date}>(
      `SELECT data,expires_at FROM episode_evidence WHERE epoch=$1 AND revision <= $2 AND expires_at > $3::timestamptz
       ORDER BY revision,event_id,variant_hash LIMIT $4`, [e.epoch, revision, e.clock, cap + 1]);
    if (rows.length > cap) throw failure('episodes_limit');
    const expiry = rows.reduce<number | null>((min, r) => {
      const at = new Date(r.expires_at).getTime();
      return min === null || at < min ? at : min;
    }, null);
    return { rows: rows.map(r => r.data), count: rows.length, expiry: expiry === null ? null : new Date(expiry).toISOString() };
  }

  /** Rows and bytes the partition holds, expired rows included: the totals kept for this revision, else one count. */
  private async present(e: EpisodeEnrollment) {
    if (e.state.stored?.revision === e.revision) return e.state.stored;
    const [row] = await this.db.executeRaw<{events: number; bytes: number}>(
      `SELECT count(*)::int AS events,coalesce(sum(octet_length(data::text)),0)::bigint AS bytes FROM episode_evidence WHERE epoch=$1`,
      [e.epoch]);
    return e.state.stored = { events: Number(row.events), bytes: Number(row.bytes), revision: e.revision };
  }

  /**
   * The active rows and bytes: the partition's totals less its expired rows, which prune keeps few. Reads the expired
   * rows and one expiry, not the partition.
   */
  async stats(e: EpisodeEnrollment) {
    const present = await this.present(e);
    const [row] = await this.db.executeRaw<{count: number; bytes: number; expiry: string | null}>(
      `SELECT count(*)::int AS count,coalesce(sum(octet_length(data::text)),0)::bigint AS bytes,
         (SELECT min(expires_at) FROM episode_evidence WHERE epoch=$1 AND expires_at > $2::timestamptz) AS expiry
       FROM episode_evidence WHERE epoch=$1 AND expires_at <= $2::timestamptz`, [e.epoch, e.clock]);
    return { count: present.events - Number(row.count), bytes: present.bytes - Number(row.bytes),
      expiry: row.expiry ? new Date(row.expiry).toISOString() : null };
  }

  async prune(e: EpisodeEnrollment) {
    const [result] = await this.db.executeRaw<{removed: number; bytes: number; sealed: number}>(
      `WITH expired AS (
         DELETE FROM episode_evidence WHERE epoch=$1 AND ctid IN
           (SELECT ctid FROM episode_evidence WHERE epoch=$1 AND expires_at <= $2::timestamptz LIMIT 500)
         RETURNING event_id,octet_length(data::text) AS size
       ), seals AS (
         INSERT INTO episode_replay_seals(epoch,locator)
         SELECT $1, sha256(convert_to($1::text || ':' || event_id,'UTF8')) FROM expired
         ON CONFLICT DO NOTHING RETURNING 1
       ) SELECT (SELECT count(*)::int FROM expired) AS removed,(SELECT coalesce(sum(size),0)::bigint FROM expired) AS bytes,
         (SELECT count(*)::int FROM seals) AS sealed`, [e.epoch, e.clock]);
    if (result.removed) {
      e.removal_epoch++;
      e.state.sealed = (e.state.sealed ?? 0) + result.sealed;
      if (e.state.stored?.revision === e.revision) {
        e.state.stored.events -= result.removed;
        e.state.stored.bytes -= Number(result.bytes);
      }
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
