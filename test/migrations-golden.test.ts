/**
 * Migrations full-record golden (refactor wave 1: A11 + EO19).
 *
 * Protects: every MIGRATIONS entry (version set incl. gaps 17-19 and 100, name,
 * exact sql / sqlFor text, array order (the runner sorts by version; the array itself is not ascending), transaction, idempotent, handler and verify
 * presence, normalized handler/verify source and referenced helpers) is
 * unchanged by W3's split of the array into `src/core/schema-migrations/`.
 * Fails when: a migration is dropped, duplicated, renumbered, reordered, or
 * its SQL, flags or handler logic change during a move.
 * Why new: no test pinned all 170 records; existing tests assert a few versions.
 * Normalizer `migrations-record-v1`: identity over already-deterministic data
 * (hashes of exact strings and of normalized tokens); proven stable by the
 * double capture below.
 */

import { describe, expect, test } from 'bun:test';
import { LATEST_VERSION, MIGRATIONS } from '../src/core/migrate.ts';
import { defineNormalizer, expectGolden, expectNormalizerStable } from './helpers/golden.ts';
import { buildMigrationsGolden, type MigrationsGolden } from './helpers/migration-records.ts';

const normalizer = defineNormalizer('migrations-record-v1', (g: MigrationsGolden) => g);

describe('migrations full-record golden', () => {
  test('all MIGRATIONS records match the master golden', async () => {
    const golden = await expectNormalizerStable(() => buildMigrationsGolden(MIGRATIONS), normalizer);
    expect(golden.count).toBe(MIGRATIONS.length);
    expect(golden.latest).toBe(LATEST_VERSION);
    expectGolden('migrations/records', golden, normalizer);
  }, 60_000);

  test('versions are unique and the runner applies them ascending; gaps 17-19 and 100 stay gaps', () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
    const sorted = [...versions].sort((a, b) => a - b);
    const golden = buildMigrationsGolden(MIGRATIONS);
    // 331 is master's access_read_log (sync 11); 332 is master's engine_writer_observations, 333 its hold-page-id and 334 its
    // learning_items (#10193), 335 its pages_spelling_key_index (#10168), 336 its files_follow_page_slug (#10294) and 337 its
    // write_gate_hold_rechecks (#10317); 350 is the cli-members line's byte-order slug indexes, 351 the trunk's projection-jobs
    // index, 352 the pages projection-waiting words index and 353 fact_fingerprint_v3: renumbered above master's v350
    // (oauth_refresh_rotations, #10485) and the open master PRs' claims (sync 20). Sync 21 brought master's 338 to 343
    // (oauth_refresh_rotations, facts_valid_from_nullable, engine_writer_observations_write_protocol, atom_scan_input_digest,
    // content_author_attribution and its backfill). Sync 22 brought master's 344 (persistence_request_window_indexes) and 345
    // (managed_read_indexes). Sync 23 brought master's 346 (model_batches) and 347 (people_candidates). Sync 23 part 2 brought master's 348
    // (backfill_needs_rederive_source_id, #10924); 354 is the trunk-line repair that runs again for a brain already past 348 on main
    // (repair_needs_rederive_source_id). Sync 24 brought master's 349 (index_unfinished_persistence_effects, #11043), which fills
    // the gap the trunk kept for it; a trunk brain already past 349 does not run it (an index only; fresh schemas carry it), so
    // 355 builds that index again for such a brain (repair_unfinished_persistence_effects_index).
    expect(golden.gaps).toEqual([17, 18, 19, 100]);
    expect(sorted[0]).toBe(2);
    expect(sorted[sorted.length - 1]).toBe(LATEST_VERSION);
  }, 60_000);
});
