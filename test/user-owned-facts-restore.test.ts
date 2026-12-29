/** #13276: a restore replays the purges made after its backup. A fact a person confirmed comes out of that as the purge left it. */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { purgeMirrorPath, readPurgeMirror, replayPurges, replayPurgesFromDatabase } from '../src/core/belief/purge-mirror.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { openFileBeliefBrain } from './helpers/belief-ledger.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { KEYS, MINE, NOTE, ownedFactsBrain, PERSON, TEXT, type OwnedFactsBrain } from './helpers/owned-facts-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

/** Everyone may read the note, and what comes from it is kept private. */
const limitNote = (b: OwnedFactsBrain) => b.put(NOTE, 'Quarterly review', 'meeting', TEXT, { date: '2026-03-02', visibility: 'world', access: 'restricted' });
/** What happens before the backup, what happens after it and before the purge, whether the purge kept the fact, and who may read it at the end
 * (`line`: what the person's page still says, where that differs). */
const CASES: Array<{ name: string; private?: true; before(b: OwnedFactsBrain): Promise<void>; after(b: OwnedFactsBrain): Promise<void>; kept: boolean; end: 'gone' | 'private' | 'world'; line?: 'world' }> = [
  { name: 'became private after the backup', before: b => b.own('confirmed'), after: b => b.hideNote(), kept: false, end: 'gone' },
  { name: 'was private already', before: async b => { await b.own('confirmed'); await b.hideNote(); }, after: async () => {}, kept: false, end: 'gone' },
  { name: 'became private after the backup and left a private fact', private: true, before: b => b.own('confirmed'), after: b => b.hideNote(), kept: true, end: 'private' },
  { name: 'left a fact that became private after the backup', before: b => b.own('confirmed'), after: async ({ engine }) => {
    const [mode] = await engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("UPDATE facts SET visibility='private' WHERE fact=$1", [MINE]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [mode!.enabled]);
  }, kept: true, end: 'gone' },
  { name: 'was private at the backup and open to everyone when it was purged', before: async b => { await b.own('confirmed'); await b.hideNote(); }, after: b => b.put(NOTE, 'Quarterly review', 'meeting', TEXT, { date: '2026-03-02', visibility: 'world' }), kept: true, end: 'world' },
  { name: 'was private by another key all along', before: async b => { await b.own('confirmed'); await limitNote(b); }, after: async () => {}, kept: true, end: 'private', line: 'world' },
  { name: 'became private by another key after the backup', before: b => b.own('confirmed'), after: b => limitNote(b), kept: true, end: 'private', line: 'world' },
  { name: 'was open to everyone', before: b => b.own('confirmed'), after: async () => {}, kept: true, end: 'world' },
  { name: 'was open to everyone, with the fact confirmed after the backup', before: async () => {}, after: b => b.own('confirmed'), kept: true, end: 'world' },
];
const DATABASE = process.env.DATABASE_URL;
const CONTEXT = { sourceId: 'default', dryRun: false, logger: { info() {}, warn() {}, error() {} } };

async function expectEnd(engine: BrainEngine, brain: OwnedFactsBrain, end: 'gone' | 'private' | 'world', line: string = end) {
  expect(await engine.getPage(NOTE, { sourceId: 'default' })).toBeNull();
  expect(await engine.executeRaw('SELECT visibility,trust_tier FROM facts WHERE fact=$1 AND expired_at IS NULL', [MINE])).toEqual(end === 'gone' ? [] : [{ visibility: end, trust_tier: 'user_confirmed' }]);
  expect(await brain.recall()).toEqual(end === 'gone' ? [] : [MINE]);
  expect(await brain.recall(true)).toEqual(end === 'world' ? [MINE] : []);
  const rows = (await brain.personPage()).split('\n').filter(line => line.includes(MINE));
  if (end === 'gone') return;
  expect(await engine.executeRaw('SELECT visibility,subject FROM fact_purges WHERE fact_hash=gbrain_fact_fingerprint($1)', [MINE])).toEqual([]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain(`| ${line} |`);
  expect(rows[0]).not.toContain('~~');
}

for (const kind of testBackends()) describe(`a confirmed fact after a restore (${kind})`, () => {
  afterEach(() => { __setChatTransportForTests(null); resetGateway(); });
  for (const c of CASES) {
    if (kind === 'pglite') test(`unmanaged: a purged page that ${c.name}`, () => withEnv(KEYS, async () => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-owned-restore-')), path = join(home, '.gbrain', 'brain.pglite'), root = join(home, 'content');
      mkdirSync(join(home, '.gbrain')); mkdirSync(root);
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: path }));
      const session = async (at: string, run: (b: OwnedFactsBrain) => Promise<void>, first = false) => {
        const { brain, close } = await openFileBeliefBrain(at, 'default', root);
        try {
          if (first) { await brain.engine.initSchema(); await brain.engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]); }
          await run(await ownedFactsBrain(brain.engine, brain.ctx, false, first));
        } finally { await close(); }
      };
      try {
        await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          await session(path, async b => { if (c.private) await b.engine.setConfig('facts.default_visibility', 'private'); await b.note(); await c.before(b); }, true);
          const archive = join(home, 'copy.gbrain-backup'), into = join(home, 'restored');
          await createPgliteBackup({ root: home, output: archive });
          await session(path, async b => { await c.after(b); expect((await b.remove(NOTE, true)).kept_facts ?? []).toHaveLength(c.kept ? 1 : 0); });
          expect((await restorePgliteBackup({ archive, into })).purge_replay?.state).toBe('complete');
          await session(join(into, '.gbrain', 'brain.pglite'), b => expectEnd(b.engine, b, c.end, c.line));
        });
      } finally { rmSync(home, { recursive: true, force: true }); }
    }), 180_000);
    else for (const from of ['the database before it', 'the purge record'] as const) test(`managed: a purged page that ${c.name}, replayed from ${from}`, () => withEnv(KEYS, () => managedBrain(async ({ engine, ctx }) => {
      const b = await ownedFactsBrain(engine, ctx, true, true);
      if (c.private) await engine.setConfig('facts.default_visibility', 'private');
      await b.note();
      await c.before(b);
      assertSafeE2eDatabaseUrl(DATABASE!);
      const url = new URL(DATABASE!), clone = `gbrain_test_owned_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      const admin = postgres(url.toString(), { max: 1, prepare: false });
      const [{ db }] = await engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
      await disposePersistenceConsumer(engine);
      await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${db}' AND pid<>pg_backend_pid()`);
      await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
      const archivedAt = new Date().toISOString(), restored = new PostgresEngine();
      try {
        await c.after(b);
        expect((await b.remove(NOTE, true)).kept_facts ?? []).toHaveLength(c.kept ? 1 : 0);
        url.pathname = `/${clone}`;
        await restored.connect({ database_url: url.toString(), poolSize: 2 });
        const replay = from === 'the purge record' ? await replayPurges(restored, { lines: readPurgeMirror(purgeMirrorPath()), archivedAt, apply: true })
          : await replayPurgesFromDatabase(restored, engine, archivedAt);
        expect(replay.state).toBe('complete');
        await expectEnd(restored, await ownedFactsBrain(restored, { ...CONTEXT, ...ctx, engine: restored }, true, false), c.end, c.line);
      } finally {
        await restored.disconnect();
        await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
        await admin.end();
      }
    }, { databaseUrl: DATABASE, setup: ({ root }) => { writeFileSync(join(root, 'README.md'), 'Example.\n'); durableGitRepo(root, ['README.md']); } })), 300_000);
  }
});
