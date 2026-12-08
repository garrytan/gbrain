import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import {
  contentHash,
  runPhaseProposeTakes,
  type ProposeTakesExtractor,
} from '../src/core/cycle/propose-takes.ts';
import { upsertTakeRow } from '../src/core/takes-fence.ts';
import type { OperationContext } from '../src/core/operations.ts';

const SLUG = 'wiki/essays/fence-only-example';
const PROSE = 'Acme Example ships releases on a weekly cadence.';
const FENCE = (rows: string) =>
  `\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n${rows}<!--- gbrain:takes:end -->\n`;

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

const ctx = (): OperationContext => ({
  engine,
  config: {} as never,
  logger: { info() {}, warn() {}, error() {} } as never,
  dryRun: false,
  remote: false,
  sourceId: 'default',
});

const put = (body: string) =>
  engine.putPage(SLUG, {
    title: 'Fence only example',
    type: 'analysis' as never,
    compiled_truth: body,
    frontmatter: {},
    timeline: '',
  });

describe('propose_takes cache key ignores takes-fence-only writes (#10763)', () => {
  test('fence-only write is a cache hit; real prose edit triggers re-extraction', async () => {
    let calls = 0;
    const extractor: ProposeTakesExtractor = async () => {
      calls++;
      return [{ claim_text: 'Acme Example ships weekly.', kind: 'take', holder: 'brain', weight: 0.6 }];
    };

    await put(PROSE);
    await runPhaseProposeTakes(ctx(), { extractor });
    expect(calls).toBe(1);

    await put(PROSE + FENCE('| 1 | Acme Example ships weekly. | take | brain | 0.6 | 2026-01 | test |\n'));
    const second = await runPhaseProposeTakes(ctx(), { extractor });
    expect((second.details as Record<string, unknown>).cache_hits).toBe(1);
    expect(calls).toBe(1);

    await put(PROSE + '\n\nA new paragraph about reliability.' + FENCE('| 1 | Acme Example ships weekly. | take | brain | 0.6 | 2026-01 | test |\n'));
    await runPhaseProposeTakes(ctx(), { extractor });
    expect(calls).toBe(2);
  });

  test('legacy full-body cached row still hits cache for an unchanged fenced page after upgrade', async () => {
    let calls = 0;
    const extractor: ProposeTakesExtractor = async () => {
      calls++;
      return [{ claim_text: 'Unused', kind: 'take', holder: 'brain', weight: 0.5 }];
    };

    const fencedBody = PROSE + FENCE('| 1 | Acme Example ships weekly. | take | brain | 0.6 | 2026-01 | test |\n');
    await put(fencedBody);
    await engine.executeRaw(
      `INSERT INTO take_proposals
         (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, status, model_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'take', 'brain', 0.6, 'accepted', 'test-model')`,
      ['default', SLUG, contentHash(fencedBody), 'v1', 'legacy-run', 'Acme Example ships weekly.'],
    );

    const run = await runPhaseProposeTakes(ctx(), { extractor, promptVersion: 'v1' });
    expect((run.details as Record<string, unknown>).cache_hits).toBe(1);
    expect(calls).toBe(0);
  });

  test('accepting the first take via upsertTakeRow (which appends a ## Takes heading) still hits the cache', async () => {
    let calls = 0;
    const extractor: ProposeTakesExtractor = async () => {
      calls++;
      return [{ claim_text: 'Acme Example ships weekly.', kind: 'take', holder: 'brain', weight: 0.6 }];
    };

    await put(PROSE);
    await runPhaseProposeTakes(ctx(), { extractor });
    expect(calls).toBe(1);

    const { body: accepted } = upsertTakeRow(PROSE, {
      claim: 'Acme Example ships weekly.',
      kind: 'take',
      holder: 'brain',
      weight: 0.6,
      sinceDate: '2026-01',
      source: 'test',
      active: true,
    });
    expect(accepted).toContain('## Takes');
    await put(accepted);

    const second = await runPhaseProposeTakes(ctx(), { extractor });
    expect((second.details as Record<string, unknown>).cache_hits).toBe(1);
    expect(calls).toBe(1);
  });

  test('accepting the first take on a page with a single newline before an unclosed code block still hits the cache', async () => {
    let calls = 0;
    const extractor: ProposeTakesExtractor = async () => {
      calls++;
      return [{ claim_text: 'Acme Example ships weekly.', kind: 'take', holder: 'brain', weight: 0.6 }];
    };

    const bodyWithUnclosed = PROSE + '\n```\nconst x = 1;';
    await put(bodyWithUnclosed);
    await runPhaseProposeTakes(ctx(), { extractor });
    expect(calls).toBe(1);

    const { body: accepted } = upsertTakeRow(bodyWithUnclosed, {
      claim: 'Acme Example ships weekly.',
      kind: 'take',
      holder: 'brain',
      weight: 0.6,
      sinceDate: '2026-01',
      source: 'test',
      active: true,
    });
    await put(accepted);

    const second = await runPhaseProposeTakes(ctx(), { extractor });
    expect((second.details as Record<string, unknown>).cache_hits).toBe(1);
    expect(calls).toBe(1);
  });
});
