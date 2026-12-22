/**
 * GST-3216 PR 1: the owner_identity doctor check warns only on real ambiguity and never prints an identifier.
 * Repo-less brains, on PGLite and Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { ownerIdentityCheck } from '../src/commands/doctor/checks/owner-identity.ts';
import { renderIdentity } from '../src/commands/identity.ts';
import { ownerIdentity } from '../src/core/identity/owner.ts';
import { linkEntityIdentity } from '../src/core/entity-identity.ts';
import { OWNER_ENTITY_RECORD_OP, recordOwnerEntityChoice } from '../src/core/identity/owner-entity-record.ts';
import { runOwnerMoveEntity } from '../src/core/facts/owner-relink.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const OWNER_MAIL = 'alice@example.com';

for (const kind of testBackends()) {
  describe(`owner_identity doctor check (${kind}, repo-less)`, () => {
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
        'DELETE FROM access_members', 'DELETE FROM facts', 'DELETE FROM op_checkpoints', 'DELETE FROM pages', "DELETE FROM sources WHERE id <> 'default'", "DELETE FROM config WHERE key = 'access.owner_member'",
      ]) await engine.executeRaw(sql);
    });

    test('a fresh keyless brain is ok and names the reserved owner page', async () => {
      const c = await ownerIdentityCheck(engine);
      expect(c.status).toBe('ok');
      expect(c.message).toContain('No owner identifier yet');
      expect(c.message).toContain('The owner page is memory/owner.');
      expect(c.details).toMatchObject({ owner_member_set: false, identifiers: 0, entity_basis: 'reserved_page' });
    });

    test('an owner with an email is ok, and the email never reaches the check', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      const c = await ownerIdentityCheck(engine);
      expect(c.status).toBe('ok');
      expect(c.details).toMatchObject({ owner_member_set: true, identifiers: 1, identifier_kinds: ['member_email'], entity_basis: 'member_page' });
      expect(JSON.stringify(c)).not.toContain(OWNER_MAIL);
    });

    test('an identifier two members claim warns, points at gbrain identity, and still prints no identifier', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await addMember(engine, 'bob-example');
      await setOwner(engine, 'owner-example');
      await engine.executeRaw("INSERT INTO access_member_links (system, external_id, member_id) VALUES ('telegram', '1001', 'owner-example'), ('slack', 'U1', 'bob-example')");
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('mail-b', 'mail-b', jsonb_build_object('kind', 'google', 'g_account', $1::text))", [OWNER_MAIL]);
      await engine.executeRaw("INSERT INTO access_member_sources (member_id, source_id) VALUES ('bob-example', 'mail-b')");
      const id = await ownerIdentity(engine);
      expect(id.conflicts.some(x => x.kind === 'identifier_shared')).toBe(true);
      const c = await ownerIdentityCheck(engine);
      expect(c.status).toBe('warn');
      expect(c.fix?.argv).toEqual(['gbrain', 'identity', '--json']);
      expect(c.fix?.consent).toEqual([]);
      expect((c.details as { identifier_shared: number }).identifier_shared).toBeGreaterThan(0);
      expect(JSON.stringify(c)).not.toContain(OWNER_MAIL);
      expect(renderIdentity(id)).toContain(`Conflict: ${OWNER_MAIL} is claimed by`);
    });

    test('two person pages carrying the owner email are ok: each counts as the owner', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('mail-a', 'mail-a', jsonb_build_object('kind', 'google', 'g_account', $1::text))", [OWNER_MAIL]);
      for (const slug of ['people/alice-example', 'people/alice-example-work']) {
        await engine.putPage(slug, { type: 'person', title: 'Alice Example', compiled_truth: 'A person.', frontmatter: { email: OWNER_MAIL } });
      }
      const c = await ownerIdentityCheck(engine);
      expect(c.status).toBe('ok');
      expect(c.details).toMatchObject({ several_pages: true, entity_basis: 'reserved_page' });
      expect(c.message).toContain('2 person pages carry an owner email; each counts as the owner.');
      expect(JSON.stringify(c)).not.toContain(OWNER_MAIL);
    });

    test('an unloadable schema pack warns instead of reporting ok', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('mail-a', 'mail-a', jsonb_build_object('kind', 'google', 'g_account', $1::text))", [OWNER_MAIL]);
      await engine.setConfig('schema_pack', 'unavailable-fixture');
      try {
        const c = await ownerIdentityCheck(engine);
        expect(c.status).toBe('warn');
        expect(c.details).toMatchObject({ person_types_unavailable: true });
        expect(c.message).toContain('person types could not be loaded');
      } finally {
        await engine.executeRaw("DELETE FROM config WHERE key = 'schema_pack'");
      }
    });

    test('an owner entity flip warns read-only with move-entity fix.argv and clears after moving', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('mail-a', 'mail-a', jsonb_build_object('kind', 'google', 'g_account', $1::text))", [OWNER_MAIL]);
      const before = await ownerIdentity(engine);
      await recordOwnerEntityChoice(engine, 'mail-a', before, 'memory/owner');
      const cpBefore = await engine.executeRaw<{ completed_keys: unknown }>('SELECT completed_keys FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [OWNER_ENTITY_RECORD_OP, 'mail-a']);
      // Flip: add a person page in mail-a carrying the owner email.
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'mail-a' });
      const c = await ownerIdentityCheck(engine);
      expect(c.status).toBe('warn');
      expect(c.details).toMatchObject({
        owner_entity_changed: [{
          source_id: 'mail-a',
          from_entity: 'memory/owner',
          to_entity: 'people/alice-example',
          from_basis: 'reserved_page',
          to_basis: 'identifier_page',
        }],
      });
      expect(c.fix?.argv).toEqual(['gbrain', 'facts', 'relink', '--owner', '--move-entity', '--source', 'mail-a', '--json']);
      expect(c.fix?.consent).toEqual([]);
      expect(JSON.stringify(c)).not.toContain(OWNER_MAIL);
      // Strictly read-only: doctor never mutates the recorded owner entity checkpoint.
      const cpAfter = await engine.executeRaw<{ completed_keys: unknown }>('SELECT completed_keys FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [OWNER_ENTITY_RECORD_OP, 'mail-a']);
      expect(cpAfter).toEqual(cpBefore);
      // Applying the previewed move advances the empty owner record and clears the doctor warning.
      const preview = await runOwnerMoveEntity(engine, { engine: engine.kind } as never, { sourceId: 'mail-a' });
      expect(preview.advance_empty_record).toBe(true);
      await runOwnerMoveEntity(engine, { engine: engine.kind } as never, { sourceId: 'mail-a', apply: true, expect: preview.preview_hash });
      const cleared = await ownerIdentityCheck(engine);
      expect(cleared.status).toBe('ok');
      expect((cleared.details as Record<string, unknown>).owner_entity_changed).toBeUndefined();
    });

    test('when both an identifier conflict and an entity flip exist, doctor points at gbrain identity first', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await addMember(engine, 'bob-example');
      await setOwner(engine, 'owner-example');
      await engine.executeRaw("INSERT INTO access_member_links (system, external_id, member_id) VALUES ('telegram', '1001', 'owner-example'), ('slack', 'U1', 'bob-example')");
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('mail-b', 'mail-b', jsonb_build_object('kind', 'google', 'g_account', $1::text))", [OWNER_MAIL]);
      await engine.executeRaw("INSERT INTO access_member_sources (member_id, source_id) VALUES ('bob-example', 'mail-b')");
      const id = await ownerIdentity(engine);
      await recordOwnerEntityChoice(engine, 'default', id, 'memory/owner');
      const c = await ownerIdentityCheck(engine);
      expect(c.status).toBe('warn');
      expect(c.fix?.argv).toEqual(['gbrain', 'identity', '--json']);
      expect((c.details as { owner_entity_changed?: unknown[] }).owner_entity_changed).toHaveLength(1);
      expect(JSON.stringify(c)).not.toContain(OWNER_MAIL);
    });

    test('pre-upgrade split derived facts on an alternate owner page warn read-only without a checkpoint record', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('mail-split', 'mail-split', jsonb_build_object('kind', 'google', 'g_account', $1::text))", [OWNER_MAIL]);
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'mail-split' });
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, source, source_markdown_slug, row_num) VALUES ('mail-split', 'memory/owner', 'I live in Austin.', 'cli:extract-conversation-facts', 'emails/e1', 1)",
      );
      const c = await ownerIdentityCheck(engine);
      expect(c.status).toBe('warn');
      expect(c.details).toMatchObject({
        owner_entity_changed: [expect.objectContaining({ source_id: 'mail-split', from_entity: 'memory/owner', to_entity: 'people/alice-example' })],
      });
      expect(c.fix?.argv).toEqual(['gbrain', 'facts', 'relink', '--owner', '--move-entity', '--source', 'mail-split', '--json']);
    });

    test('rebound source resolves its current owner via sourceIdentity consistently with move-entity', async () => {
      await addMember(engine, 'alice-example', { email: OWNER_MAIL });
      await addMember(engine, 'bob-example', { email: 'bob@example.com' });
      await setOwner(engine, 'alice-example');
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('mail-rebind', 'mail-rebind', jsonb_build_object('kind', 'google', 'g_account', 'bob@example.com'))");
      await engine.executeRaw("INSERT INTO access_member_sources (member_id, source_id) VALUES ('bob-example', 'mail-rebind')");
      const aliceId = await ownerIdentity(engine, { member: 'alice-example' });
      await recordOwnerEntityChoice(engine, 'mail-rebind', aliceId, 'memory/members/alice-example');
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'mail-rebind' });
      // Source belongs to bob-example now; alice-example's stale record must not trigger an unfixable flip warning on mail-rebind.
      const c = await ownerIdentityCheck(engine);
      expect(c.status).toBe('ok');
    });

    test('#12053: doctor owner_identity stays ok and does not recommend moving facts off the owner page when a connector copy is group canonical', async () => {
      await addMember(engine, 'owner-example', { email: OWNER_MAIL });
      await setOwner(engine, 'owner-example');
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('mail-a', 'mail-a', jsonb_build_object('kind', 'google', 'g_account', $1::text))", [OWNER_MAIL]);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('contacts-a', 'contacts-a', '{"kind":"apple-contacts","owner_only":true}'::jsonb)`);
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('cal-a', 'cal-a', '{}'::jsonb)");
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Owner.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'default' });
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Google card.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'mail-a' });
      await engine.putPage('contacts/apple/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Apple contact.', frontmatter: { email: OWNER_MAIL } }, { sourceId: 'contacts-a' });
      await engine.putPage('contacts/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Calendar stub.', frontmatter: { email: OWNER_MAIL, canonical_page: 'people/alice-example' } }, { sourceId: 'cal-a' });

      const initial = await ownerIdentity(engine);
      await recordOwnerEntityChoice(engine, 'default', initial, 'people/alice-example');

      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'people/alice-example', sourceId: 'mail-a', canonical: true, establishedBy: 'dedupe:confirm' });
      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'people/alice-example', sourceId: 'default', canonical: false, establishedBy: 'dedupe:confirm' });
      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'contacts/apple/alice-example', sourceId: 'contacts-a', canonical: false, establishedBy: 'apple-contacts' });
      await linkEntityIdentity(engine, { entityId: 'owner-group-12053', slug: 'contacts/alice-example', sourceId: 'cal-a', canonical: false, establishedBy: 'dedupe:confirm' });

      const c = await ownerIdentityCheck(engine);
      expect(c.status).toBe('ok');
      expect(c.details).toMatchObject({ entity_basis: 'identifier_page' });
      expect((c.details as Record<string, unknown>).owner_entity_changed).toBeUndefined();
      expect(c.message).toContain('The owner page is people/alice-example.');
    });
  });
}
