import type { Migration } from './types.ts';
import { PERSISTENCE_EFFECT_UNFINISHED_INDEX } from '../persistence/effect-schema.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// v349 landed on master after this line had already reached v350-v354. The runner only applies versions above
// the stored version, so those brains skipped the unfinished-effects index. Rebuild it with the same online
// path as v349: Postgres drops an invalid leftover and builds CONCURRENTLY; PGLite builds inline. An existing
// valid index is left alone. Keep v349 for older brains upgrading through master's original migration.
export const v355: Migration = {
  version: 355,
  name: 'repair_unfinished_persistence_effects_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 355, [PERSISTENCE_EFFECT_UNFINISHED_INDEX]),
};
