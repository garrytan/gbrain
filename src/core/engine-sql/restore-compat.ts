import type { RawQuery } from './executor.ts';
import { joinFragments, renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

export function restoreColumns(exec: RawQuery, tables: string[]) {
  return exec.executeRaw<{ table_name: string; column_name: string }>(`SELECT table_name, column_name
    FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`, [tables]);
}

const RECOVERY_TABLES = ['persistence_requests', 'persistence_effects', 'persistence_topology_changes', 'persistence_worktrees'] as const;

export async function restoreWork(exec: RawQuery, schema: {
  hasTable(table: string): boolean;
  hasCol(table: string, column: string): boolean;
}) {
  const checks: SqlFragment[] = [];
  for (const [index, table] of RECOVERY_TABLES.entries()) {
    if (!schema.hasTable(table)) continue;
    const conditions: SqlFragment[] = [];
    if (schema.hasCol(table, 'recovery')) conditions.push(sqlFragment`recovery IS NOT NULL`);
    if (schema.hasCol(table, 'recovery_bytes')) conditions.push(sqlFragment`recovery_bytes <> 0`);
    if (schema.hasCol(table, 'state')) {
      conditions.push(sqlFragment`state = 'recovering'`);
      if (schema.hasCol(table, 'publication_started')) conditions.push(sqlFragment`publication_started AND state IN ('queued','running')`);
    }
    if (conditions.length) checks.push(sqlFragment`EXISTS (SELECT 1 FROM ${trustedSql(RECOVERY_TABLES[index])} WHERE ${joinFragments(conditions, ' OR ')})`);
  }
  const recovery = checks.length ? joinFragments(checks, ' OR ') : sqlFragment`false`;
  const pending = schema.hasCol('persistence_requests', 'state') ? sqlFragment`state IN ('queued','deferred','running')` : sqlFragment`true`;
  const requests = schema.hasTable('persistence_requests') ? sqlFragment`EXISTS (SELECT 1 FROM persistence_requests WHERE ${pending})` : sqlFragment`false`;
  const unsettled = schema.hasCol('persistence_effects', 'state') ? sqlFragment`state IN ('queued','running')` : sqlFragment`true`;
  const tagged = schema.hasCol('persistence_effects', 'error_code') ? sqlFragment`error_code IN ('restore_recovery','restore_new_brain')` : sqlFragment`false`;
  const effects = schema.hasTable('persistence_effects') ? sqlFragment`EXISTS (SELECT 1 FROM persistence_effects WHERE ${unsettled} OR ${tagged})` : sqlFragment`false`;
  const query = renderFragment(sqlFragment`SELECT ${recovery} AS recovery, ${requests} AS requests, ${effects} AS effects`);
  const [row] = await exec.executeRaw<{ recovery: boolean; requests: boolean; effects: boolean }>(query.text, query.params);
  return row;
}
