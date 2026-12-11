/**
 * #11181 / #11183: pending take proposals created from an older page body are
 * marked 'superseded' when propose_takes processes a newer body, while accepted
 * and rejected rows, other pages/sources, and failed extractions remain intact.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { runPhaseProposeTakes, type ProposeTakesExtractor } from '../src/core/cycle/propose-takes.ts';
import { rejectProposal } from '../src/core/take-proposals.ts';
import type { OperationContext } from '../src/core/operations.ts';

const SLUG = 'wiki/essays/stale-proposals';
const OTHER_SLUG = 'wiki/essays/other-page';
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

const ctx = (sourceId = 'default'): OperationContext => ({
  engine,
  config: {} as never,
  logger: { info() {}, warn() {}, error() {} } as never,
  dryRun: false,
  remote: false,
  sourceId,
});
const put = (slug: string, body: string, sourceId = 'default') =>
  engine.putPage(slug, { title: slug, type: 'analysis' as never, compiled_truth: body, frontmatter: {}, timeline: '' }, { sourceId });
const byStatus = async (slug: string, status: string, sourceId = 'default') =>
  (await engine.executeRaw<{ claim_text: string }>(
    'SELECT claim_text FROM take_proposals WHERE source_id=$1 AND page_slug=$2 AND status=$3 ORDER BY claim_text',
    [sourceId, slug, status],
  )).map(r => r.claim_text);

describe('#11181 supersede stale pending proposals', () => {
  test('re-reading a changed body supersedes old pending rows without touching rejected, accepted, or other pages', async () => {
    const oldPending = 'Old claim left pending in the queue.';
    const oldRejected = 'Old claim explicitly rejected by operator.';
    const otherClaim = 'Other page claim stays pending.';
    const newClaim = 'New claim from the updated body.';

    let claimsForSlug = [oldPending, oldRejected];
    const extractor: ProposeTakesExtractor = async ({ pagePath }) => {
      const list = pagePath === OTHER_SLUG ? [otherClaim] : claimsForSlug;
      return list.map(claim_text => ({ claim_text, kind: 'take', holder: 'brain', weight: 0.6 }));
    };

    await put(SLUG, 'Version 1 body with old pending and rejected claims.');
    await put(OTHER_SLUG, 'Other page body that never changes.');
    await runPhaseProposeTakes(ctx(), { extractor });

    const [rejRow] = await engine.executeRaw<{ id: number }>(
      'SELECT id FROM take_proposals WHERE page_slug=$1 AND claim_text=$2',
      [SLUG, oldRejected],
    );
    await rejectProposal({ engine, sourceId: 'default', actedBy: 'alice-example' }, Number(rejRow!.id));

    // Mark an accepted row directly to verify accepted rows are never superseded.
    await engine.executeRaw(
      `INSERT INTO take_proposals
         (source_id, page_slug, content_hash, prompt_version, proposal_run_id,
          claim_text, kind, holder, weight, model_id, status, promoted_row_num)
       VALUES ('default', $1, 'old-hash-accepted', 'v1', 'run-0', 'Already accepted claim.', 'take', 'brain', 0.7, 'test', 'accepted', 1)`,
      [SLUG],
    );

    claimsForSlug = [newClaim];
    await put(SLUG, 'Version 2 body with new claim.');
    await runPhaseProposeTakes(ctx(), { extractor });

    expect(await byStatus(SLUG, 'pending')).toEqual([newClaim]);
    expect(await byStatus(SLUG, 'superseded')).toEqual([oldPending]);
    expect(await byStatus(SLUG, 'rejected')).toEqual([oldRejected]);
    expect(await byStatus(SLUG, 'accepted')).toEqual(['Already accepted claim.']);
    expect(await byStatus(OTHER_SLUG, 'pending')).toEqual([otherClaim]);
  });

  test('extractor failure leaves prior pending proposals intact', async () => {
    const oldClaim = 'Initial pending claim.';
    await put(SLUG, 'Body v1.');
    await runPhaseProposeTakes(ctx(), {
      extractor: async () => [{ claim_text: oldClaim, kind: 'take', holder: 'brain', weight: 0.6 }],
    });

    await put(SLUG, 'Body v2 where extractor fails.');
    await runPhaseProposeTakes(ctx(), {
      extractor: async () => { throw new Error('transient provider outage'); },
    });

    expect(await byStatus(SLUG, 'pending')).toEqual([oldClaim]);
    expect(await byStatus(SLUG, 'superseded')).toEqual([]);
  });

  test('changed body yielding zero claims still supersedes old pending proposals', async () => {
    const oldClaim = 'Stale claim before body became claim-free.';
    await put(SLUG, 'Body v1 with a claim.');
    await runPhaseProposeTakes(ctx(), {
      extractor: async () => [{ claim_text: oldClaim, kind: 'take', holder: 'brain', weight: 0.6 }],
    });

    await put(SLUG, 'Body v2 with purely descriptive notes.');
    await runPhaseProposeTakes(ctx(), { extractor: async () => [] });

    expect(await byStatus(SLUG, 'pending')).toEqual([]);
    expect(await byStatus(SLUG, 'superseded')).toEqual([oldClaim]);
  });

  test('reverting to an already-cached body supersedes pending proposals from the intermediate body', async () => {
    const claimV1 = 'Claim from version 1.';
    const claimV2 = 'Claim from version 2.';

    await put(SLUG, 'Body version 1.');
    await runPhaseProposeTakes(ctx(), {
      extractor: async () => [{ claim_text: claimV1, kind: 'take', holder: 'brain', weight: 0.6 }],
    });
    expect(await byStatus(SLUG, 'pending')).toEqual([claimV1]);

    await put(SLUG, 'Body version 2.');
    await runPhaseProposeTakes(ctx(), {
      extractor: async () => [{ claim_text: claimV2, kind: 'take', holder: 'brain', weight: 0.6 }],
    });
    expect(await byStatus(SLUG, 'pending')).toEqual([claimV2]);
    expect(await byStatus(SLUG, 'superseded')).toEqual([claimV1]);

    // Revert back to Body version 1 (cache hit for v1 hash): v2 pending claim is superseded and v1's auto-superseded claim is restored.
    await put(SLUG, 'Body version 1.');
    const r = await runPhaseProposeTakes(ctx(), {
      extractor: async () => { throw new Error('should not call extractor on cache hit'); },
    });
    expect((r.details as Record<string, unknown>).cache_hits).toBe(1);
    expect(await byStatus(SLUG, 'pending')).toEqual([claimV1]);
    expect(await byStatus(SLUG, 'superseded')).toEqual([claimV2]);
  });

  test('reverting does not restore auto-superseded claims that were later rejected or accepted', async () => {
    const rejectedLater = 'Claim rejected on the newer version.';
    const acceptedLater = 'Claim accepted on the newer version.';
    const stillValid = 'Claim still eligible on revert.';

    await put(SLUG, 'Body v1 with three claims.');
    await runPhaseProposeTakes(ctx(), {
      extractor: async () => [rejectedLater, acceptedLater, stillValid].map(claim_text => ({
        claim_text, kind: 'take' as const, holder: 'brain', weight: 0.6,
      })),
    });

    await put(SLUG, 'Body v2 replacing v1.');
    await runPhaseProposeTakes(ctx(), {
      extractor: async () => [rejectedLater.toUpperCase(), acceptedLater].map(claim_text => ({
        claim_text, kind: 'take' as const, holder: 'brain', weight: 0.6,
      })),
    });

    // Reject one claim (different casing) and mark the other accepted on v2.
    const [rejRow] = await engine.executeRaw<{ id: number }>(
      "SELECT id FROM take_proposals WHERE page_slug=$1 AND status='pending' AND lower(claim_text)=lower($2)",
      [SLUG, rejectedLater],
    );
    await rejectProposal({ engine, sourceId: 'default', actedBy: 'alice-example' }, Number(rejRow!.id));
    await engine.executeRaw(
      "UPDATE take_proposals SET status='accepted', acted_at=now(), acted_by='alice-example', promoted_row_num=1 WHERE page_slug=$1 AND status='pending' AND claim_text=$2",
      [SLUG, acceptedLater],
    );

    // Revert to v1 (cache hit): only stillValid returns to pending.
    await put(SLUG, 'Body v1 with three claims.');
    await runPhaseProposeTakes(ctx(), {
      extractor: async () => { throw new Error('should not re-extract on cache hit'); },
    });

    expect(await byStatus(SLUG, 'pending')).toEqual([stillValid]);
    expect(await byStatus(SLUG, 'superseded')).toEqual([acceptedLater, rejectedLater]);
  });
});
