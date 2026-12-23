/**
 * #13278: a markdown file name that no page of the brain carries (`CLAUDE.md`, `AGENTS.md`, `README.md`) names that file,
 * not the word in front of `.md`. Its facts keep the key they were saved under, and no read or write lands on a person,
 * company or project that only shares the word. A page's own file name still names the page (#12452).
 * PGLite, plus Postgres when DATABASE_URL is set. Synthetic names only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { entityReferenceCandidates, resolveEntitySlug, resolveEntitySlugWithSource, resolveStrictEntityReference } from '../src/core/entities/resolve.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

const sourceId = 'file-names-13278';

for (const backend of testBackends()) describe(`an entity named by a markdown file name (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const context = (remote = false): OperationContext => ({ engine, remote, sourceId, config: { engine: engine.kind }, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext);
  const write = (run: (tx: BrainEngine) => Promise<unknown>) =>
    engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => run(tx), TEST_WRITE_ATTRIBUTION));
  const page = (slug: string, title: string, type: string, frontmatter: Record<string, unknown> = {}) =>
    write(tx => tx.putPage(slug, { type, title, compiled_truth: `# ${title}`, frontmatter }, { sourceId }));
  const savedFact = (fact: string, entity_slug: string) => write(tx => tx.insertFact({ fact, entity_slug, kind: 'fact', visibility: 'world',
    source: 'chat 2026-10-21', valid_from: new Date('2026-10-21T00:00:00Z') }, { source_id: sourceId }));
  const recall = async (entity: string, remote = false, more: Record<string, unknown> = {}) =>
    ((await operationsByName.recall!.handler(context(remote), { entity, ...more })) as { facts: Array<{ fact: string }> }).facts
      .map(f => /```text\n([\s\S]*?)\n```/.exec(f.fact)?.[1] ?? f.fact).sort();
  const remember = async (fact: string, entity: string): Promise<{ entity_slug?: string; refused?: string }> => {
    try {
      return await operationsByName.remember!.handler(context(), { fact, entity, provenance: 'chat 2026-10-21', infer_entity: false }) as { entity_slug?: string };
    } catch (e) {
      if (e instanceof OperationError) return { refused: e.reason };
      throw e;
    }
  };
  const keysOf = async (fact: string) => (await engine.executeRaw<{ entity_slug: string | null }>(
    'SELECT entity_slug FROM facts WHERE source_id=$1 AND fact=$2', [sourceId, fact])).map(r => r.entity_slug);

  beforeAll(async () => {
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL! : undefined));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
    await registerLocalWriter(engine, 'cli'); await registerLocalWriter(engine, 'stdio');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await page('people/claude-example', 'Claude Example', 'person');
    await page('people/alice-example', 'Alice Example', 'person');
    await page('projects/agents-example', 'Agents Example', 'project');
    await page('companies/readme', 'Readme', 'company');
    await page('companies/changelog', 'Changelog', 'company');
    await savedFact('Claude Example moved to Lyon', 'people/claude-example');
    await savedFact('Alice Example keeps bees', 'people/alice-example');
    await savedFact('CLAUDE.md stays under 200 lines', 'claude-md');
    await savedFact('AGENTS.md lists the test commands', 'agents-md');
    await savedFact('README.md opens with the install steps', 'readme-md');
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await close();
    resetGateway();
  });

  test('recall by file name returns the facts saved about the file and none of a person, project or company', async () => {
    for (const remote of [false, true]) {
      expect(await recall('CLAUDE.md', remote)).toEqual(['CLAUDE.md stays under 200 lines']);
      expect(await recall('AGENTS.md', remote)).toEqual(['AGENTS.md lists the test commands']);
      expect(await recall('README.md', remote)).toEqual(['README.md opens with the install steps']);
    }
  });

  test('every resolver keeps the key of a file no page carries', async () => {
    for (const [name, key] of [['CLAUDE.md', 'claude-md'], ['./CLAUDE.md', 'claude-md'], ['AGENTS.md', 'agents-md'], ['README.md', 'readme-md'], ['CHANGELOG.mdx', 'changelog-mdx']] as const) {
      expect(await resolveEntitySlug(engine, sourceId, name)).toBe(key);
      expect(await resolveEntitySlugWithSource(engine, sourceId, name)).toEqual({ slug: key, source: 'fallback_slugify' });
      expect((await resolveStrictEntityReference(engine, sourceId, name, { sameName: true, wholeWordBasename: true })).slug).toBeNull();
    }
  });

  test('remember by file name never writes on the page of a person, project or company', async () => {
    for (const [name, wrong] of [['CLAUDE.md', 'people/claude-example'], ['AGENTS.md', 'projects/agents-example'], ['README.md', 'companies/readme'], ['CHANGELOG.md', 'companies/changelog']] as const) {
      const fact = `${name} is reviewed every quarter`;
      const saved = await remember(fact, name);
      expect(saved.entity_slug).not.toBe(wrong);
      expect(await keysOf(fact)).not.toContain(wrong);
    }
  });

  test('a page\'s own file name still names the page (#12452)', async () => {
    await page('launch-plan', 'Launch plan', 'note');
    await page('roadmap', 'Roadmap', 'note');
    await page('orgs/acme-example', 'Acme Example', 'organization');
    for (const name of ['people/alice-example.md', './people/alice-example.md', 'alice-example.md', 'alice-example.MDX']) {
      expect(await resolveEntitySlug(engine, sourceId, name)).toBe('people/alice-example');
      expect(await recall(name)).toContain('Alice Example keeps bees');
    }
    expect(await remember('Alice Example sails on weekends', 'alice-example.md')).toMatchObject({ entity_slug: 'people/alice-example' });
    expect(await resolveEntitySlug(engine, sourceId, 'people/dana-example.md')).toBe('people/dana-example');
    expect(await resolveEntitySlug(engine, sourceId, 'launch-plan.md')).toBe('launch-plan');
    expect(await resolveEntitySlug(engine, sourceId, 'roadmap.md')).toBe('roadmap');
    expect(await resolveEntitySlug(engine, sourceId, 'acme-example.md')).toBe('orgs/acme-example');
    expect(await entityReferenceCandidates(engine, sourceId, 'alice-example.md')).toEqual(['people/alice-example']);
  });

  test('a page named by the bare word does not hand the file name to a person either', async () => {
    await page('claude', 'Claude', 'note');
    expect(await resolveEntitySlug(engine, sourceId, 'claude.md')).toBe('claude');
    expect(await resolveEntitySlug(engine, sourceId, 'CLAUDE.md')).toBe('claude-md');
    expect(await recall('CLAUDE.md')).toEqual(['CLAUDE.md stays under 200 lines']);
  });

  test('a file name with letters beyond ASCII names its page, and with no page lands on nobody', async () => {
    await page('people/zoë-example', 'Zoë Example', 'person');
    await page('people/김-예시', '김 예시', 'person');
    await page('people/md-example', 'MD Example', 'person');
    await savedFact('Zoë Example plays chess', 'people/zoë-example');
    await savedFact('MD Example runs the clinic', 'people/md-example');
    for (const [name, slug] of [['zoë-example.md', 'people/zoë-example'], ['Zoë-Example.md', 'people/zoë-example'], ['김-예시.md', 'people/김-예시']] as const) {
      expect(await resolveEntitySlug(engine, sourceId, name)).toBe(slug);
      expect((await resolveEntitySlugWithSource(engine, sourceId, name))?.slug).toBe(slug);
      expect(await remember(`${name} was renamed`, name)).toMatchObject({ entity_slug: slug });
    }
    expect(await recall('zoë-example.md')).toContain('Zoë Example plays chess');
    expect((await resolveEntitySlugWithSource(engine, sourceId, '設計.md'))?.source).toBe('fallback_slugify');
    expect(await resolveEntitySlug(engine, sourceId, '設計.md')).not.toBe('people/md-example');
    expect(await recall('設計.md')).toEqual([]);
    expect((await remember('設計.md needs a diagram', '設計.md')).entity_slug).not.toBe('people/md-example');
  });

  test('a file name in two scripts names its own page, not the person who shares its Latin part', async () => {
    await page('people/김-min', '김 Min', 'person');
    await page('people/min-example', 'Min Example', 'person');
    await page('people/김-lee', '김 Lee', 'person');
    await page('people/lee', 'Lee', 'person');
    for (const [name, slug] of [['./김-min.md', 'people/김-min'], ['김-min.md', 'people/김-min'], ['김-lee.md', 'people/김-lee']] as const) {
      expect(await resolveEntitySlug(engine, sourceId, name)).toBe(slug);
      expect((await resolveStrictEntityReference(engine, sourceId, name, { sameName: true, wholeWordBasename: true })).slug).toBe(slug);
      expect(await remember(`${name} moved to the archive`, name)).toMatchObject({ entity_slug: slug });
    }
  });

  test('letters a file name would lose are never dropped to match another page', async () => {
    await page('companies/md', 'MD', 'company');
    await page('people/min-md', 'Min MD', 'person');
    await page('people/김-min', '김 Min', 'person');
    await page('projects/김-min', '김 Min', 'project');
    await savedFact('Acme Example ships in May', 'orgs/acme-example');
    for (const name of ['東京-acme-example.md', '김-min.md', './김-min.md', '設計.md', '김-md.md', '東京-alice-example.mdx']) {
      const found = await resolveEntitySlugWithSource(engine, sourceId, name);
      expect(found).toEqual({ slug: found!.slug, source: 'fallback_slugify' });
      expect(await resolveEntitySlug(engine, sourceId, name)).toBe(found!.slug);
      expect((await resolveStrictEntityReference(engine, sourceId, name, { sameName: true, wholeWordBasename: true })).slug).toBeNull();
      expect((await recall(name)).filter(f => !f.startsWith(`${name.replace(/^\.\//, '')} `))).toEqual([]);
      const fact = `${name} was printed`;
      expect(await remember(fact, name)).toMatchObject(name.endsWith('김-min.md') ? { refused: 'entity_ambiguous' } : { entity_slug: found!.slug });
      if (name.endsWith('김-min.md')) expect(await entityReferenceCandidates(engine, sourceId, name)).toEqual(['people/김-min', 'projects/김-min']);
      for (const key of await keysOf(fact)) expect(key).toBe(found!.slug);
    }
  });

  test('a file no page carries is not the person whose name ends in MD', async () => {
    await page('people/dana-example-md', 'Dana Example, MD', 'person');
    await savedFact('Dana Example, MD runs the clinic', 'people/dana-example-md');
    for (const name of ['dana-example.md', './dana-example.md', 'Dana-Example.md']) {
      expect(await resolveEntitySlugWithSource(engine, sourceId, name)).toEqual({ slug: 'dana-example-md', source: 'fallback_slugify' });
      expect(await resolveEntitySlug(engine, sourceId, name)).toBe('dana-example-md');
      expect((await resolveStrictEntityReference(engine, sourceId, name, { sameName: true, wholeWordBasename: true })).slug).toBeNull();
      expect((await remember(`${name} was printed`, name)).entity_slug).not.toBe('people/dana-example-md');
      expect(await keysOf(`${name} was printed`)).not.toContain('people/dana-example-md');
      expect(await recall(name)).not.toContain('Dana Example, MD runs the clinic');
    }
    expect(await remember('dana-example.md is a draft', 'dana-example.md')).toEqual({ refused: 'entity_no_page' });
    expect(await entityReferenceCandidates(engine, sourceId, 'dana-example.md')).toEqual(['people/dana-example-md']);
    expect(await resolveEntitySlug(engine, sourceId, 'Dana Example, MD')).toBe('people/dana-example-md');
  });

  test('a one-word file name is not the person whose page key is that word and md', async () => {
    await page('people/nadia-md', 'Nadia MD', 'person');
    await savedFact('Nadia MD opens at nine', 'people/nadia-md');
    for (const remote of [false, true]) expect(await recall('NADIA.md', remote)).toEqual([]);
    expect(await remember('NADIA.md is short', 'NADIA.md')).toEqual({ refused: 'entity_no_page' });
    expect(await keysOf('NADIA.md is short')).toEqual([]);
    expect(await recall('Nadia MD')).toEqual(['Nadia MD opens at nine']);
  });

  test('a file fact given as ./name never shows on the page of the person whose name ends in MD', async () => {
    await page('people/rosa-example-md', 'Rosa Example, MD', 'person');
    await savedFact('Rosa Example, MD teaches surgery', 'people/rosa-example-md');
    for (const name of ['rosa-example.md', './rosa-example.md']) {
      expect(await remember(`${name} is a first draft`, name)).toEqual({ refused: 'entity_no_page' });
      expect(await keysOf(`${name} is a first draft`)).toEqual([]);
    }
    for (const remote of [false, true]) expect(await recall('people/rosa-example-md', remote)).toEqual(['Rosa Example, MD teaches surgery']);
    expect(await remember('./budget-plan.md is due in May', './budget-plan.md')).toMatchObject({ entity_slug: 'budget-plan.md' });
    expect(await remember('./alice-example.md was updated', './alice-example.md')).toMatchObject({ entity_slug: 'people/alice-example' });
  });

  test('of two pages that differ only by an accent, a file name means the one spelled the same', async () => {
    await page('people/chloë-example', 'Chloë Example', 'person');
    await page('people/chloe-example', 'Chloe Example', 'person');
    for (const [name, slug, fact] of [['chloë-example.md', 'people/chloë-example', 'Signed the lease in Lyon'], ['./chloë-example.md', 'people/chloë-example', 'Plays the harp on Sundays'],
      ['Chloë-Example.md', 'people/chloë-example', 'Moved the archive to Oslo'], ['chloe-example.md', 'people/chloe-example', 'Runs the bakery']] as const) {
      expect(await resolveEntitySlug(engine, sourceId, name)).toBe(slug);
      expect((await resolveEntitySlugWithSource(engine, sourceId, name))?.slug).toBe(slug);
      expect((await resolveStrictEntityReference(engine, sourceId, name, { sameName: true, wholeWordBasename: true })).slug).toBe(slug);
      expect(await remember(fact, name)).toMatchObject({ entity_slug: slug });
      expect(await keysOf(fact)).toEqual([slug]);
      expect(await recall(name)).toContain(fact);
    }
    expect(await recall('people/chloë-example')).toEqual(['Moved the archive to Oslo', 'Plays the harp on Sundays', 'Signed the lease in Lyon']);
  });

  test('a file name with an accent that two pages carry is not handed to a third', async () => {
    await page('people/anaïs-example', 'Anaïs Example', 'person');
    await page('projects/anaïs-example', 'Anaïs Example', 'project');
    await page('people/anais-example', 'Anais Example', 'person');
    for (const name of ['anaïs-example.md', './anaïs-example.md']) {
      expect(await resolveEntitySlug(engine, sourceId, name)).not.toBe('people/anais-example');
      expect((await resolveStrictEntityReference(engine, sourceId, name, { sameName: true, wholeWordBasename: true })).slug).toBeNull();
      expect((await remember(`${name} was filed`, name)).entity_slug).not.toBe('people/anais-example');
      expect(await recall('people/anais-example')).toEqual([]);
    }
  });

  test('a page about the file, titled with its name, is still found by the file name', async () => {
    await page('projects/style-md', 'STYLE.md', 'project');
    await page('concepts/field-notes-md', 'field-notes.md', 'concept');
    await savedFact('STYLE.md bans long sentences', 'projects/style-md');
    for (const name of ['STYLE.md', './STYLE.md', 'style.md']) {
      expect(await resolveEntitySlug(engine, sourceId, name)).toBe('projects/style-md');
      expect((await resolveEntitySlugWithSource(engine, sourceId, name))?.slug).toBe('projects/style-md');
      expect((await resolveStrictEntityReference(engine, sourceId, name)).slug).toBe('projects/style-md');
      expect(await recall(name)).toContain('STYLE.md bans long sentences');
    }
    expect(await resolveEntitySlug(engine, sourceId, 'field-notes.md')).toBe('concepts/field-notes-md');
  });

  test('a page a remote caller cannot read never changes what recall by file name returns', async () => {
    await savedFact('handbook.md is printed yearly', 'handbook-md');
    await savedFact('field-guide.md is printed monthly', 'field-guide-md');
    const reads = async () => {
      const out: string[][] = [];
      for (const more of [{}, { since: '2026-01-01' }, { question: 'when is it printed' }]) for (const name of ['handbook.md', 'field-guide.md']) out.push(await recall(name, true, more));
      return out;
    };
    const before = await reads();
    expect(before).toEqual([...Array(3)].flatMap(() => [['handbook.md is printed yearly'], ['field-guide.md is printed monthly']]));
    await page('handbook', 'Handbook', 'note', { visibility: 'private' });
    await page('projects/field-guide', 'Field Guide', 'project', { visibility: 'private' });
    expect(await reads()).toEqual(before);
  });

  test('the bare word still finds the person', async () => {
    expect(await resolveEntitySlug(engine, sourceId, 'Claude')).toBe('people/claude-example');
    expect(await recall('Claude')).toEqual(['Claude Example moved to Lyon']);
  });
});
