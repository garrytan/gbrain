/**
 * The segmented import's and code import's typed members (part 5b-06) send Postgres and PGLite the statement text the
 * call sites sent through `executeRaw` before they were members. A drift here changes a query plan or a lock on one
 * engine alone, which a parity answer cannot always see.
 *
 * Protects: the projection claim, renew and release statements equal the ones page-body/projection.ts composed from
 * SEGMENTED_PROJECTION_CLAIM and SEGMENTED_PROJECTION_LEASE_SECONDS; the stale-row retirement wraps STALE_CHUNKS_SQL
 * as the projector did; the '*' purge lookup equals snapshot.ts's old statement for both visibilities; and each other
 * member sends its old statement with the same binds in the same positions. Fails when a member renames a table,
 * drops a filter, reorders a clause, binds a value differently, or a constant the old text read changes value.
 * No database: the engine runs on the recording fake.
 */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';
import { SEGMENTED_PROJECTION_CLAIM, SEGMENTED_PROJECTION_LEASE_SECONDS } from '../src/core/page-state/projections.ts';
import { STALE_CHUNKS_SQL } from '../src/core/page-body/projection.ts';
import {
  CLAIM_SEGMENTED_PROJECTION_SQL, RELEASE_SEGMENTED_PROJECTION_CLAIM_SQL, RENEW_SEGMENTED_PROJECTION_CLAIM_SQL,
} from '../src/core/engine-sql/persistence-housekeeping.ts';
import { RETIRE_STALE_CHUNKS_SQL } from '../src/core/engine-sql/segmented-writes.ts';
import { GLOBAL_PURGES_SQL, GLOBAL_WORLD_PURGES_SQL } from '../src/core/engine-sql/segmented-mirror-effects.ts';
import { ORIGIN_CLAIMS_SQL, ORIGIN_CLAIMS_WIN32_SQL } from '../src/core/engine-sql/write-guards.ts';

function recordingEngine() {
  const fake = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const all = () => fake.statements().map(s => ({ text: s.text, params: s.params }));
  return { engine, all };
}

const REF = { sourceId: 'src-a', slug: 'notes/big' };
const CLAIM = 'segmented_projecting:0b6f2c3e-1d4a-4e5b-8c7d-9e0f1a2b3c4d';
const STAGING = '5f1c1d0e-8f64-4d6c-9d52-3f2d1c0b9a11';

// The projector's old composition (page-body/projection.ts before the members), rebuilt from its constants.
const JOB_OF_PAGE = 'source_incarnation=(SELECT incarnation FROM sources WHERE id=$1) AND slug=$2';
const CLAIMED_BY_BUILD = `${JOB_OF_PAGE} AND reason=$3`;
const OLD_CLAIM = `WITH claimed AS (UPDATE page_projection_jobs SET reason=$3, updated_at=clock_timestamp()
      WHERE ${JOB_OF_PAGE} AND NOT (split_part(reason,':',1)='${SEGMENTED_PROJECTION_CLAIM}' AND updated_at>=now()-interval '${SEGMENTED_PROJECTION_LEASE_SECONDS} seconds') RETURNING 1)
    SELECT EXISTS (SELECT 1 FROM claimed) AS claimed WHERE EXISTS (SELECT 1 FROM claimed) OR EXISTS (SELECT 1 FROM page_projection_jobs WHERE ${JOB_OF_PAGE})`;
const OLD_RENEW = `UPDATE page_projection_jobs SET updated_at=clock_timestamp() WHERE ${CLAIMED_BY_BUILD} RETURNING 1`;
const OLD_RELEASE = `UPDATE page_projection_jobs SET reason='canonical_change', updated_at=clock_timestamp() WHERE ${CLAIMED_BY_BUILD}`;
const oldGlobalPurges = (worldOnly: boolean) => `SELECT jsonb_build_object('visibility',visibility,'fact_hash',fact_hash,
      'withdrawn_at',min(purged_at),'purged',true) AS w
    FROM fact_purges WHERE source_id=$1 AND subject='*' AND fact_hash=ANY($2::text[]) ${worldOnly ? "AND visibility='world'" : ''}
    GROUP BY visibility,fact_hash ORDER BY visibility,fact_hash`;

test('the projection claim statements are the projector\'s old ones, with the claim name and 60-second lease', () => {
  expect(SEGMENTED_PROJECTION_CLAIM).toBe('segmented_projecting');
  expect(SEGMENTED_PROJECTION_LEASE_SECONDS).toBe(60);
  expect(CLAIM_SEGMENTED_PROJECTION_SQL).toBe(OLD_CLAIM);
  expect(RENEW_SEGMENTED_PROJECTION_CLAIM_SQL).toBe(OLD_RENEW);
  expect(RELEASE_SEGMENTED_PROJECTION_CLAIM_SQL).toBe(OLD_RELEASE);
});

test('the stale-row retirement wraps STALE_CHUNKS_SQL as the projector did', () => {
  expect(RETIRE_STALE_CHUNKS_SQL).toBe(`DELETE FROM content_chunks c WHERE c.id=ANY(ARRAY(${STALE_CHUNKS_SQL} LIMIT $4)) RETURNING c.id`);
});

test("the '*' purge lookup is snapshot.ts's old statement for every visibility and for world rows", () => {
  expect(GLOBAL_PURGES_SQL).toBe(oldGlobalPurges(false));
  expect(GLOBAL_WORLD_PURGES_SQL).toBe(oldGlobalPurges(true));
});

test('each member sends its statement and binds on Postgres', async () => {
  const { engine, all } = recordingEngine();
  await engine.claimSegmentedProjection(REF, CLAIM);
  await engine.renewSegmentedProjectionClaim(REF, CLAIM);
  await engine.releaseSegmentedProjectionClaim(REF, CLAIM);
  await engine.retireStaleSegmentChunks(7, 3, [11, 12], 500);
  await engine.listGlobalPurgeWithdrawals('src-a', ['h1', 'h2'], false);
  await engine.listGlobalPurgeWithdrawals('src-a', ['h1'], true);
  await engine.lockBodyStagingState(STAGING);
  await engine.readManifestSeqAt(7, 3, 4096);
  await engine.readChunkInputHashes(7);
  await engine.clearCodeEdgesLeavingChunks([]);
  await engine.clearCodeEdgesLeavingChunks([21, 22]);
  await engine.listOriginClaims('src-a', ['notes/a.md', 'a.md'], { lockKeys: ['a.md', 'notes/a.md'], excludePageId: 7 });
  await engine.listOriginClaims('src-a', ['notes/a.md'], { lockKeys: [] });
  await engine.readSegmentedProjectionPage('src-a', 'notes/big');
  const pathSql = process.platform === 'win32' ? ORIGIN_CLAIMS_WIN32_SQL : ORIGIN_CLAIMS_SQL;
  expect(pathSql).toBe(`SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND ${process.platform === 'win32'
    ? "lower(replace(source_path,chr(92),'/'))=ANY($2::text[])" : 'source_path=ANY($2::text[])'} AND id<>$3 ORDER BY slug`);
  const lock = (key: string) => ({ text: 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', params: [`gbrain:origin:${JSON.stringify(['src-a', key])}`] });
  expect(all()).toEqual([
    { text: OLD_CLAIM, params: ['src-a', 'notes/big', CLAIM] },
    { text: OLD_RENEW, params: ['src-a', 'notes/big', CLAIM] },
    { text: OLD_RELEASE, params: ['src-a', 'notes/big', CLAIM] },
    { text: RETIRE_STALE_CHUNKS_SQL, params: [7, 3, [11, 12], 500] },
    { text: oldGlobalPurges(false), params: ['src-a', ['h1', 'h2']] },
    { text: oldGlobalPurges(true), params: ['src-a', ['h1']] },
    { text: 'SELECT state FROM page_body_stagings WHERE id=$1::uuid FOR UPDATE', params: [STAGING] },
    { text: 'SELECT seq FROM page_body_manifest WHERE page_id=$1 AND staging_id IS NULL AND gen_from<=$2'
      + ' AND (gen_to IS NULL OR gen_to>$2) AND byte_start<=$3 ORDER BY byte_start DESC, seq DESC LIMIT 1', params: [7, 3, 4096] },
    { text: 'SELECT id,embedding_input_hash FROM content_chunks WHERE page_id=$1', params: [7] },
    { text: 'DELETE FROM code_edges_chunk WHERE from_chunk_id = ANY($1::int[])', params: [[21, 22]] },
    { text: 'DELETE FROM code_edges_symbol WHERE from_chunk_id = ANY($1::int[])', params: [[21, 22]] },
    { text: 'UPDATE content_chunks SET edges_backfilled_at=NULL WHERE id = ANY($1::int[])', params: [[21, 22]] },
    lock('a.md'), lock('notes/a.md'),
    { text: pathSql, params: ['src-a', ['notes/a.md', 'a.md'], 7] },
    { text: pathSql, params: ['src-a', ['notes/a.md'], -1] },
    { text: `SELECT id, body_generation, body_bytes, knowledge_revision::text AS knowledge_revision,
      text_projection_revision::text AS text_projection_revision, title, frontmatter, body_flags, timeline_lead
    FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL AND body_storage='segmented'`, params: ['src-a', 'notes/big'] },
  ]);
});
