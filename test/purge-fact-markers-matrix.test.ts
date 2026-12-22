/**
 * A fact purge says `complete` only when every place that can hold the fact's wording was read and held none.
 *
 * 1. Protects: (a) each place alone keeps a purge `incomplete`, exit 75, and is named: page text, saved versions (inline and
 *    segmented), trashed pages, write records, queued writes, page files, unused stored segments; for an entry linked by
 *    `fact_id=<id>` and for the claim's own words, also across a line wrap. (b) An unfinished search, one that never ran, and one the other probes'
 *    deadline cuts are never `complete`; `--status --match` with the text settles them. (c) A page that changes storage during
 *    the search is still seen. (d) Every segmented page is read: 999, 1,000, 1,001 and more than one read's worth, the match
 *    last. (e) After a restore, replay names what is left, deletes rows extracted again, keeps a separate `partial` visible,
 *    and nothing comes back through re-extraction, search or recall. (f) PostgreSQL: a linked row filed after the preview is
 *    never deleted unseen. (g) A renamed page does not bring the fact back. (h) A separate fact with the same words, about
 *    someone else, stays and is named. Unrelated rows, pages and the longer id `fact_id=<id>0` survive unchanged throughout.
 * 2. Fails when: a place is not searched, a stopped search counts as done, or a leftover is dropped from the answer.
 * 3. PGLite always; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replayPurgesCli } from '../src/commands/beliefs-replay-purges.ts';
import { extractTimelineFromDB } from '../src/commands/extract-timeline-db.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { beliefLedgerEntry } from '../src/commands/doctor/checks/belief-ledger.ts';
import { replayPurgesFromDatabase } from '../src/core/belief/purge-mirror.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { __setPurgePlaceBudgetForTests } from '../src/core/facts/purge-places.ts';
import { __setPurgeProbeLimitsForTests } from '../src/core/facts/purge-verify.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { openCopyableBrain, type CopyableBrain } from './helpers/copyable-brain.ts';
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
/** A linked timeline row written past the purge's guard, as a version without it would. */
const fileRow = (engine: BrainEngine, slug: string, id: number, summary = 'Filed past the guard') => engine.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary,detail) SELECT id,'2026-12-22','event_fact',$3,$2 FROM pages WHERE slug=$1`, [slug, `fact_id=${id}`, summary]);
const bullet = (summary: string, detail: string) => `- **2026-12-22** | event_fact — ${summary}\n  ${detail}\n`;
/** An earlier purge's Markdown publication is still queued when its receipt returns; the next purge on that page waits for it. */
async function published(engine: BrainEngine): Promise<void> {
  startPersistenceConsumer(engine, {} as never);
  for (const until = Date.now() + 20_000; Date.now() < until; await Bun.sleep(50)) {
    if (!(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind='withdrawal-mirror' AND state<>'committed'")).length) return;
  }
  throw new Error('withdrawal mirrors did not publish');
}
async function purge(engine: BrainEngine, id: number, before?: () => unknown): Promise<{ done: Outcome; status: (match?: string) => Promise<Outcome>; request: string }> {
  await published(engine);
  const dry = await call(engine, 'purge_fact', { id, dry_run: true });
  const request_id = randomUUID();
  await before?.();
  const done = await call(engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id });
  return { done, request: request_id, status: match => call(engine, 'purge_fact', { status: true, request_id, ...(match === undefined ? {} : { match }) }) };
}
/** Once the purge's own effects have ended: `complete` or `incomplete`, never `committed`. */
async function settled(engine: BrainEngine, status: (match?: string) => Promise<Outcome>, match?: string): Promise<Outcome> {
  startPersistenceConsumer(engine, {} as never);
  for (const until = Date.now() + 20_000; ; await Bun.sleep(50)) {
    const now = await status(match);
    if (now.effects.every((e: Outcome) => e.state === 'committed') || Date.now() > until) return now;
  }
}
/** `{ place: [where, ...] }` of what a receipt, a status or a replay record says is left. */
const left = (outcome: Outcome) => Object.fromEntries(outcome.places.map((p: Outcome) => [p.place, p.status === 'found' ? p.where : p.reason]));
const store = (receipt: Outcome, name: string) => receipt.stores.find((s: Outcome) => s.store === name) as Outcome | undefined;
const extract = (engine: BrainEngine) => extractTimelineFromDB(engine, { dryRun: false, jsonMode: false, quiet: true });
async function heard(engine: BrainEngine, token: string): Promise<string[]> {
  const found: string[] = [];
  if ((await engine.executeRaw('SELECT 1 FROM timeline_entries WHERE summary ILIKE $1', [`%${token}%`])).length) found.push('timeline');
  if ((await engine.searchKeyword(token, { sourceId: 'default' })).length) found.push('search');
  if (JSON.stringify(await call(engine, 'recall', { query: token, limit: 10 })).includes(token)) found.push('recall');
  return found;
}
const doctor = async (engine: BrainEngine) => (await beliefLedgerEntry.run({ engine } as never) as Outcome[])[0]!;

afterEach(() => { __setPurgePlaceBudgetForTests(null); __setPurgeProbeLimitsForTests(null); installFaultHook(undefined); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const kind of testBackends()) {
  describe(`fact purge place search (${kind})`, () => {
    let brain: CopyableBrain;
    beforeAll(() => withEnv(env, async () => {
      brain = await openCopyableBrain(kind, root);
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
      expect(first.done.places).toEqual([]);
      const second = await purge(brain.engine, inText);
      expect(second.done).toMatchObject({ completion: 'incomplete', exit_code: 75 });
      expect(left(second.done)).toMatchObject({ pages: ['notes/entry', 'notes/entry-segmented'], persistence_requests: ['notes/entry'] });
      expect(second.done.message).toStartWith('The fact was removed, but its wording may still appear in the page text of notes/entry, notes/entry-segmented; ');

      const replay = await replayPurgesFromDatabase(restored, brain.engine, archivedAt);
      expect({ state: replay.state, outcomes: replay.replays.map(r => [r.outcome, r.swept]) }).toEqual({ state: 'incomplete', outcomes: [['complete', undefined], ['incomplete', 'complete']] });
      expect(left(replay.replays[1]!)).toMatchObject({ pages: ['notes/entry', 'notes/entry-segmented'], persistence_requests: ['notes/entry'] });
      expect(await restored.executeRaw('SELECT 1 FROM timeline_entries WHERE detail = ANY($1::text[])', [[`fact_id=${inText}`, `fact_id=${rowOnly}`]])).toHaveLength(0);
      await extract(restored);
      expect(await heard(restored, 'ROWONLYTOKEN')).toEqual([]);
      const linkedRows = () => restored.executeRaw('SELECT 1 FROM timeline_entries WHERE detail = $1', [`fact_id=${inText}`]);
      expect(await linkedRows()).toHaveLength(0);
      await inline(restored, 'notes/copied', bullet('Expansion talk reworded COPIEDTOKEN', `fact_id=${inText}`));
      await mirror(restored, 'notes/late', 'Expansion talk reworded', `fact_id=${inText}`);
      expect(await linkedRows()).toHaveLength(0);
      await restored.executeRaw("DELETE FROM pages WHERE slug='notes/copied'");
      // A row an older or another writer filed is deleted by the next replay.
      await fileRow(restored, 'notes/late', inText);
      expect(await linkedRows()).toHaveLength(1);

      const again = await replayPurgesFromDatabase(restored, brain.engine, archivedAt);
      expect({ state: again.state, pages: again.replays.map(r => left(r).pages) }).toEqual({ state: 'incomplete', pages: [['notes/entry', 'notes/entry-segmented']] });
      expect(await linkedRows()).toHaveLength(0);
      const warned = await doctor(restored);
      expect(warned.status).toBe('warn');
      expect(left(warned.details.open_purge_replays[0]).pages).toEqual(['notes/entry', 'notes/entry-segmented']);
      if (kind === 'postgres') {
        const url = (brain.engine as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl;
        const cli = await withEnv({ PRE_RESTORE_URL: url }, () => replayPurgesCli(restored, ['replay-purges', '--archived-at', archivedAt, '--from-url-env', 'PRE_RESTORE_URL', '--apply']));
        expect({ exit: cli.exitCode, state: cli.value.state, named: cli.text.includes('notes/entry-segmented') }).toEqual({ exit: 75, state: 'incomplete', named: true });
      }

      for (const slug of ['notes/entry', 'notes/entry-segmented']) await inline(restored, slug, `Body.\n\n## Timeline\n\n${bullet('Beside it KEEPBESIDE', 'manual_note')}`);
      const edited = await replayPurgesFromDatabase(restored, brain.engine, archivedAt);
      expect(edited.state).toBe('incomplete');
      expect(Object.keys(left(edited.replays[0]!)).sort()).toEqual(['page_versions', 'persistence_requests']);
      await restored.executeRaw("DELETE FROM page_versions WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE 'notes/entry%')");
      await restored.executeRaw("UPDATE persistence_requests SET intent=NULL, outcome=NULL WHERE operation='add_timeline_entry'");
      await restored.executeRaw("DELETE FROM page_body_manifest WHERE page_id = (SELECT id FROM pages WHERE slug='notes/entry-segmented')");
      await restored.executeRaw("DELETE FROM page_segment_texts WHERE strpos(encode(body,'escape'),'fact_id=')>0");
      const clean = await replayPurgesFromDatabase(restored, brain.engine, archivedAt);
      expect({ state: clean.state, outcomes: clean.replays.map(r => r.outcome) }).toEqual({ state: 'complete', outcomes: ['complete'] });
      expect((await doctor(restored)).details?.open_purge_replays).toBeUndefined();
      expect((await replayPurgesFromDatabase(restored, brain.engine, archivedAt)).state).toBe('none');
      await extract(restored);
      for (const token of ['ROWONLYTOKEN', 'INLINETOKEN', 'SEGMENTTOKEN']) expect({ token, heard: await heard(restored, token) }).toEqual({ token, heard: [] });
      for (const token of ['KEEPNEIGHBOUR', 'KEEPLONGER', 'KEEPBESIDE']) expect((await restored.executeRaw('SELECT 1 FROM timeline_entries WHERE summary LIKE $1', [`%${token}%`])).length).toBeGreaterThan(0);
      expect(await restored.executeRaw('SELECT 1 FROM facts WHERE id=$1 AND expired_at IS NULL', [kept])).toHaveLength(1);
    }), 300_000);

    test('a purged fact stays out when its page is renamed and extracted again, for both the fact and its timeline entry', () => withEnv(env, async () => {
      const { engine } = brain, claim = 'Acme Example rents a hangar.', other = 'Acme Example owns two vans.';
      const row = (rowNum: number, text: string) => ({ rowNum, kind: 'fact' as const, claim: text, active: true, validFrom: '2026-12-01', validUntil: undefined, notability: 'high' as const, visibility: 'world' as const, context: 'test', source: 'test', confidence: 0.9 });
      const body = (id: number) => `Body.\n\n## Facts\n\n${renderFactsTable([row(1, claim), row(2, other)])}\n\n## Timeline\n\n${bullet('Hangar reworded RENAMEDTOKEN', `fact_id=${id}`)}`;
      await inline(engine, 'people/bob-example', body(0));
      await runExtractFacts(engine, { sourceId: 'default', slugs: ['people/bob-example'], deferEmbedding: true });
      const facts = (text: string) => engine.executeRaw<{ id: string; slug: string }>('SELECT id::text AS id, source_markdown_slug AS slug FROM facts WHERE fact=$1 AND expired_at IS NULL', [text]);
      const id = Number((await facts(claim))[0]!.id);
      await inline(engine, 'people/bob-example', body(id));
      await purge(engine, id);
      expect(await facts(claim)).toEqual([]);

      for (const [from, to] of [['people/bob-example', 'people/bob-example-lee'], ['people/bob-example-lee', 'people/bob-example-kim']] as const) {
        expect(await engine.updateSlug(from, to, { sourceId: 'default' })).toBe(1);
        // The renamed file still has the old text, as a clone that never saw the purge would push it.
        await inline(engine, to, body(id));
        await runExtractFacts(engine, { sourceId: 'default', slugs: [to], deferEmbedding: true });
        await extract(engine);
        expect({ to, back: await facts(claim) }).toEqual({ to, back: [] });
        expect(await engine.executeRaw('SELECT 1 FROM timeline_entries WHERE detail=$1', [`fact_id=${id}`])).toEqual([]);
        expect((await facts(other)).map(f => f.slug)).toEqual([to]);
      }
      const again = { entity: 'people/bob-example-kim', fact: claim, provenance: 'test', visibility: 'world' };
      await expect(call(engine, 'remember', { ...again, request_id: randomUUID() })).rejects.toThrow('purged_content');
      expect((await engine.executeRaw<{ subject: string }>("SELECT t.subject FROM take_purges t WHERE t.subject LIKE 'people/bob-example%' ORDER BY 1")).map(t => t.subject)).toEqual(['people/bob-example', 'people/bob-example-kim', 'people/bob-example-lee']);
      // A page that later takes the old name is still covered.
      await inline(engine, 'people/bob-example', body(id));
      await runExtractFacts(engine, { sourceId: 'default', slugs: ['people/bob-example'], deferEmbedding: true });
      expect(await facts(claim)).toEqual([]);
    }), 120_000);

    test('the same statement saved about someone else stays and is named; the purged entity\'s own copies keep the purge incomplete', () => withEnv(env, async () => {
      const fact = 'Acme Example repaved the yard.', { engine } = brain;
      const save = (entity: string) => call(engine, 'remember', { entity, fact, provenance: 'test', visibility: 'world', request_id: randomUUID() });
      for (let n = 10; n < 35; n++) await inline(engine, `notes/a-shared-${n}`, fact);
      for (let n = 10; n < 35; n++) await save(`notes/a-shared-${n}`);
      const clean = await purge(engine, await remember(engine, fact));
      expect(clean.done.places).toEqual([]);
      expect(clean.done.message).toStartWith('The same statement is also saved as a separate fact about notes/a-shared-10, ');
      expect((await settled(engine, clean.status)).completion).toBe('complete');
      expect(await engine.executeRaw('SELECT 1 FROM facts WHERE fact=$1 AND expired_at IS NULL', [fact])).toHaveLength(25);

      // Past the first 20 pages, one that is not about a separate fact still counts.
      await inline(engine, 'notes/z-quotes-it', `They said: ${fact}`);
      const open = await settled(engine, clean.status, fact);
      expect(open).toMatchObject({ completion: 'incomplete', exit_code: 75 });
      expect(left(open).pages).toEqual(['notes/z-quotes-it']);
      await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'notes/a-shared-%' OR slug='notes/z-quotes-it'");
    }), 120_000);

    test('a blank PostgreSQL does not count as one beside the marker is still found on an inline page', () => withEnv(env, async () => {
      const id = await remember(brain.engine, 'Acme Example repainted the lobby.');
      for (const [slug, blank] of [['notes/nbsp', '\u00a0'], ['notes/bom', '\ufeff']] as const) await inline(brain.engine, slug, `## Timeline\n\n- **2026-12-22** | event_fact — Reworded\n  ${blank}fact_id=${id}${blank}\n`);
      const { done } = await purge(brain.engine, id);
      expect(left(done).pages).toEqual(['notes/bom', 'notes/nbsp']);
    }), 60_000);

    test('a timeline row filed past the guard keeps --status incomplete', () => withEnv(env, async () => {
      const id = await remember(brain.engine, 'Acme Example changed its logo.');
      const { done, status } = await purge(brain.engine, id);
      expect(done.places).toEqual([]);
      await fileRow(brain.engine, 'notes/late', id);
      const late = await status();
      expect(late).toMatchObject({ completion: 'incomplete', exit_code: 75 });
      expect(left(late)).toEqual({ timeline_entries: ['notes/late'] });
      await brain.engine.executeRaw('DELETE FROM timeline_entries WHERE detail=$1', [`fact_id=${id}`]);
      expect((await settled(brain.engine, status)).completion).toBe('complete');
    }), 60_000);

    test('a search cut short, or that never ran, is incomplete in the receipt and --status until the text is searched for again', () => withEnv(env, async () => {
      await createSegmentedPage(brain.engine, { slug: 'notes/interrupted', truth: '# Any\n' });
      const fault = (code: string) => () => installFaultHook(point => { if (point === 'purge:marker_page') throw Object.assign(new Error('cut'), { code }); });
      const cuts: Array<[string, () => void, Outcome]> = [
        ['budget', () => __setPurgePlaceBudgetForTests(0), { every_place: 'time_limit' }],
        ['statement', fault('57014'), { segmented_pages: 'time_limit' }],
        ['permission', fault('42501'), { segmented_pages: 'permission_denied' }],
        ['crash', fault('08006'), { every_place: 'search_did_not_finish' }],
      ];
      for (const [name, interrupt, reason] of cuts) {
        const fact = `Acme Example opened the ${name} branch.`;
        const id = await remember(brain.engine, fact);
        await published(brain.engine);
        const dry = await call(brain.engine, 'purge_fact', { id, dry_run: true });
        const request_id = randomUUID();
        const status = (match?: string) => call(brain.engine, 'purge_fact', { status: true, request_id, ...(match ? { match } : {}) });
        interrupt();
        const done = await call(brain.engine, 'purge_fact', { id, confirm: dry.confirm_token, request_id }).catch((error: { code?: string }) => { if (name === 'crash' && error.code === '08006') return null; throw error; });
        if (done) {
          expect({ name, completion: done.completion, exit: done.exit_code, left: left(done) }).toEqual({ name, completion: 'incomplete', exit: 75, left: reason });
          expect(done.message).toStartWith('The fact was removed, but GBrain could not check ');
        }
        __setPurgePlaceBudgetForTests(null);
        installFaultHook(undefined);
        const later = await settled(brain.engine, status);
        expect({ name, completion: later.completion, left: left(later), told: later.next.at(-1).includes(`--request-id ${request_id} --match`) }).toEqual({ name, completion: 'incomplete', left: reason, told: true });
        await expect(status('Something else entirely.')).rejects.toMatchObject({ code: 'invalid_params' });
        expect({ name, completion: (await settled(brain.engine, status, fact)).completion }).toEqual({ name, completion: 'complete' });
        expect((await status()).completion).toBe('complete');
      }
    }), 120_000);

    test('running out of time in the per-store probes neither hides a leftover nor blocks a searched purge', () => withEnv(env, async () => {
      const fact = 'Acme Example sold a printer.';
      const id = await remember(brain.engine, fact);
      await inline(brain.engine, 'notes/quoted', `Someone said: ${fact}`);
      const { done, status } = await purge(brain.engine, id, () => __setPurgeProbeLimitsForTests({ totalMs: 0 }));
      expect(store(done, 'pages')).toMatchObject({ status: 'unverified', reason: 'verification_deadline' });
      expect(done).toMatchObject({ completion: 'incomplete', exit_code: 75 });
      expect(left(done).pages).toEqual(['notes/quoted']);
      expect((await settled(brain.engine, status)).completion).toBe('incomplete');
      const other = await purge(brain.engine, await remember(brain.engine, 'Acme Example bought a scanner.'));
      expect(store(other.done, 'take_proposals')).toMatchObject({ status: 'unverified' });
      expect(other.done.places).toEqual([]);
      expect((await settled(brain.engine, other.status)).completion).toBe('complete');
    }), 60_000);

    test('a page that moves from segmented to inline storage during the search is still seen', () => withEnv(env, async () => {
      await createSegmentedPage(brain.engine, { slug: 'notes/a-first', truth: '# First\n' });
      const id = await remember(brain.engine, 'Acme Example moved to a new floor.');
      const text = bullet('Reworded', `fact_id=${id}`);
      await createSegmentedPage(brain.engine, { slug: 'notes/race', truth: '# Race\n', timeline: text });
      let moved: Promise<unknown> | undefined;
      const { done } = await purge(brain.engine, id, () => installFaultHook(async point => {
        if (point !== 'purge:marker_page' || moved) return;
        moved = inline(brain.engine, 'notes/race', `Short now.\n\n## Timeline\n\n${text}`);
        // PGLite has one connection: the move waits there until the search has ended.
        await Promise.race([moved, Bun.sleep(1_500)]);
      }));
      await moved;
      expect(await brain.engine.executeRaw("SELECT body_storage FROM pages WHERE slug='notes/race'")).toEqual([{ body_storage: 'inline' }]);
      expect({ completion: done.completion, pages: left(done).pages }).toEqual({ completion: 'incomplete', pages: ['notes/race'] });
    }), 60_000);

    describe('each place alone keeps the purge incomplete and is named', () => {
      const e = () => brain.engine;
      const pageId = async (slug: string) => Number((await e().executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [slug]))[0]!.id);
      /** Leaves `text` (a bullet or a sentence) in exactly one place. */
      const places: Record<string, (text: string, slug: string) => Promise<string[]>> = {
        page_versions: async (text, slug) => { await inline(e(), slug); await e().executeRaw(`INSERT INTO page_versions(page_id,compiled_truth,timeline,frontmatter) VALUES ($1,'',$2,'{}'::jsonb)`, [await pageId(slug), text]); return [slug]; },
        'page_versions ': async (text, slug) => {
          await createSegmentedPage(e(), { slug, truth: '# Kept version\n', timeline: text });
          await e().createVersion(slug, { sourceId: 'default' });
          await inline(e(), slug);
          return [slug];
        },
        trashed_pages: async (text, slug) => { await inline(e(), slug, text); await e().softDeletePage(slug, { sourceId: 'default' }); return [slug]; },
        'trashed_pages ': async (text, slug) => { await createSegmentedPage(e(), { slug, truth: '# Trashed\n', timeline: text }); await e().softDeletePage(slug, { sourceId: 'default' }); return [slug]; },
        persistence_requests: async (text, slug) => { await e().executeRaw(REQUEST, [randomUUID(), slug, 'committed', JSON.stringify({ content: text })]); return [slug]; },
        queued_writes: async (text, slug) => { await e().executeRaw(REQUEST, [randomUUID(), slug, 'running', JSON.stringify({ content: text })]); return [slug]; },
        page_segment_texts: async text => { await e().executeRaw(`INSERT INTO page_segment_texts(source_id,sha256,body,byte_len,line_count) VALUES ('default',sha256(convert_to($1::text,'UTF8')),convert_to($1::text,'UTF8'),octet_length($1::text),1)`, [text]); return []; },
        page_files: async (text, slug) => { mkdirSync(files, { recursive: true }); await e().executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [files]); writeFileSync(join(files, `${slug.replace('/', '-')}.md`), `# File\n\n${text}`); return [`${slug.replace('/', '-')}.md`]; },
      };
      const REQUEST = `INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,intent,authority,state,execution_token,claim_expires_at,intent_bytes,terminal_reservation)
        SELECT 'application','test',$1::uuid,'put_page',id,incarnation,$2,'d',$4::text::jsonb,'{}'::jsonb,$3,CASE WHEN $3='running' THEN gen_random_uuid() END,CASE WHEN $3='running' THEN now()+interval '1 hour' END,1,1 FROM sources WHERE id='default'`;
      const files = join(root, `files-${kind}`);
      afterEach(async () => {
        await e().executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
        await e().executeRaw("DELETE FROM persistence_requests WHERE principal_id='test'");
      });
      for (const [name, leave] of Object.entries(places)) for (const [form, text] of [['linked', (id: number) => bullet('Reworded', `fact_id=${id}`)], ['quoted', (_: number, fact: string) => `He said: ${fact.toUpperCase()}\n`],
        ['wrapped', (_: number, fact: string) => `He said: ${fact.replace(' ', '\n  ').replace('noted ', 'noted  ')}\n`]] as const) {
        test(`${name.trim()}${name.endsWith(' ') ? ' (segmented)' : ''}, ${form}`, () => withEnv(env, async () => {
          const place = name.trim(), key = `${place}-${name.endsWith(' ') ? 'segmented-' : ''}${form}`.replaceAll('_', '-');
          const fact = `Acme Example noted the ${key} matter.`;
          const id = await remember(e(), fact);
          await published(e());
          const where = await leave(text(id, fact), `place/${key}`);
          // A queued write still needs the claim's words, so the purge itself refuses until it is final.
          if (place === 'queued_writes' && form === 'quoted') return expect(purge(e(), id)).rejects.toMatchObject({ code: 'purge_blocked_pending_recovery' });
          const { done, status } = await purge(e(), id);
          if (form === 'quoted' && ['persistence_requests', 'page_segment_texts'].includes(place)) {
            // The purge itself sweeps the claim's own words from these.
            expect(done.places).toEqual([]);
            return expect((await settled(e(), status)).completion).toBe('complete');
          }
          const chunks = done.places.find((p: Outcome) => p.place === 'content_chunks');
          if (chunks) expect({ place, name, where: chunks.where }).toEqual({ place: 'trashed_pages', name: 'trashed_pages', where });
          const all = { [place]: where, ...(chunks ? { content_chunks: where } : {}) };
          expect({ completion: done.completion, exit: done.exit_code, left: left(done) }).toEqual({ completion: 'incomplete', exit: 75, left: all });
          expect(done.message).toStartWith('The fact was removed, but its wording may still appear in ');
          const later = await settled(e(), status);
          expect({ completion: later.completion, left: left(later) }).toEqual({ completion: 'incomplete', left: all });
        }), 60_000);
      }
    });

    test('a row that names no source is searched too', () => withEnv(env, async () => {
      const fact = 'Acme Example leased a crane.', id = await remember(brain.engine, fact);
      await published(brain.engine);
      try {
        await brain.engine.executeRaw(`INSERT INTO migration_impact_log(remediation_id,metric_name,details) VALUES ('r','m',$1::text::jsonb)`, [JSON.stringify({ note: fact })]);
        const { done } = await purge(brain.engine, id);
        expect({ completion: done.completion, left: left(done) }).toEqual({ completion: 'incomplete', left: { migration_impact_log: [] } });
      } finally {
        await brain.engine.executeRaw("DELETE FROM migration_impact_log WHERE remediation_id='r'");
      }
    }), 60_000);

    test.skipIf(kind !== 'postgres')('a linked row filed after the preview is never deleted unseen', () => withEnv(env, async () => {
      const id = await remember(brain.engine, 'Acme Example bought a van.');
      await published(brain.engine);
      const second = new PostgresEngine();
      await second.connect({ database_url: (brain.engine as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl, poolSize: 1 } as never);
      const proto = Object.getPrototypeOf(brain.engine) as { lockPageKeys: (...a: unknown[]) => unknown }, lock = proto.lockPageKeys;
      try {
        await fileRow(brain.engine, 'notes/entry', id);
        let there = 1;
        // On a page the preview did not name, and beside the row it did.
        for (const [slug, summary] of [['notes/late', 'Late'], ['notes/entry', 'Late beside it']] as const) {
          const dry = await call(brain.engine, 'purge_fact', { id, dry_run: true });
          expect(dry.stores.find((x: Outcome) => x.store === 'mirrored_timeline_entries').removed).toBe(there);
          let filed = false;
          proto.lockPageKeys = async function (...a: unknown[]) { if (!filed) { filed = true; await fileRow(second, slug, id, summary); } return lock.apply(this, a); };
          await expect(call(brain.engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() })).rejects.toMatchObject({ code: 'revision_conflict' });
          proto.lockPageKeys = lock;
          expect(filed).toBe(true);
          expect(await brain.engine.executeRaw('SELECT 1 FROM timeline_entries WHERE detail=$1', [`fact_id=${id}`])).toHaveLength(++there);
          expect(await brain.engine.executeRaw('SELECT 1 FROM facts WHERE id=$1', [id])).toHaveLength(1);
        }
        const { done } = await purge(brain.engine, id);
        expect(done).toMatchObject({ purge: { removed: { mirrored_timeline_entries: 3 } }, places: [] });
      } finally { proto.lockPageKeys = lock; await second.disconnect(); }
    }), 60_000);

    test('a replay that reached only part of a purge says so while text is left and after', () => withEnv(env, async () => {
      const fact = 'Acme Example signed a lease.';
      const id = await remember(brain.engine, fact);
      await inline(brain.engine, 'notes/lease', bullet('Lease reworded', `fact_id=${id}`));
      await published(brain.engine);
      const archivedAt = new Date().toISOString();
      const restored = await brain.copy();
      await restored.executeRaw('DROP TABLE derivation_inputs CASCADE');
      const { request } = await purge(brain.engine, id);
      const mine = (r: { replays: Outcome[] }) => r.replays.find(x => x.places?.some((p: Outcome) => p.where.includes('notes/lease')));
      expect(mine(await replayPurgesFromDatabase(restored, brain.engine, archivedAt))).toMatchObject({ outcome: 'incomplete', swept: 'partial' });
      expect((await doctor(restored)).message).toContain('could replay only part of');
      expect(request).toBeTruthy();
      const [open] = JSON.parse((await restored.executeRaw<{ value: string }>("SELECT value FROM config WHERE key='purge_replay.open_facts.default'"))[0]!.value).filter((p: Outcome) => p.swept === 'partial');
      const status = (match?: string) => call(restored, 'purge_fact', { status: true, request_id: open.request, ...(match ? { match } : {}) });
      expect(await status()).toMatchObject({ completion: 'incomplete', exit_code: 75, replay: 'partial' });
      await restored.executeRaw("DELETE FROM pages WHERE slug='notes/lease'");
      const cleared = await status(fact);
      expect(cleared).toMatchObject({ completion: 'incomplete', exit_code: 75, replay: 'partial', places: [] });
      expect(cleared.message).toContain('only part of this purge');
      expect((await doctor(restored)).message).toContain('could replay only part of');
    }), 120_000);

    test('a replay of a purge whose fact the backup never held stays open until the text is checked', () => withEnv(env, async () => {
      const fact = 'Acme Example hung a banner.';
      const archivedAt = new Date().toISOString();
      const restored = await brain.copy();
      await purge(brain.engine, await remember(brain.engine, fact));
      const [{ request }] = await brain.engine.executeRaw<{ request: string }>('SELECT request_id::text AS request FROM fact_purges WHERE fact_hash=gbrain_fact_fingerprint($1)', [fact]) as [{ request: string }];
      const mine = (r: { replays: Outcome[] }) => r.replays.filter(x => x.request === request).map(x => x.swept ?? x.outcome);
      expect(mine(await replayPurgesFromDatabase(restored, brain.engine, archivedAt))).toEqual(['partial']);
      expect((await doctor(restored)).message).toContain(request);
      const again = await replayPurgesFromDatabase(restored, brain.engine, archivedAt);
      expect({ state: again.state, mine: mine(again) }).toEqual({ state: 'incomplete', mine: ['partial'] });
      const status = (match?: string) => call(restored, 'purge_fact', { status: true, request_id: request, ...(match ? { match } : {}) });
      expect(await status()).toMatchObject({ completion: 'incomplete', exit_code: 75, replay: 'partial' });
      await inline(restored, 'notes/late', `Overheard: ${fact}`);
      expect(left(await status(fact)).pages).toEqual(['notes/late']);
      await restored.executeRaw("DELETE FROM pages WHERE slug='notes/late'");
      expect(await status(fact)).toMatchObject({ completion: 'complete', exit_code: 0, places: [] });
      expect(JSON.stringify(await doctor(restored))).not.toContain(request);
    }), 120_000);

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
        expect({ total, completion: done.completion, exit: done.exit_code, pages: left(done).pages }).toEqual({ total, completion: 'incomplete', exit: 75, pages: [slug] });
        expect({ total, pages: left(await status()).pages }).toEqual({ total, pages: [slug] });
      }
      const clean = await purge(brain.engine, await remember(brain.engine, 'Acme Example closed the books.'));
      expect(clean.done.places).toEqual([]);
      expect((await settled(brain.engine, clean.status)).completion).toBe('complete');
    }), 600_000);
  });
}
