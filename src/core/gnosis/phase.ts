import type { BrainEngine } from '../engine.ts';
import type { PhaseResult } from '../cycle.ts';
import type { ExtractAtomsOpts } from '../cycle/extract-atoms.ts';
import { inactiveReason, maintenanceSummary } from './status.ts';
import { runSyntheticTick } from './tick.ts';
import { profile } from './records.ts';

export async function profilePhase(engine: BrainEngine, source: string, marker: unknown, opts: ExtractAtomsOpts): Promise<PhaseResult> {
  const start = performance.now();
  const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...[opts.signal, opts.stopSignal].filter(s => !!s)]);
  const fixture = opts.gnosis;
  const blocked = signal.aborted ? 'cancelled' : marker !== profile ? 'schema_mismatch' : !fixture || opts._managedRetry || opts.batchReplayOnly
    ? await inactiveReason(engine, source, marker) : opts.dryRun ? 'disabled' : null;
  let summary = maintenanceSummary(blocked ?? 'unexpected', source, crypto.randomUUID());
  if (fixture && !blocked) {
    await runSyntheticTick(engine, { ...fixture, source, report(status, result) {
      summary = { ...result, source };
      fixture.report(status, summary);
    } }, signal);
  }
  return { phase: 'extract_atoms', status: summary.degraded ? 'warn' : 'ok', duration_ms: Math.round(performance.now() - start),
    summary: summary.why, details: { gnosis: summary, reason: summary.code } };
}
