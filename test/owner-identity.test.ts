/**
 * GST-3216 PR 1: the owner identity is derived from stored state, never from a name, and never merges two members.
 * Repo-less brains (no git checkout), on PGLite and Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, setMemberEmail } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { ownerIdentity, RESERVED_OWNER_SLUG } from '../src/core/identity/owner.ts';
import { linkEntityIdentity } from '../src/core/entity-identity.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const OWNER_MAIL = 'alice@example.com';

async function googleSource(engine: BrainEngine, id: string, account: string) {
  await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ($1, $1, jsonb_build_object('kind', 'google', 'g_account', $2::text))", [id, account]);
}

async function person(engine: BrainEngine, slug: string, title: string, frontmatter: Record<string, unknown> = {}) {
  await engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} is a person.`, frontmatter });
}

for (const kind of testBackends()) {
  describe(`owner identity (${kind}, repo-less)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    }, 120_000);
    afterAll(async () => { await close?.(); }, 60_000);

    beforeEach(async () => {
      for (const sql of [
        'DELETE FROM access_member_links', 'DELETE FROM access_member_sources', 'DELETE FROM access_group_members',
        'DELETE FROM access_members', "DELETE FROM pages", "DELETE FROM sources WHERE id <> 'default'", "DELETE FROM config WHERE key = 'access.owner_member'",
      ]) await engine.executeRaw(sql);
    });

    test('a personal brain with no members: the Google account proves the owner page by its email', async () => {
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      await person(engine, 'people/alice-example', 'Alice Example', { email: OWNER_MAIL });
      await person(engine, 'people/bob-example', 'Bob Example', { email: 'bob@example.com' });
      const id = await ownerIdentity(engine);
      expect(id.member).toBeNull();
      expect(id.identifiers).toEqual([{ kind: 'google_account', value: OWNER_MAIL, source_id: 'mail-a' }]);
      expect(id.entity).toEqual({ slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' });
      expect(id.conflicts).toEqual([]);
    });

    test('a name alone never proves the owner: a same-name page without the email is not chosen', async () => {
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      await person(engine, 'people/alice-example', 'Alice Example');
      await person(engine, 'people/alice-example-2', 'alice@example.com');
      const id = await ownerIdentity(engine);
      expect(id.entity).toEqual({ slug: RESERVED_OWNER_SLUG, source_id: null, basis: 'reserved_page' });
    });

    test('no identifiers at all: the reserved page, with nothing to conflict', async () => {
      await person(engine, 'people/alice-example', 'Alice Example', { email: OWNER_MAIL });
      const id = await ownerIdentity(engine);
      expect(id).toEqual({ member: null, identifiers: [], entity: { slug: RESERVED_OWNER_SLUG, source_id: null, basis: 'reserved_page' }, pages: [], conflicts: [], skipped_sources: [] });
    });

    test('an owner member falls back to its own member page and carries its email and links', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      await engine.executeRaw("INSERT INTO access_member_links (system, external_id, member_id) VALUES ('telegram', '1001', 'owner-example')");
      const id = await ownerIdentity(engine);
      expect(id.member).toBe('owner-example');
      expect(id.identifiers).toEqual([{ kind: 'member_email', value: OWNER_MAIL }, { kind: 'member_link', system: 'telegram', value: '1001' }]);
      expect(id.entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });
    });

    test('a company brain: an unbound mailbox is nobody\'s, and a bound one belongs only to its member', async () => {
      await addMember(engine, 'alice-example');
      await addMember(engine, 'bob-example');
      await setOwner(engine, 'alice-example');
      await googleSource(engine, 'team-mail', 'team@example.com');
      await googleSource(engine, 'bob-mail', 'bob@example.com');
      await bindMemberSource(engine, 'bob-example', 'bob-mail');
      const alice = await ownerIdentity(engine);
      expect(alice.identifiers).toEqual([]);
      expect(alice.skipped_sources).toEqual([
        { source_id: 'bob-mail', reason: 'bound_to_other_member' },
        { source_id: 'team-mail', reason: 'unbound_on_shared_brain' },
      ]);
      const bob = await ownerIdentity(engine, { member: 'bob-example' });
      expect(bob.identifiers).toEqual([{ kind: 'google_account', value: 'bob@example.com', source_id: 'bob-mail' }]);
      expect(bob.entity.slug).toBe('memory/members/bob-example');
    });

    test('an identifier two members claim counts for neither', async () => {
      await addMember(engine, 'alice-example', { email: OWNER_MAIL });
      await addMember(engine, 'bob-example');
      await setOwner(engine, 'alice-example');
      await googleSource(engine, 'bob-mail', OWNER_MAIL);
      await bindMemberSource(engine, 'bob-example', 'bob-mail');
      await person(engine, 'people/alice-example', 'Alice Example', { email: OWNER_MAIL });
      for (const m of ['alice-example', 'bob-example']) {
        const id = await ownerIdentity(engine, { member: m });
        expect(id.identifiers).toEqual([]);
        expect(id.conflicts).toEqual([{ kind: 'identifier_shared', value: OWNER_MAIL, members: ['alice-example', 'bob-example'] }]);
        expect(id.entity.basis).toBe('member_page');
      }
    });

    test('several pages carrying an owner email all count as the owner, and the entity falls back with no conflict', async () => {
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      await person(engine, 'people/alice-example', 'Alice Example', { email: OWNER_MAIL });
      await person(engine, 'people/alice-old', 'Alice Old', { emails: ['old@example.com', OWNER_MAIL] });
      const id = await ownerIdentity(engine);
      expect(id.entity.basis).toBe('reserved_page');
      expect(id.pages).toEqual([{ slug: 'people/alice-example', source_id: 'default' }, { slug: 'people/alice-old', source_id: 'default' }]);
      expect(id.conflicts).toEqual([]);
    });

    test('an owner member whose email sits on directory pages and a contact card: the member page, no one picks', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      for (const slug of ['network/alice-example', 'cohorts/2026/alice-example', 'contacts/alice-example']) await person(engine, slug, 'Alice Example', { email: OWNER_MAIL });
      const id = await ownerIdentity(engine);
      expect(id.entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });
      expect(id.pages.map(p => p.slug)).toEqual(['cohorts/2026/alice-example', 'contacts/alice-example', 'network/alice-example']);
      expect(id.conflicts).toEqual([]);
    });

    test('connector-built copies of the owner card beside a curated page: the curated page is the owner page', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('contacts-a', 'contacts-a', '{\"kind\":\"apple-contacts\"}'::jsonb)");
      await person(engine, 'people/alice-example', 'Alice Example', { email: OWNER_MAIL });
      const card = { type: 'person' as const, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', frontmatter: { email: OWNER_MAIL } };
      await engine.putPage('people/alice-example', card, { sourceId: 'mail-a' });
      await engine.putPage('contacts/alice-example', card, { sourceId: 'contacts-a' });
      const before = await engine.executeRaw<{ source_id: string; content_hash: string }>('SELECT source_id, content_hash FROM pages ORDER BY source_id');
      const id = await ownerIdentity(engine);
      expect(id.entity).toEqual({ slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' });
      expect(id.pages.map(p => `${p.source_id}:${p.slug}`).sort()).toEqual(['contacts-a:contacts/alice-example', 'default:people/alice-example', 'mail-a:people/alice-example']);
      expect(id.conflicts).toEqual([]);
      expect(await engine.executeRaw('SELECT source_id, content_hash FROM pages ORDER BY source_id')).toEqual(before);
    });

    test('only connector-built copies carry the owner email: the member page, no one picks', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('contacts-a', 'contacts-a', '{\"kind\":\"apple-contacts\"}'::jsonb)");
      const card = { type: 'person' as const, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', frontmatter: { email: OWNER_MAIL } };
      await engine.putPage('people/alice-example', card, { sourceId: 'mail-a' });
      await engine.putPage('contacts/alice-example', card, { sourceId: 'contacts-a' });
      const id = await ownerIdentity(engine);
      expect(id.entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });
      expect(id.pages).toHaveLength(2);
    });

    test('the owner picture follows edits at once (no cache)', async () => {
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      expect((await ownerIdentity(engine)).entity.basis).toBe('reserved_page');
      await person(engine, 'people/alice-example', 'Alice Example', { email: OWNER_MAIL });
      expect((await ownerIdentity(engine)).entity.basis).toBe('identifier_page');
    });

    test('setMemberEmail on the owner adds the identifier', async () => {
      await addMember(engine, 'owner-example');
      await setOwner(engine, 'owner-example');
      expect((await ownerIdentity(engine)).identifiers).toEqual([]);
      await setMemberEmail(engine, 'owner-example', OWNER_MAIL);
      expect((await ownerIdentity(engine)).identifiers).toEqual([{ kind: 'member_email', value: OWNER_MAIL }]);
    });

    test('an account stored with capitals still proves the page that spells it the same way', async () => {
      await googleSource(engine, 'mail-a', 'Alice@Example.com');
      await person(engine, 'people/alice-example', 'Alice Example', { email: 'Alice@Example.com' });
      const id = await ownerIdentity(engine);
      expect(id.identifiers).toEqual([{ kind: 'google_account', value: OWNER_MAIL, source_id: 'mail-a' }]);
      expect(id.entity).toEqual({ slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' });
    });

    test('pages titled like the owner email never crowd out the pages that carry it', async () => {
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      for (let i = 0; i < 55; i++) await person(engine, `a-title/flood-${String(i).padStart(2, '0')}`, OWNER_MAIL);
      await person(engine, 'people/alice-example', 'Alice Example', { email: OWNER_MAIL });
      await person(engine, 'people/alice-work', 'Alice Work', { email: OWNER_MAIL });
      const id = await ownerIdentity(engine);
      expect(id.pages).toEqual([{ slug: 'people/alice-example', source_id: 'default' }, { slug: 'people/alice-work', source_id: 'default' }]);
    }, 60_000);

    test('an unloadable schema pack is reported, not answered silently', async () => {
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      await person(engine, 'people/alice-example', 'Alice Example', { email: OWNER_MAIL });
      await engine.setConfig('schema_pack', 'unavailable-fixture');
      try {
        const id = await ownerIdentity(engine);
        expect(id.degraded).toBe('person_types_unavailable');
        expect(id.entity.basis).toBe('reserved_page');
      } finally {
        await engine.executeRaw("DELETE FROM config WHERE key = 'schema_pack'");
      }
      expect((await ownerIdentity(engine)).degraded).toBeUndefined();
    });

    test('#10936: non-connector contact stub with canonical_page pointing to the owner page does not break owner resolution', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('apple-calendar', 'apple-calendar', '{}'::jsonb)");
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Canonical owner page.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'default' });
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Google copy.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'mail-a' });
      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Calendar attendee stub.', frontmatter: { email: OWNER_MAIL, canonical_page: 'people/alice-example' } }, { sourceId: 'apple-calendar' });

      const id = await ownerIdentity(engine);
      expect(id.entity).toEqual({ slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' });
      expect(id.pages.map(p => p.source_id + ':' + p.slug).sort()).toEqual([
        'apple-calendar:contacts/alice-example',
        'default:people/alice-example',
        'mail-a:people/alice-example',
      ]);
    });

    test('#10936: source-qualified canonical_page, redirect_to, and non-canonical entity_identities skip stubs safely; cycles and unverified targets stay ambiguous', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('cal-a', 'cal-a', '{}'::jsonb)");
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Canonical.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'default' });

      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Stub.', frontmatter: { email: OWNER_MAIL, canonical_page: 'default:people/alice-example' } }, { sourceId: 'cal-a' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' });

      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Stub.', frontmatter: { email: OWNER_MAIL, redirect_to: 'default:people/alice-example' } }, { sourceId: 'cal-a' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' });

      // Same-source bare redirect_to resolves; cross-source bare redirect_to stays ambiguous
      await engine.putPage('contacts/alice-local-redirect', { type: 'person', title: 'Alice Example', compiled_truth: 'Local stub.', frontmatter: { email: OWNER_MAIL, redirect_to: 'people/alice-example' } }, { sourceId: 'default' });
      await engine.deletePage('contacts/alice-example', { sourceId: 'cal-a' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' });
      await engine.deletePage('contacts/alice-local-redirect', { sourceId: 'default' });

      // Chain ending in unresolved external target (B -> A -> missing) must NOT promote A
      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'B.', frontmatter: { email: OWNER_MAIL, canonical_page: 'default:people/alice-example' } }, { sourceId: 'cal-a' });
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A.', frontmatter: { email: OWNER_MAIL, redirect_to: 'people/missing-page' } }, { sourceId: 'default' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Canonical.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'default' });

      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Stub.', frontmatter: { email: OWNER_MAIL, canonical_page: 'people/someone-else' } }, { sourceId: 'cal-a' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });

      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A.', frontmatter: { email: OWNER_MAIL, canonical_page: 'cal-a:contacts/alice-example' } }, { sourceId: 'default' });
      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'B.', frontmatter: { email: OWNER_MAIL, canonical_page: 'default:people/alice-example' } }, { sourceId: 'cal-a' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });

      // Disconnected cycle A <-> B alongside independent C must NOT elect C
      await engine.putPage('people/alice-independent', { type: 'person', title: 'Alice Example', compiled_truth: 'C.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'default' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });
      await engine.deletePage('people/alice-independent', { sourceId: 'default' });

      // Contradictory stub: valid canonical_page -> A AND unresolved redirect_to -> missing must stay ambiguous
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Canonical.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'default' });
      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Contradictory.', frontmatter: { email: OWNER_MAIL, canonical_page: 'default:people/alice-example', redirect_to: 'people/missing-page' } }, { sourceId: 'cal-a' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });
      await engine.deletePage('contacts/alice-example', { sourceId: 'cal-a' });

      // Bare self-slug canonical_page on default:people/alice-example must NOT demote it to cal-a:people/alice-example
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Canonical.', frontmatter: { email: OWNER_MAIL, canonical_page: 'people/alice-example' } }, { sourceId: 'default' });
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Other source.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'cal-a' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });
    });

    test('#10936: overflow past candidate cap (>50 email matches) declines to elect an identifier_page', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      await engine.putPage('people/alice-00', { type: 'person', title: 'Alice Example', compiled_truth: 'Canonical.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'default' });
      for (let i = 1; i <= 49; i++) {
        const slug = `contacts/alice-${String(i).padStart(2, '0')}`;
        await engine.putPage(slug, { type: 'person', title: 'Alice Example', compiled_truth: 'Stub.', frontmatter: { email: OWNER_MAIL, canonical_page: 'people/alice-00' } }, { sourceId: 'default' });
      }
      // Independent 51st match beyond the 50-row cap
      await engine.putPage('zzz/alice-independent', { type: 'person', title: 'Alice Example', compiled_truth: 'Independent.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'default' });
      const id = await ownerIdentity(engine);
      expect(id.entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });
    });

    test('#12053: connector-source canonical in owner identity group is transparent while non-connector external canonicals still fail closed', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      await googleSource(engine, 'mail-a', OWNER_MAIL);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('contacts-a', 'contacts-a', '{"kind":"apple-contacts","owner_only":true}'::jsonb)`);
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('cal-a', 'cal-a', '{}'::jsonb)");
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('wiki-a', 'wiki-a', '{}'::jsonb)");

      // Exact 4-page reproduction: default owner page, google connector canonical, apple-contacts copy, calendar stub with canonical_page
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Owner page.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'default' });
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Google card.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'mail-a' });
      await engine.putPage('contacts/apple/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Apple contact.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'contacts-a' });
      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Calendar stub.', frontmatter: { email: OWNER_MAIL, canonical_page: 'people/alice-example' } }, { sourceId: 'cal-a' });

      // Step 1 state: cal-a + mail-a grouped with mail-a canonical, default not yet joined
      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'people/alice-example', sourceId: 'mail-a', canonical: true, establishedBy: 'dedupe:confirm' });
      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'contacts/alice-example', sourceId: 'cal-a', canonical: false, establishedBy: 'dedupe:confirm' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' });

      // Step 2 state: all four pages in one identity group while connector page mail-a is still canonical
      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'people/alice-example', sourceId: 'default', canonical: false, establishedBy: 'dedupe:confirm' });
      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'contacts/apple/alice-example', sourceId: 'contacts-a', canonical: false, establishedBy: 'apple-contacts' });
      const resolved = await ownerIdentity(engine);
      expect(resolved.entity).toEqual({ slug: 'people/alice-example', source_id: 'default', basis: 'identifier_page' });
      expect(resolved.pages.map(p => `${p.source_id}:${p.slug}`).sort()).toEqual([
        'cal-a:contacts/alice-example',
        'contacts-a:contacts/apple/alice-example',
        'default:people/alice-example',
        'mail-a:people/alice-example',
      ]);

      // Two non-connector pages under a connector canonical with NO copy pointer must still stay ambiguous
      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'No pointer.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'cal-a' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });

      // Restore canonical_page on cal-a, then move group canonical to a non-connector external page (no owner email):
      // #10936 fail-closed safety MUST reject electing default:people/alice-example.
      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Calendar stub.', frontmatter: { email: OWNER_MAIL, canonical_page: 'people/alice-example' } }, { sourceId: 'cal-a' });
      await engine.putPage('people/alice-external', { type: 'person', title: 'Alice External', compiled_truth: 'External non-connector canonical.', frontmatter: {} }, { sourceId: 'wiki-a' });
      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'people/alice-external', sourceId: 'wiki-a', canonical: true, establishedBy: 'dedupe:confirm' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });

      // Contradictory stub under a connector canonical (valid canonical_page + unresolved redirect_to) must stay ambiguous
      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'people/alice-example', sourceId: 'mail-a', canonical: true, establishedBy: 'dedupe:confirm' });
      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Contradictory.', frontmatter: { email: OWNER_MAIL, canonical_page: 'people/alice-example', redirect_to: 'people/missing-page' } }, { sourceId: 'cal-a' });
      expect((await ownerIdentity(engine)).entity).toEqual({ slug: 'memory/members/owner-example', source_id: null, basis: 'member_page' });
    });
  });
}
