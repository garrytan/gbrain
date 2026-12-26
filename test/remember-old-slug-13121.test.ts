/**
 * #13121: a remembered fact is filed on the page its name exactly means, and on no other page.
 *
 * 1. Protects: a fact saved under a renamed page's old slug lands on the renamed page, in its file, when no other page ever
 *    had that slug. A fact already kept under an old slug or a bare name stays active and recallable, doctor counts it, and
 *    `repair facts-rehome` moves it after a preview. When two pages have had the slug, nobody can tell which of them such a
 *    fact is about, so it is written to neither.
 * 2. Fails when: a fact about one person lands in another person's page file, maintenance moves a fact by its name, a
 *    remote caller learns an old or new slug of a page it may not read or gets its text into one it may not write; or
 *    when the advice doctor gives for such a fact loses its only copy.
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
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { resolveRepairScope, type RepairKind } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { resolveEntityForCaller } from '../src/core/entities/resolve.ts';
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
const remove = async (ctx: OperationContext, slug: string, purge = false) => call(ctx, 'delete_page', { slug, ...(purge ? { purge } : {}),
  expected_revision: (await ctx.engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision });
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
const ROBERT = person('Robert Example', 'A different Robert, a dentist in Porto.');
const rehome = async (engine: BrainEngine, expected?: string) => (await (await repairRunner(engine, { apply: expected !== undefined, logger }))
  .run('facts-rehome' as RepairKind, await resolveRepairScope(engine, 'default'), { explicit: true, sourceFlag: 'default', expect: expected })) as unknown as
  { preview_hash: string; listing: Array<{ item: string; class: string; detail: string }> };
const rehomePreview = async (engine: BrainEngine) => (await rehome(engine)).listing;
/** The preview, then the apply a user agreed to, then the maintenance run that writes the facts into the pages' files. */
const rehomeAgreed = async (engine: BrainEngine) => { await rehome(engine, (await rehome(engine)).preview_hash); return upkeep(engine); };
const unfiled = async (engine: BrainEngine) => ((await fenceIntegrityResult(engine)).details as { unfiled_facts: { total: number } }).unfiled_facts.total;
const remoteCaller = (ctx: OperationContext, auth?: Record<string, unknown>) => ({ ...ctx, remote: true, transport: 'stdio', takesHoldersAllowList: ['world'],
  ...(auth ? { auth: { token: 't', clientId: 'fenced-agent', scopes: ['read', 'write'], ...auth } } : {}) }) as unknown as OperationContext;

for (const backend of testBackends()) describe(`[${backend}] a remembered fact is filed on the page its name means (#13121)`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const managed = (run: (brain: ManagedBrain) => Promise<void>, before?: (engine: BrainEngine) => Promise<unknown>) =>
    managedBrain(run, { databaseUrl, setup: async brain => { setup(brain); await before?.(brain.engine); } });

  test('a fact saved under the old slug goes to the renamed page, and stays there when another person takes the slug', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    const claim = 'Bob Example is allergic to peanuts.';
    expect(await remember(ctx, claim, OLD)).toMatchObject({ entity_slug: NEW, page: NEW });
    await call(ctx, 'put_page', { slug: OLD, content: ROBERT });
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

  test('a fact already under the old slug stays findable, is listed, and moves to the renamed page once agreed; one saved before another person took the slug is written to neither', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    const plain = 'Bob Example plays the cello.';
    const id = await legacyFact(engine, plain, OLD);
    expect(await recalls(ctx, NEW)).toContain(plain);
    expect(await recalls(ctx, OLD)).toContain(plain);
    await upkeep(engine);
    expect(await fact(engine, plain)).toEqual({ id, entity_slug: OLD, fenced: false });
    const listed = await fenceIntegrityResult(engine);
    expect(listed.status).toBe('warn');
    expect(listed.message).toContain('1 saved fact(s) are in the database only');
    expect((listed as { fix?: { argv?: string[] } }).fix?.argv).toEqual(['gbrain', 'repair', 'facts-rehome', '--source', 'default', '--json']);
    expect((await rehomePreview(engine)).find(e => e.item === `default:${OLD}`)).toMatchObject({ class: 'rehome', detail: expect.stringContaining(NEW) });
    await rehomeAgreed(engine);
    expect(await fact(engine, plain)).toEqual({ id, entity_slug: NEW, fenced: true });
    expect(await unfiled(engine)).toBe(0);
    expect(head(root, NEW)).toContain(plain);

    const unsure = 'Is allergic to peanuts.';
    const unsureId = await legacyFact(engine, unsure, OLD);
    await call(ctx, 'put_page', { slug: OLD, content: ROBERT });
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

  test('a fact saved by name is listed when its page appears and moves once agreed; two candidate pages, an unknown slug and an old name are never offered', () => managed(async ({ engine, ctx, root }) => {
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
    notices.length = 0;
    await remember({ ...remoteCaller(ctx, { allowedOperations: ['remember'] }), emitNotice: n => { notices.push(n as never); } } as OperationContext, 'Likes sailing.', 'Robert Example');
    expect(JSON.stringify(notices)).not.toContain('bob-example');

    await call(ctx, 'put_page', { slug: 'people/kofi-example', content: person('Kofi Example', 'Notes.') });
    await call(ctx, 'put_page', { slug: 'people/ama-example', content: person('Ama Example', 'Notes.') });
    await call(ctx, 'put_page', { slug: 'companies/ama-example', content: '---\ntype: company\ntitle: Ama Example\n---\n\nNotes.\n' });
    await upkeep(engine);
    expect(await fact(engine, kofi)).toEqual({ id: Number(saved.id), entity_slug: 'kofi-example', fenced: false });
    expect(await unfiled(engine)).toBe(1);
    expect((await rehomePreview(engine)).find(e => e.item === 'default:ama-example')?.class).toBe('ambiguous');
    await rehomeAgreed(engine);
    expect(await fact(engine, kofi)).toEqual({ id: Number(saved.id), entity_slug: 'people/kofi-example', fenced: true });
    expect(head(root, 'people/kofi-example')).toContain(kofi);
    expect(await recalls(ctx, 'people/kofi-example')).toContain(kofi);
    expect(await fact(engine, ama)).toMatchObject({ entity_slug: 'ama-example', fenced: false });
    expect(await recalls(ctx, 'ama-example')).toContain(ama);
    expect(await fact(engine, unknown)).toMatchObject({ entity_slug: 'people/zuri-example', fenced: false });
    expect(await recalls(ctx, 'people/zuri-example')).toContain(unknown);
    expect(await fact(engine, former)).toMatchObject({ entity_slug: 'robert-example', fenced: false });

    // Someone else's page takes the old slug: the fact saved by that name may be about either person.
    await call(ctx, 'put_page', { slug: OLD, content: ROBERT });
    expect((await rehomePreview(engine)).find(e => e.item === 'default:robert-example')?.class).toBe('old_slug_reused');
    await upkeep(engine);
    expect(await fact(engine, former)).toMatchObject({ entity_slug: 'robert-example', fenced: false });
    expect(head(root, OLD)).not.toContain(former);
    expect(head(root, NEW)).not.toContain(former);
  }), 240_000);

  test('a fact kept under a file name or a name with signs is offered only the page that name means, and not once another page had the slug', () => managed(async ({ engine, ctx, root }) => {
    const file = 'The onboarding notes are kept by Dana.', oneWord = 'The house rules are read every morning.', signed = 'Acme C++ ships in May.', reused = 'The travel notes list two hotels.', again = 'Birch C++ ships in June.';
    const keys = new Map<string, string>();
    for (const [text, name] of [[file, 'dana-example.md'], [oneWord, 'claude.md'], [signed, 'Acme C++'], [reused, 'erin-example.md'], [again, 'Birch C++']] as const) keys.set(text, (await remember(ctx, text, name)).entity_slug);
    expect([...keys.values()]).toEqual(['dana-example.md', 'claude.md', 'acme-c--plus--plus', 'erin-example.md', 'birch-c--plus--plus']);
    for (const slug of ['dana-example', 'claude', 'erin-example']) await call(ctx, 'put_page', { slug: `people/${slug}`, content: person(slug, 'Notes.') });
    await call(ctx, 'put_page', { slug: 'companies/acme-c', content: '---\ntype: company\ntitle: Acme C\n---\n\nNotes.\n' });
    await remove(ctx, 'people/erin-example', true);
    await call(ctx, 'put_page', { slug: 'people/erin-example', content: person('erin-example', 'Another Erin.') });
    const birch = { slug: 'companies/birch-c-plus-plus', content: '---\ntype: company\ntitle: Birch C++\n---\n\nNotes.\n' };
    await call(ctx, 'put_page', birch);
    await remove(ctx, birch.slug, true);
    await call(ctx, 'put_page', { ...birch, content: birch.content.replace('Notes.', 'Another Birch.') });
    const classes = async () => { const listed = await rehomePreview(engine); return [...keys.values()].map(key => listed.find(e => e.item === `default:${key}`)?.class); };
    expect(await classes()).toEqual(['rehome', 'unresolved', 'unresolved', 'old_slug_reused', 'old_slug_reused']);
    await call(ctx, 'put_page', { slug: 'companies/acme-c-plus-plus', content: '---\ntype: company\ntitle: Acme C++\n---\n\nNotes.\n' });
    expect(await classes()).toEqual(['rehome', 'unresolved', 'rehome', 'old_slug_reused', 'old_slug_reused']);
    await rehomeAgreed(engine);
    expect(await fact(engine, file)).toMatchObject({ entity_slug: 'people/dana-example', fenced: true });
    expect(await fact(engine, signed)).toMatchObject({ entity_slug: 'companies/acme-c-plus-plus', fenced: true });
    for (const text of [oneWord, reused, again]) {
      expect(await fact(engine, text)).toMatchObject({ entity_slug: keys.get(text), fenced: false });
      expect(await recalls(ctx, keys.get(text)!)).toContain(text);
    }
    expect(head(root, 'companies/acme-c')).not.toContain(signed);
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
    expect((await resolveEntityForCaller(engine, 'default', 'bob-example.md', { excludePrivate: true }))?.slug).toBe('bob-example-md');
    expect((await resolveEntityForCaller(engine, 'default', 'bob-example.md', { excludePrivate: false }))?.slug).toBe(NEW);
  }), 240_000);

  test('a remote recall under the old slug finds the caller\'s own fact and never names the private page', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root, 'visibility: private\n');
    const claim = 'Collects maps of old harbours.';
    const remote = (sources: string[]) => ({ ...ctx, remote: true, transport: 'stdio', takesHoldersAllowList: ['world'], auth: { allowedSources: sources } }) as unknown as OperationContext;
    await remember({ ...ctx, remote: true, transport: 'stdio', takesHoldersAllowList: ['world'] } as OperationContext, claim, OLD);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['team'], () => tx.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, source) VALUES ('team', $1, 'Rows at dawn.', 'fact', 'world', 'medium', 'chat')`, [OLD]), TEST_WRITE_ATTRIBUTION));
    for (const extra of [{}, { question: 'Which harbours does he collect maps of?' }, { since: '2020-01-01', include_undated: true }]) {
      const own = JSON.stringify(await call(remote(['default']), 'recall', { entity: OLD, ...extra }));
      expect(own).toContain(claim);
      expect(own).not.toContain('bob-example');
      const both = JSON.stringify(await call(remote(['default', 'team']), 'recall', { entity: OLD, ...extra }));
      expect(both).toContain('ambiguous_entity');
      expect(both).not.toContain('bob-example');
    }
    // The owner reads the page's own facts and the ones still under its old slug, ranked or not.
    expect(await recalls(ctx, OLD)).toContain(claim);
    expect(JSON.stringify(await call(ctx, 'recall', { entity: OLD, question: 'Which harbours does he collect maps of?' }))).toContain(claim);
  }, engine => engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('team', 'team')`)), 240_000);

  test('a caller limited to some prefixes keeps the slug it gave when the renamed page is outside them', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    git(root, 'mv', `${NEW}.md`, 'bob-example.md'); mkdirSync(join(root, 'clients')); git(root, 'mv', 'bob-example.md', 'clients/bob-example.md'); git(root, 'commit', '-qm', 'move');
    expect((await sync(engine, root)).renamed).toBe(1);
    const notices: unknown[] = [];
    const fenced = { ...ctx, remote: true, transport: 'stdio', takesHoldersAllowList: ['world'], emitNotice: (n: unknown) => { notices.push(n); },
      auth: { token: 't', clientId: 'fenced-agent', scopes: ['read', 'write'], boundSlugPrefixes: ['people/'] } } as unknown as OperationContext;
    const saved = await remember(fenced, 'Collects maps of old harbours.', OLD);
    expect(saved.entity_slug).toBe(OLD);
    expect(JSON.stringify([saved, notices])).not.toContain('clients/');
    await upkeep(engine);
    expect(head(root, 'clients/bob-example')).not.toContain('old harbours');
  }), 240_000);

  test('a fact nobody can place stays out of every file when the page that took the slug is renamed too, or is purged', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    const unsure = 'Is allergic to peanuts.';
    await legacyFact(engine, unsure, OLD);
    await call(ctx, 'put_page', { slug: OLD, content: ROBERT });
    // A reference in another case names the page that holds the slug now, not the one that left it.
    expect(await remember(ctx, 'Robert Example runs a clinic.', 'People/Robert-Example')).toMatchObject({ entity_slug: OLD, page: OLD });
    await settleManagedGitEffects(engine);
    await sync(engine, root);
    const third = 'people/rob-example';
    git(root, 'mv', `${OLD}.md`, `${third}.md`); git(root, 'commit', '-qm', 'rename again');
    expect((await sync(engine, root)).renamed).toBe(1);
    const own = 'Rob Example teaches on Fridays.';
    const ownId = await legacyFact(engine, own, third);
    const late = 'Sings in a choir.';
    await legacyFact(engine, late, OLD);
    const run = await upkeep(engine);
    expect(run.warnings.join('\n')).toContain('old_slug_reused');
    expect(await fact(engine, own)).toEqual({ id: ownId, entity_slug: third, fenced: true });
    // The rename took the first fact along with the page it was listed under.
    for (const [text, key] of [[unsure, third], [late, OLD]] as const) {
      expect(await fact(engine, text)).toMatchObject({ entity_slug: key, fenced: false });
      expect(await recalls(ctx, key)).toContain(text);
      for (const slug of [NEW, third]) expect(head(root, slug)).not.toContain(text);
    }

    // Two people have had the slug, so it names neither of them for a new fact.
    const bobs = 'Bob Example has a peanut allergy.';
    expect((await remember(ctx, bobs, OLD)).entity_slug).toBe(OLD);
    for (const slug of [NEW, third]) expect(head(root, slug)).not.toContain(bobs);

    // The slug's third holder leaves a fact behind and is purged: the older rename record does not own that fact.
    await call(ctx, 'put_page', { slug: OLD, content: person('Robin Example', 'A third person, a pilot.') });
    await remove(ctx, OLD, true);
    const orphan = 'Flies a small plane.';
    await legacyFact(engine, orphan, OLD);
    await upkeep(engine);
    expect(await fact(engine, orphan)).toMatchObject({ entity_slug: OLD, fenced: false });
  }), 240_000);

  test('a purged page\'s leftover fact does not follow an older rename of its slug', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    await call(ctx, 'put_page', { slug: OLD, content: ROBERT });
    const orphan = 'Is allergic to peanuts.';
    await legacyFact(engine, orphan, OLD);
    await remove(ctx, OLD, true);
    await upkeep(engine);
    expect(await fact(engine, orphan)).toMatchObject({ entity_slug: OLD, fenced: false });
    expect(head(root, NEW)).not.toContain(orphan);
    const later = 'Robert Example retires in May.';
    expect((await remember(ctx, later, OLD)).entity_slug).toBe(OLD);
    expect(head(root, NEW)).not.toContain(later);
    expect(await recalls(ctx, NEW)).not.toContain(later);
    expect((await rehomePreview(engine)).find(e => e.item === `default:${OLD}`)?.class).toBe('old_slug_reused');
  }), 240_000);

  test('a fact about a person whose page was just deleted never goes to the page that had the slug before', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    await call(ctx, 'put_page', { slug: OLD, content: ROBERT });
    const own = 'Robert Example speaks Portuguese.';
    await legacyFact(engine, own, OLD);
    await remove(ctx, OLD);
    const claim = 'Robert Example retires from dentistry in May.';
    await remember(ctx, claim, OLD).catch(() => null);
    expect((await rehomePreview(engine)).find(e => e.item === `default:${OLD}`)?.class).toBe('old_slug_reused');
    await upkeep(engine);
    // Three days later the deleted page is gone for good, and the slug still does not name the page that had it before.
    await seed(engine, `UPDATE pages SET deleted_at = deleted_at - interval '100 hours' WHERE slug = $1 RETURNING id`, [OLD]);
    expect((await purgeDeletedPagesForCycle(engine, 72)).count).toBe(1);
    const later = 'Robert Example moved to Faro.';
    expect((await remember(ctx, later, OLD)).entity_slug).toBe(OLD);
    await upkeep(engine);
    for (const text of [claim, own, later]) {
      expect(head(root, NEW)).not.toContain(text);
      expect(await recalls(ctx, NEW)).not.toContain(text);
    }
  }), 240_000);

  for (const how of ['purged', 'expired'] as const) test(`two pages had the slug: once the first is ${how}, a fact under it still does not go to the second`, () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    await call(ctx, 'put_page', { slug: OLD, content: ROBERT });
    await settleManagedGitEffects(engine);
    await sync(engine, root);
    git(root, 'mv', `${OLD}.md`, 'people/rob-example.md'); git(root, 'commit', '-qm', 'rename the second page');
    expect((await sync(engine, root)).renamed).toBe(1);
    await remove(ctx, NEW, how === 'purged');
    if (how === 'expired') {
      await seed(engine, `UPDATE pages SET deleted_at = deleted_at - interval '100 hours' WHERE slug = $1 RETURNING id`, [NEW]);
      expect((await purgeDeletedPagesForCycle(engine, 72)).count).toBe(1);
    }
    const claim = 'Is allergic to peanuts.';
    expect((await remember(ctx, claim, OLD)).entity_slug).toBe(OLD);
    await upkeep(engine);
    expect(head(root, 'people/rob-example')).toContain('dentist');
    expect(head(root, 'people/rob-example')).not.toContain(claim);
    expect(await recalls(ctx, OLD)).toContain(claim);
  }), 240_000);

  test('an old slug is not followed through a page that another page replaced: its facts stay findable under it', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    const claim = 'Bob Example plays the cello.';
    await legacyFact(engine, claim, OLD);
    await call(ctx, 'put_page', { slug: 'people/robin-example', content: person('Robin Example', 'Runs a studio in Lagos.') });
    await call(ctx, 'put_page', { slug: NEW, content: person('Bob Example', ABOUT, 'superseded_by: people/robin-example\n'),
      expected_revision: (await engine.readPageSnapshot(NEW, { sourceId: 'default' }))!.revision });
    expect(await recalls(ctx, OLD)).toContain(claim);
    expect(JSON.stringify(await call(ctx, 'recall', { entity: OLD, question: 'Who plays the cello?' }))).toContain(claim);
    const later = 'Bob Example sold the cello.';
    expect((await remember(ctx, later, OLD)).entity_slug).toBe(OLD);
    expect(await recalls(ctx, OLD)).toContain(later);
    await upkeep(engine);
    expect(head(root, 'people/robin-example')).not.toContain(later);
    expect((await rehomePreview(engine)).find(e => e.item === `default:${OLD}`)).toMatchObject({ class: 'old_slug_reused', detail: expect.stringContaining(NEW) });
  }), 240_000);

  test('a fact under the old slug does not go to someone else who was given the new slug', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    await remove(ctx, NEW);
    const first = 'Is allergic to peanuts.';
    await legacyFact(engine, first, OLD);
    await call(ctx, 'put_page', { slug: NEW, content: person('Bob Example', 'Another Bob, a pilot.'), expected_revision: (await engine.readPageSnapshot(NEW, { sourceId: 'default', includeDeleted: true }))!.revision });
    await upkeep(engine);
    const later = 'Is moving to Lisbon.';
    expect((await remember(ctx, later, OLD)).entity_slug).toBe(OLD);
    expect((await rehomePreview(engine)).find(e => e.item === `default:${OLD}`)?.class).toBe('old_slug_reused');
    for (const text of [first, later]) expect(head(root, NEW)).not.toContain(text);
  }), 240_000);

  test('maintenance never decides whom a name means: a namesake that is deleted, purged or retitled changes nothing', () => managed(async ({ engine, ctx, root }) => {
    const ama = 'Ama Example renewed the lease for two years.', kofi = 'Kofi parks in spot T6-3420.';
    await remember(ctx, ama, 'Ama Example');
    await remember(ctx, kofi, 'Kofi');
    await call(ctx, 'put_page', { slug: 'people/ama-example', content: person('Ama Example', 'A nurse in Accra.') });
    await call(ctx, 'put_page', { slug: 'companies/ama-example', content: '---\ntype: company\ntitle: Ama Example\n---\n\nA bakery.\n' });
    await call(ctx, 'put_page', { slug: 'people/ama-example-lisbon', content: person('Ama Example', 'A pilot in Lisbon.') });
    await call(ctx, 'put_page', { slug: 'people/ama-example-accra', content: person('Ama Example', 'A baker in Accra.') });
    await call(ctx, 'put_page', { slug: 'people/kofi-smith-example', content: person('Kofi Smith-Example', 'Notes.') });
    await upkeep(engine);
    await remove(ctx, 'companies/ama-example');
    await remove(ctx, 'people/ama-example-lisbon', true);
    await call(ctx, 'put_page', { slug: 'people/ama-example-accra', content: person('Ama Mensah-Example', 'A baker in Accra.'),
      expected_revision: (await engine.readPageSnapshot('people/ama-example-accra', { sourceId: 'default' }))!.revision });
    await call(ctx, 'put_page', { slug: 'people/kofi', content: person('Kofi', 'Another Kofi, a barber.') });
    await upkeep(engine);
    expect(await fact(engine, ama)).toMatchObject({ entity_slug: 'ama-example', fenced: false });
    expect(await fact(engine, kofi)).toMatchObject({ entity_slug: 'kofi', fenced: false });
    expect(head(root, 'people/ama-example')).not.toContain(ama);
    expect(head(root, 'people/kofi')).not.toContain(kofi);
    expect(await recalls(ctx, 'ama-example')).toContain(ama);
  }), 240_000);

  test('a remote caller\'s text never reaches a page it may not write, and its recall never pairs a private page with its old slug', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root, 'visibility: private\n');
    const claim = 'Collects maps of old harbours.';
    expect((await remember(remoteCaller(ctx), claim, OLD)).entity_slug).toBe(OLD);
    await upkeep(engine);
    expect(head(root, NEW)).not.toContain(claim);
    for (const extra of [{}, { question: 'Which harbours does he collect maps of?' }, { since: '2020-01-01', include_undated: true }]) {
      const named = JSON.stringify(await call(remoteCaller(ctx), 'recall', { entity: NEW, ...extra }));
      expect(named).not.toContain('robert-example');
      expect(named).not.toContain(claim);
      expect(JSON.stringify(await call(ctx, 'recall', { entity: NEW, ...extra }))).toContain(claim);
    }
  }), 240_000);

  test('a deleted page merged away and written again as someone else does not take the older facts', () => managed(async ({ engine, ctx, root }) => {
    await call(ctx, 'put_page', { slug: OLD, content: person('Bob Example', 'Notes.') });
    await call(ctx, 'put_page', { slug: NEW, content: person('Bob Example', 'Notes.') });
    await remove(ctx, OLD);
    await seed(engine, `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', $1, $2, 'rename')`, [OLD, NEW]);
    const unsure = 'Is allergic to peanuts.';
    await legacyFact(engine, unsure, OLD);
    await call(ctx, 'put_page', { slug: OLD, content: ROBERT, expected_revision: (await engine.readPageSnapshot(OLD, { sourceId: 'default', includeDeleted: true }))!.revision });
    const own = 'Robert Example runs a clinic.';
    await legacyFact(engine, own, OLD);
    await upkeep(engine);
    expect(head(root, OLD)).not.toContain(unsure);
    expect(head(root, NEW)).not.toContain(unsure);
    expect(await fact(engine, unsure)).toMatchObject({ entity_slug: OLD, fenced: false });
    expect(head(root, OLD)).toContain(own);
  }), 240_000);

  test('the advice for a fact nobody can place files it on either page and keeps a copy', () => managed(async ({ engine, ctx, root }) => {
    await renamedPage(engine, root);
    const his = 'Is allergic to peanuts.', theirs = 'Plays the cello.';
    const hisId = await legacyFact(engine, his, OLD), theirsId = await legacyFact(engine, theirs, OLD);
    await call(ctx, 'put_page', { slug: OLD, content: ROBERT });
    await upkeep(engine);
    const doctor = await fenceIntegrityResult(engine) as { message: string; fix?: unknown };
    for (const advice of [doctor.message, JSON.stringify(doctor.fix)]) {
      expect(advice).toContain('save it there again with remember --replaces <fact id>, reworded');
      expect(advice).toContain('check that the reply gives another fact id, then forget');
    }
    // About the page it is listed under: the same text is a duplicate, so the reworded fact replaces it in one write.
    expect(Number((await call(ctx, 'remember', { fact: his, entity: OLD, visibility: 'private', provenance: 'chat 2026-12-22' })).id)).toBe(hisId);
    await call(ctx, 'remember', { fact: 'Robert Example is allergic to peanuts.', entity: OLD, replaces: String(hisId), visibility: 'private', provenance: 'chat 2026-12-22' });
    // About the other page: a new row there, then the old copy is forgotten.
    const moved = await call(ctx, 'remember', { fact: theirs, entity: NEW, visibility: 'private', provenance: 'chat 2026-12-22' });
    expect(Number(moved.id)).not.toBe(theirsId);
    await call(ctx, 'forget', { id: String(theirsId) });
    await upkeep(engine);
    expect(head(root, OLD)).toContain('Robert Example is allergic to peanuts.');
    expect(head(root, OLD)).not.toContain(theirs);
    expect(head(root, NEW)).toContain(theirs);
    expect(await recalls(ctx, NEW)).toContain(theirs);
    expect(await rehomePreview(engine)).toEqual([]);
  }), 240_000);

  test('an unmanaged source lists old-slug and by-name facts and files them once agreed', async () => {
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
          await runExtractFacts(engine, { sourceId: 'default' });
          expect(await fact(engine, 'Bob Example plays the cello.')).toMatchObject({ entity_slug: OLD, fenced: false });
          expect(await unfiled(engine)).toBe(2);
          await rehome(engine, (await rehome(engine)).preview_hash);
          await runExtractFacts(engine, { sourceId: 'default' });
          expect(readFileSync(join(root, `${NEW}.md`), 'utf8')).toContain('plays the cello');
          expect(readFileSync(join(root, 'people/kofi-example.md'), 'utf8')).toContain('T6-3420');
          // Another person had the old slug for a while and is gone for good: it no longer names the renamed page.
          expect((await resolveEntityForCaller(engine, 'default', OLD, { excludePrivate: false }))?.slug).toBe(NEW);
          await importFromContent(engine, OLD, ROBERT, { noEmbed: true });
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE slug = $1`, [OLD]);
          expect((await purgeDeletedPagesForCycle(engine, 72)).count).toBe(1);
          expect((await resolveEntityForCaller(engine, 'default', OLD, { excludePrivate: false }))?.slug).toBe(OLD);
        } finally { await close(); }
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 240_000);
});
