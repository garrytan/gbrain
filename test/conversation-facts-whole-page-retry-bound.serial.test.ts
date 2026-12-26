/**
 * GST-6699 / gbrain#11579: whole-page conversation facts retry bound (PGLite arm).
 * Shared cases: test/helpers/conversation-facts-whole-page-retry-cases.ts.
 * Postgres arm: test/e2e/conversation-facts-whole-page-retry-bound-postgres.test.ts.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { defineWholePageRetryBoundCases } from './helpers/conversation-facts-whole-page-retry-cases.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
}, 120_000);

describe('whole-page conversation facts retry bound [pglite]', () => {
  defineWholePageRetryBoundCases({ getEngine: () => engine });
});
