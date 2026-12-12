import { test } from 'bun:test';
import { PGLiteEngine } from '/var/tmp/ra/wt-textfix/src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '/var/tmp/ra/wt-textfix/test/helpers/persistence-postgres.ts';
const VALS: Array<[string, number]> = [['1e39', 1e39], ['-1e39', -1e39], ['3.5e38', 3.5e38], ['3.4028236e38', 3.4028236e38], ['1e300', 1e300]];
async function run(label: string, engine: any) {
  for (const [name, v] of VALS) for (const [kind, mk] of [['plain', (n: number) => { const a: any = new Array(1536).fill(0); a[0] = 0.5; a[1] = n; return a; }], ['f32', (n: number) => { const a = new Float32Array(1536); a[0] = 0.5; a[1] = n; return a; }]] as const) {
    try { const r = await engine.searchVector(mk(v), { limit: 5 }); console.log(`RANGE ${label} ${kind} ${name}: OK ${r.length}`); }
    catch (e: any) { console.log(`RANGE ${label} ${kind} ${name}: ${e.code} ${JSON.stringify(e.message)}`); }
  }
}
test('range', async () => {
  const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
  await run('pglite', lite); await lite.disconnect();
  const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
  await run('postgres', pg.engine); await pg.engine.disconnect(); await pg.close();
}, 300000);
