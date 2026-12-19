/**
 * #11676: both cross-modal checks read every query failure as a missing
 * column and graded ok with a schema skip. A cancelled read (SQLSTATE 57014)
 * measured nothing: it is now warn with health unknown. A confirmed missing
 * column (42703 naming it) still qualifies for the compatibility skip.
 * Stub engine, no database.
 */
import { describe, expect, test } from 'bun:test';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { crossModalEntry } from '../src/commands/doctor/checks/data-integrity.ts';

const noProgress = new Proxy({}, { get: () => () => undefined }) as DoctorContext['progress'];
const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });

function run(fail: (sql: string) => Error): Promise<Check[]> {
  const engine = {
    kind: 'pglite',
    async getConfig(key: string) { return key === 'search.unified_multimodal' ? 'true' : null; },
    async executeRaw(sql: string) { throw fail(sql); },
  } as unknown as BrainEngine;
  return crossModalEntry.run({ engine, progress: noProgress, jsonOutput: true } as unknown as DoctorContext) as Promise<Check[]>;
}
const byName = (checks: Check[], name: string) => checks.find(c => c.name === name)!;

describe('cross-modal checks tell a cancelled read from a missing column (#11676)', () => {
  test('a cancelled read is warn with unknown health on both checks', async () => {
    const checks = await run(() => pgError('57014', 'canceling statement due to statement timeout'));
    for (const name of ['cross_modal_modality_backfill', 'unified_multimodal_coverage']) {
      const c = byName(checks, name);
      expect([name, c.status]).toEqual([name, 'warn']);
      expect(c.details).toMatchObject({ health: 'unknown' });
      expect(c.message).toContain('canceling statement');
    }
  });

  test('a missing modality or embedding_multimodal column is still a compatibility skip', async () => {
    const checks = await run(sql => sql.includes('embedding_multimodal')
      ? pgError('42703', 'column cc.embedding_multimodal does not exist')
      : pgError('42703', 'column "modality" does not exist'));
    expect(byName(checks, 'cross_modal_modality_backfill')).toMatchObject({ status: 'ok', message: 'modality column not present (pre-v0.27.1 brain); skipped' });
    expect(byName(checks, 'unified_multimodal_coverage')).toMatchObject({ status: 'ok', message: 'embedding_multimodal column not present yet; skipped' });
  });
});
