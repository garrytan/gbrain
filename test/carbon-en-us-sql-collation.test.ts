import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres, { type Sql } from '#postgres';
import { listAccessMemberRows } from '../src/core/engine-sql/doctor-acc.ts';
import { listMemberSourceRows } from '../src/core/engine-sql/handover-reads.ts';
import { listOwedPurgeRecords } from '../src/core/engine-sql/retention-purge.ts';
import { syncRows } from '../src/core/engine-sql/managed-sync-store.ts';
import { listLinkPageMetadata, listLinkPageMetadataForSlugs } from '../src/core/engine-sql/cli-reads-import-part6a.ts';
import { listTakeProposalTombstones } from '../src/core/engine-sql/take-proposals.ts';
import { readAliases } from '../src/core/search/read-enrichment.ts';
import { entitySources } from '../src/core/verbs/entity-source.ts';
import { ALL_SOURCES } from '../src/core/source-id.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const url = process.env.DATABASE_URL;
const sql = url ? postgres(url, { max: 1, prepare: false }) : null;
const raw = <R>(text: string, params: readonly unknown[] = []) => (sql as Sql).unsafe(text, params as never[]) as Promise<R[]>;

beforeAll(async () => {
  if (!sql) return;
  // The tables below are temporary, but the master-order cases delete and truncate rows, so refuse a non-test database first.
  assertSafeE2eDatabaseUrl(url!);
  expect((await sql`SELECT datcollate FROM pg_database WHERE datname=current_database()`)[0]!.datcollate).toContain('en_US');
  await sql.unsafe(`CREATE TEMP TABLE access_members (id text PRIMARY KEY, display_name text, email text, kind text, labelled_only boolean, disabled_at timestamptz, tombstoned_at timestamptz, created_at timestamptz);
    CREATE TEMP TABLE access_group_members (member_id text, group_id text);
    CREATE TEMP TABLE access_member_sources (member_id text, source_id text, created_at timestamptz);
    CREATE TEMP TABLE pages (id bigint, source_id text, slug text, deleted_at timestamptz, knowledge_revision uuid);
    CREATE TEMP TABLE retention_pages (id text, deleted_at timestamptz);
    CREATE TEMP TABLE op_checkpoints (op text, fingerprint text, completed_keys jsonb, updated_at timestamptz);
    CREATE TEMP TABLE persistence_requests (source_id text, request_id uuid, state text);
    INSERT INTO access_members(id,kind,created_at) VALUES ('z','person',now()),('ä','person',now());
    INSERT INTO access_group_members VALUES ('z','z'),('z','ä');
    INSERT INTO access_member_sources VALUES ('z','z',now()),('z','ä',now()),('ä','z',now());
    INSERT INTO pages VALUES (1,'s','x',now(),'00000000-0000-4000-8000-000000000001'),(2,'s','y',now(),'00000000-0000-4000-8000-000000000002');
    INSERT INTO retention_pages VALUES ('z',now()),('ä',now());
    INSERT INTO op_checkpoints VALUES
      ('owed','z',jsonb_build_array(jsonb_build_object('page_id','z','deleted_us',floor(extract(epoch FROM (SELECT deleted_at FROM retention_pages WHERE id='z'))*1000000)::bigint::text,'request_id','a')),now()),
      ('owed','ä',jsonb_build_array(jsonb_build_object('page_id','ä','deleted_us',floor(extract(epoch FROM (SELECT deleted_at FROM retention_pages WHERE id='ä'))*1000000)::bigint::text,'request_id','b')),now()),
      ('hold','z',jsonb_build_array(jsonb_build_object('run_id','run','updated_at','2026-01-01T00:00:00Z','page_id',1)),now()),
      ('hold','ä',jsonb_build_array(jsonb_build_object('run_id','run','updated_at','2026-01-01T00:00:00Z','page_id',1)),now()),
      ('managed-sync','z',jsonb_build_array(jsonb_build_object('sourceId','s','incarnation','i')),now()),
      ('managed-sync','ä',jsonb_build_array(jsonb_build_object('sourceId','s','incarnation','i')),now());`);
});
afterAll(async () => { await sql?.end(); });

const skip = !sql;
test.skipIf(skip)('doctor access member and group ordering is byte stable on en_US', async () => {
  expect((await listAccessMemberRows(raw, true)).map(row => [row.id, row.groups])).toEqual([['z', ['z', 'ä']], ['ä', []]]);
});
test.skipIf(skip)('handover member source ordering is byte stable on en_US', async () => {
  expect((await listMemberSourceRows(raw, 'z')).map(row => row.source_id)).toEqual(['z', 'ä']);
  expect((await listMemberSourceRows(raw, null)).map(row => `${row.member_id}/${row.source_id}`)).toEqual(['z/z', 'z/ä', 'ä/z']);
});
test.skipIf(skip)('owed purge records order fingerprints by bytes on en_US', async () => {
  const retentionRaw = <R>(text: string, params: readonly unknown[] = []) => raw<R>(text.replace('FROM pages p', 'FROM retention_pages p'), params);
  expect((await listOwedPurgeRecords({ executeRaw: retentionRaw }, 'owed')).map(row => (typeof row.owed === 'string' ? JSON.parse(row.owed) : row.owed).page_id)).toEqual(['z', 'ä']);
});
test.skipIf(skip)('managed rewritten holds preserve C keyset and result ordering on en_US', async () => {
  const holds = await syncRows<{ fingerprint: string }>({ executeRaw: raw }, 'pass_rewritten_holds', ['s', 'hold', '', 'run', '2020-01-01T00:00:00Z', [], '', 10]);
  expect(holds.map(row => row.fingerprint)).toEqual(['z', 'ä']);
  const afterZ = await syncRows<{ fingerprint: string }>({ executeRaw: raw }, 'pass_rewritten_holds', ['s', 'hold', '', 'run', '2020-01-01T00:00:00Z', [], 'z', 10]);
  expect(afterZ.map(row => row.fingerprint)).toEqual(['ä']);
});
test.skipIf(skip)('managed cursor timestamp tie-breaker is byte stable on en_US', async () => {
  const cursors = await syncRows<{ fingerprint: string }>({ executeRaw: raw }, 'live_cursor_rows', ['s', 'i']);
  expect(cursors.map(row => row.fingerprint)).toEqual(['ä', 'z']);
});

// Master's order: these reads sort by the database collation, as master's SQL did. Each key set below sorts one way
// in byte order and another on en_US (case, and a hyphen en_US skips at the first level), so a COLLATE "C" fails here.
// Byte order would be ['a-c', 'ab'] and ['notes/Zeta', 'notes/a-c', 'notes/ab', 'notes/alpha'].
const EN_US_SOURCES = ['ab', 'a-c'];
const EN_US_SLUGS = ['notes/ab', 'notes/a-c', 'notes/alpha', 'notes/Zeta'];
async function seedMasterOrder() {
  await sql!.unsafe(`ALTER TABLE pages ADD COLUMN IF NOT EXISTS type text, ADD COLUMN IF NOT EXISTS title text, ADD COLUMN IF NOT EXISTS frontmatter jsonb;
    CREATE TEMP TABLE IF NOT EXISTS page_aliases (alias_norm text, slug text, source_id text, origin text);
    CREATE TEMP TABLE IF NOT EXISTS sources (id text, archived boolean);
    CREATE TEMP TABLE IF NOT EXISTS needs_rederive (derived_table text, derived_id text);
    CREATE TEMP TABLE IF NOT EXISTS take_proposals (id bigint, source_id text, page_slug text, claim_text text, prompt_version text, proposed_at timestamptz, status text, acted_at timestamptz);
    TRUNCATE page_aliases, sources, needs_rederive, take_proposals;
    DELETE FROM pages WHERE deleted_at IS NULL;
    INSERT INTO sources VALUES ('a-c', false), ('ab', false), ('aa', true);`);
  let id = 100;
  for (const source of ['a-c', 'ab']) {
    for (const slug of ['notes/Zeta', 'notes/alpha', 'notes/ab', 'notes/a-c']) {
      id += 1;
      await sql!.unsafe(`INSERT INTO pages (id, source_id, slug, deleted_at, knowledge_revision, type, title) VALUES ($1, $2, $3, NULL, gen_random_uuid(), 'note', $3)`, [id, source, slug]);
      await sql!.unsafe(`INSERT INTO page_aliases VALUES ('acme', $1, $2, 'frontmatter')`, [slug, source]);
      await sql!.unsafe(`INSERT INTO take_proposals VALUES ($1, $2, $3, 'tombstone: x', 'v1', now(), 'rejected', NULL)`, [id, source, slug]);
    }
  }
  for (const alias of ['a-c', 'ab']) await sql!.unsafe(`INSERT INTO page_aliases VALUES ($1, 'notes/alpha', 'ab', 'frontmatter')`, [alias]);
}
test.skipIf(skip)('link page metadata lists pages in master\'s database-collation order on en_US', async () => {
  await seedMasterOrder();
  expect((await listLinkPageMetadata({ executeRaw: raw } as never)).map(row => `${row.source_id} ${row.slug}`))
    .toEqual(EN_US_SOURCES.flatMap(source => EN_US_SLUGS.map(slug => `${source} ${slug}`)));
  expect((await listLinkPageMetadata({ executeRaw: raw } as never, 'ab')).map(row => row.slug)).toEqual(EN_US_SLUGS);
});
test.skipIf(skip)('link page metadata for a sync\'s slugs lists them in master\'s database-collation order on en_US', async () => {
  await seedMasterOrder();
  expect((await listLinkPageMetadataForSlugs({ executeRaw: raw } as never, 'ab', [...EN_US_SLUGS].reverse())).map(row => row.slug)).toEqual(EN_US_SLUGS);
});
test.skipIf(skip)('take proposal tombstones list by page slug in master\'s database-collation order on en_US', async () => {
  await seedMasterOrder();
  expect((await listTakeProposalTombstones({ executeRaw: raw } as never, 'ab', 'tombstone:')).map(row => row.slug)).toEqual(EN_US_SLUGS);
});
test.skipIf(skip)('readAliases on the SQL engines lists aliases and their pages in master\'s database-collation order on en_US', async () => {
  await seedMasterOrder();
  const got = await readAliases(raw as never, ['ab', 'acme', 'a-c']);
  expect([...got.keys()]).toEqual(['ab', 'a-c', 'acme']);
  expect(got.get('acme')!.map(ref => `${ref.source_id} ${ref.slug}`)).toEqual(EN_US_SOURCES.flatMap(source => EN_US_SLUGS.map(slug => `${source} ${slug}`)));
});
test.skipIf(skip)('a local all-sources entity lookup takes the first live source in master\'s database-collation order on en_US', async () => {
  await seedMasterOrder();
  const ctx = { remote: false, sourceId: ALL_SOURCES, engine: { executeRaw: raw } } as unknown as OperationContext;
  expect(await entitySources(ctx, {}, 'entity')).toEqual({ sources: ['ab', 'a-c'], home: 'ab' });
});
