import { afterEach, describe, expect, test } from 'bun:test';
import type { ChatOpts } from '../src/core/ai/gateway.ts';
import { __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { CONCEPT, NEW, atom, deletePage, heldConcept, put, raw, synthesize } from './helpers/concept-rebuild-9653.ts';

afterEach(() => { __setChatTransportForTests(null); });

/**
 * A link row with no `link_type` states no relationship: it is the residue of a bulk edge-writing pass, not a claim
 * a person or an agent made about the page. Such a row must not hold a concept hidden by an input purge forever.
 * A TYPED row is a claim and still holds the page.
 */
for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`an untyped link states nothing (${backend})`, () => {
    test('an untyped manual edge into a hidden concept does not keep it held: the concept is rebuilt', async () => {
      await managedBrain(async ({ engine, ctx, root }) => {
        const id = await heldConcept(engine, ctx, root);
        // An untyped 'manual' edge into the hidden concept, the shape a bulk wikilink pass leaves behind.
        await raw(engine, `INSERT INTO links (from_page_id, to_page_id, link_source, link_type)
          SELECT n.id, p.id, 'manual', '' FROM pages n, pages p
           WHERE n.source_id='default' AND n.slug='notes/storage-ref' AND p.source_id='default' AND p.slug=$1 AND p.deleted_at IS NOT NULL`, [CONCEPT]);
        const requests: ChatOpts[] = [];
        const details = await synthesize(engine, root, [1, 2, 3, 4, 5], { text: NEW, unmanaged: true, requests });
        expect(details.rebuilt).toEqual([CONCEPT]);
        expect(await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND deleted_at IS NULL', [id])).toHaveLength(0);
        expect(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', ['default', CONCEPT])).toHaveLength(1);
      }, { databaseUrl });
    }, 300_000);

    test('a TYPED manual edge into a hidden concept still holds it: nothing is rebuilt', async () => {
      await managedBrain(async ({ engine, ctx, root }) => {
        const id = await heldConcept(engine, ctx, root);
        // A typed edge is a claim somebody made; it holds the page exactly as before.
        await raw(engine, `INSERT INTO links (from_page_id, to_page_id, link_source, link_type)
          SELECT n.id, p.id, 'manual', 'relates_to' FROM pages n, pages p
           WHERE n.source_id='default' AND n.slug='notes/storage-ref' AND p.source_id='default' AND p.slug=$1 AND p.deleted_at IS NOT NULL`, [CONCEPT]);
        const details = await synthesize(engine, root, [1, 2, 3, 4, 5], { text: NEW, unmanaged: true, requests: [] });
        expect(details.rebuilt).not.toContain(CONCEPT);
        expect(await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND deleted_at IS NOT NULL', [id])).toHaveLength(1);
      }, { databaseUrl });
    }, 300_000);

    test('an untyped edge out of a hidden concept does not hold it either', async () => {
      await managedBrain(async ({ engine, ctx, root }) => {
        const id = await heldConcept(engine, ctx, root);
        await raw(engine, `INSERT INTO links (from_page_id, to_page_id, link_source, link_type)
          SELECT p.id, n.id, 'manual', '' FROM pages n, pages p
           WHERE n.source_id='default' AND n.slug='notes/storage-ref' AND p.source_id='default' AND p.slug=$1 AND p.deleted_at IS NOT NULL`, [CONCEPT]);
        const details = await synthesize(engine, root, [1, 2, 3, 4, 5], { text: NEW, unmanaged: true, requests: [] });
        expect(details.rebuilt).toEqual([CONCEPT]);
        expect(await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND deleted_at IS NULL', [id])).toHaveLength(0);
      }, { databaseUrl });
    }, 300_000);
  });
}
