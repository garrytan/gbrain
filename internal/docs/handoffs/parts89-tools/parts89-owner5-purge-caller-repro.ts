import { strict as assert } from 'node:assert';
import { PGLiteEngine } from '/code/garrytan/gbrain-owner-repro-5/src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '/code/garrytan/gbrain-owner-repro-5/test/helpers/persistence-postgres.ts';
import { openRustBrain, removeBrainDir } from '/code/garrytan/gbrain-owner-repro-5/test/engine-parity/rust-arm.ts';
import { sourceHasBeliefEvents } from '/code/garrytan/gbrain-owner-repro-5/src/core/belief/purge.ts';
// Additional reproduction script, not the original85 test. Imports only exact-owner files.
// A fresh source has no belief events: sourceHasBeliefEvents must return false, not raw-SQL refusal.
let failed = false;
for (const backend of ['pglite', 'postgres', 'rust']) {
  let engine: any;
  let close: () => Promise<void>;
  if (backend === 'pglite') {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    close = () => engine.disconnect();
  } else if (backend === 'postgres') {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = pg.engine; close = pg.close;
  } else {
    const brain = await openRustBrain();
    engine = brain.engine;
    close = async () => { await engine.disconnect(); removeBrainDir(brain.dir); };
  }
  try {
    // Storage sanity control: the exact owner already has a typed empty-ledger read.
    assert.equal((await engine.listBeliefCarrierEvents('default', 0)).length, 0);
    console.log(`PASS ${backend} typed listBeliefCarrierEvents('default', 0) => []`);
    try {
      const result = await sourceHasBeliefEvents(engine, 'default');
      assert.equal(result, false);
      console.log(`PASS ${backend} production sourceHasBeliefEvents('default') => false`);
    } catch (error: any) {
      failed = true;
      console.log(`FAIL ${backend} production sourceHasBeliefEvents('default') expected false`);
      console.log(JSON.stringify({ name: error.name, code: error.code, capability: error.capability, message: error.message, details: error.details }));
      console.log(error.stack);
    }
  } finally { await close(); }
}
process.exitCode = failed ? 1 : 0;
