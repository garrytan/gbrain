/**
 * Replaying purges by hand into a brain that was used since its backup deletes nothing that brain saved on its own.
 *
 * 1. Protects: both brains go on from one backup, so each gives the same next number to a page, fact or take of its own, and both can say
 *    the same. A purge in the first one, replayed in the second, leaves the second one's row there, with its timeline entries. What was in
 *    the backup is still deleted. Held writes and take proposals with the purged words go too. The purged page
 *    itself stays when the second brain wrote more on it since the backup. The dry run names each page it would delete. A purge recorded
 *    without the time the page was made deletes no page by its text: the replay names it.
 * 2. Fails when: a row made after the backup is gone from the second brain, or the purged one from the backup is still there.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replayPurgesCli } from '../src/commands/beliefs-replay-purges.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { readOwedReplay } from '../src/core/belief/purge-gate.ts';
import { PURGE_MIRROR_FILE, purgeLinesFromDatabase, purgeMirrorPath, purgeReplayNotes, type PurgeMirrorLine, type PurgeReplayResult, readPurgeRecord, replayPurges } from '../src/core/belief/purge-mirror.ts';
import { CREATED_SQL } from '../src/core/engine-sql/facts-purge.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { openCopyableBrain } from './helpers/copyable-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Outcome = Record<string, any>;
const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-used-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const call = (engine: BrainEngine, name: string, params: Record<string, unknown>) => operations.find(o => o.name === name)!.handler({
  engine, config: {}, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} },
} as unknown as OperationContext, params) as Promise<Outcome>;
const put = (engine: BrainEngine, slug: string, body = 'A page.', title = slug) => importFromContent(engine, slug, `---\ntype: note\ntitle: ${title}\n---\n${body}\n`, { noEmbed: true, sourceId: 'default' });
const count = async (engine: BrainEngine, sql: string, params: unknown[]) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params))[0]!.n);
const pageId = async (engine: BrainEngine, slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
const purgePage = async (engine: BrainEngine, slug: string) => call(engine, 'delete_page', { slug, purge: true, expected_revision: (await call(engine, 'get_page', { slug })).revision, request_id: randomUUID() });
async function remember(engine: BrainEngine, fact: string, entity: string): Promise<number> {
  const saved = await call(engine, 'remember', { entity, fact, provenance: 'test', visibility: 'world', request_id: randomUUID() });
  return Number(saved.fact_id ?? saved.id);
}
async function purgeFact(engine: BrainEngine, id: number): Promise<Outcome> {
  startPersistenceConsumer(engine, {} as never);
  for (const until = Date.now() + 20_000; Date.now() < until && await count(engine, "persistence_effects WHERE kind='withdrawal-mirror' AND state<>'committed'", []); await Bun.sleep(50));
  const dry = await call(engine, 'purge_fact', { id, dry_run: true });
  return call(engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
}
async function addTake(engine: BrainEngine, slug: string, claim: string): Promise<number> {
  await engine.addTakesBatch([{ page_id: await pageId(engine, slug), row_num: 1, claim, kind: 'fact', holder: 'alice-example', weight: 0.5 }]);
  return Number((await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE claim = $1', [claim]))[0]!.id);
}

/** How a replay learns of the purge: by the command GBrain prints for the record file, or from the first brain's database with the backup's time. */
const WAYS = {
  'printed command': async (engine: BrainEngine) => (await replayPurgesCli(engine, [...(await readOwedReplay(engine))!.argv.slice(3), '--apply'])).value,
  database: (engine: BrainEngine, archivedAt: string, first: PurgeMirrorLine[]) => replayPurges(engine, { lines: first, archivedAt, apply: true }),
} as const;

interface Brains { first: BrainEngine; second: BrainEngine; archivedAt: string; home: string }
for (const kind of testBackends()) {
  /** Two brains that go on from the same backup. */
  const used = (name: string, before: (engine: BrainEngine) => Promise<unknown>, body: (brains: Brains) => Promise<void>) => test(`${kind}: ${name}`, async () => {
    const home = join(root, randomUUID());
    await withEnv({ GBRAIN_HOME: home, GBRAIN_CONSENT: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, async () => {
      const brain = await openCopyableBrain(kind, root);
      try {
        await registerLocalWriter(brain.engine, 'cli');
        await before(brain.engine);
        const archivedAt = new Date().toISOString(), second = await brain.copy();
        await body({ first: brain.engine, second, archivedAt, home });
      } finally { await brain.close(); }
    });
  }, 240_000);

  for (const [way, replay] of Object.entries(WAYS)) {
    used(`by ${way}: a new page with the purged one's number and text stays, with its timeline and history`, engine => put(engine, 'people/alice-example'), async ({ first, second, archivedAt }) => {
      await put(first, 'notes/plan', 'Agenda NEWPAGE.', 'Meeting');
      await put(second, 'notes/list', 'An account of the visit.', 'Meeting');
      await put(second, 'notes/list', 'Agenda NEWPAGE.', 'Meeting');
      await second.addTimelineEntry('notes/list', { date: '2026-04-20', summary: 'Appointment at the library', source: 'test' }, { sourceId: 'default' });
      const id = await pageId(second, 'notes/list'), versions = await count(second, 'page_versions WHERE page_id = $1', [id]);
      expect(await pageId(first, 'notes/plan')).toBe(id);
      await purgePage(first, 'notes/plan');
      const result: PurgeReplayResult = await replay(second, archivedAt, await purgeLinesFromDatabase(first));
      expect({ page: await count(second, 'pages WHERE id = $1 AND deleted_at IS NULL', [id]), timeline: await count(second, 'timeline_entries WHERE page_id = $1', [id]), versions: await count(second, 'page_versions WHERE page_id = $1', [id]) }).toEqual({ page: 1, timeline: 1, versions });
      expect(result.replays).toMatchObject([{ scope: 'page', open_pages: [{ id, slug: 'notes/list' }] }]);
    });

    used(`by ${way}: a new fact with the purged one's number and text stays, with its entry: another person's untouched, the same person's hidden`, async engine => { await put(engine, 'people/alice-example'); await put(engine, 'notes/diary'); }, async ({ first, second, archivedAt }) => {
      const other = 'Acme Example signed the NEWLEASE.', same = 'Acme Example rented the NEWPIER.';
      await put(first, 'people/carol-example');
      await put(second, 'people/dan-example');
      expect(await pageId(first, 'people/carol-example')).toBe(await pageId(second, 'people/dan-example'));
      const purged = [await remember(first, other, 'people/carol-example'), await remember(first, same, 'people/alice-example')];
      const own = [await remember(second, other, 'people/dan-example'), await remember(second, same, 'people/alice-example')];
      expect(own).toEqual(purged);
      await second.addTimelineEntriesBatch(own.map((id, i) => ({ slug: 'notes/diary', date: '2026-12-22', source: 'event_fact', summary: `Own entry ${i}`, detail: `fact_id=${id}`, source_id: 'default' })));
      for (const id of purged) await purgeFact(first, id);
      const result: PurgeReplayResult = await replay(second, archivedAt, await purgeLinesFromDatabase(first));
      expect(await second.executeRaw('SELECT id::int AS id, fact, expired_at IS NULL AS active FROM facts ORDER BY id')).toEqual([{ id: own[0], fact: other, active: true }, { id: own[1], fact: same, active: false }]);
      expect(await count(second, "timeline_entries WHERE summary LIKE 'Own entry %'", [])).toBe(2);
      expect(result.replays.map(r => r.withheld ?? [])).toEqual([[], [own[1]!]]);
    });

    used(`by ${way}: an entry about a fact of its own that is gone, and one about a fact it saves later, stay under the purged fact's number`, async engine => { await put(engine, 'people/alice-example'); await put(engine, 'notes/diary'); }, async ({ first, second, archivedAt }) => {
      const entry = (id: number, summary: string) => second.addTimelineEntriesBatch([{ slug: 'notes/diary', date: '2026-12-22', source: 'event_fact', summary, detail: `fact_id=${id}`, source_id: 'default' }]);
      const purged = [await remember(first, 'Acme Example sold the NEWBARGE.', 'people/alice-example'), await remember(first, 'Acme Example sold the NEWKITE.', 'people/alice-example')];
      const gone = await remember(second, 'Bob keeps the spare key at work.', 'people/alice-example');
      expect(gone).toBe(purged[0]!);
      await entry(gone, 'Own entry, fact gone');
      await second.executeRaw('DELETE FROM facts WHERE id = $1', [gone]);
      for (const id of purged) await purgeFact(first, id);
      const result: PurgeReplayResult = await replay(second, archivedAt, await purgeLinesFromDatabase(first));
      expect(await count(second, "timeline_entries WHERE summary = 'Own entry, fact gone'", [])).toBe(1);
      const later = await remember(second, 'Bob moved to the ground floor.', 'people/alice-example');
      expect(later).toBe(purged[1]!);
      await entry(later, 'Own entry, fact later');
      expect(await second.executeRaw("SELECT summary FROM timeline_entries WHERE summary LIKE 'Own entry%' ORDER BY id")).toEqual([{ summary: 'Own entry, fact gone' }, { summary: 'Own entry, fact later' }]);
      expect(result.replays.map(r => r.outcome)).toEqual(['partial', 'partial']);
    });

    used(`by ${way}: a new take with the purged one's number and text stays`, engine => put(engine, 'people/alice-example'), async ({ first, second, archivedAt }) => {
      const claim = 'Acme Example bought the NEWMILL.', [gone] = [await remember(first, claim, 'people/alice-example'), await remember(second, claim, 'people/alice-example')];
      const take = await addTake(second, 'people/alice-example', claim);
      expect(await addTake(first, 'people/alice-example', claim)).toBe(take);
      await purgeFact(first, gone!);
      const lines = await purgeLinesFromDatabase(first);
      expect(lines).toMatchObject([{ fact_ids: [gone], take_ids: [take] }, { kind: 'committed' }]);
      const result: PurgeReplayResult = await replay(second, archivedAt, lines);
      expect(await count(second, 'takes WHERE id = $1 AND claim = $2', [take, claim])).toBe(1);
      expect(result.replays).toMatchObject([{ withheld_takes: [{ id: take, slug: 'people/alice-example' }] }]);
    });

    used(`by ${way}, with the belief ledger on: the purged page itself stays when this brain wrote more on it, and goes when only the first one did`, async engine => {
      for (const slug of ['notes/mine', 'notes/theirs']) await put(engine, slug, `Agenda ${slug}.`);
      await enableBeliefLedger(engine, 'default');
    }, async ({ first, second, archivedAt }) => {
      const id = await pageId(second, 'notes/mine');
      await put(second, 'notes/mine', 'Agenda notes/mine.\n\nThe only account of the visit.');
      await put(first, 'notes/theirs', 'Agenda notes/theirs.\n\nA later line.');
      const said = 'Acme Example leased the MINEBOAT.';
      for (const brain of [first, second]) await remember(brain, said, 'notes/mine');
      const history = () => second.executeRaw("SELECT id::text AS id, value, purged FROM belief_events WHERE event_type <> 'page.purged' AND (slug = 'notes/mine' OR event_type LIKE 'fact.%') ORDER BY id"), before = await history();
      for (const slug of ['notes/mine', 'notes/theirs']) await purgePage(first, slug);
      const lines = await purgeLinesFromDatabase(first), result: PurgeReplayResult = await replay(second, archivedAt, lines);
      expect(await history()).toEqual(before);
      // The replay records its restore time with sub-millisecond precision; a known_as_of taken in that same millisecond reads as inside the restore gap.
      await Bun.sleep(5);
      expect((await call(second, 'get_page', { slug: 'notes/mine', known_as_of: new Date().toISOString() })).compiled_truth).toContain('The only account of the visit.');
      expect(await second.executeRaw('SELECT slug FROM pages ORDER BY slug')).toEqual([{ slug: 'notes/mine' }]);
      expect((await call(second, 'get_page', { slug: 'notes/mine' })).compiled_truth).toContain('The only account of the visit.');
      expect(result.replays.map(r => ({ outcome: r.outcome, open_pages: r.open_pages }))).toEqual([{ outcome: 'partial', open_pages: [{ id, slug: 'notes/mine' }] }, { outcome: 'complete', open_pages: undefined }]);
    });

    const kept = 'Acme Example stored the OLDCRATE.';
    let ids: { fact: number; take: number };
    used(`by ${way}: what the backup held of the purged page, fact and take is deleted`, async engine => {
      await put(engine, 'people/alice-example');
      await put(engine, 'notes/plan', 'Agenda OLDPAGE.');
      ids = { fact: await remember(engine, kept, 'people/alice-example'), take: await addTake(engine, 'people/alice-example', kept) };
    }, async ({ first, second, archivedAt }) => {
      await purgePage(first, 'notes/plan');
      await purgeFact(first, ids.fact);
      const result: PurgeReplayResult = await replay(second, archivedAt, await purgeLinesFromDatabase(first));
      expect(result.replays.map(r => r.outcome)).toEqual(['complete', 'complete']);
      expect({ page: await count(second, "pages WHERE slug = 'notes/plan'", []), facts: await count(second, 'facts WHERE id = $1', [ids.fact]), takes: await count(second, 'takes WHERE id = $1', [ids.take]) }).toEqual({ page: 0, facts: 0, takes: 0 });
    });

    used(`by ${way}: a held write and a take proposal in the backup that say what the purged fact said go, though the backup has no such fact`, async engine => {
      await put(engine, 'people/alice-example');
      for (const said of ['Acme Example leased the HELDWHARF.', 'Bob keeps the HELDMAP.']) {
        await engine.executeRaw(`INSERT INTO write_gate_holds (kind, source_id, slug, fingerprint, detector_version, tier, payload)
          VALUES ('fact', 'default', 'people/alice-example', gbrain_fact_fingerprint($1), 1, 'agent_written', jsonb_build_object('fact', $1::text))`, [said]);
        await engine.executeRaw(`INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id)
          VALUES ('default', 'people/alice-example', 'hash-' || $1::text, 'p1', 'run-1', $1, 'take', 'brain', 0.5, 'model-example')`, [said]);
      }
    }, async ({ first, second, archivedAt }) => {
      await purgeFact(first, await remember(first, 'Acme Example leased the HELDWHARF.', 'people/alice-example'));
      const result: PurgeReplayResult = await replay(second, archivedAt, await purgeLinesFromDatabase(first));
      expect(await second.executeRaw(`SELECT payload->>'fact' AS said FROM write_gate_holds UNION ALL SELECT claim_text FROM take_proposals`)).toEqual([{ said: 'Bob keeps the HELDMAP.' }, { said: 'Bob keeps the HELDMAP.' }]);
      expect(result.replays.map(r => r.outcome)).toEqual(['partial']);
    });
  }

  used('of two purged facts one is not in the backup, and an entry still names its number: the replay by the printed command names the page and is not complete', async engine => {
    for (const slug of ['people/alice-example', 'notes/diary']) await put(engine, slug);
  }, async ({ first, second }) => {
    const claim = 'Acme Example moved the TWINCRATE.', id = await remember(first, claim, 'people/alice-example');
    expect(await remember(second, claim, 'people/alice-example')).toBe(id);
    await purgeFact(first, id);
    const record = readPurgeRecord(purgeMirrorPath());
    const [{ at }] = await second.executeRaw<{ at: string }>(`SELECT ${CREATED_SQL.f} AS at FROM facts f WHERE f.id = $1`, [id]) as [{ at: string }];
    record.lines = record.lines.map(line => line.kind === 'intent' ? { ...line, fact_ids: [id, 4321], created: { ...line.created, facts: { [id]: at, 4321: at } } } : line);
    await second.addTimelineEntriesBatch([{ slug: 'notes/diary', date: '2026-12-22', source: 'event_fact', summary: 'Entry of the other one', detail: 'fact_id=4321', source_id: 'default' }]);
    const result = await replayPurges(second, { lines: record.lines, record, archivedAt: new Date().toISOString(), apply: true });
    expect(await count(second, 'facts WHERE id = $1', [id])).toBe(0);
    expect(await count(second, "timeline_entries WHERE detail = 'fact_id=4321'", [])).toBe(1);
    expect(result.replays).toMatchObject([{ outcome: 'partial', linked: [4321], linked_pages: ['notes/diary'] }]);
    expect(purgeReplayNotes(result).join('\n')).toContain('notes/diary');
  });

  used('the dry run names the page it would delete, and changes nothing', async engine => { await put(engine, 'people/alice-example'); await put(engine, 'notes/plan', 'Agenda DRYPAGE.'); }, async ({ first, second }) => {
    await purgePage(first, 'notes/plan');
    const { value, text } = await replayPurgesCli(second, (await readOwedReplay(second))!.argv.slice(3));
    expect(value.would_delete).toEqual([{ source_id: 'default', slug: 'notes/plan' }]);
    expect(text).toContain('It would delete this page for good: notes/plan (source default).');
    expect(await count(second, "pages WHERE slug = 'notes/plan'", [])).toBe(1);
  });

  used('a page purge recorded without the time the page was made deletes no page by its text, and names it', async engine => { await put(engine, 'people/alice-example'); await put(engine, 'notes/plan', 'Agenda PLAINPAGE.'); }, async ({ first, second, archivedAt, home }) => {
    const id = await pageId(second, 'notes/plan');
    await purgePage(first, 'notes/plan');
    const record = readPurgeRecord(join(home, '.gbrain', PURGE_MIRROR_FILE));
    record.lines = record.lines.map(line => { const { created: _, lifetimes, ...rest } = line as typeof line & { created?: unknown; lifetimes?: string[] }; return { ...rest, ...(lifetimes ? { lifetimes: [] } : {}) } as PurgeMirrorLine; });
    const result = await replayPurges(second, { lines: record.lines, record, archivedAt, apply: true });
    expect(await count(second, 'pages WHERE id = $1', [id])).toBe(1);
    expect(result.replays).toMatchObject([{ scope: 'page', outcome: 'partial', open_pages: [{ id, slug: 'notes/plan' }] }]);
  });
}
