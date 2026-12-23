/**
 * A replayed purge removes the page or fact that was purged, found by its identity. Another one that holds the same text
 * stays, and the replay does not call itself complete: on a PGLite restore, and on a Postgres replay from the purge record or
 * the pre-restore database. A Postgres replay from a record put back from an older copy also applies the purges that only the
 * original database knows. A purge the owner withdrew with `gbrain pages unpurge` is not applied again.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import postgres from '#postgres';
import { replayPurgesCli } from '../src/commands/beliefs-replay-purges.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { appendPurgeWithdrawn, PURGE_LAST_FILE, PURGE_MIRROR_FILE, purgeMirrorPath, purgeReplayExitCode, readOriginalPurges, readPurgeRecord, replayPurges, type OriginalPurges } from '../src/core/belief/purge-mirror.ts';
import { checkPurgeMirror } from '../src/commands/doctor/checks/purge-mirror.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { beliefBrain, beliefEngineCase, beliefPage, openFileBeliefBrain, withFileBeliefBrain, type BeliefBrain } from './helpers/belief-ledger.ts';
import { withoutOriginal } from './helpers/purge-restored.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE = 'purge-identity';
const opOf = (name: string) => operations.find(o => o.name === name)!;
const CLAIM = 'Acme has two offices', OTHER = 'Acme sells widgets';
const NOTES = beliefPage({ prose: 'The original meeting notes.', facts: [CLAIM] });
const RENEWED = beliefPage({ prose: 'A page written later under the old name.', facts: [OTHER] });
const withFacts = (facts: string[], visibility = 'world') => beliefPage({ facts: facts.map(claim => ({ claim, visibility })) });

async function purgePage(b: BeliefBrain, slug: string): Promise<void> {
  const page = await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId, includeDeleted: true });
  const result = await opOf('delete_page').handler(b.ctx, { slug, purge: true, expected_revision: page!.revision, request_id: randomUUID() }) as { status: string };
  expect(result.status).toBe('purged');
}

/** Purges the page, takes the purge back, and saves the page again when `content` is given. */
async function purgeAndWithdraw(b: BeliefBrain, slug: string, content?: string): Promise<void> {
  await purgePage(b, slug);
  await opOf('unpurge_page').handler(b.ctx, { slug, source_id: b.sourceId });
  if (content) await b.put(slug, content);
}

/** A copy of the purge record without the marker beside it. */
function recordWithoutMarker(): string {
  const copy = join(dirname(purgeMirrorPath()), 'record-copy', PURGE_MIRROR_FILE);
  mkdirSync(dirname(copy), { recursive: true });
  copyFileSync(purgeMirrorPath(), copy);
  return copy;
}

async function purgeFact(b: BeliefBrain, claim: string, entity: string): Promise<void> {
  const [row] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND entity_slug = $3 AND expired_at IS NULL', [b.sourceId, claim, entity]);
  const dry = await opOf('purge_fact').handler(b.ctx, { id: Number(row!.id), dry_run: true }) as { confirm_token: string; expected_revision: string };
  await opOf('purge_fact').handler(b.ctx, { id: Number(row!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
}

async function renameOriginal(b: BeliefBrain): Promise<void> {
  renameSync(join(b.root, 'notes/original.md'), join(b.root, 'notes/moved.md'));
  await renamePageOntoSlug(b.engine, { sourceId: b.sourceId, oldSlug: 'notes/original', newSlug: 'notes/moved', to: 'notes/moved.md' });
}

/** A fact read from a conversation, with the entity it is linked to (or none yet). */
async function conversationFact(b: BeliefBrain, entity: string | null): Promise<void> {
  await b.put('conversations/chat-example', beliefPage({ type: 'conversation', title: 'Chat', prose: 'Plain talk.' }));
  await b.put('people/alice-example', beliefPage({ type: 'person', title: 'Alice Example', prose: 'A person.' }));
  await b.engine.executeRaw(`INSERT INTO facts(source_id, fact, kind, entity_slug, visibility, source, source_markdown_slug, row_num, notability, confidence)
    VALUES ($1, $2, 'fact', $3, 'world', 'cli:extract-conversation-facts', 'conversations/chat-example', 1, 'medium', 1)`, [b.sourceId, CLAIM, entity]);
}

/** What the restored brain still serves: its pages, and each active fact as `<entity>: <claim>`. */
async function left(engine: BrainEngine, sourceId: string): Promise<{ pages: string[]; facts: string[] }> {
  return {
    pages: (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [sourceId])).map(p => p.slug),
    facts: (await engine.executeRaw<{ slug: string; fact: string }>('SELECT entity_slug AS slug, fact FROM facts WHERE source_id = $1 AND expired_at IS NULL ORDER BY 1, 2', [sourceId])).map(f => `${f.slug}: ${f.fact}`),
  };
}

interface Case {
  name: string; before: (b: BeliefBrain) => Promise<void>; after: (b: BeliefBrain) => Promise<void>;
  /** False for a source without a belief ledger, whose pages have no lifetime. */
  ledger?: false;
  pages: string[]; facts: string[];
  /** A purge the restored brain cannot prove: it holds something that may be the purged one or another, or nothing of it. */
  undecided?: true;
}
const CASES: Case[] = [
  { name: 'a later copy of a page was purged: the original stays',
    before: async b => { await b.put('notes/original', NOTES); },
    after: async b => { await b.put('notes/copy', NOTES); await purgePage(b, 'notes/copy'); },
    pages: ['notes/original'], facts: [`notes/original: ${CLAIM}`], undecided: true },
  { name: 'a later copy was purged in a source without a ledger: the original stays', ledger: false,
    before: async b => { await b.put('notes/original', NOTES); },
    after: async b => { await b.put('notes/copy', NOTES); await purgePage(b, 'notes/copy'); },
    pages: ['notes/original'], facts: [`notes/original: ${CLAIM}`], undecided: true },
  { name: 'the page was edited and purged: it goes',
    before: async b => { await b.put('notes/original', NOTES); },
    after: async b => { await b.put('notes/original', beliefPage({ prose: 'Edited later.', facts: [CLAIM] })); await purgePage(b, 'notes/original'); },
    pages: [], facts: [] },
  { name: 'the page was edited and purged in a source without a ledger: it goes', ledger: false,
    before: async b => { await b.put('notes/original', NOTES); },
    after: async b => { await b.put('notes/original', beliefPage({ prose: 'Edited later.', facts: [CLAIM] })); await purgePage(b, 'notes/original'); },
    pages: [], facts: [] },
  { name: 'the page was renamed, edited and purged: it goes under its old name',
    before: async b => { await b.put('notes/original', NOTES); },
    after: async b => {
      await renameOriginal(b);
      await b.put('notes/moved', beliefPage({ prose: 'Edited later.', facts: [CLAIM] }));
      await purgePage(b, 'notes/moved');
    }, pages: [], facts: [] },
  { name: 'a later page took over the name and was purged: the older page stays',
    before: async b => { await b.put('notes/original', NOTES); },
    after: async b => {
      await renameOriginal(b);
      await b.put('notes/original', RENEWED);
      await purgePage(b, 'notes/original');
    }, pages: ['notes/original'], facts: [`notes/original: ${CLAIM}`], undecided: true },
  { name: 'a fact changed its visibility and was purged: it is hidden for the owner to decide',
    before: async b => { await b.put('companies/acme-example', withFacts([CLAIM, OTHER], 'private')); },
    after: async b => { await b.put('companies/acme-example', withFacts([CLAIM, OTHER])); await purgeFact(b, CLAIM, 'companies/acme-example'); },
    pages: ['companies/acme-example'], facts: [`companies/acme-example: ${OTHER}`], undecided: true },
  { name: 'a fact was linked to its person and purged: it goes',
    before: b => conversationFact(b, null),
    after: async b => { await b.engine.executeRaw('UPDATE facts SET entity_slug = $1 WHERE source_id = $2', ['people/alice-example', b.sourceId]); await purgeFact(b, CLAIM, 'people/alice-example'); },
    pages: ['conversations/chat-example', 'people/alice-example'], facts: [] },
  { name: 'a later fact with the same words about someone else was purged: the older one stays',
    before: async b => { await b.put('companies/acme-example', withFacts([CLAIM])); },
    after: async b => { await b.put('companies/widget-example', withFacts([CLAIM, OTHER])); await purgeFact(b, CLAIM, 'companies/widget-example'); },
    pages: ['companies/acme-example'], facts: [`companies/acme-example: ${CLAIM}`], undecided: true },
  { name: 'a purge was withdrawn: the page stays',
    before: async b => { await b.put('notes/original', NOTES); await b.put('notes/other', RENEWED); },
    after: async b => {
      await purgeAndWithdraw(b, 'notes/original', NOTES);
      await purgePage(b, 'notes/other');
    }, pages: ['notes/original'], facts: [`notes/original: ${CLAIM}`] },
  { name: 'a withdrawn purge was made again: the older page stays for the owner to decide',
    before: async b => { await b.put('notes/original', NOTES); },
    after: async b => { await purgeAndWithdraw(b, 'notes/original', NOTES); await purgePage(b, 'notes/original'); },
    pages: ['notes/original'], facts: [`notes/original: ${CLAIM}`], undecided: true },
  { name: 'a withdrawn purge was tried again and never finished: the page stays',
    before: async b => { await b.put('notes/original', NOTES); },
    after: async b => {
      await purgeAndWithdraw(b, 'notes/original', NOTES);
      await purgePage(b, 'notes/original');
      const lines = readFileSync(purgeMirrorPath(), 'utf8').trimEnd().split('\n');
      expect(JSON.parse(lines.at(-1)!).kind).toBe('committed');
      writeFileSync(purgeMirrorPath(), `${lines.slice(0, -1).join('\n')}\n`);
    }, pages: ['notes/original'], facts: [`notes/original: ${CLAIM}`], undecided: true },
  { name: 'a withdrawn purge, then a new page of that name was purged: the older page stays',
    before: async b => { await b.put('notes/original', NOTES); },
    after: async b => {
      await purgeAndWithdraw(b, 'notes/original', NOTES);
      await renameOriginal(b);
      await b.put('notes/original', RENEWED);
      await purgePage(b, 'notes/original');
    }, pages: ['notes/original'], facts: [`notes/original: ${CLAIM}`], undecided: true },
];

async function restored(home: string, root: string): Promise<{ pages: string[]; facts: string[] }> {
  const { brain, close } = await openFileBeliefBrain(join(root, '.gbrain', 'brain.pglite'), SOURCE, join(home, 'content'));
  try { return await left(brain.engine, SOURCE); } finally { await close(); }
}

test('a withdrawn purge that an unreadable record cannot be marked for is reported', () => {
  const home = mkdtempSync(join(tmpdir(), 'purge-withdrawn-'));
  try {
    expect(appendPurgeWithdrawn(randomUUID(), home)).toBe(true); // no record, so nothing a replay could apply
    mkdirSync(join(home, PURGE_MIRROR_FILE));
    expect(appendPurgeWithdrawn(randomUUID(), home)).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

describe('replayed purges (pglite restore)', () => {
  for (const c of CASES) test(c.name, async () => {
    let out: unknown;
    await withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(c.before);
      const archive = join(fb.home, 'a.gbrain-backup'), into = join(fb.home, 'restored');
      await createPgliteBackup({ root: fb.home, output: archive });
      await fb.open(c.after);
      const result = await restorePgliteBackup({ archive, into });
      out = { ...await restored(fb.home, into), exit: purgeReplayExitCode(result.purge_replay) };
    }, { enable: c.ledger ?? true });
    expect(out).toEqual({ pages: c.pages, facts: c.facts, exit: c.undecided ? 19 : 0 });
  }, 300_000);

  test('a record that names only withdrawn purges and lacks its marker cannot say it is whole', async () => {
    let out: unknown;
    await withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(async b => { await b.put('notes/original', NOTES); await b.put('notes/other', RENEWED); });
      const archive = join(fb.home, 'a.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });
      let purgeMirror = '', doctor = '';
      await fb.open(async b => {
        await purgeAndWithdraw(b, 'notes/original', NOTES);
        purgeMirror = recordWithoutMarker();
        doctor = (await checkPurgeMirror(b.engine, dirname(purgeMirror))).status;
        await purgePage(b, 'notes/other');
      });
      const { purge_replay: replay } = await withoutOriginal(fb.home, () => restorePgliteBackup({ archive, into: join(fb.home, 'restored'), purgeMirror }));
      out = { doctor, exit: purgeReplayExitCode(replay), unmarked: replay.record?.unmarked, closed: replay.closed_sources?.includes(SOURCE) };
    }, { enable: true });
    expect(out).toEqual({ doctor: 'warn', exit: 19, unmarked: true, closed: true });
  }, 300_000);

  test('a record from an older copy: the restore asks when the original database is gone, and only then', async () => {
    const out: unknown[] = [];
    await withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(async b => { for (const slug of ['notes/one', 'notes/two', 'notes/kept']) await b.put(slug, NOTES.replace('original', slug)); });
      const archive = join(fb.home, 'a.gbrain-backup'), copy = join(fb.home, 'record-copy');
      await createPgliteBackup({ root: fb.home, output: archive });
      const restore = async (name: string, answer: boolean, purgeMirror?: string) => {
        let asked = 0;
        const { purge_replay: replay } = await restorePgliteBackup({ archive, into: join(fb.home, name), ...(purgeMirror ? { purgeMirror } : {}), confirmRecord: async () => { asked++; return answer; } });
        const { pages } = await restored(fb.home, join(fb.home, name));
        out.push({ name, asked, exit: purgeReplayExitCode(replay), later: replay.record?.later, closed: replay.closed_sources?.includes(SOURCE), pages });
      };
      await restore('never-purged', false);
      await fb.open(async b => { await purgePage(b, 'notes/one'); });
      mkdirSync(copy);
      for (const name of [PURGE_MIRROR_FILE, PURGE_LAST_FILE]) copyFileSync(join(fb.home, '.gbrain', name), join(copy, name));
      await fb.open(async b => { await purgePage(b, 'notes/two'); });
      const older = join(copy, PURGE_MIRROR_FILE);
      await restore('compared', false, older);
      await withoutOriginal(fb.home, async () => { await restore('no-answer', false, older); await restore('confirmed', true, older); });
    }, { enable: true });
    expect(out).toEqual([
      { name: 'never-purged', asked: 0, exit: 0, later: undefined, closed: undefined, pages: ['notes/kept', 'notes/one', 'notes/two'] },
      { name: 'compared', asked: 0, exit: 0, later: undefined, closed: undefined, pages: ['notes/kept'] },
      { name: 'no-answer', asked: 1, exit: 19, later: true, closed: true, pages: ['notes/kept', 'notes/two'] },
      { name: 'confirmed', asked: 1, exit: 0, later: undefined, closed: undefined, pages: ['notes/kept', 'notes/two'] },
    ]);
  }, 300_000);

  test('only the original database itself speaks for a record, and a record is short only of purges the backup lacks', async () => {
    const out: unknown[] = [], TWIN = beliefPage({ prose: 'The same words on two pages.' });
    await withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(async b => { for (const slug of ['notes/first', 'notes/two', 'notes/kept']) await b.put(slug, NOTES.replace('original', slug)); for (const slug of ['notes/twin-a', 'notes/twin-b']) await b.put(slug, TWIN); await purgePage(b, 'notes/first'); });
      const archive = join(fb.home, 'a.gbrain-backup'), home = join(fb.home, '.gbrain'), database = join(home, 'brain.pglite');
      const forgetRecord = () => { for (const name of [PURGE_MIRROR_FILE, PURGE_LAST_FILE]) rmSync(join(home, name), { force: true }); };
      await createPgliteBackup({ root: fb.home, output: archive });
      const restore = async (name: string, answer = false) => {
        let asked = 0;
        const { purge_replay: replay } = await restorePgliteBackup({ archive, into: join(fb.home, name), confirmRecord: async () => { asked++; return answer; } });
        const { pages } = await restored(fb.home, join(fb.home, name));
        out.push({ name, asked, exit: purgeReplayExitCode(replay), original: replay.original, closed: replay.closed_sources?.includes(SOURCE), pages });
      };
      forgetRecord();
      await fb.open(async b => { await purgePage(b, 'notes/two'); });
      await withoutOriginal(fb.home, () => restore('lost-line-is-in-the-backup', true));
      await fb.open(async b => { await purgePage(b, 'notes/twin-a'); await purgePage(b, 'notes/twin-b'); });
      await restore('two-pages-one-text');
      forgetRecord();
      await withoutOriginal(fb.home, async () => {
        const fresh = new PGLiteEngine();
        await fresh.connect({ engine: 'pglite', database_path: database });
        try { await fresh.initSchema(); } finally { await fresh.disconnect(); }
        try { await restore('a-new-brain-in-its-place'); } finally { rmSync(database, { recursive: true, force: true }); }
      });
    }, { enable: true });
    expect(out).toEqual([
      { name: 'lost-line-is-in-the-backup', asked: 1, exit: 0, original: undefined, closed: undefined, pages: ['notes/kept', 'notes/twin-a', 'notes/twin-b'] },
      { name: 'two-pages-one-text', asked: 0, exit: 0, original: undefined, closed: undefined, pages: ['notes/kept'] },
      { name: 'a-new-brain-in-its-place', asked: 1, exit: 19, original: 'other', closed: true, pages: ['notes/kept', 'notes/twin-a', 'notes/twin-b', 'notes/two'] },
    ]);
  }, 300_000);

  test('a new brain at the place of the original never says that there was no purge', async () => {
    let state: unknown;
    await withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(async b => { await b.put('notes/kept', NOTES); });
      const archive = join(fb.home, 'a.gbrain-backup'), home = join(fb.home, '.gbrain'), database = join(home, 'brain.pglite');
      await createPgliteBackup({ root: fb.home, output: archive });
      for (const name of [PURGE_MIRROR_FILE, PURGE_LAST_FILE, 'config.json']) rmSync(join(home, name), { force: true });
      rmSync(database, { recursive: true, force: true });
      const fresh = new PGLiteEngine();
      await fresh.connect({ engine: 'pglite', database_path: database });
      try { await fresh.initSchema(); } finally { await fresh.disconnect(); }
      const { purge_replay: replay } = await restorePgliteBackup({ archive, into: join(fb.home, 'restored') });
      state = { state: replay.state, record: replay.record?.state, original: replay.original };
    }, { enable: true });
    expect(state).toEqual({ state: 'unavailable', record: 'missing', original: 'other' });
  }, 300_000);

  test('an earlier version reads the mark of a withdrawn purge as an ordinary line of that purge', async () => {
    let kinds: string[] = [];
    await withFileBeliefBrain(SOURCE, fb => fb.open(async b => {
      await b.put('notes/original', NOTES);
      await purgeAndWithdraw(b, 'notes/original');
      kinds = readFileSync(purgeMirrorPath(), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line).kind);
    }), { enable: true });
    expect(kinds).toEqual(['intent', 'committed', 'committed']);
  }, 300_000);
});

for (const engineCase of testBackends().map(beliefEngineCase)) {
  if (engineCase.name !== 'postgres') continue;
  interface Restored { target: BrainEngine; archivedAt: string; originalUrl: string; replay: (source: string[], env?: Record<string, string>, answer?: string) => Promise<{ exit: number; state: string; text: string }> }
  /** Copies the database after `before`, as a backup restored into a new database, runs `after` in the original, then `run` on the copy. */
  const restore = (c: { before: (b: BeliefBrain) => Promise<void>; after: (b: BeliefBrain) => Promise<void>; ledger?: false }, run: (b: BeliefBrain, r: Restored) => Promise<void>) => beliefBrain(async b => {
    await c.before(b);
    const url = new URL(engineCase.databaseUrl!), original = new URL(url);
    const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
    const clone = `gbrain_test_restore_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
    await disposePersistenceConsumer(b.engine);
    await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
    await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
    const archivedAt = new Date().toISOString(), target = new PostgresEngine();
    try {
      await c.after(b);
      original.pathname = `/${db}`;
      url.pathname = `/${clone}`;
      await target.connect({ database_url: url.toString(), poolSize: 2 });
      await run(b, { target, archivedAt, originalUrl: original.toString(), replay: async (source, env = {}, answer) => {
        const reply = await withEnv(env, () => replayPurgesCli(target, ['--archived-at', archivedAt, ...source, '--apply'], { interactive: () => answer !== undefined, ask: async () => answer ?? null }));
        return { exit: reply.exitCode, state: reply.value.state, text: reply.text };
      } });
    } finally {
      await target.disconnect();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
      await admin.end();
    }
  }, { databaseUrl: engineCase.databaseUrl, enable: c.ledger ?? true });

  describe('replayed purges (postgres)', () => {
    for (const c of CASES) for (const from of ['purge record', 'pre-restore database'] as const) test(`${c.name}, from the ${from}`, async () => {
      let out: unknown;
      await restore(c, async (b, r) => {
        const { exit } = await (from === 'purge record' ? r.replay(['--purge-mirror', purgeMirrorPath()], {}, 'no later purge') : r.replay(['--from-url-env', 'PRE_RESTORE_URL'], { PRE_RESTORE_URL: r.originalUrl }));
        out = { ...await left(r.target, b.sourceId), exit };
      });
      expect(out).toEqual({ pages: c.pages, facts: c.facts, exit: c.undecided ? 19 : 0 });
    }, 300_000);

    test('a purge was withdrawn, and an older copy of the original database still has it: the page stays', async () => {
      let live: OriginalPurges = { lines: [], sources: [] }, pages: string[] = [];
      await restore({
        before: async b => { await b.put('notes/original', NOTES); },
        after: async b => {
          await purgePage(b, 'notes/original');
          live = await readOriginalPurges(b.engine);
          await opOf('unpurge_page').handler(b.ctx, { slug: 'notes/original', source_id: b.sourceId });
        },
      }, async (b, r) => {
        const record = readPurgeRecord(purgeMirrorPath());
        await replayPurges(r.target, { lines: record.lines, record, live, archivedAt: r.archivedAt, apply: true });
        ({ pages } = await left(r.target, b.sourceId));
      });
      expect(live.lines.length).toBeGreaterThan(0);
      expect(pages).toEqual(['notes/original']);
    }, 300_000);

    test('a record that names only withdrawn purges and lacks its marker: the owner is asked, and "no" counts', async () => {
      let out: unknown, record = '', asked = '';
      await restore({
        before: async b => { await b.put('notes/original', NOTES); await b.put('notes/other', RENEWED); },
        after: async b => { await purgeAndWithdraw(b, 'notes/original', NOTES); record = recordWithoutMarker(); await purgePage(b, 'notes/other'); },
      }, async (b, r) => {
        const reply = await replayPurgesCli(r.target, ['--archived-at', r.archivedAt, '--purge-mirror', record, '--apply'], { interactive: () => true, ask: async q => { asked += q; return 'no'; } });
        out = { exit: reply.exitCode, unmarked: reply.value.record?.unmarked, closed: reply.value.closed_sources?.includes(b.sourceId) };
      });
      expect(asked).toContain('names only purges you took back');
      expect(out).toEqual({ exit: 19, unmarked: true, closed: true });
    }, 300_000);

    test('a withdrawn purge was made again: the current original database still speaks for a record without its marker', async () => {
      let out: unknown;
      await restore({
        before: async b => { await b.put('notes/original', NOTES); await b.put('notes/other', RENEWED); },
        after: async b => { await purgeAndWithdraw(b, 'notes/original', NOTES); await purgePage(b, 'notes/original'); await purgePage(b, 'notes/other'); },
      }, async (b, r) => {
        const record = recordWithoutMarker();
        writeFileSync(join(dirname(record), 'config.json'), JSON.stringify({ engine: 'postgres', database_url: r.originalUrl }), { mode: 0o600 });
        const reply = await replayPurgesCli(r.target, ['--archived-at', r.archivedAt, '--purge-mirror', record, '--apply'], { interactive: () => false });
        out = { ...await left(r.target, b.sourceId), record: reply.value.record };
      });
      expect(out).toEqual({ pages: ['notes/original'], facts: [`notes/original: ${CLAIM}`], record: undefined });
    }, 300_000);

    test('--from-url-env keeps the reason why it could not connect', async () => {
      let code: unknown;
      await restore({ before: async b => { await b.put('notes/original', NOTES); }, after: async () => {} }, async (_b, r) => {
        const url = new URL(r.originalUrl);
        url.searchParams.set('channel_binding', 'require');
        code = await r.replay(['--from-url-env', 'PRE_RESTORE_URL'], { PRE_RESTORE_URL: url.toString() }).catch((error: { code?: string }) => error.code);
      });
      expect(code).toBe('postgres_channel_binding_required');
    }, 300_000);
  });

  describe('a purge record from an older copy, with the original database still there (postgres)', () => {
    const FACT_PAGE = 'companies/acme-example', PAGE = 'notes/original';
    const files = [PURGE_MIRROR_FILE, PURGE_LAST_FILE];
    const recordPath = () => purgeMirrorPath(), beside = (name: string) => join(dirname(purgeMirrorPath()), name);
    const copyOut = (tag: string) => { for (const name of files) if (existsSync(beside(name))) copyFileSync(beside(name), beside(`${name}.${tag}`)); };
    /** Puts back copy `tag`. A file the copy lacks is gone, as before the first purge. */
    const putBack = (tag: string) => { for (const name of files) { rmSync(beside(name), { force: true }); if (existsSync(beside(`${name}.${tag}`))) copyFileSync(beside(`${name}.${tag}`), beside(name)); } };
    const name = (url: string | undefined, engine?: string) => writeFileSync(beside('config.json'), JSON.stringify({ engine, ...(url ? { database_url: url } : {}) }), { mode: 0o600 });
    const brain = {
      before: async (b: BeliefBrain) => {
        await b.put('notes/first', RENEWED); await purgePage(b, 'notes/first');
        await b.put(FACT_PAGE, withFacts([CLAIM])); await b.put(PAGE, beliefPage({ prose: 'Read me.' })); copyOut('A');
      },
      after: async (b: BeliefBrain) => { await purgeFact(b, CLAIM, FACT_PAGE); copyOut('B'); await purgePage(b, PAGE); },
    };
    const run = async (tag: 'A' | 'B', url: (r: Restored) => string | undefined, engine?: string) => {
      let out!: { pages: string[]; facts: string[]; exit: number; state: string; text: string };
      await restore(brain, async (b, r) => { putBack(tag); name(url(r), engine); const reply = await r.replay(['--purge-mirror', recordPath()]); out = { ...await left(r.target, b.sourceId), ...reply }; });
      return out;
    };

    for (const [tag, missing, engine] of [['A', 'both purges', 'postgres'], ['B', 'the last purge', 'postgres'], ['B', 'the last purge and the config names no engine', undefined]] as const) test(`the record lacks ${missing}: the original database's are applied too`, async () => {
      expect(await run(tag, r => r.originalUrl, engine)).toMatchObject({ pages: [FACT_PAGE], facts: [], exit: 0, state: 'complete' });
    }, 300_000);

    test('the original database cannot be read: the replay applies the record and says so', async () => {
      const out = await run('B', r => { const gone = new URL(r.originalUrl); gone.pathname = '/gbrain_test_no_such_database'; return gone.toString(); });
      expect(out).toMatchObject({ pages: [FACT_PAGE, PAGE], facts: [], exit: 19 });
      expect(out.text).toContain('could not be read');
    }, 300_000);

    test('the config beside an empty record names a new brain: it does not speak for the original', async () => {
      const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false }), db = `gbrain_test_other_${randomUUID().replace(/-/g, '').slice(0, 16)}`, url = new URL(engineCase.databaseUrl!), other = new PostgresEngine();
      url.pathname = `/${db}`;
      await admin.unsafe(`CREATE DATABASE ${db}`);
      try {
        await other.connect({ database_url: url.toString(), poolSize: 2 });
        await other.initSchema();
        let out: unknown, text = '';
        await restore(brain, async (b, r) => {
          for (const file of files) rmSync(beside(file), { force: true });
          writeFileSync(recordPath(), '', { mode: 0o600 });
          name(url.toString(), 'postgres');
          const reply = await r.replay(['--purge-mirror', recordPath()]);
          ({ text } = reply);
          out = { ...await left(r.target, b.sourceId), exit: reply.exit };
        });
        expect(out).toEqual({ pages: [FACT_PAGE, PAGE], facts: [`${FACT_PAGE}: ${CLAIM}`], exit: 19 });
        expect(text).toContain('lacks a source this backup holds');
      } finally {
        await other.disconnect();
        await admin.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
        await admin.end();
      }
    }, 300_000);

    test('the config beside the record names the restored database itself: only the record counts', async () => {
      const out = await run('B', r => (r.target as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl);
      expect(out).toMatchObject({ pages: [FACT_PAGE, PAGE], facts: [], exit: 19 });
      expect(out.text).toContain('cannot tell whether that is the newest one');
    }, 300_000);
  });
}
