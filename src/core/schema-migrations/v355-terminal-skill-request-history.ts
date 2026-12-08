import type { Migration } from './types.ts';
import { REQUEST_PROTOCOL_GUARD_V355_SQL } from '../shared-skills/persistence-schema.ts';

/** Replaces only the request guard; terminal journal history does not require a currently active worktree. */
export const v355: Migration = {
  version: 355,
  name: 'terminal_skill_request_history',
  idempotent: true,
  sql: REQUEST_PROTOCOL_GUARD_V355_SQL + ';',
};
