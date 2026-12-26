/**
 * The owner-contact order of listEnrichCandidates, which ranks thin person and
 * company pages for the morning note, and possible duplicate people. Repo-less
 * brains on PGLite, and on Postgres when DATABASE_URL is set.
 *
 * 1. Protects: the ranking (recent meetings, conversations, email and chronicle
 *    events that link to or mention the page, open loops, one hop from the
 *    owner's page, divided by fullness), who counts as the owner, and the Rust
 *    store's refusal.
 * 2. Fails when: a page with many old links outranks a page the owner met this
 *    week, an owner conflict or a missing owner page still names an owner, or
 *    the Rust store answers owner-contact with another order.
 * 3. Existing coverage: test/salience-enrich-parity.test.ts pins the other
 *    three orders.
 * 4. Real seams: the engines' listEnrichCandidates and the Rust store member.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { EnrichCandidatesOpts } from '../src/core/types.ts';
import { resolveOwnerContactAnchor } from '../src/core/enrich/owner-contact.ts';
import { listEnrichCandidates as rustListEnrichCandidates } from '../src/core/rust-engine/store-members/stats.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const OWNER_MAIL = 'owner@example.com';

for (const kind of testBackends()) {
  describe(`owner-contact enrich order (${kind}, repo-less)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const raw = (sql: string, params?: unknown[]) => engine.executeRaw<Record<string, unknown>>(sql, params);

    /** A page whose evidence date is daysAgo days back (effective_date). */
    const page = async (slug: string, type: string, body = 'Stub.', daysAgo?: number, frontmatter: Record<string, unknown> = {}) => {
      await engine.putPage(slug, { type: type as never, title: slug, compiled_truth: body, timeline: '', frontmatter } as never);
      if (daysAgo !== undefined) {
        await raw(`UPDATE pages SET effective_date = now() - ($1::text || ' days')::interval WHERE slug = $2`, [String(daysAgo), slug]);
      }
    };
    const link = (from: string, to: string, linkSource?: string) => engine.addLink(from, to, '', '', linkSource);
    const ranked = async (opts: Partial<EnrichCandidatesOpts>) => (await engine.listEnrichCandidates({
      types: ['person'], thinThreshold: 500, order: 'owner-contact', limit: 50, ...opts,
    })).map((c) => c.slug);

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 1, { collation: 'C' }));
      else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    }, 120_000);
    afterAll(async () => { await close?.(); }, 60_000);

    beforeEach(async () => {
      for (const sql of [
        'DELETE FROM open_loops', 'DELETE FROM links',
        'DELETE FROM access_member_links', 'DELETE FROM access_member_sources', 'DELETE FROM access_group_members', 'DELETE FROM access_members',
        'DELETE FROM pages', "DELETE FROM sources WHERE id <> 'default'",
        "DELETE FROM config WHERE key = 'access.owner_member'",
      ]) await raw(sql);
    });

    /** alice-example: three meetings this week. bob-example: 200 inbound links from meetings two years old. */
    const seedAliceAndBob = async () => {
      await page('people/alice-example', 'person');
      await page('people/bob-example', 'person');
      for (const d of [1, 3, 6]) {
        await page(`meetings/standup-${d}`, 'meeting', 'Met alice-example.', d);
        await link(`meetings/standup-${d}`, 'people/alice-example');
      }
      await raw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, effective_date)
        SELECT 'default', 'meetings/old-' || g, 'meeting', 'Old ' || g, 'x', now() - interval '730 days' FROM generate_series(1, 200) g`);
      await raw(`INSERT INTO links (from_page_id, to_page_id, link_type)
        SELECT o.id, b.id, '' FROM pages o, pages b WHERE o.slug LIKE 'meetings/old-%' AND b.slug = 'people/bob-example'`);
    };

    test('a thin page with three meetings this week beats one with 200 old inbound links', async () => {
      await seedAliceAndBob();
      expect(await ranked({})).toEqual(['people/alice-example', 'people/bob-example']);
      expect(await ranked({ order: 'inbound-links' })).toEqual(['people/bob-example', 'people/alice-example']);
      const [bob] = (await engine.listEnrichCandidates({ types: ['person'], thinThreshold: 500, order: 'owner-contact', limit: 50 }))
        .filter((c) => c.slug === 'people/bob-example');
      expect(bob!.inbound_count).toBe(200);
    });

    test('evidence types, the 90-day window, mentions, open loops, the owner hop and fullness each move the rank', async () => {
      await page('memory/owner', 'person', 'The owner.');
      for (const slug of ['carol', 'dave', 'erin', 'frank', 'grace', 'heidi', 'ivan', 'judy']) await page(`people/${slug}-example`, 'person');
      await raw(`UPDATE pages SET compiled_truth = repeat('y', 400) WHERE slug = 'people/grace-example'`);
      // carol: an open loop with her. dave: linked from the owner's page.
      await raw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, summary, detector)
        VALUES ('default', 'k1', 'commitment_owed_to_me', 'people/carol-example', 'Send the deck', 'manual')`);
      await link('memory/owner', 'people/dave-example');
      // frank and grace: one meeting today each; grace's page is fuller.
      await page('meetings/today', 'meeting', 'x', 0);
      await link('meetings/today', 'people/frank-example');
      await link('meetings/today', 'people/grace-example');
      // heidi: an auto-linked mention from a conversation. ivan: a chronicle event and an email thread.
      await page('conversations/chat', 'conversation', 'x', 10);
      await link('conversations/chat', 'people/heidi-example', 'mentions');
      await page('life/events/dinner', 'event', 'x', 20);
      await page('email/thread-1', 'email', 'x', 30);
      await link('life/events/dinner', 'people/ivan-example');
      await link('email/thread-1', 'people/ivan-example');
      // judy: only a 100-day-old meeting and a recent non-interaction note, so nothing counts.
      await page('meetings/long-ago', 'meeting', 'x', 100);
      await page('notes/recent', 'note', 'x', 1);
      await link('meetings/long-ago', 'people/judy-example');
      await link('notes/recent', 'people/judy-example');

      const withOwner = await ranked({ ownerSlug: 'memory/owner', ownerSourceId: 'default' });
      const idx = (slug: string) => withOwner.indexOf(`people/${slug}-example`);
      expect(idx('ivan')).toBeLessThan(idx('frank'));
      expect(idx('frank')).toBeLessThan(idx('grace'));
      for (const close of ['carol', 'dave', 'frank', 'grace', 'heidi', 'ivan']) expect(idx(close)).toBeLessThan(idx('erin'));
      // judy has two inbound links and no counted evidence: she leads the zero-score tail on inbound links,
      // then the tail sorts by source and slug.
      expect(withOwner.slice(-3)).toEqual(['people/judy-example', 'memory/owner', 'people/erin-example']);

      // Without the owner page, dave's hop point is gone and he ties erin on score 0.
      const noOwner = await ranked({});
      expect(noOwner.indexOf('people/dave-example')).toBeGreaterThan(noOwner.indexOf('people/heidi-example'));
      expect(noOwner.indexOf('people/carol-example')).toBeLessThan(noOwner.indexOf('people/dave-example'));
    });

    test('the owner resolves only without a conflict and with a live page', async () => {
      await seedAliceAndBob();
      expect(await resolveOwnerContactAnchor(engine)).toEqual({ owner: null, reason: 'no_owner_page' });

      await page('memory/owner', 'person', 'The owner.');
      expect(await resolveOwnerContactAnchor(engine)).toEqual({ owner: { slug: 'memory/owner', source_id: 'default' } });

      // Two person pages carrying the owner's mailbox address: a conflict, so no owner.
      await raw("INSERT INTO sources (id, name, config) VALUES ('mail-a', 'mail-a', jsonb_build_object('kind', 'google', 'g_account', $1::text))", [OWNER_MAIL]);
      for (const slug of ['people/owner-example', 'people/owner-example-work']) await page(slug, 'person', 'A person.', undefined, { email: OWNER_MAIL });
      expect(await resolveOwnerContactAnchor(engine)).toEqual({ owner: null, reason: 'owner_conflict' });
      await raw("DELETE FROM pages WHERE slug LIKE 'people/owner-example%'");
      expect(await resolveOwnerContactAnchor(engine)).toEqual({ owner: { slug: 'memory/owner', source_id: 'default' } });
    });
  });
}

describe('Rust engine store', () => {
  test('refuses owner-contact with engine_capability_missing and never asks the store', async () => {
    let asked = false;
    const brain = { listEnrichCandidates: async () => { asked = true; return []; } } as unknown as StoreBrain;
    const err = await rustListEnrichCandidates(brain, { types: ['person'], thinThreshold: 500, order: 'owner-contact', limit: 5, ownerSlug: 'memory/owner', ownerSourceId: 'default' })
      .then(() => null, (e: unknown) => e as { code?: string; message?: string });
    expect(err?.code).toBe('engine_capability_missing');
    expect(err?.message).toContain('owner-contact');
    expect(asked).toBe(false);
  });
});
