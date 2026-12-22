/**
 * A fact purge never reads as finished while a page still carries the fact's mirrored timeline entry (`fact_id=<id>`).
 *
 * 1. Protects: (a) after a restore, purge replay is `incomplete` while restored page text, inline or segmented, holds the
 *    entry, stays so on a second replay, and is `complete` once the entry is gone or when it only ever was a timeline row;
 *    then re-extraction, search and recall bring nothing back. (b) The search reads every segmented page: 999, 1,000,
 *    1,001 and more than one read's worth, with the match last. (c) A search cut short is `incomplete`, exit 75, in the
 *    receipt and in --status, until a whole one runs. (d) A row filed late from stale text keeps --status incomplete.
 *    Unrelated rows, pages and the longer id `fact_id=<id>0` survive unchanged throughout.
 * 2. Fails when: replay ignores page text, the search stops at a page count, or an unfinished search counts as done.
 * 3. PGLite always; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { replayPurgesCli } from '../src/commands/beliefs-replay-purges.ts';
import { extractTimelineFromDB } from '../src/commands/extract-timeline-db.ts';
import { beliefLedgerEntry } from '../src/commands/doctor/checks/belief-ledger.ts';
import { replayPurgesFromDatabase } from '../src/core/belief/purge-mirror.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { __setPurgeMarkerLimitsForTests } from '../src/core/facts/purge-verify.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Outcome = Record<string, any>;
const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-markers-'));
const env = { GBRAIN_HOME: join(root, 'home'), OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };

const call = (engine: BrainEngine, name: string, params: Record<string, unknown>) => operations.find(o => o.name === name)!.handler({
  engine, config: {}, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} },
} as unknown as OperationContext, params) as Promise<Outcome>;
const inline = (engine: BrainEngine, slug: string, body = 'Body.') => importFromContent(engine, slug, `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });
async function remember(engine: BrainEngine, fact: string): Promise<number> {
  const saved = await call(engine, 'remember', { entity: 'people/alice-example', fact, provenance: 'test', visibility: 'world', request_id: randomUUID() });
  return Number(saved.fact_id ?? saved.id);
}
const mirror = (engine: BrainEngine, slug: string, summary: string, detail: string) =>
  engine.addTimelineEntriesBatch([{ slug, date: '2026-12-22', source: 'event_fact', summary, detail, source_id: 'default' }]);
const bullet = (summary: string, detail: string) => `- **2026-12-22** | event_fact — ${summary}\n  ${detail}\n`;
/** An earlier purge's Markdown publication is still queued when its receipt returns; the next purge on that page waits for it. */
async function published(engine: BrainEngine): Promise<void> {
  startPersistenceConsumer(engine, {} as never);
  for (const until = Date.now() + 20_000; Date.now() < until; await Bun.sleep(50)) {
    if (!(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind='withdrawal-mirror' AND state<>'committed'")).length) return;
  }
  throw new Error('withdrawal mirrors did not publish');
}
async function purge(engine: BrainEngine, id: number): Promise<{ done: Outcome; status: () => Promise<Outcome> }> {
  await published(engine);
  const dry = await call(engine, 'purge_fact', { id, dry_run: true });
  const request_id = randomUUID();
  const done = await call(engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id });
  return { done, status: () => call(engine, 'purge_fact', { status: true, request_id }) };
}
const slugsOf = (report: Outcome | undefined) => (report?.items ?? []).map((i: { slug: string }) => i.slug);
const store = (receipt: Outcome, name: string) => (receipt.stores ?? receipt.fact_markers).find((s: Outcome) => s.store === name) as Outcome | undefined;
const extract = (engine: BrainEngine) => extractTimelineFromDB(engine, { dryRun: false, jsonMode: false, quiet: true });
async function heard(engine: BrainEngine, token: string): Promise<string[]> {
  const found: string[] = [];
  if ((await engine.executeRaw('SELECT 1 FROM timeline_entries WHERE summary ILIKE $1', [`%${token}%`])).length) found.push('timeline');
  if ((await engine.searchKeyword(token, { sourceId: 'default' })).length) found.push('search');
  if (JSON.stringify(await call(engine, 'recall', { query: token, limit: 10 })).includes(token)) found.push('recall');
  return found;
}
const doctor = async (engine: BrainEngine) => (await beliefLedgerEntry.run({ engine } as never) as Outcome[])[0]!;

interface Brain { engine: BrainEngine; copy: () => Promise<BrainEngine>; close: () => Promise<void> }
async function openBrain(kind: string): Promise<Brain> {
  const copies: BrainEngine[] = [];
  if (kind === 'pglite') {
    const dir = join(root, randomUUID());
    const open = async (path: string) => { const e = new PGLiteEngine(); await e.connect({ database_path: path }); return e; };
    const brain: Brain = { engine: await open(dir),
      copy: async () => { await brain.engine.disconnect(); const to = join(root, randomUUID()); cpSync(dir, to, { recursive: true }); brain.engine = await open(dir); const c = await open(to); copies.push(c); return c; },
      close: async () => { for (const e of [...copies, brain.engine]) { await disposePersistenceConsumer(e); await e.disconnect(); } } };
    await brain.engine.initSchema();
    return brain;
  }
  const iso = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
  const admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
  const name = new URL(iso.databaseUrl).pathname.slice(1), names: string[] = [];
  const open = async (url: string) => { const e = new PostgresEngine(); await e.connect({ database_url: url, poolSize: 4 }); return e; };
  const brain: Brain = { engine: iso.engine,
    copy: async () => {
      await disposePersistenceConsumer(brain.engine);
      await brain.engine.disconnect();
      const to = `${name}_${names.length}`;
      await admin.unsafe(`CREATE DATABASE ${to} WITH TEMPLATE ${name}`);
      names.push(to);
      brain.engine = await open(iso.databaseUrl);
      const c = await open(iso.databaseUrl.replace(name, to));
      copies.push(c);
      return c;
    },
    close: async () => {
      for (const e of [...copies, brain.engine]) { await disposePersistenceConsumer(e); await e.disconnect(); }
      for (const n of names) await admin.unsafe(`DROP DATABASE ${n} WITH (FORCE)`);
      await admin.end();
      await iso.close();
    } };
  return brain;
}

afterEach(() => { __setPurgeMarkerLimitsForTests(null); installFaultHook(undefined); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const kind of testBackends()) {
  describe(`fact purge marker search (${kind})`, () => {
    let brain: Brain;
    beforeAll(() => withEnv(env, async () => {
      brain = await openBrain(kind);
      await registerLocalWriter(brain.engine, 'cli');
      for (const slug of ['people/alice-example', 'notes/entry', 'notes/row-only', 'notes/neighbour', 'notes/late']) await inline(brain.engine, slug);
      await mirror(brain.engine, 'notes/neighbour', 'Unrelated KEEPNEIGHBOUR', 'manual_note');
    }), 180_000);
    afterAll(() => withEnv(env, () => brain?.close()), 120_000);

    test('restore, purge replay, re-extraction, search and recall', () => withEnv(env, async () => {
      const kept = await remember(brain.engine, 'Acme Example hired a designer.');
      const rowOnly = await remember(brain.engine, 'Acme Example leased a warehouse.');
      const inText = await remember(brain.engine, 'Acme Example plans a second office.');
      await mirror(brain.engine, 'notes/row-only', 'Storage deal reworded ROWONLYTOKEN', `fact_id=${rowOnly}`);
      await call(brain.engine, 'add_timeline_entry', { slug: 'notes/entry', date: '2026-12-22', source: 'event_fact', summary: 'Expansion talk reworded INLINETOKEN', detail: `fact_id=${inText}`, request_id: randomUUID() });
      await mirror(brain.engine, 'notes/neighbour', 'Longer id KEEPLONGER', `fact_id=${inText}0`);
      await createSegmentedPage(brain.engine, { slug: 'notes/entry-segmented', truth: '# Segmented\n', timeline: bullet('Expansion talk reworded SEGMENTTOKEN', `fact_id=${inText}`) + bullet('Beside it KEEPBESIDE', 'manual_note') });
      const archivedAt = new Date().toISOString();
      const restored = await brain.copy();

      const first = await purge(brain.engine, rowOnly);
      expect(store(first.done, 'page_fact_markers')).toMatchObject({ status: 'not_present' });
      const second = await purge(brain.engine, inText);
      expect(second.done).toMatchObject({ completion: 'incomplete', exit_code: 75 });

      const replay = await replayPurgesFromDatabase(restored, brain.engine, archivedAt);
      expect({ state: replay.state, replays: replay.replays.map(r => [r.outcome, r.pages]) })
        .toEqual({ state: 'incomplete', replays: [['complete', undefined], ['incomplete', ['notes/entry', 'notes/entry-segmented']]] });
      expect(await restored.executeRaw('SELECT 1 FROM timeline_entries WHERE detail = ANY($1::text[])', [[`fact_id=${inText}`, `fact_id=${rowOnly}`]])).toHaveLength(0);
      await extract(restored);
      expect(await heard(restored, 'ROWONLYTOKEN')).toEqual([]);

      const again = await replayPurgesFromDatabase(restored, brain.engine, archivedAt);
      expect({ state: again.state, pages: again.replays.flatMap(r => r.pages ?? []) }).toEqual({ state: 'incomplete', pages: ['notes/entry', 'notes/entry-segmented'] });
      expect(await doctor(restored)).toMatchObject({ status: 'warn', details: { open_purge_replays: [{ pages: ['notes/entry', 'notes/entry-segmented'], stopped: null }] } });
      if (kind === 'postgres') {
        const url = (brain.engine as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl;
        const cli = await withEnv({ PRE_RESTORE_URL: url }, () => replayPurgesCli(restored, ['replay-purges', '--archived-at', archivedAt, '--from-url-env', 'PRE_RESTORE_URL', '--apply']));
        expect({ exit: cli.exitCode, state: cli.value.state, named: cli.text.includes('notes/entry-segmented') }).toEqual({ exit: 75, state: 'incomplete', named: true });
      }

      for (const slug of ['notes/entry', 'notes/entry-segmented']) {
        await inline(restored, slug, `Body.\n\n## Timeline\n\n${bullet('Beside it KEEPBESIDE', 'manual_note')}`);
        await restored.executeRaw('DELETE FROM timeline_entries WHERE detail = $1', [`fact_id=${inText}`]);
      }
      const clean = await replayPurgesFromDatabase(restored, brain.engine, archivedAt);
      expect({ state: clean.state, outcomes: clean.replays.map(r => r.outcome) }).toEqual({ state: 'complete', outcomes: ['complete'] });
      expect((await doctor(restored)).details?.open_purge_replays).toBeUndefined();
      expect((await replayPurgesFromDatabase(restored, brain.engine, archivedAt)).state).toBe('none');
      await extract(restored);
      for (const token of ['ROWONLYTOKEN', 'INLINETOKEN', 'SEGMENTTOKEN']) expect({ token, heard: await heard(restored, token) }).toEqual({ token, heard: [] });
      for (const token of ['KEEPNEIGHBOUR', 'KEEPLONGER', 'KEEPBESIDE']) expect((await restored.executeRaw('SELECT 1 FROM timeline_entries WHERE summary LIKE $1', [`%${token}%`])).length).toBeGreaterThan(0);
      expect(await restored.executeRaw('SELECT 1 FROM facts WHERE id=$1 AND expired_at IS NULL', [kept])).toHaveLength(1);
    }), 300_000);

    test('a blank PostgreSQL does not count as one beside the marker is still found on an inline page', () => withEnv(env, async () => {
      const id = await remember(brain.engine, 'Acme Example repainted the lobby.');
      for (const [slug, blank] of [['notes/nbsp', '\u00a0'], ['notes/bom', '\ufeff']] as const) await inline(brain.engine, slug, `## Timeline\n\n- **2026-12-22** | event_fact — Reworded\n  ${blank}fact_id=${id}${blank}\n`);
      const { done } = await purge(brain.engine, id);
      expect(slugsOf(store(done, 'page_fact_markers'))).toEqual(['notes/bom', 'notes/nbsp']);
    }), 60_000);

    test('a timeline row filed again from stale text keeps --status incomplete', () => withEnv(env, async () => {
      const id = await remember(brain.engine, 'Acme Example changed its logo.');
      const { done, status } = await purge(brain.engine, id);
      expect(done.stores.filter((s: Outcome) => s.status === 'incomplete')).toEqual([]);
      await mirror(brain.engine, 'notes/late', 'Rebrand reworded', `fact_id=${id}`);
      const late = await status();
      expect(late).toMatchObject({ completion: 'incomplete', exit_code: 75 });
      expect(slugsOf(store(late, 'mirrored_timeline_entries'))).toEqual(['notes/late']);
      await brain.engine.executeRaw('DELETE FROM timeline_entries WHERE detail=$1', [`fact_id=${id}`]);
      expect((await status()).completion).not.toBe('incomplete');
    }), 60_000);

    test('a search cut short by its deadline or its statement limit is incomplete in the receipt and --status, and a whole one settles it', () => withEnv(env, async () => {
      await createSegmentedPage(brain.engine, { slug: 'notes/interrupted', truth: '# Any\n' });
      const cut: Array<() => void> = [() => __setPurgeMarkerLimitsForTests({ totalMs: 0 }),
        () => installFaultHook(point => { if (point === 'purge:marker_page') throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); })];
      for (const [i, interrupt] of cut.entries()) {
        const id = await remember(brain.engine, `Acme Example opened branch number ${i}.`);
        interrupt();
        const { done, status } = await purge(brain.engine, id);
        expect(done).toMatchObject({ completion: 'incomplete', exit_code: 75 });
        expect(store(done, 'page_fact_markers')).toMatchObject({ status: 'unverified' });
        const cutStatus = await status();
        expect(cutStatus).toMatchObject({ completion: 'incomplete', exit_code: 75 });
        expect(cutStatus.next.join('\n')).toContain('stopped before it finished');
        __setPurgeMarkerLimitsForTests(null);
        installFaultHook(undefined);
        expect((await status()).completion).not.toBe('incomplete');
      }
    }), 60_000);

    test('every segmented page is searched: 999, 1,000, 1,001 and 1,501 of them, the match last', () => withEnv(env, async () => {
      const count = async () => Number((await brain.engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE body_storage='segmented' AND deleted_at IS NULL"))[0]!.n);
      let made = 0;
      for (const total of [999, 1000, 1001, 1501]) {
        for (let n = await count(); n < total - 1; n++) await createSegmentedPage(brain.engine, { slug: `bulk/page-${made++}`, truth: '# Bulk\n', timeline: bullet('Bulk', 'manual_note') });
        const id = await remember(brain.engine, `Acme Example shipped release ${total}.`);
        const slug = `bulk/match-${total}`;
        await createSegmentedPage(brain.engine, { slug, truth: '# Match\n', timeline: bullet('Reworded', `fact_id=${id}`) });
        expect(await count()).toBe(total);
        const { done, status } = await purge(brain.engine, id);
        expect({ total, completion: done.completion, exit: done.exit_code, pages: slugsOf(store(done, 'page_fact_markers')) }).toEqual({ total, completion: 'incomplete', exit: 75, pages: [slug] });
        expect({ total, pages: slugsOf(store(await status(), 'page_fact_markers')) }).toEqual({ total, pages: [slug] });
      }
      const clean = await purge(brain.engine, await remember(brain.engine, 'Acme Example closed the books.'));
      expect(store(clean.done, 'page_fact_markers')).toMatchObject({ status: 'not_present' });
      expect((await clean.status()).completion).not.toBe('incomplete');
    }), 600_000);
  });
}
