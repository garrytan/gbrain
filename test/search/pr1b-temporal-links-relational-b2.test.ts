/**
 * GST-6937 / GBFIX-281446 PR 1b (PGLite): B2 shared entity resolver cutoff/ACL,
 * link-validity temporalRelationshipFilterSql Findings #1/#2 (>=360 differential fuzz),
 * relational-recall Findings #4/#5, think/gather until propagation, and held-reads cutoff.
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import {
  scenarioB2EntityResolverCutoffAndPrivacy,
  scenarioHeldReadsCutoffIsolation,
  scenarioLinkValidityDifferentialFuzz360,
  scenarioLinkValidityFinding1AclAndYear0001,
  scenarioRelationalRecallFindings4And5,
  scenarioThinkGatherUntilPropagation,
} from '../helpers/pr1b-temporal-links-relational-b2-scenarios.ts';

let engine: PGLiteEngine;

describe('GST-6937 PR 1b: links, relational recall, B2 entity resolver, gather, held-reads (PGLite)', () => {
  beforeAll(async () => {
    __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    await engine.disconnect();
  });

  test('B2 shared entity resolver: cutoff, privacy/ACL, retirement chains, alias origin precedence, title shadowing, missing-table guard', () =>
    scenarioB2EntityResolverCutoffAndPrivacy(engine), 60_000);

  test('link-validity Finding #1 & #6: fast-path vs fallback ACL parity across anonymous/owner/member/labelledOnly + years 0001..0999', () =>
    scenarioLinkValidityFinding1AclAndYear0001(engine), 60_000);

  test('link-validity Finding #2: >=360 differential fuzz cases match buildRelationshipState/statusAt/edgeMatchesTemporal with 0 mismatches', () =>
    scenarioLinkValidityDifferentialFuzz360(engine), 120_000);

  test('relational-recall Findings #4 & #5: B2 cutoff routing blocks retired/private/non-entity leaks and preserves alias precedence', () =>
    scenarioRelationalRecallFindings4And5(engine), 60_000);

  test('think/gather: until/beforeDate propagation across hybridSearch, undated pages, takes, anchor, graph, and remote ACL', () =>
    scenarioThinkGatherUntilPropagation(engine), 60_000);

  test('persistence/held-reads p1/red-team#6: cutoff-aware readHeldCoverage, readHeldPages, and stampHeldHits', () =>
    scenarioHeldReadsCutoffIsolation(engine), 60_000);
});
