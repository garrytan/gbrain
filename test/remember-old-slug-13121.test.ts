/**
 * #13121: a remembered fact is filed on the page its name exactly means, and on no other page.
 *
 * 1. Protects: a fact saved under a renamed page's old slug lands on the renamed page, in its file; a fact saved by name
 *    before its page existed moves into the page once it does; facts older versions left under an old slug follow the
 *    rename record. When another page has taken the old slug, nobody can tell which of the two such a fact is about, so
 *    it is written to neither, stays recallable, and doctor and `repair facts-rehome` list it.
 * 2. Fails when: a fact about one person lands in another person's page file, stays outside Git although an exact page
 *    exists, moves on an ambiguous name, or a remote caller learns the new slug of a page it may not read.
 * 3. Existing coverage: test/held-bare-name-move-gst2492.test.ts pins the move on a strict source for a bare name.
 * 4. Real seams: the operation handlers, the extract_facts phase and sync on a Git checkout, PGLite and Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { performSync } from '../src/commands/sync.ts';
import { fenceIntegrityResult } from '../src/commands/doctor/checks/fence-integrity.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { resolveRepairScope, type RepairKind } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { withEnv } from './helpers/with-env.ts';

const OLD = 'people/robert-example';
const NEW = 'people/bob-example';
const logger = { info() {}, warn() {}, error() {} };
const person = (title: string, body: string, front = '') => `---\ntype: person\ntitle: ${title}\n${front}---\n\n${body}\n`;
const ABOUT = 'Invests in seed-stage robotics companies and writes a long monthly letter about it.\n'.repeat(4);
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
const head = (root: string, slug: string) => { try { return git(root, 'show', `HEAD:${slug}.md`); } catch { return ''; } };
const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
const remember = (ctx: OperationContext, fact: string, entity: string) => call(ctx, 'remember', { fact, entity, provenance: 'chat 2026-12-22' });
const recalls = async (ctx: OperationContext, entity: string) => JSON.stringify(await call(ctx, 'recall', { entity }));
const fact = async (engine: BrainEngine, claim: string) => (await engine.executeRaw<{ id: number; entity_slug: string; fenced: boolean }>(
  `SELECT id::int AS id, entity_slug, row_num IS NOT NULL AS fenced FROM facts WHERE fact = $1 AND expired_at IS NULL`, [claim]))[0]!;
/** A row written past the operations, inside the coordinated writer's transaction a managed brain requires. */
const seed = (engine: BrainEngine, sql: string, params: unknown[]) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw<{ id: number }>(sql, params), TEST_WRITE_ATTRIBUTION));
/** A fact as versions before this fix stored it: in the database only, under a slug or name no page holds. */
const legacyFact = async (engine: BrainEngine, claim: string, key: string) => Number((await seed(engine,
  `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, source) VALUES ('default', $1, $2, 'fact', 'private', 'medium', 'chat') RETURNING id`, [key, claim]))[0]!.id);
const sync = (engine: BrainEngine, root: string) => performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true } as never) as Promise<{ renamed: number }>;
/** The page `people/robert-example`, renamed in Git to `people/bob-example`. */
async function renamedPage(engine: BrainEngine, root: string, front = '') {
  mkdirSync(join(root, 'people'), { recursive: true });
  writeFileSync(join(root, `${OLD}.md`), person('Bob Example', ABOUT, front)); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'add');
  await sync(engine, root);
  git(root, 'mv', `${OLD}.md`, `${NEW}.md`); git(root, 'commit', '-qm', 'rename');
  expect((await sync(engine, root)).renamed).toBe(1);
}
const upkeep = async (engine: BrainEngine) => { await settleManagedGitEffects(engine); const r = await runExtractFacts(engine, { sourceId: 'default' }); await settleManagedGitEffects(engine); return r; };
const rehomePreview = async (engine: BrainEngine) => ((await (await repairRunner(engine, { apply: false, logger }))
  .run('facts-rehome' as RepairKind, await resolveRepairScope(engine, 'default'), { explicit: true, sourceFlag: 'default' })) as unknown as { listing: Array<{ item: string; class: string; detail: string }> }).listing;

for (const backend of testBackends()) describe(`[${backend}] a remembered fact is filed on the page its name means (#13121)`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const managed = (run: (brain: ManagedBrain) => Promise<void>) => managedBrain(run, { databaseUrl, setup });

  test('a fact saved under the old slug goes to the renamed page, and stays there when another person takes the slug', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    const claim = 'Bob Example is allergic to peanuts.';
    expect(await remember(ctx, claim, OLD)).toMatchObject({ entity_slug: NEW, page: NEW });
    await call(ctx, 'put_page', { slug: OLD, content: person('Robert Example', 'A different Robert, a dentist in Porto.') });
    await upkeep(engine);
    expect(head(root, NEW)).toContain(claim);
    expect(head(root, OLD)).toContain('dentist');
    expect(head(root, OLD)).not.toContain(claim);
    // The slug has a page again, so it names that page.
    const other = 'Robert Example runs a clinic.';
    expect(await remember(ctx, other, OLD)).toMatchObject({ entity_slug: OLD, page: OLD });
    await upkeep(engine);
    expect(head(root, OLD)).toContain(other);
    expect(head(root, NEW)).not.toContain(other);
  }), 240_000);

  test('a fact already under the old slug moves to the renamed page; one saved before another person took the slug is written to neither', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    const plain = 'Bob Example plays the cello.';
    const id = await legacyFact(engine, plain, OLD);
    expect(await recalls(ctx, NEW)).toContain(plain);
    expect((await upkeep(engine)).factsRehomed).toBe(1);
    expect(await fact(engine, plain)).toEqual({ id, entity_slug: NEW, fenced: true });
    expect(head(root, NEW)).toContain(plain);

    const unsure = 'Is allergic to peanuts.';
    const unsureId = await legacyFact(engine, unsure, OLD);
    await call(ctx, 'put_page', { slug: OLD, content: person('Robert Example', 'A different Robert, a dentist in Porto.') });
    const own = 'Robert Example runs a clinic.';
    await remember(ctx, own, OLD);
    const run = await upkeep(engine);
    expect(head(root, OLD)).toContain(own);
    expect(head(root, OLD)).not.toContain(unsure);
    expect(head(root, NEW)).not.toContain(unsure);
    expect(await fact(engine, unsure)).toEqual({ id: unsureId, entity_slug: OLD, fenced: false });
    expect(await recalls(ctx, OLD)).toContain(unsure);
    // It is reported, and it does not stop the new person's page from reconciling.
    expect(run.legacyPages).toEqual([]);
    expect(run.warnings.join('\n')).toContain(`${OLD} (old_slug_reused: 1 row(s))`);
    expect((await rehomePreview(engine)).find(e => e.item === `default:${OLD}`)).toMatchObject({ class: 'old_slug_reused', detail: expect.stringContaining(String(unsureId)) });
    const doctor = await fenceIntegrityResult(engine);
    expect(doctor.status).toBe('warn');
    expect(doctor.message).toContain('old_slug_reused');
    expect((doctor as { fix?: { argv?: string[] } }).fix?.argv).toEqual(['gbrain', 'repair', 'facts-rehome', '--source', 'default', '--json']);
  }), 240_000);

  test('a fact saved by name moves into the page that appears; two candidate pages, an unknown slug and an old name do not', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    const kofi = 'Kofi Example parks in spot T6-3420.';
    const saved = await remember(ctx, kofi, 'Kofi Example');
    expect(saved.entity_slug).toBe('kofi-example');
    const ama = 'Ama Example renewed the lease for two years.';
    await remember(ctx, ama, 'Ama Example');
    const unknown = 'Zuri Example speaks at the spring meetup.';
    expect((await remember(ctx, unknown, 'people/zuri-example')).entity_slug).toBe('people/zuri-example');
    // The old slug's bare name is not an exact match, so the fact is kept, and the notice asks about the renamed page.
    const notices: Array<{ code: string; user_message?: string }> = [];
    const former = 'Likes hiking.';
    expect((await remember({ ...ctx, emitNotice: n => { notices.push(n as never); } } as OperationContext, former, 'Robert Example')).entity_slug).toBe('robert-example');
    expect(notices.find(n => n.code === 'entity_page_missing')?.user_message).toContain(`Is the fact about ${NEW}?`);

    await call(ctx, 'put_page', { slug: 'people/kofi-example', content: person('Kofi Example', 'Notes.') });
    await call(ctx, 'put_page', { slug: 'people/ama-example', content: person('Ama Example', 'Notes.') });
    await call(ctx, 'put_page', { slug: 'companies/ama-example', content: '---\ntype: company\ntitle: Ama Example\n---\n\nNotes.\n' });
    expect((await upkeep(engine)).factsRehomed).toBe(1);
    expect(await fact(engine, kofi)).toEqual({ id: Number(saved.id), entity_slug: 'people/kofi-example', fenced: true });
    expect(head(root, 'people/kofi-example')).toContain(kofi);
    expect(await recalls(ctx, 'people/kofi-example')).toContain(kofi);
    expect(await fact(engine, ama)).toMatchObject({ entity_slug: 'ama-example', fenced: false });
    expect(await recalls(ctx, 'ama-example')).toContain(ama);
    expect(await fact(engine, unknown)).toMatchObject({ entity_slug: 'people/zuri-example', fenced: false });
    expect(await recalls(ctx, 'people/zuri-example')).toContain(unknown);
    expect(await fact(engine, former)).toMatchObject({ entity_slug: 'robert-example', fenced: false });

    // Someone else's page takes the old slug: the fact saved by that name may be about either person.
    await call(ctx, 'put_page', { slug: OLD, content: person('Robert Example', 'A different Robert, a dentist in Porto.') });
    const run = await upkeep(engine);
    expect(run.warnings.some(w => w.startsWith('FACT_NOT_FILED: robert-example'))).toBe(true);
    expect(await fact(engine, former)).toMatchObject({ entity_slug: 'robert-example', fenced: false });
    expect(head(root, OLD)).not.toContain(former);
    expect(head(root, NEW)).not.toContain(former);
  }), 240_000);

  test('a copy the page already carries stays behind without holding the page out of reconciliation', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    const claim = 'Bob Example plays the cello.';
    await remember(ctx, claim, NEW);
    await seed(engine, `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, source)
      SELECT source_id, $1, fact, kind, visibility, notability, source FROM facts WHERE fact = $2`, [OLD, claim]);
    const run = await upkeep(engine);
    expect(run.factsRehomed).toBeUndefined();
    expect(run.legacyPages).toEqual([]);
    expect(head(root, NEW).split(claim).length).toBe(2);
  }), 240_000);

  test('a held fact on a strict source follows the rename record of its slug', () => managed(async ({ engine, ctx, root }) => {
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
    const claim = 'Kofi Example parks in spot T6-3420.';
    expect(await remember(ctx, claim, 'people/kofi-old-example')).toMatchObject({ page: 'memory/unattributed' });
    await call(ctx, 'put_page', { slug: 'people/kofi-example', content: person('Kofi Example', 'Notes.') });
    await seed(engine, `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, 'rename')`, ['people/kofi-old-example', 'people/kofi-example']);
    expect((await upkeep(engine)).heldFactsMoved).toBe(1);
    expect(head(root, 'people/kofi-example')).toContain(claim);
  }), 240_000);

  test('a remote caller that may not read the renamed page never learns its new slug, and its fact is kept', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root, 'visibility: private\n');
    const remote = { ...ctx, remote: true, transport: 'stdio', takesHoldersAllowList: ['world'] } as OperationContext;
    const notices: unknown[] = [];
    const claim = 'Collects maps of old harbours.';
    const saved = await remember({ ...remote, emitNotice: n => { notices.push(n); } } as OperationContext, claim, OLD);
    expect(saved.entity_slug).toBe(OLD);
    const byName = await remember({ ...remote, emitNotice: n => { notices.push(n); } } as OperationContext, 'Owns two canoes.', 'Robert Example');
    expect(byName.entity_slug).toBe('robert-example');
    expect(JSON.stringify([saved, byName, notices])).not.toContain('bob-example');
    expect(await fact(engine, claim)).toMatchObject({ entity_slug: OLD, fenced: false });
  }), 240_000);

  test('an unmanaged source files old-slug and by-name facts into the page files too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-13121-'));
    try {
      await withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
        try {
          const root = join(dir, 'content'); mkdirSync(join(root, 'people'), { recursive: true });
          await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
          for (const [slug, title] of [[NEW, 'Bob Example'], ['people/kofi-example', 'Kofi Example']] as const) {
            writeFileSync(join(root, `${slug}.md`), person(title, 'Notes.'));
            await importFromContent(engine, slug, person(title, 'Notes.'), { noEmbed: true });
          }
          await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, 'rename')`, [OLD, NEW]);
          await legacyFact(engine, 'Bob Example plays the cello.', OLD);
          await legacyFact(engine, 'Kofi Example parks in spot T6-3420.', 'kofi-example');
          expect((await runExtractFacts(engine, { sourceId: 'default' })).factsRehomed).toBe(2);
          expect(readFileSync(join(root, `${NEW}.md`), 'utf8')).toContain('plays the cello');
          expect(readFileSync(join(root, 'people/kofi-example.md'), 'utf8')).toContain('T6-3420');
        } finally { await close(); }
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 240_000);
});
