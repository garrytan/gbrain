/**
 * The dream cycle's incremental extract costs what changed, not what the brain holds: it parses the changed files
 * and the files they link to, and loads those pages' rows. It used to parse every markdown file in the checkout for
 * page types and load every page row for link ownership, so one edited page on a 20,000-page brain read 20,000 files.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExtractCore } from '../src/commands/extract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SOURCE = 'incremental-scope';
const BYSTANDERS = 150;

for (const backend of testBackends()) {
  describe(`incremental cycle extract (${backend})`, () => {
    let engine: BrainEngine;
    let dir: string;

    async function page(slug: string, type: string, body: string): Promise<void> {
      await engine.putPage(slug, { type, title: slug.split('/')[1]!, compiled_truth: body, timeline: '', frontmatter: {}, content_hash: `h-${slug}` }, { sourceId: SOURCE });
      fs.mkdirSync(join(dir, slug.split('/')[0]!), { recursive: true });
      fs.writeFileSync(join(dir, `${slug}.md`), `---\ntype: ${type}\n---\n\n${body}\n`);
    }

    async function clear(): Promise<void> {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [SOURCE]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [SOURCE]);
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
      dir = fs.mkdtempSync(join(tmpdir(), 'gbrain-incremental-scope-'));
      await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [SOURCE, dir]);
      for (let i = 0; i < BYSTANDERS; i++) await page(`notes/bystander-${i}`, 'note', `Status report ${i}.`);
      await page('people/alice-example', 'person', 'Alice Example.');
      await page('companies/acme-example', 'company', 'Acme Example.');
    }, 180_000);

    afterEach(async () => {
      await clear();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    /** Runs the pass on `slugs` and reports the markdown files it opened and the rows its own queries returned. */
    async function extract(slugs: string[]) {
      const opened = new Set<string>();
      const read = fs.readFileSync;
      const spy = spyOn(fs, 'readFileSync').mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
        if (typeof path === 'string' && path.startsWith(dir) && path.endsWith('.md')) opened.add(path.slice(dir.length + 1));
        return read(path, options as never);
      }) as typeof fs.readFileSync);
      let rows = 0;
      const counted = new Proxy(engine, { get(target, key) {
        const member = Reflect.get(target, key, target);
        if (key === 'executeRaw') return async (...args: Parameters<BrainEngine['executeRaw']>) => {
          const out = await target.executeRaw(...args);
          rows += out.length;
          return out;
        };
        return typeof member === 'function' ? member.bind(target) : member;
      } });
      try {
        const result = await runExtractCore(counted, { mode: 'all', dir, slugs, sourceId: SOURCE, quiet: true });
        return { result, opened: [...opened].sort(), rows };
      } finally {
        spy.mockRestore();
      }
    }

    const linksFrom = (slug: string) => engine.executeRaw<{ to: string; type: string }>(
      `SELECT t.slug AS "to", l.link_type AS type FROM links l
         JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
        WHERE f.slug = $1 AND f.source_id = $2 ORDER BY t.slug`, [slug, SOURCE]);

    test('one changed page opens its own file and its link targets, not the checkout', async () => {
      await page('notes/plan', 'note', 'Project plan with [[people/alice-example]] and [[companies/acme-example]].');
      const { result, opened } = await extract(['notes/plan']);
      expect(result.pages_processed).toBe(1);
      expect((await linksFrom('notes/plan')).map(link => link.to)).toEqual(['companies/acme-example', 'people/alice-example']);
      expect(opened).toEqual(['companies/acme-example.md', 'notes/plan.md', 'people/alice-example.md']);
    }, 120_000);

    test('one changed page loads its own rows and its link targets, not every page', async () => {
      await page('notes/plan', 'note', 'Project plan with [[people/alice-example]].');
      const { result, rows } = await extract(['notes/plan']);
      expect(result.pages_processed).toBe(1);
      expect(rows).toBeLessThan(BYSTANDERS / 3);
    }, 120_000);

    test('a changed page with no links opens only its own file', async () => {
      await page('notes/plain', 'note', 'Nothing to link here.');
      const { result, opened } = await extract(['notes/plain']);
      expect(result.pages_processed).toBe(1);
      expect(opened).toEqual(['notes/plain.md']);
    }, 120_000);

    test('a changed meeting page still resolves its attendees against the whole source', async () => {
      await page('meetings/2026-03-01-status', 'meeting', 'Attendees: [Alice](../people/alice-example.md)');
      const { result } = await extract(['meetings/2026-03-01-status']);
      expect(result.pages_processed).toBe(1);
      const attended = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM links l JOIN pages o ON o.id = l.origin_page_id
          WHERE o.slug = 'meetings/2026-03-01-status' AND o.source_id = $1 AND l.link_type = 'attended'`, [SOURCE]);
      expect(Number(attended[0]!.n)).toBe(1);
    }, 120_000);
  });
}
