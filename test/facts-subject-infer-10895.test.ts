/**
 * #10895 (part 2): French elided speaker labels ("L'utilisateur ...") do not
 * veto entity linking when no page matches them, while real entity pages whose
 * title matches an elided form still resolve and compete first.
 *
 * 1. Protects: French facts starting with "L'utilisateur" / "L’utilisateur" link
 *    to the single named entity; capitalized elided names ("L'Oréal") and
 *    camelCase brands ("L'iPhone") still compete; a real entity page named
 *    "L'atelier" still resolves and competes because the check lives in
 *    isNonName AFTER entity resolution.
 * 2. Fails when: "L'utilisateur" vetoes linking as ambiguous, or when filtering
 *    happens before entity resolution and hides a real "L'atelier" page.
 * 3. Why existing coverage misses it: facts-subject-infer*.test.ts only covers
 *    English speaker labels ("User", "Assistant").
 * Synthetic data only; PGLite always, Postgres when DATABASE_URL is set (testBackends).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { inferFactSubject } from '../src/core/facts/subject-infer.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const backends = testBackends();
const engines: Array<{ backend: string; engine: BrainEngine }> = [];
let closePostgres: (() => Promise<void>) | undefined;

const page = (engine: BrainEngine, slug: string, title: string, type: string, sourceId = 'default', aliases?: string[]) =>
  importFromContent(
    engine,
    slug,
    '---\ntitle: "' + title + '"\ntype: ' + type + (aliases?.length ? '\naliases:\n' + aliases.map(a => '  - "' + a + '"').join('\n') : '') + '\nfacts_backstop: false\n---\n\n# ' + title + '\n',
    { noEmbed: true, sourceId },
  );

beforeAll(async () => {
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    engines.push({ backend: 'pglite', engine });
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push({ backend: 'postgres', engine: pg.engine });
    closePostgres = pg.close;
  }
  for (const { engine } of engines) {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-a', 'source-a') ON CONFLICT DO NOTHING");
    for (const sourceId of ['default', 'source-a']) {
      await page(engine, 'people/alice-example', 'Alice Example', 'person', sourceId);
      await page(engine, 'companies/acme-example', 'Acme Example', 'company', sourceId);
    }
    // Real entity page matching an elided lowercase word: must resolve BEFORE isNonName runs.
    await page(engine, 'companies/latelier', "L'atelier", 'company', 'source-a', ["L'atelier"]);
  }
}, 120_000);

afterAll(async () => {
  for (const { engine } of engines) await engine.disconnect();
  await closePostgres?.();
});

const ACME = 'companies/acme-example';
const ALICE = 'people/alice-example';
const LATELIER = 'companies/latelier';

describe('#10895 part 2: French elided speaker labels in subject inference', () => {
  for (const backend of backends) {
    const engineFor = () => engines.find(e => e.backend === backend)!.engine;
    for (const mode of ['relink', 'write'] as const) {
      test('[' + backend + '] ' + mode + ': links facts opened by French elided speaker labels', async () => {
        for (const fact of [
          "L'utilisateur a choisi Acme Example.",
          'L’utilisateur a choisi Acme Example.',
          "l'utilisateur a choisi Acme Example.",
          'l’utilisateur a choisi Acme Example.',
          "L'assistant a recommandé Acme Example.",
        ]) {
          const result = await inferFactSubject(engineFor(), 'default', { fact, mode });
          expect(result).toEqual({ slug: ACME, via: 'mention' });
        }
      });

      test('[' + backend + '] ' + mode + ': elided speaker label does not veto page-scoped inference', async () => {
        const result = await inferFactSubject(engineFor(), 'default', {
          fact: "L'utilisateur a confirmé la date.",
          pageSlug: ALICE,
          mode,
        });
        expect(result).toEqual({ slug: ALICE, via: 'page' });
      });

      test('[' + backend + '] ' + mode + ': capitalized proper names and camelCase brands after L\x27 still compete', async () => {
        for (const fact of [
          "L'Oréal a choisi Acme Example.",
          "L'Oreal a choisi Acme Example.",
          "L'iPhone a remplacé Acme Example.",
        ]) {
          const result = await inferFactSubject(engineFor(), 'default', { fact, mode });
          expect(result).toMatchObject({ slug: null, reason: 'ambiguous' });
        }
      });

      test('[' + backend + '] ' + mode + ': real entity page matching L\x27<lowercase> resolves and competes before isNonName', async () => {
        const solo = await inferFactSubject(engineFor(), 'source-a', {
          fact: "L'atelier a lancé une offre.",
          mode,
        });
        expect(solo).toEqual({ slug: LATELIER, via: 'mention' });

        const competing = await inferFactSubject(engineFor(), 'source-a', {
          fact: "L'atelier a choisi Acme Example.",
          mode,
        });
        expect(competing.slug).toBeNull();
        if (competing.slug !== null) throw new Error('expected ambiguous result');
        expect(competing.reason).toBe('ambiguous');
        expect(competing.resolved.sort()).toEqual([ACME, LATELIER]);
      });
    }
  }
});
