import type { BrainEngine } from '../../src/core/engine.ts';

export interface PlanNode { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows'?: number; 'Rows Removed by Filter'?: number; 'Rows Removed by Join Filter'?: number; 'Actual Loops'?: number; Plans?: PlanNode[] }
export const planNodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(planNodes)];

const literal = (v: unknown): string => v === null || v === undefined ? 'NULL'
  : `'${(Array.isArray(v) ? `{${v.map(x => JSON.stringify(String(x))).join(',')}}` : String(v)).replaceAll("'", "''")}'`;

/**
 * The plan a statement ran with as a prepared statement under `mode`. plan_cache_mode has no effect on an EXPLAIN with
 * bound parameters: Postgres always plans that for the values it was given.
 */
export async function explainPrepared(engine: BrainEngine, sql: string, params: readonly unknown[], mode: 'force_custom_plan' | 'force_generic_plan'): Promise<PlanNode> {
  return engine.transaction(async tx => {
    await tx.executeRaw(`SELECT set_config('plan_cache_mode', $1, true), set_config('jit', 'off', true), set_config('standard_conforming_strings', 'on', true)`, [mode]);
    await tx.executeRaw(`PREPARE explain_prepared AS ${sql}`);
    try {
      const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE explain_prepared${params.length ? `(${params.map(literal).join(', ')})` : ''}`);
      const raw = row!['QUERY PLAN'];
      return ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan;
    } finally {
      await tx.executeRaw('DEALLOCATE explain_prepared');
    }
  });
}
