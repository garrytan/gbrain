/**
 * #11880: every save in a brain changes one counter row. A publication locked it before it stored a page's facts, and an
 * admission before it sent them, so storing or opening a few hundred facts made every other save wait. Both now do that
 * work first and take the row last (lock order: src/core/persistence/protocol.ts). PGLite, and with DATABASE_URL Postgres.
 */
import { expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from '#postgres';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { ADMIT_WRITE_EARLY_SQL, COMPLETE_WRITE_PURGE_PROBE_SQL, COMPLETE_WRITE_SQL } from '../src/core/engine-sql/persistence-journal.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { cancelWriteRequest } from '../src/core/persistence/control.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { lockCounters } from '../src/core/persistence/journal.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { git } from './helpers/git-publication.ts';
import { cli, op, page, twoSources, where, type Two } from './helpers/pages-move.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const transcriptOf = (topic: string) => ['---', 'title: Plan sync', 'type: meeting', 'date: 2026-01-01', '---',
  ...Array.from({ length: 32 }, (_, i) => `**${i % 2 ? 'Bob' : 'Alice'} Example:** Turn ${i + 1} about the ${topic} plan.`), ''].join('\n');
const transcript = transcriptOf('project');
/** `words` = 100 makes facts long enough that a page of them is a large intent. */
const extract = (engine: BrainEngine, slugs: string[], facts = 60, words = 100) => runExtractConversationFactsCore(engine, { sourceId: 'default', slugs, overrideDisabled: true, workers: 1, sleepMs: 0,
  extractor: async ({ turnText }: { turnText?: string }) => Array.from({ length: facts }, (_, i) => ({ fact: `Plan item ${i} of ${Bun.hash(turnText ?? '')} was agreed. ${'The plan stays as it is. '.repeat(words)}`,
    kind: 'fact' as const, source: 'test', entity_slug: null, confidence: 1 })) } as never);
const factTable = (rows: number) => ['---', 'type: company', 'title: Acme', '---', '', '# Acme', '', '## Facts', '', '<!--- gbrain:facts:begin -->',
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |', '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
  ...Array.from({ length: rows }, (_, i) => `| ${i + 1} | Orchard fact ${i + 1} | fact | 1.0 | private | medium | 2026-09-01 |  | fixture |  |`), '<!--- gbrain:facts:end -->', ''].join('\n');
async function openFacts(engine: BrainEngine) {
  const base = ['open-facts', '--source', 'default', '--created-before', '2999-01-01T00:00:00.000Z', '--limit', '3000', '--json'];
  const run = async (args: string[]) => {
    const lines: string[] = [], spy = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); });
    try { await runRepairCommand(engine, args); } finally { spy.mockRestore(); process.exitCode = 0; }
    return JSON.parse(lines.join('\n')).results[0];
  };
  const plan = await run(base);
  if (!plan.preview_hash) return plan;
  return run([...base, '--apply', '--expect', plan.preview_hash]);
}
const openRequests = (engine: BrainEngine) => engine.executeRaw<WriteRequest>("SELECT * FROM persistence_requests WHERE state IN ('queued','deferred','running','recovering') ORDER BY sequence");
async function until<T>(probe: () => Promise<T | undefined | false>, what: string, ms = 60_000): Promise<T> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(15)) { const value = await probe(); if (value) return value; }
  throw new Error(`timed out: ${what}`);
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test(`[${backend}] facts are stored and opened before the row every save needs is locked`, () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('default', 'meetings/plan-sync', transcript);
    await engine.executeRaw('CREATE TABLE seen_locked(step text, locked boolean)');
    await engine.executeRaw(`CREATE FUNCTION note_locked() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
      INSERT INTO seen_locked SELECT TG_ARGV[0], EXISTS (SELECT 1 FROM persistence_counters WHERE key='brain' AND pg_current_xact_id()::xid IN (xmin, xmax)); RETURN NEW; END $f$`);
    await engine.executeRaw("CREATE TRIGGER note_facts BEFORE INSERT OR UPDATE ON facts FOR EACH ROW EXECUTE FUNCTION note_locked('facts')");
    await engine.executeRaw("CREATE TRIGGER note_intent BEFORE INSERT ON persistence_requests FOR EACH ROW WHEN (octet_length(NEW.intent::text) > 200000) EXECUTE FUNCTION note_locked('large intent')");
    const seen = async () => {
      const rows = await engine.executeRaw<{ step: string; locked: boolean }>('SELECT DISTINCT step, locked FROM seen_locked ORDER BY step, locked');
      await engine.executeRaw('DELETE FROM seen_locked');
      return rows;
    };
    const facts = { step: 'facts', locked: false };
    expect((await extract(engine, ['meetings/plan-sync'])).pages_processed).toBe(1);
    // PGLite has one connection: no other save runs beside an admission there, so it keeps the shorter path.
    expect(await seen()).toEqual([facts, { step: 'large intent', locked: backend === 'pglite' }]);
    await put('default', 'companies/acme-example', factTable(20));
    expect(await seen()).toEqual([facts]);
    expect(await openFacts(engine)).toMatchObject({ complete: true, failed: [] });
    expect(await seen()).toEqual([facts]);
    expect(await engine.executeRaw("SELECT DISTINCT visibility FROM facts WHERE source_markdown_slug='companies/acme-example' AND expired_at IS NULL")).toEqual([{ visibility: 'world' }]);
  }), 240_000);

  test(`[${backend}] a completed request is read back whole, without fetching its intent`, () => twoSources(databaseUrl, async ({ engine, put }) => {
    const columns = await engine.executeRaw<{ name: string }>("SELECT column_name AS name FROM information_schema.columns WHERE table_name='persistence_requests' AND table_schema=current_schema() AND column_name<>'intent' ORDER BY 1");
    for (const sql of [ADMIT_WRITE_EARLY_SQL, COMPLETE_WRITE_SQL, COMPLETE_WRITE_PURGE_PROBE_SQL]) {
      expect(sql.slice(sql.lastIndexOf('id,principal_kind,')).match(/^[a-z_]+(?:,\s*[a-z_]+)*/)![0].split(',').map(c => c.trim()).sort()).toEqual(columns.map(c => c.name).sort());
    }
    await put('default', 'notes/large', page('Large', 'A long page. '.repeat(20_000)));
    const [row] = await engine.executeRaw<{ state: string; sequence: string; bytes: string }>("SELECT state, sequence::text, intent_bytes::text AS bytes FROM persistence_requests WHERE slug='notes/large'");
    expect(row!.state).toBe('committed');
    expect((await engine.getPage('notes/large', { sourceId: 'default' }))!.compiled_truth).toContain('A long page.');
    expect(await engine.executeRaw("SELECT outstanding_count::int AS n, intent_bytes::int AS bytes FROM persistence_counters WHERE key='brain'")).toEqual([{ n: 0, bytes: 0 }]);
  }), 240_000);

  test(`[${backend}] savers, facts, repairs, a sync, page moves and cancels at once, with publications killed: nothing deadlocks, is lost or counted twice`, () => twoSources(databaseUrl, async brain => {
    const { engine, root } = brain;
    await seedRace(brain);
    const monitor = databaseUrl ? postgres(databaseUrl, { max: 1, prepare: false }) : undefined;
    const [{ name }] = await engine.executeRaw<{ name: string }>('SELECT current_database() AS name') as [{ name: string }];
    const deadlocks = async () => monitor ? Number((await monitor`SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname=${name}`)[0]!.n) : 0;
    const before = await deadlocks(), cycles = new Set<string>(), late: string[] = [], seen = new Set<bigint>();
    let running = true, newest = 0n, publications = 0, killed = 0;
    // A publication in five dies after its last statement and before its commit.
    installFaultHook(async point => { if (point === 'publication:before_commit' && ++publications % 5 === 0) { killed++; throw Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }); } });
    const watch = (async () => { while (running) {
      // Whoever has seen a sequence number has seen every earlier one: none may turn up behind it later.
      const rows = await engine.executeRaw<{ sequence: string }>('SELECT sequence::text FROM persistence_requests ORDER BY sequence'), fresh = rows.map(row => BigInt(row.sequence)).filter(n => !seen.has(n));
      late.push(...fresh.filter(n => n < newest).map(String));
      for (const n of fresh) seen.add(n);
      newest = fresh.at(-1) ?? newest;
      for (const row of monitor ? await monitor`SELECT a.pid, b.pid AS other FROM pg_stat_activity a JOIN pg_stat_activity b ON b.pid=ANY(pg_blocking_pids(a.pid)) AND a.pid=ANY(pg_blocking_pids(b.pid)) WHERE a.datname=${name}` : []) cycles.add(`${row.pid} ${row.other}`);
      await Bun.sleep(monitor ? 25 : 250);
    } })();
    const saved = new Map<string, { source: string; body: string }>(), cancelled = new Set<string>();
    const saver = async (source: string, who: string) => { for (let i = 0; i < 10; i++) {
      const slug = `notes/${who}-${i}`, body = `Body ${i} of ${who} ${randomUUID()}`;
      await persist(brain, source, slug, page(slug, body));
      saved.set(slug, { source, body });
    } };
    const canceller = async () => { for (let i = 0; i < 8; i++) {
      const slug = `notes/cancel-${i}`, requestId = randomUUID(), body = `Maybe ${i} ${randomUUID()}`;
      const put = persist(brain, i % 2 ? 'default' : 'private', slug, page(slug, body), requestId).then(() => 'saved', () => 'refused');
      const row = await until(async () => (await engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE request_id=$1::uuid', [requestId]))[0], 'admission');
      const end = await cancelWriteRequest(engine, { kind: row.principal_kind, id: row.principal_id }, requestId);
      await put;
      const [last] = await engine.executeRaw<{ state: string }>('SELECT state FROM persistence_requests WHERE request_id=$1::uuid', [requestId]);
      if (end!.state === 'cancelled') cancelled.add(slug);
      expect(last!.state).toBe(end!.state === 'cancelled' ? 'cancelled' : 'committed');
      if (last!.state === 'committed') saved.set(slug, { source: i % 2 ? 'default' : 'private', body });
    } };
    // PGLite works out the fingerprint of every fact on its one thread, so long facts there stop the clock of the other lanes.
    const conversations = async () => { for (const slug of MEETINGS) await extract(engine, [slug], 60, databaseUrl ? 100 : 2); };
    // The repair and the move both answer on the console, so they take turns.
    const upkeep = async () => {
      await until(async () => { const report = await openFacts(engine); expect(report.failed).toEqual([]); return report.complete; }, 'the repair');
      for (const slug of ['notes/move-0', 'notes/move-1']) await until(async () => {
        const args = [slug, '--from', 'default', '--to', 'private', '--open'], { doc } = await cli(engine, ...args);
        if (doc.pages.length) await cli(engine, ...args, '--apply', '--expect', doc.hash).catch(() => undefined);
        return (await where(engine, slug))[0]?.source_id === 'private';
      }, `${slug} to move`);
    };
    const syncs = async () => { for (let i = 0; i < 3; i++) {
      writeFileSync(join(root, `synced-${i}.md`), page(`Synced ${i}`, `From the editor ${i}`));
      await until(async () => { try { git(root, 'add', `synced-${i}.md`); git(root, 'commit', '-qm', `edit ${i}`, '--', `synced-${i}.md`); return true; } catch { return false; } }, 'the checkout to be free');
      await until(async () => { await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true }).catch(() => undefined); return await engine.getPage(`synced-${i}`, { sourceId: 'default' }) !== null; }, 'the sync', 90_000);
    } };
    try {
      const lanes = await Promise.allSettled([saver('default', 'a'), saver('private', 'b'), saver('private', 'c'), canceller(), conversations(), upkeep(), syncs()]);
      expect(lanes.flatMap(lane => lane.status === 'rejected' ? [String((lane.reason as Error).stack ?? lane.reason)] : [])).toEqual([]);
      await until(async () => !(await openRequests(engine)).length, 'open requests to finish');
    } finally { running = false; await watch; installFaultHook(undefined); }
    const found = { deadlocks: await deadlocks() - before, cycles: [...cycles], late };
    await monitor?.end();
    console.log('[facts race]', backend, JSON.stringify({ ...found, killed, publications, saved: saved.size, cancelled: cancelled.size }));
    expect(killed).toBeGreaterThan(0);
    expect(found).toEqual({ deadlocks: 0, cycles: [], late: [] });
    for (const [slug, { source, body }] of saved) expect((await engine.getPage(slug, { sourceId: source }))?.compiled_truth).toContain(body);
    for (const slug of cancelled) expect(await where(engine, slug)).toEqual([]);
    for (const slug of ['notes/move-0', 'notes/move-1']) expect(await where(engine, slug)).toMatchObject([{ source_id: 'private' }]);
    for (const slug of MEETINGS) {
      const [n] = await engine.executeRaw<{ all: number; distinct: number }>("SELECT count(*)::int AS all, count(DISTINCT fact)::int AS distinct FROM facts WHERE source_markdown_slug=$1 AND fact LIKE 'Plan item%' AND expired_at IS NULL", [slug]);
      expect(n!.all).toBeGreaterThanOrEqual(60);
      expect(n!.all).toBe(n!.distinct);
    }
    expect(await engine.executeRaw(`SELECT c.outstanding_count::int AS open, c.intent_bytes::int AS bytes, c.recovery_bytes::int AS recovery, (c.lifetime_ids=(SELECT count(*) FROM persistence_requests)+(SELECT count(*) FROM persistence_topology_changes)) AS each_once
      FROM persistence_counters c WHERE key='brain'`)).toEqual([{ open: 0, bytes: 0, recovery: 0, each_once: true }]);
  }), 300_000);

  if (backend !== 'postgres') continue;

  /** Stops the publication of a conversation in the middle of storing its facts, for as long as the returned hold lasts. */
  const paused = async ({ engine, put }: Two) => {
    await put('default', 'meetings/plan-sync', transcript);
    await engine.executeRaw('CREATE TABLE pause_facts(on_hold boolean)');
    await engine.executeRaw('INSERT INTO pause_facts VALUES (true)');
    await engine.executeRaw(`CREATE FUNCTION pause_fact() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
      WHILE EXISTS (SELECT 1 FROM pause_facts WHERE on_hold) LOOP PERFORM pg_sleep(0.01); END LOOP; RETURN NEW; END $f$`);
    await engine.executeRaw('CREATE TRIGGER pause_fact BEFORE INSERT ON facts FOR EACH ROW EXECUTE FUNCTION pause_fact()');
    const done = extract(engine, ['meetings/plan-sync'], 10);
    await until(async () => (await engine.executeRaw("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='PgSleep'")).length > 0, 'the facts insert');
    const [row] = await openRequests(engine);
    return { row: row!, done, resume: () => engine.executeRaw('UPDATE pause_facts SET on_hold=false') };
  };
  const stored = async (engine: BrainEngine) => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE source_markdown_slug='meetings/plan-sync' AND fact LIKE 'Plan item%'"))[0]!.n;

  test('[postgres] while one page\'s facts are being stored, other pages save in both sources, and a cancel holds nobody up', () => twoSources(databaseUrl, async brain => {
    const { engine, put } = brain, { row, done, resume } = await paused(brain);
    const cancel = cancelWriteRequest(engine, { kind: row.principal_kind, id: row.principal_id }, row.request_id);
    const same = put('default', 'notes/same-source', page('Same', 'Saved meanwhile too.'));
    try {
      expect(await put('private', 'notes/other-source', page('Other', 'Saved meanwhile.'))).toMatchObject({ slug: 'notes/other-source', status: 'created_or_updated' });
      expect(await same).toMatchObject({ status: 'created_or_updated' });
      expect(await stored(engine)).toBe(0);
    } finally { await resume(); }
    expect((await done).pages_processed).toBe(1);
    expect((await cancel)!.state).toBe('committed');
    expect(await stored(engine)).toBeGreaterThan(0);
  }), 240_000);

  test('[postgres] an older gbrain that cancels while the facts are being stored loses nothing: they are all there, or none and the request is cancelled', () => twoSources(databaseUrl, async brain => {
    const { engine } = brain, { row, done, resume } = await paused(brain);
    // As releases before this order cancel: the counters first, then the request's row, waiting for it.
    const older = engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await lockCounters(tx, ['brain', `principal:${row.principal_kind}:${row.principal_id}`]);
      const [current] = await tx.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE id=$1::uuid FOR UPDATE', [row.id]);
      return current!.state;
    }).then(state => state, (error: { code?: string }) => error.code);
    await until(async () => (await engine.executeRaw("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).length > 0, 'the older cancel to wait');
    await resume();
    expect(['running', 'queued', 'committed', 'recovering', '40P01', '55P03']).toContain(await older as string);
    expect((await done).pages_processed).toBe(1);
    expect(await stored(engine)).toBeGreaterThan(0);
    expect(await engine.executeRaw('SELECT state FROM persistence_requests WHERE id=$1::uuid', [row.id])).toEqual([{ state: 'committed' }]);
  }), 240_000);
}

const MEETINGS = ['meetings/one', 'meetings/two', 'meetings/three'];
async function seedRace({ engine, put }: Two): Promise<void> {
  for (const slug of MEETINGS) await put('default', slug, transcriptOf(slug));
  for (const i of [0, 1]) await put('default', `notes/move-${i}`, page(`Move ${i}`, `Moves ${i}`));
  await put('default', 'companies/acme-example', factTable(150));
  await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug)
    SELECT 'default','companies/acme-example','Unfenced fact ' || i,'fact','private','mcp:extract_facts','companies/acme-example' FROM generate_series(1,150) i`), TEST_WRITE_ATTRIBUTION)); // gbrain-allow-direct-insert: legacy database-only facts for the repair
}
/** Saves with one request id until it is answered, as an agent does after a lost answer. */
async function persist({ engine, ctx }: Two, source: string, slug: string, content: string, requestId = randomUUID()): Promise<void> {
  for (let tries = 1; ; tries++) {
    try { await op('put_page').handler({ ...ctx, sourceId: source }, { slug, content, source_id: source, request_id: requestId, wait_ms: 30_000 }); return; } catch (error) {
      const [row] = await engine.executeRaw<{ state: string }>('SELECT state FROM persistence_requests WHERE request_id=$1::uuid', [requestId]);
      if (tries >= 8 || row?.state === 'cancelled' || row?.state === 'failed') throw error;
      await Bun.sleep(100);
    }
  }
}
