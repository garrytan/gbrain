/**
 * #11623: a write refused because the page's file is not UTF-8 waits for the owner to save the file, and is not lost.
 *
 * Several callers ask before a write whether the page would accept it, without the content they will write. The file reads
 * as the page's own text, so they were told yes: a session's facts were sent and refused until their three follow-ups were
 * used up, `gbrain repair failed-writes` offered the refused write again each time, and maintenance paid for a page it
 * could not save. Removing such a page passes no content either, and has to keep working.
 *
 * Runs on PGLite, and on Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import { maintenancePreflight, publishMaintenancePage } from '../src/core/persistence/prepared-maintenance.ts';
import { ConceptDriftSkips, DRIFT_SKIPS_KEY, liveFileDrift } from '../src/core/persistence/drift-conflicts.ts';
import { runReconcileAudit } from '../src/core/persistence/reconcile-audit.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { maintenanceWriteDriftCheck } from '../src/commands/doctor/checks/maintenance-drift.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { spoolPath } from './helpers/corpus-spool.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

const logger = { info() {}, warn() {}, error() {} };
const COMPANY = 'companies/widget-co';
const FACT = 'Widget Co ships the example roadmap';

for (const backend of testBackends()) describe(`a write refused for a file that is not UTF-8 (${backend})`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  let extractions = 0;
  const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-11623-refused-db-'));

  beforeAll(async () => {
    configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { ANTHROPIC_API_KEY: 'test-only', OPENAI_API_KEY: 'test-only' } });
    __setChatTransportForTests(async (): Promise<ChatResult> => {
      extractions++;
      return { text: JSON.stringify({ facts: [{ fact: FACT, kind: 'fact', entity: COMPANY, confidence: 0.9, notability: 'high' }] }), blocks: [], stopReason: 'end', model: 'anthropic:claude-sonnet-4-6',
        providerId: 'anthropic', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => [1, ...Array(1535).fill(0)]) })) as never);
    if (backend === 'pglite') {
      const pglite = new PGLiteEngine();
      await pglite.connect({ database_path: dataDir }); await pglite.initSchema(); engine = pglite;
    } else {
      const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
      engine = pg.engine; closePostgres = pg.close;
    }
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    if (closePostgres) await closePostgres(); else await engine.disconnect();
    __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway();
    rmSync(dataDir, { recursive: true, force: true });
  });

  interface Fixture { root: string; dir: string; id: string; ctx: OperationContext; put: (slug: string, content: string) => Promise<unknown>; requests: () => Promise<number>;
    saveAsLatin1: (slug: string) => { path: string; latin1: Buffer; utf8: Buffer } }
  /** A managed source. `saveAsLatin1` saves a page's file again as Latin-1: its page keeps the text such a file is read as. */
  async function fixture(run: (f: Fixture) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-11623-refused-'));
    const root = join(dir, 'brain'); mkdirSync(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const id = `refused-${randomUUID().slice(0, 8)}`;
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), GBRAIN_AUDIT_DIR: join(dir, 'audit') }, async () => {
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [id, root]);
        await engine.setConfig('sync.write_through', 'true');
        await claimWorktree(engine, id, root);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const ctx = { engine, sourceId: id, remote: false, config: { engine: engine.kind, embedding_disabled: true } as never, dryRun: false, logger } as OperationContext;
        await run({ root, dir, id, ctx,
          put: (slug, content) => submitPageMutation(ctx, { operation: 'put_page', params: { slug, content, request_id: randomUUID() } }),
          requests: async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests WHERE source_id=$1', [id]))[0]!.n),
          saveAsLatin1: slug => {
            const path = join(root, `${slug}.md`), utf8 = readFileSync(path), latin1 = Buffer.from(utf8.toString('utf8').replaceAll('\uFFFD', 'é'), 'latin1');
            expect(latin1.toString('utf8')).toBe(utf8.toString('utf8'));
            expect(latin1.equals(utf8)).toBe(false);
            writeFileSync(path, latin1);
            return { path, latin1, utf8 };
          } });
      });
    } finally {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.unsetConfig(DRIFT_SKIPS_KEY);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const company = '---\ntype: company\ntitle: Widget Co\n---\n\nMeets at the caf\uFFFD.\n';
  const concept = (text: string) => `---\ntype: concept\ntitle: example topic\nsynthesized_by: synthesize_concepts-v0.41\nvisibility: world\n---\n\n${text}\n`;

  test('facts from a session wait for the file, however many sweeps run, and are saved once it is UTF-8', () => fixture(async f => {
    const sessions = join(f.dir, 'sessions'); mkdirSync(sessions);
    for (const [key, value] of [['facts.extraction_enabled', 'true'], ['dream.synthesize.session_corpus_dir', sessions], ['facts.default_visibility', 'world']]) await engine.setConfig(key!, value!);
    await f.put(COMPANY, company);
    const file = f.saveAsLatin1(COMPANY);
    writeFileSync(spoolPath(sessions, 'example-session.txt', f.id), toCorpusText([
      { role: 'user', text: 'Planning notes for the example roadmap. '.repeat(40) }, { role: 'assistant', text: 'Summary of the example roadmap discussion. '.repeat(40) }]));
    const sweep = async () => {
      const report = await runMaintenanceSweep(engine, { sourceId: f.id, budgetMs: 120_000, log: () => {},
        capabilities: { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' } });
      await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE source_id=$1 AND state IN ('queued','running','recovering')", [f.id])).length === 0, { timeoutMs: 30_000, label: 'facts settled' });
      return report.corpusIngested;
    };
    extractions = 0;
    expect(await sweep()).toBe(0);
    const refused = await f.requests();
    for (let n = 0; n < 4; n++) expect(await sweep()).toBe(0);
    expect(await f.requests()).toBe(refused);
    expect(readFileSync(file.path).equals(file.latin1)).toBe(true);

    writeFileSync(file.path, file.utf8);
    expect(await sweep()).toBe(1);
    expect(extractions).toBe(1);
    expect(await engine.executeRaw('SELECT fact FROM facts WHERE source_id=$1 AND entity_slug=$2 AND expired_at IS NULL', [f.id, COMPANY])).toEqual([{ fact: FACT }]);
    expect(readFileSync(file.path, 'utf8')).toContain(FACT);
  }), 240_000);

  test('repair failed-writes names the file instead of offering the write again, and replays it once the file is UTF-8', () => fixture(async f => {
    await f.put(COMPANY, company);
    const file = f.saveAsLatin1(COMPANY);
    await expect(submitRememberMutation(f.ctx, { fact: FACT, entity: COMPANY, provenance: 'synthetic test', visibility: 'world', request_id: randomUUID() })).rejects.toMatchObject({ code: 'source_changed' });
    const scope = await resolveRepairScope(engine, f.id);
    const run = async (expectHash?: string) => (await repairRunner(engine, { apply: expectHash !== undefined, logger })).run('failed-writes', scope, { explicit: true, sourceFlag: f.id, ...(expectHash ? { expect: expectHash } : {}) });
    const approve = (command: string) => run(command.split('--expect ')[1]!);
    expect((await approve((await run()).apply_command!)).outcomes).toEqual({ file_database_drift: 1 });
    const again = await run();
    expect(again.affected).toBe(0);
    expect(again.listing).toMatchObject([{ class: 'file_database_drift', detail: expect.stringContaining('Save the file as UTF-8') }]);
    expect(readFileSync(file.path).equals(file.latin1)).toBe(true);

    writeFileSync(file.path, file.utf8);
    expect((await approve((await run()).apply_command!)).outcomes).toEqual({ replayed: 1 });
    expect(readFileSync(file.path, 'utf8')).toContain(FACT);
  }), 240_000);

  test('maintenance refuses before it admits or pays for a write, doctor says to save the file, and the page can still be deleted', () => fixture(async f => {
    const slug = 'concepts/example-topic';
    await f.put(slug, concept('Served at the caf\uFFFD.'));
    const file = f.saveAsLatin1(slug);
    expect(await liveFileDrift(engine, f.id, slug)).toMatchObject({ still_present: false, reason: 'agrees' });
    expect(await liveFileDrift(engine, f.id, slug, undefined, { willWrite: true })).toMatchObject({ still_present: true, reason: 'file_not_utf8', path: `${slug}.md` });

    const authority = (await maintenancePreflight(engine, f.id, f.root))!;
    const snapshot = (await engine.readPageSnapshot(slug, { sourceId: f.id }))!;
    const before = await f.requests();
    await expect(publishMaintenancePage(engine, authority, slug, concept('A maintenance narrative.'), { expectedRevision: snapshot.revision })).rejects.toMatchObject({ code: 'source_changed', reason: 'file_not_utf8' });
    expect(await f.requests()).toBe(before);

    const skips = await ConceptDriftSkips.load(engine, f.id, true, false);
    expect(await skips.skip(slug, snapshot)).toBe(true);
    expect((await skips.finish())[0]).toContain(`Save the file of ${slug} as UTF-8`);
    expect(await maintenanceWriteDriftCheck(engine, [f.id])).toMatchObject({ status: 'warn', message: expect.stringContaining(`Save the file of ${slug} as UTF-8`) });
    await expect(submitPageMutation(f.ctx, { operation: 'put_page', params: { slug, content: concept('A person rewrites it.'), expected_revision: snapshot.revision, request_id: randomUUID() } })).rejects.toMatchObject({ code: 'source_changed' });
    const audit = await runReconcileAudit(engine, { source_id: f.id, conflicts: true });
    expect(audit.conflicts).toMatchObject([{ slug, still_present: { value: true, reason: 'file_not_utf8' } }]);
    expect(audit.conflicts[0]).not.toHaveProperty('class');
    expect(readFileSync(file.path).equals(file.latin1)).toBe(true);

    await submitPageMutation(f.ctx, { operation: 'delete_page', params: { slug, expected_revision: snapshot.revision, request_id: randomUUID() } });
    expect(existsSync(file.path)).toBe(false);
    expect((await engine.readPageSnapshot(slug, { sourceId: f.id }))?.page.deleted_at ?? 'gone').toBeTruthy();
  }), 240_000);

  test('a page a git-canonical source keeps in the database only is not held for the file at its path', () => fixture(async f => {
    writeFileSync(join(f.root, 'gbrain.yml'), 'storage:\n  db_only:\n    - cache/\n');
    await f.put('notes/menu', '---\ntype: note\ntitle: Menu\n---\n\nServed at the caf\uFFFD.\n');
    await f.put('cache/menu', '---\ntype: note\ntitle: Menu\n---\n\nServed at the caf\uFFFD.\n');
    const cached = (await engine.readPageSnapshot('cache/menu', { sourceId: f.id }))!;
    mkdirSync(join(f.root, 'cache'), { recursive: true });
    writeFileSync(join(f.root, 'cache/menu.md'), serializePageToMarkdown(cached.page, cached.tags));
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id=$1`, [f.id]);
    for (const slug of ['notes/menu', 'cache/menu']) f.saveAsLatin1(slug);
    expect((await liveFileDrift(engine, f.id, 'notes/menu', undefined, { willWrite: true })).reason).toBe('file_not_utf8');
    expect(await liveFileDrift(engine, f.id, 'cache/menu', undefined, { willWrite: true })).toMatchObject({ still_present: false });
  }), 240_000);

  test('maintenance can still make a page private on a git-canonical source, which removes its file', () => fixture(async f => {
    const slug = 'notes/menu', page = (visibility: string) => `---\ntype: note\ntitle: Menu\nvisibility: ${visibility}\n---\n\nServed at the caf\uFFFD.\n`;
    await f.put(slug, page('world'));
    const file = f.saveAsLatin1(slug);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.root, encoding: 'utf8' });
    git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
    git('add', `${slug}.md`); git('commit', '-qm', 'menu');
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id=$1`, [f.id]);
    const authority = (await maintenancePreflight(engine, f.id, f.root))!;
    const publish = async (content: string) => publishMaintenancePage(engine, authority, slug, content, { expectedRevision: (await engine.readPageSnapshot(slug, { sourceId: f.id }))!.revision });
    await expect(publish(page('world').replace('Served', 'Still served'))).rejects.toMatchObject({ reason: 'file_not_utf8' });
    expect(readFileSync(file.path).equals(file.latin1)).toBe(true);
    expect(await publish(page('private'))).toMatchObject({ state: 'committed' });
    expect(existsSync(file.path)).toBe(false);
    expect(git('ls-tree', '--name-only', 'HEAD', `${slug}.md`)).toBe('');
    expect((await engine.readPageSnapshot(slug, { sourceId: f.id }))!.page.frontmatter.visibility).toBe('private');
  }), 240_000);
});
