/**
 * #10895: a fact written in French ("L'utilisateur a choisi ...") links by mention.
 *
 * 1. Protects: an elided article ("L'") before a lowercase word is no competing name; a capitalised
 *    elided name ("L'Oreal") still competes.
 * 2. Fails when: "L'utilisateur" is kept as a candidate and the fact comes back ambiguous.
 * 3. Why existing coverage misses it: no subject-infer test uses a non-English speaker label.
 * Synthetic data only; PGLite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { inferFactSubject } from '../src/core/facts/subject-infer.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await importFromContent(engine, 'companies/acme-example',
    '---\ntitle: Acme Example\ntype: company\nfacts_backstop: false\n---\n\n# Acme Example\n', { noEmbed: true });
}, 120_000);

afterAll(async () => { await engine.disconnect(); });

const infer = (fact: string) => inferFactSubject(engine, 'default', { fact, mode: 'write' } as never);

describe('#10895 elided-article speaker label', () => {
  test('English label links by mention', async () => {
    expect((await infer('User chose Acme Example.')).slug).toBe('companies/acme-example');
  });
  test('French elided label links the same way', async () => {
    for (const fact of ["L'utilisateur a choisi Acme Example.", 'l’utilisateur a choisi Acme Example.']) {
      expect((await infer(fact)).slug).toBe('companies/acme-example');
    }
  });
  test('a capitalised elided name still competes', async () => {
    expect((await infer("L'Oreal a choisi Acme Example.")).slug).toBeNull();
  });
});
