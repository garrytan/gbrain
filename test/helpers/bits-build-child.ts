/** Starts the sign-bit index build and exits at once, as a short command does (vector-bits-index-postgres.test.ts). */
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { startBitsIndexBuild } from '../../src/core/postgres-engine/vector-bits-build.ts';

const engine = new PostgresEngine();
await engine.connect({ database_url: process.env.BITS_TEST_URL!, poolSize: 2 });
const result = await startBitsIndexBuild(engine, line => console.log(line), { autoThresholdBytes: 0, minChunks: 0, availableDiskBytes: 1 << 30 });
console.log(JSON.stringify(result));
process.exit(0);
