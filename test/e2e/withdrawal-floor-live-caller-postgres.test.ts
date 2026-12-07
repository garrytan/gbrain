/**
 * Postgres twin of test/withdrawal-floor-live-caller.test.ts: the forget lock and the `fact_withdrawn` refusal's reads
 * build their remote provenance floor from the live caller. One isolated database per scenario.
 */
import { afterEach, beforeEach, describe, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hasDatabase } from './helpers.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { aliasedPageFollowsHonorAliases, labelledOnlyCallerMissesUnlabelledPages, ownerReadsOwnerOnlySourceAtCurrentSchema } from '../helpers/withdrawal-floor-scenarios.ts';

const d = hasDatabase() ? describe : describe.skip;
let engine: PostgresEngine;
let close: () => Promise<void>;

d('the withdrawal statements read the floor of the caller that runs them (Postgres)', () => {
  beforeEach(async () => { ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!)); }, 120_000);
  afterEach(async () => { await close(); });

  test('a labelled-only caller reaches no fact on an unlabelled page', () => labelledOnlyCallerMissesUnlabelledPages(engine), 60_000);
  test('an access:private page follows honor_aliases', () => aliasedPageFollowsHonorAliases(engine), 60_000);
  test('an owner reaches owner-only data at schema v320 and later', () => ownerReadsOwnerOnlySourceAtCurrentSchema(engine), 60_000);
});
