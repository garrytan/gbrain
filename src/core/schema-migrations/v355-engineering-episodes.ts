import { EPISODE_SCHEMA_SQL } from '../episodes/schema.ts';
import type { Migration } from './types.ts';

export const v355: Migration = {
  version: 355,
  name: 'engineering_episodes',
  idempotent: true,
  sql: EPISODE_SCHEMA_SQL,
};
