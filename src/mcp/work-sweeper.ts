#!/usr/bin/env bun
/**
 * Autonomous sweeper for GBrain Work.
 *
 * Runs on its own interval against Postgres. The silent worker, its coordinator,
 * and every notification can be gone: every deadline is measured on the Postgres
 * clock. Missed pickups and silent workers are released, and unblocked work,
 * unasked questions, sole copies and endless waits are recorded, each once
 * however many sweepers run.
 *
 *   bun run src/mcp/work-sweeper.ts --pg-dsn postgres://... [--interval-ms 15000] [--once]
 */
import { PostgresEngine } from '../core/postgres-engine.ts';
import { redirectStdoutLoggingToStderr } from '../core/console-prefix.ts';
import { ensureWorkGraphBootstrapped, sweepWorkGraph } from '../core/work-graph/index.ts';

const DEFAULT_INTERVAL_MS = 15_000;

function parseFlag(argv: readonly string[], name: string): string | null {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1]! : null;
}

export async function runWorkSweeperCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const writeStdout = process.stdout.write.bind(process.stdout);
  redirectStdoutLoggingToStderr();
  const pgDsn = parseFlag(argv, '--pg-dsn') ?? process.env.GBWORK_PG_DSN ?? process.env.DATABASE_URL;
  const intervalMs = Number(parseFlag(argv, '--interval-ms') ?? process.env.GBWORK_SWEEP_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);
  if (!pgDsn || !Number.isSafeInteger(intervalMs) || intervalMs < 100) {
    process.stderr.write('Usage: work-sweeper --pg-dsn <postgres_url> [--interval-ms <n >= 100>] [--once]\n');
    return 2;
  }
  const once = argv.includes('--once');
  let stopping = false;
  let wake = (): void => {};
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      stopping = true;
      wake();
    });
  }

  const engine = new PostgresEngine();
  await engine.connect({ engine: 'postgres', database_url: pgDsn, poolSize: 1 });
  try {
    await ensureWorkGraphBootstrapped(engine);
    while (!stopping) {
      try {
        const swept = await sweepWorkGraph(engine);
        if (once || swept.recovered.length + swept.stalled.length + swept.findings.length > 0) writeStdout(`${JSON.stringify(swept)}\n`);
      } catch (err) {
        if (once) throw err;
        process.stderr.write(`[work-sweeper] sweep failed, retrying: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      if (once) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    await engine.disconnect();
  }
  return 0;
}

if (import.meta.main) {
  runWorkSweeperCli().then((code) => process.exit(code), (err) => {
    process.stderr.write(`[work-sweeper] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
