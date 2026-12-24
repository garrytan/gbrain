/**
 * Fixture for test/autopilot-stop-pglite.serial.test.ts. Usage: bun autopilot-stop-pglite.ts <mode> <database folder> <confirmed file>.
 *   mid-write saves pages, notes each confirmed one in the file, then freezes inside a transaction that has written 20,000 rows.
 *   long-step builds a vector index, which blocks the process for seconds without writing anything, then prints DONE.
 *   long-script does the same in a script of several statements, as a migration does.
 */
import { appendFileSync } from 'node:fs';
import { startAutopilotWatch } from '../../src/commands/autopilot-watch.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';

const [mode, dataDir, confirmed] = process.argv.slice(2) as [string, string, string];
const engine = new PGLiteEngine();
await engine.connect({ engine: 'pglite', database_path: dataDir });
await engine.initSchema();
const watch = startAutopilotWatch({ reportMs: 100, quietMs: 200, stop: { afterMs: 1_000, dataDir } });
watch.cycleStarted();
if (mode === 'mid-write') {
  for (let i = 0; i < 60; i++) {
    await engine.putPage(`notes/note-${i}`, { type: 'note', title: `Note ${i}`, compiled_truth: `Made-up text ${i}. `.repeat(200), timeline: '', frontmatter: {} });
    appendFileSync(confirmed, `notes/note-${i}\n`);
  }
  await engine.transaction(async tx => {
    await tx.executeRaw(`INSERT INTO config (key, value) SELECT 'unconfirmed.' || g, repeat('x', 500) FROM generate_series(1, 20000) g`);
    await tx.executeRaw(`UPDATE pages SET compiled_truth = 'unconfirmed'`);
    for (;;);
  });
}
await engine.executeRaw('CREATE TABLE vectors AS SELECT g AS id, (SELECT array_agg(random())::vector(256) FROM generate_series(1, 256 + g * 0)) AS embedding FROM generate_series(1, 3000) g');
const build = 'CREATE INDEX ON vectors USING hnsw (embedding vector_cosine_ops) WITH (m = 32, ef_construction = 400)';
if (mode === 'long-script') await engine.db.exec(`SELECT 1; ${build}; SELECT 2;`);
else await engine.executeRaw(build);
watch.cycleDone(true);
watch.dispose();
await engine.disconnect();
console.log('DONE');
