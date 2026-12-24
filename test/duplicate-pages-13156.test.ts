/**
 * #13156: the nightly run lists likely duplicate pages and changes none of them.
 *
 * It used to merge a top-level page into the page its name resembled and delete
 * the page and its file. The fixtures are the shapes that merge lost data on: a
 * file that names someone else, a fact whose row number is taken on the other
 * page, database-only takes and facts, links between the two pages, attachments.
 *
 * Postgres twin: test/e2e/duplicate-pages-13156-postgres.test.ts. Synthetic content only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCycle } from '../src/core/cycle.ts';
import { DUPLICATE_PAGES_CURSOR_OP } from '../src/core/cycle/duplicate-pages.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { resolveEntitySlug } from '../src/core/entities/resolve.ts';
import { readRecentPhantomEvents } from '../src/core/facts/phantom-audit.ts';
import { rotationAfter } from '../src/core/repair/rotation.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const TABLES = ['pages', 'facts', 'fact_withdrawals', 'links', 'timeline_entries', 'takes', 'files', 'raw_data', 'tags', 'slug_aliases', 'page_versions', 'content_chunks'];
const FENCE = (...claims: string[]) => `## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${claims.map((claim, i) => `| ${i + 1} | ${claim} | fact | 1.0 | world | high | 2017-01-01 |  | chat |  |`).join('\n')}
<!--- gbrain:facts:end -->
`;

for (const backend of testBackends()) describe(`likely duplicate pages (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let root: string;
  let brainDir: string;

  const put = async (slug: string, title: string, body: string, type = 'person', frontmatter: Record<string, unknown> = {}, file = `# ${title}\n\n${body}`) => {
    await engine.putPage(slug, { type: type as never, title, compiled_truth: `# ${title}\n\n${body}`, timeline: '', frontmatter });
    mkdirSync(dirname(join(brainDir, `${slug}.md`)), { recursive: true });
    writeFileSync(join(brainDir, `${slug}.md`), file);
  };
  const rows = async () => {
    const out: Record<string, unknown[]> = {};
    for (const table of TABLES) out[table] = (await engine.executeRaw<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`)).map(r => r.row);
    return out;
  };
  const files = () => Object.fromEntries((readdirSync(brainDir, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort().map(path => [path, readFileSync(path, 'utf8')]));
  const night = async (dryRun = false) => {
    const report = await withEnv({ GBRAIN_AUDIT_DIR: join(root, 'audit'), GBRAIN_HOME: join(root, 'home') },
      () => runCycle(engine, { sourceId: 'default', brainDir, phases: ['extract_facts'], dryRun } as never));
    return report.phases.find(p => p.phase === 'extract_facts')!;
  };

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    root = mkdtempSync(join(tmpdir(), 'gbrain-13156-duplicates-'));
    brainDir = join(root, 'brain');
    mkdirSync(brainDir);
    await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [brainDir]);

    await put('people/alice-example', 'Alice Example', FENCE('Runs the studio'));
    await put('alice', 'alice', FENCE('Founded Acme'));
    await put('people/bob-demo', 'Bob Demo', FENCE('Plays chess', 'Lives in Paris'));
    await put('bob-demo', 'Bob Demo', FENCE('Collects stamps'), 'person', {}, '# Robert Sample\n');
    await put('companies/acme-example', 'Acme Example', 'A company.', 'company');
    await put('acme-example', 'Acme Example', '', 'company');
    await put('people/mercury-one', 'Mercury One', 'A person.');
    await put('people/mercury-two', 'Mercury Two', 'Another person.');
    await put('mercury', 'mercury', '');
    await put('projects/northwind-traders', 'Northwind Traders', 'A project.', 'project');
    await put('northwind-trader', 'Northwind Trader', '', 'project');
    // Not duplicates: another name once its letters are read, a page with its own text, and two pairs a person has settled.
    await put('people/wei-chen', 'Wei Chen', 'A person.');
    await put('wei-李伟', 'Wei 李伟', '');
    await put('people/carol-example', 'Carol Example', 'A person.');
    await put('carol-example', 'Carol Example', 'A note about something else.');
    await put('people/dave-example', 'Dave Example', 'A person.');
    await put('dave', 'dave', FENCE('Sails boats'), 'person', { merged_into: 'people/dave-example' });
    await put('people/erin-example', 'Erin Example', 'A person.');
    await put('erin', 'erin', '', 'person', { distinct_from: ['people/erin-example'] });
    await put('people/finn-example', 'Finn Example', 'A person.', 'person', { distinct_from: 'finn' });
    await put('finn', 'finn', '');
    await night(true);
    await withEnv({ GBRAIN_AUDIT_DIR: join(root, 'audit'), GBRAIN_HOME: join(root, 'home') }, async () =>
      (await import('../src/core/cycle/extract-facts.ts')).runExtractFacts(engine, { sourceId: 'default' }));

    const id = async (slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!.id;
    const [stub, kept] = [await id('bob-demo'), await id('people/bob-demo')];
    await engine.addTakesBatch([{ page_id: stub, row_num: 1, claim: 'Will move abroad', kind: 'bet', holder: 'world', weight: 0.7, since_date: '2026-01-01' }] as never);
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ('default', 'bob-demo', 'Said so in a chat', 'fact', 'private', 'mcp:remember')`);
    await engine.addLink('bob-demo', 'people/bob-demo', 'a hand-written note', 'related', 'manual');
    await engine.addLink('people/alice-example', 'bob-demo', 'met at the offsite', 'met', 'manual');
    await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, summary, source) VALUES ($1, '2026-01-01', 'Joined the club', 'test')`, [stub]);
    await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'test', '{"kept": true}'::jsonb)`, [stub]);
    expect(stub).not.toBe(kept);
  }, 180_000);
  afterAll(async () => { await close(); rmSync(root, { recursive: true, force: true }); });

  test('a night with duplicates changes no page, no record of a page and no file, and lists each pair with the reason', async () => {
    const before = { rows: await rows(), files: files() };
    const phase = await night();
    expect(files()).toEqual(before.files);
    expect(await rows()).toEqual(before.rows);

    const listed = [
      { page: 'acme-example', duplicate_of: 'companies/acme-example', reason: 'same_name' },
      { page: 'alice', duplicate_of: 'people/alice-example', reason: 'longer_name' },
      { page: 'bob-demo', duplicate_of: 'people/bob-demo', reason: 'same_name' },
      { page: 'mercury', duplicate_of: 'people/mercury-one', reason: 'longer_name' },
      { page: 'mercury', duplicate_of: 'people/mercury-two', reason: 'longer_name' },
      { page: 'northwind-trader', duplicate_of: 'projects/northwind-traders', reason: 'similar_name' },
    ];
    expect((phase.details as { likely_duplicates: unknown }).likely_duplicates).toEqual(listed);
    expect((phase.details as { warnings: string[] }).warnings.filter(w => w.startsWith('duplicate_check'))).toEqual([]);
    expect(phase.summary).toContain('6 likely duplicate pair(s) to review, nothing merged: ');
    expect(phase.summary).toContain('alice and people/alice-example (its name starts the same)');
    const logged = await withEnv({ GBRAIN_AUDIT_DIR: join(root, 'audit') }, async () => readRecentPhantomEvents());
    expect(logged.map(e => [e.outcome, e.phantom_slug, e.canonical_slug, e.reason])).toEqual(
      expect.arrayContaining(listed.map(d => ['likely_duplicate', d.page, d.duplicate_of, d.reason])));
    expect(logged.filter(e => e.outcome !== 'likely_duplicate')).toEqual([]);
  }, 180_000);

  test('a maintenance sweep of `gbrain serve` leaves the list and its position to the nightly run', async () => {
    await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [DUPLICATE_PAGES_CURSOR_OP]);
    const env = { GBRAIN_AUDIT_DIR: join(root, 'audit-sweep'), GBRAIN_HOME: join(root, 'home'), GBRAIN_PHANTOM_REDIRECT_LIMIT: '2' };
    await put('alice', 'alice', FENCE('Founded Acme', 'Sold Acme'));
    const swept = await withEnv(env, () => runMaintenanceSweep(engine, { sourceId: 'default', corpus: false, budgetMs: 60_000,
      capabilities: { embeddings: { available: false }, extraction: { available: false }, search: 'keyword-only', mode: 'keyless' } }));
    expect(swept.factsReconciled).toBe(1);
    expect(await rotationAfter(engine, DUPLICATE_PAGES_CURSOR_OP, 'default')).toBeNull();
    expect(await withEnv(env, async () => readRecentPhantomEvents())).toEqual([]);
    const phase = await withEnv(env, () => night());
    expect((phase.details as { likely_duplicates: Array<{ page: string }> }).likely_duplicates.map(d => d.page)).toEqual(['acme-example', 'alice']);
    expect(await rotationAfter(engine, DUPLICATE_PAGES_CURSOR_OP, 'default')).toBe('alice');
  }, 180_000);

  test('merged_into on the duplicate points the name at the other page and deletes nothing', async () => {
    expect(await resolveEntitySlug(engine, 'default', 'dave')).toBe('people/dave-example');
    expect((await engine.getPage('dave', { sourceId: 'default' }))!.compiled_truth).toContain('Sails boats');
    expect(await engine.executeRaw("SELECT fact FROM facts WHERE source_markdown_slug = 'dave' AND expired_at IS NULL")).toEqual([{ fact: 'Sails boats' }]);
  });
});
