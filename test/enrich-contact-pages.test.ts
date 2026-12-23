import { afterAll, beforeAll, expect, test } from 'bun:test';
import { runEnrichCore } from '../src/commands/enrich.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import {
  completeBaselineSweep, contact, createConnectorFixture, googleConfig, json, options, withGoogleAccount,
} from './helpers/connector-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, setup, teardown, source } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown);

const profile = 'Coordinates the weekly project review.';
const cardSlug = 'people/contact-example';
// The authored page sorts behind the contact when their scores tie.
const noteSlug = 'people/project-example';

test('a contact id marks an Apple contact only within its connector source', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const apple = await source(engine, { kind: 'apple-contacts' });
    for (const sourceId of [apple.id, 'default']) {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      try {
        await engine.putPage(cardSlug, { type: 'person', title: 'Contact Example', compiled_truth: 'Stub.',
          timeline: '', frontmatter: { apple_contact_id: 'record' } }, { sourceId });
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      let calls = 0;
      const result = await runEnrichCore(engine, { sourceId, model: 'test:model', workers: 1, minContextChars: 0,
        synthesizeFn: async () => { calls++; return profile; } });
      expect(result.pages_failed).toBe(0);
      expect(result.pages_enriched).toBe(calls);
      expect(calls).toBe(sourceId === apple.id ? 0 : 1);
    }
  }
}), 120_000);

for (const refresh of ['full list after token expiry', 'changed contact'] as const) {
  test(`paid profiles survive a ${refresh}`, async () => withEnv(env, async () => {
    for (const engine of engines) {
      const { id, dir } = await source(engine, googleConfig);
      const config = parseGoogleSourceConfig(googleConfig, dir);
      const card = contact('record', 'Contact Example');
      const fetch = withGoogleAccount(async url => {
        const request = new URL(url);
        if (!request.pathname.endsWith('people/me/connections')) throw new Error('Unexpected fixture route');
        if (request.searchParams.has('syncToken')) {
          if (refresh === 'full list after token expiry') return json({ error: { message: 'Sync token expired' } }, 400);
          return json({ connections: [{ ...card, organizations: [{ title: 'Coordinator' }] }], nextSyncToken: 'next' });
        }
        return json({ connections: [card], nextSyncToken: 'first' });
      });
      const sync = () => runGoogleSync(engine, id, config, options, fetch);
      await completeBaselineSweep(engine, id, sync);
      expect((await engine.getPage(cardSlug, { sourceId: id }))?.frontmatter.google_contact_id).toBe(card.resourceName);

      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      try {
        await engine.putPage(noteSlug, { type: 'person', title: 'Authored Example', compiled_truth: 'Stub.',
          timeline: '', frontmatter: {} }, { sourceId: id });
        for (const slug of [cardSlug, noteSlug]) {
          await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, source, valid_from, visibility)
            VALUES ($1, $2, $3, 'test', now(), 'world')`, [id, slug, profile]);
        }
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }

      const preview = await runEnrichCore(engine, { sourceId: id, model: 'test:model', dryRun: true, limit: 1,
        order: refresh === 'changed contact' ? 'owner-contact' : 'inbound-links', owner: null });
      let calls = 0;
      const result = await runEnrichCore(engine, { sourceId: id, model: 'test:model', workers: 1, minContextChars: 20,
        synthesizeFn: async () => { calls++; return profile; } });
      expect(result.pages_failed).toBe(0);
      expect(result.pages_enriched).toBe(calls);
      await completeBaselineSweep(engine, id, sync);

      const authored = await engine.getPage(noteSlug, { sourceId: id });
      const synced = await engine.getPage(cardSlug, { sourceId: id });
      expect(authored?.compiled_truth).toContain(profile);
      expect(synced?.frontmatter.google_contact_id).toBe(card.resourceName);
      if (refresh === 'changed contact') expect(synced?.frontmatter.role).toBe('Coordinator');
      expect([authored, synced].filter(page => page?.compiled_truth.includes(profile))).toHaveLength(calls);
      expect(preview.candidate_slugs).toEqual([noteSlug]);
    }
  }), 120_000);
}
