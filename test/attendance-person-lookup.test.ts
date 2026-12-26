/**
 * Finding the people a meeting names reads the matching person pages through `idx_pages_person_keys`, and finds the
 * same pages as comparing the name with every person page.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: on PGLite and Postgres, the statement `resolveAttendance` sends for a name, a first name, an email or an
 *     unknown name reads only pages that match (also under a generic plan); for every made-up brain below the indexed
 *     statement returns the rows of the full scan, in the same order; a brain whose index is missing or invalid is
 *     answered by the full scan.
 *  2. Regression: #12202, one lookup read and compared every person page of the source.
 *  3. Existing coverage: test/meeting-transcript-attended-extraction.test.ts and test/attendance-extraction-bounds.test.ts
 *     pin which person each kind of name resolves to; this file pins the lookup's cost and that both statements agree.
 *  4. Seam: none. Real engines; statements are recorded by wrapping `executeRaw`, then explained as sent.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { attendanceNameKey, parseAttendanceEntry } from '../src/core/attendance-extraction.ts';
import { PERSON_KEYS_FUNCTION_SQL, PERSON_KEYS_INDEX, PERSON_KEYS_INDEX_SQL, PERSON_LOOKUP_INDEXED_SQL, PERSON_LOOKUP_SCAN_SQL } from '../src/core/attendance-lookup.ts';
import { makeResolver } from '../src/core/link-extraction.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { v363 } from '../src/core/schema-migrations/v363-pages-person-keys-index.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

type Opened = { engine: BrainEngine; close: () => Promise<void> };
interface Statement { sql: string; args: unknown[] }
/** The person the resolver finds for `name`, and the page lookup it sent. */
async function resolve(engine: BrainEngine, sourceId: string, name: string): Promise<{ slug: string | null; statement: Statement }> {
  const sent: Statement[] = [];
  const recording = new Proxy(engine, {
    get(target, prop) {
      if (prop === 'executeRaw') return (sql: string, args?: unknown[]) => { sent.push({ sql, args: args ?? [] }); return target.executeRaw(sql, args); };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const slug = await makeResolver(recording, { mode: 'batch', sourceId }).resolveAttendance!(name, 'people');
  return { slug, statement: sent.find(s => /AS by_email/.test(s.sql))! };
}

interface PlanNode { 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; 'Rows Removed by Index Recheck'?: number; Plans?: PlanNode[] }
/** The rows of `pages` a statement read, kept or not, and the indexes it used. */
async function cost(engine: BrainEngine, { sql, args }: Statement): Promise<{ read: number; indexes: string[] }> {
  const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, args);
  const raw = row!['QUERY PLAN'];
  const [{ Plan }] = (typeof raw === 'string' ? JSON.parse(raw) : raw) as [{ Plan: PlanNode }];
  let read = 0; const indexes: string[] = [];
  const walk = (node: PlanNode) => {
    if (node['Relation Name'] === 'pages') read += ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1);
    if (node['Index Name']) indexes.push(node['Index Name']);
    node.Plans?.forEach(walk);
  };
  walk(Plan);
  return { read, indexes };
}

for (const kind of testBackends()) {
  describe(`${kind}: finding a meeting's people`, () => {
    let brain: Opened;
    let upgrading: Opened;
    beforeAll(async () => {
      const open = async (): Promise<Opened> => {
        if (kind === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
        const engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
        return { engine, close: () => engine.disconnect() };
      };
      brain = await open();
      upgrading = await open();
      await brain.engine.executeRaw(`INSERT INTO sources(id, name) VALUES ('team-a', 'team-a'), ('team-b', 'team-b') ON CONFLICT DO NOTHING`);
    }, 180_000);
    afterAll(async () => { await brain?.close(); await upgrading?.close(); }, 60_000);

    test('reads only the pages that match, not every person page', async () => {
      const { engine } = brain;
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, frontmatter)
        SELECT s, 'crowd/p-' || n, 'person', 'Person' || n || ' Example' || n,
          jsonb_build_object('email', 'person' || n || '@acme-example.com', 'aliases', jsonb_build_array('nick' || n))
        FROM generate_series(1, 3000) n, unnest(ARRAY['team-a', 'team-b']) s`);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title) VALUES
        ('team-a', 'crowd/jose-1', 'person', 'José One'), ('team-a', 'crowd/jose-2', 'person', 'JOSE Two')`);
      await engine.executeRaw(`INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ('team-a', 'the confirmed one', 'crowd/p-9')`);
      await engine.executeRaw('ANALYZE pages');
      const asked: Array<[string, string | null]> = [
        ['Person7 Example7', 'crowd/p-7'], ['Person7', null], ['nick7', 'crowd/p-7'], ['person7@acme-example.com', 'crowd/p-7'],
        ['Stranger <person7@acme-example.com>', 'crowd/p-7'], ['crowd/p-7', 'crowd/p-7'], ['The Confirmed One', 'crowd/p-9'],
        ['Jose', null], ['Mystery Guest', null], ['mystery@acme-example.com', null],
      ];
      for (const plan of kind === 'postgres' ? ['auto', 'force_generic_plan'] : ['auto']) {
        await engine.transaction(async tx => {
          await tx.executeRaw(`SELECT set_config('plan_cache_mode', $1, true)`, [plan]);
          for (const [name, expected] of asked) {
            const { slug, statement } = await resolve(tx, 'team-a', name);
            expect([name, slug]).toEqual([name, expected]);
            const { read, indexes } = await cost(tx, statement);
            expect(indexes).toContain(PERSON_KEYS_INDEX);
            // A matching page is read once as a candidate and once for its columns; an address finds it a second way.
            expect([plan, name, read <= 6]).toEqual([plan, name, true]);
          }
        });
      }
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'crowd/%'`);
    }, 120_000);

    test('returns the rows of the full scan for made-up brains full of near-identical names', async () => {
      const { engine } = brain;
      let seed = 20261224;
      const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
      const words = ['Jose', 'José', 'JOSE', 'Jose\u0301', 'Đức', 'Duc', 'Łukasz', 'Lukasz', 'Straße', 'STRASSE', 'Æsa', 'Aesa', 'Œuvre', 'Þór', 'Thor', 'ﬁnn', 'Finn',
        '𝐀lice', 'Alice', 'alice', 'İpek', 'Ipek', 'ıpek', '李雷', '김철수', '김', 'Иван', 'иван', 'ΟΔΟΣ', 'οδος', '100%', '100x', 'Under_score', 'Underxscore', 'Back\\slash', "O'Neil", 'Ann-Marie',
        '\u0301', '...', '"Quoted"', '*Star*', 'a', 'Alice\u00a0Li', 'é'];
      const spaces = [' ', ' ', ' ', '  ', '\u00a0', '\t', '\u3000'];
      const name = () => Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(words)).join(pick(spaces));
      const mail = () => `${pick(['', '', 'mailto:', 'MailTo:', ' '])}${pick(['jose', 'JOSE', 'alice', 'łuk', 'd+x'])}@${pick(['acme-example.com', 'other.example'])}${pick(['', ' '])}`;
      const odd = [null, 7, true, {}, { name: 'Alice' }, [], '', ' ', [null, 7, ['Alice'], { a: 'Alice' }], [[]]] as const;
      const some = (value: () => string) => next() < 0.12 ? pick(odd) : next() < 0.4 ? value() : Array.from({ length: Math.floor(next() * 4) }, value);
      let found = 0;
      for (let round = 0; round < 2; round++) {
        await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ('team-a', 'team-b')`);
        await engine.executeRaw(`DELETE FROM page_aliases WHERE source_id IN ('team-a', 'team-b')`);
        const pages = Array.from({ length: 220 }, (_, i) => {
          const title = next() < 0.02 ? 'Alice '.repeat(2000) + i : next() < 0.02 ? pick(['', ' ', '\u0301']) : name();
          return { source_id: pick(['team-a', 'team-a', 'team-b']), slug: `people/${next() < 0.4 ? `${pick(['jose', 'alice', 'duc', 'lukasz', '李雷', 'thor', 'finn'])}${i < 30 ? '' : `-${i}`}` : `p-${i}`}`,
            type: next() < 0.85 ? 'person' : pick(['company', 'note']), title,
            frontmatter: next() < 0.03 ? pick([[], 'Alice', 5]) : { ...(next() < 0.5 ? { aliases: some(name) } : {}), ...(next() < 0.4 ? { email: some(mail) } : {}),
              ...(next() < 0.3 ? { emails: some(mail) } : {}), ...(next() < 0.2 ? { visibility: 'private' } : {}) },
            deleted: next() < 0.1 };
        });
        await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, frontmatter, deleted_at)
          SELECT source_id, slug, type, title, frontmatter, CASE WHEN deleted THEN now() END
          FROM jsonb_to_recordset($1::text::jsonb) AS p(source_id text, slug text, type text, title text, frontmatter jsonb, deleted boolean)
          ON CONFLICT DO NOTHING`, [JSON.stringify(pages)]);
        for (const page of pages.filter(() => next() < 0.1)) {
          await engine.executeRaw('INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [page.source_id, attendanceNameKey(name()), page.slug]);
        }
        // Pages also change after they are indexed: renamed, given another alias, deleted, restored, or no longer a person.
        await engine.executeRaw(`UPDATE pages SET title = title || ' Li' WHERE source_id = 'team-a' AND id % 11 = 0`);
        await engine.executeRaw(`UPDATE pages SET frontmatter = '{"aliases": "Jose"}'::jsonb WHERE source_id = 'team-a' AND id % 13 = 0`);
        await engine.executeRaw(`UPDATE pages SET deleted_at = CASE WHEN deleted_at IS NULL THEN now() END WHERE source_id = 'team-a' AND id % 17 = 0`);
        await engine.executeRaw(`UPDATE pages SET type = CASE WHEN type = 'person' THEN 'note' ELSE 'person' END WHERE source_id = 'team-a' AND id % 19 = 0`);

        const asked = [...words, ...pages.map(p => p.title), ...Array.from({ length: 150 }, name), ...Array.from({ length: 30 }, mail),
          ...Array.from({ length: 40 }, () => `${name()} <${mail().trim()}>`), 'people/jose', 'people/p-3', 'people/\u0301'];
        for (const text of asked) {
          const parsed = parseAttendanceEntry(text);
          const asName = parsed.explicitSlug ?? parsed.name ?? '';
          const folded = asName.includes('/') ? '' : attendanceNameKey(asName);
          const args = [pick(['team-a', 'team-b']), asName.includes('/') ? [asName] : [`people/${folded.replace(/ /g, '-')}`], asName, parsed.email ?? '',
            parsed.isSingleWord && folded ? `${folded.replace(/[\\%_]/g, c => `\\${c}`)} %` : '', folded];
          const scan = await engine.executeRaw(PERSON_LOOKUP_SCAN_SQL, args);
          expect({ args, rows: await engine.executeRaw(PERSON_LOOKUP_INDEXED_SQL, args) }).toEqual({ args, rows: scan });
          found += scan.length;
        }
      }
      expect(found).toBeGreaterThan(500);
    }, 240_000);

    test('a person page of any length or shape can be saved and found', async () => {
      const { engine } = brain;
      const long = Array.from({ length: 20_000 }, (_, i) => `Word${i}`).join(' ');
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, frontmatter) VALUES
        ('team-a', 'shape/long', 'person', $1, jsonb_build_object('aliases', jsonb_build_array('Short Name', $1::text)))`, [long]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, frontmatter) SELECT 'team-a', 'shape/many', 'person', 'Many Names',
        jsonb_build_object('aliases', (SELECT jsonb_agg('Alias Number ' || n) FROM generate_series(1, 5000) n))`);
      expect((await resolve(engine, 'team-a', 'short name')).slug).toBe('shape/long');
      expect((await resolve(engine, 'team-a', 'Alias Number 4999')).slug).toBe('shape/many');
    }, 60_000);

    test('an existing brain links the same people, and never one of two with the same name, before, during and after the upgrade', async () => {
      const { engine } = upgrading;
      await engine.executeRaw(`INSERT INTO pages(slug, type, title, frontmatter) VALUES ('people/jose', 'person', 'José Example', '{}'),
        ('people/renee-1', 'person', 'Renée Example', '{"email": "renee@acme-example.com"}'), ('people/renee-2', 'person', 'RENEE  Example', '{"email": "renee@widget-co.example"}')`);
      const findsWith = async (sql: string) => {
        for (const [name, slug] of [['Jose Example', 'people/jose'], ['Renee Example', null], ['Renée', null], ['Renee <renee@widget-co.example>', 'people/renee-2']] as const) {
          expect([name, await resolve(engine, 'default', name)]).toMatchObject([name, { slug, statement: { sql } }]);
        }
      };
      const invalidate = () => engine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)`, [PERSON_KEYS_INDEX]);
      // As the version before left it.
      await engine.executeRaw(`DROP INDEX ${PERSON_KEYS_INDEX}`);
      await engine.executeRaw('DROP FUNCTION gbrain_person_keys');
      await engine.setConfig('version', String(v363.version - 1));
      await findsWith(PERSON_LOOKUP_SCAN_SQL);
      // The function is there and the index is not, then still building or left behind by a failed build.
      await engine.executeRaw(PERSON_KEYS_FUNCTION_SQL);
      await findsWith(PERSON_LOOKUP_SCAN_SQL);
      if (kind === 'postgres') {
        await engine.executeRaw(PERSON_KEYS_INDEX_SQL);
        await invalidate();
        await findsWith(PERSON_LOOKUP_SCAN_SQL);
      }
      // The upgrade builds it, and the running process uses it from then on.
      await runMigrations(engine);
      const [index] = await engine.executeRaw<{ valid: boolean }>('SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)', [PERSON_KEYS_INDEX]);
      expect(index?.valid).toBe(true);
      await findsWith(PERSON_LOOKUP_INDEXED_SQL);
    }, 180_000);
  });
}
