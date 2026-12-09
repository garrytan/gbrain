/**
 * Protects: a real Rust Doctor reports unsupported receipt inspection as health unknown before any SQL call.
 * Fails on: the raw table probe throwing, or an absent Rust receipt store being presented as healthy/empty.
 * Existing coverage: the SQL doctor case in people-synthesize-9906.test.ts cannot exercise Rust's missing raw_sql.
 * Seam: observe executeRaw on the actual addon-backed engine without replacing its behavior. No receipt fixtures.
 */
import { expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { peoplePromotionsPendingCheck } from '../src/commands/doctor/checks/people-promotions.ts';
import { checkHealthUnknown, runWaveChecks } from '../src/commands/doctor/wave-checks.ts';
import { classifyWaveFindings, remediationExitStatus } from '../src/commands/doctor/remediate.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';

const withAddon = test.skipIf(!rustArmRequested() && !existsSync(rustArmAddonPath()));

withAddon('Rust people-promotion receipt inspection warns as unsupported, never healthy empty, without raw SQL', async () => {
  const brain = await openRustBrain();
  const engine = brain.engine as unknown as BrainEngine;
  const raw = spyOn(engine, 'executeRaw');
  try {
    expect(engine.kind).toBe('rust');
    expect(engine.capabilities.has('raw_sql')).toBe(false);
    for (const scope of [undefined, [], ['default']]) {
      const check = await peoplePromotionsPendingCheck(engine, scope);
      expect(check).toMatchObject({
        name: 'people_promotions_pending', status: 'warn',
        details: { health: 'unknown', reason: 'engine_capability_missing', capability: 'raw_sql' },
      });
      expect(check.message).toContain('people_promotions_pending');
      expect(check.message).toContain('Health unknown');
      expect(check.details?.pending).not.toBe(0);
      expect(check.details?.receipts).toBeUndefined();
      expect(checkHealthUnknown(check)).toBe(true);
    }
    const waves = await runWaveChecks(engine, { ids: new Set(['people_promotions_pending']) });
    expect(waves).toHaveLength(1);
    expect(waves[0]?.state).toBe('unknown');
    const findings = classifyWaveFindings(waves, waves, { repairs: [] });
    expect(findings).toMatchObject([{ check_id: 'people_promotions_pending', class: 'pending' }]);
    expect(remediationExitStatus({
      doctor_run_id: 'receipt-unknown', brain_score_initial: 100, brain_score_final: 100,
      brain_score_target: 90, target_reached: true, submitted: [], aborted_count: 0,
    }, findings)).toBe(1);
    expect(raw).not.toHaveBeenCalled();
  } finally {
    raw.mockRestore();
    try { await brain.engine.disconnect(); } finally { removeBrainDir(brain.dir); }
  }
}, 60_000);
