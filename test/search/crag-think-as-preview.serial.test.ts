/**
 * The query op's CRAG escalation runs think on a weak result, but only for a trusted local operator: think synthesizes
 * from the configured model and quotes the gathered pages into the reply. A local `--as <member>` preview runs with
 * `remote: false`, so the escalation ran think as the trusted operator and the reply carried an answer built from pages
 * the member cannot read. Under --as the escalation now stays off, as it does for the remote member.
 *
 * Serial: mock.module replaces hybrid search and think for the process.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { SearchResult } from '../../src/core/types.ts';
import type { OperationContext } from '../../src/core/operations.ts';

let thinkCalls: Array<Record<string, unknown>> = [];
const actualHybrid = await import('../../src/core/search/hybrid.ts');
mock.module('../../src/core/search/hybrid.ts', () => ({
  ...actualHybrid,
  hybridSearchCached: async () => [{
    slug: 'notes/weak-hit', source_id: 'default', page_id: 1, title: 'Weak hit',
    type: 'note', chunk_text: 'barely related', chunk_source: 'compiled_truth', chunk_id: 1, chunk_index: 0,
    score: 0.01, rerank_score: 0.01, stale: false,
  } as SearchResult],
}));
const actualThink = await import('../../src/core/think/index.ts');
mock.module('../../src/core/think/index.ts', () => ({
  ...actualThink,
  runThink: async (_engine: unknown, opts: Record<string, unknown>) => {
    thinkCalls.push(opts);
    return { answer: 'synthesized answer', citations: [], modelUsed: 'synthetic-model' };
  },
}));

const { PGLiteEngine } = await import('../../src/core/pglite-engine.ts');
const { operationsByName } = await import('../../src/core/operations.ts');
const { resetPgliteState } = await import('../helpers/reset-pglite.ts');
const { addMember } = await import('../../src/core/access/members.ts');
const { openAsPreview } = await import('../../src/cli/as-preview.ts');
let engine: InstanceType<typeof PGLiteEngine>;

const MEMBER = 'bob-example';
const PARAMS = { query: 'weakly matched question', expand: false };

function context(remote: boolean): OperationContext {
  return {
    engine, remote, sourceId: 'default', config: { engine: 'pglite' }, dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
    emitResponseMeta: () => {},
  } as OperationContext;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 30000);
beforeEach(async () => {
  await resetPgliteState(engine);
  await addMember(engine, MEMBER);
  await engine.setConfig('search.crag_think', 'true');
  thinkCalls = [];
});
afterAll(async () => { await engine.disconnect(); });

describe('CRAG think escalation under a --as preview', () => {
  test('a --as preview runs no think escalation, as a remote member does', async () => {
    const preview = await openAsPreview(engine, MEMBER, 'query', true);
    await preview.run(() => operationsByName.query.handler(preview.context(context(false)) as OperationContext, { ...PARAMS }));
    const asCalls = thinkCalls.length;
    await operationsByName.query.handler(context(true), { ...PARAMS });
    const remoteCalls = thinkCalls.length - asCalls;
    expect({ as: asCalls, remote: remoteCalls }).toEqual({ as: 0, remote: 0 });
  });

  test('the trusted local caller still gets the think escalation, and it reads as the local operator', async () => {
    await operationsByName.query.handler(context(false), { ...PARAMS });
    expect(thinkCalls).toHaveLength(1);
    expect(thinkCalls[0].remote).toBe(false);
  });
});
