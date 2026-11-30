/**
 * A seed process the e2e test kills (test/e2e/shadow-seed-pieces.test.ts, "a lost client releases the backend"): it runs
 * the piece seed against the database in argv, stalls inside the first `pages` piece and prints one `STALL {json}` line
 * with its backend pid and the timeouts the piece set. The parent then SIGKILLs it and watches the backend.
 *
 * argv: <database url> <shadow dir> <idle|active> <piece deadline ms> <addon path>
 */
import { join } from 'node:path';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { openRustStore } from '../../src/core/rust-engine/store.ts';
import { runPieceSeed, type PieceTarget } from '../../src/shadow/seed-pieces.ts';

const [, , url, dir, mode, deadline, addonPath] = process.argv as [string, string, string, string, 'idle' | 'active', string, string];

const engine = new PostgresEngine();
await engine.connect({ engine: 'postgres', database_url: url, poolSize: 2 } as never);
const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } });
const store = await openRustStore(addon, join(dir, 'store')) as unknown as PieceTarget & { close(): Promise<void> };
await runPieceSeed(engine, store, {
  dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'postgres', addonBuild: 'test-build', batchRows: 3, budgetMs: null, pieceMaxBytes: 4_000,
  pieceDeadlineMs: Number(deadline),
  faults: {
    inPiece: async (relation, tx) => {
      if (relation !== 'pages') return;
      const [row] = await tx.executeRaw(`SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS st, current_setting('idle_in_transaction_session_timeout') AS it`);
      process.stdout.write(`STALL ${JSON.stringify(row)}\n`);
      if (mode === 'idle') await new Promise(() => {});
      else await tx.executeRaw('SELECT pg_sleep(300)');
    },
  },
});
await store.close();
await engine.disconnect();
