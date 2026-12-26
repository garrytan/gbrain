/**
 * A page purge its owner took back with `gbrain pages unpurge` is not applied again to a backup from before it.
 *
 * 1. Protects: the page and its facts stay in the restored brain, however the purge is replayed: `gbrain backup restore`, or
 *    `gbrain beliefs replay-purges` from the purge record or the original database. A purge that was not taken back, or that was made
 *    again on the same text, still deletes the page. What was private stays private. A purge an earlier version took back without
 *    noting it counts as taken back once `gbrain pages unpurge` runs again.
 * 2. Fails when: a taken-back purge deletes a page, a standing one leaves it, or a remote caller can read the private page.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt); the backup file on PGLite.
 */
import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { replayPurgesCli } from '../src/commands/beliefs-replay-purges.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { readMirrorForRestore } from '../src/core/backup/rust-snapshot.ts';
import { appendPurgeCommitted, appendPurgeIntent, appendPurgeTakenBack, purgeLinesFromDatabase, purgeMirrorPath, readPurgeRecord, replayPurges } from '../src/core/belief/purge-mirror.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { openFileBeliefBrain, withFileBeliefBrain } from './helpers/belief-ledger.ts';
import { openCopyableBrain } from './helpers/copyable-brain.ts';
import { withoutOriginal } from './helpers/purge-restored.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Outcome = Record<string, any>;
const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-taken-back-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const call = (engine: BrainEngine, name: string, params: Record<string, unknown>, remote = false) => operations.find(o => o.name === name)!.handler({
  engine, config: {}, sourceId: 'default', remote, dryRun: false, logger: { info() {}, warn() {}, error() {} },
} as unknown as OperationContext, params) as Promise<Outcome>;
const PLAN = 'notes/plan', TEXT = 'The harbour plan.';
const put = (engine: BrainEngine, slug = PLAN, body = TEXT, extra = '') => importFromContent(engine, slug, `---\ntype: note\ntitle: ${slug}\n${extra}---\n${body}\n`, { noEmbed: true, sourceId: 'default' });
const purge = async (engine: BrainEngine, slug = PLAN) => call(engine, 'delete_page', { slug, purge: true, expected_revision: (await call(engine, 'get_page', { slug })).revision, request_id: randomUUID() });
const takeBack = (engine: BrainEngine, slug = PLAN) => call(engine, 'unpurge_page', { slug });
const pages = async (engine: BrainEngine) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug')).map(r => r.slug);
const facts = async (engine: BrainEngine) => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY id')).map(r => r.fact);

const WAYS = {
  'the purge record': async (_first: BrainEngine, restored: BrainEngine, archivedAt: string) => (await replayPurgesCli(restored, ['--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply'])).value,
  'the original database': async (first: BrainEngine, restored: BrainEngine, archivedAt: string) => replayPurges(restored, { lines: await purgeLinesFromDatabase(first), archivedAt, apply: true }),
} as const;

for (const kind of testBackends()) {
  /** A brain and its backup; `after` goes on in the first one, then every purge it knows is replayed in the backup. */
  const restored = (name: string, before: (engine: BrainEngine) => Promise<unknown>, after: (engine: BrainEngine) => Promise<unknown>, check: (engine: BrainEngine, replay: Outcome) => Promise<void>, ways = Object.keys(WAYS) as Array<keyof typeof WAYS>) => {
    for (const way of ways) test(`${kind}, by ${way}: ${name}`, () => withEnv({ GBRAIN_HOME: join(root, randomUUID()), GBRAIN_CONSENT: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, async () => {
      const brain = await openCopyableBrain(kind, root);
      try {
        await registerLocalWriter(brain.engine, 'cli');
        await before(brain.engine);
        const archivedAt = new Date().toISOString(), second = await brain.copy();
        await after(brain.engine);
        const replay = await WAYS[way](brain.engine, second, archivedAt);
        await check(second, replay as Outcome);
      } finally { await brain.close(); }
    }), 240_000);
  };
  const FACT = 'The harbour plan is due in May.';
  const withFact = async (engine: BrainEngine) => { await put(engine); await call(engine, 'remember', { entity: PLAN, fact: FACT, provenance: 'test', visibility: 'world', request_id: randomUUID() }); };

  restored('a purge that was taken back leaves the page and its fact', withFact, async e => { await purge(e); await takeBack(e); }, async (e, replay) => {
    expect({ pages: await pages(e), facts: await facts(e), replays: replay.replays, closed: replay.closed_sources }).toEqual({ pages: [PLAN], facts: [FACT], replays: [], closed: undefined });
  });

  restored('a purge that stands deletes the page and its fact, also after another one was taken back', async e => { await withFact(e); await put(e, 'notes/other', 'Another note.'); },
    async e => { await purge(e, 'notes/other'); await takeBack(e, 'notes/other'); await purge(e); }, async e => {
      expect({ pages: await pages(e), facts: await facts(e) }).toEqual({ pages: ['notes/other'], facts: [] });
    });

  restored('a purge that was taken back and made again on the same text deletes the page', withFact,
    async e => { await purge(e); await takeBack(e); await put(e); await purge(e); }, async e => {
      expect({ pages: await pages(e), facts: await facts(e) }).toEqual({ pages: [], facts: [] });
    }, ['the purge record']);

  restored('after a purge was taken back, the purge of a new page of that name with other text leaves the old one', put,
    async e => { await purge(e); await takeBack(e); await put(e, PLAN, 'A new plan for the station.'); await purge(e); }, async e => {
      expect(await pages(e)).toEqual([PLAN]);
    });

  restored('a private page whose purge was taken back stays private', e => put(e, PLAN, TEXT, 'visibility: private\n'), async e => { await purge(e); await takeBack(e); }, async e => {
    expect(await pages(e)).toEqual([PLAN]);
    expect(JSON.stringify(await call(e, 'get_page', { slug: PLAN }))).toContain('harbour');
    const remote = [await call(e, 'get_page', { slug: PLAN }, true).catch(error => ({ refused: error.code })), await call(e, 'search', { query: 'harbour' }, true), await call(e, 'list_pages', {}, true)];
    expect(JSON.stringify(remote)).not.toMatch(/harbour|notes\/plan/);
  }, ['the purge record']);

  restored('one that an earlier version took back without noting it counts once it is taken back again', put, async e => {
    await purge(e);
    const noted = readFileSync(purgeMirrorPath(), 'utf8');
    await takeBack(e);
    writeFileSync(purgeMirrorPath(), noted);
    expect((await takeBack(e)).next).toContain('A restore from an older backup no longer deletes it');
  }, async e => { expect(await pages(e)).toEqual([PLAN]); }, ['the purge record']);

  restored('a record that cannot be written is reported, with the command that repairs it', put, async e => {
    await purge(e);
    const path = purgeMirrorPath(), noted = readFileSync(path, 'utf8');
    rmSync(path); mkdirSync(path);
    expect((await takeBack(e)).next).toContain('Make it writable and run this command again');
    rmSync(path, { recursive: true }); writeFileSync(path, noted);
    await takeBack(e);
  }, async e => { expect(await pages(e)).toEqual([PLAN]); }, ['the purge record']);
}

test('pglite: gbrain backup restore leaves a page whose purge was taken back, with and without the original database', async () => {
  const SOURCE = 'notes';
  const out: unknown[] = [];
  await withFileBeliefBrain(SOURCE, async fb => {
    await fb.open(async b => { await b.put(PLAN, `---\ntype: note\ntitle: Plan\n---\n${TEXT}\n`); await b.put('notes/gone', '---\ntype: note\ntitle: Gone\n---\nAnother text.\n'); });
    const archive = join(fb.home, 'a.gbrain-backup');
    await createPgliteBackup({ root: fb.home, output: archive });
    await fb.open(async b => {
      for (const slug of [PLAN, 'notes/gone']) await operations.find(o => o.name === 'delete_page')!.handler(b.ctx, { slug, purge: true, expected_revision: (await operations.find(o => o.name === 'get_page')!.handler(b.ctx, { slug }) as Outcome).revision, request_id: randomUUID() });
      await operations.find(o => o.name === 'unpurge_page')!.handler(b.ctx, { slug: PLAN, source_id: SOURCE });
    });
    const restore = async (name: string) => {
      const { purge_replay: replay } = await restorePgliteBackup({ archive, into: join(fb.home, name) });
      const { brain, close } = await openFileBeliefBrain(join(fb.home, name, '.gbrain', 'brain.pglite'), SOURCE, join(fb.home, 'content'));
      try { out.push({ name, pages: await pages(brain.engine), state: replay.state, record: replay.record, closed: replay.closed_sources }); } finally { await close(); }
    };
    await restore('with');
    await withoutOriginal(fb.home, () => restore('without'));
  });
  expect(out).toEqual(['with', 'without'].map(name => ({ name, pages: [PLAN], state: 'complete', record: undefined, closed: undefined })));
}, 300_000);

test('pglite: a record that lost a purge stays incomplete beside an older copy of the original database, also when its other purges were taken back', async () => {
  const SOURCE = 'notes', GONE = 'notes/gone', LAST = 'notes/last';
  let out: unknown;
  await withFileBeliefBrain(SOURCE, async fb => {
    await fb.open(async b => { for (const slug of [PLAN, GONE, LAST]) await b.put(slug, `---\ntype: note\ntitle: ${slug}\n---\nText of ${slug}.\n`); });
    const archive = join(fb.home, 'a.gbrain-backup'), database = join(fb.home, '.gbrain', 'brain.pglite'), older = join(fb.home, 'older.pglite');
    await createPgliteBackup({ root: fb.home, output: archive });
    cpSync(database, older, { recursive: true });
    await fb.open(async b => {
      const op = (name: string, params: Record<string, unknown>) => operations.find(o => o.name === name)!.handler(b.ctx, params) as Promise<Outcome>;
      for (const slug of [PLAN, GONE, LAST]) {
        await op('delete_page', { slug, purge: true, expected_revision: (await op('get_page', { slug })).revision, request_id: randomUUID() });
        if (slug !== GONE) await op('unpurge_page', { slug, source_id: SOURCE });
      }
    });
    const path = join(fb.home, '.gbrain', 'purge-events.jsonl'), lines = readFileSync(path, 'utf8').trimEnd().split('\n'), lost = lines.map(l => JSON.parse(l)).find(l => l.slug === GONE).request;
    writeFileSync(path, `${lines.filter(l => !l.includes(lost)).join('\n')}\n`);
    rmSync(database, { recursive: true });
    cpSync(older, database, { recursive: true });
    const { purge_replay: replay } = await restorePgliteBackup({ archive, into: join(fb.home, 'restored') });
    out = { record: replay.record?.state, gap: replay.record?.gap, closed: replay.closed_sources?.includes(SOURCE) };
  });
  expect(out).toEqual({ record: 'incomplete', gap: true, closed: true });
}, 300_000);

test('a taken-back purge: the marker still counts it, a Rust restore no longer refuses over it', async () => {
  const home = mkdtempSync(join(root, 'record-')), path = purgeMirrorPath(home);
  await withEnv({ GBRAIN_HOME: dirname(home) }, async () => {
    const intent = (request: string) => appendPurgeIntent({ request, request_id: request, source_id: 'default', source_incarnation: randomUUID(), scope: 'page', purge_epoch: 1, slug: PLAN, content_hashes: [request], facts: [], takes: [], lifetimes: [] }, home);
    const back = randomUUID(), stands = randomUUID();
    intent(back);
    appendPurgeCommitted(back, home);
    appendPurgeTakenBack(back, home);
    intent(stands);
    appendPurgeCommitted(stands, home);
    const record = readPurgeRecord(path);
    expect({ lines: record.lines.map(l => l.request), taken_back: record.taken_back, lost: record.lost, gap: record.gap, damaged: record.damaged }).toEqual({ lines: [stands, stands], taken_back: [back], lost: [], gap: undefined, damaged: [] });
    const mirror = readMirrorForRestore(path);
    expect(mirror.state === 'ok' && mirror.lines.map(l => l.request)).toEqual([stands, stands]);
  });
});
