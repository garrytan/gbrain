/**
 * Deterministic Timeline and Conflict views (find_conflicts, entity_timeline; GST-4444) on PGLite. Scenarios live in
 * test/helpers/entity-views-scenarios.ts and also run on live Postgres (test/e2e/entity-views-postgres.test.ts).
 */
import { afterAll, beforeAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerEntityViewSuite } from './helpers/entity-views-scenarios.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine?.disconnect();
}, 60_000);

registerEntityViewSuite('pglite', () => engine);
