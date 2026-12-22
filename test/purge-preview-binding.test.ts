/**
 * A fact purge deletes only what the user saw. The dry run names every statement it would delete (the ones that differ
 * from the target only in capitals or punctuation with their text) and the pages it would edit; `--yes` needs the
 * revision of that dry run and refuses when anything it would delete changed since. PGLite; Postgres too when
 * DATABASE_URL is set. No provider calls.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { operations } from '../src/core/operations.ts';
import { runForgetPurge, type PurgeCliIo } from '../src/commands/forget-purge.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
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

async function cli(engine: BrainEngine, args: string[], io: PurgeCliIo = { interactive: () => false }): Promise<{ out: string; err: string; code: number }> {
  let out = '', err = '';
  const o = process.stdout.write.bind(process.stdout), e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => { err += String(chunk); return true; }) as typeof process.stderr.write;
  _resetCliExitVerdictForTests();
  try { await withEnv({ GBRAIN_HOME: home }, () => runForgetPurge(engine, args, io)); } finally { process.stdout.write = o; process.stderr.write = e; }
  const code = currentExitCode();
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
  return { out, err, code };
}
const dryRun = async (engine: BrainEngine, id: number) => JSON.parse((await cli(engine, [String(id), '--purge', '--dry-run', '--json'])).out) as Record<string, any>;
const confirm = (engine: BrainEngine, id: number, revision: string) => cli(engine, [String(id), '--purge', '--yes', '--expect', revision, '--request-id', randomUUID(), '--json']);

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
    for (const table of ['persistence_effects', 'persistence_requests', 'fact_purges', 'take_purges', 'take_proposals', 'write_gate_holds', 'facts', 'page_versions', 'content_chunks', 'pages']) await tx.executeRaw(`DELETE FROM ${table}`);
  });
});
const each = (name: string, body: (engine: BrainEngine) => Promise<void>) => test(name, async () => { for (const engine of engines) await body(engine); }, 60_000);

describe('a fact purge deletes only what the user saw', () => {
  each('--yes refuses when a fact was saved after the dry run, and purges only once the new list is confirmed', async engine => {
    await save(engine, [EARLY]);
    const id = await idOf(engine, EARLY);
    const seen = await dryRun(engine, id);
    expect(seen.would_delete).toEqual([{ store: 'facts', id, about: SLUG, page: SLUG, same_text: true }]);
    await save(engine, [EARLY, LATE]);

    const blind = await cli(engine, [String(id), '--purge', '--yes', '--request-id', randomUUID(), '--json']);
    expect(blind.code).toBe(3);
    const stale = await confirm(engine, id, seen.expected_revision);
    expect(stale.code).toBe(3);
    expect(await stored(engine)).toEqual([EARLY, LATE]);

    const now = await dryRun(engine, id);
    expect(now.would_delete).toHaveLength(2);
    expect([0, 10]).toContain((await confirm(engine, id, now.expected_revision)).code);
    expect(await stored(engine)).toEqual([]);
  });

  each('the dry run gives the text of every other fact it would delete, and the terminal shows it before asking', async engine => {
    await save(engine, [EARLY, LATE, 'Likes green tea']);
    const id = await idOf(engine, EARLY), other = await idOf(engine, LATE);
    const dry = await dryRun(engine, id);
    expect(dry.would_delete).toEqual([
      { store: 'facts', id, about: SLUG, page: SLUG, same_text: true },
      { store: 'facts', id: other, about: SLUG, page: SLUG, same_text: false, text: LATE },
    ]);
    expect(dry.would_edit_pages).toEqual([SLUG]);
    const cancelled = await cli(engine, [String(id), '--purge'], { interactive: () => true, readToken: async () => 'no' });
    expect(cancelled.code).toBe(3);
    expect(cancelled.out).toContain(`fact #${other} about ${SLUG} on ${SLUG}: DIFFERENT TEXT "${LATE}"`);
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
    expect((await dryRun(engine, id)).would_delete).toContainEqual({ store: 'facts_table', page: SLUG, same_text: false, text: LATE });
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
    const command = /run gbrain forget (.+?)\. It refuses/.exec(dry.next.at(-1))![1]!;
    const done = await cli(engine, [...command.split(' '), '--json']);
    expect([0, 10]).toContain(done.code);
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
      expect(dry.would_delete).toContainEqual({ store: 'facts_table', page: slug, same_text: false, text: LATE });
    }
  } finally { await brain.close(); }
}, 600_000);
