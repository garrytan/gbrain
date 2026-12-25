/**
 * A fact purge deletes nothing its preview did not list, and nothing brings the fact back: no stale writer, no running
 * extraction, no backup.
 *
 * 1. Protects: (a) `--yes` deletes linked timeline entries only with the revision of a preview that listed them; without one,
 *    or when an entry was filed since, it deletes nothing, exits 3 and prints the new preview. (b) An entry of the purged fact
 *    stays out when a later write changes an existing entry into it, when blanks of any kind stand around its id, and when an
 *    extraction was already running during the purge. (c) A backup from before a page rename (by Git and sync, or onto a new
 *    page), replayed, keeps neither the fact nor its linked entry. (d) A purge whose fact the backup lacks, and one that may never have finished, exit 19, name what to
 *    do, and leave the fact out of recall and search. (e) No receipt states the fact's words through a file name, or names a
 *    private record about someone else; a remote caller gets neither. (f) A repeated `--yes` request returns the current result
 *    of the purge it ran, with the exit code of `--status`, and refuses other input.
 * 2. Fails when: a purge deletes an entry nobody was shown, the fact or its entry is stored again, or a message leaks.
 * 3. PGLite always, with a real backup file; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runForgetPurge, type PurgeCliIo } from '../src/commands/forget-purge.ts';
import { copyMigrationConfig, copyMigrationFacts, copyMigrationPages, copyMigrationSources } from '../src/commands/migrate-engine.ts';
import { copyMigrationEventTimeline } from '../src/commands/migrate-needs-rederive.ts';
import { extractTimelineFromDB } from '../src/commands/extract-timeline-db.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { purgeLinesFromDatabase, PURGE_MIRROR_FILE, purgeReplayExitCode, purgeReplayNotes, replayPurges, replayPurgesFromDatabase, type PurgeMirrorLine } from '../src/core/belief/purge-mirror.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { openFileBeliefBrain, withFileBeliefBrain } from './helpers/belief-ledger.ts';
import { openCopyableBrain, type CopyableBrain } from './helpers/copyable-brain.ts';
import { asRestored, withoutOriginal } from './helpers/purge-restored.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Outcome = Record<string, any>;
const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-unseen-'));
const env = { GBRAIN_HOME: join(root, 'home'), OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };

const call = (engine: BrainEngine, name: string, params: Record<string, unknown>, sourceId = 'default', remote = false) => operations.find(o => o.name === name)!.handler({
  engine, config: {}, sourceId, remote, dryRun: false, logger: { info() {}, warn() {}, error() {} },
} as unknown as OperationContext, params) as Promise<Outcome>;
const page = (slug: string, body = 'Body.') => `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\n${body}\n`;
const inline = (engine: BrainEngine, slug: string, body?: string, sourceId = 'default') => importFromContent(engine, slug, page(slug, body), { noEmbed: true, sourceId });
async function remember(engine: BrainEngine, fact: string, o: { entity?: string; visibility?: string; sourceId?: string } = {}): Promise<number> {
  const saved = await call(engine, 'remember', { entity: o.entity ?? 'people/alice-example', fact, provenance: 'test', visibility: o.visibility ?? 'world', request_id: randomUUID() }, o.sourceId);
  return Number(saved.fact_id ?? saved.id);
}
const mirror = (engine: BrainEngine, slug: string, summary: string, detail: string, sourceId = 'default') =>
  engine.addTimelineEntriesBatch([{ slug, date: '2026-12-22', source: 'event_fact', summary, detail, source_id: sourceId }]);
const bullet = (summary: string, detail: string) => `## Timeline\n\n- **2026-12-22** | event_fact — ${summary}\n  ${detail}\n`;
const extract = (engine: BrainEngine) => extractTimelineFromDB(engine, { dryRun: false, jsonMode: false, quiet: true });
const summaries = async (engine: BrainEngine, token: string) => (await engine.executeRaw<{ summary: string }>('SELECT summary FROM timeline_entries WHERE summary LIKE $1 ORDER BY 1', [`%${token}%`])).map(r => r.summary);
const factRows = async (engine: BrainEngine, fact: string) => (await engine.executeRaw('SELECT 1 FROM facts WHERE fact=$1', [fact])).length;
async function published(engine: BrainEngine): Promise<void> {
  startPersistenceConsumer(engine, {} as never);
  for (const until = Date.now() + 20_000; Date.now() < until; await Bun.sleep(50)) {
    if (!(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind='withdrawal-mirror' AND state<>'committed'")).length) return;
  }
  throw new Error('withdrawal mirrors did not publish');
}
async function purge(engine: BrainEngine, id: number, sourceId = 'default'): Promise<Outcome> {
  await published(engine);
  const dry = await call(engine, 'purge_fact', { id, dry_run: true }, sourceId);
  return call(engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() }, sourceId);
}
/** The purge's own lines, as a replay from the pre-restore database reads them. */
async function linesOf(engine: BrainEngine, done: Outcome): Promise<PurgeMirrorLine[]> {
  const [{ id }] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id=$1::uuid', [done.request_id]) as [{ id: string }];
  return (await purgeLinesFromDatabase(engine)).filter(l => l.request === id);
}
async function cli(engine: BrainEngine, args: string[], io: PurgeCliIo = { interactive: () => false }): Promise<{ out: string; err: string; code: number }> {
  const out: string[] = [], err: string[] = [], write = process.stdout.write.bind(process.stdout), error = process.stderr.write.bind(process.stderr), log = console.log, complain = console.error;
  const keep = ((chunk: string, a?: unknown, b?: unknown) => { out.push(String(chunk)); const done = typeof a === 'function' ? a : b; if (typeof done === 'function') done(); return true; }) as typeof process.stdout.write;
  console.log = (...said: unknown[]) => { out.push(`${said.join(' ')}\n`); };
  console.error = (...said: unknown[]) => { err.push(said.join(' ')); };
  process.stdout.write = keep; process.stderr.write = ((chunk: string) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
  _resetCliExitVerdictForTests();
  try { await runForgetPurge(engine, args, io); return { out: out.join(''), err: err.join(''), code: currentExitCode() }; } finally { console.log = log; console.error = complain; process.stdout.write = write; process.stderr.write = error; _resetCliExitVerdictForTests(); }
}
/** What a user can still get of a fact in this brain. */
async function shown(engine: BrainEngine, token: string, sourceId = 'default'): Promise<string[]> {
  const found: string[] = [];
  if ((await engine.searchKeyword(token, { sourceId })).length) found.push('search');
  if (JSON.stringify(await call(engine, 'recall', { query: token, limit: 10 }, sourceId)).includes(token)) found.push('recall');
  if (JSON.stringify(await call(engine, 'recall', { entity: 'people/alice-example', limit: 50 }, sourceId)).includes(token)) found.push('recall entity');
  return found;
}

afterEach(() => { installFaultHook(undefined); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const kind of testBackends()) {
  describe(`fact purge, nothing unseen and nothing back (${kind})`, () => {
    let brain: CopyableBrain;
    beforeAll(() => withEnv(env, async () => {
      brain = await openCopyableBrain(kind, root);
      await registerLocalWriter(brain.engine, 'cli');
      for (const slug of ['people/alice-example', 'notes/one', 'notes/two']) await inline(brain.engine, slug);
    }), 180_000);
    afterAll(() => withEnv(env, () => brain?.close()), 120_000);

    test('--yes deletes only what the shown preview listed; else it deletes nothing, exits 3 and prints the new preview', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example rented a stage.', id = await remember(engine, fact);
      await mirror(engine, 'notes/one', 'Shown STAGETOKEN', `fact_id=${id}`);
      const dry = JSON.parse((await cli(engine, [String(id), '--purge', '--dry-run', '--json'])).out) as Outcome;
      expect(dry.next.at(-1)).toContain(`--expected-revision ${dry.expected_revision}`);
      await mirror(engine, 'notes/two', 'Filed later STAGETOKEN', `fact_id=${id}`);
      const yes = [String(id), '--purge', '--yes', '--json', '--request-id'];
      for (const bound of [[], ['--expected-revision', dry.expected_revision]]) {
        const refused = await cli(engine, [...yes, randomUUID(), ...bound]);
        const said = JSON.parse(refused.out) as Outcome;
        expect({ bound, code: refused.code, shown: said.preview.stores.find((s: Outcome) => s.store === 'mirrored_timeline_entries').items.map((i: Outcome) => i.slug).sort() }).toEqual({ bound, code: 3, shown: ['notes/one', 'notes/two'] });
        expect({ bound, facts: await factRows(engine, fact), entries: await summaries(engine, 'STAGETOKEN') }).toEqual({ bound, facts: 1, entries: ['Filed later STAGETOKEN', 'Shown STAGETOKEN'] });
      }
      const now = JSON.parse((await cli(engine, [String(id), '--purge', '--dry-run', '--json'])).out) as Outcome;
      const done = await cli(engine, [...yes, randomUUID(), '--expected-revision', now.expected_revision]);
      expect([10, 19]).toContain(done.code);
      expect({ facts: await factRows(engine, fact), entries: await summaries(engine, 'STAGETOKEN') }).toEqual({ facts: 0, entries: [] });
      // The command from before revisions names no revision, so it shows the preview and deletes nothing, also where nothing else is linked.
      const alone = 'Acme Example sold a stage.', old = await cli(engine, [String(await remember(engine, alone)), ...yes.slice(1), randomUUID()]);
      expect(old.code).toBe(3);
      expect(await factRows(engine, alone)).toBe(1);
    }), 120_000);

    test('an entry filed while the user reads the preview at a terminal stops the purge: exit 3 and the new preview', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example booked a theater.', id = await remember(engine, fact);
      await mirror(engine, 'notes/one', 'Shown THEATERTOKEN', `fact_id=${id}`);
      await published(engine);
      const { confirm_token } = await call(engine, 'purge_fact', { id, dry_run: true });
      const said = await cli(engine, [String(id), '--purge'], { interactive: () => true, readToken: async () => {
        await mirror(engine, 'notes/two', 'Filed later THEATERTOKEN', `fact_id=${id}`);
        return confirm_token;
      } });
      expect({ code: said.code, facts: await factRows(engine, fact), entries: await summaries(engine, 'THEATERTOKEN') }).toEqual({ code: 3, facts: 1, entries: ['Filed later THEATERTOKEN', 'Shown THEATERTOKEN'] });
      expect(said.out.slice(said.out.lastIndexOf('Purge dry run'))).toContain('notes/two');
      await purge(engine, id);
    }), 60_000);

    test('the same --yes command again answers for the purge it already ran: the --status result and exit code, and nothing more deleted', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example wound a clock.', id = await remember(engine, fact), request = randomUUID();
      await mirror(engine, 'notes/one', 'Clock reworded CLOCKTOKEN', `fact_id=${id}`);
      const dry = JSON.parse((await cli(engine, [String(id), '--purge', '--dry-run', '--json'])).out) as Outcome;
      const yes = [String(id), '--purge', '--yes', '--request-id', request, '--expected-revision', dry.expected_revision];
      const first = JSON.parse((await cli(engine, [...yes, '--json'])).out) as Outcome;
      expect(first).toMatchObject({ request_id: request, state: 'committed' });
      await published(engine);
      await remember(engine, fact, { entity: 'people/bob-example' });
      const status = await cli(engine, ['--purge', '--status', '--request-id', request, '--json']), again = await cli(engine, [...yes, '--json']);
      expect(again.code).toBe(status.code);
      expect(JSON.parse(again.out)).toEqual({ ...JSON.parse(status.out), replayed: true });
      expect((await cli(engine, yes)).out).toContain(`Purge ${request}: incomplete (committed)`);
      expect(await factRows(engine, fact)).toBe(1);
      for (const other of [[...yes, '--all-subjects'], [String(await remember(engine, 'Acme Example wound a watch.')), ...yes.slice(1)]]) {
        const refused = await cli(engine, [...other, '--json']);
        expect(refused.code).toBe(1);
        expect(refused.out + refused.err).toContain('idempotency_conflict');
      }
      expect(await factRows(engine, 'Acme Example wound a watch.')).toBe(1);
      const unknown = await cli(engine, [String(id), '--purge', '--yes', '--json', '--request-id', randomUUID()]);
      expect(unknown.code).toBe(1);
      expect(unknown.out + unknown.err).toContain('fact_not_found');
    }), 120_000);

    test('a later write that turns an existing entry into the purged fact\'s, with any blanks around the id, does not file it', () => withEnv(env, async () => {
      const { engine } = brain, id = await remember(engine, 'Acme Example moved a crane.');
      await inline(engine, 'notes/edited', bullet('Crane reworded CRANETOKEN', 'draft'));
      await extract(engine);
      expect(await summaries(engine, 'CRANETOKEN')).toHaveLength(1);
      await purge(engine, id);
      const linked = () => engine.executeRaw('SELECT detail FROM timeline_entries WHERE detail LIKE $1', [`%fact_id=${id}%`]);
      await inline(engine, 'notes/edited', bullet('Crane reworded CRANETOKEN', `fact_id=${id}`));
      await extract(engine);
      expect(await linked()).toEqual([]);
      const [row] = await engine.executeRaw<{ id: number; page_id: number; detail: string }>("SELECT id, page_id, detail FROM timeline_entries WHERE summary LIKE '%CRANETOKEN%'");
      if (row) { await engine.updateTimelineDetails(Number(row.page_id), [{ id: Number(row.id), detail: row.detail, next: `fact_id=${id}` }]); expect(await linked()).toEqual([]); }
      for (const [n, blank] of ['\t', '\n', '\u00a0', '\ufeff', '\u2003', '\u1680', '\u202f', '\u205f', ' \r\n '].entries()) {
        await mirror(engine, 'notes/one', `Padded ${n} CRANETOKEN`, `${blank}fact_id=${id}${blank}`);
        expect({ n, linked: await linked() }).toEqual({ n, linked: [] });
      }
      await mirror(engine, 'notes/one', 'Longer id', `fact_id=${id}0`);
      expect(await linked()).toHaveLength(1);
      await engine.executeRaw('DELETE FROM timeline_entries WHERE detail=$1', [`fact_id=${id}0`]);
    }), 120_000);

    test('a padded linked entry is previewed and deleted', () => withEnv(env, async () => {
      const { engine } = brain, id = await remember(engine, 'Acme Example fixed a roof.');
      for (const [n, blank] of ['\t', '\n', '\u00a0', '\ufeff', '\u1680', '\u202f', '\u205f'].entries()) await mirror(engine, 'notes/one', `Padded ${n} ROOFTOKEN`, `${blank}fact_id=${id}${blank}`);
      expect((await call(engine, 'purge_fact', { id, dry_run: true })).stores.find((s: Outcome) => s.store === 'mirrored_timeline_entries').removed).toBe(7);
      await purge(engine, id);
      expect(await summaries(engine, 'ROOFTOKEN')).toEqual([]);
    }), 60_000);

    test.skipIf(kind !== 'postgres')('an extraction already running during the purge files nothing', () => withEnv(env, async () => {
      const { engine } = brain, id = await remember(engine, 'Acme Example hired a pilot.');
      const second = new PostgresEngine();
      await second.connect({ database_url: (engine as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl, poolSize: 1 } as never);
      try {
        let running: Promise<unknown> | undefined;
        installFaultHook(async point => {
          if (point !== 'purge:derivation_sweep' || running) return;
          running = mirror(second, 'notes/two', 'Pilot reworded PILOTTOKEN', `fact_id=${id}`);
          await Promise.race([running, Bun.sleep(1_000)]);
        });
        await purge(engine, id);
        expect(running).toBeDefined();
        await running;
        expect(await summaries(engine, 'PILOTTOKEN')).toEqual([]);
      } finally { await second.disconnect(); }
    }), 60_000);

    test.skipIf(kind !== 'postgres')('a record about a linked entry that another writer was still filing at the preview stops the purge', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example hired a diver.', id = await remember(engine, fact);
      await mirror(engine, 'notes/one', 'Diver reworded DIVERTOKEN', `fact_id=${id}`);
      await published(engine);
      const [{ entry }] = await engine.executeRaw<{ entry: number }>('SELECT id AS entry FROM timeline_entries WHERE detail=$1', [`fact_id=${id}`]) as [{ entry: number }];
      const second = new PostgresEngine();
      await second.connect({ database_url: (engine as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl, poolSize: 1 } as never);
      try {
        let filed!: () => void, finish!: () => void;
        const open = new Promise<void>(resolve => { filed = resolve; }), end = new Promise<void>(resolve => { finish = resolve; });
        const writer = second.transaction(async tx => {
          await tx.executeRaw('LOCK TABLE timeline_entries IN ROW EXCLUSIVE MODE');
          await tx.executeRaw("INSERT INTO write_gate_receipts(target_table,target_id,source_id,content_hash,tier,detector_version,verdict,reason_families,reasons) VALUES('timeline_entries',$1,'default','hash-late','verified',1,'flag','{}'::text[],'{}'::text[])", [String(entry)]);
          filed();
          await end;
        });
        await open;
        const purging = purge(engine, id).then(() => 'accepted', (error: { canonical?: string; code?: string }) => error.canonical ?? error.code);
        for (const until = Date.now() + 20_000; Date.now() < until && !(await engine.executeRaw("SELECT 1 FROM pg_locks WHERE relation='timeline_entries'::regclass AND NOT granted")).length;) await Bun.sleep(50);
        finish();
        await writer;
        expect(await purging).toBe('revision_conflict');
      } finally { await second.disconnect(); }
      expect({ entries: await summaries(engine, 'DIVERTOKEN'), records: (await engine.executeRaw("SELECT 1 FROM write_gate_receipts WHERE content_hash='hash-late'")).length, facts: (await engine.executeRaw('SELECT 1 FROM facts WHERE id=$1', [id])).length }).toEqual({ entries: ['Diver reworded DIVERTOKEN'], records: 1, facts: 1 });
    }), 60_000);

    test('a backup from before a rename keeps neither the fact nor its linked entry after the replay', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example leased HANGARTOKEN.', other = 'Acme Example leased a van.';
      await inline(engine, 'people/bob-example');
      const id = await remember(engine, fact, { entity: 'people/bob-example' });
      await remember(engine, other, { entity: 'people/bob-example' });
      await remember(engine, fact, { entity: 'people/alice-example' });
      await mirror(engine, 'notes/one', 'Lease reworded HANGARENTRY', `fact_id=${id}`);
      await published(engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), now = brain.engine;
      await now.updateSlug('people/bob-example', 'people/bob-example-lee', { sourceId: 'default' });
      await purge(now, id);
      const replay = await replayPurgesFromDatabase(restored, now, archivedAt);
      expect(replay.replays.map(r => r.outcome)).not.toContain('unverified');
      const about = async (text: string) => (await restored.executeRaw<{ entity_slug: string }>('SELECT entity_slug FROM facts WHERE fact=$1 AND expired_at IS NULL ORDER BY 1', [text])).map(r => r.entity_slug);
      expect({ fact: await about(fact), other: await about(other), entries: await summaries(restored, 'HANGARENTRY') }).toEqual({ fact: ['people/alice-example'], other: ['people/bob-example'], entries: [] });
      await expect(remember(restored, fact, { entity: 'people/bob-example' })).rejects.toThrow('purged_content');
      await mirror(restored, 'notes/two', 'Lease reworded HANGARENTRY', `fact_id=${id}`);
      expect(await summaries(restored, 'HANGARENTRY')).toEqual([]);
    }), 120_000);

    test('a backup from before a rename onto a new page keeps neither the fact nor its linked entry after the replay', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example moored a BARGETOKEN.';
      await inline(engine, 'people/carol-example');
      const id = await remember(engine, fact, { entity: 'people/carol-example' });
      await mirror(engine, 'notes/one', 'Barge reworded BARGEENTRY', `fact_id=${id}`);
      await published(engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), now = brain.engine;
      await inline(now, 'people/carol-example-lee');
      await carryRenameIdentity(now, 'default', 'people/carol-example', 'people/carol-example-lee');
      await now.deletePage('people/carol-example', { sourceId: 'default' });
      expect((await now.executeRaw<{ entity_slug: string }>('SELECT entity_slug FROM facts WHERE id=$1', [id])).map(r => r.entity_slug)).toEqual(['people/carol-example-lee']);
      await purge(now, id);
      const replay = await replayPurgesFromDatabase(restored, now, archivedAt);
      expect({ facts: await factRows(restored, fact), entries: await summaries(restored, 'BARGEENTRY'), shown: await shown(restored, 'BARGETOKEN') }).toEqual({ facts: 0, entries: [], shown: [] });
      expect(replay.replays.at(-1)!.outcome).toBe('complete');
      await expect(remember(restored, fact, { entity: 'people/carol-example' })).rejects.toThrow('purged_content');
    }), 120_000);

    test('a purge whose fact the backup lacks exits 19 and says so; its linked entry goes, and its id is never given to another fact', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example hung a banner.', id = await remember(engine, fact);
      await published(engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy();
      await restored.executeRaw('DELETE FROM facts WHERE id=$1', [id]);
      const done = await purge(brain.engine, id);
      await restored.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary,detail) SELECT id,'2026-12-22','event_fact','Banner BANNERTOKEN',$1 FROM pages WHERE slug='notes/one'`, [`fact_id=${id}`]);
      const lines = await linesOf(brain.engine, done);
      const replay = await replayPurges(restored, { lines, archivedAt, apply: true });
      expect({ state: replay.state, exit: purgeReplayExitCode(replay) }).toEqual({ state: 'partial', exit: 19 });
      expect(purgeReplayNotes(replay).join('\n')).toContain('did not find the fact of purge');
      expect(purgeReplayNotes(replay).join('\n')).not.toContain('banner');
      expect(await summaries(restored, 'BANNERTOKEN')).toEqual([]);
      expect(await remember(restored, 'Acme Example painted a door.')).toBeGreaterThan(id);
      await expect(remember(restored, fact)).rejects.toThrow('purged_content');
    }), 120_000);

    test('a purge that may never have finished deletes nothing on restore, and recall and search do not show its fact', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example hid the LANTERNTOKEN.', id = await remember(engine, fact);
      await inline(engine, 'notes/lantern');
      await mirror(engine, 'notes/lantern', 'Lantern reworded LANTERNENTRY', `fact_id=${id}`);
      await engine.executeRaw("UPDATE pages SET title=title WHERE slug='notes/lantern'");
      await published(engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), now = brain.engine;
      expect(await shown(restored, 'LANTERNTOKEN')).not.toEqual([]);
      const lines = await linesOf(now, await purge(now, id));
      const replay = await replayPurges(restored, { lines: lines.filter(l => l.kind === 'intent'), archivedAt, apply: true });
      expect(await factRows(restored, fact)).toBe(1);
      expect(await shown(restored, 'LANTERNTOKEN')).toEqual([]);
      expect(await shown(restored, 'LANTERNENTRY')).toEqual([]);
      expect(JSON.stringify(await call(restored, 'get_timeline', { slug: 'notes/lantern' }))).not.toContain('LANTERNENTRY');
      expect({ state: replay.state, withheld: replay.replays[0]!.withheld, exit: purgeReplayExitCode(replay) }).toEqual({ state: 'unverified', withheld: [id], exit: 19 });
      expect(purgeReplayNotes(replay).join('\n')).toContain(`gbrain forget ${id} --purge`);
      // The owner finishes it.
      await asRestored(root, restored, () => purge(restored, id));
      expect(await factRows(restored, fact)).toBe(0);
    }), 120_000);

    test('a purge that may never have finished is hidden on restore also when its linked entry is on a page whose search index was never built', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example painted a BUOYTOKEN.', id = await remember(engine, fact);
      await inline(engine, 'notes/unbuilt');
      await mirror(engine, 'notes/unbuilt', 'Buoy reworded BUOYENTRY', `fact_id=${id}`);
      await published(engine);
      await engine.executeRaw("UPDATE pages SET text_projection_revision=NULL WHERE slug='notes/unbuilt'");
      await engine.executeRaw("DELETE FROM page_projection_jobs WHERE slug='notes/unbuilt'");
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), now = brain.engine;
      const lines = await linesOf(now, await purge(now, id));
      const replay = await replayPurges(restored, { lines: lines.filter(l => l.kind === 'intent'), archivedAt, apply: true });
      expect({ state: replay.state, exit: purgeReplayExitCode(replay), shown: [...await shown(restored, 'BUOYTOKEN'), ...await shown(restored, 'BUOYENTRY')] }).toEqual({ state: 'unverified', exit: 19, shown: [] });
    }), 120_000);

    test('a page purge is replayed as complete whether or not its page states a fact; one that may not have finished names a command that finishes it', () => withEnv(env, async () => {
      const { engine } = brain;
      await engine.executeRaw("INSERT INTO sources(id,name) VALUES('pages-src','Pages') ON CONFLICT DO NOTHING");
      for (const slug of ['notes/plain-page', 'notes/plain-open']) await inline(engine, slug, `PLAINTOKEN ${slug}.`, 'pages-src');
      await published(engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), now = brain.engine;
      const drop = async (slug: string) => {
        const { revision } = await call(now, 'get_page', { slug }, 'pages-src');
        return linesOf(now, await call(now, 'delete_page', { slug, purge: true, expected_revision: revision, request_id: randomUUID() }, 'pages-src'));
      };
      const lines = [...await drop('notes/plain-page'), ...(await drop('notes/plain-open')).filter(l => l.kind === 'intent')];
      await inline(now, 'notes/plain-later', 'PLAINTOKEN later.', 'pages-src');
      const later = await drop('notes/plain-later');
      const replay = await replayPurges(restored, { lines: [...lines, ...later], archivedAt, apply: true });
      expect(replay.replays.map(r => [r.outcome, r.slug, r.absent])).toEqual([['complete', undefined, undefined], ['unverified', 'notes/plain-open', undefined], ['partial', 'notes/plain-later', true]]);
      expect(purgeReplayExitCode(replay)).toBe(19);
      const notes = purgeReplayNotes(replay);
      expect(notes).toHaveLength(3);
      expect(notes[2]).toMatch(/^Source pages-src is closed until you open it: .*run gbrain beliefs open at a terminal/);
      expect(notes[0]).toContain('To finish it, run gbrain delete notes/plain-open --source pages-src --purge --dry-run and then the command it prints.');
      expect(notes[1]).toContain('did not find page notes/plain-later');
      expect(await asRestored(root, restored, async () => call(restored, 'delete_page', { slug: 'notes/plain-open', source_id: 'pages-src', purge: true, expected_revision: (await restored.readPageSnapshot('notes/plain-open', { sourceId: 'pages-src' }))!.revision, request_id: randomUUID() }, 'pages-src'))).toMatchObject({ status: 'purged' });
      expect(await restored.executeRaw("SELECT slug FROM pages WHERE source_id='pages-src'")).toEqual([]);
    }), 120_000);

    test('an engine migration copies no timeline entry linked to a purged fact', () => withEnv(env, async () => {
      const { engine } = brain, target = await openCopyableBrain(kind, root);
      try {
        const id = await remember(engine, 'Acme Example docked a KAYAK.');
        await purge(engine, id);
        await inline(engine, 'events/kayak');
        for (const event of ["(SELECT id FROM pages WHERE slug='events/kayak')", 'NULL::integer']) for (const n of [id, `${id}0`]) {
          await engine.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary,detail,event_page_id) SELECT id,$3::date,'event_fact',$1,$2,${event} FROM pages WHERE slug='notes/one'`,
            [`KAYAKTOKEN ${event === 'NULL::integer' ? 'plain' : 'event'} ${n === id ? 'purged' : 'kept'}`, `fact_id=${n}`, n === id ? '2026-12-21' : '2026-12-20']);
        }
        await copyMigrationSources(engine, target.engine);
        await copyMigrationPages(engine, target.engine, await engine.listAllPageRefs(), { markCompleted() {}, save() {}, completedCount: 0 } as never, { chunks: 0, tags: 0, timeline_entries: 0, raw_data: 0 }, { tick() {} } as never);
        await copyMigrationEventTimeline(engine, target.engine, new Set());
        await copyMigrationFacts(engine, target.engine);
        await copyMigrationConfig(engine, target.engine);
        expect(await summaries(target.engine, 'KAYAKTOKEN')).toEqual(['KAYAKTOKEN event kept', 'KAYAKTOKEN plain kept']);
      } finally {
        await engine.executeRaw("DELETE FROM timeline_entries WHERE summary LIKE 'KAYAKTOKEN%'");
        await target.close();
      }
    }), 180_000);

    test('a folder that states the fact is withheld from --status too, which has only the ids', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example hid the sapphire.', id = await remember(engine, fact), slug = 'acme-example-hid-the-sapphire/memo', files = join(root, `folders-${kind}`, 'acme-example-hid-the-sapphire');
      await inline(engine, slug, bullet('Gem reworded', `fact_id=${id}`));
      await remember(engine, fact, { entity: slug });
      mkdirSync(join(files, 'acme-example-hid-the-sapphire'), { recursive: true });
      writeFileSync(join(files, 'acme-example-hid-the-sapphire', 'note.md'), `fact_id=${id}\n${fact}\n`);
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [files]);
      try {
        const done = await purge(engine, id);
        rmSync(files, { recursive: true });
        for (const said of [done, await call(engine, 'purge_fact', { status: true, request_id: done.request_id }), await call(engine, 'purge_fact', { status: true, request_id: done.request_id, match: fact })]) {
          expect(said.places.map((p: Outcome) => p.place)).toContain('pages');
          expect(JSON.stringify([said.places, said.separate_facts, said.message, said.next]).toLowerCase()).not.toContain('sapphire');
        }
        expect((await engine.executeRaw<{ said: string }>("SELECT value AS said FROM config WHERE key LIKE 'purge_fact.check.%'")).map(r => r.said).join('').toLowerCase()).not.toContain('sapphire');
      } finally { await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'"); await engine.executeRaw('DELETE FROM pages WHERE slug=$1', [slug]); }
    }), 60_000);

    test('no receipt states the fact through a file name, or names a private record about someone else; a remote caller gets neither', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example mislaid the ledger.', files = join(root, `files-${kind}`);
      await inline(engine, 'people/private-example');
      const kept = await remember(engine, fact, { entity: 'people/private-example', visibility: 'private' });
      const id = await remember(engine, fact);
      mkdirSync(join(files, 'notes'), { recursive: true });
      writeFileSync(join(files, 'notes', 'acme-example-mislaid-the-ledger.md'), 'Nothing here.\n\nAcme Example mislaid the ledger.\n');
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [files]);
      try {
        const done = await purge(engine, id), status = await call(engine, 'purge_fact', { status: true, request_id: done.request_id });
        for (const said of [done, status]) {
          expect(said.places.find((p: Outcome) => p.place === 'page_files').where).toEqual(['notes/(a name that states the fact)']);
          expect(said.message).toContain(`a separate fact about a private record (fact ${kept})`);
          expect(said.separate_facts).toEqual([{ id: kept, about: null }]);
          expect(said.next.join('\n')).toContain(`gbrain forget ${kept} --purge --dry-run`);
          expect(said.message).toContain('This is a targeted deletion, not a full erasure');
          const text = JSON.stringify([said.message, said.next, said.places]);
          for (const never of ['private-example', 'mislaid', 'ledger']) expect({ never, said: text.includes(never) }).toEqual({ never, said: false });
        }
        // The owner's next command shows whose record it is; nothing about it is stored with the purge.
        expect((await cli(engine, [String(kept), '--purge', '--dry-run'])).out).toContain('subject people/private-example, private');
        const stored = await engine.executeRaw<{ said: string }>("SELECT outcome::text AS said FROM persistence_requests WHERE request_id=$1::uuid UNION ALL SELECT value FROM config WHERE key LIKE 'purge_fact.%'", [done.request_id]);
        expect(stored.length).toBeGreaterThan(1);
        for (const { said } of stored) for (const never of ['private-example', 'separate', `"id":${kept}`]) expect(said).not.toContain(never);
        const remote = await call(engine, 'get_write_request', { request_id: done.request_id }, 'default', true).then(JSON.stringify, (error: Error) => JSON.stringify({ ...error, message: error.message }));
        for (const never of ['private', 'separate', `fact ${kept}`]) expect(remote).not.toContain(never);
        for (const params of [{ status: true, request_id: done.request_id }, { id, dry_run: true }, { match: fact }]) {
          const refused = await call(engine, 'purge_fact', params, 'default', true).then(() => null, (error: Error) => JSON.stringify({ ...error, message: error.message }));
          expect(refused).toBeString();
          for (const never of ['private-example', 'a private record', 'mislaid', 'separate fact', `fact ${kept}`]) expect(refused).not.toContain(never);
        }
      } finally { await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'"); }
    }), 60_000);
  });
}

test('a real PGLite backup file from before a Git rename and sync, restored after the purge, keeps neither the fact nor its linked entry', async () => {
  const source = 'unseen-restore', fact = 'Acme Example stored FILETOKEN offsite.';
  await withFileBeliefBrain(source, async fb => {
    const archive = join(fb.home, 'before.gbrain-backup');
    const id = await fb.open(async b => {
      await b.put('people/alice-example', page('people/alice-example'));
      await b.put('notes/one', page('notes/one'));
      const saved = await remember(b.engine, fact, { sourceId: source });
      await mirror(b.engine, 'notes/one', 'Storage reworded FILEENTRY', `fact_id=${saved}`, source);
      await published(b.engine);
      return saved;
    });
    await createPgliteBackup({ root: fb.home, output: archive });
    await fb.open(async b => {
      const git = (...args: string[]) => execFileSync('git', ['-C', b.root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'ignore' });
      const sync = () => performManagedSync(b.engine, { sourceId: source, noPull: true });
      await b.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'pages'); await sync();
      git('mv', 'people/alice-example.md', 'people/alice-example-lee.md'); git('commit', '-qm', 'rename');
      await sync();
      expect((await b.engine.executeRaw<{ entity_slug: string }>('SELECT entity_slug FROM facts WHERE id=$1', [id])).map(r => r.entity_slug)).toEqual(['people/alice-example-lee']);
      await purge(b.engine, id, source);
    });
    const restore = async (name: string, check: (result: Awaited<ReturnType<typeof restorePgliteBackup>>, engine: BrainEngine) => Promise<void>) => {
      const into = join(fb.home, name), result = await withoutOriginal(fb.home, () => restorePgliteBackup({ archive, into }));
      const { brain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), source, join(into, 'content'));
      try { await check(result, brain.engine); } finally { await close(); }
    };
    await restore('restored', async (result, engine) => {
      expect({ facts: await factRows(engine, fact), entries: await summaries(engine, 'FILEENTRY'), shown: await shown(engine, 'FILETOKEN', source) }).toEqual({ facts: 0, entries: [], shown: [] });
      expect({ state: result.purge_replay.state, text: result.purge_replay.text_elsewhere, exit: purgeReplayExitCode(result.purge_replay) }).toEqual({ state: 'complete', text: 'incomplete', exit: 0 });
      expect(result.reconnect_required.join('\n')).toContain('This is not a full erasure');
      // The source's files came back unconnected, with the fact in them.
      expect(result.purge_replay.places).toContainEqual(expect.objectContaining({ place: 'page_files', status: 'found', where: ['people/alice-example.md'] }));
    });
    // The process died before the purge's end was recorded.
    const mirrorFile = join(fb.home, '.gbrain', PURGE_MIRROR_FILE), lines = readFileSync(mirrorFile, 'utf8').trimEnd().split('\n');
    writeFileSync(mirrorFile, `${lines.filter(l => JSON.parse(l).kind === 'intent').join('\n')}\n`, { mode: 0o600 });
    await restore('unproven', async (result, engine) => {
      expect({ state: result.purge_replay.state, exit: purgeReplayExitCode(result.purge_replay) }).toEqual({ state: 'unverified', exit: 19 });
      expect(result.reconnect_required.join('\n')).toContain(`gbrain forget ${id} --purge`);
      expect({ facts: await factRows(engine, fact), shown: [...await shown(engine, 'FILETOKEN', source), ...await shown(engine, 'FILEENTRY', source)] }).toEqual({ facts: 1, shown: [] });
    });
  });
}, 300_000);

test('a real PGLite backup file: the file of a purged page that comes back with the folder of its source is named', async () => {
  const source = 'unseen-files', slug = 'notes/plain-page';
  await withFileBeliefBrain(source, async fb => {
    const archive = join(fb.home, 'before.gbrain-backup'), folder = join(fb.home, 'outside', 'wiki'), text = page(slug, 'PLAINFILE words.');
    mkdirSync(join(folder, 'notes'), { recursive: true });
    writeFileSync(join(folder, `${slug}.md`), text);
    writeFileSync(join(folder, 'notes/kept.md'), page('notes/kept', 'Kept words.'));
    await fb.open(async b => {
      await b.put(slug, text);
      await b.engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [source, folder]);
    });
    await createPgliteBackup({ root: fb.home, output: archive });
    await fb.open(async b => {
      const { revision } = await call(b.engine, 'get_page', { slug }, source);
      await call(b.engine, 'delete_page', { slug, purge: true, expected_revision: revision, request_id: randomUUID() }, source);
    });
    const into = join(fb.home, 'restored'), done = await restorePgliteBackup({ archive, into }), notes = done.reconnect_required.join('\n');
    expect(readFileSync(join(into, 'restored-sources', source, `${slug}.md`), 'utf8')).toContain('PLAINFILE');
    expect({ state: done.purge_replay.state, text: done.purge_replay.text_elsewhere, places: done.purge_replay.places?.map(({ place, where }) => ({ place, where })) })
      .toEqual({ state: 'complete', text: 'incomplete', places: [{ place: 'page_files', where: [`${slug}.md`] }] });
    expect(notes).toContain(`the file ${slug}.md of a purged page, which the backup put back in the folder of source ${source}`);
    expect(notes).not.toContain('notes/kept.md');
  });
}, 300_000);

test('a real PGLite backup file: a purged page that states no fact is replayed as complete, and the command for an unfinished one works in the restored brain', async () => {
  const source = 'unseen-pages', slug = 'notes/plain-page';
  await withFileBeliefBrain(source, async fb => {
    const archive = join(fb.home, 'before.gbrain-backup');
    await fb.open(b => b.put(slug, page(slug, 'PLAINFILE words.')));
    await createPgliteBackup({ root: fb.home, output: archive });
    await fb.open(async b => {
      const { revision } = await call(b.engine, 'get_page', { slug }, source);
      await call(b.engine, 'delete_page', { slug, purge: true, expected_revision: revision, request_id: randomUUID() }, source);
    });
    const done = await restorePgliteBackup({ archive, into: join(fb.home, 'restored') });
    expect({ state: done.purge_replay.state, exit: purgeReplayExitCode(done.purge_replay), notes: purgeReplayNotes(done.purge_replay) }).toEqual({ state: 'complete', exit: 0, notes: [expect.stringContaining(`the file ${slug}.md of a purged page, which the backup put back in the folder of source ${source}`)] });
    const mirrorFile = join(fb.home, '.gbrain', PURGE_MIRROR_FILE), lines = readFileSync(mirrorFile, 'utf8').trimEnd().split('\n');
    writeFileSync(mirrorFile, `${lines.filter(l => JSON.parse(l).kind === 'intent').join('\n')}\n`, { mode: 0o600 });
    const into = join(fb.home, 'unproven'), open = await withoutOriginal(fb.home, () => restorePgliteBackup({ archive, into }));
    expect({ state: open.purge_replay.state, exit: purgeReplayExitCode(open.purge_replay) }).toEqual({ state: 'unverified', exit: 19 });
    const command = /run gbrain (delete .* --dry-run) and then the command it prints\./.exec(open.reconnect_required.join('\n'))![1]!.split(' ');
    const child = { ...process.env, HOME: into, GBRAIN_HOME: into };
    for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'OPENAI_API_KEY', 'VOYAGE_API_KEY', 'ANTHROPIC_API_KEY'] as const) delete (child as Record<string, string | undefined>)[name];
    const shown = spawnSync(process.execPath, [resolve('src/cli.ts'), ...command, '--json'], { env: child, encoding: 'utf8', timeout: 120_000 });
    const ran = spawnSync(process.execPath, [resolve('src/cli.ts'), ...String(JSON.parse(shown.stdout).command).split(' ').slice(1)], { env: child, encoding: 'utf8', timeout: 120_000 });
    expect({ code: ran.status, said: ran.status ? `${ran.stdout}\n${ran.stderr}` : '' }).toEqual({ code: 19, said: ran.status === 19 ? `${ran.stdout}\n${ran.stderr}` : '' });
    expect(ran.stdout).toContain('The page is deleted');
    const { brain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), source, join(into, 'content'));
    try { expect(await brain.engine.executeRaw('SELECT 1 FROM pages WHERE slug=$1', [slug])).toEqual([]); } finally { await close(); }
  });
}, 300_000);
