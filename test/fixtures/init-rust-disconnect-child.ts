// Child of test/init-rust-disconnect.test.ts: runs initRust against a fake engine whose disconnect always throws.
import { initRust } from '../../src/commands/init-rust.ts';

const mode = process.argv[2];
const fake = {
  connect: async () => {},
  initSchema: async () => { if (mode === 'primary') throw new Error('primary failure'); },
  getStats: async () => ({ page_count: 0 }),
  disconnect: async () => { throw new Error('disconnect failure'); },
};
try {
  await initRust({ jsonOutput: true, customPath: process.argv[3], aiOpts: { noEmbedding: true }, apiKey: null, schemaPack: 'gbrain-base-v2',
    skipEmbedCheck: true, engineFactory: (async () => fake) as never });
  process.stdout.write('RESULT ok\n');
} catch (e) {
  process.stdout.write(`RESULT error: ${(e as Error).message}\n`);
}
