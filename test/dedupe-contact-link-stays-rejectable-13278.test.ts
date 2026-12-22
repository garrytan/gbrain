/**
 * #13278: a link a contacts source made by itself stays in `gbrain dedupe --preview`, so `gbrain dedupe reject <id>` can
 * take a wrong one back (docs/guides/apple-contacts.md); a pair the owner linked by hand stays out of the preview (#11863).
 * PGLite, plus Postgres when DATABASE_URL is set. Synthetic names and .invalid addresses only.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { linkContactPage } from '../src/core/apple-contacts/identity-match.ts';
import { linkEntityIdentity, listEntityIdentities } from '../src/core/entity-identity.ts';
import { runDedupe } from '../src/commands/dedupe.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

interface Group { id: string; members: Array<{ source_id: string; slug: string }> }

for (const backend of testBackends()) describe(`a link a contacts source made can be rejected from the preview (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL! : undefined));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('ac','ac','{"kind":"apple-contacts","owner_only":true,"federated":false}'::jsonb),
      ('gc','gc','{"kind":"google"}'::jsonb), ('people-b','people-b','{}'::jsonb) ON CONFLICT DO NOTHING`);
  }, 120_000);
  afterAll(async () => { await close(); });

  const page = (slug: string, title: string, email: string, sourceId = 'default') =>
    engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} notes.`, timeline: '', frontmatter: { email } } as never, { sourceId } as never);
  const linkOf = async (slug: string, sourceId: string) =>
    (await listEntityIdentities(engine, { slug, slugSourceId: sourceId })).find(m => m.slug === slug && m.source_id === sourceId)?.established_by ?? null;
  async function dedupe(args: string[]): Promise<string> {
    const lines: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    try { await runDedupe(engine, args); } finally { spy.mockRestore(); }
    return lines.join('\n');
  }
  const groupOf = async (slug: string) =>
    (JSON.parse(await dedupe(['--preview', '--json'])).groups as Group[]).find(g => g.members.some(m => m.slug === slug));

  for (const [origin, sourceId, name] of [['apple-contacts', 'ac', 'alice'], ['google-contacts', 'gc', 'bob']] as const) {
    test(`${origin}: the linked pair is listed, reject removes the link, and the next sync leaves the pair apart`, async () => {
      const email = `${name}@example.invalid`;
      const title = `${name[0]!.toUpperCase()}${name.slice(1)} Example`;
      const contact = `contacts/${name}-example`;
      const sync = () => linkContactPage(engine, sourceId, contact, [email], [], '1', { origin });
      await page(`people/${name}-example`, title, email);
      await page(contact, title, email, sourceId);
      expect(await sync()).toMatchObject({ outcome: 'one', linked: true });
      expect(await linkOf(contact, sourceId)).toBe(origin);

      const pair = await groupOf(contact);
      expect(pair?.members.map(m => `${m.source_id}:${m.slug}`).sort()).toEqual([`${sourceId}:${contact}`, `default:people/${name}-example`].sort());
      await dedupe(['reject', pair!.id]);
      expect(await linkOf(contact, sourceId)).toBeNull();
      expect(await linkOf(`people/${name}-example`, 'default')).toBeNull();
      expect(await sync()).toMatchObject({ outcome: 'different', linked: false });
      expect(await groupOf(contact)).toBeUndefined();
    }, 60_000);
  }

  test('a pair the owner linked by hand stays out of the preview', async () => {
    await page('people/carol-example', 'Carol Example', 'carol@example.invalid');
    await page('people/carol-example', 'Carol Example', 'carol@example.invalid', 'people-b');
    expect(await groupOf('people/carol-example')).toBeDefined();
    for (const sourceId of ['default', 'people-b']) await linkEntityIdentity(engine, { entityId: 'person/carol-example', slug: 'people/carol-example', sourceId, establishedBy: 'manual' });
    expect(await groupOf('people/carol-example')).toBeUndefined();
  }, 60_000);
});
