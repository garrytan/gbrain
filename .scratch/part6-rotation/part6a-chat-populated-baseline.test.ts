import { test, expect } from 'bun:test';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { openRustBrain, removeBrainDir } from './engine-parity/rust-arm.ts';
for (const backend of ['pglite', 'postgres', 'rust'] as const) {
  test(`${backend}: populated chat ledger has typed readChatUsage`, async () => {
    const rust = backend === 'rust' ? await openRustBrain() : undefined;
    const sql = backend === 'rust' ? undefined : await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
    const engine = rust?.engine ?? sql!.engine;
    try {
      const row = { model: 'fixture:priced', provider: 'fixture', phase: 'proof', input_tokens: 3, output_tokens: 5, cache_read_tokens: 7, cache_write_tokens: 11, cost_usd: 0.25 };
      // Baseline native fixture exists; no production API is added to the old checkout.
      if (rust) await rust.engine.openStore('populated chat baseline').brain.logChatUsage({ ...row, created_at: null });
      else await engine.executeRaw('INSERT INTO chat_usage_log(model,provider,phase,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [row.model,row.provider,row.phase,3,5,7,11,0.25]);
      const result = await (engine as any).readChatUsage(30);
      expect(result.rows[0].calls).toBe(1);
    } finally { if(sql) await sql.close(); if(rust) { await rust.engine.disconnect(); removeBrainDir(rust.dir); } }
  }, 60_000);
}
