import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { v191 } from '../src/core/schema-migrations/v191-alias-source-cascade.ts';
import { v234 } from '../src/core/schema-migrations/v234-persistence-git-durability.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
});
afterAll(async () => { await engine.disconnect(); });

test('alias verification only counts constraints on the migrated tables', async () => {
  await engine.runMigration(190, `
    CREATE TABLE IF NOT EXISTS sources (id text PRIMARY KEY);
    CREATE TABLE page_aliases (source_id text);
    CREATE TABLE slug_aliases (source_id text);
    CREATE SCHEMA IF NOT EXISTS archive;
    CREATE TABLE archive.page_aliases (
      source_id text CONSTRAINT page_aliases_source_fk REFERENCES public.sources(id)
    );
  `);
  const outcomes: boolean[] = [];
  await engine.runMigration(191, v191.sql);
  await v191.handler!(engine);
  outcomes.push(await v191.verify!(engine));
  await engine.executeRaw('ALTER TABLE page_aliases DROP CONSTRAINT page_aliases_source_fk');
  outcomes.push(await v191.verify!(engine));
  expect(outcomes).toEqual([true, false]);
});

test('a namesake column neither supplies nor invalidates the durability column', async () => {
  await engine.runMigration(233, `
    CREATE TABLE persistence_host_bindings (id int);
    CREATE TABLE archive.persistence_host_bindings (git_durability text);
  `);
  const absent = await v234.verify!(engine);
  await engine.runMigration(234, v234.sql);
  expect([absent, await v234.verify!(engine)]).toEqual([false, true]);
});
