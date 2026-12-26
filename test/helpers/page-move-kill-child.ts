/**
 * Moves one page with `gbrain pages move` and kills this process outright when the write in the source `at` reaches the
 * step `point` (src/core/persistence/fault-points.ts). It exits 0 when that step never came.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { cli } from './pages-move.ts';

const [kind, database, point, at, slug] = process.argv.slice(2) as [string, string, string, string, string];
const engine: BrainEngine = kind === 'postgres' ? new PostgresEngine() : new PGLiteEngine();
await engine.connect(kind === 'postgres' ? { database_url: database, poolSize: 4 } as never : { database_path: database });
const words = [slug, '--from', 'default', '--to', 'private'];
const { doc } = await cli(engine, ...words);
if (doc.blocked.length) throw new Error(JSON.stringify(doc.blocked));
installFaultHook(async (name, detail) => { if (name === point && detail.sourceId === at) process.kill(process.pid, 'SIGKILL'); });
await cli(engine, ...words, '--apply', '--expect', doc.hash);
process.exit(0);
