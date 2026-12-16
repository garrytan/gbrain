/**
 * Postgres 16 E2E twin of test/search/pr1b-temporal-links-relational-b2.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import { hasDatabase } from './helpers.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import {
  scenarioB2EntityResolverCutoffAndPrivacy,
  scenarioHeldReadsCutoffIsolation,
  scenarioLinkValidityDifferentialFuzz360,
  scenarioLinkValidityFinding1AclAndYear0001,
  scenarioRelationalRecallFindings4And5,
  scenarioThinkGatherUntilPropagation,
} from '../helpers/pr1b-temporal-links-relational-b2-scenarios.ts';

const d = hasDatabase() ? describe : describe.skip;
let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;

d('GST-6937 PR 1b: links, relational recall, B2 entity resolver, gather, held-reads (Postgres 16)', () => {
  beforeAll(async () => {
    __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
  }, 120_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    await template.dispose();
  });

  beforeEach(async () => {
    ({ engine, close } = await template.clone());
  }, 60_000);

  afterEach(async () => {
    await close();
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
