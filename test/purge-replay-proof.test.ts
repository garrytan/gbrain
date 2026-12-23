/**
 * A replay after a restore deletes what is proven to be the purged fact or page, names what may be, and never calls a record whole that it cannot check.
 *
 * 1. Protects: (a) names swapped after the purge, a name reused for another person, the same text on another page: the replay
 *    deletes by the recorded ID and text together, and everyone else's identical fact or page stays. (b) A purge record cut at
 *    any line or inside one ends with exit 19 and names what is wrong; the purges it still has are applied. Without the file
 *    that counts the purges it is never whole, until the owner says so at a terminal, once; an agent cannot. (c) A withheld
 *    fact that is on no page, and a withheld take, reach no other caller, the owner's own remote login included, and the
 *    commands the message prints delete them. (d) No preview names a page whose name spells the fact.
 * 2. Fails when: the wrong row is gone, a cut record reads as complete, or a withheld statement reaches a remote caller.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replayPurgesCli } from '../src/commands/beliefs-replay-purges.ts';
import { appendPurgeCommitted, appendPurgeIntent, PURGE_LAST_FILE, PURGE_MIRROR_FILE, purgeLinesFromDatabase, purgeReplayExitCode, purgeReplayNotes, readPurgeRecord, replayPurges, type PurgeMirrorLine } from '../src/core/belief/purge-mirror.ts';
import { openCli } from '../src/commands/beliefs-hidden.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { tightenDatabaseFactVisibility, tightenFencedFactVisibility } from '../src/core/engine-sql/repair-applies.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openCopyableBrain, type CopyableBrain } from './helpers/copyable-brain.ts';
import { asRestored } from './helpers/purge-restored.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

type Outcome = Record<string, any>;
const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-proof-'));
const env = { GBRAIN_HOME: join(root, 'home'), OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
const recordFile = join(root, 'home', '.gbrain', PURGE_MIRROR_FILE), markerFile = join(root, 'home', '.gbrain', PURGE_LAST_FILE);

const call = (engine: BrainEngine, name: string, params: Record<string, unknown>) => operations.find(o => o.name === name)!.handler({
  engine, config: {}, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} },
} as unknown as OperationContext, params) as Promise<Outcome>;
const page = (slug: string, body = 'Body.') => `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\n${body}\n`;
const put = (engine: BrainEngine, slug: string, content = page(slug)) => importFromContent(engine, slug, content, { noEmbed: true });
async function remember(engine: BrainEngine, fact: string, entity: string): Promise<number> {
  const saved = await call(engine, 'remember', { entity, fact, provenance: 'test', visibility: 'world', request_id: randomUUID() });
  return Number(saved.fact_id ?? saved.id);
}
const factIds = async (engine: BrainEngine, fact: string) => (await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 ORDER BY id', [fact])).map(r => Number(r.id));
const slugsWith = async (engine: BrainEngine, word: string) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE compiled_truth LIKE $1 ORDER BY 1', [`%${word}%`])).map(r => r.slug);
async function published(engine: BrainEngine): Promise<void> {
  startPersistenceConsumer(engine, {} as never);
  for (const until = Date.now() + 20_000; Date.now() < until; await Bun.sleep(50)) if (!(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind='withdrawal-mirror' AND state<>'committed'")).length) return;
  throw new Error('withdrawal mirrors did not publish');
}
async function purge(engine: BrainEngine, id: number): Promise<Outcome> {
  await published(engine);
  const dry = await call(engine, 'purge_fact', { id, dry_run: true });
  return call(engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
}
async function purgePage(engine: BrainEngine, slug: string): Promise<Outcome> {
  const { revision } = await call(engine, 'get_page', { slug });
  return call(engine, 'delete_page', { slug, purge: true, expected_revision: revision, request_id: randomUUID() });
}
/** The purge's own lines, from the database it ran in and from the record file. */
async function linesOf(engine: BrainEngine, done: Outcome): Promise<Record<'database' | 'file', PurgeMirrorLine[]>> {
  const [{ id }] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id=$1::uuid', [done.request_id]) as [{ id: string }];
  return { database: (await purgeLinesFromDatabase(engine)).filter(l => l.request === id), file: readPurgeRecord(recordFile).lines.filter(l => l.request === id) };
}
const report = (replay: Awaited<ReturnType<typeof replayPurges>>) => ({ state: replay.state, exit: purgeReplayExitCode(replay) });

afterAll(() => rmSync(root, { recursive: true, force: true }));

test('a purge recorded twice, by a retry after a rollback, does not cover up the one recorded between', () => {
  const home = join(root, 'retried'), line = (request: string) => ({ request, request_id: `${request}-id`, source_id: 'default', source_incarnation: 'one', scope: 'page' as const, purge_events: false });
  const path = join(home, PURGE_MIRROR_FILE);
  appendPurgeIntent(line('first') as never, home);
  appendPurgeIntent(line('second') as never, home);
  appendPurgeCommitted('second', home);
  appendPurgeIntent(line('first') as never, home);
  appendPurgeCommitted('first', home);
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n'), recordOf = (kept: string[]) => { writeFileSync(path, `${kept.join('\n')}\n`); const { gap, lost, damaged } = readPurgeRecord(path); return { missing: !!gap || lost.length > 0 || damaged.length > 0 }; };
  expect(recordOf(lines)).toEqual({ missing: false });
  for (const kept of [lines.slice(0, 1), [lines[0]!, ...lines.slice(3)], [lines[0]!, ...lines.slice(2)], lines.slice(3)]) expect({ kept: kept.length, ...recordOf(kept) }).toEqual({ kept: kept.length, missing: true });
});

for (const kind of testBackends()) {
  describe(`what a replay can prove (${kind})`, () => {
    let brain: CopyableBrain;
    const run = (name: string, fn: () => Promise<void>, timeout = 240_000) => test(name, () => withEnv(env, fn), timeout);
    /** Two backups as the brain is now, for the two places a replay reads its purges from. */
    const backups = async () => { await published(brain.engine); const at = new Date().toISOString(); return { at, database: await brain.copy(), file: await brain.copy() }; };
    beforeAll(() => withEnv(env, async () => {
      brain = await openCopyableBrain(kind, root);
      await registerLocalWriter(brain.engine, 'cli');
      for (const slug of ['people/alice-example', 'people/bob-example']) await put(brain.engine, slug);
    }), 180_000);
    afterAll(() => withEnv(env, () => brain?.close()), 120_000);

    run('names swapped after the purge: the other person\'s identical fact stays, with its entry', async () => {
      const fact = 'Acme Example signed the SWAPLEASE.', { engine } = brain, [carol, dan] = ['people/carol-example', 'people/dan-example'] as const;
      for (const slug of [carol, dan]) await put(engine, slug);
      const gone = await remember(engine, fact, carol), kept = await remember(engine, fact, dan);
      await engine.addTimelineEntriesBatch([gone, kept].map((id, i) => ({ slug: 'people/bob-example', date: '2026-12-22', source: 'event_fact', summary: `${i ? 'Kept' : 'Purged'} SWAPENTRY`, detail: `fact_id=${id}`, source_id: 'default' })));
      const { at, ...restored } = await backups(), live = brain.engine, done = await purge(live, gone);
      await live.updateSlug(carol, 'people/carol-moved', { sourceId: 'default' });
      // Dan's copy made private is no longer the statement the tombstone names, so the old name of the purged one is free for him.
      const [{ row_num }] = await live.executeRaw<{ row_num: number | null }>('SELECT row_num FROM facts WHERE id=$1', [kept]) as [{ row_num: number | null }];
      await live.transaction(tx => withCoordinatedWrite(tx, ['default'], () => row_num === null ? tightenDatabaseFactVisibility(tx.executeRaw.bind(tx), 'default', [kept]) : tightenFencedFactVisibility(tx.executeRaw.bind(tx), 'default', kept, Number(row_num)), TEST_WRITE_ATTRIBUTION));
      await live.updateSlug(dan, carol, { sourceId: 'default' });
      const lines = await linesOf(live, done);
      for (const from of ['database', 'file'] as const) {
        const replay = await replayPurges(restored[from], { lines: lines[from], archivedAt: at, apply: true });
        const entries = (await restored[from].executeRaw<{ summary: string }>("SELECT summary FROM timeline_entries WHERE summary LIKE '%SWAPENTRY'")).map(r => r.summary);
        expect({ from, facts: await factIds(restored[from], fact), entries, ...report(replay) }).toEqual({ from, facts: [kept], entries: ['Kept SWAPENTRY'], state: 'complete', exit: 0 });
      }
    });

    run('a name another person has got since: nothing of the first person is deleted, and the replay says it did not find the fact', async () => {
      const slug = 'people/erin-example', fact = 'Acme Example rented the REUSEPIER.', { engine } = brain;
      await put(engine, slug);
      const { at, ...restored } = await backups(), live = brain.engine;
      await live.updateSlug(slug, 'people/erin-moved', { sourceId: 'default' });
      await live.executeRaw('DELETE FROM slug_aliases WHERE alias_slug=$1', [slug]);
      await put(live, slug, page(slug, 'Another person.'));
      const lines = await linesOf(live, await purge(live, await remember(live, fact, slug)));
      for (const from of ['database', 'file'] as const) {
        // The first person says the same in the restored brain.
        const theirs = await remember(restored[from], fact, slug), replay = await replayPurges(restored[from], { lines: lines[from], archivedAt: at, apply: true });
        expect({ from, facts: await factIds(restored[from], fact), ...report(replay) }).toEqual({ from, facts: [theirs], state: 'partial', exit: 19 });
      }
    });

    run('a purged page and another one with the same text: only the recorded one goes, also when its name had been the other one\'s', async () => {
      const { engine } = brain, body = '---\ntype: note\ntitle: Same\n---\n# Same\n\nTWINTEXT words.\n';
      for (const slug of ['notes/twin-a', 'notes/twin-b']) await put(engine, slug, body);
      const { at, ...restored } = await backups(), live = brain.engine;
      await live.updateSlug('notes/twin-a', 'notes/twin-moved', { sourceId: 'default' });
      await live.executeRaw("DELETE FROM slug_aliases WHERE alias_slug='notes/twin-a'");
      await live.updateSlug('notes/twin-b', 'notes/twin-a', { sourceId: 'default' });
      const lines = await linesOf(live, await purgePage(live, 'notes/twin-a'));
      for (const from of ['database', 'file'] as const) {
        const replay = await replayPurges(restored[from], { lines: lines[from], archivedAt: at, apply: true });
        expect({ from, left: await slugsWith(restored[from], 'TWINTEXT'), ...report(replay) }).toEqual({ from, left: ['notes/twin-a'], state: 'complete', exit: 0 });
      }
    });

    run('a record cut at any line or inside one is never whole, and only the owner at a terminal can vouch for one without its count', async () => {
      const { engine } = brain, facts = ['Acme Example stored the CUTONE.', 'Acme Example stored the CUTTWO.'], slug = 'notes/cut-page';
      await put(engine, slug, page(slug, 'CUTPAGE words.'));
      const ids = [await remember(engine, facts[0]!, 'people/alice-example'), await remember(engine, facts[1]!, 'people/alice-example')];
      const { at, database: restored, file: owned } = await backups(), live = brain.engine;
      // The record of a brain that made just these purges.
      for (const path of [recordFile, markerFile]) rmSync(path, { force: true });
      await live.executeRaw("DELETE FROM config WHERE key LIKE 'purge_replay%'");
      const before = new Set((await purgeLinesFromDatabase(restored)).map(l => l.request));
      await purge(live, ids[0]!);
      const older = readFileSync(markerFile, 'utf8');
      await purgePage(live, slug);
      await purge(live, ids[1]!);
      const whole = readFileSync(recordFile, 'utf8').trimEnd().split('\n').filter(l => !before.has((JSON.parse(l) as PurgeMirrorLine).request)), text = `${whole.join('\n')}\n`, marker = readFileSync(markerFile, 'utf8');
      expect(whole).toHaveLength(6);
      const replayOf = async (record: string | null, count: string | null, apply = false, on = restored) => {
        const home = join(root, `record-${randomUUID()}`), path = join(home, PURGE_MIRROR_FILE);
        mkdirSync(home);
        writeFileSync(join(home, 'config.json'), '{}');
        if (record !== null) writeFileSync(path, record);
        if (count !== null) writeFileSync(join(home, PURGE_LAST_FILE), count);
        const read = readPurgeRecord(path);
        return { path, replay: await replayPurges(on, { lines: read.lines, record: read, archivedAt: at, apply, confirmed: count !== null }) };
      };
      const uncut = (await replayOf(text, marker)).replay;
      expect(report(uncut)).toEqual({ state: 'complete', exit: 0 });
      expect(purgeReplayNotes(uncut).join('\n')).toContain("purges after that date can't be known from this backup");
      const cuts: Array<[string, string]> = [];
      let start = 0;
      for (const [n, line] of whole.entries()) {
        cuts.push([`before line ${n + 1}`, text.slice(0, start)]);
        for (const [where, length] of [['in its kind', 12], ['in its request', line.indexOf('"request":"') + 20], ['after its request', line.indexOf('"request":"') + 49], ['at its end', line.length - 12]] as const) cuts.push([`line ${n + 1} ${where}`, text.slice(0, start + length)]);
        start += line.length + 1;
      }
      for (const [name, record] of cuts) for (const count of [marker, null]) {
        if (!record && !count) continue;
        // Only the last line's own purge is open there: the count shows that nothing else is missing.
        const unended = name === 'before line 6' && !!count, { replay } = await replayOf(record, count), notes = purgeReplayNotes(replay).join('\n');
        expect({ name, counted: !!count, ...report(replay), said: /is incomplete/.test(notes), complete: /replay is complete/.test(notes) }).toEqual({ name, counted: !!count, state: unended ? 'unverified' : 'incomplete', exit: 19, said: !unended, complete: false });
      }
      for (const [name, count] of [['no count', null], ['a count of other purges', marker.replace(/"digest":"[0-9a-f]{8}/, '"digest":"00000000')]] as const) expect({ name, ...report((await replayOf(text, count)).replay) }).toEqual({ name, state: 'incomplete', exit: 19 });
      // A digit changed on disk can leave a line that reads well and names another brain, person or fact.
      for (const [n, field] of [[0, 'source_incarnation'], [4, 'fact_hash'], [4, 'source_incarnation']] as const) {
        const at = whole[n]!.indexOf(`"${field}":"`) + field.length + 4, changed = [...whole];
        changed[n] = `${whole[n]!.slice(0, at)}${whole[n]![at] === '0' ? '1' : '0'}${whole[n]!.slice(at + 1)}`;
        expect({ n, field, ...report((await replayOf(`${changed.join('\n')}\n`, marker)).replay) }).toEqual({ n, field, state: 'incomplete', exit: 19 });
      }
      // Lines added after the count was last written are no gap.
      expect(report((await replayOf(text, older)).replay)).toEqual({ state: 'complete', exit: 0 });

      const { path } = await replayOf(text, null), args = ['--archived-at', at, '--purge-mirror', path, '--apply'];
      const asked: string[] = [], owner = (words: string[]) => ({ interactive: () => true, ask: async (prompt: string) => { asked.push(prompt); return words.shift() ?? ''; } });
      const agent = await replayPurgesCli(owned, args, { interactive: () => false });
      expect({ exit: agent.exitCode, state: agent.value.state, facts: [...await factIds(owned, facts[0]!), ...await factIds(owned, facts[1]!)], pages: await slugsWith(owned, 'CUTPAGE') }).toEqual({ exit: 19, state: 'incomplete', facts: [], pages: [] });
      expect((await replayPurgesCli(owned, args, owner(['yes', 'yes']))).exitCode).toBe(19);
      const confirmed = await replayPurgesCli(owned, args, owner(['no later purge']));
      expect({ exit: confirmed.exitCode, confirmed: confirmed.value.record_confirmed, stored: !!await owned.readStoredConfigValue('purge_replay.record_confirmed'), closed: (confirmed.value.closed_sources ?? []).length > 0 }).toEqual({ exit: 19, confirmed: true, stored: true, closed: true });
      expect(asked[0]).toContain('Type "no later purge"');
      // That word opens nothing the runs before it closed; once the owner opened that, a run with the owner's word closes nothing.
      await openCli(owned, undefined, { interactive: () => true, print: () => {}, ask: async () => 'open' });
      const after = await replayPurgesCli(owned, args, owner(['no later purge']));
      expect({ exit: after.exitCode, state: after.value.state, closed: after.value.closed_sources }).toEqual({ exit: 0, state: 'none', closed: undefined });
      // A cut line is not something the owner can vouch for.
      const cut = (await replayOf(text.slice(0, -12), null)).path;
      expect((await replayPurgesCli(owned, ['--archived-at', at, '--purge-mirror', cut, '--apply'], owner(['no later purge']))).exitCode).toBe(19);
    }, 600_000);

    run('a record line that names another fact since a digit on disk changed deletes nothing', async () => {
      const { engine } = brain, fact = 'Acme Example leased the FLIPYARD.', kept = await remember(engine, fact, 'people/bob-example');
      const { at, database: restored } = await backups(), live = brain.engine, gone = await remember(live, fact, 'people/alice-example');
      const { request } = (await linesOf(live, await purge(live, gone))).file[0]!, home = join(root, `record-${randomUUID()}`), path = join(home, PURGE_MIRROR_FILE);
      const own = readFileSync(recordFile, 'utf8').split('\n').filter(l => l.includes(request)).join('\n'), changed = own.replace(`"fact_ids":[${gone}]`, `"fact_ids":[${kept}]`);
      expect(changed).not.toBe(own);
      mkdirSync(home);
      writeFileSync(join(home, 'config.json'), '{}');
      writeFileSync(path, `${changed}\n`);
      const read = readPurgeRecord(path), replay = await replayPurges(restored, { lines: read.lines, record: read, archivedAt: at, apply: true });
      expect({ facts: await factIds(restored, fact), damaged: read.damaged.map(d => d.request), ...report(replay) }).toEqual({ facts: [kept], damaged: [request], state: 'incomplete', exit: 19 });
    });

    run('a purge command for a fact on no page deletes no other fact that has its number in a restored brain', async () => {
      const { database: restored } = await backups(), live = brain.engine, words = { old: 'Acme Example sold the NUMBERVAN.', other: 'Acme Example bought the NUMBERBARGE.' };
      const add = (on: BrainEngine, fact: string) => on.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw<{ id: number }>("INSERT INTO facts(id,source_id,entity_slug,fact,kind,visibility,source) VALUES(900001,'default','people/alice-example',$1,'fact','world','test') RETURNING id::int AS id", [fact]), TEST_WRITE_ATTRIBUTION));
      await registerLocalWriter(restored, 'cli');
      const [{ id }] = await add(live, words.old) as [{ id: number }];
      await add(restored, words.other);
      const seen = await call(live, 'purge_fact', { id, dry_run: true }), there = await call(restored, 'purge_fact', { id, dry_run: true });
      await expect(asRestored(root, restored, () => call(restored, 'purge_fact', { id, confirm: there.confirm_token, expected_revision: seen.expected_revision, request_id: randomUUID() }))).rejects.toMatchObject({ code: 'revision_conflict' });
      expect(await factIds(restored, words.other)).toEqual([id]);
    });

    run('a withheld fact on no page and a withheld take reach no other caller, and the printed commands delete them', async () => {
      const { engine } = brain, fact = 'Acme Example parked the LOOSEVAN.', take = 'Acme Example hid the TAKECRATE.', slug = 'people/alice-example';
      const other = await remember(engine, take, slug), [{ id }] = await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw<{ id: number }>("INSERT INTO facts(source_id,entity_slug,fact,kind,visibility,source) VALUES('default',$1,$2,'fact','world','test') RETURNING id::int AS id", [slug, fact]), TEST_WRITE_ATTRIBUTION)) as [{ id: number }];
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("INSERT INTO takes(page_id,row_num,claim,kind,holder) SELECT id,41,$1,'fact','brain' FROM pages WHERE slug=$2", [take, slug]), TEST_WRITE_ATTRIBUTION));
      expect(await engine.executeRaw('SELECT 1 FROM facts WHERE id=$1 AND source_markdown_slug IS NULL', [id])).toHaveLength(1);
      const { at, database: restored } = await backups(), live = brain.engine;
      await registerLocalWriter(restored, 'cli');
      const lines = [...(await linesOf(live, await purge(live, id))).database, ...(await linesOf(live, await purge(live, other))).database].filter(l => l.kind === 'intent');
      const replay = await replayPurges(restored, { lines, archivedAt: at, apply: true });
      expect({ ...report(replay), withheld: replay.replays.flatMap(r => r.withheld ?? []).sort((a, b) => a - b), takes: replay.replays.flatMap(r => (r.withheld_takes ?? []).map(({ slug, row }) => ({ slug, row }))) }).toEqual({ state: 'unverified', exit: 19, withheld: [id, other].sort((a, b) => a - b), takes: [{ slug, row: 41 }] });
      const reads: Array<[string, Record<string, unknown>]> = [['recall', { query: 'LOOSEVAN TAKECRATE', include_expired: true }], ['recall', { entity: slug, include_expired: true, limit: 50 }], ['entity', { slug }], ['entity', { entity: slug }], ['entity_timeline', { slug }], ['search', { query: 'LOOSEVAN' }], ['query', { query: 'TAKECRATE' }], ['get_page', { slug }], ['takes_list', { slug }], ['takes_list', { page_slug: slug }], ['takes_search', { query: 'TAKECRATE' }], ['find_conflicts', { slug }]];
      for (const who of [{}, { auth: { token: 'x', clientId: 'owner', clientName: 'owner', principal: { kind: 'legacy_token', id: 'owner' }, member: null, readsUnscoped: true, scopes: ['read', 'write', 'admin'], sourceId: 'default', allowedSources: ['default'] } }]) for (const [name, params] of reads) {
        if (!operations.some(o => o.name === name)) continue;
        const answer = await dispatchToolCall(restored, name, params, { remote: true, sourceId: 'default', ...who } as never).catch(error => ({ content: [{ text: String(error) }] }));
        expect({ name, who: Object.keys(who), shows: /LOOSEVAN|TAKECRATE|\bpurg/i.test(JSON.stringify(answer.content).replaceAll('LOOSEVAN TAKECRATE', '').replace(/"query\\?":\\?"[^"\\]*/g, '')) ? JSON.stringify(answer.content).slice(0, 600) : '' }).toEqual({ name, who: Object.keys(who), shows: '' });
      }
      const notes = purgeReplayNotes(replay).join('\n');
      for (const gone of [id, other]) { expect(notes).toContain(`gbrain forget ${gone} --purge --dry-run`); await asRestored(root, restored, () => purge(restored, gone)); }
      if ((await restored.executeRaw('SELECT 1 FROM takes WHERE claim=$1', [take])).length) {
        expect(notes).toContain('for the take, the command gbrain beliefs hidden prints');
        await call(restored, 'takes_remove', { slug, row_num: 41 });
      }
      expect({ facts: [...await factIds(restored, fact), ...await factIds(restored, take)], takes: (await restored.executeRaw('SELECT 1 FROM takes WHERE claim=$1', [take])).length }).toEqual({ facts: [], takes: 0 });
      expect(report(await replayPurges(restored, { lines, archivedAt: at, apply: true })).exit).toBe(19);
      await openCli(restored, undefined, { interactive: () => true, print: () => {}, ask: async () => 'open' });
      // Both purges are settled, so nothing is left to replay.
      expect(report(await replayPurges(restored, { lines, archivedAt: at, apply: true }))).toEqual({ state: 'none', exit: 0 });
      expect(JSON.stringify((await dispatchToolCall(restored, 'get_page', { slug }, { remote: true, sourceId: 'default' })).content)).toContain('Body.');
    });

    // An earlier version moved the fact from the short page to its full one and left the record of where it came from behind.
    run('the purge of a page a redirect emptied: the fact it moved stays on its page, also in a source that is closed already', async () => {
      const { engine } = brain, stub = 'movedstub', home = 'people/movedstub-example', fact = 'Acme Example keeps the MOVEDLEDGER.';
      const table = `## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|${'---|'.repeat(10)}\n| 1 | ${fact} | fact | 1.0 | world | medium | 2025-03-14 |  | manual |  |\n<!--- gbrain:facts:end -->`;
      await put(engine, stub);
      await put(engine, home, page(home, table));
      const idOf = async (slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [slug]))[0]!.id);
      const [{ id }] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts (source_id,entity_slug,fact,source_markdown_slug,row_num,confidence,visibility,source) VALUES ('default',$1,$2,$1,1,1,'world','manual') RETURNING id`, [home, fact]) as [{ id: number }];
      await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table,derived_id,input_table,input_id,source_id) VALUES ('facts',$1::text,'pages',$2::text,'default')`, [id, await idOf(stub)]);
      await engine.executeRaw(`INSERT INTO slug_aliases (source_id,alias_slug,canonical_slug,notes) VALUES ('default',$1,$2,'rename')`, [stub, home]);
      await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE slug=$1', [stub]);
      const { at, ...restored } = await backups(), older = await brain.copy(), live = brain.engine;
      const { revision } = await call(live, 'get_page', { slug: stub, include_deleted: true });
      const lines = await linesOf(live, await call(live, 'delete_page', { slug: stub, purge: true, expected_revision: revision, request_id: randomUUID() }));
      const kept = async (of: BrainEngine) => ({ pages: await slugsWith(of, 'MOVEDLEDGER'), stub: (await of.executeRaw('SELECT 1 FROM pages WHERE slug=$1', [stub])).length,
        fact: await of.executeRaw('SELECT row_num, expired_at IS NULL AS live FROM facts WHERE id=$1', [id]), purges: (await of.executeRaw('SELECT 1 FROM fact_purges WHERE fact_hash=gbrain_fact_fingerprint($1)', [fact])).length });
      const whole = { pages: [home], stub: 0, fact: [{ row_num: 1, live: true }], purges: 0 };
      expect(await kept(live)).toEqual(whole);
      await restored.file.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.open_closed_source','on',true)");
        await tx.executeRaw(`INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT DO NOTHING`);
        await tx.executeRaw(`INSERT INTO access_pending_coverage (source_id,prefix,reason,detail) VALUES ('default','','invalid','{"purge_replay":{"earlier":{"at":"2026-01-01","purges":{}}}}'::jsonb)`);
      });
      for (const from of ['database', 'file'] as const) {
        const replay = await replayPurges(restored[from], { lines: lines[from], archivedAt: at, apply: true });
        expect({ from, ...await kept(restored[from]), outcomes: replay.replays.map(r => r.outcome) }).toEqual({ from, ...whole, outcomes: ['complete'] });
      }
      // A backup from before the database could tell such facts apart: they stay, and the replay does not call itself complete.
      await older.executeRaw('ALTER FUNCTION gbrain_owner_only_marks_denied(text) RENAME TO not_there_yet');
      const replay = await replayPurges(older, { lines: lines.file, archivedAt: at, apply: true });
      expect({ ...await kept(older), ...report(replay) }).toEqual({ ...whole, state: 'partial', exit: 19 });
    });

    run('a preview does not name a page whose name spells the fact', async () => {
      const { engine } = brain, id = await remember(engine, 'Acme Example chose vendor ten.', 'people/alice-example'), slug = 'notes/acme-example-chose-vendor-ten';
      await put(engine, slug);
      await engine.addTimelineEntriesBatch([{ slug, date: '2026-12-22', source: 'event_fact', summary: 'Vendor NAMEDENTRY', detail: `fact_id=${id}`, source_id: 'default' }]);
      await published(engine);
      const dry = await call(engine, 'purge_fact', { id, dry_run: true });
      expect(dry.stores.map((s: Outcome) => s.store)).toContain('mirrored_timeline_entries');
      expect(JSON.stringify([dry.stores, dry.places, dry.message, dry.next])).not.toContain('chose-vendor-ten');
    });
  });
}
