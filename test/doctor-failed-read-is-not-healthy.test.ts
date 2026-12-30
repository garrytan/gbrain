/**
 * A doctor check whose query failed says so for every result it declares (#14967, #14968). The cross-modal checks
 * answered "column not present; skipped", ok, for any error; a failed frontmatter scan left frontmatter_repairable out.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Check } from '../src/commands/doctor.ts';
import { frontmatterEntry } from '../src/commands/doctor/checks/content-quality.ts';
import { crossModalEntry } from '../src/commands/doctor/checks/data-integrity.ts';
import type { DoctorEntry } from '../src/commands/doctor/context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const statuses = async (entry: DoctorEntry, engine: unknown) => Object.fromEntries(
  (await entry.run({ engine, args: [], progress: { heartbeat() {} } } as never) as Check[]).map(c => [c.name, c.status]));
const failing = (error: Error) => ({ kind: 'pglite', getConfig: async () => 'true', executeRaw: async () => { throw error; } });
const timedOut = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

describe('a doctor check whose query failed', () => {
  test('cross-modal checks warn when their query times out', async () => {
    expect(await statuses(crossModalEntry, failing(timedOut()))).toEqual({ cross_modal_modality_backfill: 'warn', unified_multimodal_coverage: 'warn' });
  });

  test('a failed frontmatter scan is reported for both results the entry declares', async () => {
    expect(await statuses(frontmatterEntry, failing(timedOut()))).toEqual({ frontmatter_integrity: 'warn', frontmatter_repairable: 'warn' });
  });

  describe('control', () => {
    let engine: PGLiteEngine;
    beforeAll(async () => {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }, 120_000);
    afterAll(() => engine.disconnect());

    test('a schema from before the columns is still a healthy skip', async () => {
      await engine.setConfig('search.unified_multimodal', 'true');
      await engine.executeRaw('ALTER TABLE content_chunks DROP COLUMN modality CASCADE, DROP COLUMN embedding_multimodal CASCADE');
      expect(await statuses(crossModalEntry, engine)).toEqual({ cross_modal_modality_backfill: 'ok', unified_multimodal_coverage: 'ok' });
    });
  });
});
