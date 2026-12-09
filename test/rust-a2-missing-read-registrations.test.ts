/**
 * A2 prerequisite inventory, not a parity waiver: these valid-shaped reads and the
 * receipt fixture writer have no served adapter. Each must refuse with its own
 * exact capability/member, never fabricate empty data or mutate a populated page.
 * An absent expected registration remains an open strict-audit gap after this test.
 */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const available = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!available && (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
    || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`A2 prerequisite refusal proof requires ${rustArmAddonPath()}`);
}
const withAddon = test.skipIf(!available);
const slug = 'notes/a2-missing-read';
const cases: Array<{ member: string; capability: 'pages' | 'links'; call: (e: BrainEngine, id: number) => Promise<unknown> }> = [
  { member: 'listValidTimeIdentities', capability: 'pages', call: e => e.listValidTimeIdentities({ slug, sourceId: 'default', sourceIds: null, excludePrivate: true }) },
  { member: 'readCursorEdition', capability: 'pages', call: (e, id) => e.readCursorEdition({ pageId: id, revision: 'a2-current' }) },
  { member: 'pickValidTimeEdition', capability: 'pages', call: (e, id) => e.pickValidTimeEdition({ pageId: id, asOf: '2020-01-01', excludePrivate: true, pinOrd: null, inlineMaxBytes: 65_536 }) },
  { member: 'readPageVersionEdition', capability: 'pages', call: (e, id) => e.readPageVersionEdition({ pageId: id, versionId: 1, includeWriteOrigin: true }) },
  { member: 'listAmendmentsNotApplied', capability: 'links', call: (e, id) => e.listAmendmentsNotApplied({ pageId: id, editionFrom: '2020-01-01', asOf: '2020-02-01', excludePrivate: true, sourceIds: ['default'], limit: 10 }) },
  { member: 'listPageRefsByIds', capability: 'pages', call: (e, id) => e.listPageRefsByIds([id]) },
  { member: 'listHeldFenceCells', capability: 'pages', call: e => e.listHeldFenceCells([{ sourceId: 'default', slug, rowNum: 1, claim: 'preserved', partial: false }]) },
  { member: 'upsertWriteGateReceipt', capability: 'pages', call: (e, id) => e.upsertWriteGateReceipt({ target_table: 'timeline_entries', target_id: String(id), source_id: 'default', content_hash: 'h1', tier: 'agent_written', detector_version: 1, verdict: 'flag', reason_families: ['override'], reasons: ['override'], detector_error: false, request_id: null }) },
];

for (const item of cases) {
  withAddon(`A2 missing ${item.member} refuses explicitly without changing a populated page`, async () => {
    const { engine, dir } = await openRustBrain();
    try {
      await engine.putPage(slug, { type: 'note', title: 'Preserved', compiled_truth: 'preserved body', timeline: '' }, { sourceId: 'default' });
      const before = await engine.getPage(slug, { sourceId: 'default' });
      expect(before).not.toBeNull();
      const out = await item.call(engine, before!.id).then(value => ({ value }), error => ({ error }));
      expect('error' in out).toBe(true);
      if (!('error' in out)) throw new Error(`${item.member} returned data instead of refusing`);
      expect(out.error).toBeInstanceOf(OperationError);
      expect(out.error).toMatchObject({ code: 'engine_capability_missing', reason: item.capability,
        detail: `member=${item.member} capability=${item.capability} outcome=none written=nothing` });
      expect(await engine.getPage(slug, { sourceId: 'default' })).toEqual(before);
    } finally {
      await engine.disconnect();
      removeBrainDir(dir);
    }
  }, 30_000);
}
