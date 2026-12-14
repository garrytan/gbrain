// Child of test/rust-init-concurrent.test.ts.
//   init <path> <model> <dims> [pauseDir] [schema]: runs initRust on a real Rust engine. With pauseDir it stops in the
//     engine constructor, after init's existence check, writes <pauseDir>/paused and waits for <pauseDir>/go. With
//     `schema` too, it stops again after connect and the freshness read, as initSchema starts: it writes
//     <pauseDir>/schema-paused and waits for <pauseDir>/schema-go.
//   read <path>: prints the store's embedding identity as one RESULT line.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initRust } from '../../src/commands/init-rust.ts';
import { createEngine } from '../../src/core/engine-factory.ts';

const [mode, path, model, dims, pauseDir, pauseAt] = process.argv.slice(2);

async function waitAt(name: string): Promise<void> {
  writeFileSync(join(pauseDir!, `${name}paused`), '');
  while (!existsSync(join(pauseDir!, `${name}go`))) await Bun.sleep(25);
}

if (mode === 'read') {
  const config = { engine: 'rust' as const, database_path: path };
  const engine = await createEngine(config);
  await engine.connect(config);
  try {
    const identity = { embedding_model: await engine.getConfig('embedding_model'), embedding_dimensions: await engine.getConfig('embedding_dimensions') };
    process.stdout.write(`RESULT ${JSON.stringify(identity)}\n`);
  } finally { await engine.disconnect(); }
} else {
  const engineFactory: typeof createEngine = async (config) => {
    if (pauseDir) await waitAt('');
    const engine = await createEngine(config);
    if (pauseAt === 'schema') {
      // Wrapped after connect: an owner client installs its forwarded members (initSchema among them) as it connects.
      const connect = engine.connect.bind(engine);
      engine.connect = async (...args: Parameters<typeof engine.connect>) => {
        await connect(...args);
        const initSchema = engine.initSchema.bind(engine);
        engine.initSchema = async () => { await waitAt('schema-'); return initSchema(); };
      };
    }
    return engine;
  };
  await initRust({ jsonOutput: true, customPath: path, aiOpts: { embedding_model: model, embedding_dimensions: Number(dims) }, apiKey: null,
    schemaPack: 'gbrain-base-v2', skipEmbedCheck: true, embeddingRequested: true, engineFactory });
  process.stdout.write('RESULT initialised\n');
}
