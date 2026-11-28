import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { runSharedSkillsMigration } from '../src/core/shared-skills/migration.ts';
import { stubSourceMembers } from './helpers/source-members-stub.ts';

function fixture() {
  const config = new Map<string, string>();
  const source = { id: 'archive', incarnation: randomUUID(), local_path: null as string | null };
  const brainId = randomUUID();
  const engine = {
    ...stubSourceMembers(() => [source], { defaultHasPages: () => false }),
    readSourceState: async (id: string) => (id === source.id ? { incarnation: source.incarnation, archived: false, local_path: null, config: {} } : null),
    getConfig: async (key: string) => config.get(key) ?? null,
    setConfig: async (key: string, value: string) => { config.set(key, value); },
    executeRaw: async (sql: string) => {
      if (sql.includes('FROM persistence_brain')) return [{ brain_id: brainId, enabled: false, skill_bundles_enabled: false }];
      if (sql.includes('FROM sources')) return [source];
      if (sql.includes('EXISTS(SELECT 1 FROM pages')) return [{ present: false }];
      if (sql.includes('FROM shared_skill_packs')) return [];
      if (sql.includes('FROM source_ingestion_receipts')) return [];
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  } as unknown as BrainEngine;
  const ctx: OperationContext = { engine, sourceId: source.id, config: { engine: 'pglite' }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
  return ctx;
}

test('a rootless source with zero pages owes no 0.53.0 host work', async () => {
  const report = await runSharedSkillsMigration(fixture());
  expect(report.sources[0].stages.map(stage => stage.reason ?? '').join(' ')).not.toContain('db_only_export_required');
  expect(report.sources[0].status).toBe('complete');
  expect(report.status).toBe('complete');
});
