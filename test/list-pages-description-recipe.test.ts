/**
 * list_pages' description is where an agent learns how to continue a truncated listing. Since the schema-budget trim
 * (cat40 cost wave C3+C4) it read "truncated: continue with updated_after + updated_after_slug from the last row",
 * next to "sort=updated_desc", the default sort. The handler forces sort=updated_asc whenever that keyset is passed,
 * so an agent that lists with the default sort and continues as told gets the newest rows again: fewer than the
 * limit and no listing_truncated notice, a partial listing that reads as complete. The description now sends a
 * truncated listing to the notice's call and ties the keyset to sort=updated_asc. PGLite. Synthetic data only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the tool description is the agent's instruction (DX-14 pins the phrases it must keep).
 *  - Regression: a continuation recipe that, followed from a default-sort listing, re-reads the first page.
 *  - Why existing coverage misses it: test/list-pages-truncation.test.ts walks sort=updated_asc explicitly and calls
 *    that the recipe in LIST_PAGES_DESCRIPTION; test/mcp-schema-budget.test.ts pins 'updated_after_slug' but not the
 *    sort it needs.
 *  - Seam: none.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { LIST_PAGES_DESCRIPTION } from '../src/core/operations-descriptions.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

const STDIO = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
type Row = { slug: string; updated_at_iso: string };
type Listing = { rows: Row[]; next?: Record<string, unknown> };

describe('list_pages: the continuation the description names reaches every page', () => {
  let engine: PGLiteEngine;
  const list = async (params: Record<string, unknown>): Promise<Listing> => {
    const out = await dispatchToolCall(engine, 'list_pages', params, STDIO) as { content: Array<{ text?: unknown }>; _meta?: { pagination?: { next?: Record<string, unknown> } } };
    return { rows: JSON.parse(out.content[0]!.text as string) as Row[], next: out._meta?.pagination?.next };
  };
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    for (let i = 0; i < 30; i++) {
      const slug = `notes/recipe-${String(i).padStart(2, '0')}-example`;
      const put = await dispatchToolCall(engine, 'put_page', { slug, content: `---\ntitle: Recipe ${i}\ntype: note\n---\n\nBody ${i}.\n` }, STDIO);
      expect(put.isError).toBeFalsy();
    }
    // Distinct update times, one minute apart, so the order is the same on every run.
    await engine.executeRaw(`UPDATE pages SET updated_at = now() - (interval '1 minute' * (100 - id)) WHERE slug LIKE 'notes/recipe-%'`);
  }, 60_000);
  afterAll(async () => { if (engine) await engine.disconnect(); }, 60_000);

  test('the description ties the keyset to sort=updated_asc and sends a truncated listing to the notice', () => {
    expect(LIST_PAGES_DESCRIPTION).toContain('sort=updated_desc');
    expect(LIST_PAGES_DESCRIPTION).toContain('truncated: follow the notice');
    expect(LIST_PAGES_DESCRIPTION).toContain('sort=updated_asc: updated_after + updated_after_slug');
  });

  test('a default-sort listing reaches all 30 pages by the notice call; the keyset from its last row only re-reads it', async () => {
    const first = await list({ type: 'note', limit: 10 });
    expect(first.rows).toHaveLength(10);
    expect(first.rows[0]!.slug).toBe('notes/recipe-29-example');
    // The old recipe: the keyset of the last row, with the default sort. The handler switches to updated_asc and
    // returns the nine newer rows already listed, with no next page.
    const last = first.rows.at(-1)!;
    const keyset = await list({ type: 'note', limit: 10, updated_after: last.updated_at_iso, updated_after_slug: last.slug });
    expect(keyset.rows.every(row => first.rows.some(seen => seen.slug === row.slug))).toBe(true);
    expect(keyset.next).toBeUndefined();
    // The notice's call (pagination.next) continues the default sort to the end.
    const seen = new Set(first.rows.map(row => row.slug));
    let next = first.next;
    for (let guard = 0; next && guard < 10; guard++) {
      const page = await list({ type: 'note', limit: 10, ...next });
      for (const row of page.rows) seen.add(row.slug);
      next = page.next;
    }
    expect(seen.size).toBe(30);
  });

  test('a listing started with sort=updated_asc reaches all 30 pages by the keyset the description names', async () => {
    const seen = new Set<string>();
    let params: Record<string, unknown> = { type: 'note', limit: 10, sort: 'updated_asc' };
    for (let guard = 0; guard < 10; guard++) {
      const page = await list(params);
      for (const row of page.rows) seen.add(row.slug);
      if (page.rows.length < 10) break;
      const last = page.rows.at(-1)!;
      params = { type: 'note', limit: 10, sort: 'updated_asc', updated_after: last.updated_at_iso, updated_after_slug: last.slug };
    }
    expect(seen.size).toBe(30);
  });
});
