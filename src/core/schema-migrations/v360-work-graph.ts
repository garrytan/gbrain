import type { Migration } from './types.ts';
import { WORK_GRAPH_SCHEMA_SQL } from '../work-graph/schema.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// The work graph: ten work_* tables that record who owns a piece of work, what
// proves it, and what blocks it. src/core/work-graph/schema.ts describes each.
export const v360: Migration = {
  version: 360,
  name: 'work_graph',
  idempotent: true,
  sql: WORK_GRAPH_SCHEMA_SQL,
};
