import type { Migration } from './types.ts';
import { resizeTakesEmbedding } from './helpers.ts';

export const v142: Migration = {
  version: 142,
  name: 'takes_embedding_dimension_matches_config',
  idempotent: true,
  sql: '',
  handler: async (engine) => {
    // Skew guard (see renumber note above): branch-tester DBs at v141
    // missed extract_rollup_expected_limit; IF NOT EXISTS makes this free
    // everywhere else.
    await engine.executeRaw(
      `ALTER TABLE extract_rollup_7d
           ADD COLUMN IF NOT EXISTS expected_limit_count INTEGER NOT NULL DEFAULT 0`,
    );
    const dims = await resizeTakesEmbedding(engine, 142);
    if (dims !== null) process.stderr.write(`  v142: takes.embedding resized to vector(${dims}); existing take vectors cleared\n`);
  },
};
