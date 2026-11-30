/**
 * Child for test/pglite-checkpoint-guard.test.ts: writes about 200 MB of WAL
 * through autocommit `executeRaw` statements (never engine.transaction()) into
 * a file-backed PGLite whose max_wal_size is 64 MB, so the automatic
 * checkpoint trigger is crossed many times. Before the guard covered
 * autocommit writes, PGLite ran that checkpoint inline inside the crossing
 * write and spun forever (#5449), so the parent kills this child on a timeout.
 * argv[2]: an empty directory for the brain. argv[3]: how the writes are sent,
 * `autocommit` (the default), or a run of manual transactions: `rollback`
 * (BEGIN, INSERT, ROLLBACK), `chain` (one BEGIN, then INSERT and COMMIT AND
 * CHAIN) or `pipelined` (BEGIN, INSERT and COMMIT sent without waiting, with the
 * next BEGIN sent before the COMMIT settles), `fullpipe` (one BEGIN, then every INSERT, COMMIT and next BEGIN
 * sent without waiting), or `reserved` (one BEGIN, then each INSERT through its own
 * withReservedConnection callback inside it). Prints `done <batches>`.
 */
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PGLITE_START_PARAM_OVERRIDES } from '../../src/core/pglite-embedded-assets.ts';

// The engine starts PGLite with `-c max_wal_size=8GB`, which wins over ALTER SYSTEM; a later `-c` wins over it.
PGLITE_START_PARAM_OVERRIDES.push('-c', 'max_wal_size=64MB');

const path = join(process.argv[2]!, 'brain.pglite');
const engine = new PGLiteEngine();
await engine.connect({ engine: 'pglite', database_path: path } as never);
await engine.executeRaw('CREATE TABLE wal_bulk (id int, v text)');
const [{ max_wal_size: maxWal }] = await engine.executeRaw<{ max_wal_size: string }>('SHOW max_wal_size');
if (maxWal !== '64MB') throw new Error(`max_wal_size is ${maxWal}, not 64MB`);
const mode = process.argv[3] ?? 'autocommit';
const batches = mode === 'autocommit' ? 200 : 120;
const insert = "INSERT INTO wal_bulk SELECT g, md5(random()::text) || repeat('x', 900) FROM generate_series(1, 1000) g";
if (mode === 'chain' || mode === 'reserved' || mode === 'fullpipe') await engine.executeRaw('BEGIN');
let pending: Promise<unknown> = Promise.resolve();
for (let i = 0; i < batches; i++) {
  if (mode === 'autocommit') await engine.executeRaw(insert);
  else if (mode === 'rollback') { await engine.executeRaw('BEGIN'); await engine.executeRaw(insert); await engine.executeRaw('ROLLBACK'); }
  else if (mode === 'chain') { await engine.executeRaw(insert); await engine.executeRaw('COMMIT AND CHAIN'); }
  else if (mode === 'pipelined') {
    const begin = engine.executeRaw('BEGIN');
    await pending;
    await begin;
    await engine.executeRaw(insert);
    pending = engine.executeRaw('COMMIT');
  } else if (mode === 'fullpipe') {
    const sent = [engine.executeRaw(insert), engine.executeRaw('COMMIT'), engine.executeRaw('BEGIN')];
    pending = Promise.all([pending, ...sent]);
  } else if (mode === 'reserved') await engine.withReservedConnection(conn => conn.executeRaw(insert));
  else throw new Error(`unknown mode ${mode}`);
}
await pending;
if (mode === 'chain' || mode === 'reserved' || mode === 'fullpipe') await engine.executeRaw('COMMIT');
await engine.disconnect();
console.log(`done ${batches}`);
process.exit(0);
