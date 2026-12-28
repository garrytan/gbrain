/**
 * #9842 (updated for #13086): on a managed brain, `repair generations --mode release-held` preview must refuse
 * any non-releasable key with the exact reason the apply gives so the printed apply command can never list a key
 * that apply refuses. Supported managed keys (`atom` `source_slug:` and `chronicle_event` `depth:` with a live
 * origin page) preview as releasable; unsupported managed keys (such as `atom` `transcript_key:`) and missing-origin
 * keys refuse in preview with the exact apply reason. PGLite always, Postgres when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain, pathologicalArms } from './pathological/harness.ts';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

for (const { backend, databaseUrl } of pathologicalArms()) {
  describe(`#9842 managed release-held preview (${backend})`, () => {
    test('unsupported managed keys and missing-origin chronicle_event keys are refused in preview with the apply reason', async () => {
      await managedBrain(async ({ engine }) => {
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, proposal, proposal_bytes, attempts)
           VALUES ('default', 'atom', 'transcript_key:session-9842', 0, 'held', 'held:h-9842-atom', 'h-9842-atom', 'hash-9842-a', 'shrunk', '{}'::jsonb, '[]'::jsonb, 2, 1),
                  ('default', 'chronicle_event', 'depth:meetings/acme-example-sync', 0, 'held', 'held:h-9842', 'h-9842', 'hash-9842', 'shrunk', '{}'::jsonb, '[]'::jsonb, 2, 1)`);
        const scope = await resolveRepairScope(engine, 'default');
        const runner = await repairRunner(engine, { apply: false, logger: quiet });

        const atomPreview = await runner.run('generations', scope, {
          explicit: true,
          sourceFlag: 'default',
          generations: { kind: 'atom', mode: 'release-held', held: true },
        });
        expect(atomPreview.listing).toEqual([
          expect.objectContaining({ class: 'refused', detail: expect.stringContaining('a managed release publishes atom page keys and chronicle_event depth keys only') }),
        ]);

        const chronPreview = await runner.run('generations', scope, {
          explicit: true,
          sourceFlag: 'default',
          generations: { kind: 'chronicle_event', mode: 'release-held', held: true },
        });
        expect(chronPreview.listing).toEqual([
          expect.objectContaining({ class: 'refused', detail: expect.stringContaining('origin page meetings/acme-example-sync is gone') }),
        ]);

        const rows = await engine.executeRaw<{ hold_id: string; state: string }>(
          `SELECT hold_id, state FROM derived_generations WHERE hold_id IN ('h-9842', 'h-9842-atom') ORDER BY hold_id`,
        );
        expect(rows).toEqual([
          { hold_id: 'h-9842', state: 'held' },
          { hold_id: 'h-9842-atom', state: 'held' },
        ]);
      }, { databaseUrl });
    }, 240_000);
  });
}
