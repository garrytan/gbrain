/**
 * A change of facts.extraction_model on a segmented page, Postgres arm. Cases: test/helpers/facts-model-change-cases.ts.
 * PGLite arm: test/large-pages/facts-model-change.test.ts.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import { openAppendBrain, type AppendBrain } from '../helpers/append-brain.ts';
import { defineFactsModelChangeCases } from '../helpers/facts-model-change-cases.ts';
import { hasDatabase } from './helpers.ts';

(hasDatabase() ? describe : describe.skip)('facts model change on a segmented page [postgres]', () => {
  let brain: AppendBrain;
  beforeAll(async () => { brain = await openAppendBrain('postgres'); }, 120_000);
  afterAll(async () => { await brain.close(); }, 120_000);
  defineFactsModelChangeCases({ getBrain: () => brain });
});
