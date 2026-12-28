/**
 * A change of facts.extraction_model on a segmented page, PGLite arm. Cases: test/helpers/facts-model-change-cases.ts.
 * Postgres arm: test/e2e/facts-model-change-postgres.test.ts.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import { openAppendBrain, type AppendBrain } from '../helpers/append-brain.ts';
import { defineFactsModelChangeCases } from '../helpers/facts-model-change-cases.ts';

let brain: AppendBrain;

beforeAll(async () => { brain = await openAppendBrain('pglite'); }, 120_000);
afterAll(async () => { await brain.close(); }, 120_000);

describe('facts model change on a segmented page [pglite]', () => {
  defineFactsModelChangeCases({ getBrain: () => brain });
});
