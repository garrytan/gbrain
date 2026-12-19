/**
 * #12005: maintenance_write_drift counts the candidates past its live limit
 * exactly once each.
 *
 * Protects: the check checks at most 100 distinct slugs live per source and
 * reports the rest as `unchecked`. Receipts below the newest 20,000 request
 * sequences are read apart (under a time bound); that read now counts, before
 * its LIMIT, the distinct older slugs that have no receipt in the window, so
 * window plus older is the number of distinct candidates.
 * Fails when: the older read's lookahead row (LIMIT 101), already in the
 * candidate set, is added once more for "overflow", and any longer tail is
 * lost (master: 101 distinct slugs past the window report 2 unchecked, and
 * 150 report 2 as well, instead of 1 and 50).
 * Seam: conflict receipts inserted directly; the live per-slug probe answers
 * "not the owner host" for each, which does not affect the count.
 *
 * Runs on PGLite and, when DATABASE_URL is set, on real PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { maintenanceWriteDriftCheck } from '../src/commands/doctor/checks/maintenance-drift.ts';
import { FILE_DRIFT_MESSAGE } from '../src/core/persistence/drift-conflicts.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE = 'default';

for (const kind of testBackends()) describe(`#12005 maintenance_write_drift unchecked count (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-drift-12005-'));

  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = pg.engine;
      close = pg.close;
    } else {
      const pgl = new PGLiteEngine();
      await pgl.connect({});
      await pgl.initSchema();
      engine = pgl;
      close = async () => { await pgl.disconnect(); };
    }
  }, 120_000);

  afterAll(async () => {
    await close();
    rmSync(home, { recursive: true, force: true });
  }, 60_000);

  /** One source_changed conflict receipt per slug, at the next sequence or, with `sequenceFrom`, at explicit ones. */
  const receipts = (slugs: string[], sequenceFrom?: number) => engine.executeRaw(
    `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority,
       state, intent_bytes, terminal_reservation, error_code, error_message${sequenceFrom === undefined ? '' : ', sequence'})
     SELECT 'local_cli', 'drift-test', gen_random_uuid(), 'put_page', $1, gen_random_uuid(), s.slug, 'digest', '{}'::jsonb,
       'conflict', 0, 0, 'source_changed', $3${sequenceFrom === undefined ? '' : ', $4::bigint + s.n'}
       FROM unnest($2::text[]) WITH ORDINALITY AS s(slug, n)`,
    sequenceFrom === undefined ? [SOURCE, slugs, FILE_DRIFT_MESSAGE] : [SOURCE, slugs, FILE_DRIFT_MESSAGE, sequenceFrom]);
  const slugs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `notes/d-${String(from + i).padStart(3, '0')}`);
  const unchecked = async () => {
    const check = await withEnv({ GBRAIN_HOME: home }, () => maintenanceWriteDriftCheck(engine, [SOURCE]));
    return (check.details as { unchecked?: number }).unchecked ?? 0;
  };

  test('101 then 150 distinct candidates leave 1 then 50 unchecked, the window\'s slug counted once', async () => {
    await receipts(slugs(1, 101));
    expect(await unchecked()).toBe(1);

    // Move the window past every receipt so far, then one new receipt for a slug that already has an older one.
    await engine.executeRaw(`SELECT setval(pg_get_serial_sequence('persistence_requests','sequence'), (SELECT max(sequence) FROM persistence_requests) + 30000)`);
    await receipts(['notes/d-001']);
    expect(await unchecked()).toBe(1);

    // 49 more distinct slugs, all older than the window.
    await receipts(slugs(102, 150), 1_000);
    expect(await unchecked()).toBe(50);
  }, 120_000);
});
