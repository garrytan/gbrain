import type { BrainEngine } from '../../src/core/engine.ts';

/** Every row of every table, as text, but for what a running process writes about itself. */
const PROCESS = /^(persistence_(consumers|brain|claims?|heartbeats?|sessions?)|gbrain_cycle_locks|sync_notifier_leases|minion_.*|mcp_.*|oauth_.*|access_tokens|.*_heartbeats?|search_stats.*|query_.*)$/;
/** Config keys and columns a server's own upkeep changes while it runs. */
const UPKEEP: Record<string, string> = { config: "SELECT * FROM config WHERE key NOT IN ('persistence.true_up.compacted_swept_through', 'persistence.maintenance.last_compaction')", persistence_worktrees: "SELECT to_jsonb(w) - 'heartbeat_at' FROM persistence_worktrees w",
  // A server registers itself some time after it answers.
  persistence_local_writers: "SELECT * FROM persistence_local_writers WHERE lane = 'cli'" };
export async function tableDigests(engine: BrainEngine): Promise<Record<string, string>> {
  const tables = await engine.executeRaw<{ name: string }>("SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname=ANY(current_schemas(false)) ORDER BY 1");
  const rows: Record<string, string> = {};
  for (const { name } of tables) if (!PROCESS.test(name)) rows[name] = (await engine.executeRaw<{ digest: string }>(`SELECT COALESCE(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS digest FROM (${UPKEEP[name] ?? `SELECT * FROM "${name}"`}) t`))[0]!.digest;
  return rows;
}
