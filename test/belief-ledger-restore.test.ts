/**
 * Belief ledger restore probes (docs/designs/BELIEF_LEDGER.md section 11: 11,
 * 32, 34, 36). PGLite restores replay the purge mirror inside
 * `restorePgliteBackup`; a Postgres restore replays the pre-restore
 * database's tombstones through `replayPurgesFromDatabase` (its arm runs when
 * DATABASE_URL is set). Each probe has a forced probe: a deliberately broken
 * replay or emitter that must make the same assertion fail.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import postgres from '#postgres';
import { __setBeliefEmitterFaultForTests } from '../src/core/belief/append.ts';
import { __setPurgeReplayFaultForTests, PURGE_MIRROR_FILE, purgeMirrorPath, readRestorePurgeReplay, replayPurgesFromDatabase, type PurgeReplayFault } from '../src/core/belief/purge-mirror.ts';
import { isSamePgDatabase, replayPurgesCli, sameNormalizedPgUrl, type PgDatabaseIdentity } from '../src/commands/beliefs-replay-purges.ts';
import { readPgDatabaseIdentity } from '../src/core/engine-sql/pg-database-identity.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { runBackupCli } from '../src/commands/backup.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { __setPurgeRedactionFaultForTests } from '../src/core/belief/purge.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { beliefBrain, beliefEngineCase, beliefPage, openFileBeliefBrain, withFileBeliefBrain, type BeliefBrain, type FileBeliefBrain } from './helpers/belief-ledger.ts';
import { withoutOriginal } from './helpers/purge-restored.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(() => { __setPurgeReplayFaultForTests(null); __setBeliefEmitterFaultForTests(null); __setPurgeRedactionFaultForTests(null); });

const X = 'Door code is 4417';
const SOURCE = 'belief-restore';
const purgeOp = operations.find(o => o.name === 'purge_fact')!;
const deleteOp = operations.find(o => o.name === 'delete_page')!;

async function purgeFact(b: BeliefBrain, claim: string, about?: string): Promise<Record<string, any>> {
  const [row] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL AND ($3::text IS NULL OR entity_slug = $3) ORDER BY id LIMIT 1', [b.sourceId, claim, about ?? null]);
  const dry = await purgeOp.handler(b.ctx, { id: Number(row!.id), dry_run: true }) as Record<string, any>;
  return await purgeOp.handler(b.ctx, { id: Number(row!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() }) as Record<string, any>;
}

const ledgerRows = (engine: BrainEngine) => engine.executeRaw<{ row: string }>('SELECT row_to_json(e)::text AS row FROM belief_events e ORDER BY id').then(r => r.map(x => x.row));

/** What every read surface of a restored brain still says about `claim`. */
async function carriers(b: BeliefBrain, claim: string): Promise<string[]> {
  const needle = claim.toLowerCase();
  const found: string[] = [];
  for (const [store, sql] of [['facts', 'SELECT fact AS t FROM facts'], ['pages', "SELECT compiled_truth || COALESCE(timeline,'') AS t FROM pages"],
    ['page_versions', "SELECT compiled_truth || COALESCE(timeline,'') AS t FROM page_versions"], ['belief_events', 'SELECT value::text AS t FROM belief_events WHERE value IS NOT NULL']] as const) {
    if ((await b.engine.executeRaw<{ t: string }>(sql)).some(r => r.t?.toLowerCase().includes(needle))) found.push(store);
  }
  return found;
}

/** What the restored brain's facts, pages and versions still say about `claim` (an archive with no ledger tables). */
async function carriersWithoutLedger(b: BeliefBrain, claim: string): Promise<string[]> {
  const needle = claim.toLowerCase();
  const found: string[] = [];
  for (const [store, sql] of [['facts', 'SELECT fact AS t FROM facts'], ['pages', "SELECT compiled_truth || COALESCE(timeline,'') AS t FROM pages"]] as const) {
    if ((await b.engine.executeRaw<{ t: string }>(sql)).some(r => r.t?.toLowerCase().includes(needle))) found.push(store);
  }
  return found;
}

async function backupAndRestore(fb: FileBeliefBrain, between: () => Promise<void>, opts: { purgeMirror?: string } = {}) {
  const archive = join(fb.home, `archive-${randomUUID().slice(0, 8)}.gbrain-backup`);
  const archived = await fb.open(b => ledgerRows(b.engine));
  await createPgliteBackup({ root: fb.home, output: archive });
  await between();
  const into = join(fb.home, `restored-${randomUUID().slice(0, 8)}`);
  const result = await withoutOriginal(fb.home, () => restorePgliteBackup({ archive, into, ...opts }));
  const { brain: restored, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
  return { archived, result, restored, receipt: JSON.parse(readFileSync(join(into, 'restore-receipt.json'), 'utf8')), close };
}

const Y = 'Acme front door is secured by a four digit code';
const DERIVED_SLUG = 'notes/acme-summary-example';

/** Page with X, a summary page whose fact Y was derived from X (derivation_inputs). */
async function seedDerived(b: BeliefBrain): Promise<void> {
  await b.put('companies/acme-example', beliefPage({ prose: 'Acme.' }));
  await b.put('companies/acme-example', beliefPage({ facts: [X] }));
  await b.put(DERIVED_SLUG, beliefPage({ prose: 'Summary.' }));
  await b.put(DERIVED_SLUG, beliefPage({ facts: [Y] }));
  const [x] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2', [b.sourceId, X]);
  const [y] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2', [b.sourceId, Y]);
  await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId],
    () => recordDerivationInputs(tx, { table: 'facts', id: y!.id, sourceId: b.sourceId }, [{ table: 'facts', id: x!.id }]), TEST_WRITE_ATTRIBUTION));
}

const HELD = 'memory/unattributed', ABOUT = 'people/alice-example', STAYS = 'Works from the Lisbon office';

/** A page that holds X and another claim about ABOUT, after the page X came from was deleted. */
async function seedHeld(b: BeliefBrain, told = false): Promise<void> {
  await b.put(ABOUT, beliefPage({ prose: 'Alice.' }));
  await b.put('notes/origin', beliefPage({ prose: 'Origin.', frontmatter: { visibility: 'private' } }));
  await b.put(HELD, beliefPage({ prose: 'Held.' }));
  await b.put(HELD, beliefPage({ facts: [X, STAYS] }).replace('context |', 'context | entity |').replace('---------|\n|', '---------|---|\n|').replaceAll('remember |  |', `remember |  | ${ABOUT} |`));
  const [x] = await b.engine.executeRaw<{ id: number; entity_slug: string }>('SELECT id, entity_slug FROM facts WHERE source_id = $1 AND fact = $2', [b.sourceId, X]);
  const [origin] = await b.engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = $1 AND slug = 'notes/origin'", [b.sourceId]);
  expect(x!.entity_slug).toBe(ABOUT);
  await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], async () => {
    const [other] = told ? await tx.executeRaw<{ id: number }>( // gbrain-allow-direct-insert: a private fact about somebody else, in other letters and without a line
      "INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, 'people/bob-example', $3, 'mcp:extract_facts', 'private') RETURNING id", [b.sourceId, HELD, X.toUpperCase()]) : [x];
    await recordDerivationInputs(tx, { table: 'facts', id: other!.id, sourceId: b.sourceId }, [{ table: 'pages', id: origin!.id }]);
    await tx.deletePages(['notes/origin'], { sourceId: b.sourceId });
  }, TEST_WRITE_ATTRIBUTION));
  await disposePersistenceConsumer(b.engine);
}
async function heldState(b: BeliefBrain) {
  const [page] = await b.engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2', [b.sourceId, HELD]);
  return { left: await carriers(b, X), stays: page!.body.includes(STAYS),
    tombstones: (await b.engine.executeRaw<{ t: string }>("SELECT visibility || ' ' || subject AS t FROM fact_purges WHERE source_id = $1 ORDER BY 1", [b.sourceId])).map(row => row.t) };
}
/** An ordinary page with a line X about itself and, without a line, a fact X about ABOUT, after the page both came from was deleted. */
const STANDUP = 'meetings/standup-example';
const deleteOrigin = (b: BeliefBrain, slug: string) => b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], () => tx.deletePages([slug], { sourceId: b.sourceId }), TEST_WRITE_ATTRIBUTION));
async function seedStandup(b: BeliefBrain, later = false, about: 'derived' | 'told' = 'derived'): Promise<void> {
  await b.put(ABOUT, beliefPage({ prose: 'Alice.' }));
  await b.put('notes/origin', beliefPage({ prose: 'Origin.', frontmatter: { visibility: 'private' } }));
  await b.put(STANDUP, beliefPage({ prose: 'Standup.' }));
  await b.put(STANDUP, beliefPage({ facts: [X] }));
  if (later) await b.put('notes/later', beliefPage({ prose: 'Later.', frontmatter: { visibility: 'private' } }));
  const pages = await b.engine.executeRaw<{ id: number; slug: string }>("SELECT id, slug FROM pages WHERE source_id = $1 AND slug IN ('notes/origin', 'notes/later')", [b.sourceId]);
  await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], async () => {
    await tx.executeRaw( // gbrain-allow-direct-insert: a fact about somebody that a page holds without a line
      "INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility) VALUES ($1, $2, $3, $4, 'mcp:extract_facts', 'world')", [b.sourceId, STANDUP, ABOUT, X]);
    const rows = await tx.executeRaw<{ id: number; about: string }>('SELECT id, entity_slug AS about FROM facts WHERE source_id = $1 AND fact = $2', [b.sourceId, X]);
    expect(rows).toHaveLength(2);
    for (const row of rows) if (about === 'derived' || row.about !== ABOUT) await recordDerivationInputs(tx, { table: 'facts', id: row.id, sourceId: b.sourceId }, [{ table: 'pages', id: pages.find(p => p.slug === (later && row.about === ABOUT ? 'notes/later' : 'notes/origin'))!.id }]);
    await tx.deletePages(['notes/origin'], { sourceId: b.sourceId });
  }, TEST_WRITE_ATTRIBUTION));
  await disposePersistenceConsumer(b.engine);
}
/** What STANDUP and its facts still say of X, live after the purge and in the restored brain. */
async function standupState(b: BeliefBrain) {
  const [page] = await b.engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2', [b.sourceId, STANDUP]);
  return { lines: page!.body.split('\n').filter(line => line.includes(X)).map(line => line.split('|')[1]!.trim()), facts: (await b.engine.executeRaw<{ about: string }>('SELECT entity_slug AS about FROM facts WHERE source_id = $1 AND fact = $2', [b.sourceId, X])).map(row => row.about),
    tombstones: (await b.engine.executeRaw<{ t: string }>("SELECT visibility || ' ' || subject AS t FROM fact_purges WHERE source_id = $1 ORDER BY 1", [b.sourceId])).map(row => row.t) };
}

const STANDUP_AFTER = { lines: ['1'], facts: [STANDUP], tombstones: [`private ${ABOUT}`, `world ${ABOUT}`] };

const HELD_AFTER = { left: [], stays: true, tombstones: [HELD, ABOUT].flatMap(subject => ['private', 'world'].map(label => `${label} ${subject}`)).sort() };

/** Y's live state and the derived.hidden events a replay appended. */
async function derivedState(engine: BrainEngine, sourceId: string) {
  const [y] = await engine.executeRaw<{ expired: boolean }>('SELECT expired_at IS NOT NULL AS expired FROM facts WHERE source_id = $1 AND fact = $2', [sourceId, Y]);
  const hidden = await engine.executeRaw<{ slug: string; op: string }>(`SELECT slug, cause->>'op' AS op FROM belief_events WHERE source_id = $1 AND event_type = 'derived.hidden'
    AND cause->>'op' = 'restore_replay'`, [sourceId]);
  return { expired: y?.expired ?? null, hidden: hidden.map(h => [h.slug, h.op]) };
}

/** Runs a brain scenario to completion (teardown included, so withEnv scopes never overlap) and returns what it reported. */
async function collect<T>(run: (report: (value: T) => void) => Promise<void>): Promise<T> {
  let out: T | undefined;
  await run(value => { out = value; });
  return out as T;
}

/** Runs `scenario` once for real and once under `fault`; the real run must pass `check` and the faulty one must fail it. */
async function forced<T>(scenario: () => Promise<T>, check: (value: T) => void, fault: () => void): Promise<void> {
  check(await scenario());
  fault();
  try {
    const value = await scenario();
    let failed = false;
    try { check(value); } catch { failed = true; }
    expect(failed).toBe(true);
  } finally { __setPurgeReplayFaultForTests(null); __setBeliefEmitterFaultForTests(null); __setPurgeRedactionFaultForTests(null); }
}
const replayFault = (fault: PurgeReplayFault) => () => __setPurgeReplayFaultForTests(fault);

describe('belief ledger restore (pglite archive)', () => {
  test('probe 11: the restored ledger is the archive\'s plus one coverage.restored; a later purge is replayed; no mirror records unavailable', async () => {
    const scenario = () => collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(async b => {
        await b.put('companies/acme-example', beliefPage({ prose: 'Acme.' }));
        await b.put('companies/acme-example', beliefPage({ facts: [X, 'Acme sells widgets'] }));
      });
      const plain = await backupAndRestore(fb, async () => undefined);
      const plainRows = await ledgerRows(plain.restored.engine);
      const plainAdded = (await plain.restored.events()).slice(-1).map(e => [e.event_type, e.cause.purge_replay]);
      await plain.close();
      let request = '';
      const replayed = await backupAndRestore(fb, () => fb.open(async b => {
        const result = await purgeFact(b, X);
        request = (await b.engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id = $1::uuid', [result.request_id]))[0]!.id;
      }));
      const replayEvents = (await replayed.restored.events()).filter(e => e.cause.op === 'restore_replay').map(e => [e.event_type, e.value, e.purged, e.cause.purge_request, e.cause.outcome]);
      const left = await carriers(replayed.restored, X);
      const page = await operations.find(o => o.name === 'get_page')!.handler(replayed.restored.ctx, { slug: 'companies/acme-example' });
      const replay = { state: replayed.result.purge_replay.state, receipt: replayed.receipt.purge_replay.state, recorded: (await readRestorePurgeReplay(replayed.restored.engine)).map(r => r.purge_replay) };
      await replayed.close();
      const lost = await backupAndRestore(fb, async () => undefined, { purgeMirror: join(fb.home, 'missing', '.gbrain', PURGE_MIRROR_FILE) });
      const unavailable = { state: lost.result.purge_replay.state, recorded: (await readRestorePurgeReplay(lost.restored.engine)).map(r => r.purge_replay),
        warned: lost.result.reconnect_required.some(l => l.includes('were not replayed')) };
      await lost.close();
      resolve({ archived: plain.archived, plainRows, plainAdded, request, replayEvents, left, pageText: JSON.stringify(page), replay, unavailable });
    }));
    await forced(scenario, (r: any) => {
      expect(r.plainRows.slice(0, -1)).toEqual(r.archived);
      expect(r.plainRows.length).toBe(r.archived.length + 1);
      expect(r.plainAdded).toEqual([['coverage.restored', 'none']]);
      expect(r.replayEvents).toEqual([['fact.purged', null, true, r.request, 'complete']]);
      expect(r.left).toEqual([]);
      expect(r.pageText.toLowerCase()).not.toContain(X.toLowerCase());
      expect(r.replay).toEqual({ state: 'complete', receipt: 'complete', recorded: ['complete'] });
      expect(r.unavailable).toEqual({ state: 'unavailable', recorded: ['unavailable'], warned: true });
    }, replayFault('skip_replay'));
  }, 300_000);

  test('probe 32: an archive holding only another subject\'s quote of a claim asserted and purged later replays partial and warns', async () => {
    const scenario = () => collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(async b => {
        await b.put('notes/quotes-example', beliefPage({ prose: 'Quotes.' }));
        await b.put('notes/quotes-example', beliefPage({ facts: [{ claim: 'Quote one', context: `heard ${X}` }] }));
      });
      const restored = await backupAndRestore(fb, () => fb.open(async b => {
        await b.put('companies/acme-example', beliefPage({ prose: 'Acme.' }));
        await b.put('companies/acme-example', beliefPage({ facts: [X] }));
        await purgeFact(b, X);
      }));
      const out = { state: restored.result.purge_replay.state, outcomes: restored.result.purge_replay.replays.map(r => r.outcome),
        warned: restored.result.reconnect_required.some(l => l.includes('Purge replay is partial')) };
      await restored.close();
      resolve(out);
    }));
    await forced(scenario, (r: any) => expect(r).toEqual({ state: 'partial', outcomes: ['partial'], warned: true }), replayFault('always_complete'));
  }, 300_000);

  test('probe 34: a purge whose committed line never landed, after complete ones, is reported unverified and warns', async () => {
    const scenario = () => collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(async b => {
        await b.put('companies/acme-example', beliefPage({ prose: 'Acme.' }));
        await b.put('companies/acme-example', beliefPage({ facts: [X, 'Acme has two offices'] }));
        await b.put('companies/widgets-example', beliefPage({ prose: 'Widgets.' }));
        await b.put('companies/widgets-example', beliefPage({ facts: ['Acme sells widgets'] }));
      });
      const restored = await backupAndRestore(fb, () => fb.open(async b => {
        await purgeFact(b, 'Acme sells widgets');
        await purgeFact(b, X);
        const mirror = join(fb.home, '.gbrain', PURGE_MIRROR_FILE);
        const lines = readFileSync(mirror, 'utf8').trimEnd().split('\n');
        expect(JSON.parse(lines.at(-1)!).kind).toBe('committed');
        writeFileSync(mirror, lines.slice(0, -1).join('\n') + '\n', { mode: 0o600 });
      }));
      const out = { state: restored.result.purge_replay.state, outcomes: restored.result.purge_replay.replays.map(r => r.outcome),
        warned: restored.result.reconnect_required.some(l => l.includes('(unverified)')), left: await carriers(restored.restored, X) };
      await restored.close();
      resolve(out);
    }));
    await forced(scenario, (r: any) => expect(r).toEqual({ state: 'unverified', outcomes: ['complete', 'unverified'], warned: true,
      // The fact is hidden, not deleted, and the page stays readable at its old revision.
      left: ['facts', 'pages', 'page_versions', 'belief_events'] }), replayFault('replay_uncommitted'));
  }, 300_000);

  test('probe 36: backup, soft delete, retention cleanup (page.expired), then restore: no tombstone, no redaction, nothing replayed', async () => {
    const scenario = () => collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'notes/old-example';
      await fb.open(async b => {
        await b.put(slug, beliefPage({ prose: 'Old.' }));
        await b.put(slug, beliefPage({ facts: ['Old note fact'] }));
      });
      let cleanup: Record<string, unknown> = {};
      const restored = await backupAndRestore(fb, () => fb.open(async b => {
        const snapshot = await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId });
        await deleteOp.handler(b.ctx, { slug, expected_revision: snapshot!.revision, request_id: randomUUID() });
        const mark = await b.lastId();
        await purgeDeletedPagesCoordinated(b.engine, 0);
        const events = await b.events(mark);
        cleanup = {
          events: events.map(e => [e.subject_kind, e.event_type, e.purged, e.cause.cause ?? null]),
          tombstones: Number((await b.engine.executeRaw<{ n: number }>('SELECT (SELECT count(*) FROM page_purges) + (SELECT count(*) FROM fact_purges) AS n'))[0]!.n),
          redacted: Number((await b.engine.executeRaw<{ n: number }>('SELECT count(*) AS n FROM belief_events WHERE purged OR redacted_fields IS NOT NULL'))[0]!.n),
          mirror: existsSync(join(fb.home, '.gbrain', PURGE_MIRROR_FILE)),
        };
      }));
      const out = { cleanup, state: restored.result.purge_replay.state,
        restoredRedacted: Number((await restored.restored.engine.executeRaw<{ n: number }>('SELECT count(*) AS n FROM belief_events WHERE purged OR redacted_fields IS NOT NULL'))[0]!.n) };
      await restored.close();
      resolve(out);
    }));
    await forced(scenario, (r: any) => expect(r).toEqual({
      cleanup: { events: [['page', 'page.expired', false, null]], tombstones: 0, redacted: 0, mirror: false }, state: 'none', restoredRedacted: 0 }),
    () => __setBeliefEmitterFaultForTests(drafts => drafts.map(d => d.eventType === 'page.expired' ? { ...d, eventType: 'page.purged', purged: true } : d)));
  }, 300_000);
  test('#9: gbrain backup restore --purge-mirror replays from a named copy of the mirror, and the warning names that flag', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(async b => {
        await b.put('companies/acme-example', beliefPage({ prose: 'Acme.' }));
        await b.put('companies/acme-example', beliefPage({ facts: [X, 'Acme sells widgets'] }));
      });
      const archive = join(fb.home, 'cli.gbrain-backup');
      await createPgliteBackup({ root: fb.home, output: archive });
      await fb.open(async b => { await purgeFact(b, X); });
      const copy = join(fb.home, 'mirror-copy.jsonl');
      renameSync(join(fb.home, '.gbrain', PURGE_MIRROR_FILE), copy);
      const cli = async (args: string[]) => {
        const logged: string[] = [];
        const original = console.log;
        console.log = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); };
        try { const { exitCode } = await runBackupCli(args, async () => { throw new Error('restore opens no brain'); }); return { exitCode, out: JSON.parse(logged.at(-1)!) }; }
        finally { console.log = original; }
      };
      const named = await cli(['restore', archive, '--into', join(fb.home, 'restored-named'), '--purge-mirror', copy, '--json']);
      const lost = await withoutOriginal(fb.home, () => restorePgliteBackup({ archive, into: join(fb.home, 'restored-lost'), purgeMirror: join(fb.home, 'missing', '.gbrain', PURGE_MIRROR_FILE) }));
      resolve({ exitCode: named.exitCode, state: named.out.purge_replay.state, warning: lost.reconnect_required.find(l => l.includes('were not replayed'))?.includes('--purge-mirror') });
    }));
    expect(r).toEqual({ exitCode: 0, state: 'complete', warning: true });
  }, 300_000);

  test('#3: a replayed purge hides its derived rows again and appends derived.hidden', async () => {
    const scenario = () => collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(seedDerived);
      const restored = await backupAndRestore(fb, () => fb.open(async b => { await purgeFact(b, X); }));
      const out = { outcomes: restored.result.purge_replay.replays.map(r => r.outcome), ...await derivedState(restored.restored.engine, SOURCE) };
      await restored.close();
      resolve(out);
    }));
    await forced(scenario, (r: any) => expect(r).toEqual({ outcomes: ['complete'], expired: true, hidden: [[DERIVED_SLUG, 'restore_replay']] }),
      () => __setPurgeRedactionFaultForTests('skip_derived_hidden'));
  }, 300_000);

  test('a purge that took a claim under both labels replays for the page that held it too', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(seedHeld);
      const { restored, result, close } = await backupAndRestore(fb, () => fb.open(async b => { await purgeFact(b, X); }));
      const out = { outcomes: result.purge_replay.replays.map(x => x.outcome), ...await heldState(restored) };
      await close();
      resolve(out);
    }));
    expect(r).toEqual({ outcomes: ['complete'], ...HELD_AFTER });
  }, 300_000);

  test('a purge of a shared fact replays for the page that held it, also beside a private fact about somebody else', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(b => seedHeld(b, true));
      let live: unknown;
      const { restored, close } = await backupAndRestore(fb, () => fb.open(async b => { await purgeFact(b, X, ABOUT); live = await heldState(b); }));
      const out = { live, restored: await heldState(restored) };
      await close();
      resolve(out);
    }));
    expect(r.restored).toEqual(r.live as Record<string, unknown>);
    // The fact about somebody else stays.
    expect(r.live).toEqual({ ...HELD_AFTER, left: ['facts'], tombstones: [`world ${HELD}`, `world ${ABOUT}`] });
  }, 300_000);

  for (const later of [false, true]) test(`a purge under both labels leaves an ordinary page the line about itself, live and in the restored brain${later ? ', when the purged fact lost its page after the backup' : ''}`, async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(b => seedStandup(b, later));
      let live: unknown;
      const { restored, close } = await backupAndRestore(fb, () => fb.open(async b => { if (later) await deleteOrigin(b, 'notes/later'); await purgeFact(b, X, ABOUT); live = await standupState(b); }));
      const out = { live, restored: await standupState(restored) };
      await close();
      resolve(out);
    }));
    expect(r.restored).toEqual(r.live as Record<string, unknown>);
    expect(r.live).toEqual(STANDUP_AFTER);
  }, 300_000);

  test('a purge of a shared fact leaves an ordinary page the line about itself whose own page went, live and in the restored brain', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(b => seedStandup(b, false, 'told'));
      let live: unknown;
      const { restored, close } = await backupAndRestore(fb, () => fb.open(async b => { await purgeFact(b, X, ABOUT); live = await standupState(b); }));
      const out = { live, restored: await standupState(restored) };
      await close();
      resolve(out);
    }));
    expect(r.restored).toEqual(r.live as Record<string, unknown>);
    expect(r.live).toEqual({ ...STANDUP_AFTER, tombstones: [`world ${ABOUT}`] });
  }, 300_000);

  test('#4: an archive from before the ledger (v248) restores and replays tombstones and row removal', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      await fb.open(async b => {
        await b.put('companies/acme-example', beliefPage({ prose: 'Acme.' }));
        await b.put('companies/acme-example', beliefPage({ facts: [X, 'Acme sells widgets'] }));
      });
      const archive = join(fb.home, 'old.gbrain-backup');
      await fb.open(async b => {
        await b.engine.executeRaw('DROP TABLE belief_events, belief_page_lifetimes, belief_commit_marks, belief_retier_manifest, belief_redactions');
        await b.engine.executeRaw('ALTER TABLE sources DROP COLUMN purge_epoch');
        await b.engine.setConfig('version', '248');
      });
      await createPgliteBackup({ root: fb.home, output: archive });
      await fb.open(async b => { await b.engine.initSchema(); await purgeFact(b, X); });
      const into = join(fb.home, 'restored-old');
      const result = await restorePgliteBackup({ archive, into });
      const { brain, close } = await openFileBeliefBrain(join(into, '.gbrain', 'brain.pglite'), SOURCE, join(into, 'content'));
      try {
        resolve({ purge_replay: { ...result.purge_replay, replays: result.purge_replay.replays.map(x => x.outcome) }, left: await carriersWithoutLedger(brain, X),
          tombstones: (await brain.engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM fact_purges WHERE source_id = $1', [SOURCE]))[0]!.n,
          version: await brain.engine.getConfig('version') });
      } finally { await close(); }
    }));
    // The restore upgrades the archive's schema first, so the replay finds the ledger there.
    expect(r).toEqual({ purge_replay: { state: 'complete', replays: ['complete'], text_elsewhere: 'incomplete',
      // The archive's copy of the page file, restored but not connected, still has the text.
      places: [{ place: 'page_files', status: 'found', holds: 'quoted', where: ['companies/acme-example.md'], count: 1, say: 'the file companies/acme-example.md' }] }, left: [], tombstones: 1, version: String(LATEST_VERSION) });
  }, 300_000);

  /** #9469: one page's text in each store a live page purge sweeps, for a replay parity probe. */
  interface ParityPage { sourceId: string; slug: string; claim: string; timeline: string; reason: string }
  const PURGED_REPLAY: Omit<ParityPage, 'sourceId'> = { slug: 'notes/purged-replay-example', claim: X, timeline: 'Visited the vault at the harbor office', reason: 'Reason quoting the vault plan' };
  const KEPT_REPLAY: Omit<ParityPage, 'sourceId'> = { slug: 'notes/kept-replay-example', claim: 'Zebra fence code is 9921', timeline: 'Walked the dog by the river', reason: 'Reason about the dog walk' };
  const REPOLESS = 'repoless-example';

  /** Writes the page through the coordinator with a change reason, a fact and a timeline entry, then a file record, a core-edit notice, a generation preimage and (on a source with a checkout) its Git effect's reason trailer. */
  async function seedParity(b: BeliefBrain, page: ParityPage): Promise<void> {
    const ctx = { ...b.ctx, sourceId: page.sourceId };
    const op = (operation: string, params: Record<string, unknown>) => submitPageMutation(ctx as never, { operation: operation as never, params: { request_id: randomUUID(), ...params } as never });
    await op('put_page', { slug: page.slug, content: beliefPage({ prose: `The plan. ${page.claim}.` }), force: true, reason: page.reason });
    await op('put_page', { slug: page.slug, content: beliefPage({ prose: `The plan. ${page.claim}.`, facts: [page.claim] }), force: true });
    await op('add_timeline_entry', { slug: page.slug, date: '2024-01-02', summary: page.timeline, source: 'notes' });
    const [row] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [page.sourceId, page.slug]);
    const [request] = await b.engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE source_id = $1 AND slug = $2 ORDER BY sequence LIMIT 1', [page.sourceId, page.slug]);
    await b.engine.transaction(tx => withCoordinatedWrite(tx, [page.sourceId], async () => {
      await tx.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash) VALUES ($1, $2, $3, 'plan.pdf', $4, 'sha-example')`,
        [page.sourceId, page.slug, row!.id, `files/${page.sourceId}/${page.slug}.pdf`]);
      await tx.executeRaw(`INSERT INTO core_edit_notices (source_id, slug, page_id, base_text, actor) VALUES ($1, $2, $3, $4, 'example')`, [page.sourceId, page.slug, row!.id, page.claim]);
      const [gen] = await tx.executeRaw<{ id: number }>(`INSERT INTO derived_generations (source_id, kind, owner_key, state, operation_id, item_set_hash) VALUES ($1, 'example', 'page:' || $2, 'superseded', 'op-example', 'hash-example') RETURNING id`,
        [page.sourceId, page.slug]);
      await tx.executeRaw(`INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, preimage) VALUES ($1, $2, 'identity-example', 'published', $3::text::jsonb)`,
        [gen!.id, page.slug, JSON.stringify({ text: page.claim })]);
      if (page.sourceId !== REPOLESS) {
        await tx.executeRaw(`INSERT INTO persistence_effects (request_id, kind, data, state, source_id) VALUES ($1::uuid, 'git', $2::text::jsonb, 'committed', $3) ON CONFLICT DO NOTHING`,
          [request!.id, JSON.stringify({ slug: page.slug, commit_line: `Update ${page.slug}`, commit_trailers: [`gbrain-reason: ${page.reason}`] }), page.sourceId]);
      }
    }, TEST_WRITE_ATTRIBUTION));
  }

  /** The stores of the source that still carry the page's claim, timeline entry or reason, or name its slug. */
  async function parityStores(engine: BrainEngine, page: ParityPage): Promise<string[]> {
    const found: string[] = [];
    const needles = [page.claim, page.timeline, page.reason].map(n => n.toLowerCase());
    const carries = async (store: string, sql: string) => {
      const rows = await engine.executeRaw<{ t: string | null }>(sql, [page.sourceId, page.slug]);
      if (rows.some(r => needles.some(n => (r.t ?? '').toLowerCase().includes(n)))) found.push(store);
    };
    const names = async (store: string, sql: string) => { if ((await engine.executeRaw(sql, [page.sourceId, page.slug])).length) found.push(store); };
    await carries('persistence_requests', "SELECT intent::text || COALESCE(outcome::text, '') AS t FROM persistence_requests WHERE source_id = $1 AND ($2::text IS NOT NULL)");
    await names('files', 'SELECT 1 FROM files WHERE source_id = $1 AND page_slug = $2');
    await names('core_edit_notices', 'SELECT 1 FROM core_edit_notices WHERE source_id = $1 AND slug = $2');
    await carries('derived_generation_items', 'SELECT i.preimage::text AS t FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id WHERE g.source_id = $1 AND i.item_key = $2');
    await carries('persistence_effects', "SELECT data::text AS t FROM persistence_effects WHERE source_id = $1 AND kind = 'git' AND data->>'slug' = $2");
    return found;
  }

  /** Every row of the page and of the stores keyed to it, as stored, for a byte-for-byte comparison. */
  async function parityRows(engine: BrainEngine, page: ParityPage): Promise<Record<string, string[]>> {
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [page.sourceId, page.slug]);
    const read = async (sql: string, params: unknown[]) => (await engine.executeRaw<{ r: string }>(sql, params)).map(x => x.r).sort();
    const id = row?.id ?? -1;
    return {
      pages: await read('SELECT row_to_json(t)::text AS r FROM pages t WHERE id = $1', [id]),
      facts: await read('SELECT row_to_json(t)::text AS r FROM facts t WHERE source_id = $1 AND source_markdown_slug = $2', [page.sourceId, page.slug]),
      timeline_entries: await read('SELECT row_to_json(t)::text AS r FROM timeline_entries t WHERE page_id = $1', [id]),
      page_versions: await read('SELECT row_to_json(t)::text AS r FROM page_versions t WHERE page_id = $1', [id]),
      files: await read('SELECT row_to_json(t)::text AS r FROM files t WHERE source_id = $1 AND page_slug = $2', [page.sourceId, page.slug]),
      core_edit_notices: await read('SELECT row_to_json(t)::text AS r FROM core_edit_notices t WHERE source_id = $1 AND slug = $2', [page.sourceId, page.slug]),
      derived_generation_items: await read('SELECT row_to_json(i)::text AS r FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id WHERE g.source_id = $1 AND i.item_key = $2', [page.sourceId, page.slug]),
      derived_generations: await read("SELECT row_to_json(g)::text AS r FROM derived_generations g WHERE g.source_id = $1 AND g.owner_key = 'page:' || $2", [page.sourceId, page.slug]),
      // An effect's state and attempts move as background work runs after the restore; what a purge would change is its data.
      persistence_effects: await read("SELECT json_build_object('id', id, 'kind', kind, 'data', data)::text AS r FROM persistence_effects t WHERE source_id = $1 AND data->>'slug' = $2", [page.sourceId, page.slug]),
      // A settled request's claim bookkeeping (execution token, terminal reservation) is released after the restore opens; a purge changes neither.
      persistence_requests: await read("SELECT (to_jsonb(t) - 'execution_token' - 'terminal_reservation' - 'claim_expires_at')::text AS r FROM persistence_requests t WHERE source_id = $1 AND slug = $2", [page.sourceId, page.slug]),
    };
  }

  /** Seeds a purged and a kept page in \`sourceId\`, backs up, purges the first live, restores, and reports what each brain still holds. */
  async function parityProbe(sourceId: string) {
    const purged = { ...PURGED_REPLAY, sourceId }, kept = { ...KEPT_REPLAY, sourceId };
    return collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      let keptBefore: Record<string, string[]> = {}, seeded: string[] = [], effects = 0;
      await fb.open(async b => {
        if (sourceId === REPOLESS) await b.engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [REPOLESS]);
        await seedParity(b, purged);
        await seedParity(b, kept);
        seeded = await parityStores(b.engine, purged);
        effects = (await b.engine.executeRaw("SELECT 1 FROM persistence_effects WHERE source_id = $1 AND kind = 'git'", [sourceId])).length;
        keptBefore = await parityRows(b.engine, kept);
      });
      let live: string[] = [];
      const restored = await backupAndRestore(fb, () => fb.open(async b => {
        const ctx = { ...b.ctx, sourceId };
        const snapshot = await b.engine.readPageSnapshot(purged.slug, { sourceId, includeDeleted: true });
        expect((await deleteOp.handler(ctx as never, { slug: purged.slug, source_id: sourceId, purge: true, expected_revision: snapshot!.revision, request_id: randomUUID() }) as { status: string }).status).toBe('purged');
        live = await parityStores(b.engine, purged);
      }));
      const out = { seeded, effects: effects > 0, live, replayed: await parityStores(restored.restored.engine, purged),
        keptChanged: await parityRows(restored.restored.engine, kept).then(after => Object.keys(after).filter(k => JSON.stringify(after[k]) !== JSON.stringify(keptBefore[k]))), keptCarries: await parityStores(restored.restored.engine, kept),
        outcomes: restored.result.purge_replay.replays.map(x => [x.scope, x.outcome]) };
      await restored.close();
      resolve(out);
    }));
  }

  test('#9469: a replayed page purge leaves no more of the page than the live purge (request intents and timeline receipts, files, slug stores, the generation ledger, Git effect reasons), and a page it did not purge is byte-for-byte intact', async () => {
    expect(await parityProbe(SOURCE)).toEqual({ seeded: ['persistence_requests', 'files', 'core_edit_notices', 'derived_generation_items', 'persistence_effects'], effects: true,
      live: [], replayed: [], keptChanged: [], keptCarries: ['persistence_requests', 'files', 'core_edit_notices', 'derived_generation_items', 'persistence_effects'], outcomes: [['page', 'complete']] });
  }, 300_000);

  test('#9469 (repo-less source): no Git effects exist; the change reason lives only in the request journal, and the replay redacts it there as the live purge does', async () => {
    expect(await parityProbe(REPOLESS)).toEqual({ seeded: ['persistence_requests', 'files', 'core_edit_notices', 'derived_generation_items'], effects: false,
      live: [], replayed: [], keptChanged: [], keptCarries: ['persistence_requests', 'files', 'core_edit_notices', 'derived_generation_items'], outcomes: [['page', 'complete']] });
  }, 300_000);

  test('#9469: a replay whose journal sweep cannot cover every request stops the restore and names the purge it did not replay', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const purged = { ...PURGED_REPLAY, sourceId: SOURCE };
      await fb.open(b => seedParity(b, purged));
      let requestId = '';
      __setPurgeReplayFaultForTests('incomplete_census');
      try {
        await backupAndRestore(fb, () => fb.open(async b => {
          requestId = randomUUID();
          const snapshot = await b.engine.readPageSnapshot(purged.slug, { sourceId: SOURCE, includeDeleted: true });
          await deleteOp.handler(b.ctx, { slug: purged.slug, purge: true, expected_revision: snapshot!.revision, request_id: requestId });
        }));
        resolve({ threw: null });
      } catch (error) {
        resolve({ threw: (error as { code?: string }).code ?? String(error), names: String((error as Error).message).includes(requestId) });
      }
    }));
    expect(r).toEqual({ threw: 'purge_replay_incomplete', names: true });
  }, 300_000);

  test('#33: a page-scope replay never deletes an unrelated page that held the slug in the archive', async () => {
    const r = await collect<Record<string, unknown>>(resolve => withFileBeliefBrain(SOURCE, async fb => {
      const slug = 'notes/shared-slug-example';
      await fb.open(async b => { await b.put(slug, beliefPage({ prose: 'Page B, unrelated.' })); });
      const restored = await backupAndRestore(fb, () => fb.open(async b => {
        renameSync(join(b.root, `${slug}.md`), join(b.root, 'notes/b-moved-example.md'));
        await b.engine.executeRaw(`UPDATE pages SET slug = 'notes/b-moved-example', source_path = $3 WHERE source_id = $1 AND slug = $2`,
          [SOURCE, slug, join(b.root, 'notes/b-moved-example.md')]);
        await b.put(slug, beliefPage({ prose: 'Page A.' }));
        await b.put(slug, beliefPage({ facts: [X] }));
        const snapshot = await b.engine.readPageSnapshot(slug, { sourceId: SOURCE, includeDeleted: true });
        await deleteOp.handler(b.ctx, { slug, purge: true, expected_revision: snapshot!.revision, request_id: randomUUID() });
      }));
      const out = { outcomes: restored.result.purge_replay.replays.map(x => [x.scope, x.outcome]),
        pages: (await restored.restored.engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 ORDER BY slug', [SOURCE])).map(p => p.slug) };
      await restored.close();
      resolve(out);
    }));
    expect(r).toEqual({ outcomes: [['page', 'partial']], pages: ['notes/shared-slug-example'] });
  }, 300_000);
});

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`belief ledger restore (${engineCase.name})`, () => {
    test('probe 36 (managed): retention cleanup appends page.expired, writes no tombstone or mirror line and redacts nothing', async () => {
      const scenario = () => collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        const slug = 'notes/old-example';
        await b.put(slug, beliefPage({ prose: 'Old.' }));
        await b.put(slug, beliefPage({ facts: ['Old note fact'] }));
        const snapshot = await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId });
        await deleteOp.handler(b.ctx, { slug, expected_revision: snapshot!.revision, request_id: randomUUID() });
        await b.engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '2 hours' WHERE source_id = $1 AND slug = $2`, [b.sourceId, slug]).catch(() => undefined);
        const mark = await b.lastId();
        const purged = await purgeDeletedPagesCoordinated(b.engine, 0);
        resolve({
          slugs: purged.slugs,
          events: (await b.events(mark)).map(e => [e.subject_kind, e.event_type, e.purged]),
          tombstones: Number((await b.engine.executeRaw<{ n: number }>('SELECT count(*) AS n FROM page_purges WHERE source_id = $1', [b.sourceId]))[0]!.n),
          redacted: Number((await b.engine.executeRaw<{ n: number }>('SELECT count(*) AS n FROM belief_events WHERE source_id = $1 AND (purged OR redacted_fields IS NOT NULL)', [b.sourceId]))[0]!.n),
          mirror: existsSync(join(process.env.GBRAIN_HOME!, '.gbrain', PURGE_MIRROR_FILE)),
        });
      }, { managed: true, databaseUrl: engineCase.databaseUrl }));
      await forced(scenario, (r: any) => expect(r).toEqual({ slugs: ['notes/old-example'], events: [['page', 'page.expired', false]], tombstones: 0, redacted: 0, mirror: false }),
        () => __setBeliefEmitterFaultForTests(drafts => drafts.map(d => d.eventType === 'page.expired' ? { ...d, eventType: 'page.purged', purged: true } : d)));
    }, 240_000);

    test('#9: beliefs replay-purges refuses on PGLite (the restore replays itself) and refuses without one replay source', async () => {
      const r = await collect<string[]>(resolve => beliefBrain(async b => {
        const codes: string[] = [];
        for (const args of [['replay-purges', '--archived-at', '2026-01-01T00:00:00Z'], ['replay-purges', '--archived-at', '2026-01-01T00:00:00Z', '--purge-mirror', 'relative.jsonl']])
          codes.push(await replayPurgesCli(b.engine, args).then(() => 'ok', (e: { code?: string; message: string }) => `${e.code}:${/PGLite|exactly one|absolute/.exec(e.message)?.[0]}`));
        resolve(codes);
      }, { databaseUrl: engineCase.databaseUrl }));
      expect(r).toEqual(engineCase.name === 'postgres' ? ['invalid_params:exactly one', 'invalid_params:absolute'] : ['invalid_params:PGLite', 'invalid_params:absolute']);
    }, 120_000);

    if (engineCase.name !== 'postgres') return;
    test('#10 (postgres): a purge that started before the dump and committed after it is replayed; one already in the archive is not', async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        await b.put('companies/acme-example', beliefPage({ prose: 'Acme.' }));
        await b.put('companies/acme-example', beliefPage({ facts: [X, 'Acme has two offices'] }));
        await b.put('companies/widgets-example', beliefPage({ prose: 'Widgets.' }));
        await b.put('companies/widgets-example', beliefPage({ facts: ['Acme sells widgets'] }));
        await purgeFact(b, 'Acme sells widgets');
        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const clone = `gbrain_test_restore_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const restored = new PostgresEngine();
        try {
          const result = await purgeFact(b, X);
          const request = (await b.engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id = $1::uuid', [result.request_id]))[0]!.id;
          for (const table of ['fact_purges', 'take_purges'])
            await b.engine.executeRaw(`UPDATE ${table} SET purged_at = $2::timestamptz - interval '1 second' WHERE request_id = $1::uuid`, [request, archivedAt]);
          url.pathname = `/${clone}`;
          await restored.connect({ database_url: url.toString(), poolSize: 2 });
          const replay = await replayPurgesFromDatabase(restored, b.engine, archivedAt);
          resolve({ replays: replay.replays.map(x => [x.request === request, x.outcome]), left: await carriers({ ...b, engine: restored }, X) });
        } finally {
          await restored.disconnect();
          await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));
      expect(r).toEqual({ replays: [[true, 'complete']], left: [] });
    }, 300_000);
    for (const [name, seed, state, after, later] of [['the page that held it too', seedHeld, heldState, HELD_AFTER, false], ['no other page', seedStandup, standupState, STANDUP_AFTER, false], ['no other page, when it lost its page after the backup', (b: BeliefBrain) => seedStandup(b, true), standupState, STANDUP_AFTER, true]] as const) test(`(postgres) a purge that took a claim under both labels replays for ${name}`, async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        await seed(b);
        const url = new URL(engineCase.databaseUrl!), clone = `gbrain_test_restore_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString(), restored = new PostgresEngine();
        try {
          if (later) await deleteOrigin(b, 'notes/later');
          await purgeFact(b, X, ABOUT);
          url.pathname = `/${clone}`;
          await restored.connect({ database_url: url.toString(), poolSize: 2 });
          const replay = await replayPurgesFromDatabase(restored, b.engine, archivedAt);
          resolve({ outcomes: replay.replays.map(x => x.outcome), ...await state({ ...b, engine: restored }) });
        } finally {
          await restored.disconnect();
          await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));
      expect(r).toEqual({ outcomes: ['complete'], ...after });
    }, 300_000);
    test('#9 (postgres): beliefs replay-purges previews without writing, then --apply replays from the pre-restore database or the purge mirror', async () => {
      const r = await collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        await b.put('companies/acme-example', beliefPage({ prose: 'Acme.' }));
        await b.put('companies/acme-example', beliefPage({ facts: [X, 'Acme has two offices'] }));
        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        const clones = [0, 1].map(() => `gbrain_test_restore_${randomUUID().replace(/-/g, "").slice(0, 16)}`);
        for (const clone of clones) await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const engines = clones.map(() => new PostgresEngine());
        const env = `GBRAIN_TEST_PRE_RESTORE_URL_${randomUUID().slice(0, 8).toUpperCase()}`;
        try {
          await purgeFact(b, X);
          url.pathname = `/${db}`;
          const preRestoreUrl = url.toString();
          for (const [i, clone] of clones.entries()) { url.pathname = `/${clone}`; await engines[i]!.connect({ database_url: url.toString(), poolSize: 2 }); }
          const [fromDb, fromMirror] = engines.map(e => ({ ...b, engine: e }));
          const dbArgs = ['replay-purges', '--archived-at', archivedAt, '--from-url-env', env];
          const viaDb = (args: string[]) => withEnv({ [env]: preRestoreUrl }, () => replayPurgesCli(fromDb!.engine, args));
          const dry = await viaDb(dbArgs);
          const afterDry = (await carriers(fromDb!, X)).length;
          const applied = await viaDb([...dbArgs, '--apply']);
          const mirror = await replayPurgesCli(fromMirror!.engine, ['replay-purges', '--archived-at', archivedAt, '--purge-mirror', purgeMirrorPath(), '--apply']);
          resolve({ dry: [dry.value.applied, dry.value.replays.length, dry.value.apply_argv?.at(-1)], afterDry: afterDry > 0,
            applied: [applied.value.applied, applied.value.state], leftDb: await carriers(fromDb!, X),
            mirror: [mirror.value.from, mirror.value.state], leftMirror: await carriers(fromMirror!, X) });
        } finally {
          for (const e of engines) await e.disconnect().catch(() => undefined);
          for (const clone of clones) await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));
      expect(r).toEqual({ dry: [false, 1, '--apply'], afterDry: true, applied: [true, 'complete'], leftDb: [], mirror: ['purge_mirror', 'complete'], leftMirror: [] });
    }, 300_000);

    test('#3 (postgres): replayPurgesFromDatabase hides the purge\'s derived rows again and appends derived.hidden', async () => {
      const scenario = () => collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        await seedDerived(b);
        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const clone = `gbrain_test_restore_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const restored = new PostgresEngine();
        try {
          await purgeFact(b, X);
          url.pathname = `/${clone}`;
          await restored.connect({ database_url: url.toString(), poolSize: 2 });
          const replay = await replayPurgesFromDatabase(restored, b.engine, archivedAt);
          resolve({ outcomes: replay.replays.map(x => x.outcome), ...await derivedState(restored, b.sourceId) });
        } finally {
          await restored.disconnect();
          await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));
      await forced(scenario, (r: any) => expect(r).toEqual({ outcomes: ['complete'], expired: true, hidden: [[DERIVED_SLUG, 'restore_replay']] }),
        () => __setPurgeRedactionFaultForTests('skip_derived_hidden'));
    }, 300_000);
    test('probe 11 (postgres): replayPurgesFromDatabase replays the pre-restore database\'s later purges into a clone taken at the archive time', async () => {
      const scenario = () => collect<Record<string, unknown>>(resolve => beliefBrain(async b => {
        await b.put('companies/acme-example', beliefPage({ prose: 'Acme.' }));
        await b.put('companies/acme-example', beliefPage({ facts: [X, 'Acme sells widgets'] }));
        const url = new URL(engineCase.databaseUrl!);
        const [{ db }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const clone = `gbrain_test_restore_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`);
        await admin.unsafe(`CREATE DATABASE ${clone} TEMPLATE ${db}`);
        const archivedAt = new Date().toISOString();
        const restored = new PostgresEngine();
        try {
          const result = await purgeFact(b, X);
          const request = (await b.engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id = $1::uuid', [result.request_id]))[0]!.id;
          url.pathname = `/${clone}`;
          await restored.connect({ database_url: url.toString(), poolSize: 2 });
          const replay = await replayPurgesFromDatabase(restored, b.engine, archivedAt);
          const events = (await restored.executeRaw<{ event_type: string; value: unknown; purged: boolean; cause: unknown }>(`SELECT event_type, value, purged, cause FROM belief_events
            WHERE source_id = $1 AND (cause->>'op' = 'restore_replay' OR event_type = 'coverage.restored') ORDER BY id`, [b.sourceId]))
            .map(e => { const c = typeof e.cause === 'string' ? JSON.parse(e.cause) : e.cause as Record<string, unknown>; return [e.event_type, e.value, e.purged, c.purge_request ?? c.purge_replay]; });
          const left = await carriers({ ...b, engine: restored }, X);
          resolve({ request, state: replay.state, events, left });
        } finally {
          await restored.disconnect();
          await admin.unsafe(`DROP DATABASE IF EXISTS ${clone} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));
      await forced(scenario, (r: any) => expect(r).toEqual({ request: r.request, state: 'complete',
        events: [['fact.purged', null, true, r.request], ['coverage.restored', null, false, 'complete']], left: [] }), replayFault('skip_replay'));
    }, 300_000);

    test('#12953 (postgres): beliefs replay-purges --from-url-env reads pre-restore DB even when restored DB owns the module singleton, replays page_purges, emits no mismatch warning, and closes auxiliary pool cleanly', async () => {
      const purgedSlug = 'notes/erased-pitr-example';
      const purgedSecret = 'Vault pin 9041 must stay erased';
      const keptSlug = 'notes/kept-pitr-example';
      const r = await collect<Record<string, unknown>>(report => beliefBrain(async b => {
        await b.put(purgedSlug, beliefPage({ title: 'Erased PITR Example', prose: 'Sensitive page.', facts: [purgedSecret] }));
        await b.put(keptSlug, beliefPage({ title: 'Kept PITR Example', prose: 'Retained page.', facts: ['Public office hours are 9 to 5'] }));

        const baseUrl = new URL(engineCase.databaseUrl!);
        const [{ db: beforeDb }] = await b.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
        const admin = postgres(engineCase.databaseUrl!, { max: 1, prepare: false });
        await disposePersistenceConsumer(b.engine);
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${beforeDb}' AND pid <> pg_backend_pid()`);

        // Snapshot two restored copies taken BEFORE the page purge (0 page_purges rows, erased page resurrected).
        const restoredCliDb = `gbrain_test_restored_cli_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
        const restoredSubprocDb = `gbrain_test_restored_sub_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
        const restoredOverrideDb = `gbrain_test_restored_ovr_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
        const emptyErrDb = `gbrain_test_empty_err_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
        await admin.unsafe(`CREATE DATABASE ${restoredCliDb} TEMPLATE ${beforeDb}`);
        await admin.unsafe(`CREATE DATABASE ${restoredSubprocDb} TEMPLATE ${beforeDb}`);
        await admin.unsafe(`CREATE DATABASE ${restoredOverrideDb} TEMPLATE ${beforeDb}`);
        await admin.unsafe(`CREATE DATABASE ${emptyErrDb}`);
        const archivedAt = new Date().toISOString();

        const beforeUrlObj = new URL(baseUrl.toString()); beforeUrlObj.pathname = `/${beforeDb}`;
        const restoredCliUrlObj = new URL(baseUrl.toString()); restoredCliUrlObj.pathname = `/${restoredCliDb}`;
        const restoredSubprocUrlObj = new URL(baseUrl.toString()); restoredSubprocUrlObj.pathname = `/${restoredSubprocDb}`;
        const emptyErrUrlObj = new URL(baseUrl.toString()); emptyErrUrlObj.pathname = `/${emptyErrDb}`;
        const beforeUrl = beforeUrlObj.toString();
        const restoredCliUrl = restoredCliUrlObj.toString();
        const restoredSubprocUrl = restoredSubprocUrlObj.toString();
        const emptyErrUrl = emptyErrUrlObj.toString();

        const envVar = `GBRAIN_TEST_BEFORE_12953_${randomUUID().slice(0, 8).toUpperCase()}`;
        const restoredSingleton = new PostgresEngine();
        const warns: string[] = [];
        const origWarn = console.warn;
        const subprocHome = mkdtempSync(join(tmpdir(), 'gbrain-12953-cli-'));
        try {
          // Purge the page on before_db AFTER the snapshot (page_purges tombstone for 1 request on before_db, 0 on restored clones).
          const snap = await b.engine.readPageSnapshot(purgedSlug, { sourceId: b.sourceId, includeDeleted: true });
          const del = await deleteOp.handler(b.ctx, { slug: purgedSlug, purge: true, expected_revision: snap!.revision, request_id: randomUUID() }) as { status: string };
          expect(del.status).toBe('purged');
          const [beforePurgeStats] = await b.engine.executeRaw<{ rows: string; requests: string }>(
            'SELECT count(*)::text AS rows, count(DISTINCT request_id)::text AS requests FROM page_purges WHERE slug = $1',
            [purgedSlug],
          );
          const expectedPurgeRows = Number(beforePurgeStats?.rows ?? '0');
          expect(expectedPurgeRows).toBeGreaterThanOrEqual(1);
          expect(Number(beforePurgeStats?.requests ?? '0')).toBe(1);
          // Release b.engine so pg_stat_activity on before_db reflects only auxiliary connections opened by replayPurgesCli.
          await disposePersistenceConsumer(b.engine);
          await b.engine.disconnect();

          // Postgres removes an exiting backend's PGPROC row asynchronously after TCP close, so poll briefly for 0 backends.
          const waitForZeroBackends = async (dbName: string, timeoutMs = 5_000): Promise<number> => {
            const deadline = Date.now() + timeoutMs;
            let count = -1;
            while (true) {
              count = Number((await admin.unsafe<{ n: string }[]>(
                `SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
                [dbName],
              ))[0]?.n ?? '-1');
              if (count === 0 || Date.now() >= deadline) return count;
              await new Promise(resolve => setTimeout(resolve, 25));
            }
          };

          // Connect restoredCliDb WITHOUT poolSize so it owns the module singleton (exact CLI startup posture).
          await restoredSingleton.connect({ engine: 'postgres', database_url: restoredCliUrl });
          const restoredBeforeCount = Number((await restoredSingleton.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM page_purges'))[0]?.n ?? '0');
          expect(restoredBeforeCount).toBe(0);
          expect((await restoredSingleton.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE slug = $1', [purgedSlug])).length).toBe(1);

          console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };
          const dry = await withEnv({ [envVar]: beforeUrl }, () =>
            replayPurgesCli(restoredSingleton, ['replay-purges', '--archived-at', archivedAt, '--from-url-env', envVar]));
          const afterDryBackends = await waitForZeroBackends(beforeDb);
          const afterDryPages = (await restoredSingleton.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE slug = $1', [purgedSlug])).length;

          const applied = await withEnv({ [envVar]: beforeUrl }, () =>
            replayPurgesCli(restoredSingleton, ['replay-purges', '--archived-at', archivedAt, '--from-url-env', envVar, '--apply']));
          const afterApplyBackends = await waitForZeroBackends(beforeDb);
          // Error path: an auxiliary read error (e.g. missing tables on target pre-restore DB) must also close its pool cleanly and leave primary singleton healthy.
          const emptyErr = await withEnv({ [envVar]: emptyErrUrl }, () =>
            replayPurgesCli(restoredSingleton, ['replay-purges', '--archived-at', archivedAt, '--from-url-env', envVar])).then(() => null, (e: unknown) => e);
          const afterErrBackends = await waitForZeroBackends(emptyErrDb);
          console.warn = origWarn;

          // Primary restored module-singleton connection must still be healthy and now purged.
          const afterApplyPages = (await restoredSingleton.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE slug = $1', [purgedSlug])).length;
          const keptStillPresent = (await restoredSingleton.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE slug = $1', [keptSlug])).length;
          const [restoredAfterStats] = await restoredSingleton.executeRaw<{ rows: string; requests: string }>(
            'SELECT count(*)::text AS rows, count(DISTINCT request_id)::text AS requests FROM page_purges WHERE slug = $1',
            [purgedSlug],
          );
          const restoredAfterPurges = Number(restoredAfterStats?.rows ?? '0') === expectedPurgeRows && Number(restoredAfterStats?.requests ?? '0') === 1;
          const carriersLeft = await carriers({ ...b, engine: restoredSingleton }, purgedSecret);

          // Real CLI subprocess proof: GBRAIN_DATABASE_URL points at restoredSubprocDb and BEFORE points at beforeDb.
          mkdirSync(join(subprocHome, '.gbrain'), { recursive: true, mode: 0o700 });
          writeFileSync(join(subprocHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: restoredSubprocUrl }), { mode: 0o600 });
          const proc = Bun.spawnSync({
            cmd: [process.execPath, resolve('src/cli.ts'), 'beliefs', 'replay-purges', '--archived-at', archivedAt, '--from-url-env', envVar, '--apply', '--json'],
            env: {
              ...process.env,
              GBRAIN_HOME: subprocHome,
              GBRAIN_DATABASE_URL: restoredSubprocUrl,
              DATABASE_URL: undefined,
              [envVar]: beforeUrl,
            } as Record<string, string>,
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const subStderr = proc.stderr.toString('utf8');
          const subStdout = proc.stdout.toString('utf8');
          const subJson = proc.exitCode === 0 ? JSON.parse(subStdout) as { applied: boolean; from: string; state: string; replays: unknown[] } : null;

          const subCheck = postgres(restoredSubprocUrl, { max: 1, prepare: false });
          let subPurgedPagesLeft = -1;
          let subPurgeMatched = false;
          try {
            subPurgedPagesLeft = (await subCheck.unsafe<{ slug: string }[]>('SELECT slug FROM pages WHERE slug = $1', [purgedSlug])).length;
            const [subStats] = await subCheck.unsafe<{ rows: string; requests: string }[]>(
              'SELECT count(*)::text AS rows, count(DISTINCT request_id)::text AS requests FROM page_purges WHERE slug = $1',
              [purgedSlug],
            );
            subPurgeMatched = Number(subStats?.rows ?? '0') === expectedPurgeRows && Number(subStats?.requests ?? '0') === 1;
          } finally {
            await subCheck.end();
          }

          // Same-DB refusal (#12953 / 2a): pointing --from-url-env at the restored target DB
          // (exact URL, aliased query-param URL, or host alias hitting live PG identity) must
          // fail loudly non-zero with redacted URLs and never silently report 0 purges.
          const qMarker = ['example', 'qtok', '12953'].join('-');
          const pwMarker = ['example', 'pgpw', '12953'].join('-');
          const exactSameErr = await withEnv({ [envVar]: restoredCliUrl }, () =>
            replayPurgesCli(restoredSingleton, ['--archived-at', archivedAt, '--from-url-env', envVar, '--apply'])
              .then(() => null, (e: unknown) => e),
          );
          const queryUrlObj = new URL(restoredCliUrl);
          queryUrlObj.password = pwMarker;
          queryUrlObj.searchParams.set('application_name', 'replay_probe');
          queryUrlObj.searchParams.set('token', qMarker);
          const querySameErr = await withEnv({ [envVar]: queryUrlObj.toString() }, () =>
            replayPurgesCli(restoredSingleton, ['--archived-at', archivedAt, '--from-url-env', envVar, '--apply'])
              .then(() => null, (e: unknown) => e),
          );
          // Host/options alias bypasses Layer 1 normalized URL check (toggling loopback host
          // only when loopback so non-loopback CI hosts stay reachable, and setting a differing
          // session TimeZone) so Layer 2 opens an isolated read-only pool, compares UTC live
          // Postgres identity, rejects, and closes the auxiliary pool cleanly in finally.
          const aliasUrlObj = new URL(restoredCliUrl);
          if (aliasUrlObj.hostname === '127.0.0.1') aliasUrlObj.hostname = 'localhost';
          else if (aliasUrlObj.hostname === 'localhost') aliasUrlObj.hostname = '127.0.0.1';
          aliasUrlObj.searchParams.set('application_name', 'replay_alias_probe');
          aliasUrlObj.searchParams.set('options', '-c TimeZone=America/Los_Angeles');
          const hostAliasErr = await withEnv({ [envVar]: aliasUrlObj.toString() }, () =>
            replayPurgesCli(restoredSingleton, ['--archived-at', archivedAt, '--from-url-env', envVar, '--apply'])
              .then(() => null, (e: unknown) => e),
          );
          // Leading empty schema in search_path on BOTH source and target (simulating
          // PostgreSQL default "$user", public with an empty role schema or Supabase's
          // extensions, public): current_schema() differs from 'public', yet both sessions
          // resolve fact_purges to public.fact_purges, so Layer 2 must still reject.
          await restoredSingleton.executeRaw('CREATE SCHEMA IF NOT EXISTS empty_prefix_12953');
          await restoredSingleton.executeRaw('CREATE SCHEMA IF NOT EXISTS extensions_12953');
          await restoredSingleton.executeRaw('CREATE SCHEMA IF NOT EXISTS separate_brain_12953');
          await restoredSingleton.executeRaw('CREATE TABLE IF NOT EXISTS separate_brain_12953.fact_purges (id int)');

          const searchPathAliasObj = new URL(restoredCliUrl);
          searchPathAliasObj.searchParams.set('application_name', 'replay_alias_probe');
          searchPathAliasObj.searchParams.set('options', '-c search_path=empty_prefix_12953,public');
          const searchPathSourceErr = await withEnv({ [envVar]: searchPathAliasObj.toString() }, () =>
            replayPurgesCli(restoredSingleton, ['--archived-at', archivedAt, '--from-url-env', envVar, '--apply'])
              .then(() => null, (e: unknown) => e),
          );

          // Target connected with leading empty schema (extensions_12953, public) vs source
          // on default public: verify readPgDatabaseIdentity resolves target's fact_purges
          // to 'public', rejects same-DB, and still distinguishes a schema with its own table.
          const targetExtUrlObj = new URL(restoredCliUrl);
          targetExtUrlObj.searchParams.set('options', '-c search_path=extensions_12953,public');
          const targetExtEngine = new PostgresEngine();
          let targetExtSchema: string | null = null;
          let searchPathTargetErr: unknown = null;
          let separateBrainSchema: string | null = null;
          let separateBrainIsSame: boolean | null = null;
          try {
            await targetExtEngine.connect({ engine: 'postgres', database_url: targetExtUrlObj.toString(), poolSize: 1 } as never);
            const targetExtId = await readPgDatabaseIdentity(targetExtEngine);
            targetExtSchema = targetExtId?.schema_name ?? null;
            const srcPublicAlias = new URL(restoredCliUrl);
            srcPublicAlias.searchParams.set('application_name', 'replay_alias_probe');
            searchPathTargetErr = await withEnv({ [envVar]: srcPublicAlias.toString() }, () =>
              replayPurgesCli(targetExtEngine, ['--archived-at', archivedAt, '--from-url-env', envVar, '--apply'])
                .then(() => null, (e: unknown) => e),
            );
            const sepUrlObj = new URL(restoredCliUrl);
            sepUrlObj.searchParams.set('options', '-c search_path=separate_brain_12953,public');
            const sepEngine = new PostgresEngine();
            try {
              await sepEngine.connect({ engine: 'postgres', database_url: sepUrlObj.toString(), poolSize: 1 } as never);
              const sepId = await readPgDatabaseIdentity(sepEngine);
              separateBrainSchema = sepId?.schema_name ?? null;
              separateBrainIsSame = Boolean(targetExtId && sepId && isSamePgDatabase(targetExtId, sepId));
            } finally {
              await sepEngine.disconnect().catch(() => undefined);
            }
          } finally {
            await targetExtEngine.disconnect().catch(() => undefined);
          }

          // Startup query-param `?database=` overrides (postgres.js StartupMessage):
          // (a) distinct effective databases sharing the same URL path must NOT false-collide
          //     and must replay purges cleanly with zero credential leaks;
          // (b) identical effective databases via `/postgres?database=same_db` vs `/same_db`
          //     and `/a?database=same_db` vs `/b?database=same_db` must fail closed non-zero.
          const overrideTargetUrlObj = new URL(baseUrl.toString());
          overrideTargetUrlObj.pathname = '/postgres';
          overrideTargetUrlObj.searchParams.set('database', restoredOverrideDb);
          const overrideSourceUrlObj = new URL(baseUrl.toString());
          overrideSourceUrlObj.pathname = '/postgres';
          overrideSourceUrlObj.searchParams.set('database', beforeDb);
          const overrideDistinctEngine = new PostgresEngine();
          let overrideDistinctApply: [boolean, string, string, number, number] | null = null;
          let overrideSamePathVsQueryErr: unknown = null;
          let overrideSameDiffPathsErr: unknown = null;
          try {
            await overrideDistinctEngine.connect({ engine: 'postgres', database_url: overrideTargetUrlObj.toString(), poolSize: 1 } as never);
            const appliedOverride = await withEnv({ [envVar]: overrideSourceUrlObj.toString() }, () =>
              replayPurgesCli(overrideDistinctEngine, ['--archived-at', archivedAt, '--from-url-env', envVar, '--apply']),
            );
            const [{ n: overridePurgedLeft }] = await overrideDistinctEngine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM pages WHERE slug = $1', [purgedSlug]);
            overrideDistinctApply = [appliedOverride.value.applied, appliedOverride.value.from, appliedOverride.value.state, appliedOverride.value.replays.length, Number(overridePurgedLeft)];

            const sameQueryOverrideObj = new URL(baseUrl.toString());
            sameQueryOverrideObj.password = pwMarker;
            sameQueryOverrideObj.pathname = '/postgres';
            sameQueryOverrideObj.searchParams.set('database', restoredCliDb);
            sameQueryOverrideObj.searchParams.set('token', qMarker);
            overrideSamePathVsQueryErr = await withEnv({ [envVar]: sameQueryOverrideObj.toString() }, () =>
              replayPurgesCli(restoredSingleton, ['--archived-at', archivedAt, '--from-url-env', envVar, '--apply'])
                .then(() => null, (e: unknown) => e),
            );

            const sameOtherPathObj = new URL(baseUrl.toString());
            sameOtherPathObj.password = pwMarker;
            sameOtherPathObj.pathname = '/other_path';
            sameOtherPathObj.searchParams.set('database', restoredOverrideDb);
            sameOtherPathObj.searchParams.set('token', qMarker);
            overrideSameDiffPathsErr = await withEnv({ [envVar]: sameOtherPathObj.toString() }, () =>
              replayPurgesCli(overrideDistinctEngine, ['--archived-at', archivedAt, '--from-url-env', envVar, '--apply'])
                .then(() => null, (e: unknown) => e),
            );
          } finally {
            await overrideDistinctEngine.disconnect().catch(() => undefined);
          }
          const subSameDbOverrideObj = new URL(baseUrl.toString());
          subSameDbOverrideObj.password = pwMarker;
          subSameDbOverrideObj.pathname = '/postgres';
          subSameDbOverrideObj.searchParams.set('database', restoredSubprocDb);
          subSameDbOverrideObj.searchParams.set('token', qMarker);
          const subSameDbOverride = Bun.spawnSync({
            cmd: [process.execPath, resolve('src/cli.ts'), 'beliefs', 'replay-purges', '--archived-at', archivedAt, '--from-url-env', envVar, '--apply', '--json'],
            env: {
              ...process.env,
              GBRAIN_HOME: subprocHome,
              GBRAIN_DATABASE_URL: restoredSubprocUrl,
              DATABASE_URL: undefined,
              [envVar]: subSameDbOverrideObj.toString(),
            } as Record<string, string>,
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const subSameDbOverrideOut = `${subSameDbOverride.stdout.toString('utf8')}\n${subSameDbOverride.stderr.toString('utf8')}`;

          // Legitimate zero-result replay against a distinct pre-restore DB on the same cluster
          // (using a future archivedAt after all purges) must still succeed cleanly with state 'none'.
          const futureArchivedAt = new Date(Date.now() + 60_000).toISOString();
          const legitZeroResult = await withEnv({ [envVar]: beforeUrl }, () =>
            replayPurgesCli(restoredSingleton, ['--archived-at', futureArchivedAt, '--from-url-env', envVar]),
          );
          const afterZeroResultBackends = await waitForZeroBackends(beforeDb);
          const aliasAppBackends = async () => {
            const deadline = Date.now() + 5_000;
            while (Date.now() < deadline) {
              const [row] = await admin.unsafe<{ n: string }[]>(
                "SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = $1 AND application_name = 'replay_alias_probe'",
                [restoredCliDb],
              );
              if (Number(row?.n ?? '0') === 0) return 0;
              await new Promise(r => setTimeout(r, 50));
            }
            const [row] = await admin.unsafe<{ n: string }[]>(
              "SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = $1 AND application_name = 'replay_alias_probe'",
              [restoredCliDb],
            );
            return Number(row?.n ?? '-1');
          };
          const afterHostAliasBackends = await aliasAppBackends();

          const subSameExact = Bun.spawnSync({
            cmd: [process.execPath, resolve('src/cli.ts'), 'beliefs', 'replay-purges', '--archived-at', archivedAt, '--from-url-env', envVar, '--apply', '--json'],
            env: {
              ...process.env,
              GBRAIN_HOME: subprocHome,
              GBRAIN_DATABASE_URL: restoredSubprocUrl,
              DATABASE_URL: undefined,
              [envVar]: restoredSubprocUrl,
            } as Record<string, string>,
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const subQueryUrlObj = new URL(restoredSubprocUrl);
          subQueryUrlObj.password = pwMarker;
          subQueryUrlObj.searchParams.set('application_name', 'replay_sub');
          subQueryUrlObj.searchParams.set('token', qMarker);
          const subSameQuery = Bun.spawnSync({
            cmd: [process.execPath, resolve('src/cli.ts'), 'beliefs', 'replay-purges', '--archived-at', archivedAt, '--from-url-env', envVar, '--apply', '--json'],
            env: {
              ...process.env,
              GBRAIN_HOME: subprocHome,
              GBRAIN_DATABASE_URL: restoredSubprocUrl,
              DATABASE_URL: undefined,
              [envVar]: subQueryUrlObj.toString(),
            } as Record<string, string>,
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const subHostAliasObj = new URL(restoredSubprocUrl);
          if (subHostAliasObj.hostname === '127.0.0.1') subHostAliasObj.hostname = 'localhost';
          else if (subHostAliasObj.hostname === 'localhost') subHostAliasObj.hostname = '127.0.0.1';
          subHostAliasObj.searchParams.set('application_name', 'replay_sub_alias');
          subHostAliasObj.searchParams.set('options', '-c TimeZone=America/Los_Angeles');
          const subSameHostAlias = Bun.spawnSync({
            cmd: [process.execPath, resolve('src/cli.ts'), 'beliefs', 'replay-purges', '--archived-at', archivedAt, '--from-url-env', envVar, '--apply', '--json'],
            env: {
              ...process.env,
              GBRAIN_HOME: subprocHome,
              GBRAIN_DATABASE_URL: restoredSubprocUrl,
              DATABASE_URL: undefined,
              [envVar]: subHostAliasObj.toString(),
            } as Record<string, string>,
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const errCodeOf = (e: unknown) => (e && typeof e === 'object' && 'code' in e ? (e as { code: unknown }).code : null);
          const errTextOf = (e: unknown) => (e instanceof Error ? `${e.message}\n${JSON.stringify(e)}` : String(e));
          const subSameExactOut = `${subSameExact.stdout.toString('utf8')}\n${subSameExact.stderr.toString('utf8')}`;
          const subSameQueryOut = `${subSameQuery.stdout.toString('utf8')}\n${subSameQuery.stderr.toString('utf8')}`;
          const subSameHostAliasOut = `${subSameHostAlias.stdout.toString('utf8')}\n${subSameHostAlias.stderr.toString('utf8')}`;
          const rawUserInfoRe = /postgres(?:ql)?:\/\/[^@\s*][^@\s]*@/i;

          report({
            warns: warns.filter(w => w.includes('different database_url') || w.includes('Using existing connection')),
            dry: [dry.value.applied, dry.value.from, dry.value.replays.length, afterDryPages, afterDryBackends],
            applied: [applied.value.applied, applied.value.from, applied.value.state, applied.value.replays.length, afterApplyPages, keptStillPresent, restoredAfterPurges, carriersLeft, afterApplyBackends],
            errCleanup: [
              errCodeOf(emptyErr) === 'database_error',
              errTextOf(emptyErr).includes(envVar),
              errTextOf(emptyErr).includes('db-repair') || errTextOf(emptyErr).includes('GBRAIN_DB_ACCESS'),
              afterErrBackends,
            ],
            subproc: [
              proc.exitCode,
              subStderr.includes('different database_url') || subStderr.includes('Using existing connection'),
              subJson ? [subJson.applied, subJson.from, subJson.state, subJson.replays.length] : null,
              subPurgedPagesLeft,
              subPurgeMatched,
            ],
            sameDb: {
              exactCode: errCodeOf(exactSameErr),
              queryCode: errCodeOf(querySameErr),
              hostAliasCode: errCodeOf(hostAliasErr),
              searchPathSourceCode: errCodeOf(searchPathSourceErr),
              searchPathTargetCode: errCodeOf(searchPathTargetErr),
              targetExtSchema,
              separateBrainSchema,
              separateBrainIsSame,
              overrideDistinctApply,
              overrideSamePathVsQueryCode: errCodeOf(overrideSamePathVsQueryErr),
              overrideSameDiffPathsCode: errCodeOf(overrideSameDiffPathsErr),
              subSameDbOverrideExit: subSameDbOverride.exitCode,
              legitZero: [legitZeroResult.value.state, legitZeroResult.value.replays.length, afterZeroResultBackends],
              afterHostAliasBackends,
              leakedCredentials: [
                errTextOf(exactSameErr),
                errTextOf(querySameErr),
                errTextOf(hostAliasErr),
                errTextOf(searchPathSourceErr),
                errTextOf(searchPathTargetErr),
                errTextOf(overrideSamePathVsQueryErr),
                errTextOf(overrideSameDiffPathsErr),
                subSameExactOut,
                subSameQueryOut,
                subSameHostAliasOut,
                subSameDbOverrideOut,
              ].some(t => t.includes(qMarker) || t.includes(pwMarker) || rawUserInfoRe.test(t)),
              subExactNonZero: subSameExact.exitCode !== 0,
              subQueryNonZero: subSameQuery.exitCode !== 0,
              subHostAliasNonZero: subSameHostAlias.exitCode !== 0,
              subSilentNone: [subSameExactOut, subSameQueryOut, subSameHostAliasOut].some(t => t.includes('"state":"none"') || t.includes('0 purge(s)')),
            },
          });
        } finally {
          console.warn = origWarn;
          await restoredSingleton.disconnect().catch(() => undefined);
          rmSync(subprocHome, { recursive: true, force: true });
          await admin.unsafe(`DROP DATABASE IF EXISTS ${restoredCliDb} WITH (FORCE)`);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${restoredSubprocDb} WITH (FORCE)`);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${restoredOverrideDb} WITH (FORCE)`);
          await admin.unsafe(`DROP DATABASE IF EXISTS ${emptyErrDb} WITH (FORCE)`);
          await admin.end();
        }
      }, { databaseUrl: engineCase.databaseUrl }));
      expect(r).toEqual({
        warns: [],
        dry: [false, 'database', 1, 1, 0],
        applied: [true, 'database', 'complete', 1, 0, 1, true, [], 0],
        errCleanup: [true, true, false, 0],
        subproc: [0, false, [true, 'database', 'complete', 1], 0, true],
        sameDb: {
          exactCode: 'invalid_params',
          queryCode: 'invalid_params',
          hostAliasCode: 'invalid_params',
          searchPathSourceCode: 'invalid_params',
          searchPathTargetCode: 'invalid_params',
          targetExtSchema: 'public',
          separateBrainSchema: 'separate_brain_12953',
          separateBrainIsSame: false,
          overrideDistinctApply: [true, 'database', 'complete', 1, 0],
          overrideSamePathVsQueryCode: 'invalid_params',
          overrideSameDiffPathsCode: 'invalid_params',
          subSameDbOverrideExit: 2,
          legitZero: ['none', 0, 0],
          afterHostAliasBackends: 0,
          leakedCredentials: false,
          subExactNonZero: true,
          subQueryNonZero: true,
          subHostAliasNonZero: true,
          subSilentNone: false,
        },
      });
    }, 300_000);
  });
}

describe('beliefs replay-purges same-database identity guard (#12953)', () => {
  test('normalized URL check catches equivalent URLs without colliding poolers, schemas, PGPORT, or Unix sockets', () => {
    const pwA = ['example', 'pw', 'a'].join('-');
    const pwB = ['example', 'pw', 'b'].join('-');
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@127.0.0.1/gbrain_db`,
      `postgresql://alice:${pwB}@127.0.0.1:5432/gbrain_db?application_name=replay&sslmode=disable`,
      {},
    )).toBe(true);
    // PGPORT fallback avoids false collision between implicit PGPORT and explicit :5432.
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@127.0.0.1/gbrain_db`,
      `postgres://alice:${pwA}@127.0.0.1:5432/gbrain_db`,
      { PGPORT: '5433' },
    )).toBe(false);
    // Different DB on the same Postgres cluster must remain allowed.
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@127.0.0.1:5432/source_pre_restore`,
      `postgres://alice:${pwA}@127.0.0.1:5432/target_restored`,
    )).toBe(false);
    // Distinct multi-tenant pooler projects (Supabase username tenant / Neon last-wins options) must never collide.
    expect(sameNormalizedPgUrl(
      `postgres://postgres.projA:${pwA}@pooler.example.com:6543/postgres`,
      `postgres://postgres.projB:${pwB}@pooler.example.com:6543/postgres`,
    )).toBe(false);
    // Multi-host HA URLs and distinct target_session_attrs must fall through to Layer 2 live identity verification.
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@primary.example.com,standby.example.com/gbrain?target_session_attrs=primary`,
      `postgres://alice:${pwA}@primary.example.com,standby.example.com/gbrain?target_session_attrs=standby`,
    )).toBe(false);
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@router.example.com:5432/gbrain?target_session_attrs=primary`,
      `postgres://alice:${pwA}@router.example.com:5432/gbrain?target_session_attrs=standby`,
    )).toBe(false);
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@router.example.com:5432/gbrain?options=a%26search_path%3Db`,
      `postgres://alice:${pwA}@router.example.com:5432/gbrain?options=a&search_path=b`,
    )).toBe(false);
    // Startup query-param ?database= and ?user= overrides (postgres.js StartupMessage).
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@127.0.0.1:5432/postgres?database=restored`,
      `postgres://alice:${pwA}@127.0.0.1:5432/postgres?database=pre_restore`,
    )).toBe(false);
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@127.0.0.1:5432/postgres?database=same_db`,
      `postgres://alice:${pwB}@127.0.0.1:5432/same_db`,
    )).toBe(true);
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@127.0.0.1:5432/path_a?database=same_db`,
      `postgres://alice:${pwB}@127.0.0.1:5432/path_b?database=same_db`,
    )).toBe(true);
    expect(sameNormalizedPgUrl(
      `postgres://postgres.projA:${pwA}@pooler.example.com:6543/postgres?user=postgres.projB`,
      `postgres://postgres.projA:${pwB}@pooler.example.com:6543/postgres`,
    )).toBe(false);
    expect(sameNormalizedPgUrl(
      `postgres://neon:${pwA}@ep.example.com:5432/neondb?options=a&options=endpoint%3Dep-pre`,
      `postgres://neon:${pwA}@ep.example.com:5432/neondb?options=a&options=endpoint%3Dep-restored`,
    )).toBe(false);
    // Schema-separated Postgres URLs and case-sensitive Unix socket paths must not collide.
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@127.0.0.1:5432/postgres?search_path=pre_restore`,
      `postgres://alice:${pwA}@127.0.0.1:5432/postgres?search_path=restored`,
    )).toBe(false);
    expect(sameNormalizedPgUrl(
      `postgres://alice:${pwA}@%2Ftmp%2FPG1/postgres`,
      `postgres://alice:${pwA}@%2Ftmp%2Fpg1/postgres`,
    )).toBe(false);
  });

  test('live DB identity guard rejects same DB across interfaces/poolers while allowing distinct DBs, schemas, replicas, and PITR clones', () => {
    const base: PgDatabaseIdentity = {
      db: 'postgres',
      db_oid: '5',
      schema_name: 'public',
      srv_addr: '10.0.1.10',
      srv_port: 5432,
      started_at: '1797832823.526000',
      in_recovery: false,
      sys_id: '7312345678901234567',
    };
    // Same live DB (including restricted managed Postgres where pg_control_system() is null).
    expect(isSamePgDatabase(base, { ...base })).toBe(true);
    expect(isSamePgDatabase({ ...base, sys_id: null }, { ...base, sys_id: null })).toBe(true);
    // Same live DB via pooler loopback vs direct IPv6 or Unix socket vs TCP even when sys_id is null.
    expect(isSamePgDatabase(
      { ...base, srv_addr: '127.0.0.1', sys_id: null },
      { ...base, srv_addr: '2001:db8::1', sys_id: null },
    )).toBe(true);
    expect(isSamePgDatabase(
      { ...base, srv_addr: null, srv_port: null, sys_id: null },
      { ...base, srv_addr: '127.0.0.1', srv_port: 5432, sys_id: null },
    )).toBe(true);
    // Different DB on the same cluster (source_pre_restore vs target_restored): ALLOWED.
    expect(isSamePgDatabase(base, { ...base, db: 'target_restored', db_oid: '16385' })).toBe(false);
    // Distinct schema in the same Postgres database: ALLOWED.
    expect(isSamePgDatabase(base, { ...base, schema_name: 'pre_restore' })).toBe(false);
    // Primary vs read replica: ALLOWED.
    expect(isSamePgDatabase(base, { ...base, in_recovery: true })).toBe(false);
    // Physical PITR clone on a separate server (same db/oid/sys_id, different UTC epoch started_at): ALLOWED.
    expect(isSamePgDatabase(base, { ...base, srv_addr: '10.0.1.20', started_at: '1797833723.654321' })).toBe(false);
    // Two separate Postgres clusters/containers with the same db name and OID: ALLOWED.
    expect(isSamePgDatabase(base, { ...base, sys_id: '7399999999999999999' })).toBe(false);
  });

  test('readPgDatabaseIdentity handles privilege restriction, non-privilege errors, capability refusal, and empty rows', async () => {
    const baseRow = { db: 'postgres', db_oid: '5', schema_name: 'public', srv_addr: '127.0.0.1', srv_port: 5432, started_at: '1797832823.526000', in_recovery: false };
    // Empty row returns null.
    expect(await readPgDatabaseIdentity({ executeRaw: async () => [] })).toBeNull();
    // can_read_sys_id === false skips pg_control_system() completely.
    let calls = 0;
    const noPriv = await readPgDatabaseIdentity({
      executeRaw: async () => { calls++; return [{ ...baseRow, can_read_sys_id: false }] as never[]; },
    });
    expect(calls).toBe(1);
    expect(noPriv?.sys_id).toBeNull();
    // SQLSTATE 42501 on pg_control_system() falls back to sys_id: null.
    let callIdx = 0;
    const permDenied = await readPgDatabaseIdentity({
      executeRaw: async () => {
        if (callIdx++ === 0) return [{ ...baseRow, can_read_sys_id: true }] as never[];
        throw Object.assign(new Error('permission denied for function pg_control_system'), { code: '42501' });
      },
    });
    expect(permDenied?.sys_id).toBeNull();
    // Non-privilege error (e.g. statement_timeout 57014) must NOT be swallowed.
    let timeoutIdx = 0;
    await expect(readPgDatabaseIdentity({
      executeRaw: async () => {
        if (timeoutIdx++ === 0) return [{ ...baseRow, can_read_sys_id: true }] as never[];
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      },
    })).rejects.toThrow('statement timeout');
    // Capability refusal (engine_capability_missing) must always propagate.
    let capIdx = 0;
    await expect(readPgDatabaseIdentity({
      executeRaw: async () => {
        if (capIdx++ === 0) return [{ ...baseRow, can_read_sys_id: true }] as never[];
        throw Object.assign(new Error('capability missing'), { code: 'engine_capability_missing' });
      },
    })).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });

  test('rejects whitespace --from-url-env, attributes target identity failures accurately, and redacts auxiliary credentials', async () => {
    const fakePg = {
      kind: 'postgres',
      executeRaw: async () => [],
    } as unknown as BrainEngine;
    const archivedAt = '2026-10-01T12:00:00Z';
    const envVar = 'GBRAIN_TEST_NEG_12953_URL';

    // Whitespace-only env value fails with invalid_params.
    await expect(withEnv({ [envVar]: '   \t  ' }, () =>
      replayPurgesCli(fakePg, ['--archived-at', archivedAt, '--from-url-env', envVar]),
    )).rejects.toMatchObject({ code: 'invalid_params' });

    // Target-DB identity failure must propagate directly without blaming --from-url-env.
    const failingTarget = {
      kind: 'postgres',
      executeRaw: async () => { throw new Error('target_connection_lost_12953'); },
    } as unknown as BrainEngine;
    const targetErr = await withEnv({ [envVar]: 'postgres://127.0.0.1:1/pre_restore' }, () =>
      replayPurgesCli(failingTarget, ['--archived-at', archivedAt, '--from-url-env', envVar])
        .then(() => null, (e: unknown) => e),
    );
    expect(targetErr).toBeInstanceOf(Error);
    expect((targetErr as Error).message).toContain('target_connection_lost_12953');
    expect((targetErr as Error).message).not.toContain(envVar);

    // Auxiliary database_error must redact credentials even when password contains @, /, ?, or #.
    const pwWithSpecials = ['ex', 'p@ss'].join('') + '/w?rd#1';
    const qTok = ['ex', 'qtok', '999'].join('-');
    const unreachableUrl = `postgres://alice:${encodeURIComponent(pwWithSpecials)}@127.0.0.1:1/pre_restore?token=${qTok}`;
    const auxErr = await withEnv({ [envVar]: unreachableUrl }, () =>
      replayPurgesCli(fakePg, ['--archived-at', archivedAt, '--from-url-env', envVar])
        .then(() => null, (e: unknown) => e),
    );
    expect(auxErr).toMatchObject({ code: 'database_error' });
    const auxText = auxErr instanceof Error ? `${auxErr.message}\n${JSON.stringify(auxErr)}` : String(auxErr);
    expect(auxText).toContain(envVar);
    expect(auxText).not.toContain(pwWithSpecials);
    expect(auxText).not.toContain(encodeURIComponent(pwWithSpecials));
    expect(auxText).not.toContain(qTok);
    expect(auxText).not.toMatch(/postgres(?:ql)?:\/\/[^@\s*][^@\s]*@/i);

    // Unencoded password with ? and # in URL must also never leak on database_error.
    const rawSpecialPw = ['ex', 'my?sec'].join('') + '#1';
    const rawSpecialUrl = `postgres://alice:${rawSpecialPw}@127.0.0.1:1/pre_restore`;
    const rawAuxErr = await withEnv({ [envVar]: rawSpecialUrl }, () =>
      replayPurgesCli(fakePg, ['--archived-at', archivedAt, '--from-url-env', envVar])
        .then(() => null, (e: unknown) => e),
    );
    expect(rawAuxErr).toMatchObject({ code: 'database_error' });
    const rawAuxText = rawAuxErr instanceof Error ? `${rawAuxErr.message}\n${JSON.stringify(rawAuxErr)}` : String(rawAuxErr);
    expect(rawAuxText).not.toContain('my?sec');
    expect(rawAuxText).not.toContain(rawSpecialPw);
  });
});
