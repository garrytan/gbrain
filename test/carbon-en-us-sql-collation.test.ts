import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres, { type Sql } from '#postgres';
import { listAccessMemberRows } from '../src/core/engine-sql/doctor-acc.ts';
import { listMemberSourceRows } from '../src/core/engine-sql/handover-reads.ts';
import { listOwedPurgeRecords } from '../src/core/engine-sql/retention-purge.ts';
import { syncRows } from '../src/core/engine-sql/managed-sync-store.ts';

const url = process.env.DATABASE_URL;
const sql = url ? postgres(url, { max: 1, prepare: false }) : null;
const raw = <R>(text: string, params: readonly unknown[] = []) => (sql as Sql).unsafe(text, params as never[]) as Promise<R[]>;

beforeAll(async () => {
  if (!sql) return;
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
