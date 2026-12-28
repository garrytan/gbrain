/**
 * Paragraph-level citations and contradiction flags on pinned answers (GST-4444) on PGLite. Scenarios live in
 * test/helpers/pinned-questions-contradiction-scenarios.ts and also run on live Postgres
 * (test/e2e/pinned-questions-contradictions-postgres.test.ts). Stub model; no network.
 */
import { afterAll, beforeAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerContradictionSuite } from './helpers/pinned-questions-contradiction-scenarios.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine?.disconnect();
}, 60_000);

registerContradictionSuite('pglite', () => engine);
