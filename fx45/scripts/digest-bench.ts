/** Scratch (never committed): wall time of the TS-side full-relation digest (verify.ts primaryRelationDigest) per table, on the primary only.
 *  Calibrates the verify pass: baseline relations (copied today) vs the persistence tables (not copied today). Usage: bun digest-bench.ts DIR --out f.json */
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const WT = '/var/tmp/managed2/fx-wt';
const DIR = process.argv[2]!; const OUT = process.argv[process.argv.indexOf('--out') + 1]!;
process.env.GBRAIN_HOME = join(DIR, 'home');
const PGU = existsSync(join(DIR, 'pg-url.txt')) ? readFileSync(join(DIR, 'pg-url.txt'), 'utf8').trim() : null;
let engine: any;
if (PGU) { const { PostgresEngine } = await import(`${WT}/src/core/postgres-engine.ts`); engine = new PostgresEngine(); await engine.connect({ database_url: PGU, poolSize: 2 }); }
else { const { PGLiteEngine } = await import(`${WT}/src/core/pglite-engine.ts`); engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite', database_path: join(DIR, 'brain.pglite') }); }
const { openReadSource } = await import(`${WT}/src/shadow/read-pool.ts`);
const { primaryRelationDigest } = await import(`${WT}/src/core/engine-swap/verify.ts`);
const reads = openReadSource(engine, { pauseMs: 0 });
const TABLES = ['pages','content_chunks','page_versions','git_canonical_brain','op_checkpoints','op_checkpoint_paths','persistence_brain','persistence_host_bindings','persistence_counters','persistence_effects','persistence_local_writers','persistence_requests','persistence_source_bindings','persistence_topology_changes','persistence_worktree_refreshes','persistence_worktrees','persistence_writer_protocols','sync_wanted_markers'];
const out: any[] = [];
for (const t of TABLES) {
  const pk = await engine.executeRaw<any>(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey) WHERE i.indrelid='${t}'::regclass AND i.indisprimary ORDER BY array_position(i.indkey::int[], a.attnum::int)`);
  const key = pk.map((r: any) => r.attname);
  if (!key.length) { out.push({ table: t, error: 'no primary key' }); continue; }
  const a = performance.now();
  try { const d = await primaryRelationDigest(reads, t, key); out.push({ table: t, key, rows: d.rows, ms: performance.now() - a }); }
  catch (e: any) { out.push({ table: t, key, error: String(e.message).slice(0, 200) }); }
}
writeFileSync(OUT, JSON.stringify(out, null, 1));
for (const r of out) console.log(r.table, r.rows ?? '', r.ms ? Math.round(r.ms) + ' ms' : r.error);
await reads.close().catch(() => undefined); await engine.disconnect();
