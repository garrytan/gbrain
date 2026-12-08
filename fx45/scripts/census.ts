/** Scratch census (never committed): per carried table row count, bytes, largest row, index/table size, free disk. Usage: bun census.ts DIR [--json out] */
import { join } from 'node:path';
import { writeFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const WT = '/var/tmp/managed2/fx-wt';
const { PGLiteEngine } = await import(`${WT}/src/core/pglite-engine.ts`);
const DIR = process.argv[2]!; const outJson = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;
export const TABLES = ['git_canonical_brain','op_checkpoints','op_checkpoint_paths','persistence_brain','persistence_host_bindings','persistence_counters','persistence_effects','persistence_local_writers','persistence_requests','persistence_source_bindings','persistence_topology_changes','persistence_worktree_refreshes','persistence_worktrees','persistence_writer_protocols','sync_wanted_markers'];
import { existsSync, readFileSync } from 'node:fs';
const PGU = existsSync(join(DIR, 'pg-url.txt')) ? readFileSync(join(DIR, 'pg-url.txt'), 'utf8').trim() : null;
let engine: any;
if (PGU) { const { PostgresEngine } = await import(`${WT}/src/core/postgres-engine.ts`); engine = new PostgresEngine(); await engine.connect({ database_url: PGU, poolSize: 2 }); }
else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite', database_path: join(DIR, 'brain.pglite') }); }
const rows: any[] = [];
for (const t of TABLES) {
  const [r] = await engine.executeRaw<any>(`SELECT count(*)::bigint AS rows,
    COALESCE(sum(pg_column_size(x.*)),0)::bigint AS col_bytes, COALESCE(max(pg_column_size(x.*)),0)::bigint AS max_col_bytes,
    COALESCE(sum(length(row_to_json(x)::text)),0)::bigint AS json_bytes, COALESCE(max(length(row_to_json(x)::text)),0)::bigint AS max_json_bytes FROM ${t} x`);
  const [sz] = await engine.executeRaw<any>(`SELECT pg_total_relation_size('${t}'::regclass)::bigint AS total, pg_table_size('${t}'::regclass)::bigint AS tbl, pg_indexes_size('${t}'::regclass)::bigint AS idx, pg_relation_size('${t}'::regclass)::bigint AS heap`);
  rows.push({ table: t, rows: Number(r.rows), col_bytes: Number(r.col_bytes), max_col_bytes: Number(r.max_col_bytes), json_bytes: Number(r.json_bytes), max_json_bytes: Number(r.max_json_bytes), table_bytes: Number(sz.tbl), heap_bytes: Number(sz.heap), index_bytes: Number(sz.idx), total_bytes: Number(sz.total) });
}
// Calibration: wall time of one full SELECT * read of each table (the TS-side read the seed/verify do), and of the copied baseline relations.
const readMs = async (t: string) => { const a = performance.now(); const r = await engine.executeRaw<any>(`SELECT * FROM ${t}`); return { ms: performance.now() - a, n: r.length }; };
for (const r of rows) { const m = await readMs(r.table); r.read_ms = m.ms; }
const baseline: any[] = [];
for (const t of ['pages', 'content_chunks', 'page_versions']) { const [c] = await engine.executeRaw<any>(`SELECT count(*)::bigint AS rows, COALESCE(sum(length(row_to_json(x)::text)),0)::bigint AS json_bytes FROM ${t} x`); const m = await readMs(t); baseline.push({ table: t, rows: Number(c.rows), json_bytes: Number(c.json_bytes), read_ms: m.ms }); }
const gap = await engine.executeRaw<any>(`SELECT count(*)::int AS n FROM op_checkpoints WHERE op='sync-identity-downgrade'`);
const [pages] = await engine.executeRaw<any>(`SELECT count(*)::int AS n FROM pages`);
const [dbsz] = await engine.executeRaw<any>(`SELECT pg_database_size(current_database())::bigint AS b`);
const [allp] = await engine.executeRaw<any>(`SELECT COALESCE(sum(pg_total_relation_size(c.oid)),0)::bigint AS b FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r'`);
const du = PGU ? 0 : Number(execFileSync('du', ['-sb', join(DIR, 'brain.pglite')]).toString().split('\t')[0]);
const df = execFileSync('df', ['-B1', '--output=avail,size', DIR]).toString().trim().split('\n')[1]!.trim().split(/\s+/).map(Number);
const out = { dir: DIR, arm: PGU ? 'postgres16' : 'pglite', pages: pages.n, sync_identity_downgrade_gap_rows: gap[0].n, database_bytes: Number(dbsz.b), public_tables_total_bytes: Number(allp.b), pglite_dir_du_bytes: du, free_disk_bytes: df[0], volume_bytes: df[1], tables: rows, baseline_read: baseline,
  carried_sum: { read_ms: rows.reduce((a, r) => a + r.read_ms, 0), rows: rows.reduce((a, r) => a + r.rows, 0), col_bytes: rows.reduce((a, r) => a + r.col_bytes, 0), json_bytes: rows.reduce((a, r) => a + r.json_bytes, 0), total_bytes: rows.reduce((a, r) => a + r.total_bytes, 0), index_bytes: rows.reduce((a, r) => a + r.index_bytes, 0) } };
if (outJson) writeFileSync(outJson, JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
await engine.disconnect();
