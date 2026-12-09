const root = process.argv[2]!;
const { PGLiteEngine } = await import(`${root}/src/core/pglite-engine.ts`);
const { operationsByName } = await import(`${root}/src/core/operations.ts`);
const engine = new PGLiteEngine();
await engine.connect({});
await engine.initSchema();
try {
  for (const row of [
    { model: 'fixture:old', provider: 'fixture', phase: null, input_tokens: 99, output_tokens: 98, cache_read_tokens: 97, cache_write_tokens: 96, cost_usd: 9, created_at: '2000-01-01T00:00:00.000Z' },
    { model: 'fixture:priced', provider: 'fixture', phase: 'job:proof', input_tokens: 2, output_tokens: 3, cache_read_tokens: 5, cache_write_tokens: 7, cost_usd: 0.5, created_at: '2026-12-08T00:00:00.000Z' },
    { model: 'fixture:unpriced', provider: 'fixture', phase: null, input_tokens: 11, output_tokens: 13, cache_read_tokens: 17, cache_write_tokens: 19, cost_usd: null, created_at: '2026-12-08T00:01:00.000Z' },
  ]) await engine.logChatUsage(row);
  const ctx = { engine, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: true, sourceId: 'default' };
  process.stdout.write(JSON.stringify(await operationsByName.get_usage!.handler(ctx as never, { days: 30 })));
} finally { await engine.disconnect(); }
