import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { reviewCtx } from './helpers/review-door-scenarios.ts';

let engine: PGLiteEngine;
const slug = 'companies/birch';
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage(slug, { type: 'company', title: 'Birch', compiled_truth: 'Sample company.' });
});
afterAll(async () => { await engine.disconnect(); });

test('a distinct decision without a comparison page is not reported as ok', async () => {
  const review = operationsByName.extraction_review!;
  const result = await review.handler(reviewCtx(engine), {
    action: 'distinct', slugs: [slug], of: 'companies/fern',
  }).catch((error: { code?: string }) => ({ status: error.code }));
  expect(result).toMatchObject({
    results: [{ slug, status: 'of_not_found' }],
    status: 'error',
  });
});
