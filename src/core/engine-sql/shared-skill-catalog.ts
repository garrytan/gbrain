/**
 * The revision and policy-history reads behind the shared skill catalog (shared-skills/catalog.ts, shared-skills/policy.ts).
 *
 * `sharedSkillCatalogStore` (BrainEngine) returns narrow reads with the row shapes those files decide on, so every
 * authorization check and refusal stays there. Called on a transaction engine, every read runs in that transaction.
 * Nothing here writes, and no read filters by caller: a row is never proof that the caller may see it.
 */
import type { BrainEngine } from '../engine.ts';
import type { SharedSkillFile, SharedSkillPolicy, SharedSkillSelector, StoredSkillFile, StoredSkillRevision } from '../shared-skills/model.ts';

type RawSql = Pick<BrainEngine, 'executeRaw'>;

/** One exact revision of one skill in one incarnation of its source. */
export interface SkillRevisionKey { source_id: string; source_incarnation: string; pack_id: string; name: string; revision: string }
/** A revision's files without their content. */
export interface SkillRevisionFilesRow extends SkillRevisionKey { files: SharedSkillFile[] | null }
/** A retained revision's metadata, and its files without content. */
export interface SkillRevisionManifestRow extends SkillRevisionKey { metadata: StoredSkillRevision['metadata']; files: Omit<StoredSkillFile, 'content'>[] }
/** A stored revision, its source's current incarnation, and whether its head is deleted (null when the head is gone). */
export interface PinnedSkillRevisionRow {
  source_id: string; source_incarnation: string; current_incarnation: string;
  metadata: StoredSkillRevision['metadata']; head_deleted: boolean | null;
}
/** A policy a source has had, with the epoch it replaced. */
export interface SkillPolicyAuditRow { policy: SharedSkillPolicy; previous_epoch: string }

export interface SharedSkillCatalogStore {
  /** The files of each named revision, without content. */
  listRevisionFiles(revisions: readonly string[]): Promise<SkillRevisionFilesRow[]>;
  /** The exact retained revision with its files' content; null when it was deleted, pruned or never existed. */
  readRevision(key: SkillRevisionKey): Promise<StoredSkillRevision | null>;
  /** The metadata of each named revision that is retained, and its files without content. */
  listRevisionManifests(revisions: readonly string[]): Promise<SkillRevisionManifestRow[]>;
  /** The revision in one of `sourceIds` that is not archived, whatever became of its head; `key` narrows it by the fields it names. */
  findPinnedRevision(revision: string, sourceIds: readonly string[], key: SharedSkillSelector): Promise<PinnedSkillRevisionRow | null>;
  /** The incarnation of a source that is not archived. */
  readLiveSourceIncarnation(sourceId: string): Promise<string | null>;
  /** The source incarnation's latest 100 audited policies, newest first. */
  listPolicyAudit(sourceId: string, sourceIncarnation: string): Promise<SkillPolicyAuditRow[]>;
}

/** `sharedSkillCatalogStore()` on PGLite and Postgres: the store over `exec` (a transaction engine runs every read in it). */
export async function sharedSkillCatalogStore(exec: RawSql): Promise<SharedSkillCatalogStore> {
  return {
    async listRevisionFiles(revisions) {
      return exec.executeRaw<SkillRevisionFilesRow>(
        `SELECT r.source_id,r.source_incarnation,r.pack_id,r.name,r.revision,(SELECT jsonb_agg(f.value - 'content') FROM jsonb_array_elements(r.files) f) AS files
     FROM shared_skill_revisions r WHERE r.revision=ANY($1::uuid[])`, [[...revisions]]);
    },
    async readRevision(key) {
      const [row] = await exec.executeRaw<StoredSkillRevision>(`SELECT * FROM shared_skill_revisions
    WHERE source_id=$1 AND source_incarnation=$2::uuid AND pack_id=$3 AND name=$4 AND revision=$5::uuid AND NOT deleted`,
      [key.source_id, key.source_incarnation, key.pack_id, key.name, key.revision]);
      return row ?? null;
    },
    async listRevisionManifests(revisions) {
      const rows = await exec.executeRaw<Omit<SkillRevisionManifestRow, 'files'> & { files: SkillRevisionManifestRow['files'] | null }>(
        `SELECT r.source_id,r.source_incarnation,r.pack_id,r.name,r.revision,r.metadata,(SELECT jsonb_agg(f.value - 'content') FROM jsonb_array_elements(r.files) f) AS files
     FROM shared_skill_revisions r WHERE r.revision=ANY($1::uuid[]) AND NOT r.deleted`, [[...revisions]]);
      return rows.map(row => ({ ...row, files: row.files ?? [] }));
    },
    async findPinnedRevision(revision, sourceIds, key) {
      const [row] = await exec.executeRaw<PinnedSkillRevisionRow>(
        `SELECT r.source_id,r.source_incarnation,s.incarnation AS current_incarnation,r.metadata,h.deleted AS head_deleted FROM shared_skill_revisions r
     JOIN sources s ON s.id=r.source_id AND NOT s.archived
     LEFT JOIN shared_skill_heads h ON h.source_id=r.source_id AND h.source_incarnation=r.source_incarnation AND h.pack_id=r.pack_id AND h.name=r.name
     WHERE r.revision=$1::uuid AND r.source_id=ANY($2::text[]) AND ($3::text IS NULL OR r.source_id=$3) AND ($4::text IS NULL OR r.source_incarnation::text=$4)
     AND ($5::text IS NULL OR r.pack_id=$5) AND ($6::text IS NULL OR r.name=$6) LIMIT 1`,
        [revision, [...sourceIds], key.source_id ?? null, key.source_incarnation ?? null, key.pack_id ?? null, key.name ?? null]);
      return row ?? null;
    },
    async readLiveSourceIncarnation(sourceId) {
      const [row] = await exec.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1 AND NOT archived', [sourceId]);
      return row?.incarnation ?? null;
    },
    async listPolicyAudit(sourceId, sourceIncarnation) {
      return exec.executeRaw<SkillPolicyAuditRow>(
        `SELECT policy,previous_epoch FROM shared_skill_policy_audit WHERE source_id=$1 AND source_incarnation=$2::uuid ORDER BY created_at DESC LIMIT 100`, [sourceId, sourceIncarnation]);
    },
  };
}
