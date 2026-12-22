/**
 * What a fact purge says about its text elsewhere: the fact is deleted, and the rest is always `incomplete`, with what a search found.
 *
 * 1. Protects: (a) no purge or `--status` ever says `complete`; its exit is 10 while effects run, 75 when trying again can
 *    help, 19 when it cannot. (b) Each place alone is named: page text, saved versions, trashed pages, write records, queued
 *    writes, page files, unused stored segments, for an entry linked by `fact_id=<id>` and for the claim's own words, also
 *    across a line wrap. (c) An unfinished search says so, and a search without the text never clears what one with it found.
 *    (d) A page that changes storage during the search is still seen, and every segmented page is read (999 to 1,501).
 *    (e) After a restore and its replay nothing comes back through re-extraction, search or recall. (f) A renamed page does not
 *    bring the fact back. (g) The same statement about someone else stays and is named. The longer id `fact_id=<id>0` never matches.
 * 2. Fails when: a purge claims a full erasure, a place is not searched, a stopped search counts as done, or the fact returns.
 * 3. PGLite always; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JOINED_COLUMNS, UNREAD_TABLES, UNREAD_TYPES } from '../src/core/engine-sql/purge-places.ts';
import { extractTimelineFromDB } from '../src/commands/extract-timeline-db.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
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
  expect(dry.places.filter((p: Outcome) => p.status === 'unchecked')).toEqual([]);
  const request_id = randomUUID();
  await before?.();
  const done = await call(engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id });
  return { done, request: request_id, status: match => call(engine, 'purge_fact', { status: true, request_id, ...(match === undefined ? {} : { match }) }) };
}
/** What every finished fact purge says: the fact is gone, its text elsewhere is not proven gone, and no retry changes that. */
const DONE = { completion: 'incomplete', exit_code: 19, incomplete_reason: 'text_removal_not_supported', fact_deleted: true, text_elsewhere: 'incomplete' };
/** Once the purge's own effects have ended. */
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
      expect(left(second.done)).toMatchObject({ pages: ['notes/entry', 'notes/entry-segmented'], persistence_requests: ['notes/entry'] });
      expect(second.done.message).toStartWith('The fact is deleted. This is a targeted deletion, not a full erasure: ');
      expect(second.done.message).toContain('in the page text of notes/entry, notes/entry-segmented; ');
      expect(await settled(brain.engine, second.status)).toMatchObject(DONE);

      const linkedRows = () => restored.executeRaw('SELECT 1 FROM timeline_entries WHERE detail = ANY($1::text[])', [[`fact_id=${inText}`, `fact_id=${rowOnly}`]]);
      expect(await linkedRows()).not.toHaveLength(0);
      const replay = await replayPurgesFromDatabase(restored, brain.engine, archivedAt);
      expect({ state: replay.state, outcomes: replay.replays.map(r => r.outcome), text: replay.text_elsewhere }).toEqual({ state: 'complete', outcomes: ['complete', 'complete'], text: 'incomplete' });
      expect(left(replay)).toMatchObject({ pages: ['notes/entry', 'notes/entry-segmented'], persistence_requests: ['notes/entry'] });
      expect(await linkedRows()).toHaveLength(0);
      await extract(restored);
      await inline(restored, 'notes/copied', bullet('Expansion talk reworded COPIEDTOKEN', `fact_id=${inText}`));
      await mirror(restored, 'notes/late', 'Expansion talk reworded', `fact_id=${inText}`);
      expect(await linkedRows()).toHaveLength(0);
      expect(await heard(restored, 'ROWONLYTOKEN')).toEqual([]);
      await restored.executeRaw("DELETE FROM pages WHERE slug='notes/copied'");
      expect(await replayPurgesFromDatabase(restored, brain.engine, archivedAt)).toEqual({ state: 'none', replays: [] });

      for (const slug of ['notes/entry', 'notes/entry-segmented']) await inline(restored, slug, `Body.\n\n## Timeline\n\n${bullet('Beside it KEEPBESIDE', 'manual_note')}`);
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

    test('the same statement saved about someone else stays and is named; a page that is not about it still counts', () => withEnv(env, async () => {
      const fact = 'Acme Example repaved the yard.', { engine } = brain;
      const save = (entity: string) => call(engine, 'remember', { entity, fact, provenance: 'test', visibility: 'world', request_id: randomUUID() });
      for (let n = 10; n < 35; n++) await inline(engine, `notes/a-shared-${n}`, fact);
      for (let n = 10; n < 35; n++) await save(`notes/a-shared-${n}`);
      const clean = await purge(engine, await remember(engine, fact));
      expect(clean.done.places).toEqual([]);
      expect(clean.done.message).toMatch(/The same statement is also saved as a separate fact about notes\/a-shared-10 \(fact \d+\), .* and 5 more, which this purge did not remove\./);
      expect(await settled(engine, clean.status)).toMatchObject(DONE);
      expect(await engine.executeRaw('SELECT 1 FROM facts WHERE fact=$1 AND expired_at IS NULL', [fact])).toHaveLength(25);

      // Past the first 20 pages, one that is not about a separate fact still counts.
      await inline(engine, 'notes/z-quotes-it', `They said: ${fact}`);
      const open = await settled(engine, clean.status, fact);
      expect(open).toMatchObject(DONE);
      expect(left(open).pages).toEqual(['notes/z-quotes-it']);
      await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'notes/a-shared-%' OR slug='notes/z-quotes-it'");
    }), 120_000);

    test('a blank PostgreSQL does not count as one beside the marker is still found on an inline page', () => withEnv(env, async () => {
      const id = await remember(brain.engine, 'Acme Example repainted the lobby.');
      for (const [slug, blank] of [['notes/nbsp', '\u00a0'], ['notes/bom', '\ufeff']] as const) await inline(brain.engine, slug, `## Timeline\n\n- **2026-12-22** | event_fact — Reworded\n  ${blank}fact_id=${id}${blank}\n`);
      const { done } = await purge(brain.engine, id);
      expect(left(done).pages).toEqual(['notes/bom', 'notes/nbsp']);
    }), 60_000);

    test('--status names a timeline row filed past the guard', () => withEnv(env, async () => {
      const id = await remember(brain.engine, 'Acme Example changed its logo.');
      const { done, status } = await purge(brain.engine, id);
      expect(done.places).toEqual([]);
      await fileRow(brain.engine, 'notes/late', id);
      const late = await status();
      expect(left(late)).toEqual({ timeline_entries: ['notes/late'] });
      await brain.engine.executeRaw('DELETE FROM timeline_entries WHERE detail=$1', [`fact_id=${id}`]);
      const cleared = await settled(brain.engine, status);
      expect(cleared).toMatchObject(DONE);
      expect(cleared.places).toEqual([]);
    }), 60_000);

    test('a search cut short, or that never ran, says so in the receipt and --status until the text is searched for again', () => withEnv(env, async () => {
      await createSegmentedPage(brain.engine, { slug: 'notes/interrupted', truth: '# Any\n' });
      const fault = (code: string) => () => installFaultHook(point => { if (point === 'purge:marker_page') throw Object.assign(new Error('cut'), { code }); });
      const save = brain.engine.setConfig;
      const cuts: Array<[string, () => void, Outcome]> = [
        ['budget', () => __setPurgePlaceBudgetForTests(0), { every_place: 'time_limit' }],
        ['statement', fault('57014'), { stored_segments: 'time_limit' }],
        ['permission', fault('42501'), { stored_segments: 'permission_denied' }],
        ['error', fault('08006'), { stored_segments: 'search_failed' }],
        ['crash', () => { brain.engine.setConfig = async function (this: BrainEngine, key, value) { if (key.startsWith('purge_fact.check.') && !value.includes('search_did_not_finish')) throw Object.assign(new Error('cut'), { code: '08006' }); return save.call(this, key, value); }; }, { every_place: 'search_did_not_finish' }],
      ];
      for (const [name, interrupt, reason] of cuts) {
        const fact = `Acme Example opened the ${name} branch.`;
        const id = await remember(brain.engine, fact);
        await published(brain.engine);
        const dry = await call(brain.engine, 'purge_fact', { id, dry_run: true });
        const request_id = randomUUID();
        const status = (match?: string) => call(brain.engine, 'purge_fact', { status: true, request_id, ...(match ? { match } : {}) });
        interrupt();
        const done = await call(brain.engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id }).catch((error: { code?: string }) => { if (name === 'crash' && error.code === '08006') return null; throw error; });
        if (done) {
          expect({ name, left: left(done), exit: done.effects.some((x: Outcome) => x.state !== 'committed') ? done.exit_code : 10 }).toEqual({ name, left: reason, exit: 10 });
          expect(done.message).toContain('GBrain could not check ');
          expect({ name, exit: [10, 19].includes(done.exit_code) }).toEqual({ name, exit: true });
        }
        __setPurgePlaceBudgetForTests(null);
        installFaultHook(undefined);
        brain.engine.setConfig = save;
        const later = await settled(brain.engine, status);
        expect({ name, exit: later.exit_code, why: later.incomplete_reason, left: left(later), told: later.next.at(-1).includes(`--request-id ${request_id} --match`) }).toEqual({ name, exit: 19, why: name === 'permission' ? 'text_removal_not_supported' : 'search_cut_short', left: reason, told: true });
        const again = await call(brain.engine, 'purge_fact', { id, confirm: dry.confirm_token, request_id });
        expect({ name, exit: again.exit_code, why: again.incomplete_reason, untrue: name !== 'permission' && again.message.includes('trying again does not change it') }).toEqual({ name, exit: later.exit_code, why: later.incomplete_reason, untrue: false });
        await expect(status('Something else entirely.')).rejects.toMatchObject({ code: 'invalid_params' });
        __setPurgePlaceBudgetForTests(name === 'budget' ? 0 : null);
        if (name === 'budget') expect(await status(fact)).toMatchObject({ exit_code: 75, incomplete_reason: 'temporary' });
        __setPurgePlaceBudgetForTests(null);
        expect({ name, left: left(await settled(brain.engine, status, fact)) }).toEqual({ name, left: {} });
        expect(await status()).toMatchObject({ ...DONE, places: [] });
      }
    }), 120_000);

    test('running out of time in the per-store probes hides no leftover', () => withEnv(env, async () => {
      const fact = 'Acme Example sold a printer.';
      const id = await remember(brain.engine, fact);
      await inline(brain.engine, 'notes/quoted', `Someone said: ${fact}`);
      const { done, status } = await purge(brain.engine, id, () => __setPurgeProbeLimitsForTests({ totalMs: 0 }));
      expect(store(done, 'pages')).toMatchObject({ status: 'unverified', reason: 'verification_deadline' });
      expect(left(done).pages).toEqual(['notes/quoted']);
      expect(left(await settled(brain.engine, status)).pages).toEqual(['notes/quoted']);
      const other = await purge(brain.engine, await remember(brain.engine, 'Acme Example bought a scanner.'));
      expect(store(other.done, 'take_proposals')).toMatchObject({ status: 'unverified' });
      expect(other.done.places).toEqual([]);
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
      expect(left(done).pages).toEqual(['notes/race']);
    }), 60_000);

    describe('each place alone is named', () => {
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
            return expect(await settled(e(), status)).toMatchObject({ ...DONE, places: [] });
          }
          const chunks = done.places.find((p: Outcome) => p.place === 'content_chunks');
          if (chunks) expect({ place, name, where: chunks.where }).toEqual({ place: 'trashed_pages', name: 'trashed_pages', where });
          const all = { [place]: where, ...(chunks ? { content_chunks: where } : {}) };
          expect(left(done)).toEqual(all);
          expect(done.message).toContain('GBrain found its wording, or a mention of its id, in ');
          const later = await settled(e(), status);
          expect({ exit: later.exit_code, left: left(later) }).toEqual({ exit: 19, left: all });
        }), 60_000);
      }
    });

    test('a row that names no source is searched too', () => withEnv(env, async () => {
      const fact = 'Acme Example leased a crane.', id = await remember(brain.engine, fact);
      await published(brain.engine);
      try {
        await brain.engine.executeRaw(`INSERT INTO migration_impact_log(remediation_id,metric_name,details) VALUES ('r','m',$1::text::jsonb)`, [JSON.stringify({ note: fact })]);
        const { done } = await purge(brain.engine, id);
        expect(left(done)).toEqual({ migration_impact_log: [expect.stringMatching(/^row \d+$/)] });
      } finally {
        await brain.engine.executeRaw("DELETE FROM migration_impact_log WHERE remediation_id='r'");
      }
    }), 60_000);

    test('a mention of its id and a quote in two files are both kept: taking out the mention does not clear the quote', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example sold a tent.', id = await remember(engine, fact), files = join(root, `two-${kind}`);
      mkdirSync(files, { recursive: true });
      writeFileSync(join(files, 'linked.md'), bullet('Reworded', `fact_id=${id}`)); writeFileSync(join(files, 'quoted.md'), fact);
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [files]);
      try {
        const { done, status } = await purge(engine, id);
        expect(left(done)).toEqual({ page_files: ['linked.md', 'quoted.md'] });
        rmSync(join(files, 'linked.md'));
        expect(left(await status()).page_files).toContain('quoted.md');
        expect(left(await status(fact))).toEqual({ page_files: ['quoted.md'] });
      } finally { await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'"); }
    }), 60_000);

    test('punctuation the user adds to --match hides nothing', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example prefers blue labels', id = await remember(engine, fact);
      await inline(engine, 'notes/labels', `The supplier says ${fact} on boxes.\n`);
      const { status } = await purge(engine, id);
      for (const match of [`${fact}.`, `"${fact}!"`, fact]) expect({ match, pages: left(await status(match)).pages }).toEqual({ match, pages: ['notes/labels'] });
      expect(left(await status()).pages).toEqual(['notes/labels']);
    }), 60_000);

    test('a stored derivation result of a live segment, the source of a timeline entry, and the folder under sync.repo_path are searched, live and after a replay', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example bought four kites.', id = await remember(engine, fact), folder = join(root, `repo-${kind}`);
      const { id: pageOf } = await createSegmentedPage(engine, { slug: 'notes/derived', truth: '# Some text about an unrelated topic.\n' });
      await engine.executeRaw(`INSERT INTO page_segment_derivations(page_id,pipeline,occurrence_id,pipeline_version,segment_sha256,context_hash,state,output)
        SELECT page_id,'links',occurrence_id,1,sha256,decode(repeat('cd',32),'hex'),'done',$2::text::jsonb FROM page_body_manifest WHERE page_id=$1`, [pageOf, JSON.stringify({ excerpt: fact })]);
      await engine.addTimelineEntriesBatch([{ slug: 'notes/neighbour', date: '2026-12-22', source: fact, summary: 'Neighbour entry', detail: '', source_id: 'default' }]);
      mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'kites.md'), fact);
      await engine.setConfig('sync.repo_path', folder);
      await published(engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), now = brain.engine;
      try {
        const { status } = await purge(now, id), later = left(await settled(now, status));
        const all = { page_files: ['kites.md'], page_segment_derivations: ['notes/derived'], timeline_entries: ['notes/neighbour'] };
        expect(later).toEqual(all);
        expect(left(await replayPurgesFromDatabase(restored, now, archivedAt))).toMatchObject(all);
      } finally {
        await now.unsetConfig('sync.repo_path');
        await now.executeRaw('DELETE FROM timeline_entries WHERE source=$1', [fact]);
        await now.executeRaw('DELETE FROM page_segment_derivations WHERE page_id=$1', [pageOf]);
      }
    }), 120_000);

    test('an entry split over two parts of an unfinished upload, and one only a retired page generation holds, are found', () => withEnv(env, async () => {
      const { engine } = brain, id = await remember(engine, 'Acme Example prepared an outline.');
      const { id: retired } = await createSegmentedPage(engine, { slug: 'notes/retired', truth: '# Some text.\n', timeline: bullet('Retired', `fact_id=${id}`) });
      await inline(engine, 'notes/retired');
      await engine.executeRaw('DELETE FROM page_versions WHERE page_id=$1', [retired]);
      const upload = randomUUID(), parts = ['- **2026-12-22** | event_fact — Outline\n  fact_', `id=${id}\n`];
      await engine.executeRaw(`INSERT INTO page_body_stagings(id,kind,principal_kind,principal_id,client_request_id,source_id,source_incarnation,slug,mode,declared_bytes,received_bytes,next_part,reserved_bytes,idle_expires_at,hard_expires_at)
        SELECT $1::uuid,'upload','application','test',$2::uuid,id,incarnation,'notes/pending','create',$3,$3,2,$3,now()+interval '1 hour',now()+interval '2 hours' FROM sources WHERE id='default'`, [upload, randomUUID(), Buffer.byteLength(parts.join(''))]);
      for (const [n, part] of parts.entries()) await engine.executeRaw(`INSERT INTO page_body_staging_parts(staging_id,part_no,byte_start,byte_len,sha256,body)
        VALUES ($1::uuid,$2,$3,octet_length($4::text),sha256(convert_to($4,'UTF8')),convert_to($4,'UTF8'))`, [upload, n, n === 0 ? 0 : Buffer.byteLength(parts[0]!), part]);
      try {
        const { done, status } = await purge(engine, id), all = { page_segment_texts: ['notes/retired'], unfinished_uploads: ['notes/pending'] };
        expect(left(done)).toEqual(all);
        expect(left(await status())).toEqual(all);
      } finally { await engine.executeRaw('DELETE FROM page_body_stagings WHERE id=$1::uuid', [upload]); }
    }), 60_000);

    test('a new table is searched without anyone listing it, in text, JSON and bytes, and every exception names something real', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example chartered a boat.', id = await remember(engine, fact);
      await published(engine);
      const within = (text: string) => JSON.stringify({ outer: JSON.stringify({ content: text }) });
      try {
        for (const name of ['zz_words', 'zz_json', 'zz_bytes', 'zz_diff', 'zz_other']) await engine.executeRaw(`CREATE TABLE ${name}(note ${name === 'zz_json' ? 'jsonb' : name === 'zz_bytes' ? 'bytea' : 'text'})`);
        await engine.executeRaw('INSERT INTO zz_words VALUES ($1)', ['*Acme*\n> Example,  chartered a\tboat!']);
        await engine.executeRaw('INSERT INTO zz_json VALUES ($1::text::jsonb)', [within(`- entry\n  fact_id=${id}\n- next`)]);
        await engine.executeRaw("INSERT INTO zz_bytes VALUES (convert_to($1,'UTF8'))", [`He said:\n${fact}`]);
        await engine.executeRaw('INSERT INTO zz_diff VALUES ($1)', [`@@ -1 +1 @@\n-  fact_id=${id}\n+  done`]);
        await engine.executeRaw('INSERT INTO zz_other VALUES ($1), ($2)', [`fact_id=${id}0 fact_id=1${id}`, 'Acme Example chartered a bus.']);
        const { done } = await purge(engine, id);
        expect(Object.keys(left(done)).sort()).toEqual(['zz_bytes', 'zz_diff', 'zz_json', 'zz_words']);
        const names = new Set((await engine.executeRaw<{ n: string }>("SELECT relname::text AS n FROM pg_class UNION SELECT typname::text FROM pg_type")).map(r => r.n));
        expect([...Object.keys(UNREAD_TABLES), ...Object.keys(UNREAD_TYPES), ...[...JOINED_COLUMNS].map(c => c.split('.')[0]!)].filter(n => !names.has(n))).toEqual([]);
        for (const reason of [...Object.values(UNREAD_TABLES), ...Object.values(UNREAD_TYPES)]) expect(reason.length).toBeGreaterThan(10);
      } finally { for (const name of ['zz_words', 'zz_json', 'zz_bytes', 'zz_diff', 'zz_other']) await engine.executeRaw(`DROP TABLE IF EXISTS ${name}`); }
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
        expect({ total, pages: left(done).pages }).toEqual({ total, pages: [slug] });
        expect({ total, pages: left(await status()).pages }).toEqual({ total, pages: [slug] });
      }
      const clean = await purge(brain.engine, await remember(brain.engine, 'Acme Example closed the books.'));
      expect(clean.done.places).toEqual([]);
    }), 600_000);
  });
}
