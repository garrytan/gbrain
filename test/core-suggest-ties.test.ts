/**
 * `gbrain core suggest` proposes at most ten pages; candidates that tie on inbound links and
 * updated_at are taken in slug order.
 * Fails when: the candidate query orders by inbound and updated_at alone, so which ten pages
 * are proposed (and which ones --apply marks) depends on heap order.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { runCore } from '../src/commands/core.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SLUGS = Array.from({ length: 24 }, (_, i) => `notes/profile-${String((i * 7) % 24).padStart(2, '0')}`);
const EXPECTED = [...SLUGS].sort().slice(0, 10);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: core suggest over tied candidates`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const suggested = async () => {
      const lines: string[] = [];
      const log = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
      try { await runCore(engine, ['suggest']); } finally { console.log = log; }
      return [...lines.join('\n').matchAll(/default:(notes\/profile-\d+)/g)].map(match => match[1]!);
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      for (const slug of SLUGS) await engine.putPage(slug, { type: 'note', title: 'Profile', compiled_truth: 'A small synthetic page that reads like a profile page.', frontmatter: {} });
      await engine.executeRaw(`UPDATE pages SET updated_at = '2026-01-15T12:00:00Z'`);
    }, 120_000);
    afterAll(async () => { await close(); });

    test('the ten candidates are the first ten tied slugs', async () => {
      expect(await suggested()).toEqual(EXPECTED);
    });

    test('rows rewritten between two calls do not change the candidates', async () => {
      await engine.executeRaw(`UPDATE pages SET title = title WHERE slug = ANY($1::text[])`, [EXPECTED.slice(0, 5)]);
      expect(await suggested()).toEqual(EXPECTED);
    });
  });
}
