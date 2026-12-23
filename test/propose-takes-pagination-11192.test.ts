import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { runPhaseProposeTakes } from '../src/core/cycle/propose-takes.ts';
import type { OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;

const context = (sourceId = 'default'): OperationContext => ({
  engine,
  config: {} as never,
  logger: { info() {}, warn() {}, error() {} } as never,
  dryRun: false,
  remote: false,
  sourceId,
});

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

describe('propose_takes pagination past cached pages (#11192)', () => {
  test('reaches uncached pages beyond pageLimit when earlier pages are already cached', async () => {
    for (let i = 1; i <= 5; i++) {
      await engine.putPage(
        `sources/doc-${i}`,
        {
          title: `Doc ${i}`,
          type: 'source' as never,
          compiled_truth: `Document ${i} asserts a concrete claim for testing.`,
          frontmatter: {},
          timeline: '',
        },
        { sourceId: 'default' },
      );
    }

    const extractedSlugs: string[] = [];
    const ctx = context('default');

    // Run 1 with pageLimit=2: extracts the first 2 pages
    const r1 = await runPhaseProposeTakes(ctx, {
      pageLimit: 2,
      extractor: async (req) => {
        extractedSlugs.push(req.pagePath);
        return [
          { claim_text: `Claim for ${req.pagePath}`, kind: 'fact', holder: 'brain', weight: 0.9 },
        ];
      },
    });
    expect(r1.status).toBe('ok');
    expect((r1.details as Record<string, unknown>).cache_misses).toBe(2);

    // Run 2 with pageLimit=2: skips the 2 cached pages and extracts the next 2
    const r2 = await runPhaseProposeTakes(ctx, {
      pageLimit: 2,
      extractor: async (req) => {
        extractedSlugs.push(req.pagePath);
        return [
          { claim_text: `Claim for ${req.pagePath}`, kind: 'fact', holder: 'brain', weight: 0.9 },
        ];
      },
    });
    expect(r2.status).toBe('ok');
    expect((r2.details as Record<string, unknown>).cache_misses).toBe(2);
    expect((r2.details as Record<string, unknown>).cache_hits).toBe(2);

    // Run 3 with pageLimit=2: skips the 4 cached pages and extracts the 5th page
    const r3 = await runPhaseProposeTakes(ctx, {
      pageLimit: 2,
      extractor: async (req) => {
        extractedSlugs.push(req.pagePath);
        return [
          { claim_text: `Claim for ${req.pagePath}`, kind: 'fact', holder: 'brain', weight: 0.9 },
        ];
      },
    });
    expect(r3.status).toBe('ok');
    expect((r3.details as Record<string, unknown>).cache_misses).toBe(1);
    expect(new Set(extractedSlugs).size).toBe(5);
  });
});
