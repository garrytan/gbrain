/**
 * #13393: unify-types replaces a page that only records a relationship with a link, then deletes the page. The page may
 * go only once that link is stored, in the page's own source; a page that cannot be converted stays and is named (or only
 * counted, when not everyone may read it), and the preview says the same as the run.
 *
 * Runs on PGLite always and real Postgres when DATABASE_URL is set.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
import { operationsByName } from '../src/core/operations.ts';
import { UnrecoverableError } from '../src/core/minions/errors.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { makeUnifyTypesHandler } from '../src/core/minions/handlers/unify-types.ts';
import { runPageToLinkCore } from '../src/core/schema-pack/page-to-link.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import type { UnifyTypesResult } from '../src/core/schema-pack/unify-types-handler.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = 'people/alice-example', ACME = 'companies/acme-example', EDGE = 'atoms/partner-example';
const ends = { source: ALICE, target: ACME };

interface Brain {
  engine: BrainEngine;
  put: (slug: string, type: string, opts?: { source?: string; frontmatter?: Record<string, unknown>; body?: string }) => Promise<unknown>;
  /** The job `gbrain jobs submit unify-types --params '{"target_pack":"gbrain-base-v2",…}'` runs. */
  run: (params?: Record<string, unknown>) => Promise<UnifyTypesResult>;
  /** What the job reported while it ran. */
  progress: unknown[];
  /** A user's schema pack with these mapping rules, for `run({ target_pack })`. */
  pack: (name: string, rules: Record<string, unknown>[]) => string;
  live: () => Promise<string[]>;
  links: () => Promise<string[]>;
}

async function withBrain(backend: 'pglite' | 'postgres', sources: string[], fn: (brain: Brain) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-13393-'));
  const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
  try {
    _resetPackCacheForTests();
    for (const id of sources) await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
    const refs = async (sql: string) => (await engine.executeRaw<{ ref: string }>(sql)).map(row => row.ref);
    const progress: unknown[] = [];
    await fn({
      engine,
      progress,
      put: (slug, type, opts = {}) => engine.putPage(slug, { title: slug, type: type as never, compiled_truth: opts.body ?? 'A page body long enough for every minimum-length guard.',
        frontmatter: opts.frontmatter ?? {} }, { sourceId: opts.source ?? 'default' }),
      run: params => withEnv({ GBRAIN_HOME: home, GBRAIN_SCHEMA_PACK: undefined }, async () => await makeUnifyTypesHandler(engine)(
        { id: 1, data: { target_pack: 'gbrain-base-v2', apply: true, ...params }, updateProgress: async (update: unknown) => { progress.push(update); } } as never) as UnifyTypesResult),
      pack: (name, rules) => {
        const dir = join(home, '.gbrain', 'schema-packs', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'pack.json'), JSON.stringify({ api_version: 'gbrain-schema-pack-v1', name, version: '1.0.0', description: 'mapping rules under test',
          page_types: ['person', 'company', 'concept', 'note'].map(type => ({ name: type, primitive: 'concept' })), mapping_rules: rules }));
        return name;
      },
      live: () => refs(`SELECT source_id || ':' || slug AS ref FROM pages WHERE deleted_at IS NULL ORDER BY 1`),
      links: () => refs(`SELECT f.source_id || ':' || f.slug || ' ' || l.link_type || ' ' || t.source_id || ':' || t.slug AS ref
        FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE l.link_source = 'manual' ORDER BY 1`),
    });
  } finally {
    await close();
    rmSync(home, { recursive: true, force: true });
    _resetPackCacheForTests();
  }
}

afterAll(() => _resetPackCacheForTests());

const bound = (target: object, key: string | symbol) => {
  const value = Reflect.get(target, key, target) as unknown;
  return typeof value === 'function' ? value.bind(target) : value;
};

const phases = ({ per_phase: { page_to_link: link, page_to_alias: alias } }: UnifyTypesResult) =>
  ({ link: [link.would_convert, link.converted], alias: [alias.would_alias, alias.aliased], kept: [...link.kept, ...alias.kept].map(page => `${page.source_id}:${page.slug} ${page.reason}`).sort() });

for (const backend of testBackends()) {
  describe(`${backend}: unify-types deletes a page only when its replacement is stored (#13393)`, () => {
    test('a page whose two ends exist becomes a link and is deleted', async () => {
      await withBrain(backend, [], async ({ put, run, live, links }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        await put(EDGE, 'atom-partner-link', { frontmatter: ends });
        const result = await run();
        expect(await links()).toEqual([`default:${ALICE} partner_of default:${ACME}`]);
        expect(await live()).toEqual([`default:${ACME}`, `default:${ALICE}`]);
        expect(result.per_phase.page_to_link.converted).toBe(1);
        expect(result.warnings).toEqual([]);
      });
    }, 60_000);

    test('a page whose link cannot be written stays through the purge, is not counted and is named; a later run converts it', async () => {
      await withBrain(backend, [], async ({ engine, put, run, live, links }) => {
        await put(ALICE, 'person');
        await put(EDGE, 'atom-partner-link', { frontmatter: ends });
        const result = await run();
        await engine.purgeDeletedPages(0);
        expect(await links()).toEqual([]);
        expect(await live()).toEqual([`default:${EDGE}`, `default:${ALICE}`]);
        expect(result.per_phase.page_to_link.converted).toBe(0);
        expect(result.warnings.join('\n')).toContain(EDGE);
        await put(ACME, 'company');
        expect((await run()).per_phase.page_to_link.converted).toBe(1);
        expect(await links()).toEqual([`default:${ALICE} partner_of default:${ACME}`]);
        expect(await live()).toEqual([`default:${ACME}`, `default:${ALICE}`]);
      });
    }, 60_000);

    test('run without a source, a page of the same name in another source stays', async () => {
      await withBrain(backend, ['team', 'archive'], async ({ put, run, live, links }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        await put(EDGE, 'atom-partner-link', { frontmatter: ends });
        await put(EDGE, 'atom', { source: 'team', body: 'An unrelated page that happens to have the same name.' });
        await put(EDGE, 'note', { source: 'archive', body: 'Another unrelated page with the same name.' });
        const result = await run();
        expect(await links()).toEqual([`default:${ALICE} partner_of default:${ACME}`]);
        expect(await live()).toEqual([`archive:${EDGE}`, `default:${ACME}`, `default:${ALICE}`, `team:${EDGE}`]);
        expect(result.per_phase.page_to_link.converted).toBe(1);
      });
    }, 60_000);

    test('a page and its ends in another source are linked there; an end that exists only elsewhere does not count', async () => {
      await withBrain(backend, ['team'], async ({ put, run, live, links }) => {
        await put(ALICE, 'person', { source: 'team' });
        await put(ACME, 'company', { source: 'team' });
        await put(EDGE, 'atom-partner-link', { source: 'team', frontmatter: ends });
        await put(EDGE, 'atom', { body: 'An unrelated page of the default source.' });
        await put('atoms/split-example', 'atom-partner-link', { source: 'team', frontmatter: { source: ALICE, target: 'companies/default-only' } });
        await put('companies/default-only', 'company');
        const result = await run();
        expect(await links()).toEqual([`team:${ALICE} partner_of team:${ACME}`]);
        expect(await live()).toEqual([`default:${EDGE}`, 'default:companies/default-only', 'team:atoms/split-example', `team:${ACME}`, `team:${ALICE}`]);
        expect(phases(result).kept).toEqual(['team:atoms/split-example target_missing']);
      });
    }, 60_000);

    test('source_id limits the job to that source, and a setting or a source the job does not know stops it', async () => {
      await withBrain(backend, ['team'], async ({ engine, put, run, live }) => {
        for (const source of ['default', 'team']) {
          await put('articles/example', 'article', { source });
          for (const [slug, type] of [[ALICE, 'person'], [ACME, 'company']] as const) await put(slug, type, { source });
          await put(EDGE, 'atom-partner-link', { source, frontmatter: ends });
        }
        const state = async () => ({ live: await live(), pack: await engine.getConfig('schema_pack'),
          types: await engine.executeRaw(`SELECT source_id, type FROM pages WHERE slug = 'articles/example' ORDER BY 1`) });
        const before = await state();
        for (const [params, named] of [[{ source: 'team' }, "'source'"], [{ sources: ['team'] }, "'sources'"], [{ __source_id: 'team' }, "'__source_id'"], [{ source_id: 'missing' }, '"missing"'], [{ source_id: '' }, '""'],
          [{ source_id: null }, 'null'], [{ source_id: '__all__' }, '"__all__"'], [{ source_id: 'team', sourceId: 'default' }, 'source_id and sourceId']] as const) {
          const error = await run(params).then(() => null, (e: unknown) => e);
          expect(error).toBeInstanceOf(UnrecoverableError);
          expect((error as Error).message).toContain(named);
        }
        expect(await state()).toEqual(before);

        await run({ source_id: 'team', __param_hash: 'set by the queue' });
        expect((await state()).types).toEqual([{ source_id: 'default', type: 'article' }, { source_id: 'team', type: 'media' }]);
        expect(await live()).toEqual(before.live.filter(ref => ref !== `team:${EDGE}`));
      });
    }, 60_000);

    test('a redirect page goes only when its name leads to the page it names, in its own source', async () => {
      await withBrain(backend, ['team'], async ({ engine, put, run, live }) => {
        const redirect = (slug: string, to: string, source = 'default') => put(slug, 'concept-redirect', { source, body: `[[${to}]] is the page this name redirects to.` });
        await put('concepts/kept', 'concept');
        await put('concepts/other', 'concept');
        await put('concepts/kept', 'concept', { source: 'team' });
        await redirect('concepts/old', 'concepts/kept');
        await redirect('concepts/team-old', 'concepts/kept', 'team');
        await redirect('concepts/gone', 'concepts/missing');
        await redirect('concepts/chained', 'concepts/old');
        await redirect('concepts/taken', 'concepts/kept');
        await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'concepts/taken', 'concepts/other')`);
        const preview = await run({ apply: false });
        const result = await run();
        await engine.purgeDeletedPages(0);
        expect(phases(result)).toEqual({ link: [0, 0], alias: [2, 2],
          kept: ['default:concepts/chained canonical_converted', 'default:concepts/gone canonical_missing', 'default:concepts/taken alias_taken'] });
        expect(phases(preview)).toEqual({ ...phases(result), alias: [2, 0] });
        expect(await live()).toEqual(['default:concepts/chained', 'default:concepts/gone', 'default:concepts/kept', 'default:concepts/other', 'default:concepts/taken', 'team:concepts/kept']);
        expect(await engine.executeRaw(`SELECT source_id, alias_slug, canonical_slug FROM slug_aliases ORDER BY 1, 2`)).toEqual([
          { source_id: 'default', alias_slug: 'concepts/old', canonical_slug: 'concepts/kept' },
          { source_id: 'default', alias_slug: 'concepts/taken', canonical_slug: 'concepts/other' },
          { source_id: 'team', alias_slug: 'concepts/team-old', canonical_slug: 'concepts/kept' },
        ]);
      });
    }, 60_000);

    test('a link to a page this job also deletes is not a replacement, and the preview names the pages the run keeps', async () => {
      await withBrain(backend, ['team'], async ({ engine, put, run, live, links }) => {
        const edge = (slug: string, source: unknown, target: unknown, sourceId = 'default') => put(slug, 'atom-partner-link', { source: sourceId, frontmatter: { source, target } });
        await put(ALICE, 'person');
        await put(ACME, 'company');
        await put('concepts/redirect', 'concept-redirect', { body: `[[${ACME}]] is the page this name redirects to.` });
        await edge(EDGE, ALICE, ACME);
        await edge('atoms/twice', ALICE, ACME);
        await edge('atoms/to-redirect', ALICE, 'concepts/redirect');
        await edge('atoms/from-edge', EDGE, ACME);
        await edge('atoms/no-start', 'people/missing', ACME);
        await edge('atoms/half', ALICE, 7);
        await edge('atoms/elsewhere', ALICE, ACME, 'team');
        const preview = await run({ apply: false });
        const before = await live();
        const result = await run();
        await engine.purgeDeletedPages(0);
        const kept = ['default:atoms/from-edge source_converted', 'default:atoms/half no_target', 'default:atoms/no-start source_missing',
          'default:atoms/to-redirect target_converted', 'team:atoms/elsewhere source_missing'];
        expect(phases(result)).toEqual({ link: [2, 2], alias: [1, 1], kept });
        expect(phases(preview)).toEqual({ link: [2, 0], alias: [1, 0], kept });
        for (const page of kept) {
          expect(preview.warnings.join('\n')).toContain(page.split(' ')[0]!);
          expect(result.warnings.join('\n')).toContain(page.split(' ')[0]!);
        }
        expect(await live()).toEqual(before.filter(ref => ![`default:${EDGE}`, 'default:atoms/twice', 'default:concepts/redirect'].includes(ref)));
        expect(await links()).toEqual([`default:${ALICE} partner_of default:${ACME}`]);
      });
    }, 60_000);

    test('a page stays while a saved link of its own, or another name, depends on it; a link its text can bring back does not hold it', async () => {
      await withBrain(backend, ['team'], async ({ engine, put, run, live, links }) => {
        const redirect = (slug: string) => put(slug, 'concept-redirect', { body: '[[concepts/kept]] is the page this name redirects to.' });
        for (const slug of [ALICE, ACME, 'concepts/kept']) await put(slug, 'concept');
        await put('notes/team', 'note', { source: 'team' });
        for (const slug of ['concepts/linked', 'concepts/linking', 'concepts/named', 'concepts/mentioned', 'concepts/unknown-from', 'concepts/unknown-to']) await redirect(slug);
        for (const slug of [EDGE, 'atoms/linked']) await put(slug, 'atom-partner-link', { frontmatter: ends });
        const saved = (from_slug: string, to_slug: string, link_source: string, from_source_id = 'default') => ({ from_slug, to_slug, link_type: 'relates_to', link_source, from_source_id, to_source_id: 'default' });
        await engine.addLinksBatch([saved(ALICE, 'concepts/linked', 'manual'), saved('concepts/linking', ALICE, 'my-import'), saved('notes/team', 'atoms/linked', 'manual', 'team'),
          saved(ALICE, 'concepts/mentioned', 'markdown'), saved(ALICE, EDGE, 'wikilink-resolved'), saved('concepts/unknown-from', ALICE, 'unknown'), saved(ALICE, 'concepts/unknown-to', 'unknown')]);
        await engine.executeRaw(`UPDATE links SET link_source = NULL WHERE link_source = 'unknown'`);
        await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'concepts/older', 'concepts/named')`);
        const preview = await run({ apply: false, source_id: 'default' });
        const result = await run({ source_id: 'default' });
        await engine.purgeDeletedPages(0);
        const kept = ['atoms/linked', 'concepts/linked', 'concepts/linking', 'concepts/named', 'concepts/unknown-from', 'concepts/unknown-to'].map(slug => `default:${slug}`);
        expect(phases(result)).toEqual({ link: [1, 1], alias: [1, 1], kept: kept.map(ref => `${ref} still_linked`) });
        expect(phases(preview).kept).toEqual(phases(result).kept);
        expect((await live()).filter(ref => kept.includes(ref))).toEqual(kept);
        expect(await links()).toEqual([`default:${ALICE} partner_of default:${ACME}`, `default:${ALICE} relates_to default:concepts/linked`, 'team:notes/team relates_to default:atoms/linked']);
        expect(await engine.resolveSlugWithAlias('concepts/older', 'default')).toBe('concepts/named');
      });
    }, 60_000);

    test('a redirect page whose note the stored name does not hold keeps it', async () => {
      await withBrain(backend, ['team'], async ({ engine, put, run, pack, live }) => {
        await put('concepts/kept', 'concept', { source: 'team' });
        const body = '[[concepts/kept]] is the page this name redirects to.';
        for (const slug of ['concepts/renamed', 'concepts/same', 'concepts/unnoted']) await put(slug, 'concept-redirect', { source: 'team', body });
        const notes: Record<string, string | null> = { 'concepts/renamed': 'rename', 'concepts/same': body, 'concepts/unnoted': null };
        for (const [slug, note] of Object.entries(notes)) await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('team', $1, 'concepts/kept', $2)`, [slug, note]);
        const preview = await run({ apply: false });
        const result = await run();
        await engine.purgeDeletedPages(0);
        const kept = ['team:concepts/renamed', 'team:concepts/unnoted'];
        expect(phases(result)).toEqual({ link: [0, 0], alias: [1, 1], kept: kept.map(ref => `${ref} note_not_stored`) });
        expect(phases(preview)).toEqual({ ...phases(result), alias: [1, 0] });
        expect(await live()).toEqual(['team:concepts/kept', ...kept]);
        expect(Object.fromEntries((await engine.executeRaw<{ alias_slug: string; notes: string | null }>('SELECT alias_slug, notes FROM slug_aliases')).map(row => [row.alias_slug, row.notes]))).toEqual(notes);

        for (const slug of ['atoms/one', 'atoms/two']) await put(slug, 'named', { frontmatter: { alias: 'concepts/shared' }, body: `${body} ${slug}` });
        await put('concepts/kept', 'concept');
        const target_pack = pack('shared-pack', [{ kind: 'page_to_alias', from_type: 'named', canonical_from: 'body_first_link', alias_slug_from: { frontmatter_field: 'alias' }, notes_from: 'body_excerpt' }]);
        const shared = [await run({ target_pack, apply: false }), await run({ target_pack })].map(phases);
        for (const { alias: [would], kept: stays } of shared) expect([would, stays]).toEqual([1, ['default:atoms/two note_not_stored']]);

        const bodies = { clear: 'See [[concepts/a]].', none: 'No link.', unclear: 'See [[concepts/a] or [[concepts/b]].', replacement: 'See [[concepts/a\uFFFDb]].' };
        for (const [name, text] of Object.entries(bodies)) await put(`notes/${name}`, 'noted', { frontmatter: { canonical: 'concepts/kept' }, body: text });
        const linkNotes = pack('link-note-pack', [{ kind: 'page_to_alias', from_type: 'noted', canonical_from: { frontmatter_field: 'canonical' }, alias_slug_from: 'slug', notes_from: 'body_first_link' }]);
        for (const apply of [false, true]) expect(phases(await run({ target_pack: linkNotes, apply }))).toEqual({ link: [0, 0], alias: [2, apply ? 2 : 0], kept: ['default:notes/replacement note_not_stored', 'default:notes/unclear note_not_stored'] });
        expect(await engine.executeRaw(`SELECT alias_slug, notes FROM slug_aliases WHERE alias_slug LIKE 'notes/%' ORDER BY 1`)).toEqual([{ alias_slug: 'notes/clear', notes: 'concepts/a' }, { alias_slug: 'notes/none', notes: null }]);
      });
    }, 60_000);

    test('a note is cut at a whole character; a note in a form a redirect cannot hold keeps its page', async () => {
      await withBrain(backend, [], async ({ engine, put, run, pack, live }) => {
        await put(ACME, 'company');
        await put(ALICE, 'person');
        const note = `[[${ACME}]] `.padEnd(239, 'x');
        await put('names/long', 'named', { body: `${note}🚀 and more` });
        const whole = `[[${ACME}]] `.padEnd(238, 'x') + '🚀';
        await put('names/whole', 'named', { body: `${whole} and more` });
        await put('edges/long', 'edge', { frontmatter: ends, body: `${note}🚀 and more` });
        await put('fields/list', 'field', { frontmatter: { page: ACME, note: ['kept', 'here'] } });
        await put('fields/none', 'field', { frontmatter: { page: ACME } });
        await put('fields/text', 'field', { frontmatter: { page: ACME, note: 'An old spelling.' } });
        await put('whole/any', 'whole', { frontmatter: { page: ACME, note: 'An old spelling.' } });
        const alias = (from_type: string, canonical_from: unknown, notes_from: unknown) => ({ kind: 'page_to_alias', from_type, canonical_from, alias_slug_from: 'slug', notes_from });
        const target_pack = pack('notes-form-pack', [
          { kind: 'page_to_link', from_type: 'edge', link_type: 'partner_of', source_slug_from: { frontmatter_field: 'source' }, target_slug_from: { frontmatter_field: 'target' }, preserve_notes: true },
          alias('named', 'body_first_link', 'body_excerpt'), alias('field', { frontmatter_field: 'page' }, { frontmatter_field: 'note' }), alias('whole', { frontmatter_field: 'page' }, 'frontmatter')]);
        const preview = await run({ target_pack, apply: false });
        const kept = ['default:fields/list note_not_stored', 'default:whole/any note_not_stored'];
        expect(phases(await run({ target_pack }))).toEqual({ link: [1, 1], alias: [4, 4], kept });
        expect(phases(preview)).toEqual({ link: [1, 0], alias: [4, 0], kept });
        expect(await live()).toEqual([`default:${ACME}`, 'default:fields/list', `default:${ALICE}`, 'default:whole/any']);
        expect(await engine.executeRaw('SELECT alias_slug, notes FROM slug_aliases ORDER BY 1')).toEqual([
          { alias_slug: 'fields/none', notes: null }, { alias_slug: 'fields/text', notes: 'An old spelling.' }, { alias_slug: 'names/long', notes: note }, { alias_slug: 'names/whole', notes: whole }]);
        expect(await engine.executeRaw('SELECT context FROM links')).toEqual([{ context: note }]);
      });
    }, 60_000);

    test('a page that not everyone may read stays; the job counts it without its name, and the command in the warning lists it', async () => {
      await withBrain(backend, ['team'], async ({ engine, put, run, progress, live, links }) => {
        for (const source of ['default', 'team']) {
          await put(ALICE, 'person', { source });
          await put(ACME, 'company', { source });
          await put('edges/private', 'atom-partner-link', { source, frontmatter: { ...ends, visibility: 'private' } });
          await put('edges/readers', 'atom-partner-link', { source, frontmatter: { ...ends, readable_by: ['member:alice-example'] } });
          await put('names/private', 'concept-redirect', { source, frontmatter: { visibility: 'private' }, body: `Now [[${ACME}]].` });
        }
        const before = await live();
        const preview = await run({ apply: false });
        const result = await run();
        for (const { per_phase: { page_to_link, page_to_alias }, warnings } of [preview, result]) {
          expect(page_to_link).toEqual({ rules: 5, would_convert: 0, converted: 0, kept: [], kept_restricted: 4 });
          expect(page_to_alias).toEqual({ rules: 1, would_alias: 0, aliased: 0, kept: [], kept_restricted: 2 });
          expect(warnings).toHaveLength(2);
        }
        const said = JSON.stringify([preview, result, progress]);
        expect(said).toContain('4 page(s) that not everyone may read');
        for (const name of ['edges/', 'names/']) expect(said).not.toContain(name);
        const ctx = { engine, config: { engine: backend }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
        const types = [...said.matchAll(/gbrain list --type (\S+) --source-id __all__ --limit 100000/g)].map(match => match[1]!);
        const listed = await Promise.all([...new Set(types)].map(type => operationsByName.list_pages!.handler(ctx, { type, source_id: '__all__', limit: 100000 }) as Promise<{ slug: string }[]>));
        expect([...new Set(types)].sort()).toEqual(['atom-partner-link', 'concept-redirect']);
        expect(listed.flat().map(page => page.slug).sort()).toEqual(['edges/private', 'edges/private', 'edges/readers', 'edges/readers', 'names/private', 'names/private']);
        expect(await links()).toEqual([]);
        expect(await engine.executeRaw('SELECT alias_slug FROM slug_aliases')).toEqual([]);
        expect(await live()).toEqual(before);
      });
    }, 60_000);

    test('a submitted job is claimed only by a worker that has this fix', async () => {
      await withBrain(backend, [], async ({ engine }) => {
        const queue = new MinionQueue(engine);
        const ctx = { engine, config: { engine: backend }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
        const job = await operationsByName.submit_job!.handler(ctx, { name: 'unify-types', data: { target_pack: 'gbrain-base-v2', source_id: 'default', apply: true } }) as { id: number };
        const worker = new MinionWorker(engine, { queue: 'default' });
        await registerBuiltinHandlers(worker, engine);
        const names = worker.registeredNames;
        expect(names).toContain('unify-types');
        expect(await queue.claim('before-fix', 30_000, 'default', ['unify-types'])).toBeNull();
        expect((await queue.claim('current', 30_000, 'default', names))?.id).toBe(job.id);
      });
    }, 60_000);

    test('a page whose text is stored in parts stays', async () => {
      await withBrain(backend, [], async ({ engine, put, run, pack, live }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        await put('atoms/large', 'edge', { frontmatter: ends, body: 'Met at a conference.' });
        await put('atoms/large-name', 'named', { frontmatter: { page: ACME } });
        await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 128, body_generation = 1 WHERE slug LIKE 'atoms/%'`);
        const target_pack = pack('large-pack', [
          { kind: 'page_to_link', from_type: 'edge', link_type: 'partner_of', source_slug_from: { frontmatter_field: 'source' }, target_slug_from: { frontmatter_field: 'target' }, preserve_notes: true },
          { kind: 'page_to_alias', from_type: 'named', canonical_from: { frontmatter_field: 'page' }, alias_slug_from: 'slug', notes_from: 'body_excerpt' }]);
        const before = await live();
        for (const apply of [false, true]) expect(phases(await run({ target_pack, apply }))).toEqual({ link: [0, 0], alias: [0, 0], kept: ['default:atoms/large text_too_large', 'default:atoms/large-name text_too_large'] });
        expect(await live()).toEqual(before);
      });
    }, 60_000);

    test.each([
      ['concepts/comment', '<!-- was [two](concepts/two)\nand [[concepts/two]] --> Redirect: [[concepts/one]].'],
      ['concepts/escaped', 'Not \\[two](concepts/two) or \\[\\[concepts/two]] but \\\\[one](concepts/one).'],
      ['concepts/wrapped', 'Redirect: [[concepts/one|the page\nit was renamed to]]. Related: [[concepts/two]].'],
    ])('%s leads to the page its first link names', async (slug, body) => {
      await withBrain(backend, [], async ({ engine, put, run }) => {
        for (const target of ['concepts/one', 'concepts/two']) await put(target, 'concept');
        await put(slug, 'concept-redirect', { body });
        expect(phases(await run())).toMatchObject({ alias: [1, 1], kept: [] });
        expect(await engine.resolveSlugWithAlias(slug, 'default')).toBe('concepts/one');
      });
    }, 60_000);

    test('the first link in the text is the one used, whichever way it is written; when it is not clear the page stays', async () => {
      await withBrain(backend, [], async ({ engine, put, run, links }) => {
        for (const slug of ['concepts/one', 'concepts/two', 'concepts/three']) await put(slug, 'concept');
        await put('concepts/old', 'concept-redirect', { body: 'Redirect: [one](concepts/one). Related: [[concepts/two]].' });
        await put('symlinks/example', 'symlink', { frontmatter: { target: 'concepts/three' }, body: '![logo](logo.png) From [the web](https://example.com/a), see [[concepts/two|two]] and [one](concepts/one).' });
        await put('concepts/code', 'concept-redirect', { body: 'Do not use `[old](concepts/two)`. Redirect to [[concepts/one]].' });
        await put('concepts/logo', 'concept-redirect', { body: '![[concepts/two]] Redirect: [![logo](concepts/two)](concepts/one).' });
        await put('concepts/comment', 'concept-redirect', { body: '<!-- was [two](concepts/two)\nand [[concepts/two]] --> Redirect: [[concepts/one]].' });
        await put('concepts/escaped', 'concept-redirect', { body: 'Not \\[two](concepts/two) or \\[\\[concepts/two]] but \\\\[one](concepts/one).' });
        await put('concepts/wrapped', 'concept-redirect', { body: 'Redirect: [[concepts/one|the page\nit was renamed to]]. Related: [[concepts/two]].' });
        await put('concepts/titled', 'concept-redirect', { body: '[spec](https://example.com/a(b) "was [[concepts/two]]") ![logo](logo(1).png "[[concepts/two]]") [notes](mailto:a@example.com) Redirect: [[concepts/one]].' });
        await put('concepts/bracketed', 'concept-redirect', { body: 'Redirect: [the [new] page](concepts/one). Related: [[concepts/two]].' });
        await put('concepts/bracketed-wiki', 'concept-redirect', { body: 'Redirect: [[concepts/one|the page [new]]]. Related: [[concepts/two]].' });
        const unclear = { 'concepts/unclosed': '[[concepts/two', 'concepts/escaped-end': '[[concepts/two\\]]', 'concepts/half-closed': '[[concepts/two]', 'concepts/split-name': '[[concepts/\ntwo]]', 'concepts/empty': '[the page]()', 'concepts/reference': '[the page][1]', 'concepts/reference-short': '[the page]: concepts/one',
          'concepts/unclosed-target': '[the page](concepts/two\n', 'concepts/parentheses': '[the page](concepts/topic(v2))', 'concepts/html': '<a href="concepts/one">the page</a>',
          'concepts/web-title': '[spec](https://example.com "the [[concepts/two]] (page)', 'concepts/image-title': '![logo](logo.png "[[concepts/two]]',
          'concepts/nested-web': '[the page](concepts/[spec](https://example.com))', 'concepts/nested-image': '[[concepts/![logo](logo.png)]]', 'concepts/nested-code': '[[concepts/two`/old`]]' };
        await put('concepts/topic(v2', 'concept');
        await put('concepts/elsewhere', 'concept');
        for (const [slug, link] of Object.entries(unclear)) await put(slug, 'concept-redirect', { body: `Redirect: ${link} or [[concepts/one]].` });
        const result = await run();
        expect(phases(result).kept).toEqual(Object.keys(unclear).map(slug => `default:${slug} canonical_unreachable`).sort());
        for (const slug of ['concepts/old', 'concepts/code', 'concepts/logo', 'concepts/comment', 'concepts/escaped', 'concepts/wrapped', 'concepts/titled', 'concepts/bracketed', 'concepts/bracketed-wiki']) expect(await engine.resolveSlugWithAlias(slug, 'default')).toBe('concepts/one');
        expect(await links()).toEqual(['default:concepts/two relates_to default:concepts/three']);
      });
    }, 60_000);

    test('frontmatter stored as text is read the same by the preview and the run', async () => {
      await withBrain(backend, [], async ({ engine, put, run, live, links }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        for (const slug of ['atoms/text', 'atoms/unreadable']) await put(slug, 'atom-partner-link');
        await engine.executeRaw(`UPDATE pages SET frontmatter = to_jsonb($1::text) WHERE slug = 'atoms/text'`, [`source: ${ALICE}\ntarget: ${ACME}`]);
        await engine.executeRaw(`UPDATE pages SET frontmatter = to_jsonb($1::text) WHERE slug = 'atoms/unreadable'`, ['a: [1']);
        const preview = await run({ apply: false });
        const result = await run();
        expect(phases(result).link).toEqual([1, 1]);
        expect(phases(preview)).toEqual({ ...phases(result), link: [1, 0] });
        expect(phases(result).kept.map(page => page.split(' ')[0])).toEqual(['default:atoms/unreadable']);
        expect(await live()).toEqual(['default:atoms/unreadable', `default:${ACME}`, `default:${ALICE}`]);
        expect(await links()).toEqual([`default:${ALICE} partner_of default:${ACME}`]);
      });
    }, 60_000);

    test('a page whose note the link does not hold keeps it', async () => {
      await withBrain(backend, [], async ({ engine, put, run, pack, live }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        for (const [slug, body] of [['atoms/a', 'Met at a conference.'], ['atoms/b', 'Signed in spring.'], ['atoms/c', 'Met at a conference.']] as const) await put(slug, 'edge', { frontmatter: ends, body });
        const target_pack = pack('notes-pack', [{ kind: 'page_to_link', from_type: 'edge', link_type: 'partner_of', source_slug_from: { frontmatter_field: 'source' }, target_slug_from: { frontmatter_field: 'target' }, preserve_notes: true }]);
        const preview = await run({ target_pack, apply: false });
        for (const result of [await run({ target_pack }), await run({ target_pack })]) expect(phases(result).kept).toEqual(['default:atoms/b note_not_stored']);
        expect(phases(preview)).toEqual({ link: [2, 0], alias: [0, 0], kept: ['default:atoms/b note_not_stored'] });
        expect(await live()).toEqual(['default:atoms/b', `default:${ACME}`, `default:${ALICE}`]);
        expect(await engine.executeRaw('SELECT context FROM links')).toEqual([{ context: 'Met at a conference.' }]);
      });
    }, 60_000);

    test('with several rules for one type the preview counts what the run deletes; a type that is also retyped is refused', async () => {
      await withBrain(backend, [], async ({ engine, put, run, pack, live }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        await put('atoms/a', 'both', { frontmatter: ends });
        await put('atoms/b', 'both', { frontmatter: { begin: ALICE, target: ACME } });
        await put('atoms/c', 'both', { body: `[[${ACME}]] is the page this name redirects to.` });
        await put('atoms/d', 'both', { frontmatter: { alias: ALICE }, body: `[[${ACME}]] is the page this name redirects to.` });
        const link = (field: string) => ({ kind: 'page_to_link', from_type: 'both', link_type: 'partner_of', source_slug_from: { frontmatter_field: field }, target_slug_from: { frontmatter_field: 'target' } });
        const alias = { kind: 'page_to_alias', from_type: 'both', canonical_from: 'body_first_link' };
        const target_pack = pack('several-pack', [link('source'), link('begin'), { ...alias, alias_slug_from: { frontmatter_field: 'alias' } }, { ...alias, alias_slug_from: 'slug' }]);
        const before = await live();
        for (const [name, rule] of [['into-pack', { from_type: 'legacy', to_type: 'both' }], ['out-pack', { from_type: 'both', to_type: 'note' }], ['rest-pack', { from_type: '*unknown*', to_type: 'both' }]] as const) {
          for (const apply of [false, true]) await expect(run({ target_pack: pack(name, [{ kind: 'retype', ...rule }, link('source')]), apply })).rejects.toThrow('No page was changed');
        }
        expect(await live()).toEqual(before);
        const preview = await run({ target_pack, apply: false });
        const result = await run({ target_pack });
        expect(phases(result)).toEqual({ link: [2, 2], alias: [2, 2], kept: [] });
        expect(phases(preview)).toEqual({ link: [2, 0], alias: [2, 0], kept: [] });
        expect(await engine.executeRaw('SELECT alias_slug FROM slug_aliases ORDER BY 1')).toEqual([{ alias_slug: 'atoms/c' }, { alias_slug: 'atoms/d' }]);
      });
    }, 60_000);

    test('the preview carries what an earlier rule stores and deletes into the later ones', async () => {
      await withBrain(backend, [], async ({ put, run, pack, live }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        await put('atoms/first', 'edge-a', { frontmatter: ends, body: 'Met at a conference.' });
        await put('atoms/second', 'edge-b', { frontmatter: ends, body: 'Signed in spring.' });
        await put('atoms/plain', 'edge-c', { frontmatter: { source: ACME, target: ALICE } });
        await put('atoms/late-note', 'edge-b', { frontmatter: { source: ACME, target: ALICE }, body: 'Renewed in autumn.' });
        await put('atoms/named', 'named', { frontmatter: { alias: 'atoms/first' }, body: `[[${ACME}]] is the page this name leads to.` });
        await put('atoms/shadow', 'named', { frontmatter: { alias: ALICE }, body: `[[${ACME}]] is the page this name leads to.` });
        const link = (from_type: string, preserve_notes: boolean) => ({ kind: 'page_to_link', from_type, link_type: 'partner_of', source_slug_from: { frontmatter_field: 'source' }, target_slug_from: { frontmatter_field: 'target' }, preserve_notes });
        const target_pack = pack('order-pack', [link('edge-a', true), link('edge-c', false), link('edge-b', true), { kind: 'page_to_alias', from_type: 'named', canonical_from: 'body_first_link', alias_slug_from: { frontmatter_field: 'alias' } }]);
        const preview = await run({ target_pack, apply: false });
        const result = await run({ target_pack });
        const kept = ['default:atoms/late-note note_not_stored', 'default:atoms/second note_not_stored', 'default:atoms/shadow alias_taken'];
        expect(phases(result)).toEqual({ link: [2, 2], alias: [1, 1], kept });
        expect(phases(preview)).toEqual({ link: [2, 0], alias: [1, 0], kept });
        expect(await live()).toEqual(['default:atoms/late-note', 'default:atoms/second', 'default:atoms/shadow', `default:${ACME}`, `default:${ALICE}`]);
      });
    }, 60_000);

    test('an end deleted while the job runs keeps the page; the link and the ends a page was replaced with cannot be removed before it is', async () => {
      await withBrain(backend, [], async ({ engine, put, live, links }) => {
        for (const [slug, type] of [[ALICE, 'person'], [ACME, 'company'], ['companies/leaving', 'company']] as const) await put(slug, type);
        await put('atoms/a', 'atom-partner-link', { frontmatter: ends });
        await put('atoms/b', 'atom-partner-link', { frontmatter: { source: ALICE, target: 'companies/leaving' } });
        const rule = { from_type: 'atom-partner-link', link_type: 'partner_of', source_slug_from: { frontmatter_field: 'source' }, target_slug_from: { frontmatter_field: 'target' } };
        await engine.addLinksBatch([{ from_slug: ALICE, to_slug: ACME, link_type: 'partner_of', link_source: 'manual', from_source_id: 'default', to_source_id: 'default' }]);
        let transactions = 0, checked = 0, during: Promise<unknown> | undefined;
        // PGLite has one connection, so there everything else waits for the transaction by itself.
        const heldByJob = async (target: BrainEngine, row: string) => {
          checked++;
          if (backend === 'postgres') expect(await target.executeRaw(`${row} FOR UPDATE NOWAIT`).then(() => 'free', (e: unknown) => String(e))).toContain('could not obtain lock');
        };
        const run = new Proxy(engine, { get: (target, key) => key === 'transaction'
          ? async (fn: (tx: BrainEngine) => Promise<unknown>) => {
            if (++transactions === 2) await target.softDeletePage('companies/leaving', { sourceId: 'default' });
            return target.transaction(tx => fn(new Proxy(tx, { get: (inner, name) => name === 'softDeletePage'
              ? async (...args: Parameters<BrainEngine['softDeletePage']>) => {
                await heldByJob(target, `SELECT 1 FROM pages WHERE slug = '${ACME}'`);
                await heldByJob(target, 'SELECT 1 FROM links');
                during = target.softDeletePage(ACME, { sourceId: 'default' });
                return inner.softDeletePage(...args);
              } : bound(inner, name) })));
          } : bound(target, key) });
        const { per_rule: [result] } = await runPageToLinkCore({ engine: run, config: {}, remote: false } as unknown as OperationContext, { rules: [rule], apply: true });
        await during;
        expect(checked).toBe(2);
        expect(result!.converted).toBe(1);
        expect(result!.unresolved).toEqual([{ slug: 'atoms/b', source_id: 'default', reason: 'target_missing' }]);
        expect(await links()).toEqual([`default:${ALICE} partner_of default:${ACME}`]);
        expect(await live()).toEqual(['default:atoms/b', `default:${ALICE}`]);
      });
    }, 60_000);

    test('a page edited after the job read it is judged as it is now; a link that was not stored keeps its page and undoes what was written for it', async () => {
      await withBrain(backend, [], async ({ engine, put, live, links }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        for (const slug of ['atoms/a-first', 'atoms/b-edited', 'atoms/c-retyped', 'atoms/d-dropped']) await put(slug, 'atom-partner-link', { frontmatter: ends });
        const rule = { from_type: 'atom-partner-link', link_type: 'partner_of', source_slug_from: { frontmatter_field: 'source' }, target_slug_from: { frontmatter_field: 'target' } };
        let transactions = 0;
        const run = new Proxy(engine, { get: (target, key) => key === 'transaction'
          ? async (fn: (tx: BrainEngine) => Promise<unknown>) => {
            if (++transactions === 1) {
              await put('atoms/b-edited', 'atom-partner-link', { frontmatter: { source: ALICE, target: 'companies/later' } });
              await put('atoms/c-retyped', 'note');
            }
            return target.transaction(tx => fn(transactions < 4 ? tx : new Proxy(tx, { get: (inner, name) => name === 'addLinksBatch'
              ? async (rows: never) => { await inner.addLinksBatch(rows); await inner.executeRaw("UPDATE links SET link_type = 'half_written'"); return 1; } : bound(inner, name) })));
          } : bound(target, key) });
        const { per_rule: [result] } = await runPageToLinkCore({ engine: run, config: {}, remote: false } as unknown as OperationContext, { rules: [rule], apply: true });
        expect(result!.converted).toBe(1);
        expect(result!.unresolved.map(page => `${page.slug} ${page.reason}`)).toEqual(['atoms/b-edited target_missing', 'atoms/c-retyped page_changed', 'atoms/d-dropped link_not_stored']);
        expect(await live()).toEqual(['default:atoms/b-edited', 'default:atoms/c-retyped', 'default:atoms/d-dropped', `default:${ACME}`, `default:${ALICE}`]);
        expect(await links()).toEqual([`default:${ALICE} partner_of default:${ACME}`]);
      });
    }, 60_000);

    test('a rule that reaches its per-run limit says there is more', async () => {
      await withBrain(backend, [], async ({ engine, put }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        for (const slug of ['atoms/one', 'atoms/two']) await put(slug, 'atom-partner-link', { frontmatter: ends });
        const rules = [{ from_type: 'atom-partner-link', link_type: 'partner_of', source_slug_from: { frontmatter_field: 'source' }, target_slug_from: { frontmatter_field: 'target' } }];
        const run = async (perRuleLimit: number) => (await runPageToLinkCore({ engine, config: {}, remote: false } as unknown as OperationContext, { rules, apply: true, perRuleLimit })).per_rule[0]!;
        const twice = { engine, config: {}, remote: false } as unknown as OperationContext;
        expect((await runPageToLinkCore(twice, { rules: [...rules, ...rules], perRuleLimit: 1 })).per_rule.map(rule => rule.convertible)).toEqual([1, 1]);
        expect(await run(1)).toMatchObject({ converted: 1, limited: true });
        expect(await run(1)).toMatchObject({ converted: 1, limited: false });
      });
    }, 60_000);
  });
}
