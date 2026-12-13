import { EPISODE_SCHEMA_SQL } from '../episodes/schema.ts';
import type { Migration } from './types.ts';

export const v351: Migration = {
  version: 351,
  name: 'engineering_episodes',
  idempotent: true,
  sql: EPISODE_SCHEMA_SQL,
};
