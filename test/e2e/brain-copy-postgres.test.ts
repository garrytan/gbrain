/**
 * Postgres twin of test/brain-copy.test.ts: what `gbrain engine copy` reads from a brain, on the database it is meant for.
 *
 * 1. Protects: every row of every table is copied, kept as it is, refused or named, and what only the owner may read is marked so.
 * 2. Fails when: a table that only Postgres has is in no list, or Postgres answers one of the reads differently than PGLite.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { brainCopyCases } from '../helpers/brain-copy-cases.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;

describe.skipIf(!hasDatabase())('reading a brain for a copy (Postgres)', () => {
  beforeAll(async () => {
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    ({ engine, close } = await template.clone());
  }, 120_000);
  afterAll(async () => { await close?.(); await template?.dispose(); });

  brainCopyCases(() => engine);
});
