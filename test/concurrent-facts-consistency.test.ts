import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentConversationVersionToken, runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { runExtractFacts, type ExtractFactsResult } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX, TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import { buildConversationPage, conversationGeneration, submitConversationPages, type ConversationPageResult } from '../src/core/facts/conversation-publication.ts';
import { forgetFactInFence, type ForgetFactResult } from '../src/core/facts/forget.ts';
import { expireSuperseded } from '../src/core/facts/write-single.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { acquirePageLock } from '../src/core/page-lock.ts';
import { operations } from '../src/core/operations.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { compactReceipt } from '../src/core/persistence/journal.ts';
import { submitForgetMutation, submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { maintenancePreflight, type MaintenanceAuthority } from '../src/core/persistence/prepared-maintenance.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

const PAGE = 'meetings/plan-sync';
const OTHER = 'meetings/other-sync';
const PERSON = 'people/alice-example';
const transcript = ['---', 'title: Plan sync', 'type: meeting', 'date: 2026-01-01', '---',
  ...Array.from({ length: 32 }, (_, i) => `**${i % 2 ? 'Bob' : 'Alice'} Example:** Turn ${i + 1} about the project plan.`), ''].join('\n');

async function putMeetings({ engine, ctx }: ManagedBrain, ...slugs: string[]) {
  for (const slug of slugs) {
    await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content: transcript } });
  }
  await disposePersistenceConsumer(engine);
  return (await maintenancePreflight(engine, 'default'))!;
}

async function freeze(db: BrainEngine, authority: MaintenanceAuthority, value: string, slug = PAGE) {
  const page = (await db.getPage(slug, { sourceId: 'default' }))!;
  const versionToken = await currentConversationVersionToken(db, page);
  const input = { slug, versionToken, since: null, segmentLimit: 10 };
  const generation = await conversationGeneration(db, authority, { ...input, page });
  const sessionKey = [TERMINAL_AUDIT_SOURCE, slug, versionToken].join(':');
  return buildConversationPage(db, { engine: db.kind }, { ...input, generation, attempt: 0, scope: 'full' }, [
    { row_num: 0, source_markdown_slug: slug, source: CONVERSATION_FACTS_SOURCE_PREFIX, fact: `Alice Example lives in ${value}`,
      entity_slug: PERSON, dimension: 'location', value, valid_from: new Date('2026-01-01') },
    { row_num: 1, source_markdown_slug: slug, source: TERMINAL_AUDIT_SOURCE, fact: 'EXTRACTION_COMPLETE',
      source_session: sessionKey },
  ], { newestEnd: null, visibility: 'world' });
}

const CLAIM = 'Alice Example plans to leave acme-example next quarter';

/** One entry for `slug` (PAGE) at its current generation: CLAIM (marked private when `privateClaim`), plus the outcome row when `scope` is full. */
async function freezeClaim(db: BrainEngine, authority: MaintenanceAuthority,
  opts: { scope: 'full' | 'partial' | 'window'; attempt: number; privateClaim: boolean; claims?: string[]; slug?: string }) {
  const slug = opts.slug ?? PAGE;
  const page = (await db.getPage(slug, { sourceId: 'default' }))!;
  const versionToken = await currentConversationVersionToken(db, page);
  const input = { slug, versionToken, since: opts.scope === 'window' ? '2026-01-01T00:00:00.000Z' : null, segmentLimit: 10 };
  const generation = await conversationGeneration(db, authority, { ...input, page });
  const rows = (opts.claims ?? [CLAIM]).map((fact, row_num) => ({ row_num, source_markdown_slug: slug, source: CONVERSATION_FACTS_SOURCE_PREFIX, fact,
    ...(opts.privateClaim && fact === CLAIM ? { visibility: 'private' as const } : {}) }));
  const source_session = [TERMINAL_AUDIT_SOURCE, slug, versionToken].join(':');
  if (opts.scope === 'full') rows.push({ row_num: rows.length, source_markdown_slug: slug, source: TERMINAL_AUDIT_SOURCE, fact: 'EXTRACTION_COMPLETE',
    source_session } as never);
  return buildConversationPage(db, { engine: db.kind }, { ...input, generation, attempt: opts.attempt, scope: opts.scope },
    rows as never, { newestEnd: null, visibility: 'world' });
}

async function activeClaimVisibility(db: BrainEngine): Promise<string[]> {
  return (await db.executeRaw<{ visibility: string }>(`SELECT visibility FROM facts
    WHERE source_id='default' AND source_markdown_slug=$1 AND fact=$2 AND expired_at IS NULL ORDER BY id`, [PAGE, CLAIM])).map(r => r.visibility);
}

async function newestConversationFactId(db: BrainEngine): Promise<number | null> {
  const [row] = await db.executeRaw<{ id: number | null }>(`SELECT max(id)::int AS id FROM facts WHERE source_id='default'
    AND source_markdown_slug=$1 AND source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%'`, [PAGE]);
  return row?.id ?? null;
}

function active(db: BrainEngine, slug = PAGE) {
  return db.executeRaw(`SELECT id, fact, dimension, value, value_hash, source_session FROM facts
    WHERE source_id='default' AND source_markdown_slug=$1 AND expired_at IS NULL ORDER BY row_num`, [slug]);
}

function extract(db: BrainEngine, onCall: () => Promise<void>, options: { segmentLimit?: number; force?: boolean } = {}) {
  return runExtractConversationFactsCore(db, {
    sourceId: 'default', slugs: [PAGE], overrideDisabled: true, workers: 1, sleepMs: 0, ...options,
    extractor: async ({ turnText }) => {
      await onCall();
      const fact = turnText.includes('Turn 1 about') ? 'Alice Example sends the project plan' : 'Bob Example reviews the project plan';
      return [{ fact, kind: 'fact', source: 'test', entity_slug: null, confidence: 1 }];
    },
  });
}

const fence = `---
title: Alice Example
type: person
---
# Alice Example

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Founded acme-example | fact | 1.0 | world | high | 2017-01-01 | 2032-01-01 | test |  |
| 2 | Joined acme-example | fact | 1.0 | world | high | 2030-01-01 |  | test |  |
| 3 | Left acme-example | fact | 1.0 | world | high | 2031-01-01 |  | test |  |
<!--- gbrain:facts:end -->
`;
const winner = { supersededBy: { rowNum: 2, validUntil: new Date('2030-01-01') } };
const loser = { supersededBy: { rowNum: 3, validUntil: new Date('2031-01-01') } };

async function indexFence(db: BrainEngine, content: string) {
  expect((await importFromContent(db, PERSON, content, { noEmbed: true, sourceId: 'default' })).status).toBe('imported');
  await runExtractFacts(db, { slugs: [PERSON] });
  const rows = await db.executeRaw<{ id: string }>('SELECT id FROM facts WHERE source_markdown_slug=$1 ORDER BY row_num', [PERSON]);
  expect(rows).toHaveLength(3);
  return rows.map(row => Number(row.id));
}

function expectStrike(body: string, row = 2) {
  const line = body.split('\n').find(line => line.includes('~~Founded acme-example~~'))!;
  expect(line).toContain(row === 2 ? '2030-01-01' : '2031-01-01');
  expect(line.match(/superseded by #\d+/g)).toEqual([`superseded by #${row}`]);
}

async function expectExpiry(db: BrainEngine, row = 2) {
  const facts = await db.executeRaw(`SELECT to_char(valid_until AT TIME ZONE 'UTC','YYYY-MM-DD') AS until, expired_at IS NOT NULL AS expired
    FROM facts WHERE source_markdown_slug=$1 AND row_num=1`, [PERSON]);
  expect(facts).toEqual([{ until: row === 2 ? '2030-01-01' : '2031-01-01', expired: true }]);
  const [stored] = await db.executeRaw<{ compiled_truth: string }>(
    `SELECT compiled_truth FROM pages WHERE source_id='default' AND slug=$1`, [PERSON]);
  expectStrike(stored.compiled_truth, row);
}

async function afterFactRead<T>(db: BrainEngine, intervene: () => Promise<void>, run: (actor: BrainEngine) => Promise<T>) {
  let fired = false;
  const actor = new Proxy(db, { get(target, prop) {
    if (prop === 'executeRaw') return async (...args: Parameters<BrainEngine['executeRaw']>) => {
      const rows = await target.executeRaw(...args);
      if (!fired && args[0].includes('source_markdown_slug, expired_at, visibility')) {
        fired = true;
        await intervene();
      }
      return rows;
    };
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const result = await run(actor);
  expect(fired).toBe(true);
  return result;
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  async function actors(run: (db: BrainEngine, peer: BrainEngine, root: string, reopen: () => Promise<void>) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), 'concurrent-facts-'));
    try {
      await withEnv({ GBRAIN_HOME: root, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const database_path = join(root, 'db');
        const pg = databaseUrl ? await isolatedPersistencePostgres(databaseUrl) : null;
        const store = pg ?? await isolatedSharedSkillsEngine(undefined, database_path);
        const db = store.engine;
        const peer = pg ? new PostgresEngine() : db;
        const config = pg ? { database_url: pg.databaseUrl, poolSize: 4 } : { database_path };
        try {
          if (pg) await peer.connect(config);
          await run(db, peer, root, async () => {
            await disposePersistenceConsumer(db);
            await db.disconnect();
            await db.connect(config);
          });
        } finally {
          if (pg) { await disposePersistenceConsumer(peer); await peer.disconnect(); }
          await store.close();
        }
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }

  function managedActors(run: (brain: ManagedBrain, peer: BrainEngine, reopen: () => Promise<void>) => Promise<void>) {
    return actors((db, peer, _, reopen) => managedBrain(brain => run(brain, peer, reopen), {
      open: async () => ({ engine: db, close: async () => {} }),
    }));
  }

  function withFence(run: (db: BrainEngine, peer: BrainEngine, file: string, ids: number[], reopen: () => Promise<void>) => Promise<void>,
    writeThrough = true) {
    return actors(async (db, peer, root, reopen) => {
      mkdirSync(join(root, 'people'));
      const file = join(root, `${PERSON}.md`);
      writeFileSync(file, fence);
      await db.executeRaw(`UPDATE sources SET local_path=$1 WHERE id='default'`, [root]);
      await db.setConfig('sync.write_through', String(writeThrough));
      await run(db, peer, file, await indexFence(db, fence), reopen);
    });
  }

  /**
   * `db` as forget sees it: `intervene` runs once after the expiry commits and before forget takes the page lock (forget
   * reads the source path there on the file tier, and the write-through setting on the database-only tier).
   */
  function inGap(db: BrainEngine, writeThrough: boolean, intervene: () => Promise<unknown>) {
    let fired = false;
    const method = writeThrough ? 'readSourceLocalPath' : 'getConfig';
    const actor = new Proxy(db, { get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop !== method) return value.bind(target);
      return async (...args: unknown[]) => {
        if (!fired && (writeThrough || args[0] === 'sync.write_through')) { fired = true; await intervene(); }
        return value.apply(target, args);
      };
    } });
    return { actor, fired: () => fired };
  }

  const founded = (body: string) => body.split('\n').find(line => line.includes('Founded acme-example'))!;
  const factRow = async (db: BrainEngine, id: number) => (await db.executeRaw<{ expired: boolean; superseded_by: number | null; until: string | null }>(
    `SELECT expired_at IS NOT NULL AS expired, superseded_by::int AS superseded_by, to_char(valid_until AT TIME ZONE 'UTC','YYYY-MM-DD') AS until
       FROM facts WHERE id=$1`, [id]))[0];

  for (const prior of [false, true]) {
    test(`${backend}: late extraction cannot replace another batch on an unchanged page (prior=${prior})`, async () => {
      await managedActors(async (brain, peer, reopen) => {
        const db = brain.engine;
        const auth = await putMeetings(brain, PAGE, OTHER);
        if (prior) await submitConversationPages(db, auth, [await freeze(db, auth, 'London')]);
        const a = await freeze(peer, auth, 'Paris');
        const b = await freeze(db, auth, 'Oslo');
        expect(a.generation).toBe(b.generation);
        const batch = [b, await freeze(db, auth, 'Rome', OTHER)];
        expect(await submitConversationPages(db, auth, batch)).toMatchObject({ committed: 2 });
        const snapshot = await active(db);
        expect(snapshot).toMatchObject([{ fact: 'Alice Example lives in Oslo', dimension: 'location', value: 'Oslo',
          value_hash: expect.any(String) }, { fact: 'EXTRACTION_COMPLETE', source_session: b.rows[1].source_session }]);
        expect(await submitConversationPages(peer, auth, [a])).toMatchObject({
          pages: [{ status: 'skipped', reason: 'revision_conflict', deleted: 0, facts_inserted: 0 }],
        });
        await disposePersistenceConsumer(peer);
        await reopen();
        expect(await active(db)).toEqual(snapshot);
        expect((await db.listFactsByEntity('default', PERSON)).map(row => row.fact).sort())
          .toEqual(['Alice Example lives in Oslo', 'Alice Example lives in Rome']);
      });
    }, 120_000);
  }

  test(`${backend}: a stale blocked entry cannot plant an outcome; a current malformed entry still blocks`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      const auth = await putMeetings(brain, PAGE, OTHER);
      const stale = { ...await freeze(db, auth, 'Paris'), rows: [] };
      const batch = [await freeze(db, auth, 'Oslo'), await freeze(db, auth, 'Rome', OTHER)];
      expect(await submitConversationPages(db, auth, batch)).toMatchObject({ committed: 2 });
      const before = await active(db);
      expect(await submitConversationPages(db, auth, [stale])).toMatchObject({
        pages: [{ status: 'skipped', reason: 'revision_conflict', page_outcome: null }],
      });
      expect(await active(db)).toEqual(before);
      const fresh = { ...await freeze(db, auth, 'Paris'), rows: [] };
      expect(await submitConversationPages(db, auth, [fresh])).toMatchObject({
        pages: [{ status: 'blocked', page_outcome: 'non_extractable' }],
      });
      expect((await active(db)).map(r => r.fact)).toEqual(['Alice Example lives in Oslo', 'EXTRACTION_COMPLETE', 'EXTRACTION_NOT_APPLICABLE']);
    }, { databaseUrl });
  }, 120_000);

  test(`${backend}: invalid extractor versions and selectors are member errors, not batch failures`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      const slugs = [PAGE, OTHER, 'meetings/third-sync', 'meetings/fourth-sync'];
      const auth = await putMeetings(brain, ...slugs);
      const entries = await Promise.all(slugs.map(slug => freeze(db, auth, 'Oslo', slug)));
      entries[0].extractor_version = 0.5;
      entries[1].selectors = null as never;
      entries[2].selectors.since = false as never;
      entries[3].selectors.segment_limit = Number.MAX_SAFE_INTEGER + 1;
      expect(await submitConversationPages(db, auth, entries)).toMatchObject({ blocked: 4, committed: 0 });
    }, { databaseUrl });
  }, 120_000);

  // scope 'full' is a control: a full publication inserts rows, so the page already looked changed before this fix.
  // scope 'partial' is the regression case: it narrows the claim in place and inserts no row.
  for (const scope of ['full', 'partial'] as const) {
    test(`${backend}: an older world entry cannot undo a ${scope} publication that narrowed a claim to private`, async () => {
      await managedBrain(async brain => {
        const db = brain.engine;
        const auth = await putMeetings(brain, PAGE);
        expect(await submitConversationPages(db, auth, [await freezeClaim(db, auth, { scope: 'full', attempt: 0, privateClaim: false })]))
          .toMatchObject({ state: 'committed', committed: 1 });
        expect(await activeClaimVisibility(db)).toEqual(['world']);
        const narrowing = await freezeClaim(db, auth, { scope, attempt: 1, privateClaim: true });
        const stale = await freezeClaim(db, auth, { scope: 'full', attempt: 2, privateClaim: false });
        expect(stale.generation).toBe(narrowing.generation);
        const newest = await newestConversationFactId(db);
        expect(await submitConversationPages(db, auth, [narrowing])).toMatchObject({ state: 'committed', committed: 1 });
        // A full publication inserts rows; a partial one narrows the existing claim in place and inserts none.
        if (scope === 'partial') expect(await newestConversationFactId(db)).toBe(newest);
        else expect(await newestConversationFactId(db)).not.toBe(newest);
        expect(await activeClaimVisibility(db)).toEqual(['private']);
        expect(await submitConversationPages(db, auth, [stale])).toMatchObject({
          pages: [{ status: 'skipped', reason: 'revision_conflict', deleted: 0, facts_inserted: 0 }],
        });
        expect(await activeClaimVisibility(db)).toEqual(['private']);
      }, { databaseUrl });
    }, 120_000);
  }

  test(`${backend}: an older world entry cannot publish a claim that a partial publication marked private before any copy was stored`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      const auth = await putMeetings(brain, PAGE);
      const prior = 'Bob Example reviews the project plan';
      // The page already has another active conversation fact, so the partial publication below retires nothing.
      expect(await submitConversationPages(db, auth, [await freezeClaim(db, auth, { scope: 'full', attempt: 0, privateClaim: false, claims: [prior] })]))
        .toMatchObject({ state: 'committed', committed: 1 });
      const narrowing = await freezeClaim(db, auth, { scope: 'partial', attempt: 1, privateClaim: true });
      const stale = await freezeClaim(db, auth, { scope: 'full', attempt: 2, privateClaim: false, claims: [prior, CLAIM] });
      expect(stale.generation).toBe(narrowing.generation);
      expect(await submitConversationPages(db, auth, [narrowing])).toMatchObject({ state: 'committed', committed: 1 });
      expect(await activeClaimVisibility(db)).toEqual([]);
      expect(await submitConversationPages(db, auth, [stale])).toMatchObject({
        pages: [{ status: 'skipped', reason: 'revision_conflict', deleted: 0, facts_inserted: 0 }],
      });
      expect(await activeClaimVisibility(db)).toEqual([]);
    }, { databaseUrl });
  }, 120_000);

  // Round-2 privacy paths: each narrowing below commits without changing any row of PAGE, so only the page's publication
  // counter tells the older world entry, frozen at the same point, that it is stale.
  test(`${backend}: an older world entry cannot publish a claim whose only copy on the page is already expired and private`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      const auth = await putMeetings(brain, PAGE);
      const prior = 'Bob Example reviews the project plan';
      await submitConversationPages(db, auth, [await freezeClaim(db, auth, { scope: 'full', attempt: 0, privateClaim: false, claims: [prior, CLAIM] })]);
      await submitConversationPages(db, auth, [await freezeClaim(db, auth, { scope: 'full', attempt: 1, privateClaim: false, claims: [prior] })]);
      expect(await submitConversationPages(db, auth, [await freezeClaim(db, auth, { scope: 'partial', attempt: 2, privateClaim: true })]))
        .toMatchObject({ committed: 1 });
      const copies = () => db.executeRaw(`SELECT visibility, expired_at IS NOT NULL AS expired FROM facts WHERE source_markdown_slug=$1 AND fact=$2 ORDER BY id`, [PAGE, CLAIM]);
      expect(await copies()).toEqual([{ visibility: 'private', expired: true }]);
      const narrowing = await freezeClaim(db, auth, { scope: 'partial', attempt: 3, privateClaim: true });
      const stale = await freezeClaim(db, auth, { scope: 'full', attempt: 4, privateClaim: false, claims: [prior, CLAIM] });
      expect(stale.generation).toBe(narrowing.generation);
      expect(await submitConversationPages(db, auth, [narrowing])).toMatchObject({ committed: 1 });
      expect(await copies()).toEqual([{ visibility: 'private', expired: true }]);
      expect(await submitConversationPages(db, auth, [stale])).toMatchObject({
        pages: [{ status: 'skipped', reason: 'revision_conflict', deleted: 0, facts_inserted: 0 }],
      });
      expect(await activeClaimVisibility(db)).toEqual([]);
    }, { databaseUrl });
  }, 120_000);

  for (const scope of ['window', 'partial'] as const) {
    test(`${backend}: an older world entry cannot publish a claim a ${scope} publication skipped as a duplicate of a private copy on another page`, async () => {
      await managedBrain(async brain => {
        const db = brain.engine;
        const auth = await putMeetings(brain, PAGE, OTHER);
        expect(await submitConversationPages(db, auth, [await freezeClaim(db, auth, { scope: 'full', attempt: 0, privateClaim: true, slug: OTHER })]))
          .toMatchObject({ committed: 1 });
        // PAGE has no fact yet, so the partial publication offers its claim for storage, as the window one does.
        const narrowing = await freezeClaim(db, auth, { scope, attempt: 1, privateClaim: true });
        const stale = await freezeClaim(db, auth, { scope: 'full', attempt: 2, privateClaim: false });
        expect(await submitConversationPages(db, auth, [narrowing])).toMatchObject({ committed: 1, pages: [{ facts_inserted: 0 }] });
        expect(await db.executeRaw(`SELECT id FROM facts WHERE source_markdown_slug=$1`, [PAGE])).toEqual([]);
        expect(await submitConversationPages(db, auth, [stale])).toMatchObject({
          pages: [{ status: 'skipped', reason: 'revision_conflict', deleted: 0, facts_inserted: 0 }],
        });
        expect(await activeClaimVisibility(db)).toEqual([]);
      }, { databaseUrl });
    }, 120_000);
  }

  test(`${backend}: an older world entry cannot publish a claim a partial publication marked private under a private-only purge tombstone`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      const auth = await putMeetings(brain, PAGE);
      const prior = 'Bob Example reviews the project plan';
      await submitConversationPages(db, auth, [await freezeClaim(db, auth, { scope: 'full', attempt: 0, privateClaim: false, claims: [prior] })]);
      await db.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', '*', gbrain_fact_fingerprint($1))`, [CLAIM]);
      const narrowing = await freezeClaim(db, auth, { scope: 'partial', attempt: 1, privateClaim: true });
      const stale = await freezeClaim(db, auth, { scope: 'full', attempt: 2, privateClaim: false, claims: [prior, CLAIM] });
      expect(stale.generation).toBe(narrowing.generation);
      expect(await submitConversationPages(db, auth, [narrowing])).toMatchObject({ committed: 1 });
      expect(await db.executeRaw(`SELECT id FROM facts WHERE source_markdown_slug=$1 AND fact=$2`, [PAGE, CLAIM])).toEqual([]);
      expect(await submitConversationPages(db, auth, [stale])).toMatchObject({
        pages: [{ status: 'skipped', reason: 'revision_conflict', deleted: 0, facts_inserted: 0 }],
      });
      expect(await activeClaimVisibility(db)).toEqual([]);
    }, { databaseUrl });
  }, 120_000);

  test(`${backend}: a page purged and rebuilt at its slug restarts its publication counter, and an entry frozen for the old page never applies`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      const auth = await putMeetings(brain, PAGE);
      const clock = async (pageId: number) => (await db.executeRaw<{ seq: string | number }>(
        'SELECT seq FROM conversation_publication_clock WHERE page_id=$1', [pageId])).map(r => Number(r.seq));
      const purgePage = async () => {
        const snapshot = await db.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true });
        await submitPageMutation(brain.ctx, { operation: 'delete_page', params: { slug: PAGE, purge: true, expected_revision: snapshot!.revision, request_id: randomUUID() } });
        await disposePersistenceConsumer(db);
      };
      // Frozen before any publication: the old page's counter is 0, which a rebuilt page's counter also starts at.
      const stale = await freezeClaim(db, auth, { scope: 'full', attempt: 0, privateClaim: false });
      const oldId = (await db.getPage(PAGE, { sourceId: 'default' }))!.id;
      expect(stale.publication_seq).toBe(0);
      await purgePage();
      // The owner clears the content tombstone, so the same transcript is written again as a new page at the slug.
      await operations.find(o => o.name === 'unpurge_page')!.handler(brain.ctx, { slug: PAGE, source_id: 'default' });
      const rebuilt = await putMeetings(brain, PAGE);
      const fresh = (await db.getPage(PAGE, { sourceId: 'default' }))!;
      expect(fresh.id).not.toBe(oldId);
      expect(await clock(fresh.id)).toEqual([]);
      // Same transcript, version token and counter: the page id, and the fresh page's own revision, tell the old entry apart.
      expect(await currentConversationVersionToken(db, fresh)).toBe(stale.version_token);
      expect(fresh.knowledge_revision).not.toBe(stale.expected_revision);
      expect(await submitConversationPages(db, rebuilt, [stale])).toMatchObject({
        pages: [{ status: 'skipped', reason: 'page_identity_changed', deleted: 0, facts_inserted: 0 }],
      });
      expect(await activeClaimVisibility(db)).toEqual([]);
      expect(await submitConversationPages(db, rebuilt, [await freezeClaim(db, rebuilt, { scope: 'full', attempt: 1, privateClaim: true })]))
        .toMatchObject({ committed: 1 });
      expect(await clock(fresh.id)).toEqual([1]);
      // The purge's page delete cascades to the counter row, so no counter outlives its page.
      await purgePage();
      expect(await clock(fresh.id)).toEqual([]);
    }, { databaseUrl });
  }, 120_000);

  test(`${backend}: a window row keeps its slot after a partial publication marked the same claim private`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      const auth = await putMeetings(brain, PAGE);
      await submitConversationPages(db, auth, [await freezeClaim(db, auth, { scope: 'full', attempt: 0, privateClaim: false, claims: ['Bob Example reviews the project plan'] })]);
      const slotEntry = async (scope: 'partial' | 'window', attempt: number, visibility: 'private' | 'world') => {
        const page = (await db.getPage(PAGE, { sourceId: 'default' }))!;
        const versionToken = await currentConversationVersionToken(db, page);
        const input = { slug: PAGE, versionToken, since: scope === 'window' ? '2026-01-01T00:00:00.000Z' : null, segmentLimit: 10 };
        const generation = await conversationGeneration(db, auth, { ...input, page });
        return buildConversationPage(db, { engine: db.kind }, { ...input, generation, attempt, scope }, [
          { row_num: 0, source_markdown_slug: PAGE, source: CONVERSATION_FACTS_SOURCE_PREFIX, fact: 'Alice Example lives in Oslo',
            entity_slug: PERSON, dimension: 'location', value: 'Oslo', valid_from: new Date('2026-06-01'), visibility },
        ] as never, { newestEnd: null, visibility: 'world' });
      };
      expect(await submitConversationPages(db, auth, [await slotEntry('partial', 1, 'private')])).toMatchObject({ committed: 1 });
      expect(await submitConversationPages(db, auth, [await slotEntry('window', 2, 'world')])).toMatchObject({ committed: 1 });
      expect(await db.executeRaw(`SELECT expired_at IS NOT NULL AS expired, visibility, dimension, value FROM facts
        WHERE source_markdown_slug=$1 AND fact='Alice Example lives in Oslo' ORDER BY id`, [PAGE]))
        .toEqual([{ expired: false, visibility: 'world', dimension: 'location', value: 'Oslo' }]);
    }, { databaseUrl });
  }, 120_000);

  test(`${backend}: a stale entry with malformed selectors is skipped like a stale valid one, and plants no outcome`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      const auth = await putMeetings(brain, PAGE);
      const fresh = await freeze(db, auth, 'Oslo');
      const stale = await freeze(db, auth, 'Paris');
      expect(stale.generation).toBe(fresh.generation);
      expect(await submitConversationPages(db, auth, [fresh])).toMatchObject({ committed: 1 });
      const before = await active(db);
      expect(await submitConversationPages(db, auth, [stale])).toMatchObject({
        committed: 0, skipped: 1, pages: [{ status: 'skipped', reason: 'revision_conflict', page_outcome: null }],
      });
      const malformed = { ...stale, attempt: 2, selectors: { since: null, segment_limit: 'not-a-number' as unknown as number } };
      expect(await submitConversationPages(db, auth, [malformed])).toMatchObject({
        committed: 0, skipped: 1, pages: [{ status: 'skipped', reason: 'revision_conflict', page_outcome: null }],
      });
      expect(await active(db)).toEqual(before);
      // The winning entry's fact stays active and the stale entry planted no outcome.
      expect((await active(db)).map(r => r.fact)).toContain('Alice Example lives in Oslo');
      expect((await active(db)).map(r => r.fact)).not.toContain('Alice Example lives in Paris');
      expect((await active(db)).map(r => r.fact)).not.toContain('EXTRACTION_NOT_APPLICABLE');
    }, { databaseUrl });
  }, 120_000);

  test(`${backend}: exact batch replays survive compaction, but regrouping a member cannot replace its own rows`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      const auth = await putMeetings(brain, PAGE, OTHER);
      const b = await freeze(db, auth, 'Oslo');
      const send = () => submitConversationPages(db, auth, [b]);
      const first = await send();
      expect(first).toMatchObject({ committed: 1 });
      const before = await active(db);
      expect((await send()).request_id).toBe(first.request_id);
      const [receipt] = await db.executeRaw<Pick<WriteRequest, 'id' | 'principal_kind' | 'principal_id'>>(
        'SELECT id, principal_kind, principal_id FROM persistence_requests WHERE request_id=$1', [first.request_id]);
      expect(await compactReceipt(db, receipt)).not.toHaveProperty('skipped');
      expect((await send()).request_id).toBe(first.request_id);
      expect(await submitConversationPages(db, auth, [b, await freeze(db, auth, 'Rome', OTHER)])).toMatchObject({
        pages: [{ status: 'skipped', reason: 'revision_conflict' }, { status: 'committed' }],
      });
      expect(await active(db)).toEqual(before);
    }, { databaseUrl });
  }, 120_000);

  test(`${backend}: partial, full, forced and resubmitted extractions advance only on commit`, async () => {
    await managedBrain(async brain => {
      const db = brain.engine;
      await putMeetings(brain, PAGE);
      let calls = 0;
      const count = async () => { calls++; };
      expect(await extract(db, count, { segmentLimit: 1 })).toMatchObject({ pages_processed: 1, segments_processed: 1 });
      expect(await active(db)).toHaveLength(1);
      expect(await extract(db, count)).toMatchObject({ pages_processed: 1, segments_processed: 2 });
      expect(await extract(db, count, { force: true })).toMatchObject({ pages_processed: 1, segments_processed: 2 });
      const snapshot = await active(db);
      installFaultHook(async point => {
        if (point === 'consumer:prepared') throw Object.assign(new Error('interrupted publication'), { code: 'storage_error' });
      });
      try {
        expect((await extract(db, count, { force: true })).pages_failed).toBe(1);
      } finally { installFaultHook(undefined); }
      expect(await active(db)).toEqual(snapshot);
      const paid = calls;
      expect((await extract(db, count, { force: true })).pages_processed).toBe(1);
      expect(calls).toBe(paid);
      expect(await active(db)).not.toEqual(snapshot);
    }, { databaseUrl });
  }, 120_000);

  if (backend === 'postgres') {
    test('postgres: concurrent batches settle one winner on the shared page and publish its companion', async () => {
      await managedActors(async (brain, peer) => {
        const db = brain.engine;
        const auth = await putMeetings(brain, PAGE, OTHER);
        const a = await freeze(db, auth, 'Paris');
        const b = await freeze(peer, auth, 'Oslo');
        const other = await freeze(peer, auth, 'Rome', OTHER);
        const [one, two] = await Promise.all([submitConversationPages(db, auth, [a]), submitConversationPages(peer, auth, [b, other])]);
        const results = [one, two].map(r => (r.pages as ConversationPageResult[])[0]);
        expect(results.map(r => r.status).sort()).toEqual(['committed', 'skipped']);
        expect(results.find(r => r.status === 'skipped')?.reason).toBe('revision_conflict');
        expect(two.pages).toMatchObject([{}, { slug: OTHER, status: 'committed' }]);
        expect(await active(db)).toMatchObject([{ value: results[0].status === 'committed' ? 'Paris' : 'Oslo' }, { fact: 'EXTRACTION_COMPLETE' }]);
        expect(await active(peer, OTHER)).toMatchObject([{ value: 'Rome' }, { fact: 'EXTRACTION_COMPLETE' }]);
      });
    }, 120_000);

    test('postgres: ordinary unmanaged extraction skips the page held by another extractor', async () => {
      await actors(async (db, peer) => {
        await importFromContent(db, PAGE, transcript, { noEmbed: true, sourceId: 'default' });
        let contender: Awaited<ReturnType<typeof extract>> | undefined;
        let calls = 0;
        const result = await extract(db, async () => {
          contender ??= await extract(peer, async () => { calls++; });
        });
        expect(contender).toMatchObject({ pages_lock_skipped: 1, pages_processed: 0 });
        expect(calls).toBe(0);
        expect(result).toMatchObject({ pages_processed: 1, pages_failed: 0 });
        expect((await active(peer)).map(r => r.fact)).toEqual([
          'Alice Example sends the project plan', 'Bob Example reviews the project plan', 'EXTRACTION_COMPLETE',
        ]);
      });
    }, 120_000);
  }

  for (const writeThrough of [false, true]) {
    test(`${backend}: losing supersession cannot mirror its deadline (write-through=${writeThrough})`, async () => {
      await withFence(async (db, peer, file, [id], reopen) => {
        const result = await afterFactRead(db, async () => {
          expect(await forgetFactInFence(peer, id, winner)).toMatchObject({ ok: true, path: writeThrough ? 'fence' : 'legacy_db' });
        }, actor => forgetFactInFence(actor, id, loser));
        expect(result).toMatchObject({ ok: false, path: 'already_expired' });
        await expectExpiry(db);
        await reopen();
        await runExtractFacts(db, { slugs: [PERSON] });
        await expectExpiry(db);
        const body = readFileSync(file, 'utf8');
        if (!writeThrough) return expect(body).toBe(fence);
        expectStrike(body);
        const fresh = await isolatedSharedSkillsEngine(databaseUrl);
        try {
          await indexFence(fresh.engine, body);
          await expectExpiry(fresh.engine);
        } finally { await fresh.close(); }
      }, writeThrough);
    }, 120_000);
  }

  if (backend === 'postgres') {
    test('postgres: both expiry updates wait on the same row, only the winner strikes the fence', async () => {
      await withFence(async (db, peer, file, [id]) => {
        let pending!: Promise<ForgetFactResult[]>;
        await db.transaction(async tx => {
          await tx.executeRaw('SELECT id FROM facts WHERE id=$1 FOR UPDATE', [id]);
          pending = Promise.all([forgetFactInFence(db, id, winner), forgetFactInFence(peer, id, loser)]);
          await waitFor(async () => {
            await tx.executeRaw('SELECT pg_stat_clear_snapshot()');
            const waiting = await tx.executeRaw(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
              AND wait_event_type='Lock' AND query LIKE 'UPDATE facts SET valid_until%'`);
            return waiting.length === 2;
          }, { label: 'two blocked expiry UPDATEs' });
        });
        const results = await pending;
        expect(results.map(r => r.path).sort()).toEqual(['already_expired', 'fence']);
        expect(results.filter(r => r.ok)).toHaveLength(1);
        const row = results[0].ok ? 2 : 3;
        await expectExpiry(db, row);
        expectStrike(readFileSync(file, 'utf8'), row);
      });
    }, 120_000);
  }

  for (const [name, first, last, withdrawals] of [
    ['retirement after supersession', winner, { retired: 'removed' }, 0],
    ['withdrawal after supersession', winner, { reason: 'removed' }, 1],
    ['withdrawal after withdrawal', { reason: 'first' }, { reason: 'second' }, 1],
  ] as const) {
    test(`${backend}: ${name} preserves the winning fence and durable withdrawals`, async () => {
      await withFence(async (db, peer, file, [id]) => {
        let saved = '';
        const result = await afterFactRead(db, async () => {
          expect(await forgetFactInFence(peer, id, first)).toMatchObject({ ok: true, path: 'fence' });
          saved = readFileSync(file, 'utf8');
        }, actor => forgetFactInFence(actor, id, last));
        expect(result).toMatchObject({ ok: false, path: 'already_expired' });
        expect(readFileSync(file, 'utf8')).toBe(saved);
        if (first === winner) {
          expectStrike(saved);
          await expectExpiry(db);
        } else expect(saved).toContain('forgotten: first');
        expect(await db.executeRaw('SELECT 1 FROM fact_withdrawals')).toHaveLength(withdrawals);
      });
    }, 120_000);
  }

  for (const change of ['delete', 'private']) {
    test(`${backend}: concurrent ${change} hides facts from world-only supersession, retirement and withdrawal`, async () => {
      await withFence(async (db, peer, file, ids) => {
        const body = (await db.getPage(PERSON, { sourceId: 'default' }))!.compiled_truth;
        for (const [i, options] of [winner, { retired: 'removed' }, { reason: 'withdraw' }].entries()) {
          const result = await afterFactRead(db, async () => {
            await peer.executeRaw(change === 'delete' ? 'DELETE FROM facts WHERE id=$1' : `UPDATE facts SET visibility='private' WHERE id=$1`, [ids[i]]);
          }, actor => forgetFactInFence(actor, ids[i], { ...options, sourceId: 'default', worldOnly: true }));
          expect(result).toMatchObject({ ok: false, path: 'not_found' });
        }
        expect(readFileSync(file, 'utf8')).toBe(fence);
        expect((await db.getPage(PERSON, { sourceId: 'default' }))!.compiled_truth).toBe(body);
        expect(await db.executeRaw('SELECT 1 FROM fact_withdrawals')).toHaveLength(0);
        expect(await db.executeRaw(`SELECT id FROM facts WHERE visibility='private' AND expired_at IS NULL`)).toHaveLength(change === 'delete' ? 0 : 3);
      });
    }, 120_000);
  }

  for (const writeThrough of [true, false]) {
    test(`${backend}: a world-only supersession whose row a reconcile reactivated and narrowed to private in its gap strikes nothing (write-through=${writeThrough})`, async () => {
      await withFence(async (db, peer, file, [id, second]) => {
        const body = (await db.getPage(PERSON, { sourceId: 'default' }))!.compiled_truth;
        const gap = inGap(db, writeThrough, async () => {
          await runExtractFacts(peer, { slugs: [PERSON] });
          await peer.executeRaw(`UPDATE facts SET visibility='private' WHERE id=$1`, [id]);
        });
        const result = await forgetFactInFence(gap.actor, id, { sourceId: 'default', worldOnly: true,
          supersededBy: { rowNum: 2, validUntil: new Date('2030-01-01'), factId: second } });
        expect(gap.fired()).toBe(true);
        expect(result).toMatchObject({ ok: false, path: 'not_found' });
        expect(await db.executeRaw(`SELECT expired_at IS NOT NULL AS expired, visibility, superseded_by::int AS superseded_by FROM facts WHERE id=$1`, [id]))
          .toEqual([{ expired: false, visibility: 'private', superseded_by: null }]);
        expect(readFileSync(file, 'utf8')).toBe(fence);
        expect((await db.getPage(PERSON, { sourceId: 'default' }))!.compiled_truth).toBe(body);
      }, writeThrough);
    }, 120_000);
  }

  test(`${backend}: a competing supersession or failed expiry cannot steal or plant the audit link`, async () => {
    await withFence(async (db, peer, file, [id, second, third]) => {
      const link = async (factId = id) => (await db.executeRaw('SELECT superseded_by::int AS replacement, expired_at IS NOT NULL AS expired FROM facts WHERE id=$1', [factId]))[0];
      const failing = new Proxy(db, {
        get(target, prop) {
          if (prop === 'executeRaw') return async () => { throw new Error('simulated transient expiry failure'); };
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect(await expireSuperseded(failing, id, third)).toBe(false);
      expect(await link()).toEqual({ replacement: null, expired: false });
      const loserOutcome = await afterFactRead(db, async () => {
        expect(await expireSuperseded(peer, id, second)).toBe(true);
        expect(await link()).toEqual({ replacement: second, expired: true });
      }, actor => expireSuperseded(actor, id, third));
      expect(loserOutcome).toBe(false);
      expect(await expireSuperseded(failing, id, third)).toBe(false);
      expect(await link()).toEqual({ replacement: second, expired: true });
      expectStrike(readFileSync(file, 'utf8'));
      await expectExpiry(db);
    });
  }, 120_000);

  for (const writeThrough of [true, false]) {
    test(`${backend}: a fence reconcile between the supersession expiry and the fence strike cannot reactivate the row (write-through=${writeThrough})`, async () => {
      await withFence(async (db, _, file, [id, second]) => {
        const rowOne = async () => (await db.executeRaw<{ expired: boolean; superseded_by: number | null }>(
          `SELECT expired_at IS NOT NULL AS expired, superseded_by::int AS superseded_by FROM facts WHERE source_markdown_slug=$1 AND row_num=1`, [PERSON]))[0];
        let inGap: unknown;
        // After its expiry commits and before it takes the page lock for the strike, forget reads the source path on
        // the file tier and the write-through setting on the database-only tier.
        const gapMethod = writeThrough ? 'readSourceLocalPath' : 'getConfig';
        const actor = new Proxy(db, { get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop !== gapMethod) return value.bind(target);
          return async (...args: unknown[]) => {
            if (inGap === undefined && (writeThrough || args[0] === 'sync.write_through')) {
              inGap = await rowOne();
              await runExtractFacts(db, { slugs: [PERSON] });
            }
            return value.apply(target, args);
          };
        } });
        const supersededBy = { ...winner.supersededBy, factId: second };
        expect(await forgetFactInFence(actor, id, { supersededBy })).toMatchObject({ ok: true, path: writeThrough ? 'fence' : 'legacy_db' });
        expect(inGap).toEqual({ expired: true, superseded_by: second });
        expect(await rowOne()).toEqual({ expired: true, superseded_by: second });
        const body = readFileSync(file, 'utf8');
        if (writeThrough) expectStrike(body);
        else expect(body).toBe(fence);
        await expectExpiry(db);
        await runExtractFacts(db, { slugs: [PERSON] });
        expect(await rowOne()).toEqual({ expired: true, superseded_by: second });
      }, writeThrough);
    }, 120_000);
  }

  test(`${backend}: a supersession and reconciles on a second connection contend safely; the Markdown and the database agree`, async () => {
    await withFence(async (db, peer, file, [id, second]) => {
      const reconciles: ExtractFactsResult[] = [];
      const reconcileLoop = async () => { for (let i = 0; i < 6; i++) reconciles.push(await runExtractFacts(peer, { slugs: [PERSON] })); };
      const [result] = await Promise.all([forgetFactInFence(db, id, { supersededBy: { ...winner.supersededBy, factId: second } }), reconcileLoop()]);
      expect(result).toMatchObject({ ok: true, path: 'fence' });
      expect(reconciles).toHaveLength(6);
      for (const run of reconciles) {
        expect(run.pagesFailed).toBe(0);
        expect(run.warnings.filter(w => /55P03|40P01|deadlock|lock_not_available/i.test(w))).toEqual([]);
      }
      const rowOne = await db.executeRaw(`SELECT expired_at IS NOT NULL AS expired, superseded_by::int AS superseded_by FROM facts
        WHERE source_markdown_slug=$1 AND row_num=1`, [PERSON]);
      expect(rowOne).toEqual([{ expired: true, superseded_by: second }]);
      const body = readFileSync(file, 'utf8');
      expectStrike(body);
      await expectExpiry(db);
      await runExtractFacts(peer, { slugs: [PERSON] });
      await expectExpiry(db);
      // The Markdown is the parent: a brain rebuilt from the file alone carries the same expiry.
      const fresh = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await indexFence(fresh.engine, body);
        await expectExpiry(fresh.engine);
      } finally { await fresh.close(); }
    });
  }, 120_000);

  test(`${backend}: forget takes no page guard after its expiry and holds no transaction while it waits for the page lock`, async () => {
    await withFence(async (db, peer, file, [id, second]) => {
      const expiredIn = async (engine: BrainEngine) => (await engine.executeRaw<{ expired: boolean }>(
        'SELECT expired_at IS NOT NULL AS expired FROM facts WHERE id=$1', [id]))[0]?.expired === true;
      // forget takes the source filesystem lease just before it waits for the page lock.
      const leased = async (engine: BrainEngine) => (await engine.executeRaw(
        `SELECT 1 FROM gbrain_cycle_locks WHERE id LIKE 'gbrain-fs:%' AND ttl_expires_at > now()`)).length > 0;
      const held = await acquirePageLock(PERSON, { timeoutMs: 5_000 });
      expect(held).not.toBeNull();
      let pending!: Promise<ForgetFactResult>;
      let settled = false;
      const start = () => {
        pending = forgetFactInFence(db, id, { supersededBy: { ...winner.supersededBy, factId: second } });
        void pending.then(() => { settled = true; }, () => { settled = true; });
      };
      try {
        if (backend === 'postgres') {
          // A second connection takes the page guard first, as reconciliation does (guard, then fact rows). The expiry
          // still commits, so forget's expiry transaction never asks for the guard after it locks the row.
          await peer.transaction(async tx => {
            await tx.executeRaw("SET LOCAL lock_timeout = '2s'");
            await tx.lockPageKeys([{ sourceId: 'default', slug: PERSON }]);
            start();
            await waitFor(() => expiredIn(tx), { timeoutMs: 15_000, label: 'expiry committed while another connection holds the page guard' });
            await waitFor(() => leased(tx), { timeoutMs: 15_000, label: 'forget holds the source lease and waits for the page lock' });
            // While forget waits for the page lock, no other connection holds a lock on the fact rows or the page guards.
            const until = Date.now() + 1_500;
            do {
              const locks = await tx.executeRaw(`SELECT l.locktype, l.mode FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                WHERE a.datname = current_database() AND l.pid <> pg_backend_pid() AND l.granted
                  AND l.relation IN ('facts'::regclass, 'page_write_guards'::regclass)`);
              expect(locks).toEqual([]);
            } while (Date.now() < until);
            await tx.executeRaw('SELECT id FROM facts WHERE id=$1 FOR UPDATE', [id]);
          });
        } else {
          start();
          await waitFor(() => expiredIn(peer), { timeoutMs: 15_000, label: 'expiry committed' });
          await waitFor(() => leased(peer), { timeoutMs: 15_000, label: 'forget holds the source lease and waits for the page lock' });
          // PGLite has one connection: a transaction forget left open while it waits for the page lock would stall this one.
          let timer: ReturnType<typeof setTimeout> | undefined;
          const stalled = new Promise<'stalled'>(resolve => { timer = setTimeout(() => resolve('stalled'), 10_000); });
          const locked = peer.transaction(async tx => {
            await tx.lockPageKeys([{ sourceId: 'default', slug: PERSON }]);
            await tx.executeRaw('SELECT id FROM facts WHERE id=$1 FOR UPDATE', [id]);
            return 'locked' as const;
          });
          expect(await Promise.race([locked, stalled])).toBe('locked');
          clearTimeout(timer);
        }
        expect(settled).toBe(false);
      } finally { await held!.release(); }
      expect(await pending).toMatchObject({ ok: true, path: 'fence' });
      expectStrike(readFileSync(file, 'utf8'));
      await expectExpiry(db);
      await runExtractFacts(peer, { slugs: [PERSON] });
      await expectExpiry(db);
    });
  }, 120_000);

  const competitors = {
    supersession: (third: number) => ({ supersededBy: { ...loser.supersededBy, factId: third } }),
    retirement: () => ({ retired: 'removed' }),
    withdrawal: () => ({ reason: 'removed' }),
  };
  // On the database-only tier the withdrawal's own body strike writes the generic withdrawal marker, not its reason.
  const markers = { supersession: 'superseded by #3', retirement: 'retired: removed', withdrawal: 'forgotten: ' };

  for (const writeThrough of [true, false]) {
    for (const name of ['supersession', 'retirement', 'withdrawal'] as const) {
      test(`${backend}: a ${name} that wins after a reconcile in the supersession's gap is the only strike (write-through=${writeThrough})`, async () => {
        await withFence(async (db, peer, file, [id, second, third]) => {
          let competitor: ForgetFactResult | undefined;
          // The reconcile reactivates the expired row; the competing forget then expires, links and strikes it first.
          const gap = inGap(db, writeThrough, async () => {
            await runExtractFacts(peer, { slugs: [PERSON] });
            competitor = await forgetFactInFence(peer, id, competitors[name](third));
          });
          const result = await forgetFactInFence(gap.actor, id, { supersededBy: { ...winner.supersededBy, factId: second } });
          expect(gap.fired()).toBe(true);
          expect(competitor).toMatchObject({ ok: true, path: writeThrough ? 'fence' : 'legacy_db' });
          expect(result).toMatchObject({ ok: false, path: 'already_expired' });
          expect(await factRow(db, id)).toMatchObject({ expired: true, superseded_by: name === 'supersession' ? third : null,
            ...(name === 'supersession' ? { until: '2031-01-01' } : {}) });
          const line = founded(writeThrough ? readFileSync(file, 'utf8') : (await db.getPage(PERSON, { sourceId: 'default' }))!.compiled_truth);
          expect(line).toContain(markers[name]);
          expect(line).not.toContain('superseded by #2');
          if (!writeThrough) expect(readFileSync(file, 'utf8')).toBe(fence);
          expect(await db.executeRaw('SELECT 1 FROM fact_withdrawals')).toHaveLength(name === 'withdrawal' ? 1 : 0);
        }, writeThrough);
      }, 120_000);
    }
  }

  for (const name of ['supersession', 'retirement', 'withdrawal'] as const) {
    const outcome = name === 'withdrawal' ? 'still expires the row and says so' : 'fails closed';
    test(`${backend}: a database-only ${name} that cannot take the page lock after a reconcile in its gap ${outcome}`, async () => {
      await withFence(async (db, peer, file, [id, second]) => {
        let held = null as Awaited<ReturnType<typeof acquirePageLock>>;
        const gap = inGap(db, false, async () => {
          await runExtractFacts(peer, { slugs: [PERSON] });
          held = await acquirePageLock(PERSON, { timeoutMs: 5_000 });
        });
        const options = name === 'supersession' ? { supersededBy: { ...winner.supersededBy, factId: second } } : competitors[name]();
        const pending = forgetFactInFence(gap.actor, id, options);
        try {
          if (name === 'withdrawal') {
            const result = await pending;
            // The durable withdrawal keeps the row expired; only the locked body strike was lost, and the result says so.
            expect(result).toMatchObject({ ok: true, path: 'legacy_db' });
            expect(result.warning).toMatch(/page_body_not_struck.*could not acquire lock/);
          } else await expect(pending).rejects.toThrow(/could not acquire lock/);
        } finally { await held?.release(); }
        expect(gap.fired()).toBe(true);
        expect(held).not.toBeNull();
        // A supersession or retirement could not restore its expiry over the reconcile, so it reports a failure instead of success.
        expect(await factRow(db, id)).toMatchObject({ expired: name === 'withdrawal', superseded_by: null });
        expect(readFileSync(file, 'utf8')).toBe(fence);
        expect(await db.executeRaw('SELECT 1 FROM fact_withdrawals')).toHaveLength(name === 'withdrawal' ? 1 : 0);
      }, false);
    }, 120_000);
  }

  for (const writeThrough of [true, false]) {
    test(`${backend}: a cleared link on an expired cross-page supersession in its gap is restored (write-through=${writeThrough})`, async () => {
      await withFence(async (db, peer, _, [id, second]) => {
        // A reconcile whose plan read the row before the expiry committed clears its link in the supersession sync and
        // leaves it expired. This is that write.
        const gap = inGap(db, writeThrough, () => peer.setFactSupersededBy('default', id, null));
        const result = await forgetFactInFence(gap.actor, id, { supersededBy: { rowNum: null, factId: second } });
        expect(gap.fired()).toBe(true);
        expect(result).toMatchObject({ ok: true, path: writeThrough ? 'fence' : 'legacy_db' });
        expect(await factRow(db, id)).toMatchObject({ expired: true, superseded_by: second });
      }, writeThrough);
    }, 120_000);
  }

  for (const writeThrough of [true, false]) {
    test(`${backend}: a later reconcile keeps the link of a supersession by a fact on another page (write-through=${writeThrough})`, async () => {
      await withFence(async (db, _, file, [id, second]) => {
        // A supersession by a fact on another page names no row, so forget writes the bare `superseded` marker.
        expect(await forgetFactInFence(db, id, { supersededBy: { rowNum: null, factId: second } })).toMatchObject({ ok: true });
        expect(founded(writeThrough ? readFileSync(file, 'utf8') : (await db.getPage(PERSON, { sourceId: 'default' }))!.compiled_truth)).toMatch(/~~Founded acme-example~~.*\| superseded \|$/);
        await runExtractFacts(db, { slugs: [PERSON] });
        expect(await factRow(db, id)).toMatchObject({ expired: true, superseded_by: second });
      }, writeThrough);
    }, 120_000);
  }

  for (const writeThrough of [true, false]) {
    test(`${backend}: a later reconcile keeps both links of a two-hop chain that ends at a fact on another page (write-through=${writeThrough})`, async () => {
      await withFence(async (db, _, __, [id, second, third]) => {
        expect(await forgetFactInFence(db, id, { supersededBy: { rowNum: 2, validUntil: new Date('2030-01-01'), factId: second } })).toMatchObject({ ok: true });
        expect(await forgetFactInFence(db, second, { supersededBy: { rowNum: null, factId: third } })).toMatchObject({ ok: true });
        await runExtractFacts(db, { slugs: [PERSON] });
        expect(await factRow(db, id)).toMatchObject({ expired: true, superseded_by: second });
        expect(await factRow(db, second)).toMatchObject({ expired: true, superseded_by: third });
      }, writeThrough);
    }, 120_000);
  }

  for (const writeThrough of [true, false]) {
    test(`${backend}: a reconcile planned before a supersession by a fact on another page cannot clear its link after the expiry is reasserted (write-through=${writeThrough})`, async () => {
      await withFence(async (db, peer, file, [id, second]) => {
        // A reconcile planned before the expiry, with only inserts to write, applies without the page lock. Its plan
        // still reads row 1 as active and unlinked, so it lands here, between the reassert and the strike.
        const added = fence.replace('| 3 | Left', '| 4 | Moved to Oslo | fact | 1.0 | world | high | 2032-01-01 |  | test |  |\n| 3 | Left');
        writeFileSync(file, added);
        expect((await importFromContent(db, PERSON, added, { noEmbed: true, sourceId: 'default' })).status).toBe('imported');
        let reasserted = false;
        let pending: Promise<ExtractFactsResult> | null = null;
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const planned = new Promise<void>(resolve => {
          const reconciler = new Proxy(peer, { get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') return value;
            if (prop !== 'transaction') return value.bind(target);
            return async (...args: unknown[]) => { resolve(); await gate; return value.apply(target, args); };
          } });
          pending = runExtractFacts(reconciler, { slugs: [PERSON] });
        });
        await planned;
        const actor = new Proxy(db, { get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop !== 'transaction') return value.bind(target);
          return async (fn: (tx: BrainEngine) => Promise<unknown>) => {
            let reassert = false;
            const out = await value.call(target, (tx: BrainEngine) => fn(new Proxy(tx, { get(t, p) {
              const v = Reflect.get(t, p, t);
              if (p === 'executeRaw') return (sql: string, params?: unknown[]) => { if (sql.includes('FOR UPDATE OF f')) reassert = true; return v.call(t, sql, params); };
              return typeof v === 'function' ? v.bind(t) : v;
            } })));
            if (reassert && !reasserted) { reasserted = true; release(); await pending; }
            return out;
          };
        } });
        expect(await forgetFactInFence(actor, id, { supersededBy: { rowNum: null, factId: second } })).toMatchObject({ ok: true });
        expect(reasserted).toBe(true);
        expect((await pending!)).toMatchObject({ factsInserted: 1 });
        expect(await factRow(db, id)).toMatchObject({ expired: true, superseded_by: second });
        await runExtractFacts(db, { slugs: [PERSON] });
        expect(await factRow(db, id)).toMatchObject({ expired: true, superseded_by: second });
      }, writeThrough);
    }, 120_000);
  }

  const unlinks = {
    'the marker is removed': (line: string) => line.replace(/\| superseded \|$/, '|  |'),
    'an edit makes the row active again': (line: string) => line.replace('~~Founded acme-example~~', 'Founded acme-example'),
  };
  for (const [edit, change] of Object.entries(unlinks)) {
    test(`${backend}: a reconcile clears the link of a supersession by a fact on another page when ${edit}`, async () => {
      await withFence(async (db, _, file, [id, second]) => {
        expect(await forgetFactInFence(db, id, { supersededBy: { rowNum: null, factId: second } })).toMatchObject({ ok: true, path: 'fence' });
        await runExtractFacts(db, { slugs: [PERSON] });
        const body = readFileSync(file, 'utf8');
        const edited = body.replace(founded(body), change(founded(body)));
        expect(edited).not.toBe(body);
        writeFileSync(file, edited);
        expect((await importFromContent(db, PERSON, edited, { noEmbed: true, sourceId: 'default' })).status).toBe('imported');
        await runExtractFacts(db, { slugs: [PERSON] });
        expect(await factRow(db, id)).toMatchObject({ expired: edit !== 'an edit makes the row active again', superseded_by: null });
      });
    }, 120_000);
  }

  test(`${backend}: uninterrupted scope check, supersession, retirement and withdrawal`, async () => {
    await withFence(async (db, _, file, [id, second, third]) => {
      expect(await forgetFactInFence(db, id, { sourceId: 'other' })).toMatchObject({ ok: false, path: 'not_found' });
      expect(readFileSync(file, 'utf8')).toBe(fence);
      expect(await forgetFactInFence(db, id, winner)).toMatchObject({ ok: true, path: 'fence' });
      expect(await forgetFactInFence(db, second, { retired: 'removed' })).toMatchObject({ ok: true, path: 'fence' });
      expect(await forgetFactInFence(db, third, { reason: 'withdraw' })).toMatchObject({ ok: true, path: 'fence' });
      const body = readFileSync(file, 'utf8');
      expectStrike(body);
      expect(body).toContain('retired: removed');
      expect(body).toContain('forgotten: withdraw');
      expect(await db.executeRaw('SELECT 1 FROM fact_withdrawals')).toHaveLength(1);
    });
  }, 120_000);

  test(`${backend}: concurrent remote managed forget_fact requests have exactly one successful receipt`, async () => {
    await managedBrain(async ({ ctx, engine }) => {
      const remote = { ...ctx, remote: true };
      const { id } = await submitRememberMutation(remote, {
        fact: 'Alice Example reviews the plan', provenance: 'test', visibility: 'world', request_id: randomUUID(),
      });
      const send = () => submitForgetMutation(remote, 'forget_fact', { id, request_id: randomUUID() }, 30_000);
      const results = await Promise.allSettled([send(), send()]);
      expect(results.filter(r => r.status === 'fulfilled')).toMatchObject([{ value: { state: 'committed' } }]);
      expect(results.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { code: 'fact_already_expired' } }]);
      expect(await engine.executeRaw('SELECT 1 FROM fact_withdrawals')).toHaveLength(1);
    }, { databaseUrl });
  }, 120_000);
}
