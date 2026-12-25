/**
 * The per-turn name lookup (`readReflexPages` kind `names`) finds its matches through indexes and checks the read policy
 * on those only. Its last-name arm used to visit every person page of the source and unpack each one's frontmatter for
 * the policy before it looked at the name.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { readReflexPages, type ReflexPageMatch, type ReflexScope } from '../../src/core/engine-sql/reflex-reads.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';

const databaseUrl = requirePostgresTestDatabase();
const PEOPLE = 3000;
const SOURCE = 'reflex-plan-test';
const scope: ReflexScope = { sourceIds: [SOURCE], privacy: 'floor' };
const match: ReflexPageMatch = {
  kind: 'names', titlesLc: ['whitfeather', 'nadia quillstone'], exactSlugs: ['whitfeather', 'nadia-quillstone'],
  slugSuffixes: ['%/whitfeather', '%/nadia-quillstone'], surnamePatterns: ['% whitfeather'],
};
let engine: PostgresEngine;

beforeAll(async () => {
  engine = new PostgresEngine();
  await engine.connect({ database_url: databaseUrl });
  await engine.initSchema();
  await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [SOURCE]);
  await engine.executeRaw(`INSERT INTO sources(id, name) VALUES($1, $1) ON CONFLICT DO NOTHING`, [SOURCE]);
  await engine.executeRaw(
    `INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter)
     SELECT $1, 'people/' || md5(i::text), 'person', substr(md5(i::text), 1, 6) || ' ' || substr(md5('last' || i), 1, 8), 'Made up.', '', '{}'::jsonb
       FROM generate_series(1, ${PEOPLE}) i`, [SOURCE]);
  const add = (slug: string, type: string, title: string, frontmatter = {}) => engine.executeRaw(
    `INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES($1, $2, $3, $4, 'Made up.', '', $5::text::jsonb)`,
    [SOURCE, slug, type, title, JSON.stringify(frontmatter)]);
  await add('people/ines-w', 'person', 'Inés WHITFEATHER');
  await add('people/private-w', 'person', 'Paul Whitfeather', { visibility: 'private' });
  await add('companies/whitfeather', 'company', 'The Feather Company');
  await add('companies/feather-labs', 'company', 'Labs Whitfeather');
  await add('notes/whitfeather/minutes', 'note', 'Minutes');
  await add('projects/quillstone', 'note', 'Nadia Quillstone');
  await engine.executeRaw('ANALYZE pages');
}, 120_000);

afterAll(async () => {
  await engine?.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [SOURCE]);
  await engine?.executeRaw(`DELETE FROM sources WHERE id = $1`, [SOURCE]);
  await engine?.disconnect();
});

interface PlanNode { 'Relation Name'?: string; Alias?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; 'Rows Removed by Index Recheck'?: number; Plans?: PlanNode[] }

describe('reflex name lookup on Postgres', () => {
  test('finds a last name, a page name and a title, and keeps private pages and other types out', async () => {
    expect((await engine.readReflexPages(scope, match)).map((p) => p.slug)).toEqual(['people/ines-w', 'companies/whitfeather', 'projects/quillstone']);
    expect((await engine.readReflexPages({ ...scope, privacy: 'none' }, match)).map((p) => p.slug))
      .toEqual(['people/ines-w', 'people/private-w', 'companies/whitfeather', 'projects/quillstone']);
  });

  test('visits the matching pages, not every person page', async () => {
    let visited = 0;
    await readReflexPages(async <R>(sql: string, params?: unknown[]) => {
      const [row] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
      const walk = (node: PlanNode): void => {
        if (node['Relation Name'] === 'pages' && node.Alias === 'p') {
          visited += node['Actual Loops'] * (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0));
        }
        node.Plans?.forEach(walk);
      };
      walk(row!['QUERY PLAN'][0]!.Plan);
      return [] as R[];
    }, scope, match);
    expect(visited).toBeGreaterThan(0);
    expect(visited).toBeLessThan(PEOPLE / 10);
  });
});
