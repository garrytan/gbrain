/**
 * GST-7207: a fact stays with the name it was saved for.
 *
 * 1. Protects: `dana-example.md` and "Dana Example, MD", or `C++` and `C`, used to share one key, so a fact about one was
 *    saved on, shown on or moved into the page of the other. Each name now keeps its own key, a page takes a fact only
 *    when the name means it, and everything a name found before is still found by that name.
 * 2. Fails when: such a fact reaches the other page, a refusal hides the pages or how to save on one, an automatic save
 *    guesses between pages or drops the fact, or a fact saved under an old key is no longer found by its name.
 * 3. Existing coverage: test/entity-markdown-file-names-13278.test.ts (pages that are there first).
 * 4. Real seams: the operation handlers, the extract_facts phase on a managed Git checkout, PGLite and Postgres.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAccessRules } from '../src/commands/access-rules.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { isOpPageSlug } from '../src/core/page-slug-grammar.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { nameKey, oldKey, resolveEntityForSave } from '../src/core/entities/name-key.ts';
import { fallbackSlugify, sameEntityName } from '../src/core/entities/resolve.ts';
import { OWNER_MEMBER_KEY, withCallerAccess, type CallerAccess } from '../src/core/search/private-visibility.ts';
import { STDIO_MEMBER_KEY } from '../src/core/access/caller.ts';
import { resolveExtractedEntitiesForSave } from '../src/core/entities/resolve-on-save.ts';
import { matchUnbackedKey } from '../src/core/search/fact-relevance.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { heldFactTarget, moveRuledSharedHeld } from '../src/core/facts/held-fact-move.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

type Page = [slug: string, title: string, type: string];
const DANA: Page = ['people/dana-example-md', 'Dana Example, MD', 'person'];
const MEETING: Page = ['guide-md', 'Planning call', 'meeting'];
const C: Page = ['projects/c', 'C', 'project'];

const gitRepo = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
const inHead = (root: string, slug: string, text: string) => { try { return git(root, 'show', `HEAD:${slug}.md`).includes(text); } catch { return false; } };
const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
const remember = (ctx: OperationContext, fact: string, entity: string) => call(ctx, 'remember', { fact, entity, provenance: 'chat 2026-12-01', infer_entity: false });
const refusal = async (ctx: OperationContext, fact: string, entity: string): Promise<OperationError> => {
  try { await remember(ctx, fact, entity); } catch (e) { if (e instanceof OperationError) return e; throw e; }
  throw new Error(`remember for ${entity} was not refused`);
};
const put = (ctx: OperationContext, ...[slug, title, type]: Page) =>
  call({ ...ctx, remote: false }, 'put_page', { slug, content: `---\ntype: ${type}\ntitle: ${JSON.stringify(title)}\n---\n\nNotes.\n` });
const recalls = async (ctx: OperationContext, entity: string, text: string) => JSON.stringify(await call(ctx, 'recall', { entity })).includes(text);
const rows = (engine: BrainEngine, fact: string) => engine.executeRaw<{ entity_slug: string | null; source_markdown_slug: string | null }>(
  `SELECT entity_slug, source_markdown_slug FROM facts WHERE source_id='default' AND fact=$1 AND expired_at IS NULL`, [fact]);
const savedBefore = (engine: BrainEngine, fact: string, entity_slug: string) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () =>
  tx.insertFact({ fact, entity_slug, kind: 'fact', visibility: 'world', source: 'chat 2026-10-21' }, { source_id: 'default' }), TEST_WRITE_ATTRIBUTION));

test('the shared table of names and keys: each key is what the name saves under, a legal slug and its own key', () => {
  const { keys } = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/entity-name-keys.json'), 'utf8')) as { keys: Array<{ name: string; key: string | null; before?: string }> };
  expect(keys.length).toBeGreaterThan(20);
  for (const { name, key, before } of keys) {
    expect({ name, key: nameKey(name), before: oldKey(key) }).toEqual({ name, key, before: before ?? null });
    if (before) expect({ name, before: fallbackSlugify(name) ?? nameKey(name) }).toEqual({ name, before: name === key ? fallbackSlugify(name)! : before });
    if (key === null) continue;
    expect(isOpPageSlug(key)).toBe(true);
    if (!key.includes('/')) expect(nameKey(key)).toBe(key);
  }
});

test('names are compared with their signs, whatever the letters around them are', () => {
  const same = (name: string, title: string) => sameEntityName(name, title, 'projects/other', true);
  for (const name of ['C++', 'C#', 'Example+ Tools', 'Example#\uFE0F\u20E3Tools', '\u00D8rn+ Tools', '\u0141\u00F3d\u017A#', '\u00C6gir+', 'Caf\u00E9+']) {
    expect({ name, title: same(name, name), key: same(nameKey(name)!, name) }).toEqual({ name, title: true, key: true });
  }
  expect(same('C\uFF0B\uFF0B', 'C++')).toBe(true);
  expect(same('Cafe\u0301+', 'Caf\u00E9+')).toBe(true);
  for (const [name, title] of [['Example+ Tools', 'Exampleplus Tools'], ['Example#\uFE0F\u20E3Tools', 'Example Tools'], ['C++', 'Cplusplus'], ['C#', 'Csharp'], ['C++', 'C+'], ['C++', 'C Plus Plus'], ['\u00D8rn+ Tools', '\u00D8rn Tools']]) {
    expect({ name, title, same: same(name!, title!) || same(title!, name!) }).toEqual({ name, title, same: false });
  }
});

for (const backend of testBackends()) for (const strict of [true, false]) describe(`[${backend}, ${strict ? 'pages canonical in Git' : 'database'}] a fact stays with its name (GST-7207)`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (run: (b: ManagedBrain & { remote: OperationContext; upkeep: () => Promise<Awaited<ReturnType<typeof runExtractFacts>>> }) => Promise<void>) => managedBrain(async b => {
    if (strict) await b.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    await run({ ...b, remote: { ...b.ctx, remote: true }, upkeep: async () => {
      await settleManagedGitEffects(b.engine);
      const result = await runExtractFacts(b.engine, { sourceId: 'default' });
      await settleManagedGitEffects(b.engine);
      return result;
    } });
  }, { databaseUrl, setup: gitRepo });

  test('a page that comes later never takes a fact its name did not mean', () => brain(async ({ engine, ctx, remote, root, upkeep }) => {
    const cases: Array<[name: string, key: string, page: Page]> = [
      ['dana-example.md', 'dana-example.md', DANA], ['guide.md', 'guide.md', MEETING], ['C++', 'c--plus--plus', C], ['C#', 'c--sharp', C],
    ];
    for (const [name, key] of cases) expect(await remember(ctx, `Marker for ${name} was noted.`, name)).toMatchObject({ status: 'inserted', entity_slug: key });
    for (const page of [DANA, MEETING, C]) await put(ctx, ...page);
    await upkeep();
    for (const [name, key, [slug]] of cases) {
      const fact = `Marker for ${name} was noted.`;
      expect(await rows(engine, fact)).toMatchObject([{ entity_slug: key }]);
      for (const reader of [ctx, remote]) {
        expect({ name, onPage: await recalls(reader, slug, fact) }).toEqual({ name, onPage: false });
        expect({ name, byName: await recalls(reader, name, fact) }).toEqual({ name, byName: true });
      }
      expect(inHead(root, slug, fact)).toBe(false);
    }
  }), 300_000);

  test('a page that is there first takes only a fact its name means', () => brain(async ({ engine, ctx, remote }) => {
    for (const page of [DANA, MEETING, C]) await put(ctx, ...page);
    await put(ctx, 'launch-plan', 'Launch plan', 'note');
    for (const caller of [ctx, remote]) {
      const who = caller.remote ? 'remote' : 'local';
      expect(await remember(caller, `C++ builds got faster, says ${who}.`, 'C++')).toMatchObject({ entity_slug: 'c--plus--plus' });
      expect(await remember(caller, `C# builds got faster, says ${who}.`, 'C#')).toMatchObject({ entity_slug: 'c--sharp' });
      expect(await remember(caller, `guide.md has a new chapter, says ${who}.`, 'guide.md')).toMatchObject({ entity_slug: 'guide.md' });
      expect(await recalls(caller, 'projects/c', 'builds got faster')).toBe(false);
      expect(await recalls(caller, 'C++', `C++ builds got faster, says ${who}.`)).toBe(true);
      expect(await remember(caller, `The launch plan is approved, says ${who}.`, 'launch plan')).toMatchObject({ entity_slug: 'launch-plan' });
      expect(await remember(caller, `Dana Example sees patients, says ${who}.`, 'Dana Example MD')).toMatchObject({ entity_slug: 'people/dana-example-md' });
      const shared = await refusal(caller, `The guide is short, says ${who}.`, 'guide md');
      expect(shared).toMatchObject({ reason: 'entity_not_entity', detail: 'candidates: guide-md' });
      expect(shared.suggestion).toContain('entity: "/guide-md"');
      expect(await rows(engine, `The guide is short, says ${who}.`)).toEqual([]);
      expect(await remember(caller, `The guide is short, says ${who}.`, '/guide-md')).toMatchObject({ entity_slug: 'guide-md' });
    }
  }), 300_000);

  test('a page whose title or alias carries the sign is the one the name means', () => brain(async ({ ctx }) => {
    await put(ctx, ...C);
    await put(ctx, 'projects/cpp', 'C++', 'project');
    await call(ctx, 'put_page', { slug: 'projects/dotnet', content: '---\ntype: project\ntitle: Dotnet\naliases: ["C#"]\n---\n\nNotes.\n' });
    expect(await remember(ctx, 'C++ ships modules.', 'C++')).toMatchObject({ entity_slug: 'projects/cpp' });
    expect(await remember(ctx, 'C# ships records.', 'C#')).toMatchObject({ entity_slug: 'projects/dotnet' });
    expect(await remember(ctx, 'C ships headers.', 'C')).toMatchObject({ entity_slug: 'projects/c' });
    // A `+` inside a word reads as `&`, in a name and in a title.
    await put(ctx, 'companies/sw-example', 'Stone & Wood', 'company');
    await put(ctx, 'teams/rnd-lab', 'R&D Lab', 'team');
    await put(ctx, 'companies/birch-example', 'Birch+Reed', 'company');
    expect(await remember(ctx, 'It opened.', 'Stone+Wood')).toMatchObject({ entity_slug: 'companies/sw-example' });
    expect(await remember(ctx, 'It moved.', 'R+D Lab')).toMatchObject({ entity_slug: 'teams/rnd-lab' });
    expect(await remember(ctx, 'It grew.', 'Birch & Reed')).toMatchObject({ entity_slug: 'companies/birch-example' });
    await put(ctx, 'concepts/cpp-language', 'C++', 'concept');
    const two = await refusal(ctx, 'C++ is typed.', 'C++');
    expect(two).toMatchObject({ reason: 'entity_ambiguous', detail: 'candidates: concepts/cpp-language, projects/cpp' });
    expect(two.suggestion).toContain('entity: "concepts/cpp-language"');
  }), 300_000);

  test('a file name two pages fit is refused with both, and an automatic save keeps the fact without choosing', () => brain(async ({ engine, ctx, remote, upkeep }) => {
    for (const [name, title] of [['東京-example', '東京 Example'], ['chloë-example', 'Chloë Example'], ['alice-example', 'Alice Example']]) {
      await put(ctx, `people/${name}`, title, 'person');
      await put(ctx, `companies/${name}`, title, 'company');
      for (const caller of [ctx, remote]) {
        const refused = await refusal(caller, `${name} moved.`, `${name}.md`);
        expect(refused).toMatchObject({ reason: 'entity_ambiguous', detail: `candidates: companies/${name}, people/${name}` });
        expect(refused.message).toContain('matches more than one page');
        expect(refused.suggestion).toContain(`entity: "companies/${name}"`);
      }
      expect(await resolveEntityForSave(engine, 'default', `${name}.md`)).toEqual({ slug: nameKey(`${name}.md`)!, source: 'fallback_slugify' });
      const fact = `${name} was seen by the connector.`;
      await settleManagedGitEffects(engine);
      await writeSingleFact(engine, 'default', { fact, entity: `${name}.md`, provenance: 'connector 2026-12-01', visibility: 'world', remote: false });
      const [saved, ...more] = await rows(engine, fact);
      expect(more).toEqual([]);
      expect([nameKey(`${name}.md`), null]).toContain(saved!.entity_slug);
    }
    const { warnings } = await upkeep();
    for (const name of ['東京-example', 'chloë-example', 'alice-example']) {
      expect((await rows(engine, `${name} was seen by the connector.`)).length).toBe(1);
      for (const dir of ['people', 'companies']) expect(await recalls(ctx, `${dir}/${name}`, 'seen by the connector')).toBe(false);
      if (strict && name !== 'chloë-example') expect(warnings.join('\n')).toContain(`entity_ambiguous: candidates companies/${name}, people/${name}`);
    }
  }), 300_000);

  test('an extractor\'s name keeps its key, and one an unrelated page sits at saves the fact with no entity', () => brain(async ({ engine, ctx }) => {
    await put(ctx, ...MEETING);
    await put(ctx, ...C);
    const facts = ['CLAUDE.md', 'dana-example.md', 'C++', 'guide md', 'Dana Example'].map(entity_slug => ({ fact: `About ${entity_slug}`, entity_slug })) as any[];
    await resolveExtractedEntitiesForSave(engine, 'default', facts, undefined, new Map());
    expect(facts.map(f => f.entity_slug)).toEqual(['claude.md', 'dana-example.md', 'c--plus--plus', null, 'dana-example']);
  }), 300_000);

  test('a fact about a page\'s own file is found by the file name and on the page once it exists; a one-word file name stays put', () => brain(async ({ engine, ctx, upkeep }) => {
    for (const name of ['東京-example.md', 'chloë-example.md', 'erin-example.md', 'CLAUDE.md']) await remember(ctx, `${name} has a draft.`, name);
    await put(ctx, 'people/東京-example', '東京 Example', 'person');
    await put(ctx, 'people/chloë-example', 'Chloë Example', 'person');
    await put(ctx, 'people/erin-example', 'Erin Example', 'person');
    await put(ctx, 'people/claude', 'Claude', 'person');
    await put(ctx, 'claude', 'Claude', 'note');
    await put(ctx, 'teams/chloe-example', 'Chloe Example', 'team');
    await upkeep();
    expect(await recalls(ctx, 'teams/chloe-example', 'chloë-example.md has a draft.')).toBe(false);
    for (const name of ['東京-example', 'chloë-example', 'erin-example']) {
      expect({ name, page: await recalls(ctx, `people/${name}`, `${name}.md has a draft.`) }).toEqual({ name, page: name !== 'chloë-example' });
      expect({ name, file: await recalls(ctx, `${name}.md`, `${name}.md has a draft.`) }).toEqual({ name, file: true });
      if (strict && name !== 'chloë-example') expect(await rows(engine, `${name}.md has a draft.`)).toMatchObject([{ entity_slug: `people/${name}` }]);
    }
    expect(await rows(engine, 'CLAUDE.md has a draft.')).toMatchObject([{ entity_slug: 'claude.md' }]);
    expect(await recalls(ctx, 'CLAUDE.md', 'CLAUDE.md has a draft.')).toBe(true);
    for (const page of ['claude', 'people/claude']) expect(await recalls(ctx, page, 'CLAUDE.md has a draft.')).toBe(false);
  }), 300_000);

  test('a fact saved under an old key is still found by the name it was saved with', () => brain(async ({ engine, ctx, remote }) => {
    await savedBefore(engine, 'The old budget draft is late.', 'budget-plan-md');
    await savedBefore(engine, 'The old agent rules are long.', 'claude-md');
    await savedBefore(engine, 'The old compiler is slow.', 'c');
    await remember(ctx, 'The new compiler is fast.', 'C++');
    const found = async () => {
      for (const reader of [ctx, remote]) {
        expect(await recalls(reader, 'budget-plan.md', 'The old budget draft is late.')).toBe(true);
        expect(await recalls(reader, 'CLAUDE.md', 'The old agent rules are long.')).toBe(true);
        for (const name of ['C++', 'C#', 'C']) expect(await recalls(reader, name, 'The old compiler is slow.')).toBe(true);
        expect(await recalls(reader, 'C++', 'The new compiler is fast.')).toBe(true);
        for (const name of ['C#', 'C']) expect(await recalls(reader, name, 'The new compiler is fast.')).toBe(false);
        expect(JSON.stringify(await call(reader, 'recall', { entity: 'C++', question: 'Which compiler is it?' }))).toContain('The new compiler is fast.');
      }
    };
    await found();
    for (const reader of [ctx, remote]) {
      expect(JSON.stringify(await call(reader, 'recall', { entity: 'C++', question: 'Which compiler is it?' }))).toContain('The old compiler is slow.');
    }
    await put(ctx, ...C);
    await found();
    expect(await recalls(ctx, 'projects/c', 'The old compiler is slow.')).toBe(true);
    await remember(ctx, 'The travel notes need a map.', 'travel-notes.md');
    const scope = { sourceIds: ['default'], worldOnly: false, excludePrivate: false } as unknown as Parameters<typeof matchUnbackedKey>[2];
    expect(await matchUnbackedKey(engine, 'What is missing in travel-notes.md?', scope)).toEqual({ source_id: 'default', entity_slug: 'travel-notes.md' });
  }), 300_000);

  test('a fact under a new key is hidden with its page, and a page the caller cannot read never answers for it', () => brain(async ({ ctx, remote, upkeep }) => {
        const cases: Array<[name: string, slug: string, title: string]> = [
      ['Example+', 'companies/example', 'Example+'], ['shadow-squad.md', 'teams/shadow-squad', 'Shadow Squad'], ['CLAUDE.md', 'projects/claude-md', 'CLAUDE.md'],
      ['CLAUDE.local.md', 'projects/claude-local-md', 'CLAUDE.local.md'], ['release-1.2.md', 'projects/release-1-2-md', 'release-1.2.md'], ['chloë-notes.md', 'projects/chloe-notes-md', 'chloë-notes.md'],
      ['東京+Muster', 'companies/東京muster', '東京+Muster'], ['Кино+Театр', 'companies/кинотеатр', 'Кино+Театр'], ['моя_фирма+', 'companies/моя_фирма', 'моя_фирма+'],
    ];
    const bob = { identity: ['member:bob-example'], applyRemoteReadPolicy: true, hidePrivate: true, privateReadableSources: [], restricted: true } as unknown as CallerAccess;
    for (const [name] of cases) await remember(ctx, `Secret budget of ${name}.`, name);
    await remember(ctx, 'Example Plus opened a shop.', 'Example Plus');
    await remember(ctx, 'NOTES.md lists the open work.', 'NOTES.md');
    await call(ctx, 'put_page', { slug: 'people/notes', content: '---\ntype: person\ntitle: Notes\nvisibility: private\n---\n\nNotes.\n' });
    const adopted = [['C++', 'projects/cpp', 'C++'], ['chloë-example.md', 'people/chloë-example', 'Chloë Example']] as const;
    for (const [name] of adopted) await remember(ctx, `Draft of ${name}.`, name);
    for (const [name] of cases) expect(await recalls(remote, name, `Secret budget of ${name}.`)).toBe(true);
    for (const [, slug, title] of cases) {
      await call(ctx, 'put_page', { slug, content: `---\ntype: ${slug.startsWith('teams') ? 'team' : slug.startsWith('projects') ? 'project' : 'company'}\ntitle: ${JSON.stringify(title)}\n${slug.startsWith('companies') ? 'readable_by: [alice-example]' : 'visibility: private'}\n---\n\nNotes.\n` });
    }
    // A private page the name reaches by its title or by an accent never answers for the fact either.
    for (const [name, slug, title] of adopted) {
      await call(ctx, 'put_page', { slug, content: `---\ntype: ${slug.startsWith('people') ? 'person' : 'project'}\ntitle: ${JSON.stringify(title)}\nvisibility: private\n---\n\nNotes.\n` });
      expect({ name, local: await recalls(ctx, name, `Draft of ${name}.`) }).toEqual({ name, local: true });
      expect({ slug, remote: await recalls(remote, slug, `Draft of ${name}.`) }).toEqual({ slug, remote: false });
    }
    for (const when of ['before upkeep', 'after upkeep']) {
      for (const [name, slug] of cases) {
        const fact = `Secret budget of ${name}.`;
        for (const params of [{ limit: 100 }, { entity: name }, { entity: slug }]) {
          expect({ when, name, params, remote: JSON.stringify(await call(remote, 'recall', params)).includes(fact) }).toEqual({ when, name, params, remote: false });
        }
        for (const params of [{ limit: 100 }, { entity: name }]) {
          expect({ when, name, params, member: JSON.stringify(await withCallerAccess(bob, () => call(remote, 'recall', params))).includes(fact) }).toEqual({ when, name, params, member: false });
        }
        expect({ when, name, owner: await recalls(ctx, name, fact) }).toEqual({ when, name, owner: true });
      }
      expect(await recalls(remote, 'Example Plus', 'Example Plus opened a shop.')).toBe(true);
      expect(await recalls(remote, 'NOTES.md', 'NOTES.md lists the open work.')).toBe(true);
      await upkeep();
    }
  }), 300_000);

  test('an automatic save keeps to the name through publication', () => brain(async ({ engine, ctx, root, upkeep }) => {
    await put(ctx, 'claude', 'Claude', 'note');
    await put(ctx, ...C);
    await settleManagedGitEffects(engine);
    for (const name of ['CLAUDE.md', 'C++']) {
      const fact = `${name} was read by the connector.`;
      expect(await writeSingleFact(engine, 'default', { fact, entity: name, provenance: 'connector 2026-12-01', visibility: 'world', remote: false })).toMatchObject({ status: 'inserted', entity_slug: nameKey(name) });
      await settleManagedGitEffects(engine);
    }
    await upkeep();
    for (const [name, slug] of [['CLAUDE.md', 'claude'], ['C++', 'projects/c']]) {
      const fact = `${name} was read by the connector.`;
      expect(await rows(engine, fact)).toMatchObject([{ entity_slug: nameKey(name!) }]);
      expect(inHead(root, slug!, fact)).toBe(false);
      expect(await recalls(ctx, slug!, fact)).toBe(false);
      expect(await recalls(ctx, name!, fact)).toBe(true);
    }
  }), 300_000);

  test('two pages in any entity folders are both named, and a held fact moves to neither', () => brain(async ({ engine, ctx, remote, upkeep }) => {
    await remember(ctx, 'alex-example.md is a draft.', 'alex-example.md');
    await put(ctx, 'people/alex-example', 'Alex Example', 'person');
    await put(ctx, 'teams/alex-example', 'Alex Example', 'team');
    expect(await heldFactTarget(engine, 'default', 'alex-example.md')).toEqual({ ambiguous: ['people/alex-example', 'teams/alex-example'] });
    for (const caller of [ctx, remote]) expect(await refusal(caller, 'It is long.', 'alex-example.md')).toMatchObject({ reason: 'entity_ambiguous', detail: 'candidates: people/alex-example, teams/alex-example' });
    expect(await resolveEntityForSave(engine, 'default', 'alex-example.md')).toEqual({ slug: 'alex-example.md', source: 'fallback_slugify' });
    await upkeep();
    expect(await rows(engine, 'alex-example.md is a draft.')).toMatchObject([{ entity_slug: 'alex-example.md' }]);
    for (const page of ['people/alex-example', 'teams/alex-example']) expect(await recalls(ctx, page, 'is a draft')).toBe(false);
  }), 300_000);

  test('a name with signs finds what was just saved for it, and counts its signs', () => brain(async ({ engine, ctx, remote, upkeep }) => {
    await remember(ctx, 'The first C++ draft is out.', 'C++');
    await put(ctx, 'projects/c-plus', 'C Plus', 'project');
    await put(ctx, 'projects/c-plus-plus', 'C Plus Plus', 'project');
    await upkeep();
    for (const slug of ['projects/c-plus', 'projects/c-plus-plus']) expect({ slug, on: await recalls(ctx, slug, 'The first C++ draft is out.') }).toEqual({ slug, on: false });
    expect(await rows(engine, 'The first C++ draft is out.')).toMatchObject([{ entity_slug: 'c--plus--plus' }]);
    await put(ctx, ...C);
    await put(ctx, 'projects/cpp', 'C++', 'project');
    expect(await remember(ctx, 'C++ has a new release.', 'C++')).toMatchObject({ entity_slug: 'projects/cpp' });
    await upkeep();
    for (const reader of [ctx, remote]) {
      for (const fact of ['C++ has a new release.', 'The first C++ draft is out.']) {
        expect({ fact, plain: await recalls(reader, 'C++', fact) }).toEqual({ fact, plain: true });
        expect({ fact, page: await recalls(reader, 'projects/cpp', fact) }).toEqual({ fact, page: true });
        expect({ fact, onC: await recalls(reader, 'projects/c', fact) }).toEqual({ fact, onC: false });
      }
      expect(JSON.stringify(await call(reader, 'recall', { entity: 'C++', question: 'Is there a new release?' }))).toContain('C++ has a new release.');
    }
    // A reference with a folder is an address: `concepts/c++` is the page put_page keeps at `concepts/c`.
    await put(ctx, 'concepts/c', 'C++', 'concept');
    expect(await remember(ctx, 'The C++ concept is taught.', 'concepts/c++')).toMatchObject({ entity_slug: 'concepts/c' });
    // A page from before #7305 whose own slug holds two hyphens is still the one its slug names.
    await savedBefore(engine, 'The old page has a fact.', 'legacy--plus');
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, frontmatter) VALUES ('legacy--plus','default','concept','Benchmark','','','{}'), ('projects/legacy--plus','default','project','Benchmark run','','','{}')`), TEST_WRITE_ATTRIBUTION));
    await put(ctx, 'projects/legacy', 'Legacy+', 'project');
    expect(await resolveEntityForSave(engine, 'default', 'legacy--plus')).toMatchObject({ slug: 'legacy--plus', source: 'exact_page' });
    expect(await resolveEntityForSave(engine, 'default', 'projects/legacy--plus')).toMatchObject({ slug: 'projects/legacy--plus', source: 'exact_page' });
  }), 300_000);

  test('a page that spells a sign out in letters is not the one a signed name means', () => brain(async ({ engine, ctx, remote, upkeep }) => {
    const cases: Array<[name: string, slug: string, title: string]> = [['Example+ Tools', 'projects/exampleplus-tools', 'Exampleplus Tools'], ['Muster# Kit', 'projects/mustersharp-kit', 'Mustersharp Kit']];
    for (const [name] of cases) await remember(ctx, `${name} had a first draft.`, name);
    for (const [, slug, title] of cases) await put(ctx, slug, title, 'project');
    await upkeep();
    for (const [name, slug, title] of cases) {
      for (const [who, caller] of [['local', ctx], ['remote', remote]] as const) expect(await remember(caller, `${name} was shown (${who}).`, name)).toMatchObject({ entity_slug: nameKey(name) });
      const connector = `${name} was read by the connector.`;
      expect(await writeSingleFact(engine, 'default', { fact: connector, entity: name, provenance: 'connector 2026-12-01', visibility: 'world', remote: false })).toMatchObject({ entity_slug: nameKey(name) });
      for (const fact of [`${name} had a first draft.`, `${name} was shown (local).`, connector]) {
        expect({ fact, on: await recalls(ctx, slug, fact) }).toEqual({ fact, on: false });
        expect({ fact, by: await recalls(ctx, name, fact) }).toEqual({ fact, by: true });
      }
      expect(await remember(ctx, `${title} has a page.`, title)).toMatchObject({ entity_slug: slug });
    }
  }), 300_000);

  test('a claim forgotten under an old key stays forgotten, and an old fact can be replaced by its name', () => brain(async ({ engine, ctx }) => {
    for (const [name, key] of [['CLAUDE.md', 'claude-md'], ['C++', 'c']] as const) {
      const [forgotten, replaced] = [`${name} was slow in May.`, `${name} has 200 lines.`];
      await savedBefore(engine, forgotten, key);
      await savedBefore(engine, replaced, key);
      const id = async (fact: string) => String((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [fact]))[0]!.id);
      await call(ctx, 'forget', { id: await id(forgotten), reason: 'wrong' });
      await expect(remember(ctx, forgotten, name)).rejects.toThrow('fact_withdrawn');
      await expect(writeSingleFact(engine, 'default', { fact: forgotten, entity: name, provenance: 'connector 2026-12-01', visibility: 'world', remote: false })).rejects.toThrow('fact_withdrawn');
      expect(await rows(engine, forgotten)).toEqual([]);
      const next = `${name} has 300 lines.`;
      expect(await call(ctx, 'remember', { fact: next, entity: name, provenance: 'chat 2026-12-01', replaces: await id(replaced) })).toMatchObject({ status: 'superseded' });
      expect(await rows(engine, replaced)).toEqual([]);
      expect(await recalls(ctx, name, next)).toBe(true);
    }
  }), 300_000);

  test('a folder or page rule covers a fact whatever its name is written like', () => brain(async ({ engine, ctx, remote }) => {
    await engine.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default') ON CONFLICT DO NOTHING`);
    await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES ('default','r1','projects/c/',ARRAY['member:alice-example'],1),
      ('default','r2','companies/example',ARRAY['member:alice-example'],1), ('default','r3','d',ARRAY['member:alice-example'],1)`);
    for (const entity of ['projects/c++/roadmap', 'projects/c#/plan', 'companies/example+', 'D++']) {
      const fact = `A rule covers ${entity}.`;
      let saved = true;
      try { await remember(ctx, fact, entity); } catch (e) { if (!(e instanceof OperationError)) throw e; saved = false; }
      expect({ entity, saved }).toEqual({ entity, saved: !strict || entity.startsWith('projects/') });
      if (strict) expect({ entity, remote: JSON.stringify(await call(remote, 'recall', { limit: 100 })).includes(fact) }).toEqual({ entity, remote: false });
    }
  }), 300_000);

  test('a page rule that comes later takes a held fact along, and a refusal names the page that can keep it', () => brain(async ({ engine, ctx, remote, root }) => {
    if (!strict) return;
    const held: Array<[name: string, page: string]> = [['D++', 'd'], ['guide.md', 'guide-md'], ['plain-e', 'plain-e']];
    const text = (name: string) => `${name} payroll is 777K.`;
    for (const [name] of held) expect(await remember(ctx, text(name), name)).toMatchObject({ status: 'inserted' });
    await settleManagedGitEffects(engine);
    expect(await moveRuledSharedHeld(engine, 'default')).toBeNull();
    await engine.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default') ON CONFLICT DO NOTHING`);
    await engine.executeRaw(`INSERT INTO access_members (id) VALUES ('alice-example') ON CONFLICT DO NOTHING`);
    const preview = async (page: string) => {
      const lines: string[] = [];
      const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
      try { await runAccessRules(engine, 'rule', ['add', '--slug', page, '--readers', 'alice-example', '--allow-without-owner', '--json'], true); } finally { spy.mockRestore(); }
      return lines.join('\n');
    };
    for (const [name, page] of held) {
      expect({ name, preview: await preview(page) }).toMatchObject({ name, preview: expect.stringMatching(new RegExp(`"to": ?"${page}"`)) });
      await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES ('default',$1,$2,ARRAY['member:alice-example'],1)`, [`r-${page}`, page]);
      const again = await refusal(ctx, `${text(name)} Again.`, name);
      expect({ name, refused: again.message, asks: JSON.stringify(again.fix).includes(`"${page}"`) }).toMatchObject({ name, refused: expect.stringContaining('git-canonical'), asks: true });
      expect({ name, moved: await moveRuledSharedHeld(engine, 'default') }).toMatchObject({ name, moved: { moved: 1, unmovable: [] } });
      await settleManagedGitEffects(engine);
      expect(await rows(engine, text(name))).toEqual([{ entity_slug: page, source_markdown_slug: page }]);
      expect({ name, shared: inHead(root, 'memory/unattributed', text(name)), own: inHead(root, page, text(name)) }).toEqual({ name, shared: false, own: true });
      for (const [op, params] of [['search', { query: '777K' }], ['query', { query: '777K' }], ['get_page', { slug: 'memory/unattributed' }], ['recall', { limit: 100 }]] as const) {
        expect({ name, op, remote: JSON.stringify(await call(remote, op, params)).includes(text(name)) }).toEqual({ name, op, remote: false });
      }
      expect({ name, owner: await recalls(ctx, name, text(name)) }).toEqual({ name, owner: true });
      const existing = await refusal(ctx, `${text(name)} Once more.`, name).catch(() => null);
      expect({ name, says: existing === null || existing.message.includes(page) && `${existing.suggestion}`.includes(`"/${page}"`) && !existing.message.includes('has no page') }).toEqual({ name, says: true });
    }
    await remember(ctx, text('team-notes.md'), 'team-notes.md');
    await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES ('default','r-file','team-notes.md',ARRAY['member:alice-example'],1)`);
    expect(await moveRuledSharedHeld(engine, 'default')).toMatchObject({ moved: 0, unmovable: [{ slug: 'team-notes.md', reason: expect.stringContaining('put the rule on team-notes-md') }] });
    expect((await refusal(ctx, `${text('team-notes.md')} Again.`, 'team-notes.md')).suggestion).toContain('put it on team-notes-md');
    expect((await refusal(remote, `${text('team-notes.md')} Again.`, 'team-notes.md')).suggestion).not.toContain('rule');
    await engine.executeRaw(`UPDATE access_rules SET prefix='team-notes-md' WHERE rule_id='r-file'`);
    expect(await moveRuledSharedHeld(engine, 'default')).toMatchObject({ moved: 1, unmovable: [] });
  }), 300_000);

  test('a fact saved before for a name with signs stays under the page rule that hides it, also when the name has a page', () => brain(async ({ engine, ctx, remote, upkeep }) => {
    if (!strict) return;
    const fact = 'The payroll is 777K.';
    // `D++` used to be saved under `d`, the row a fact for "D" still writes.
    await remember(ctx, fact, 'D');
    await engine.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default') ON CONFLICT DO NOTHING`);
    await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES ('default','r1','d',ARRAY['member:alice-example'],1)`);
    await put(ctx, 'projects/dpp', 'D++', 'project');
    for (let i = 0; i < 2; i++) { await moveRuledSharedHeld(engine, 'default'); await upkeep(); }
    expect(await rows(engine, fact)).toEqual([{ entity_slug: 'd', source_markdown_slug: 'd' }]);
    for (const [op, params] of [['search', { query: '777K' }], ['query', { query: '777K' }], ['get_page', { slug: 'projects/dpp' }], ['recall', { limit: 100 }], ['recall', { entity: 'D++' }], ['recall', { entity: 'projects/dpp' }]] as const) {
      expect({ op, params, remote: JSON.stringify(await call(remote, op, params)).includes(fact) }).toEqual({ op, params, remote: false });
    }
    expect(await recalls(ctx, 'D++', fact)).toBe(true);

    const twins = 'Guide MD costs 888K.';
    await remember(ctx, twins, 'Guide MD');
    await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES ('default','r2','guide-md',ARRAY['member:alice-example'],1)`);
    await put(ctx, 'projects/first-guide', 'Guide MD', 'project');
    await put(ctx, 'projects/second-guide', 'Guide MD+', 'project');
    for (const writeThrough of ['true', 'false', 'true']) {
      await engine.setConfig('sync.write_through', writeThrough);
      expect({ writeThrough, moved: await moveRuledSharedHeld(engine, 'default') }).toMatchObject({ writeThrough, moved: { moved: 0, unmovable: [{ reason: expect.stringContaining('projects/first-guide, projects/second-guide') }] } });
    }
    await upkeep();
    expect(await rows(engine, twins)).toEqual([{ entity_slug: 'guide-md', source_markdown_slug: 'memory/unattributed' }]);
    for (const params of [{ limit: 100 }, { entity: 'Guide MD' }, { entity: 'projects/first-guide' }]) {
      expect({ params, remote: JSON.stringify(await call(remote, 'recall', params)).includes(twins) }).toEqual({ params, remote: false });
    }
  }), 300_000);

  test('a claim forgotten under an old key stays forgotten on a member\'s own page', () => brain(async ({ engine, ctx, remote }) => {
    await engine.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ('owner-example', 'Owner Example') ON CONFLICT DO NOTHING`);
    await engine.setConfig(OWNER_MEMBER_KEY, 'owner-example');
    await engine.setConfig(STDIO_MEMBER_KEY, 'owner-example');
    const owner = { actor: null, identity: ['member:owner-example'], audience: null, audienceIdentities: [], satisfiedRuleIds: [], folderCoverage: [], privateReadableSources: ['default'], privateFactSources: [],
      hidePrivate: true, owner: true, lineage: true, ownerReadsRestricted: true, audienceKindMembers: [], labelledOnly: false, restricted: true, remotePolicy: null } as unknown as CallerAccess;
    for (const [name, page] of [['C++', 'c'], ['F#', 'f']] as const) {
      await put(ctx, page, page.toUpperCase(), 'project');
      const forgotten = `${name} rotates its key monthly.`;
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () =>
        tx.insertFact({ fact: forgotten, entity_slug: page, kind: 'fact', visibility: 'private', source: 'chat 2026-10-21' }, { source_id: 'default' }), TEST_WRITE_ATTRIBUTION));
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [forgotten]);
      await call(ctx, 'forget', { id: String(id), reason: 'wrong' });
      const save = (fact: string, entity: string) => withCallerAccess(owner, () => call(remote, 'remember', { fact, entity, visibility: 'private', provenance: 'chat 2026-12-01', infer_entity: false }));
      for (const entity of [`/${page}`, name]) await expect(save(forgotten, entity)).rejects.toThrow('fact_withdrawn');
      expect(await rows(engine, forgotten)).toEqual([]);
      expect(await save(`${name} rotates its key weekly.`, name)).toMatchObject({ status: 'inserted' });
    }
  }), 300_000);

  test('a file name written with ./ in front is saved like the file name', () => brain(async ({ engine, ctx, upkeep }) => {
    await put(ctx, 'people/alex-example', 'Alex Example', 'person');
    await put(ctx, 'teams/alex-example', 'Alex Example', 'team');
    await put(ctx, 'guide-md', 'Planning call', 'meeting');
    for (const [name, key] of [['./alex-example.md', 'alex-example.md'], ['./CLAUDE.md', 'claude.md'], ['/dana-example.mdx', 'dana-example.mdx']] as const) {
      const fact = `${name} lists the shifts.`;
      const extracted = [{ fact, entity_slug: name }] as unknown as Parameters<typeof resolveExtractedEntitiesForSave>[2];
      await resolveExtractedEntitiesForSave(engine, 'default', extracted, undefined, new Map());
      expect({ name, extracted: extracted[0]!.entity_slug }).toEqual({ name, extracted: key });
      expect(await writeSingleFact(engine, 'default', { fact, entity: name, provenance: 'connector 2026-12-01', visibility: 'world', remote: false })).toMatchObject({ entity_slug: key });
    }
    await put(ctx, 'people/alex-example-md', 'Alex Example, MD', 'person');
    await upkeep();
    expect(await rows(engine, './alex-example.md lists the shifts.')).toMatchObject([{ entity_slug: 'alex-example.md' }]);
    for (const by of ['./alex-example.md', 'alex-example.md']) expect({ by, found: await recalls(ctx, by, './alex-example.md lists') }).toEqual({ by, found: true });
    expect(await recalls(ctx, 'people/alex-example-md', './alex-example.md lists')).toBe(false);
    for (const name of ['./guide.md', './my_notes.md']) {
      if (name === './my_notes.md') await put(ctx, 'my-notes-md', 'Weekly call', 'meeting');
      expect({ name, on: (await resolveEntityForSave(engine, 'default', name))?.slug ?? null }).toEqual({ name, on: (await resolveEntityForSave(engine, 'default', name.slice(2)))?.slug ?? null });
    }
    expect(await resolveEntityForSave(engine, 'default', './my_notes.md')).toBeNull();
    expect(await remember(ctx, 'The call is on Monday.', '/guide-md')).toMatchObject({ entity_slug: 'guide-md' });
  }), 300_000);
});
