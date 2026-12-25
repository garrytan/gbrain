/**
 * A fact purge and its replay act on the purged fact and nothing else, whatever happened to names, visibility, requests or the
 * purge record in between.
 *
 * 1. Protects: (a) a replay finds the purged fact by identity (recorded id, or the page the purge recorded): a name that
 *    changed hands deletes no one else's fact, a visibility change does not bring the fact back, and a row that only matches
 *    by name is hidden, never deleted, with exit 19. (b) A shown preview covers each entry as it was, with what goes with it.
 *    (c) A repeated request id finishes only its own cleanup, never runs with other input, and names one purge after a restore
 *    too. (d) No output or record repeats the fact, through a file name, a folder or a reason. (e) A damaged, cut off, emptied
 *    or lost purge record is noticed, every whole line of it is applied, and the next purge starts on a line of its own.
 *    A page purge follows the same rule. (f) The commands the messages print work as printed.
 * 2. Fails when: a restore or repeat deletes, hides or shows a fact it should not, or reports 0 for something it cannot say.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt); (e) and (f) on PGLite with real backup files.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Check } from '../src/commands/doctor.ts';
import { beliefLedgerEntry } from '../src/commands/doctor/checks/belief-ledger.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { extractTimelineFromDB } from '../src/commands/extract-timeline-db.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { purgeLinesFromDatabase, PURGE_LAST_FILE, PURGE_MIRROR_FILE, purgeMirrorPath, purgeReplayExitCode, purgeReplayNotes, readPurgeMirror, readPurgeRecord, replayPurges, type PurgeMirrorLine } from '../src/core/belief/purge-mirror.ts';
import { openCli } from '../src/commands/beliefs-hidden.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { tightenDatabaseFactVisibility, tightenFencedFactVisibility } from '../src/core/engine-sql/repair-applies.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { __setDerivationSweepLimitsForTests } from '../src/core/page-body/segment-derive.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { openFileBeliefBrain, withFileBeliefBrain, type FileBeliefBrain } from './helpers/belief-ledger.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { openCopyableBrain, type CopyableBrain } from './helpers/copyable-brain.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { withoutOriginal } from './helpers/purge-restored.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

type Outcome = Record<string, any>;
const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-identity-'));
const baseEnv = { GBRAIN_HOME: join(root, 'home'), OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };

const call = (engine: BrainEngine, name: string, params: Record<string, unknown>, sourceId = 'default') => operations.find(o => o.name === name)!.handler({
  engine, config: {}, sourceId, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} },
} as unknown as OperationContext, params) as Promise<Outcome>;
const page = (slug: string, body = 'Body.') => `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\n${body}\n`;
const inline = (engine: BrainEngine, slug: string, body?: string) => importFromContent(engine, slug, page(slug, body), { noEmbed: true, sourceId: 'default' });
async function remember(engine: BrainEngine, fact: string, entity: string, visibility = 'world', sourceId = 'default'): Promise<number> {
  const saved = await call(engine, 'remember', { entity, fact, provenance: 'test', visibility, request_id: randomUUID() }, sourceId);
  return Number(saved.fact_id ?? saved.id);
}
const link = (engine: BrainEngine, slug: string, summary: string, id: number, sourceId = 'default') =>
  engine.addTimelineEntriesBatch([{ slug, date: '2026-12-22', source: 'event_fact', summary, detail: `fact_id=${id}`, source_id: sourceId }]);
const summaries = async (engine: BrainEngine, token: string) => (await engine.executeRaw<{ summary: string }>('SELECT summary FROM timeline_entries WHERE summary LIKE $1 ORDER BY 1', [`%${token}%`])).map(r => r.summary);
const factIds = async (engine: BrainEngine, fact: string) => (await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 ORDER BY id', [fact])).map(r => Number(r.id));
async function published(engine: BrainEngine): Promise<void> {
  startPersistenceConsumer(engine, {} as never);
  for (const until = Date.now() + 20_000; Date.now() < until; await Bun.sleep(50)) {
    if (!(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind='withdrawal-mirror' AND state<>'committed'")).length) return;
  }
  throw new Error('withdrawal mirrors did not publish');
}
const dryRun = (engine: BrainEngine, id: number, sourceId = 'default') => call(engine, 'purge_fact', { id, dry_run: true }, sourceId);
const confirmed = (id: number, dry: Outcome, request_id: string = randomUUID()) => ({ id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id });
async function purge(engine: BrainEngine, id: number, sourceId = 'default'): Promise<Outcome> {
  await published(engine);
  return call(engine, 'purge_fact', confirmed(id, await dryRun(engine, id, sourceId)), sourceId);
}
/** The purge's own lines, as a replay from the pre-restore database reads them. */
async function linesOf(engine: BrainEngine, done: Outcome): Promise<PurgeMirrorLine[]> {
  const [{ id }] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id=$1::uuid', [done.request_id]) as [{ id: string }];
  return (await purgeLinesFromDatabase(engine)).filter(l => l.request === id);
}
/** What a user can still get of a fact in this brain. */
async function shown(engine: BrainEngine, token: string, entity: string, sourceId = 'default'): Promise<string[]> {
  const found: string[] = [];
  if ((await engine.searchKeyword(token, { sourceId })).length) found.push('search');
  for (const params of [{ query: token, limit: 10 }, { entity, limit: 50 }]) if (JSON.stringify(await call(engine, 'recall', params, sourceId)).includes(token)) found.push(`recall ${Object.keys(params)[0]}`);
  return found;
}
/** The environment of a gbrain command in the brain home `home`, without keys. */
function cliEnv(home: string): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'OPENAI_API_KEY', 'VOYAGE_API_KEY', 'ANTHROPIC_API_KEY']) delete child[name];
  return child;
}
const refusal = (promise: Promise<unknown>) => promise.then(() => 'accepted', (error: { canonical?: string; code?: string }) => error.canonical ?? error.code);

afterEach(() => { installFaultHook(undefined); __setDerivationSweepLimitsForTests(null); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const kind of testBackends()) {
  describe(`fact purge by identity (${kind})`, () => {
    // A brain of its own keeps a record of its own.
    const brainHome = join(root, `home-${kind}`), env = { ...baseEnv, GBRAIN_HOME: brainHome };
    let brain: CopyableBrain;
    beforeAll(() => withEnv(env, async () => {
      brain = await openCopyableBrain(kind, root);
      await registerLocalWriter(brain.engine, 'cli');
      for (const slug of ['people/alice-example', 'people/bob-example', 'notes/one', 'notes/two']) await inline(brain.engine, slug);
    }), 180_000);
    afterAll(() => withEnv(env, () => brain?.close()), 120_000);
    /** A backup of the brain as it is now, then `change` in the live brain and a purge of `id`, then the replay in the backup. */
    async function restoreAfter(id: number | (() => Promise<number>), change: () => Promise<unknown> = async () => undefined, edit: (lines: PurgeMirrorLine[]) => PurgeMirrorLine[] = lines => lines) {
      await published(brain.engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy();
      await change();
      const done = await purge(brain.engine, typeof id === 'number' ? id : await id());
      const lines = edit(await linesOf(brain.engine, done));
      return { restored, done, lines, again: () => replayPurges(restored, { lines, archivedAt, apply: true }), replay: await replayPurges(restored, { lines, archivedAt, apply: true }) };
    }

    test('names swapped after the backup: the replay deletes the purged fact and keeps the other person\'s identical one, with its entry', () => withEnv(env, async () => {
      const fact = 'Acme Example signed the LEASETOKEN.';
      for (const slug of ['people/carol-example', 'people/dan-example']) await inline(brain.engine, slug);
      const gone = await remember(brain.engine, fact, 'people/carol-example'), kept = await remember(brain.engine, fact, 'people/dan-example');
      await link(brain.engine, 'notes/one', 'Purged LEASEENTRY', gone);
      await link(brain.engine, 'notes/two', 'Kept LEASEENTRY', kept);
      const { restored, replay } = await restoreAfter(gone, async () => {
        await brain.engine.updateSlug('people/dan-example', 'people/erin-example', { sourceId: 'default' });
        await brain.engine.updateSlug('people/carol-example', 'people/dan-example', { sourceId: 'default' });
      });
      expect({ facts: await factIds(restored, fact), entries: await summaries(restored, 'LEASEENTRY') }).toEqual({ facts: [kept], entries: ['Kept LEASEENTRY'] });
      expect(await shown(restored, 'LEASETOKEN', 'people/dan-example')).toContain('recall entity');
      expect(await shown(restored, 'LEASETOKEN', 'people/carol-example')).not.toContain('recall entity');
      expect({ state: replay.state, exit: purgeReplayExitCode(replay), withheld: replay.replays[0]!.withheld }).toEqual({ state: 'complete', exit: 0, withheld: undefined });
      await expect(remember(restored, fact, 'people/carol-example')).rejects.toThrow('purged_content');
      expect(await remember(restored, fact, 'people/dan-example')).toBeGreaterThan(0);
    }), 180_000);

    test('a fact whose visibility was tightened after the backup is deleted there too, and cannot be saved again as it was', () => withEnv(env, async () => {
      const fact = 'Acme Example moved a FOLDERTOKEN.', id = await remember(brain.engine, fact, 'people/alice-example');
      await link(brain.engine, 'notes/one', 'Folder FOLDERENTRY', id);
      const { restored, replay, done } = await restoreAfter(id, async () => {
        const [{ row_num }] = await brain.engine.executeRaw<{ row_num: number | null }>('SELECT row_num FROM facts WHERE id=$1', [id]) as [{ row_num: number | null }];
        expect(await brain.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => row_num === null ? tightenDatabaseFactVisibility(tx.executeRaw.bind(tx), 'default', [id])
          : tightenFencedFactVisibility(tx.executeRaw.bind(tx), 'default', id, Number(row_num)), TEST_WRITE_ATTRIBUTION))).toBeTruthy();
      });
      expect(done.purge.visibility).toBe('private');
      expect({ facts: await factIds(restored, fact), entries: await summaries(restored, 'FOLDERENTRY'), shown: await shown(restored, 'FOLDERTOKEN', 'people/alice-example') }).toEqual({ facts: [], entries: [], shown: [] });
      expect({ state: replay.state, exit: purgeReplayExitCode(replay) }).toEqual({ state: 'complete', exit: 0 });
      await expect(remember(restored, fact, 'people/alice-example')).rejects.toThrow('purged_content');
    }), 180_000);

    test('a backup row that only matches the purged fact by name is hidden and named, never deleted, and can be kept by saving it in other words', () => withEnv(env, async () => {
      const fact = 'Acme Example rented a PIERTOKEN.', entity = 'people/faye-example';
      await inline(brain.engine, entity);
      const here = await remember(brain.engine, fact, entity);
      const { restored, replay, again } = await restoreAfter(here, undefined, lines => lines.map(l => l.kind === 'intent' ? { ...l, fact_ids: [987_654], facts: l.facts.map(f => ({ ...f, page_id: 987_654 })) } : l));
      expect({ facts: await factIds(restored, fact), shown: await shown(restored, 'PIERTOKEN', entity) }).toEqual({ facts: [here], shown: [] });
      expect({ state: replay.state, exit: purgeReplayExitCode(replay), withheld: replay.replays[0]!.withheld }).toEqual({ state: 'partial', exit: 19, withheld: [here] });
      expect(purgeReplayNotes(replay)[0]).toContain(`as fact ${here}, which may be the purged one or another one`);
      expect(purgeReplayNotes(replay).join('\n')).not.toContain('are deleted');
      expect(purgeReplayExitCode(await again())).toBe(19);
      await remember(restored, 'A PIERTOKEN was rented by Acme Example.', entity);
      expect(await shown(restored, 'PIERTOKEN', entity)).toContain('recall entity');
      expect(purgeReplayNotes(replay).join('\n')).toContain('run gbrain beliefs open at a terminal');
    }), 180_000);

    test('a take with the same words does not pass for the purged fact: exit 19, also when the replay is repeated', () => withEnv(env, async () => {
      const fact = 'Acme Example built ten doors.';
      await brain.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("INSERT INTO takes(page_id,row_num,claim,kind,holder) SELECT id,7,$1,'fact','brain' FROM pages WHERE slug='people/alice-example'", [fact]), TEST_WRITE_ATTRIBUTION));
      const { restored, replay, again } = await restoreAfter(() => remember(brain.engine, fact, 'people/alice-example'));
      expect(await restored.executeRaw('SELECT 1 FROM takes WHERE claim=$1', [fact])).toEqual([]);
      const second = await again();
      expect([replay, second].map(r => [r.state, purgeReplayExitCode(r)])).toEqual([['partial', 19], ['partial', 19]]);
      for (const r of [replay, second]) {
        expect(purgeReplayNotes(r).join('\n')).toContain('did not find the fact of purge');
        expect(purgeReplayNotes(r).join('\n')).not.toContain('are deleted');
      }
    }), 180_000);

    test('a purge a replay could apply only in part stays so in every later replay, and doctor names it', () => withEnv(env, async () => {
      const slug = 'notes/half';
      await inline(brain.engine, slug);
      const id = await remember(brain.engine, 'Acme Example rented a crane.', 'people/alice-example');
      await published(brain.engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), { engine } = brain;
      await restored.executeRaw('DROP TABLE derivation_inputs CASCADE');
      const fact = await purge(engine, id), { revision } = await call(engine, 'get_page', { slug }), whole = await call(engine, 'delete_page', { slug, purge: true, expected_revision: revision, request_id: randomUUID() });
      const lines = [...await linesOf(engine, fact), ...await linesOf(engine, whole)], names = [fact.request_id, whole.request_id].sort();
      const doctor = async () => (await beliefLedgerEntry.run({ engine: restored, tier: 'standard', doFix: false, dryRun: false } as unknown as DoctorContext) as Check[])[0]!;
      expect((await doctor()).status).not.toBe('warn');
      for (const time of ['first', 'second', 'third']) {
        const replay = await replayPurges(restored, { lines, archivedAt, apply: true });
        expect({ time, state: replay.state, exit: purgeReplayExitCode(replay), partial: replay.replays.map(r => r.request_id).sort() }).toEqual({ time, state: 'partial', exit: 19, partial: names });
        const check = await doctor();
        expect({ time, status: check.status, named: names.every(n => check.message.includes(n)) }).toEqual({ time, status: 'warn', named: true });
      }
    }), 180_000);

    test('a page purge stays true after a restore: with the whole record the page is gone and stays out, and with a missing or damaged one the restore says it cannot confirm it', () => withEnv(env, async () => {
      const slug = 'notes/ledger-room', text = 'The LEDGERROOM is on the third floor.', { engine } = brain, home = join(brainHome, '.gbrain');
      await inline(engine, slug, text);
      const fact = 'Acme Example locked the LEDGERROOM.';
      await remember(engine, fact, slug);
      await published(engine);
      const archivedAt = new Date().toISOString(), copies = { whole: await brain.copy(), missing: await brain.copy(), damaged: await brain.copy() };
      const { revision } = await call(brain.engine, 'get_page', { slug }), done = await call(brain.engine, 'delete_page', { slug, purge: true, expected_revision: revision, request_id: randomUUID() });
      expect({ status: done.status, deleted: done.page_deleted, completion: done.completion }).toEqual({ status: 'purged', deleted: true, completion: 'incomplete' });
      const record = readFileSync(join(home, PURGE_MIRROR_FILE), 'utf8'), own = record.trimEnd().split('\n').findIndex(l => l.includes(done.request_id));
      for (const [name, restored] of Object.entries(copies)) {
        const at = join(root, `record-${name}-${randomUUID()}`);
        mkdirSync(at);
        copyFileSync(join(home, PURGE_LAST_FILE), join(at, PURGE_LAST_FILE));
        const lines = record.trimEnd().split('\n');
        if (name === 'damaged') lines[own] = lines[own]!.slice(0, lines[own]!.indexOf('"source_id"'));
        if (name !== 'missing') writeFileSync(join(at, PURGE_MIRROR_FILE), `${lines.join('\n')}\n`);
        const read = readPurgeRecord(join(at, PURGE_MIRROR_FILE)), replay = await replayPurges(restored, { lines: read.lines, record: read, archivedAt, apply: true });
        const found = { name, state: replay.state, exit: purgeReplayExitCode(replay), pages: (await restored.executeRaw('SELECT 1 FROM pages WHERE slug=$1', [slug])).length, facts: (await factIds(restored, fact)).length, search: (await restored.searchKeyword('LEDGERROOM', { sourceId: 'default' })).length > 0 };
        if (name === 'whole') {
          expect(found).toEqual({ name, state: 'complete', exit: 0, pages: 0, facts: 0, search: false });
          await expect(inline(restored, 'notes/other-room', text.replace('LEDGERROOM', 'STAIRWELL'))).resolves.toBeDefined();
          await expect(inline(restored, slug, text)).rejects.toThrow('purged_content');
          await expect(remember(restored, fact, slug)).rejects.toThrow('purged_content');
        } else {
          expect(found).toEqual({ name, state: 'incomplete', exit: 19, pages: 1, facts: 1, search: true });
          expect(purgeReplayNotes(replay).join('\n')).toContain(done.request_id);
          expect(purgeReplayNotes(replay).join('\n')).toContain('is incomplete');
          expect(purgeReplayNotes(replay).join('\n')).not.toContain('LEDGERROOM');
        }
      }
    }), 300_000);

    test('after a restore hides the fact of an unproven purge, no later write files an entry linked to it', () => withEnv(env, async () => {
      const fact = 'Acme Example hung a LAMPTOKEN.', id = await remember(brain.engine, fact, 'people/alice-example');
      const { restored, replay } = await restoreAfter(id, undefined, lines => lines.filter(l => l.kind === 'intent'));
      expect(replay.replays[0]).toMatchObject({ outcome: 'unverified', withheld: [id] });
      await link(restored, 'notes/two', 'Lamp LAMPENTRY', id);
      expect(await summaries(restored, 'LAMPENTRY')).toEqual([]);
    }), 180_000);

    test('a request id used by a purge that a restore applied names no other purge there', () => withEnv(env, async () => {
      const id = await remember(brain.engine, 'Acme Example drew a circle.', 'people/alice-example'), kept = await remember(brain.engine, 'Acme Example drew a square.', 'people/bob-example');
      const { restored, done } = await restoreAfter(id);
      const { confirm_token } = await dryRun(restored, kept);
      expect(await refusal(call(restored, 'purge_fact', { id: kept, confirm: confirm_token, request_id: done.request_id }))).toBe('idempotency_conflict');
      expect(await factIds(restored, 'Acme Example drew a square.')).toEqual([kept]);
    }), 180_000);

    test('a preview covers each linked entry as it was shown, and what is deleted with it', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example planned a trial.', id = await remember(engine, fact, 'people/alice-example');
      await published(engine);
      const file = (depthSlug: string, summary: string) => engine.upsertEventProjection({ depthSlug, eventSlug: 'people/bob-example', date: '2026-12-22', summary, sourceId: 'default', detail: `fact_id=${id}` } as never);
      await file('notes/one', 'First TRIALENTRY');
      const moved = await dryRun(engine, id);
      await file('notes/two', 'Moved TRIALENTRY');
      const seen = await dryRun(engine, id);
      const [{ entry }] = await engine.executeRaw<{ entry: number }>('SELECT id AS entry FROM timeline_entries WHERE detail=$1', [`fact_id=${id}`]) as [{ entry: number }];
      await engine.executeRaw("INSERT INTO trust_proposals(action,source_id,target_table,target_id,before_state,proposer) VALUES('supersede_fact','default','timeline_entries',$1,'{}'::jsonb,'test')", [entry]);
      await engine.executeRaw("INSERT INTO write_gate_receipts(target_table,target_id,source_id,content_hash,tier,detector_version,verdict,reason_families,reasons) VALUES('timeline_entries',$1,'default','hash-a','verified',1,'flag','{}'::text[],'{}'::text[])", [String(entry)]);
      for (const old of [moved, seen]) expect(await refusal(call(engine, 'purge_fact', confirmed(id, old)))).toBe('revision_conflict');
      expect({ facts: await factIds(engine, fact), entries: await summaries(engine, 'TRIALENTRY') }).toEqual({ facts: [id], entries: ['Moved TRIALENTRY'] });
      const now = await dryRun(engine, id);
      expect(now.stores.find((s: Outcome) => s.store === 'mirrored_timeline_entries').detail).toBe('with 1 trust proposal(s) and 1 write-gate receipt(s) about them');
      await call(engine, 'purge_fact', confirmed(id, now));
      expect({ facts: await factIds(engine, fact), entries: await summaries(engine, 'TRIALENTRY') }).toEqual({ facts: [], entries: [] });
    }), 120_000);

    test('repeating a request finishes only its own cleanup, and other input under its id is refused', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example lost its key.';
      const old = await remember(engine, 'Acme Example joined the club.', 'people/alice-example');
      await published(engine);
      const first = confirmed(old, await dryRun(engine, old));
      await call(engine, 'purge_fact', first);
      const id = await remember(engine, fact, 'people/alice-example');
      await published(engine);
      for (const [n, excerpt] of [[1, 'Other notes.'], [2, fact]] as const) {
        const made = await createSegmentedPage(engine, { slug: `notes/swept-${n}`, truth: '# Other notes here.\n' });
        await engine.executeRaw(`INSERT INTO page_segment_derivations(page_id,pipeline,occurrence_id,pipeline_version,segment_sha256,context_hash,state,output)
          SELECT page_id,'links',occurrence_id,1,sha256,decode(repeat('cd',32),'hex'),'done',$2::text::jsonb FROM page_body_manifest WHERE page_id=$1`, [made.id, JSON.stringify({ excerpt })]);
        await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE id=$1', [made.id]);
      }
      const left = async () => (await engine.executeRaw("SELECT 1 FROM page_segment_derivations WHERE output->>'excerpt'=$1", [fact])).length;
      __setDerivationSweepLimitsForTests({ inlineMs: 0, batchRows: 1 });
      const mine = confirmed(id, await dryRun(engine, id));
      await call(engine, 'purge_fact', mine);
      __setDerivationSweepLimitsForTests(null);
      expect(await left()).toBe(1);
      expect(await call(engine, 'purge_fact', first)).toMatchObject({ replayed: true });
      expect(await left()).toBe(1);
      for (const other of [{ expected_revision: 'different' }, { vacuum: true }, { reason: 'another' }]) expect({ other, code: await refusal(call(engine, 'purge_fact', { ...mine, ...other })) }).toEqual({ other, code: 'idempotency_conflict' });
      expect(await left()).toBe(1);
      expect(await call(engine, 'purge_fact', mine)).toMatchObject({ replayed: true });
      expect(await left()).toBe(0);
    }), 120_000);

    test('two calls with one request id make one purge, and the later one reports it as done', () => withEnv(env, async () => {
      const { engine } = brain, id = await remember(engine, 'Acme Example shipped a clock.', 'people/alice-example');
      await published(engine);
      const params = confirmed(id, await dryRun(engine, id)), reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      let held = false;
      installFaultHook(async point => { if (point === 'purge:carrying_lookup' && !held) { held = true; reached.resolve(); await resume.promise; } });
      const running = call(engine, 'purge_fact', params);
      await reached.promise;
      try { await call(engine, 'purge_fact', params); } finally { resume.resolve(); }
      const later = await running;
      expect({ replayed: later.replayed, deleted: later.fact_deleted, removed: later.purge.removed.facts, stores: later.stores }).toEqual({ replayed: true, deleted: true, removed: 1, stores: undefined });
    }), 120_000);

    test('a private copy the purge leaves alone does not make it say that the fact is still stored', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example leased a vehicle.', id = await remember(engine, fact, 'people/alice-example'), kept = await remember(engine, fact, 'people/alice-example', 'private');
      const done = await purge(engine, id);
      await published(engine);
      expect(await factIds(engine, fact)).toEqual([kept]);
      const status = await call(engine, 'purge_fact', { status: true, request_id: done.request_id });
      expect({ deleted: status.fact_deleted, left: status.fingerprint_probe, exit: [10, 19].includes(status.exit_code) }).toEqual({ deleted: true, left: { facts: 0, takes: 0 }, exit: true });
      expect(status.separate_facts.map((f: Outcome) => f.id)).toEqual([kept]);
      expect(status.message).toMatch(new RegExp(`^The fact is deleted\\..*also saved as a separate fact about [^.]*\\(fact ${kept}\\), which this purge did not remove`, 's'));
    }), 120_000);

    // The kernel stops writes at a size only the purge record reaches here, in the middle of a line as a full disk does.
    test.skipIf(!Bun.which('prlimit'))('a purge that cannot record itself in full deletes nothing and leaves the record as it was', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example counted the crates.', id = await remember(engine, fact, 'people/alice-example'), path = purgeMirrorPath(), marker = join(dirname(path), PURGE_LAST_FILE);
      await link(engine, 'people/alice-example', 'Original FULLDISK', id);
      await published(engine);
      const kept = existsSync(path) ? readFileSync(path) : null, cap = (bytes: number | 'unlimited') => expect(spawnSync('prlimit', ['--pid', String(process.pid), `--fsize=${bytes}:`]).status).toBe(0), ignore = () => {};
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${kept ?? ''}${`${JSON.stringify({ kind: 'committed', request: randomUUID(), pad: 'x'.repeat(1 << 20) })}\n`.repeat(20)}`);
      const unchanged = async () => expect({ record: readFileSync(path).equals(before), last: existsSync(marker) && !statSync(marker).isDirectory() ? readFileSync(marker, 'utf8') : last, facts: await factIds(engine, fact), entries: await summaries(engine, 'FULLDISK') }).toEqual({ record: true, last, facts: [id], entries: ['Original FULLDISK'] });
      const before = readFileSync(path), { lines: { length: linesBefore }, lost: lostBefore } = readPurgeRecord(path), last = existsSync(marker) ? readFileSync(marker, 'utf8') : '';
      process.on('SIGXFSZ', ignore);
      try {
        const dry = await dryRun(engine, id);
        cap(before.length + 100);
        try { expect(await refusal(call(engine, 'purge_fact', confirmed(id, dry)))).toBe('purge_mirror_unwritable'); } finally { cap('unlimited'); }
        await unchanged();
        // The line fits, and the file that names the last purge cannot be written.
        rmSync(marker, { force: true });
        mkdirSync(marker);
        expect(await refusal(call(engine, 'purge_fact', confirmed(id, dry)))).toBe('purge_mirror_unwritable');
        await unchanged();
        rmSync(marker, { recursive: true });
        if (last) writeFileSync(marker, last);
        await purge(engine, id);
        expect(await factIds(engine, fact)).toEqual([]);
        const { damaged, lost, lines } = readPurgeRecord(path);
        expect({ damaged, lost, added: lines.slice(linesBefore).map(l => l.kind) }).toEqual({ damaged: [], lost: lostBefore, added: ['intent', 'committed'] });
      } finally {
        process.off('SIGXFSZ', ignore);
        const now = readFileSync(path).subarray(before.length);
        writeFileSync(path, Buffer.concat([kept ?? Buffer.alloc(0), now]));
        if (last) writeFileSync(marker, last); // Without the padding lines, whose purges the marker now names as lost.
      }
    }), 120_000);

    test('no preview, receipt or stored record repeats the fact through a file name, a folder that is gone, or the reason', () => withEnv(env, async () => {
      const { engine } = brain, fact = 'Acme Example chose a new vendor.', id = await remember(engine, fact, 'people/alice-example'), files = join(root, `named-${kind}`, 'acme-example-chose-a-new-vendor');
      mkdirSync(files, { recursive: true });
      writeFileSync(join(files, 'Acme Example chose a new vendor.md'), `- a line\n  fact_id=${id}\n`);
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [files]);
      // The page has a file, so once the folder is gone the answer has to name the folder it could not check.
      await engine.executeRaw("UPDATE pages SET source_path='people/alice-example.md' WHERE slug='people/alice-example'");
      try {
        await published(engine);
        const said: Outcome[] = [await dryRun(engine, id)];
        expect(said[0]!.places.find((p: Outcome) => p.place === 'page_files').where).toEqual(['(a name that states the fact)']);
        for (const dry_run of [true, false]) expect(await refusal(call(engine, 'purge_fact', { id, dry_run, confirm: said[0]!.confirm_token, reason: 'We said: acme example CHOSE a new vendor!', request_id: randomUUID() }))).toBe('invalid_params');
        said.push(await purge(engine, id));
        rmSync(files, { recursive: true });
        said.push(await call(engine, 'purge_fact', { status: true, request_id: said[1]!.request_id }), await call(engine, 'purge_fact', { status: true, request_id: said[1]!.request_id, match: fact }));
        for (const one of said.slice(2)) expect(one.not_checked.join()).toContain('the page folder is not on this machine');
        for (const one of said.slice(1)) expect(JSON.stringify([one.places, one.message, one.next, one.not_checked]).toLowerCase()).not.toMatch(/chose.a.new.vendor/);
        const stored = await engine.executeRaw<{ said: string }>("SELECT COALESCE(outcome::text,'')||COALESCE(intent::text,'') AS said FROM persistence_requests WHERE operation='purge_fact' UNION ALL SELECT value FROM config WHERE key LIKE 'purge_%' UNION ALL SELECT reason FROM fact_purges WHERE reason IS NOT NULL");
        expect(stored.map(r => r.said).join('\n').toLowerCase()).not.toMatch(/chose.a.new.vendor/);
      } finally { await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'"); await engine.executeRaw("UPDATE pages SET source_path=NULL WHERE slug='people/alice-example'"); }
    }), 120_000);

    test('a withheld take stays withheld and kept from others when its page is renamed, until the owner opens the source', () => withEnv(env, async () => {
      const { engine } = brain, take = 'Acme Example hid the RENAMECRATE.', old = 'people/dana-example', now = 'people/dana-moved';
      await inline(engine, old, `Body.\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 7 | ${take} | fact | brain | 0.5 |  |  |\n<!--- gbrain:takes:end -->`);
      if (!(await engine.executeRaw('SELECT 1 FROM takes WHERE claim=$1', [take])).length) await call(engine, 'takes_rebuild', { slug: old });
      await published(engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), live = brain.engine;
      const lines = (await linesOf(live, await purge(live, await remember(live, take, old)))).filter(l => l.kind === 'intent');
      const replay = () => replayPurges(restored, { lines, archivedAt, apply: true });
      expect((await replay()).replays[0]).toMatchObject({ outcome: 'unverified', withheld_takes: [{ slug: old, row: 7 }] });
      await restored.updateSlug(old, now, { sourceId: 'default' });
      const covered = async () => (await restored.executeRaw<{ prefix: string }>("SELECT prefix FROM access_pending_coverage WHERE source_id='default' ORDER BY 1")).map(r => r.prefix);
      expect(await covered()).toEqual(['']);
      const again = await replay();
      expect({ state: again.state, exit: purgeReplayExitCode(again), takes: again.replays[0]!.withheld_takes!.map(({ slug, row }) => ({ slug, row })) }).toEqual({ state: 'unverified', exit: 19, takes: [{ slug: now, row: 7 }] });
      expect(purgeReplayNotes(again).join('\n')).toContain(`take 7 on ${now}`);
      expect(await covered()).toEqual(['']);
      // A rebuild from the page makes the row active again, and deleting it opens nothing: only the owner does.
      await call(restored, 'takes_rebuild', { slug: now });
      expect({ state: (await replay()).state, covered: await covered() }).toEqual({ state: 'unverified', covered: [''] });
      await call(restored, 'takes_remove', { slug: now, row_num: 7 });
      expect({ state: (await replay()).state, covered: await covered() }).toEqual({ state: 'unverified', covered: [''] });
      await openCli(restored, undefined, { interactive: () => true, print: () => {}, ask: async () => 'open' });
      expect({ state: (await replay()).state, covered: await covered() }).toEqual({ state: 'none', covered: [] });
    }), 180_000);

    if (kind === 'postgres') test('an extraction that still reads the brain as it was before the purge fails instead of filing the entry again', () => withEnv(env, async () => {
      const { engine } = brain, id = await remember(engine, 'Acme Example stacked a crate.', 'people/alice-example'), second = new PostgresEngine();
      await inline(engine, 'notes/crate', `## Timeline\n\n- **2026-12-22** | event_fact — Original CRATEENTRY\n  fact_id=${id}`);
      await published(engine);
      const url = (await engine.executeRaw<{ db: string }>('SELECT current_database() AS db'))[0]!.db;
      assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
      const at = new URL(process.env.DATABASE_URL!); at.pathname = `/${url}`;
      await second.connect({ database_url: at.toString(), poolSize: 1 });
      try {
        await second.executeRaw('SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const begin = second.transaction.bind(second);
        let purged = false;
        second.transaction = ((fn: (tx: BrainEngine) => Promise<unknown>, ...rest: []) => begin(async tx => {
          const insert = tx.addTimelineEntriesBatch.bind(tx);
          tx.addTimelineEntriesBatch = async (...args) => { if (!purged) { purged = true; await purge(engine, id); } return insert(...args); };
          return fn(tx);
        }, ...rest)) as typeof second.transaction;
        await extractTimelineFromDB(second, { dryRun: false, jsonMode: false, quiet: true }).catch(() => undefined);
        expect(purged).toBe(true);
      } finally { await second.disconnect(); }
      expect(await summaries(engine, 'CRATEENTRY')).toEqual([]);
    }), 120_000);
  });
}

describe('the purge record on disk', () => {
  const source = 'record-src', gone = 'Acme Example stored FIRSTTOKEN offsite.', later = 'Acme Example stored LATERTOKEN offsite.', slug = 'notes/plain-page';
  const mirrorOf = (fb: FileBeliefBrain) => join(fb.home, '.gbrain', PURGE_MIRROR_FILE);
  /** Two facts and a page, a backup, then the first fact and the page are purged. */
  const setUp = async (fb: FileBeliefBrain) => {
    const archive = join(fb.home, 'before.gbrain-backup');
    const ids = await fb.open(async b => {
      await b.put('people/alice-example', page('people/alice-example'));
      await b.put(slug, page(slug, 'PLAINTOKEN words.'));
      const made = [await remember(b.engine, gone, 'people/alice-example', 'world', source), await remember(b.engine, later, 'people/alice-example', 'world', source)];
      await published(b.engine);
      return made;
    });
    await createPgliteBackup({ root: fb.home, output: archive });
    await fb.open(async b => {
      await purge(b.engine, ids[0]!, source);
      const { revision } = await call(b.engine, 'get_page', { slug }, source);
      await call(b.engine, 'delete_page', { slug, purge: true, expected_revision: revision, request_id: randomUUID() }, source);
      await published(b.engine);
    });
    return { archive, ids };
  };
  /** Restores without the original database, unless `beside`: then the restore can compare it with the record. */
  const restore = async (fb: FileBeliefBrain, archive: string, beside = false) => {
    const into = join(fb.home, `restored-${randomUUID()}`), run = () => restorePgliteBackup({ archive, into });
    const { purge_replay: replay, reconnect_required } = await (beside ? run() : withoutOriginal(fb.home, run));
    const { brain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), source, join(into, 'content'));
    try {
      return { into, said: reconnect_required.join('\n'), replay, exit: purgeReplayExitCode(replay), facts: [...await factIds(brain.engine, gone), ...await factIds(brain.engine, later)],
        pages: (await brain.engine.executeRaw('SELECT 1 FROM pages WHERE slug=$1', [slug])).length };
    } finally { await close(); }
  };

  test('a last line cut short is named, loses nothing else, the next purge starts a new line, and the restore says that a line is damaged', async () => {
    await withFileBeliefBrain(source, async fb => {
      const { archive, ids } = await setUp(fb), whole = readFileSync(mirrorOf(fb), 'utf8'), lines = whole.trimEnd().split('\n');
      expect(lines).toHaveLength(4);
      // Cut inside the last `committed` line's time: a damaged line finishes no purge, so its page stays, in a closed source.
      writeFileSync(mirrorOf(fb), whole.slice(0, -12));
      const cut = await restore(fb, archive);
      expect({ state: cut.replay.state, exit: cut.exit, facts: cut.facts, pages: cut.pages, closed: cut.replay.record?.closed }).toEqual({ state: 'incomplete', exit: 19, facts: [ids[1]!], pages: 1, closed: true });
      expect(cut.said).toContain('line 4 is damaged');
      const compared = await restore(fb, archive, true);
      expect({ exit: compared.exit, facts: compared.facts, record: compared.replay.record }).toEqual({ exit: 19, facts: [ids[1]!], record: { state: 'incomplete', damaged_lines: [4], damaged_requests: [], compared: true, closed: true } });
      // The same cut without the file that counts the purges.
      const marker = join(dirname(mirrorOf(fb)), PURGE_LAST_FILE), counted = readFileSync(marker, 'utf8');
      rmSync(marker);
      expect(await restore(fb, archive)).toMatchObject({ exit: 19, replay: { state: 'incomplete' }, facts: [ids[1]!], pages: 1 });
      writeFileSync(marker, counted);
      // A line of a purge nothing else names, cut short, then a purge by this version.
      const lost = randomUUID();
      writeFileSync(mirrorOf(fb), `${whole}{"kind":"intent","request":"${randomUUID()}","request_id":"${lost}","source_id":"${source}","sour`);
      await fb.open(async b => { await purge(b.engine, ids[1]!, source); });
      expect(readFileSync(mirrorOf(fb), 'utf8').split('\n').filter(l => l.startsWith('{"kind"'))).toHaveLength(7);
      expect(readPurgeMirror(mirrorOf(fb))!.filter(l => l.kind === 'intent')).toHaveLength(3);
      const damaged = await restore(fb, archive);
      expect({ state: damaged.replay.state, exit: damaged.exit, facts: damaged.facts, pages: damaged.pages }).toEqual({ state: 'incomplete', exit: 19, facts: [], pages: 0 });
      expect(damaged.said).toContain(`line 5 is damaged (purge ${lost})`);
      // An earlier version wrote on without a line break.
      writeFileSync(mirrorOf(fb), `${lines[0]!.slice(0, 40)}${whole}`);
      expect(await restore(fb, archive)).toMatchObject({ replay: { state: 'incomplete', record: { damaged_lines: [1] } }, exit: 19, facts: [ids[1]!], pages: 0 });
    });
  }, 400_000);

  test('a missing, empty or shortened record is an error when a purge was made, and a plain warning when nothing says so', async () => {
    await withFileBeliefBrain(source, async fb => {
      const never = join(fb.home, 'never.gbrain-backup');
      await fb.open(b => b.put('notes/empty', page('notes/empty')));
      await createPgliteBackup({ root: fb.home, output: never });
      const clean = await restore(fb, never);
      expect({ state: clean.replay.state, exit: clean.exit }).toEqual({ state: 'none', exit: 0 });
      expect(clean.said).toMatch(/This backup can't show what was purged after it was made\. Purges made after the archive \(20\d\d-[^)]+\) were not replayed: no purge mirror could be read .* so GBrain cannot tell whether there were any/);
      const { archive, ids } = await setUp(fb), whole = readFileSync(mirrorOf(fb), 'utf8'), marker = join(dirname(mirrorOf(fb)), PURGE_LAST_FILE), counted = readFileSync(marker, 'utf8');
      for (const [name, break_] of [['missing', () => rmSync(mirrorOf(fb))], ['empty', () => writeFileSync(mirrorOf(fb), '')], ['short', () => writeFileSync(mirrorOf(fb), whole.split('\n').slice(0, 2).join('\n'))]] as const) {
        break_();
        const back = await restore(fb, archive);
        expect({ name, state: back.replay.state, exit: back.exit, facts: back.facts, pages: back.pages }).toEqual({ name, state: 'incomplete', exit: 19, facts: name === 'short' ? [ids[1]!] : ids, pages: 1 });
        expect(back.said).toMatch(/The record of purges \(purge-events\.jsonl\) is incomplete: purge [\w-]+ is not in it any more/);
        // The original database knows both purges, so with it beside the backup nothing is missing.
        const beside = await restore(fb, archive, true);
        expect({ name, state: beside.replay.state, exit: beside.exit, facts: beside.facts, pages: beside.pages }).toEqual({ name, state: 'complete', exit: 0, facts: [ids[1]!], pages: 0 });
      }
      // The next purge does not cover up the one that was lost.
      writeFileSync(mirrorOf(fb), `${whole.split('\n').slice(0, 2).join('\n')}\n`);
      await fb.open(async b => { await purge(b.engine, ids[1]!, source); });
      expect(await restore(fb, archive)).toMatchObject({ exit: 19, replay: { state: 'incomplete', record: { lost_requests: [JSON.parse(whole.split('\n')[2]!).request_id] } }, facts: [], pages: 1 });
      // A restored brain that purged nothing since does not mistake the purges in its backup for lost ones.
      const again = async (second: string) => {
        const first = await restore(fb, archive);
        expect(existsSync(join(first.into, '.gbrain', PURGE_MIRROR_FILE))).toBe(false);
        await createPgliteBackup({ root: first.into, output: second });
        return { first, then: await restore(fb, second) };
      };
      // The file that counts the purges still knows the last one, so this restore closes every source, and a backup of it stays closed.
      writeFileSync(mirrorOf(fb), whole);
      const closed = await again(join(fb.home, 'closed.gbrain-backup'));
      expect(closed.first).toMatchObject({ exit: 19, replay: { state: 'incomplete' } });
      expect(closed.then).toMatchObject({ exit: 19, replay: { replays: [], closed_sources: ['default', source] }, facts: [ids[1]!], pages: 0 });
      writeFileSync(marker, counted);
      const { first, then } = await again(join(fb.home, 'second.gbrain-backup'));
      expect(first).toMatchObject({ exit: 0, replay: { state: 'complete' } });
      expect(first.replay.closed_sources).toBeUndefined();
      expect(then).toMatchObject({ exit: 0, replay: { state: 'none' }, facts: [ids[1]!], pages: 0 });
    });
  }, 600_000);

  test('the commands the messages print work as printed', async () => {
    await withFileBeliefBrain(source, async fb => {
      const { archive, ids } = await setUp(fb);
      writeFileSync(mirrorOf(fb), `${readFileSync(mirrorOf(fb), 'utf8').split('\n').filter(l => l.includes('"kind":"intent"')).join('\n')}\n`);
      const open = await restore(fb, archive), child = cliEnv(open.into);
      const run = (command: string, codes: number[]) => {
        const args = [...command.replace(/^gbrain /, '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]!), ran = spawnSync(process.execPath, [resolve('src/cli.ts'), ...args], { env: child, encoding: 'utf8', timeout: 120_000 });
        expect({ command, ok: codes.includes(ran.status!), said: codes.includes(ran.status!) ? '' : `${ran.status} ${ran.stdout}\n${ran.stderr}` }).toEqual({ command, ok: true, said: '' });
        return `${ran.stdout}\n${ran.stderr}`;
      };
      const printed = (said: string, pattern: RegExp) => { const found = pattern.exec(said)?.[0]; expect({ pattern: String(pattern), found: !!found, said: found ? '' : said }).toEqual({ pattern: String(pattern), found: true, said: '' }); return found!; };
      expect({ state: open.replay.state, facts: open.facts, pages: open.pages }).toEqual({ state: 'unverified', facts: ids, pages: 1 });
      const copy = await openFileBeliefBrain(join(open.into, '.gbrain', 'brain.pglite'), source, join(open.into, 'content'));
      try { await copy.brain.put('notes/copy', page('notes/copy', gone)); } finally { await copy.close(); }
      run(printed(run(printed(open.said, /gbrain delete \S+ --source \S+ --purge --dry-run/), [0]), /gbrain delete \S+ --purge --source-id \S+ --expected-revision [\w-]+/), [19]);
      const dry = run(printed(open.said, /gbrain forget \d+ --purge --dry-run --source \S+/), [0]);
      const done = run(printed(dry, /gbrain (?:--brain host )?forget \d+ --purge --yes --request-id \S+ --expected-revision \w+ --source \S+/), [10, 19]);
      const status = run(printed(done, /gbrain (?:--brain host )?forget --purge --status --request-id [\w-]+/), [10, 19]);
      run(printed(`${done}\n${status}`, /gbrain (?:--brain host )?forget --purge --status --request-id [\w-]+ --match "<the fact's text>"/).replace("<the fact's text>", gone), [10, 19]);
      run(`gbrain forget --purge --match "${later}" --source ${source}`, [0]);
      const { brain, close } = await openFileBeliefBrain(join(open.into, '.gbrain', 'brain.pglite'), source, join(open.into, 'content'));
      try { expect({ facts: await factIds(brain.engine, gone), pages: await brain.engine.executeRaw('SELECT 1 FROM pages WHERE slug=$1', [slug]) }).toEqual({ facts: [], pages: [] }); } finally { await close(); }
    });
  }, 600_000);

  test('with only the command line, a purge finishes its own page files, --status only looks and says what still holds the fact, and the command it prints finishes that', async () => {
    await withFileBeliefBrain(source, async fb => {
      // GBrain commits page files itself only where Git durability is on.
      writeFileSync(join(fb.home, 'content', '.gitignore'), '*.tmp\n');
      durableGitRepo(join(fb.home, 'content'), ['.gitignore']);
      const { ids, queued } = await fb.open(async b => {
        await b.put('people/alice-example', page('people/alice-example'));
        const ids = [await remember(b.engine, gone, 'people/alice-example', 'world', source), await remember(b.engine, later, 'people/alice-example', 'world', source), await remember(b.engine, 'Acme Example stored THIRDTOKEN offsite.', 'people/alice-example', 'world', source)];
        await published(b.engine);
        return { ids };
      }).then(async ({ ids }) => {
        for (const args of [['add', 'people/alice-example.md'], ['commit', '-q', '-m', 'Add the page']]) expect(spawnSync('git', ['-C', join(fb.home, 'content'), ...args], { encoding: 'utf8' })).toMatchObject({ status: 0 });
        return { ids, queued: await fb.open(async b => call(b.engine, 'purge_fact', confirmed(ids[0]!, await dryRun(b.engine, ids[0]!, source)), source)) };
      });
      const file = () => readFileSync(join(fb.home, 'content', 'people', 'alice-example.md'), 'utf8');
      const cli = (args: string[]) => { const { status, stdout, stderr } = spawnSync(process.execPath, [resolve('src/cli.ts'), ...args], { env: cliEnv(fb.home), encoding: 'utf8', timeout: 120_000 }); return { status, stdout, stderr, json: () => { try { return JSON.parse(stdout) as Outcome; } catch { throw new Error(`${status} ${stdout}${stderr}`); } } }; };
      const work = (answer: Outcome) => answer.effects.filter((e: Outcome) => e.kind !== 'embedding' && e.state !== 'committed').length;
      expect(file()).toContain('FIRSTTOKEN');
      for (let look = 0; look < 2; look++) {
        const status = cli(['forget', '--purge', '--status', '--request-id', queued.request_id, '--json']), answer = status.json();
        expect({ exit: status.status, work: work(answer), waiting: answer.waiting }).toEqual({ exit: 10, work: 2, waiting: { pages: ['people/alice-example'], git: true, worker: false } });
        expect(answer.message).toContain('The fact is deleted from the database. Until queued work has run, it can still be read in the file of people/alice-example. The last commit of the page folder still has it in people/alice-example.md, until the change is committed.');
      }
      const said = cli(['forget', '--purge', '--status', '--request-id', queued.request_id]).stdout, printed = /No running gbrain process does the queued work\. To finish it, run (gbrain [^\n]*--continue)\./.exec(said)?.[1];
      expect({ printed: !!printed, said: printed ? '' : said }).toEqual({ printed: true, said: '' });
      const finished = cli(printed!.split(' ').slice(1));
      expect({ exit: finished.status, said: finished.status === 19 ? '' : `${finished.stdout}${finished.stderr}` }).toEqual({ exit: 19, said: '' });
      expect(finished.stdout).toContain('The fact is deleted. ');
      expect(file()).not.toContain('FIRSTTOKEN');
      // Two purges of one page in a row, each a process of its own.
      for (const [id, token] of [[ids[1]!, 'LATERTOKEN'], [ids[2]!, 'THIRDTOKEN']] as const) {
        expect(file()).toContain(token);
        const dry = cli(['forget', String(id), '--purge', '--dry-run', '--json', '--source', source]).json();
        const done = cli(['forget', String(id), '--purge', '--yes', '--request-id', dry.request_id, '--expected-revision', dry.expected_revision, '--json', '--source', source]), answer = done.json();
        expect({ exit: done.status, work: work(answer), waiting: answer.waiting, left: file().includes(token) }).toEqual({ exit: 19, work: 0, waiting: undefined, left: false });
        expect(answer.message).toStartWith('The fact is deleted. ');
      }
      const committed = spawnSync('git', ['-C', join(fb.home, 'content'), 'show', 'HEAD:people/alice-example.md'], { encoding: 'utf8' }).stdout;
      expect(committed).toContain('# people/alice-example');
      expect(committed).not.toMatch(/FIRSTTOKEN|LATERTOKEN|THIRDTOKEN/);
    });
  }, 600_000);
});
