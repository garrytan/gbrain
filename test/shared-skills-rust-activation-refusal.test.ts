import { expect, test } from 'bun:test';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';

test('Rust shared-skill activation refuses before raw SQL', async () => {
  let rawSql = false;
  const engine = {
    kind: 'rust',
    capabilities: new Set(),
    executeRaw: async () => { rawSql = true; return []; },
  } as never;
  await expect(activateSharedSkillPersistence(engine, { confirmQuiesced: true }))
    .rejects.toMatchObject({ code: 'engine_capability_missing', reason: 'raw_sql' });
  expect(rawSql).toBe(false);
});
