/**
 * #10895 (part 2): French elided speaker labels ("L'utilisateur ...") do not
 * veto entity linking when no page matches them, while unknown French titles
 * ("L'atelier") still compete and real entity pages matching a speaker label
 * still resolve and compete first.
 *
 * 1. Protects: French facts starting with "L'utilisateur" / "L’utilisateur" /
 *    "L'assistant" link to the single named entity; unknown elided titles such
 *    as "L'atelier", capitalized names ("L'Oréal"), and camelCase brands
 *    ("L'iPhone") still compete; a real entity page matching "L'utilisateur"
 *    still resolves and competes because the check lives in isNonName AFTER
 *    entity resolution.
 * 2. Fails when: "L'utilisateur" vetoes linking as ambiguous, an unknown French
 *    elided title like "L'atelier" is wrongly ignored and misattributed, or
 *    filtering happens before entity resolution and hides a real page.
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
    // Real entity pages matching French speaker labels with straight and curly apostrophes:
    // must resolve BEFORE isNonName runs regardless of which apostrophe the fact uses.
    await page(engine, 'companies/lutilisateur', "L'utilisateur", 'company', 'source-a', ["L'utilisateur"]);
    await page(engine, 'companies/lassistant', 'L’assistant', 'company', 'source-a', ['L’assistant']);
  }
}, 120_000);

afterAll(async () => {
  for (const { engine } of engines) await engine.disconnect();
  await closePostgres?.();
});

const ACME = 'companies/acme-example';
const ALICE = 'people/alice-example';
const LUTILISATEUR = 'companies/lutilisateur';
const LASSISTANT = 'companies/lassistant';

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
          "L'utilisatrice a choisi Acme Example.",
          "L'assistant a recommandé Acme Example.",
          "L'assistante a recommandé Acme Example.",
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

      test('[' + backend + '] ' + mode + ': unknown French elided titles and capitalized names still compete', async () => {
        for (const fact of [
          "L'atelier a remplacé Acme Example.",
          '«L’atelier» a cessé de paraître chez Acme Example.',
          "L'Oréal a choisi Acme Example.",
          "L'Oreal a choisi Acme Example.",
          "L'iPhone a remplacé Acme Example.",
        ]) {
          const result = await inferFactSubject(engineFor(), 'default', { fact, mode });
          expect(result).toMatchObject({ slug: null, reason: 'ambiguous' });
        }
      });

      test('[' + backend + '] ' + mode + ': @handles matching speaker labels still compete as mentions', async () => {
        for (const fact of [
          '@utilisatrice a remplacé Acme Example.',
          '@utilisateur a remplacé Acme Example.',
          '@assistant a recommandé Acme Example.',
        ]) {
          const result = await inferFactSubject(engineFor(), 'default', { fact, mode });
          expect(result).toMatchObject({ slug: null, reason: 'ambiguous' });
        }
      });

      test('[' + backend + '] ' + mode + ': real entity page matching L\x27utilisateur resolves across straight and curly apostrophes before isNonName', async () => {
        for (const [fact, expected] of [
          ["L'utilisateur a lancé une offre.", LUTILISATEUR],
          ['L’utilisateur a lancé une offre.', LUTILISATEUR],
          ["L'assistant a lancé une offre.", LASSISTANT],
          ['L’assistant a lancé une offre.', LASSISTANT],
        ] as const) {
          const solo = await inferFactSubject(engineFor(), 'source-a', { fact, mode });
          expect(solo).toEqual({ slug: expected, via: 'mention' });
        }

        for (const [fact, other] of [
          ["L'utilisateur a choisi Acme Example.", LUTILISATEUR],
          ['L’utilisateur a choisi Acme Example.', LUTILISATEUR],
          ["L'assistant a choisi Acme Example.", LASSISTANT],
          ['L’assistant a choisi Acme Example.', LASSISTANT],
        ] as const) {
          const competing = await inferFactSubject(engineFor(), 'source-a', { fact, mode });
          expect(competing.slug).toBeNull();
          if (competing.slug !== null) throw new Error('expected ambiguous result');
          expect(competing.reason).toBe('ambiguous');
          expect(competing.resolved.sort()).toEqual([ACME, other]);
        }
      });
    }
  }
});
