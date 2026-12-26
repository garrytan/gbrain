/**
 * A purge can be recorded under another identity of a source than the restored brain has. Its numbers then prove nothing here.
 *
 * 1. Protects: the replay deletes nothing for such a purge. It hides the facts that say the same, names the pages that have the same name or
 *    text, closes the source to other readers and ends with exit 19, by hand, with the command GBrain prints and in `gbrain backup restore`.
 *    Pages and facts of the brain's own stay, also under the purged name or number, and a later fact with that number keeps its entries.
 *    A purge from before the backup changes nothing, unless its record is given by hand and something here may be what it purged.
 * 2. Fails when: a purged page or fact can be read by others after the replay, or a row is gone.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hiddenCli, hiddenReport, openCli } from '../src/commands/beliefs-hidden.ts';
import { replayPurgesCli } from '../src/commands/beliefs-replay-purges.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { readClosedSources } from '../src/core/belief/closed-sources.ts';
import { assertPurgesReplayed, readOwedReplay, sealPurgeRecord } from '../src/core/belief/purge-gate.ts';
import { purgeMirrorPath, purgeReplayExitCode, purgeReplayNotes, type PurgeReplayResult, readPurgeRecord, replayPurges } from '../src/core/belief/purge-mirror.ts';
import { saveConfig } from '../src/core/config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openCopyableBrain } from './helpers/copyable-brain.ts';
import { asRestored, withoutOriginal } from './helpers/purge-restored.ts';
import { openBrain } from './helpers/reinit-brains.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Outcome = Record<string, any>;
const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-identity-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PERSON = 'people/alice-example', PLAN = 'notes/plan', FACT = 'Acme Example leased the IDENTPIER.';
const NO_KEYS = { GBRAIN_CONSENT: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
const call = (engine: BrainEngine, name: string, params: Record<string, unknown>) => operations.find(o => o.name === name)!.handler({
  engine, config: {}, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} },
} as unknown as OperationContext, params) as Promise<Outcome>;
const put = (engine: BrainEngine, slug: string, body: string) => importFromContent(engine, slug, `---\ntype: note\ntitle: ${slug}\n---\n${body}\n`, { noEmbed: true, sourceId: 'default' });
const rows = async (engine: BrainEngine, sql: string, params: unknown[] = []) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params))[0]!.n);
const purgePage = async (engine: BrainEngine, slug: string) => call(engine, 'delete_page', { slug, purge: true, expected_revision: (await call(engine, 'get_page', { slug })).revision, request_id: randomUUID() });
async function remember(engine: BrainEngine, fact: string): Promise<number> {
  const saved = await call(engine, 'remember', { entity: PERSON, fact, provenance: 'test', visibility: 'world', request_id: randomUUID() });
  return Number(saved.fact_id ?? saved.id);
}
const seedFact = (engine: BrainEngine) => engine.insertFact({ fact: FACT, kind: 'fact', entity_slug: PERSON, visibility: 'world', source: 'test' }, { source_id: 'default' });
async function purgeFact(engine: BrainEngine, fact: string): Promise<void> {
  const id = Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1', [fact]))[0]!.id);
  startPersistenceConsumer(engine, {} as never);
  for (const until = Date.now() + 20_000; Date.now() < until && await rows(engine, "persistence_effects WHERE kind='withdrawal-mirror' AND state<>'committed'"); await Bun.sleep(50));
  const dry = await call(engine, 'purge_fact', { id, dry_run: true });
  await call(engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
}
/** What another connection gets of this page. */
const seen = async (engine: BrainEngine, slug: string) => JSON.stringify((await dispatchToolCall(engine, 'get_page', { slug }, { remote: true, sourceId: 'default' })).content);
const recalled = async (engine: BrainEngine) => JSON.stringify((await dispatchToolCall(engine, 'recall', { query: 'IDENTPIER', entity: PERSON }, { remote: true, sourceId: 'default' })).content);

/** This brain, with a new identity for its source, in every table that names it. */
async function renewed(_kind: TestBackend, engine: BrainEngine, _closers: Array<() => Promise<unknown>>): Promise<BrainEngine> {
  await engine.transaction(async tx => {
    await tx.executeRaw('SET LOCAL session_replication_role = replica');
    await tx.executeRaw(`DO $$ DECLARE old uuid := (SELECT incarnation FROM sources WHERE id = 'default'); new uuid := gen_random_uuid(); t text; BEGIN
      UPDATE sources SET incarnation = new WHERE id = 'default';
      FOR t IN SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables b USING (table_schema, table_name) WHERE c.table_schema = 'public' AND c.column_name = 'source_incarnation' AND b.table_type = 'BASE TABLE' LOOP
        EXECUTE format('UPDATE %I SET source_incarnation = $1 WHERE source_incarnation::text = $2', t) USING new, old::text;
      END LOOP; END $$`);
  });
  return engine;
}

/** Both are still there, no other connection reads them, and the replay names them and ends with 19. */
async function expectKept(engine: BrainEngine, result: PurgeReplayResult): Promise<void> {
  const replay = (scope: string) => result.replays.filter(r => r.scope === scope).map(({ outcome, open_pages, withheld }) => ({ outcome, pages: open_pages?.map(p => p.slug), facts: withheld?.length }));
  expect({ exit: purgeReplayExitCode(result), closed: await readClosedSources(engine), page: replay('page'), fact: replay('fact') })
    .toEqual({ exit: 19, closed: ['default'], page: [{ outcome: 'partial', pages: [PLAN], facts: undefined }], fact: [{ outcome: 'partial', pages: undefined, facts: 1 }] });
  expect({ pages: await rows(engine, 'pages WHERE slug IN ($1, $2) AND deleted_at IS NULL', [PLAN, PERSON]), facts: await rows(engine, 'facts WHERE fact = $1', [FACT]), active: await rows(engine, 'facts WHERE fact = $1 AND expired_at IS NULL', [FACT]) }).toEqual({ pages: 2, facts: 1, active: 0 });
  expect(await seen(engine, PLAN)).not.toContain('IDENTAGENDA');
  expect(await recalled(engine)).not.toContain('Acme Example leased');
}

interface Setup { first: BrainEngine; copy: () => Promise<{ second: BrainEngine; archivedAt: string }>; renewed: (from: BrainEngine) => Promise<BrainEngine>; replay: (engine: BrainEngine, archivedAt: string) => Promise<PurgeReplayResult> }
for (const kind of testBackends()) {
  const brains = (name: string, body: (setup: Setup) => Promise<void>) => test(`${kind}: ${name}`, async () => {
    const home = join(root, randomUUID()), closers: Array<() => Promise<unknown>> = [];
    const brain = await openCopyableBrain(kind, root);
    await withEnv({ ...NO_KEYS, GBRAIN_HOME: home }, async () => {
      try {
        await registerLocalWriter(brain.engine, 'cli');
        await put(brain.engine, PERSON, 'A person.');
        await put(brain.engine, 'notes/kept', 'Kept KEPTAGENDA.');
        await put(brain.engine, PLAN, 'Agenda IDENTAGENDA.');
        await seedFact(brain.engine);
        await body({
          get first() { return brain.engine; },
          copy: async () => { const archivedAt = new Date().toISOString(), second = await brain.copy(); await Bun.sleep(5); return { second, archivedAt }; },
          renewed: from => renewed(kind, from, closers),
          replay: async (engine, archivedAt) => (await replayPurgesCli(engine, ['--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'])).value,
        });
      } finally {
        for (const close of closers) await close();
        await brain.close();
      }
    });
  }, 240_000);

  for (const times of [1, 2]) {
    brains(`the restored brain has another identity since the backup${times === 1 ? '' : ', given twice'}`, async setup => {
      const { second, archivedAt } = await setup.copy();
      await purgePage(setup.first, PLAN);
      await purgeFact(setup.first, FACT);
      let here = second;
      for (let i = 0; i < times; i++) here = await setup.renewed(here);
      const result = await setup.replay(here, archivedAt);
      await expectKept(here, result);
      expect(await rows(here, "pages WHERE slug IN ('notes/kept', $1) AND deleted_at IS NULL", [PERSON])).toBe(2);
    });

    brains(`the brain that purged has another identity since the backup${times === 1 ? '' : ', given twice'}`, async setup => {
      const { second, archivedAt } = await setup.copy();
      let there = setup.first;
      for (let i = 0; i < times; i++) there = await setup.renewed(there);
      await purgePage(there, PLAN);
      await purgeFact(there, FACT);
      await expectKept(second, await setup.replay(second, archivedAt));
      expect(await rows(second, "pages WHERE slug IN ('notes/kept', $1) AND deleted_at IS NULL", [PERSON])).toBe(2);
    });
  }

  brains('what the restored brain saved itself since the backup stays, also under the purged number and name', async setup => {
    const { second, archivedAt } = await setup.copy();
    const there = await setup.renewed(setup.first), other = 'Bob keeps the OWNKEY at work.';
    await put(there, 'notes/new', 'Agenda THEIRPAGE.');
    const gone = await remember(there, 'Acme Example sold the THEIRKITE.');
    await purgePage(there, 'notes/new');
    await purgeFact(there, 'Acme Example sold the THEIRKITE.');
    await put(second, 'notes/new', 'Own OWNPAGE.');
    expect(await remember(second, other)).toBe(gone);
    const result = await setup.replay(second, archivedAt);
    expect(purgeReplayExitCode(result)).toBe(19);
    expect(await rows(second, 'pages WHERE deleted_at IS NULL')).toBe(4);
    expect((await call(second, 'get_page', { slug: 'notes/new' })).compiled_truth).toContain('OWNPAGE');
    expect(await second.executeRaw('SELECT fact, expired_at IS NULL AS active FROM facts ORDER BY id')).toEqual([{ fact: FACT, active: true }, { fact: other, active: true }]);
  });

  brains('a purge recorded under another identity before the backup changes nothing, one after it counts', async setup => {
    const { second, archivedAt } = await setup.copy();
    await purgePage(setup.first, PLAN);
    const lines = readPurgeRecord(purgeMirrorPath()).lines.map(line => line.kind === 'intent' ? { ...line, source_incarnation: randomUUID() } : line);
    const older = await replayPurges(second, { lines, archivedAt: new Date().toISOString(), apply: true });
    expect({ exit: purgeReplayExitCode(older), replays: older.replays, closed: await readClosedSources(second) }).toEqual({ exit: 0, replays: [], closed: [] });
    expect(await seen(second, PLAN)).toContain('IDENTAGENDA');
    await replayPurges(second, { lines, archivedAt, apply: true });
    expect(await seen(second, PLAN)).not.toContain('IDENTAGENDA');
  });

  brains('with the record given by hand, an older purge counts only when something here may be what it purged', async setup => {
    const { second } = await setup.copy(), third = (await setup.copy()).second, there = await setup.renewed(setup.first);
    await purgePage(there, PLAN);
    await second.executeRaw('DELETE FROM pages WHERE slug = $1', [PLAN]);
    const none = await setup.replay(second, new Date().toISOString());
    expect({ exit: purgeReplayExitCode(none), replays: none.replays, closed: await readClosedSources(second) }).toEqual({ exit: 0, replays: [], closed: [] });
    const some = await setup.replay(third, new Date().toISOString());
    expect({ exit: purgeReplayExitCode(some), closed: await readClosedSources(third) }).toEqual({ exit: 19, closed: ['default'] });
    expect(await seen(third, PLAN)).not.toContain('IDENTAGENDA');
    expect(await rows(third, 'pages WHERE slug = $1 AND deleted_at IS NULL', [PLAN])).toBe(1);
  });

  brains('two pages with the same title, text and time both stay, whichever number the purged one has here', async setup => {
    for (const slug of ['notes/b', 'notes/a']) await importFromContent(setup.first, slug, '---\ntype: note\ntitle: Meeting\n---\nAgenda TWINAGENDA.\n', { noEmbed: true, sourceId: 'default' });
    await setup.first.executeRaw("UPDATE pages SET created_at = '2026-12-01T10:00:00.123Z' WHERE slug IN ('notes/a', 'notes/b')");
    await setup.first.addTimelineEntry('notes/b', { date: '2026-12-02', summary: 'Only on b', source: 'test' }, { sourceId: 'default' });
    const { second, archivedAt } = await setup.copy(), there = await setup.renewed(setup.first), number = async (engine: BrainEngine) => Number((await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'notes/a'"))[0]!.id);
    if (await number(second) === await number(there)) {
      for (const [from, to] of [['notes/a', 'notes/x'], ['notes/b', 'notes/a'], ['notes/x', 'notes/b']]) await second.executeRaw('UPDATE pages SET slug = $2 WHERE slug = $1', [from, to]);
      await second.executeRaw("UPDATE timeline_entries SET page_id = (SELECT id FROM pages WHERE slug = 'notes/b')");
    }
    await purgePage(there, 'notes/a');
    const result = await setup.replay(second, archivedAt);
    expect({ exit: purgeReplayExitCode(result), closed: await readClosedSources(second), named: result.replays[0]?.open_pages?.map(p => p.slug).sort() }).toEqual({ exit: 19, closed: ['default'], named: ['notes/a', 'notes/b'] });
    expect(await rows(second, "pages WHERE slug IN ('notes/a', 'notes/b') AND deleted_at IS NULL")).toBe(2);
    expect(await second.executeRaw("SELECT p.slug, t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id")).toEqual([{ slug: 'notes/b', summary: 'Only on b' }]);
  });

  brains('an entry that names a purged number stays, and so do those of a later fact with that number', async setup => {
    const { second, archivedAt } = await setup.copy(), there = await setup.renewed(setup.first);
    const [{ id }] = await there.executeRaw<{ id: number }>('SELECT id FROM facts') as [{ id: number }];
    await second.executeRaw('UPDATE facts SET id = id + 100');
    const entry = (summary: string) => second.addTimelineEntry(PERSON, { date: '2026-12-02', summary, source: 'test', detail: `fact_id=${id}` }, { sourceId: 'default' });
    await entry('Of another fact');
    await purgeFact(there, FACT);
    const result = await replayPurges(second, { lines: readPurgeRecord(purgeMirrorPath()).lines, archivedAt, apply: true });
    expect({ exit: purgeReplayExitCode(result), withheld: result.replays[0]?.withheld, closed: await readClosedSources(second) }).toEqual({ exit: 19, withheld: [Number(id) + 100], closed: ['default'] });
    await entry('Of the same fact, later');
    expect((await second.executeRaw<{ summary: string }>('SELECT summary FROM timeline_entries ORDER BY summary')).map(t => t.summary)).toEqual(['Of another fact', 'Of the same fact, later']);
  });

  brains('the command GBrain prints counts an earlier purge under another identity too', async setup => {
    const { second } = await setup.copy(), third = (await setup.copy()).second, there = await setup.renewed(setup.first);
    await purgePage(there, PLAN);
    await Bun.sleep(20);
    await purgePage(second, 'notes/kept');
    const { value: result } = await replayPurgesCli(third, [...(await readOwedReplay(third))!.argv.slice(3), '--apply']);
    expect({ exit: purgeReplayExitCode(result), closed: await readClosedSources(third), outcomes: result.replays.map(r => [r.slug, r.outcome]).sort() }).toEqual({ exit: 19, closed: ['default'], outcomes: [[undefined, 'complete'], [PLAN, 'partial']] as never });
    expect(await seen(third, PLAN)).not.toContain('IDENTAGENDA');
    expect((await third.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE slug LIKE 'notes/%' AND deleted_at IS NULL")).map(p => p.slug)).toEqual([PLAN]);
  });

  const LEE = 'people/bob-example-lee';
  for (const when of ['the time of the backup', 'a later time']) {
    brains(`a take is found after its page got another name before the purge, with ${when}`, async setup => {
      const [{ id }] = await setup.first.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [PERSON]) as [{ id: number }];
      await setup.first.executeRaw('DELETE FROM facts');
      await setup.first.addTakesBatch([{ page_id: Number(id), row_num: 1, claim: FACT, kind: 'take', holder: 'world' }]);
      const { second, archivedAt } = await setup.copy(), there = await setup.renewed(setup.first);
      await there.updateSlug(PERSON, LEE, { sourceId: 'default' });
      await there.insertFact({ fact: FACT, kind: 'fact', entity_slug: LEE, visibility: 'world', source: 'test' }, { source_id: 'default' });
      await purgeFact(there, FACT);
      const result = await setup.replay(second, when === 'a later time' ? new Date().toISOString() : archivedAt);
      expect({ exit: purgeReplayExitCode(result), closed: await readClosedSources(second), takes: await rows(second, 'takes') }).toEqual({ exit: 19, closed: ['default'], takes: 1 });
      expect([...result.replays[0]?.withheld_takes ?? [], ...result.replays[0]?.named_takes ?? []].map(at => at.slug)).toEqual([PERSON]);
      expect(JSON.stringify((await dispatchToolCall(second, 'takes_list', {}, { remote: true, sourceId: 'default' })).content)).not.toContain('Acme Example leased');
    });

    brains(`a page with the fact is named after it got another name before the purge, by a record without numbers and with ${when}`, async setup => {
      const [{ id }] = await setup.first.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1', [FACT]) as [{ id: number }], saved = Number(id);
      const { second, archivedAt } = await setup.copy(), there = await setup.renewed(setup.first);
      await there.updateSlug(PERSON, LEE, { sourceId: 'default' });
      await purgeFact(there, FACT);
      const record = readPurgeRecord(purgeMirrorPath());
      const lines = record.lines.map(line => { if (line.kind !== 'intent') return line; const { created: _c, fact_ids: _f, take_ids: _t, page_id: _p, ...rest } = line; return { ...rest, facts: rest.facts.map(({ page_id: _of, ...fact }) => fact) }; });
      const result = await replayPurges(second, { lines, record: { ...record, lines }, archivedAt: when === 'a later time' ? new Date().toISOString() : archivedAt, apply: true });
      expect({ exit: purgeReplayExitCode(result), closed: await readClosedSources(second), named: result.replays[0]?.named_facts, pages: result.replays[0]?.open_pages }).toEqual({ exit: 19, closed: ['default'], named: [{ id: saved, slug: PERSON }], pages: undefined });
      expect(await rows(second, 'facts WHERE fact = $1 AND expired_at IS NULL', [FACT])).toBe(1);
      expect(await recalled(second)).not.toContain('Acme Example leased');
      // The list and its command name that fact, never its page.
      const listed = await hiddenCli(second);
      expect(listed.value.undecided).toEqual([{ source_id: 'default', request_id: expect.any(String), kind: 'fact', id: saved, pages: [PERSON], other_name: true, delete_argv: ['gbrain', 'forget', String(saved), '--purge', '--dry-run', '--source', 'default'] }]);
      expect(listed.text).toContain(`fact ${saved} on ${PERSON} says the same as something you purged, under another name`);
      expect(purgeReplayNotes(result).join('\n')).toContain(`fact ${saved} on ${PERSON} says the same`);
      expect(`${listed.text}${purgeReplayNotes(result).join('\n')}`).not.toContain('gbrain delete');
      await asRestored(root, second, () => purgeFact(second, FACT));
      const after = await hiddenReport(second);
      expect(after).toEqual({ closed_sources: ['default'], undecided: [{ source_id: 'default', request_id: expect.any(String), kind: 'fact', id: saved, pages: [PERSON], gone: true, other_name: true }] });
      expect(await rows(second, 'pages WHERE slug = $1 AND deleted_at IS NULL', [PERSON])).toBe(1);
      let asked = '';
      expect((await openCli(second, undefined, { interactive: () => true, ask: async () => 'open', print: text => { asked = text; } })).opened).toEqual(['default']);
      expect(asked).toContain(`fact ${saved} is no longer on ${PERSON}`);
      expect({ closed: await readClosedSources(second), left: (await hiddenReport(second)).undecided }).toEqual({ closed: [], left: [] });
    });

    brains(`a take under another name is listed with the command for that take, with ${when}`, async setup => {
      const [{ id }] = await setup.first.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [PERSON]) as [{ id: number }];
      await setup.first.addTakesBatch([{ page_id: Number(id), row_num: 1, claim: FACT, kind: 'take', holder: 'world' }]);
      await setup.first.executeRaw('DELETE FROM facts');
      const { second, archivedAt } = await setup.copy(), there = await setup.renewed(setup.first);
      await there.updateSlug(PERSON, LEE, { sourceId: 'default' });
      await there.insertFact({ fact: FACT, kind: 'fact', entity_slug: LEE, visibility: 'world', source: 'test' }, { source_id: 'default' });
      await purgeFact(there, FACT);
      const record = readPurgeRecord(purgeMirrorPath());
      const lines = record.lines.map(line => { if (line.kind !== 'intent') return line; const { created: _c, fact_ids: _f, take_ids: _t, page_id: _p, ...rest } = line; return { ...rest, facts: rest.facts.map(({ page_id: _of, ...fact }) => fact) }; });
      const result = await replayPurges(second, { lines, record: { ...record, lines }, archivedAt: when === 'a later time' ? new Date().toISOString() : archivedAt, apply: true });
      expect({ exit: purgeReplayExitCode(result), closed: await readClosedSources(second), takes: result.replays[0]?.named_takes?.map(({ slug, row }) => ({ slug, row })) }).toEqual({ exit: 19, closed: ['default'], takes: [{ slug: PERSON, row: 1 }] });
      const { undecided } = await hiddenReport(second);
      expect(undecided).toMatchObject([{ kind: 'take', slug: PERSON, row: 1, other_name: true, delete_argv: ['gbrain', 'takes', 'remove', PERSON, '--row', '1', '--source-id', 'default', '--expected-revision', expect.any(String)] }]);
      expect(undecided).toHaveLength(1);
      await second.executeRaw('DELETE FROM takes');
      expect((await hiddenReport(second)).undecided).toEqual([{ source_id: 'default', request_id: expect.any(String), kind: 'take', id: expect.any(Number), slug: PERSON, row: 1, gone: true, other_name: true }]);
    });

    brains(`a take on a deleted page is named too, with ${when}`, async setup => {
      const [{ id }] = await setup.first.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [PERSON]) as [{ id: number }];
      await setup.first.addTakesBatch([{ page_id: Number(id), row_num: 1, claim: FACT, kind: 'take', holder: 'world' }]);
      await setup.first.executeRaw('DELETE FROM facts');
      const { second, archivedAt } = await setup.copy(), there = await setup.renewed(setup.first);
      await second.executeRaw('UPDATE pages SET deleted_at = now() WHERE slug = $1', [PERSON]);
      await there.updateSlug(PERSON, LEE, { sourceId: 'default' });
      await there.insertFact({ fact: FACT, kind: 'fact', entity_slug: LEE, visibility: 'world', source: 'test' }, { source_id: 'default' });
      await purgeFact(there, FACT);
      const result = await setup.replay(second, when === 'a later time' ? new Date().toISOString() : archivedAt);
      expect({ exit: purgeReplayExitCode(result), closed: await readClosedSources(second), takes: [...result.replays[0]?.withheld_takes ?? [], ...result.replays[0]?.named_takes ?? []].map(at => at.slug) }).toEqual({ exit: 19, closed: ['default'], takes: [PERSON] });
    });
  }

  if (kind === 'postgres') brains('so does the one it prints because the database is another one', async setup => {
    await sealPurgeRecord(setup.first);
    const { second } = await setup.copy(), there = await setup.renewed(setup.first);
    await purgePage(there, PLAN);
    await expect(assertPurgesReplayed(second)).rejects.toMatchObject({ code: 'purge_replay_required' });
    const { value: result } = await replayPurgesCli(second, [...(await readOwedReplay(second))!.argv.slice(3), '--apply']);
    expect({ exit: purgeReplayExitCode(result), closed: await readClosedSources(second), pages: result.replays.map(r => r.open_pages?.map(p => p.slug)) }).toEqual({ exit: 19, closed: ['default'], pages: [[PLAN]] });
    expect(await seen(second, PLAN)).not.toContain('IDENTAGENDA');
  });
}

test('pglite: gbrain backup restore', async () => {
  const home = join(root, randomUUID()), database = join(home, '.gbrain', 'brain.pglite'), closers: Array<() => Promise<unknown>> = [];
  await withEnv({ ...NO_KEYS, GBRAIN_HOME: home }, async () => {
    saveConfig({ engine: 'pglite', database_path: database, embedding_disabled: true } as never);
    const engine = await openBrain(database);
    await engine.initSchema();
    await registerLocalWriter(engine, 'cli');
    await put(engine, PERSON, 'A person.');
    await put(engine, PLAN, 'Agenda IDENTAGENDA.');
    await seedFact(engine);
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
    const archive = join(home, 'before.gbrain-backup'), into = join(home, 'restored');
    await createPgliteBackup({ root: home, output: archive });
    await engine.connect({ engine: 'pglite', database_path: database });
    try {
      const there = await renewed('pglite', engine, closers);
      await purgePage(there, PLAN);
      await purgeFact(there, FACT);
      await disposePersistenceConsumer(there);
      await engine.disconnect();
      const { purge_replay } = await withoutOriginal(home, () => restorePgliteBackup({ archive, into }));
      const restored = await openBrain(join(into, '.gbrain', 'brain.pglite'));
      try { await expectKept(restored, purge_replay); } finally { await restored.disconnect(); }
    } finally { for (const close of closers) await close(); await disposePersistenceConsumer(engine); await engine.disconnect(); }
  });
}, 240_000);
