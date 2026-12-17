/**
 * The stale link drain resolves each stale page's links against the pages they name. It used to load every page ref and
 * every page's link metadata first, so one stale page (the receipt `extract_facts` writes is one) cost two reads of the
 * whole brain, on every cycle. A small drain loads only the pages its stale pages name.
 *
 * The bystanders here are fresh pages: the tests record which of them the engine hands to the drain.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { PageType } from '../src/core/types.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SOURCE = 'stale-link-census';
const OTHER = 'stale-link-census-other';
const BYSTANDERS = 150;
const bystander = (n: number) => `notes/bystander-${n}`;

for (const backend of testBackends()) {
  describe(`stale link drain census (${backend})`, () => {
    let engine: BrainEngine;

    async function clear(): Promise<void> {
      const sources = [[SOURCE, OTHER]];
      await engine.executeRaw('DELETE FROM pages WHERE source_id = ANY($1::text[])', sources);
      await engine.executeRaw('DELETE FROM sources WHERE id = ANY($1::text[])', sources);
    }

    beforeAll(async () => {
      if (backend === 'postgres') {
        const postgres = new PostgresEngine();
        await postgres.connect({ database_url: requirePostgresTestDatabase(), poolSize: 3 });
        engine = postgres;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        engine = pglite;
      }
      await engine.initSchema();
    }, 180_000);

    afterAll(async () => { await engine.disconnect(); });

    beforeEach(async () => {
      await clear();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [SOURCE, OTHER]);
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, updated_at, links_extracted_at)
         SELECT $1, 'notes/bystander-' || n, 'note', 'Bystander ' || n, 'Nothing to see here.', '', now() - interval '1 hour', now()
           FROM generate_series(1, $2::int) n`,
        [SOURCE, BYSTANDERS]);
    }, 120_000);

    afterEach(clear);

    const stale = (slug: string, type: PageType, body: string, frontmatter: Record<string, unknown> = {}) =>
      engine.putPage(slug, { type, title: slug, compiled_truth: body, timeline: '', frontmatter }, { sourceId: SOURCE });

    async function fresh(slug: string, type: PageType, sourceId = SOURCE): Promise<void> {
      await engine.putPage(slug, { type, title: slug, compiled_truth: 'Nothing to see here.', timeline: '' }, { sourceId });
      await engine.executeRaw(
        `UPDATE pages SET links_extracted_at = now() + interval '1 hour' WHERE source_id = $1 AND slug = $2`, [sourceId, slug]);
    }

    /** Drains the source, and records which bystander pages the engine handed to the drain while it did. */
    async function drain() {
      const listAllPageRefs = engine.listAllPageRefs, executeRaw = engine.executeRaw;
      const seen = new Set<string>();
      const record = <T>(rows: T): T => {
        for (const row of Array.isArray(rows) ? rows as Array<{ slug?: unknown } | null> : []) {
          const slug = String(row?.slug ?? '');
          if (slug.startsWith('notes/bystander-')) seen.add(slug);
        }
        return rows;
      };
      engine.listAllPageRefs = async function () { return record(await listAllPageRefs.call(this)); };
      engine.executeRaw = async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
        return record(await executeRaw.apply(this, args));
      } as BrainEngine['executeRaw'];
      try {
        const result = await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, sourceIdFilter: SOURCE,
          includeFrontmatter: true, catchUp: false, mentions: false });
        return { result, bystanders: [...seen].sort() };
      } finally {
        engine.listAllPageRefs = listAllPageRefs;
        engine.executeRaw = executeRaw;
      }
    }

    const links = async (): Promise<string[]> => (await engine.executeRaw<{ edge: string }>(
      `SELECT f.slug || ' -' || l.link_type || '-> ' || t.source_id || ':' || t.slug AS edge
         FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
         JOIN pages o ON o.id = COALESCE(l.origin_page_id, l.from_page_id)
        WHERE o.source_id = $1 ORDER BY 1`, [SOURCE])).map(row => row.edge);

    const wanted = async (): Promise<string[]> => (await engine.executeRaw<{ ref: string }>(
      `SELECT w.target_ref AS ref FROM wanted_links w JOIN pages p ON p.id = w.origin_page_id
        WHERE p.source_id = $1 ORDER BY 1`, [SOURCE])).map(row => row.ref);

    test('a stale page that names nothing loads no other page', async () => {
      await stale('extracts/receipt-example', 'note', 'Facts written: 3.');
      const { result, bystanders } = await drain();
      expect(result.pagesProcessed).toBe(1);
      expect(result.staleRemaining).toBe(0);
      expect(bystanders).toEqual([]);
    }, 120_000);

    test('a stale page loads the pages it names, with their types', async () => {
      // `contacts/` says nothing about the page: the edge is `attended` only if the target's type was read.
      await fresh('contacts/alice-example', 'person');
      await stale('meetings/weekly-example', 'meeting', 'Attendees: [[contacts/alice-example]].\n\nSee [[notes/not-written-yet]].');
      const { result, bystanders } = await drain();
      expect(result.pagesProcessed).toBe(1);
      expect(result.skippedMissingTarget).toBe(1);
      expect(await links()).toEqual([`contacts/alice-example -attended-> ${SOURCE}:meetings/weekly-example`]);
      expect(await wanted()).toEqual(['notes/not-written-yet']);
      expect(bystanders).toEqual([]);
    }, 120_000);

    test('twenty stale pages load the twenty pages they name', async () => {
      for (let n = 1; n <= 20; n++) await stale(`drafts/example-${n}`, 'note', `See [[${bystander(n)}]].`);
      const { result, bystanders } = await drain();
      expect(result.pagesProcessed).toBe(20);
      expect(result.linksCreated).toBe(20);
      expect(bystanders).toEqual(Array.from({ length: 20 }, (_, i) => bystander(i + 1)).sort());
    }, 120_000);

    test('the links written are the ones a drain of the whole backlog writes', async () => {
      async function seed(): Promise<void> {
        await fresh('contacts/alice-example', 'person');
        await fresh('orgs/acme-example', 'company');
        await fresh('orgs/elsewhere-example', 'company', OTHER);
        await fresh('orgs/both-example', 'company');
        await fresh('orgs/both-example', 'company', OTHER);
        await stale('meetings/weekly-example', 'meeting',
          `Attendees: [[contacts/alice-example]].\n\nDiscussed [[orgs/acme-example]], [[orgs/both-example]] and [[${OTHER}:orgs/elsewhere-example]].\n\nSee [[notes/not-written-yet]].`);
        await stale('contacts/bob-example', 'person', `Works at [[orgs/acme-example]]. Knows [[${bystander(9)}]].`,
          { company: 'orgs/acme-example' });
        await stale('notes/dangling-example', 'note', `See [[orgs/elsewhere-example]] and [[${bystander(3)}]].`);
      }
      await seed();
      await drain();
      const small = { links: await links(), wanted: await wanted() };
      expect(small.links.length).toBeGreaterThan(4);

      await clear();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [SOURCE, OTHER]);
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, updated_at, links_extracted_at)
         SELECT $1, 'notes/bystander-' || n, 'note', 'Bystander ' || n, 'Nothing to see here.', '', now() - interval '1 hour', now()
           FROM generate_series(1, $2::int) n`,
        [SOURCE, BYSTANDERS]);
      await seed();
      // A backlog this size loads the whole brain once.
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline)
         SELECT $1, 'backlog/example-' || n, 'note', 'Backlog ' || n, 'Nothing to see here.', '' FROM generate_series(1, 250) n`,
        [SOURCE]);
      const { bystanders } = await drain();
      expect(bystanders).toHaveLength(BYSTANDERS);
      expect({ links: await links(), wanted: await wanted() }).toEqual(small);
    }, 240_000);
  });
}
