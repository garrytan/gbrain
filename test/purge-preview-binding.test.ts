/**
 * A fact purge deletes only what the user saw. The dry run names every statement it would delete (the ones that differ
 * from the target only in capitals or punctuation with their text) and the pages it would edit; `--yes` needs the
 * revision of that dry run and refuses when anything it would delete changed since. PGLite; Postgres too when
 * DATABASE_URL is set. No provider calls.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { operations } from '../src/core/operations.ts';
import { runForget } from '../src/commands/recall.ts';
import { renderPurgeReceipt, runForgetPurge, type PurgeCliIo } from '../src/commands/forget-purge.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { keptBrain, note, PAGE, type KeptBrain } from './helpers/kept-brain.ts';
import { openTwinBrain } from './helpers/segmented-twins.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const EARLY = 'Clock drift was -5ms';
const LATE = 'Clock drift was 5ms';
const SLUG = 'people/alice-example';
const home = mkdtempSync(join(tmpdir(), 'gbrain-purge-preview-'));
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;

const page = (claims: string[]) => `---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\nProse.\n\n## Facts\n\n<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${claims.map((c, i) => `| ${i + 1} | ${c} | fact | 1.0 | world | medium |  |  | chat |  |`).join('\n')}
<!--- gbrain:facts:end -->\n`;
const write = (engine: BrainEngine, claims: string[]) => importFromContent(engine, SLUG, page(claims), { noEmbed: true, sourceId: 'default' });
const save = async (engine: BrainEngine, claims: string[]) => { await write(engine, claims); await runExtractFacts(engine, { slugs: [SLUG] }); };
const stored = async (engine: BrainEngine) => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts ORDER BY id')).map(r => r.fact);
const idOf = async (engine: BrainEngine, fact: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 ORDER BY id LIMIT 1', [fact]))[0]!.id);

async function cli(engine: BrainEngine, args: string[], io: PurgeCliIo = { interactive: () => false }, run: (args: string[]) => Promise<void> = args => runForgetPurge(engine, args, io)): Promise<{ out: string; err: string; code: number }> {
  let out = '', err = '';
  const o = process.stdout.write.bind(process.stdout), e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => { err += String(chunk); return true; }) as typeof process.stderr.write;
  _resetCliExitVerdictForTests();
  try { await withEnv({ GBRAIN_HOME: home }, () => run(args)); } finally { process.stdout.write = o; process.stderr.write = e; }
  const code = currentExitCode();
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
  return { out, err, code };
}
const dryRun = async (engine: BrainEngine, id: number) => JSON.parse((await cli(engine, [String(id), '--purge', '--dry-run', '--json'])).out) as Record<string, any>;
const confirm = (engine: BrainEngine, id: number, revision: string) => cli(engine, [String(id), '--purge', '--yes', '--expected-revision', revision, '--request-id', randomUUID(), '--json']);

beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
  const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engines.push(lite);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(pg.engine); closePostgres = pg.close;
  }
  for (const engine of engines) await registerLocalWriter(engine, 'cli');
}), 120_000);
afterAll(async () => { await engines[0]?.disconnect(); await closePostgres?.(); rmSync(home, { recursive: true, force: true }); });
beforeEach(async () => {
  for (const engine of engines) await engine.transaction(async tx => {
    for (const table of ['persistence_effects', 'persistence_requests', 'fact_purges', 'take_purges', 'take_proposals', 'write_gate_holds', 'open_loops', 'facts', 'page_versions', 'content_chunks', 'pages']) await tx.executeRaw(`DELETE FROM ${table}`);
  });
});
/** The same engine, with `act` run once just before the first statement that contains `sql`, inside its transaction. */
function beforeSql(engine: BrainEngine, sql: string, act: (tx: BrainEngine) => Promise<void>): BrainEngine {
  let done = false;
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, { get(t, key) {
    const value = Reflect.get(t, key, t);
    if (typeof value !== 'function') return value;
    if (key === 'transaction') return (body: (tx: BrainEngine) => Promise<unknown>, ...rest: unknown[]) => value.call(t, (tx: BrainEngine) => body(wrap(tx)), ...rest);
    if (key === 'executeRaw') return async (text: string, ...rest: unknown[]) => {
      if (!done && text.includes(sql)) { done = true; await act(t); }
      return value.call(t, text, ...rest);
    };
    return value.bind(t);
  } });
  return wrap(engine);
}
/** Both brains share this home and are emptied between cases, so a purge record left behind would look like one from before a restore. */
const forgetPurgeRecord = () => { for (const file of ['purge-events.jsonl', 'purge-events.last.json']) rmSync(join(home, '.gbrain', file), { force: true }); };
const each = (name: string, body: (engine: BrainEngine) => Promise<void>) => test(name, async () => { for (const engine of engines) { forgetPurgeRecord(); await body(engine); } }, 60_000);

describe('a fact purge deletes only what the user saw', () => {
  each('--yes refuses when a fact was saved after the dry run, and purges only once the new list is confirmed', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const seen = await dryRun(engine, id);
    expect(seen.would_delete).toEqual([{ store: 'facts', id, about: SLUG, page: SLUG, row: 1, same_text: true }]);
    await save(engine, [EARLY, LATE]);

    const blind = await cli(engine, [String(id), '--purge', '--yes', '--request-id', randomUUID(), '--json']);
    expect(blind.code).toBe(3);
    const stale = await confirm(engine, id, seen.expected_revision);
    expect(stale.code).toBe(3);
    expect(await stored(engine)).toEqual([EARLY, LATE]);

    const now = await dryRun(engine, id);
    expect(now.would_delete).toHaveLength(2);
    expect([10, 19]).toContain((await confirm(engine, id, now.expected_revision)).code);
    expect(await stored(engine)).toEqual([]);
  });

  each('the dry run gives the text of every other fact it would delete, and the terminal shows it before asking', async engine => {
    await save(engine, [EARLY, LATE, 'Likes green tea']);
    const id = await idOf(engine, EARLY), other = await idOf(engine, LATE);
    const dry = await dryRun(engine, id);
    expect(dry.would_delete).toEqual([
      { store: 'facts', id, about: SLUG, page: SLUG, row: 1, same_text: true },
      { store: 'facts', id: other, about: SLUG, page: SLUG, row: 2, same_text: false, text: LATE },
    ]);
    expect(dry.would_edit_pages).toEqual([SLUG]);
    const cancelled = await cli(engine, [String(id), '--purge'], { interactive: () => true, readToken: async () => 'no' });
    expect(cancelled.code).toBe(3);
    expect(cancelled.out).toContain(`fact #${other} about ${SLUG} on ${SLUG} row 2: DIFFERENT TEXT "${LATE}"`);
    expect(cancelled.out).toContain(`  - ${SLUG}\n`);
    expect(cancelled.out).not.toContain(EARLY);
    expect(await stored(engine)).toEqual([EARLY, LATE, 'Likes green tea']);
  });

  each('a row that is only on the page yet is named too, and adding one after the dry run refuses', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const seen = await dryRun(engine, id);
    await write(engine, [EARLY, LATE]);
    expect((await confirm(engine, id, seen.expected_revision)).code).toBe(3);
    expect((await dryRun(engine, id)).would_delete).toContainEqual({ store: 'facts_table', about: null, page: SLUG, row: 2, same_text: false, text: LATE });
    const [row] = await engine.executeRaw<{ compiled_truth: string }>('SELECT compiled_truth FROM pages WHERE slug=$1', [SLUG]);
    expect(row!.compiled_truth).toContain(LATE);
  });

  each('a fact whose text changed under the same id after the dry run refuses', async engine => {
    await engine.insertFact({ fact: EARLY, kind: 'fact', visibility: 'world', source: 'chat', entity_slug: SLUG } as never, { source_id: 'default' });
    const id = await idOf(engine, EARLY);
    const seen = await dryRun(engine, id);
    await engine.executeRaw('UPDATE facts SET fact=$2 WHERE id=$1', [id, LATE]);
    expect((await confirm(engine, id, seen.expected_revision)).code).toBe(3);
    expect(await stored(engine)).toEqual([LATE]);
  });

  each('held writes and proposed takes are named, and one added after the dry run refuses', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const seen = await dryRun(engine, id);
    await engine.executeRaw(`INSERT INTO write_gate_holds (kind,source_id,slug,fingerprint,detector_version,tier,payload) VALUES ('fact','default',$1,'f',1,'untrusted',$2::text::jsonb)`,
      [SLUG, JSON.stringify({ fact: LATE, entity_slug: SLUG })]);
    expect((await confirm(engine, id, seen.expected_revision)).code).toBe(3);
    const held = await dryRun(engine, id);
    expect(held.would_stop_uploads).toBe(0);
    expect(held.would_delete[1]).toMatchObject({ store: 'write_gate_holds', about: SLUG, page: SLUG, same_text: false, text: LATE });
    await engine.executeRaw(`INSERT INTO take_proposals (source_id,page_slug,content_hash,prompt_version,proposal_run_id,claim_text,kind,holder,weight,model_id)
      VALUES ('default',$1,'h','p','r',$2,'take','world',0.5,'m')`, [SLUG, LATE]);
    expect((await confirm(engine, id, held.expected_revision)).code).toBe(3);
    expect((await dryRun(engine, id)).would_delete[2]).toMatchObject({ store: 'take_proposals', page: SLUG, same_text: false, text: LATE });
    expect(await engine.executeRaw('SELECT 1 FROM write_gate_holds')).toHaveLength(1);
  });

  each('the command the dry run prints works as printed, and the receipt keeps no text', async engine => {
    await save(engine, [EARLY, LATE]);
    const id = await idOf(engine, EARLY);
    const dry = await dryRun(engine, id);
    const command = /^Without a terminal: gbrain --brain host forget (.+)$/.exec(dry.next.at(-1))![1]!;
    const done = await cli(engine, [...command.split(' '), '--json']);
    expect([10, 19]).toContain(done.code);
    expect(done.out).not.toContain(LATE);
    expect(done.out).not.toContain(EARLY);
    expect(await stored(engine)).toEqual([]);
    const journal = await engine.executeRaw(`SELECT intent,outcome FROM persistence_requests WHERE operation='purge_fact'`);
    expect(JSON.stringify(journal)).not.toContain('5ms');
  });

  each('--all-subjects names what other people\'s pages lose, and the printed command keeps the flag', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    await engine.insertFact({ fact: LATE, kind: 'fact', visibility: 'world', source: 'chat', entity_slug: 'people/bob-example' } as never, { source_id: 'default' });
    expect((await dryRun(engine, id)).would_delete).toHaveLength(1);
    const wide = JSON.parse((await cli(engine, [String(id), '--purge', '--all-subjects', '--dry-run', '--json'])).out);
    expect(wide.would_delete[1]).toMatchObject({ store: 'facts', about: 'people/bob-example', same_text: false, text: LATE });
    expect(wide.next.at(-1)).toContain('--all-subjects');
    expect((await confirm(engine, id, wide.expected_revision)).code).toBe(3);
    expect(await stored(engine)).toEqual([EARLY, LATE]);
  });

  each('a fact that moved to another person or changed its visibility after the dry run refuses', async engine => {
    await engine.insertFact({ fact: EARLY, kind: 'fact', visibility: 'world', source: 'chat', entity_slug: SLUG } as never, { source_id: 'default' });
    await engine.insertFact({ fact: EARLY, kind: 'fact', visibility: 'world', source: 'chat', entity_slug: 'people/bob-example' } as never, { source_id: 'default' });
    const id = await idOf(engine, EARLY);
    const wide = async () => JSON.parse((await cli(engine, [String(id), '--purge', '--all-subjects', '--dry-run', '--json'])).out) as Record<string, any>;
    const confirmWide = (revision: string) => cli(engine, [String(id), '--purge', '--all-subjects', '--yes', '--expected-revision', revision, '--request-id', randomUUID(), '--json']);
    const before = await wide();
    await engine.executeRaw(`UPDATE facts SET entity_slug='people/carol-example' WHERE entity_slug='people/bob-example'`);
    expect((await confirmWide(before.expected_revision)).code).toBe(3);
    const moved = await wide();
    await engine.executeRaw(`UPDATE facts SET visibility='private'`);
    expect((await confirmWide(moved.expected_revision)).code).toBe(3);
    expect(await stored(engine)).toEqual([EARLY, EARLY]);
  });

  each('the same event in two years is shown with both dates', async engine => {
    for (const year of [2025, 2026]) await engine.insertFact({ fact: EARLY, kind: 'event', visibility: 'world', source: 'chat', entity_slug: SLUG, valid_from: new Date(`${year}-03-15T00:00:00Z`) } as never, { source_id: 'default' });
    const dry = await cli(engine, [String(await idOf(engine, EARLY)), '--purge', '--dry-run']);
    expect(dry.out).toContain('dated 2025-03-15: the same text');
    expect(dry.out).toContain('dated 2026-03-15: the same text');
  });

  each('a second table row with the same words is listed on its own', async engine => {
    await save(engine, [EARLY]);
    await write(engine, [EARLY, EARLY]);
    const id = await idOf(engine, EARLY);
    expect((await dryRun(engine, id)).would_delete).toEqual([
      { store: 'facts', id, about: SLUG, page: SLUG, row: 1, same_text: true },
      { store: 'facts_table', about: null, page: SLUG, row: 2, same_text: true },
    ]);
  });

  each('an open loop the purge deletes with the fact is shown', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const seen = await dryRun(engine, id);
    await engine.executeRaw(`INSERT INTO open_loops (source_id,dedup_key,loop_type,counterparty_slug,summary,detector,fact_id) VALUES ('default','k','commitment_owed_by_me',$1,'Send Alice the clock log','manual',$2)`, [SLUG, id]);
    expect((await confirm(engine, id, seen.expected_revision)).code).toBe(3);
    expect((await dryRun(engine, id)).would_delete[1]).toMatchObject({ store: 'open_loops', about: SLUG, same_text: false, text: 'Send Alice the clock log' });
    expect(await engine.executeRaw('SELECT 1 FROM open_loops')).toHaveLength(1);
  });

  each('a timeline row linked to the fact is shown with its text, and one filed after the dry run refuses', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const file = (summary: string) => engine.executeRaw(`INSERT INTO timeline_entries (page_id,date,source,summary,detail) SELECT id,'2026-03-15','manual',$2,$3 FROM pages WHERE slug=$1`, [SLUG, summary, `fact_id=${id}`]);
    await file('Clock five behind');
    const seen = await dryRun(engine, id);
    expect(seen.would_delete[1]).toMatchObject({ store: 'timeline_entries', page: SLUG, date: '2026-03-15', same_text: false, text: 'Clock five behind' });
    await file('Clock seven behind');
    expect((await confirm(engine, id, seen.expected_revision)).code).toBe(3);
    expect(await engine.executeRaw('SELECT 1 FROM timeline_entries')).toHaveLength(2);
    expect([10, 19]).toContain((await confirm(engine, id, (await dryRun(engine, id)).expected_revision)).code);
    expect(await engine.executeRaw('SELECT 1 FROM timeline_entries')).toHaveLength(0);
  });

  each('a held write that arrives while the purge runs is never deleted unseen', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const seen = await dryRun(engine, id);
    let arrived = false;
    const late = beforeSql(engine, 'DELETE FROM write_gate_holds', async t => {
      arrived = true;
      await t.executeRaw(`INSERT INTO write_gate_holds (kind,source_id,slug,fingerprint,detector_version,tier,payload) VALUES ('fact','default',$1,'f',1,'untrusted',$2::text::jsonb)`, [SLUG, JSON.stringify({ fact: LATE, entity_slug: SLUG })]);
    });
    const done = await confirm(late, id, seen.expected_revision);
    expect(arrived).toBe(true);
    expect(done.code).toBe(3);
    expect(await stored(engine)).toEqual([EARLY]);
  });

  each('an open loop that is rewritten while the purge runs is never deleted unseen', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    await engine.executeRaw(`INSERT INTO open_loops (source_id,dedup_key,loop_type,counterparty_slug,summary,detector,fact_id) VALUES ('default','k','commitment_owed_by_me',$1,'Send Alice the clock log','manual',$2)`, [SLUG, id]);
    const seen = await dryRun(engine, id);
    const late = beforeSql(engine, 'DELETE FROM open_loops', async t => { await t.executeRaw(`UPDATE open_loops SET summary='Pay Alice for the clock'`); });
    expect((await confirm(late, id, seen.expected_revision)).code).toBe(3);
    expect(await stored(engine)).toEqual([EARLY]);
    expect(await engine.executeRaw('SELECT 1 FROM open_loops')).toHaveLength(1);
    expect([10, 19]).toContain((await confirm(engine, id, (await dryRun(engine, id)).expected_revision)).code);
    expect(await engine.executeRaw('SELECT 1 FROM open_loops')).toHaveLength(0);
  });

  each('a table row that now states another date is listed next to the stored fact', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    await importFromContent(engine, SLUG, page([EARLY]).replace('| world | medium |  |', '| world | medium | 2026-03-15 |'), { noEmbed: true, sourceId: 'default' });
    expect((await dryRun(engine, id)).would_delete).toEqual([
      { store: 'facts', id, about: SLUG, page: SLUG, row: 1, same_text: true },
      { store: 'facts_table', about: null, page: SLUG, row: 1, date: '2026-03-15', same_text: true },
    ]);
  });

  each('control characters in a stored cell cannot hide a line of the list', async engine => {
    await save(engine, [EARLY, LATE]);
    const id = await idOf(engine, EARLY);
    const hide = '\u001b[1A\u001b[2K\r\u202e2026';
    await importFromContent(engine, SLUG, page([EARLY, LATE, EARLY]).replace(`| 3 | ${EARLY} | fact | 1.0 | world | medium |  |`, `| 3 | ${EARLY} | fact | 1.0 | world | medium | ${hide} |`), { noEmbed: true, sourceId: 'default' });
    const shown = await cli(engine, [String(id), '--purge'], { interactive: () => true, readToken: async () => 'no' });
    expect(shown.out).toContain(`DIFFERENT TEXT "${LATE}"\n`);
    expect(shown.out).toContain('\\u{1b}[1A');
    expect(shown.out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
  });

  each('a confirmation from one brain does not purge the same fact in another brain', async engine => {
    await engine.insertFact({ fact: EARLY, kind: 'fact', visibility: 'world', source: 'chat', entity_slug: SLUG } as never, { source_id: 'default' });
    const id = await idOf(engine, EARLY);
    const seen = await dryRun(engine, id);
    const [own] = await engine.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain WHERE singleton=1');
    await engine.executeRaw('UPDATE persistence_brain SET brain_id=$1::uuid WHERE singleton=1', [randomUUID()]);
    try {
      expect((await confirm(engine, id, seen.expected_revision)).code).toBe(3);
      expect(await stored(engine)).toEqual([EARLY]);
    } finally { await engine.executeRaw('UPDATE persistence_brain SET brain_id=$1::uuid WHERE singleton=1', [own!.id]); }
  });

  each('the printed command names the brain that was previewed', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const mounts = join(home, 'mounts-test.json');
    writeFileSync(mounts, JSON.stringify({ version: 1, mounts: [{ id: 'work', path: join(home, 'work'), engine: 'pglite', database_path: join(home, 'work.pglite'), enabled: true }] }), { mode: 0o600 });
    await withEnv({ GBRAIN_BRAIN_ID: 'work', GBRAIN_MOUNTS_PATH: mounts }, async () => {
      expect((await dryRun(engine, id)).next.at(-1)).toContain(`gbrain --brain work forget ${id} --purge --yes --request-id `);
      expect((await dryRun(engine, id)).next.at(-1)).toMatch(/ --expected-revision [0-9a-f]{16} --source default$/);
    });
  });

  for (const form of [['--expected-revision', 'abc'], ['--expected-revision=abc']]) each(`a plain forget with ${form[0]} is refused and forgets nothing`, async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const refused = await cli(engine, [String(id), '--yes', ...form, '--request-id', randomUUID(), '--json'], undefined, args => runForget(engine, args));
    expect(refused.code).not.toBe(0);
    expect(await engine.executeRaw('SELECT 1 FROM facts WHERE expired_at IS NULL')).toHaveLength(1);
    expect(await engine.executeRaw('SELECT 1 FROM fact_withdrawals')).toHaveLength(0);
  });

  each('purge_fact itself refuses a confirmation that carries no revision', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const ctx = { engine, sourceId: 'default', remote: false, dryRun: false, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    const purge = operations.find(o => o.name === 'purge_fact')!;
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const dry = await purge.handler(ctx, { id, dry_run: true }) as Record<string, string>;
      await expect(purge.handler(ctx, { id, confirm: dry.confirm_token, request_id: randomUUID() })).rejects.toMatchObject({ code: 'confirmation_required' });
    });
    expect(await stored(engine)).toEqual([EARLY]);
  });
});

for (const kind of testBackends()) test(`${kind}: a table row of a page stored in segments is named like one of an inline page`, async () => {
  const slugs = { inline: 'people/ina-example', segmented: 'people/sei-example' };
  const brain = await openTwinBrain(kind, [slugs.inline], async seed => {
    await seed.setSwitch(false); await seed.put(slugs.inline, 1_100_000);
    await seed.setSwitch(true); await seed.put(slugs.segmented, 1_100_000);
  });
  try {
    for (const [storage, slug] of Object.entries(slugs)) {
      brain.setChatReply(JSON.stringify({ facts: [{ fact: LATE, kind: 'fact', entity: slug, confidence: 1, notability: 'high' }] }));
      expect(await brain.call('extract_facts', { turn_text: `Synthetic record. ${LATE}.`, visibility: 'world' }, slug)).toMatchObject({ inserted: 1 });
      expect(await brain.storageOf(slug)).toBe(storage);
      await brain.engine.transaction(tx => withCoordinatedWrite(tx, [brain.sourceId],
        () => tx.executeRaw('UPDATE facts SET fact=$3 WHERE source_id=$1 AND source_markdown_slug=$2', [brain.sourceId, slug, EARLY]), TEST_WRITE_ATTRIBUTION));
      const [fact] = await brain.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [brain.sourceId, slug]);
      const dry = await brain.call('purge_fact', { id: Number(fact!.id), dry_run: true }, slug);
      expect(dry.would_delete).toContainEqual(expect.objectContaining({ store: 'facts_table', page: slug, same_text: false, text: LATE }));
    }
  } finally { await brain.close(); }
}, 600_000);

/** Alice's fact, and a deleted page whose copy will hold Bob's fact, a take, a timeline entry of Alice's fact and a table row, each worded its own way. */
const deletedPageWithOthers = async (at: KeptBrain): Promise<number> => {
  await at.put(SLUG, '---\ntitle: Alice Example\ntype: person\n---\n# Alice Example');
  await at.put(PAGE, note('The plan.'));
  const page = await at.id(PAGE);
  const fact = await at.raw(async () => {
    const alice = await at.engine.insertFact({ fact: EARLY, kind: 'fact', source: 'test', entity_slug: SLUG } as never, { source_id: 'default' });
    const bob = await at.engine.insertFact({ fact: LATE, kind: 'fact', source: 'test', entity_slug: 'people/bob-example', visibility: 'private', valid_from: new Date('2026-04-02T00:00:00Z') } as never, { source_id: 'default' });
    await at.engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [bob.id, PAGE]);
    await at.engine.addTakesBatch([{ page_id: page, row_num: 3, claim: 'clock drift was 5ms!', kind: 'take', holder: 'people/bob-example', weight: 0.7 }]);
    await at.engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-04-20', 'test', 'Bob measured the clock again', $2)`, [page, `fact_id=${alice.id}`]);
    return Number(alice.id);
  });
  await at.remove(PAGE);
  return fact;
};
const inCopies = async (at: KeptBrain) => (await at.engine.executeRaw<{ text: string }>(`SELECT COALESCE(data->>'fact', data->>'claim', data->>'summary') AS text FROM kept_page_rows WHERE tbl IN ('facts', 'takes', 'timeline_entries') ORDER BY 1`)).map(r => r.text).sort();
const OTHERS = [LATE, 'clock drift was 5ms!', 'Bob measured the clock again'].sort();

for (const kind of testBackends()) for (const managed of [true, false]) {
  const on = `${kind}, managed writing ${managed ? 'on' : 'off'}`;
  test(`${on}: the dry run lists what goes from the kept copy of a deleted page`, () => keptBrain(kind, managed, async at => {
    const id = await deletedPageWithOthers(at);
    await at.night();
    expect(await inCopies(at)).toEqual(OTHERS);
    const [copy] = await at.copies(PAGE);
    const dry = await at.call('purge_fact', { id, dry_run: true });
    const kept = (dry.would_delete as Array<{ store: string }>).filter(s => s.store.startsWith('kept_'));
    expect(kept).toHaveLength(3);
    expect(kept).toEqual(expect.arrayContaining([
      { store: 'kept_facts', id: copy!.id, about: 'people/bob-example', page: PAGE, date: '2026-04-02', same_text: false, text: LATE },
      { store: 'kept_takes', id: copy!.id, about: null, page: PAGE, row: 3, same_text: false, text: 'clock drift was 5ms!' },
      { store: 'kept_timeline_entries', id: copy!.id, about: null, page: PAGE, date: '2026-04-20', same_text: false, text: 'Bob measured the clock again' },
    ]));
    expect(renderPurgeReceipt(dry)).toContain(`fact in kept copy #${copy!.id} about people/bob-example on ${PAGE} dated 2026-04-02: DIFFERENT TEXT "${LATE}"`);
    await at.call('purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    expect(await inCopies(at)).toEqual([]);
  }), 240_000);

  test(`${on}: a copy made after the dry run refuses the purge and loses nothing`, () => keptBrain(kind, managed, async at => {
    const id = await deletedPageWithOthers(at);
    const dry = await at.call('purge_fact', { id, dry_run: true });
    await at.night();
    const seen = await at.call('purge_fact', { id, dry_run: true });
    await expect(at.call('purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision })).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(await inCopies(at)).toEqual(OTHERS);
    expect((seen.would_delete as Array<{ store: string }>).filter(s => s.store.startsWith('kept_'))).toHaveLength(3);
  }), 240_000);

  test(`${on}: a table row that only a kept copy's text holds is listed too, and a new copy changes the revision`, () => keptBrain(kind, managed, async at => {
    await at.put(SLUG, page([EARLY]));
    const fact = async () => Number((await at.raw(() => at.engine.insertFact({ fact: EARLY, kind: 'fact', source: 'test', entity_slug: SLUG, visibility: 'world' } as never, { source_id: 'default' }))).id);
    await at.put(SLUG, page([EARLY, LATE]));
    await at.remove(SLUG);
    const id = await fact(), before = await at.call('purge_fact', { id, dry_run: true });
    await at.raw(() => at.engine.executeRaw('DELETE FROM facts WHERE id <> $1', [id]));
    await at.night();
    const [copy] = await at.copies(SLUG);
    const dry = await at.call('purge_fact', { id, dry_run: true });
    expect(dry.would_delete).toContainEqual({ store: 'kept_facts_table', id: copy!.id, about: null, page: SLUG, row: 2, same_text: false, text: LATE });
    expect(dry.expected_revision).not.toBe(before.expected_revision);
    await at.call('purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    expect(JSON.stringify((await at.copies(SLUG))[0]!.rows.pages)).not.toContain('5ms');
  }), 240_000);

  // A claim is stored escaped in the copy, and PostgreSQL lowercases `İ` differently from JavaScript.
  for (const [what, claim, same, other] of [
    ['with a | in it', 'Clock A | B drift was -5ms', 'Clock A \\| B drift was -5ms', 'Clock A \\| B drift was 5ms'],
    ['with a letter that grows in lowercase', 'The \u0130stanbul clock was -5ms', 'The \u0130stanbul clock was -5ms', 'The \u0130stanbul clock was 5ms'],
  ] as const) test(`${on}: a claim ${what} is found in a kept copy's text, and the row that goes with it is listed`, () => keptBrain(kind, managed, async at => {
    await at.put(SLUG, page([same, other]).replace('Prose.', `Prose: ${same}.`));
    await at.remove(SLUG);
    await at.raw(() => at.engine.executeRaw('DELETE FROM facts'));
    await at.night();
    await at.raw(() => at.engine.executeRaw(`DELETE FROM kept_page_rows WHERE tbl = 'facts'`));
    const [copy] = await at.copies(SLUG);
    expect(JSON.stringify(copy!.rows.pages)).toContain('was 5ms');
    const id = Number((await at.raw(() => at.engine.insertFact({ fact: claim, kind: 'fact', source: 'test', entity_slug: SLUG, visibility: 'world' } as never, { source_id: 'default' }))).id);
    const dry = await at.call('purge_fact', { id, dry_run: true });
    expect((dry.would_delete as Array<{ store: string; row?: number }>).filter(s => s.store === 'kept_facts_table').map(s => s.row)).toEqual([1, 2]);
    await at.call('purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    expect(JSON.stringify((await at.copies(SLUG))[0]!.rows.pages)).not.toContain('5ms');
  }), 240_000);

  for (const twice of [false, true]) test(`${on}: a row that an earlier purge left in a kept copy is listed when a later purge takes it${twice ? ', also beside a private row with the same words' : ''}`, () => keptBrain(kind, managed, async at => {
    const other = 'Bob repaired the clock in the hall';
    await at.put(SLUG, page([LATE, other]));
    await at.remove(SLUG);
    await at.raw(() => at.engine.executeRaw('DELETE FROM facts'));
    await at.night();
    await at.raw(() => at.engine.executeRaw(`DELETE FROM kept_page_rows WHERE tbl = 'facts'`));
    const fact = async (text: string) => Number((await at.raw(() => at.engine.insertFact({ fact: text, kind: 'fact', source: 'test', entity_slug: SLUG, visibility: 'world' } as never, { source_id: 'default' }))).id);
    if (twice) await at.raw(() => at.engine.executeRaw(`UPDATE kept_page_rows SET data = jsonb_set(data, '{compiled_truth}', to_jsonb((data->>'compiled_truth') || $1::text)) WHERE tbl = 'pages'`,
      [`\n${page([LATE]).split('## Facts')[1]!.replace('| world |', '| private |')}`]));
    const first = await fact(EARLY), second = await fact(other), body = async () => JSON.stringify((await at.copies(SLUG))[0]!.rows.pages);
    const old = await at.call('purge_fact', { id: second, dry_run: true });
    const one = await at.call('purge_fact', { id: first, dry_run: true });
    await at.call('purge_fact', { id: first, confirm: one.confirm_token, expected_revision: one.expected_revision });
    expect(await body()).toContain('was 5ms');
    await expect(at.call('purge_fact', { id: second, confirm: old.confirm_token, expected_revision: old.expected_revision })).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(await body()).toContain('was 5ms');
    const dry = await at.call('purge_fact', { id: second, dry_run: true }), [copy] = await at.copies(SLUG);
    expect(dry.would_delete).toContainEqual({ store: 'kept_facts_table', id: copy!.id, about: null, page: SLUG, row: 1, same_text: false, text: LATE });
    await at.call('purge_fact', { id: second, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    expect((await body()).split('was 5ms')).toHaveLength(twice ? 2 : 1);
  }), 240_000);

  test(`${on}: a page purge after the dry run that adds a row to what goes from a live page refuses the fact purge`, () => keptBrain(kind, managed, async at => {
    const other = 'Bob repaired the clock in the hall', memo = 'notes/clock-memo';
    await at.put(SLUG, page([LATE, other]));
    await at.put(memo, '---\ntitle: Clock memo\ntype: note\n---\nA memo.\n');
    const [about, second] = await at.raw(async () => {
      await at.engine.executeRaw('DELETE FROM facts');
      const add = async (fact: string) => Number((await at.engine.insertFact({ fact, kind: 'fact', source: 'test', entity_slug: SLUG, visibility: 'world' } as never, { source_id: 'default' })).id);
      return [await add(EARLY), await add(other)];
    });
    await at.raw(() => at.engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [about, memo]));
    const body = async () => (await at.engine.executeRaw<{ body: string }>('SELECT compiled_truth || timeline AS body FROM pages WHERE slug = $1', [SLUG]))[0]!.body;
    const old = await at.call('purge_fact', { id: second, dry_run: true });
    expect(JSON.stringify(old.would_delete)).not.toContain(LATE);
    await at.call('delete_page', { slug: memo, purge: true });
    expect(await body()).toContain(LATE);
    await expect(at.call('purge_fact', { id: second, confirm: old.confirm_token, expected_revision: old.expected_revision })).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(await body()).toContain(LATE);
    const dry = await at.call('purge_fact', { id: second, dry_run: true });
    expect(dry.would_delete).toContainEqual({ store: 'facts_table', about: null, page: SLUG, row: 1, same_text: false, text: LATE });
    await at.call('purge_fact', { id: second, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    expect(await body()).not.toContain(LATE);
  }), 240_000);

  test(`${on}: the dry run names every kept copy the fact's words are cut out of, and a new one refuses the purge`, () => keptBrain(kind, managed, async at => {
    const bob = 'people/bob-example', long = 'notes/long-example', later = 'notes/later-example', words = `${EARLY} in the hall, so Carol replaced it`;
    await at.put(bob, page([words]));
    await at.put(long, `---\ntitle: Long\ntype: note\n---\n${words}.\n\n${'Filler words for a long page. '.repeat(45_000)}`);
    await at.put(later, `---\ntitle: Later\ntype: note\n---\n${words}.\n`);
    for (const slug of [bob, long]) await at.remove(slug);
    await at.raw(() => at.engine.executeRaw('DELETE FROM facts'));
    await at.night();
    const [ofBob] = await at.copies(bob), [ofLong] = await at.copies(long);
    expect(ofLong!.rows.pages![0]!.body_storage).toBe('segmented');
    const id = Number((await at.raw(() => at.engine.insertFact({ fact: EARLY, kind: 'fact', source: 'test', entity_slug: SLUG, visibility: 'world' } as never, { source_id: 'default' }))).id);
    const old = await at.call('purge_fact', { id, dry_run: true });
    expect(old.would_edit_kept_copies).toHaveLength(2);
    expect(old.would_edit_kept_copies).toEqual(expect.arrayContaining([{ id: ofBob!.id, page: bob }, { id: ofLong!.id, page: long }]));
    expect(renderPurgeReceipt(old)).toContain(`  - #${ofBob!.id} ${bob}`);
    await at.remove(later);
    await at.night();
    await expect(at.call('purge_fact', { id, confirm: old.confirm_token, expected_revision: old.expected_revision })).rejects.toMatchObject({ code: 'revision_conflict' });
    const [ofLater] = await at.copies(later);
    expect(JSON.stringify(ofLater!.rows.pages)).toContain(words);
    const dry = await at.call('purge_fact', { id, dry_run: true });
    expect(dry.would_edit_kept_copies).toContainEqual({ id: ofLater!.id, page: later });
    await at.call('purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    expect(JSON.stringify((await at.copies(bob))[0]!.rows.pages)).toContain('[purged] in the hall, so Carol replaced it');
  }), 240_000);
}
