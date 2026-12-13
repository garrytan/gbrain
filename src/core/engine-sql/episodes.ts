import type { BrainEngine } from '../engine.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { digest, failure } from '../episodes/validate.ts';
import type { EpisodeObservation, EpisodeScope } from '../episodes/types.ts';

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
  daily: { day: string; bytes: number; events: number };
  inputs: Record<string, EpisodeProgress>;
  next: number;
  manifest?: string;
  finished?: boolean;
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
    const [row] = await this.db.executeRaw<{incarnation: string; archived: boolean}>(
      'SELECT incarnation,archived FROM sources WHERE id=$1 FOR UPDATE', [source]);
    if (!row || row.archived) throw failure('episodes_unavailable');
    return row.incarnation;
  }

  async enrollment(source: string, lock: 'read' | 'write' | 'purge' = 'read'): Promise<EpisodeEnrollment | null> {
    const [row] = await this.db.executeRaw<EpisodeEnrollment>(
      `SELECT s.id AS source_id, e.*, clock_timestamp() AS clock
       FROM sources s JOIN episode_enrollments e ON s.incarnation=e.source_incarnation
       WHERE s.id=$1 AND (NOT s.archived OR $2)
       ${lock === 'read' ? 'FOR SHARE OF s,e' : 'FOR UPDATE OF s,e'}`, [source, lock === 'purge']);
    return row ? { ...row, revision: Number(row.revision), removal_epoch: Number(row.removal_epoch), clock: new Date(row.clock).toISOString() } : null;
  }

  async enroll(scope: EpisodeScope, incarnation: string, epoch: string, hash: string, state: EpisodeState) {
    await this.db.executeRaw(
      `INSERT INTO episode_enrollments (source_incarnation,epoch,project,tenant,room,policy_hash,state)
       VALUES ($1,$2,$3,$4,$5,$6,$7::text::jsonb)`,
      [incarnation, epoch, scope.project, scope.tenant, scope.room, hash, JSON.stringify(state)]);
  }

  async save(e: EpisodeEnrollment) {
    const updated = await this.db.executeRaw(
      `UPDATE episode_enrollments SET state=$1::text::jsonb, mode=$2, revision=revision+1, removal_epoch=$3
       WHERE epoch=$4 AND revision=$5 RETURNING revision`,
      [JSON.stringify(e.state), e.mode, e.removal_epoch, e.epoch, e.revision]);
    if (!updated.length) throw failure('episodes_generation_changed');
    e.revision++;
  }

  async append(e: EpisodeEnrollment, rows: EpisodeObservation[]) {
    if (!rows.length) return { inserted: 0, conflicts: 0, bytes: 0 };
    const records = rows.map(row => {
      const { first_available_at: _, ...stable } = row;
      return { event_id: row.event_id, variant_hash: digest(JSON.stringify(stable)), data: row };
    });
    const result = await this.db.executeRaw<{event_id: string; size: number}>(
      `INSERT INTO episode_evidence (epoch,event_id,variant_hash,revision,data,expires_at)
       SELECT $1,event_id,variant_hash,$2,data,$3::timestamptz + $4::int * interval '1 day'
       FROM jsonb_to_recordset($5::text::jsonb) AS x(event_id text,variant_hash text,data jsonb)
       ON CONFLICT DO NOTHING RETURNING event_id,octet_length(data::text) AS size`,
      [e.epoch, e.revision + 1, e.clock, e.state.retention, JSON.stringify(records)]);
    const conflicts = result.length ? await this.db.executeRaw(
      `SELECT event_id FROM episode_evidence WHERE epoch=$1 AND event_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))
       GROUP BY event_id HAVING COUNT(*)>1`, [e.epoch, JSON.stringify(result.map(r => r.event_id))]) : [];
    return { inserted: result.length, conflicts: conflicts.length, bytes: result.reduce((n, r) => n + Number(r.size), 0) };
  }

  async read(e: EpisodeEnrollment, revision: number) {
    const rows = await this.db.executeRaw<{data: EpisodeObservation}>(
      `SELECT data FROM episode_evidence WHERE epoch=$1 AND revision <= $2 AND expires_at > $3::timestamptz
       ORDER BY revision,event_id,variant_hash LIMIT 50001`, [e.epoch, revision, e.clock]);
    if (rows.length > 50000) throw failure('episodes_limit');
    return rows.map(r => r.data);
  }

  async stats(e: EpisodeEnrollment, revision = e.revision) {
    const [row] = await this.db.executeRaw<{count: number; bytes: number; expiry: string | null}>(
      `SELECT count(*)::int AS count,coalesce(sum(octet_length(data::text)),0)::bigint AS bytes,min(expires_at) AS expiry
       FROM episode_evidence WHERE epoch=$1 AND revision <= $2 AND expires_at > $3::timestamptz`, [e.epoch, revision, e.clock]);
    return { count: Number(row.count), bytes: Number(row.bytes), expiry: row.expiry ? new Date(row.expiry).toISOString() : null };
  }

  async prune(e: EpisodeEnrollment) {
    const removed = await this.db.executeRaw(
      `DELETE FROM episode_evidence WHERE ctid IN
       (SELECT ctid FROM episode_evidence WHERE epoch=$1 AND expires_at <= $2::timestamptz LIMIT 500)
       RETURNING event_id`, [e.epoch, e.clock]);
    if (removed.length) e.removal_epoch++;
    return removed.length;
  }

  async purge(e: EpisodeEnrollment) {
    await this.db.executeRaw('DELETE FROM episode_enrollments WHERE epoch=$1 AND source_incarnation=$2', [e.epoch, e.source_incarnation]);
  }
}

export function episodeTransaction<T>(engine: BrainEngine, run: (store: EpisodeStore) => Promise<T>) {
  if (lacksRawSql(engine)) throw failure('episodes_unsupported');
  return engine.transaction(tx => run(new EpisodeStore(tx)));
}
