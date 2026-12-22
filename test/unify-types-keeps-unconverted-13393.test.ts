/**
 * #13393: unify-types replaces a page that only records a relationship with a link, then deletes the page. The page may
 * go only once that link is stored, in the page's own source; a page that cannot be converted stays and is named, and
 * the preview says the same as the run.
 *
 * Runs on PGLite always and real Postgres when DATABASE_URL is set.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { UnrecoverableError } from '../src/core/minions/errors.ts';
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
    await fn({
      engine,
      put: (slug, type, opts = {}) => engine.putPage(slug, { title: slug, type: type as never, compiled_truth: opts.body ?? 'A page body long enough for every minimum-length guard.',
        frontmatter: opts.frontmatter ?? {} }, { sourceId: opts.source ?? 'default' }),
      run: params => withEnv({ GBRAIN_HOME: home, GBRAIN_SCHEMA_PACK: undefined }, async () => await makeUnifyTypesHandler(engine)(
        { id: 1, data: { target_pack: 'gbrain-base-v2', apply: true, ...params }, updateProgress: async () => {} } as never) as UnifyTypesResult),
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
        for (const [params, named] of [[{ source: 'team' }, "'source'"], [{ sources: ['team'] }, "'sources'"], [{ source_id: 'missing' }, '"missing"'], [{ source_id: '' }, '""'],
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

    test('a page edited after the job read it is judged as it is now, and a link that was not stored keeps its page', async () => {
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
              ? async () => { await inner.executeRaw('DELETE FROM links'); return 1; } : bound(inner, name) })));
          } : bound(target, key) });
        const { per_rule: [result] } = await runPageToLinkCore({ engine: run, config: {}, remote: false } as unknown as OperationContext, { rules: [rule], apply: true });
        expect(result!.converted).toBe(1);
        expect(result!.unresolved.map(page => `${page.slug} ${page.reason}`)).toEqual(['atoms/b-edited target_missing', 'atoms/c-retyped page_changed', 'atoms/d-dropped link_not_stored']);
        expect(await live()).toEqual(['default:atoms/b-edited', 'default:atoms/c-retyped', 'default:atoms/d-dropped', `default:${ACME}`, `default:${ALICE}`]);
        expect(await links()).toEqual([]);
      });
    }, 60_000);

    test('a rule that reaches its per-run limit says there is more', async () => {
      await withBrain(backend, [], async ({ engine, put }) => {
        await put(ALICE, 'person');
        await put(ACME, 'company');
        for (const slug of ['atoms/one', 'atoms/two']) await put(slug, 'atom-partner-link', { frontmatter: ends });
        const rules = [{ from_type: 'atom-partner-link', link_type: 'partner_of', source_slug_from: { frontmatter_field: 'source' }, target_slug_from: { frontmatter_field: 'target' } }];
        const run = async (perRuleLimit: number) => (await runPageToLinkCore({ engine, config: {}, remote: false } as unknown as OperationContext, { rules, apply: true, perRuleLimit })).per_rule[0]!;
        expect(await run(1)).toMatchObject({ converted: 1, limited: true });
        expect(await run(1)).toMatchObject({ converted: 1, limited: false });
      });
    }, 60_000);
  });
}
