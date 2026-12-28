/** Regression coverage for direct-row contracts and inherited row scans fixed in Part 5. */
import { afterEach, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pgliteExecutor } from '../src/core/engine-sql/dialect-pglite.ts';
import { rewriteBeliefEventFields } from '../src/core/engine-sql/belief-purge-ledger.ts';
import { clearTieHeldGenerationRows } from '../src/core/engine-sql/derived-generations.ts';
import { listPageTimelineReceipts } from '../src/core/engine-sql/page-purge-sweep.ts';
import { applyRetrievalRatings } from '../src/core/engine-sql/retrieval-feedback.ts';
import { clearConsolidationTies } from '../src/core/generations/adapters/fact-rows.ts';
import { redactExpiredPageJournal } from '../src/core/persistence/page-purge.ts';

const databases: PGlite[] = [];
const open = async (): Promise<PGlite> => {
  const db = new PGlite();
  databases.push(db);
  return db;
};
const executor = (db: PGlite) => pgliteExecutor(db);
const raw = (db: PGlite) => ({ executeRaw: async <T>(sql: string, params?: unknown[]): Promise<T[]> => (await db.query<T>(sql, params)).rows });
const journal = (db: PGlite) => ({ ...raw(db), lockPersistenceCounters: async () => [] });
afterEach(async () => { await Promise.all(databases.splice(0).map(db => db.close())); });

test('belief rewrites leave a different source event unchanged', async () => {
  const db = await open();
  await db.exec(`CREATE TABLE belief_events (
    id bigint PRIMARY KEY, source_id text NOT NULL, subject_key text NOT NULL, value jsonb,
    value_hash text, prior_hash text, redacted_fields text[]
  ); INSERT INTO belief_events VALUES
    (1,'source-a','fact:a','{"fact":"A"}','hash-a',NULL,NULL),
    (2,'source-b','fact:b','{"fact":"B"}','hash-b',NULL,NULL)`);
  await rewriteBeliefEventFields(executor(db), { sourceId: 'source-a', id: 2, value: '{"fact":"rewritten"}', valueHash: 'new-hash', redactedFields: ['fact'] });
  expect((await db.query(`SELECT value, value_hash, redacted_fields FROM belief_events WHERE id=2`)).rows).toEqual([
    { value: { fact: 'B' }, value_hash: 'hash-b', redacted_fields: null },
  ]);
});

test('receipt cursors remain numeric at the 9/10 boundary', async () => {
  const db = await open();
  await db.exec(`CREATE TABLE persistence_requests (
    id uuid PRIMARY KEY, principal_kind text, principal_id text, sequence bigint UNIQUE, source_id text,
    slug text, operation text, outcome jsonb
  ); INSERT INTO persistence_requests VALUES
    ('00000000-0000-4000-8000-000000000009','local','fixture',9,'default','notes/row','add_timeline_entry','{"entry":{"summary":"nine"}}'),
    ('00000000-0000-4000-8000-000000000010','local','fixture',10,'default','notes/row','add_timeline_entry','{"entry":{"summary":"ten"}}')`);
  const first = await listPageTimelineReceipts(executor(db), 'default', ['notes/row'], 1, '0', false);
  const next = await listPageTimelineReceipts(executor(db), 'default', ['notes/row'], 1, first[0]!.sequence, false);
  expect(first.map(row => row.sequence)).toEqual(['9']);
  expect(next.map(row => row.sequence)).toEqual(['10']);
});

test('expiry journal redaction reaches the low numeric receipt after its 1,000-row batch', async () => {
  const db = await open();
  await db.exec(`CREATE TABLE persistence_requests (
    id uuid PRIMARY KEY, principal_kind text, principal_id text, sequence bigint UNIQUE, source_id text,
    slug text, operation text, outcome jsonb, compacted boolean NOT NULL DEFAULT false, intent jsonb,
    state text NOT NULL DEFAULT 'completed', terminal_reservation bigint NOT NULL DEFAULT 0, authority text,
    error_detail jsonb, error_message text, client_request_id text
  ); INSERT INTO persistence_requests VALUES
    ('00000000-0000-4000-8000-000000000009','local','fixture',9,'default','notes/row','add_timeline_entry',
      '{"entry":{"summary":"low receipt secret"}}',true,NULL,'committed',0,NULL,NULL,NULL);
    INSERT INTO persistence_requests(id,principal_kind,principal_id,sequence,source_id,slug,operation,outcome,compacted,state)
    SELECT ('00000000-0000-4000-8000-' || lpad(sequence::text,12,'0'))::uuid, 'local','fixture',sequence,'default','notes/row',
      'add_timeline_entry',jsonb_build_object('entry',jsonb_build_object('summary','high receipt ' || sequence)),true,'committed'
    FROM generate_series(1000,1999) AS sequence;
    CREATE TABLE persistence_effects(request_id uuid, kind text, data jsonb);
    CREATE TABLE persistence_counters(key text PRIMARY KEY, terminal_bytes bigint NOT NULL DEFAULT 0);
    INSERT INTO persistence_counters(key) VALUES ('brain'),('local:fixture')`);
  await redactExpiredPageJournal(journal(db) as never, 'default', ['notes/row']);
  expect((await db.query<{ summary: string | null }>(`SELECT outcome->'entry'->>'summary' AS summary FROM persistence_requests WHERE sequence=9`)).rows)
    .toEqual([{ summary: '[purged]' }]);
});

test('retrieval ratings use the first duplicate target and retain other targets', async () => {
  const db = await open();
  await db.exec(`CREATE TABLE pages(source_id text, slug text, PRIMARY KEY(source_id,slug));
    CREATE TABLE retrieval_events(id text PRIMARY KEY, client_id text, op text);
    CREATE TABLE retrieval_feedback(event_id text, signal text, element_kind text, source_id text, element_key text,
      client_id text, rating int, weight_before real, weight_after real, PRIMARY KEY(event_id,signal,element_kind,source_id,element_key));
    CREATE TABLE retrieval_weights(source_id text, element_kind text, element_key text, weight real, content_hash text,
      updates int, updated_at timestamptz, PRIMARY KEY(source_id,element_kind,element_key));
    INSERT INTO pages VALUES ('default','notes/a'),('default','notes/b');
    INSERT INTO retrieval_events VALUES ('event','client','query')`);
  const rows = await applyRetrievalRatings(executor(db), { eventId: 'event', clientId: 'client', signal: 'explicit', alpha: 0.5,
    targets: [
      { kind: 'page', source_id: 'default', key: 'notes/a', rating: 5, content_hash: 'a' },
      { kind: 'page', source_id: 'default', key: 'notes/a', rating: 1, content_hash: 'ignored' },
      { kind: 'page', source_id: 'default', key: 'notes/b', rating: 1, content_hash: 'b' },
    ],
  });
  expect(rows.map(row => ({ key: row.key, rating: row.rating, newly: row.newly_applied }))).toEqual([
    { key: 'notes/a', rating: 5, newly: true }, { key: 'notes/b', rating: 1, newly: true },
  ]);
});

test('Unicode owner prefixes clear matching held ties in direct and original cleanup paths', async () => {
  const db = await open();
  await db.exec(`CREATE TABLE derived_generations (
    source_id text, kind text, state text, held_reason text, owner_key text
  ); INSERT INTO derived_generations VALUES
    ('default','consolidation','held','tie','entity:𠮷:cluster:1'),
    ('default','consolidation','held','tie','entity:other:cluster:2'),
    ('default','consolidation','held','tie','entity:𠮶:cluster:2'),
    ('default','consolidation','held','no_proof','entity:𠮷:cluster:3')`);
  const prefix = 'entity:𠮷:cluster:';
  await clearTieHeldGenerationRows(raw(db).executeRaw, 'default', 'consolidation', prefix);
  await clearConsolidationTies(raw(db) as never, 'default', '𠮶');
  expect((await db.query(`SELECT owner_key FROM derived_generations ORDER BY owner_key`)).rows).toEqual([
    { owner_key: 'entity:other:cluster:2' }, { owner_key: 'entity:𠮷:cluster:3' },
  ]);
});
