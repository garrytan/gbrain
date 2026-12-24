import type { BrainEngine } from '../engine.ts';
import type { Migration } from './types.ts';
import { buildIndexOnline, indexBuildingError, migrationNotice } from './helpers.ts';
import { serverEncoding } from '../slug-spelling-key.ts';
import { PERSON_KEYS_FUNCTION_SQL, PERSON_KEYS_INDEX, PERSON_KEYS_INDEX_SQL } from '../attendance-lookup.ts';

// Finding the person a meeting names compared the name with every person page of the source, because titles and aliases
// match without accents, letter case or spacing. This adds the function that computes a page's name and email keys and
// the partial index that holds them for live person pages (src/core/attendance-lookup.ts), so the lookup reads only the
// matching pages. It returns the same pages as before. Postgres builds the index CONCURRENTLY, after dropping an INVALID
// leftover of an interrupted build; PGLite builds it inline. schema.sql leaves it out: it replays on every boot, where a
// plain CREATE INDEX would block page writes. An older gbrain runs against the new index unchanged and does not use it.
async function buildPersonKeysIndex(engine: BrainEngine): Promise<void> {
  // Removing accents needs a UTF8 database; on any other encoding attendance lookups go on as they did before.
  if (await serverEncoding(engine) !== 'UTF8') {
    migrationNotice(`  [361] ${PERSON_KEYS_INDEX} skipped: the database encoding is not UTF8\n`);
    return;
  }
  await engine.runMigration(361, PERSON_KEYS_FUNCTION_SQL);
  const built = await buildIndexOnline(engine, 361, { name: PERSON_KEYS_INDEX, table: 'pages', sql: PERSON_KEYS_INDEX_SQL }, { notice: migrationNotice, reportBuilding: true });
  if (built === 'building') throw indexBuildingError(PERSON_KEYS_INDEX);
}

export const v361: Migration = {
  version: 361,
  name: 'pages_person_keys_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: buildPersonKeysIndex,
};
