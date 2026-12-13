/**
 * #3683 — the empty-fence guard's early return skipped the facts.fence
 * rollup write entirely, so `halt_count` could never increment and doctor
 * extract_health / extract status / extract --explain were structurally
 * blind to a jammed phase (halt_rate pinned at 0 while the phase refused
 * to reconcile).
 *
 * Stub-engine repro from the issue: no database, no filesystem. The guard
 * path must book exactly one rollup UPSERT. Since GBRA-190 G4 a held page no
 * longer halts the phase (the other pages reconcile), so both the guard path
 * and the healthy path book completed=1 / halt=0; doctor fence_integrity
 * names the held rows.
 */

import { describe, test, expect } from 'bun:test';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { upsertExtractRollupDay as rollupDaySql } from '../src/core/engine-sql/extract-bookkeeping.ts';

interface CapturedCall {
  sql: string;
  params: unknown[];
}

function mkEngine(legacyCount: number): { calls: CapturedCall[]; fenceHoldReads: unknown[][]; sourceReads: unknown[][]; groupCounts: unknown[][]; engine: BrainEngine } {
  const calls: CapturedCall[] = [];
  const fenceHoldReads: unknown[][] = [];
  const sourceReads: unknown[][] = [];
  const groupCounts: unknown[][] = [];
  const engine = {
    async executeRaw(sql: string, params: unknown[] = []) {
      calls.push({ sql: sql.trim().replace(/\s+/g, ' '), params });
      if (sql.includes('FROM persistence_brain')) return [{ enabled: false }]; // #6482: the strict mode reader needs one well-formed unmanaged row.
      return [];
    },
    // The rollup upsert is a typed member; it runs the engine-sql statement through this stub's executeRaw.
    async upsertExtractRollupDay(d: never, o?: { preV141?: boolean }) { return rollupDaySql(this as unknown as BrainEngine, d, o); },
    // The guest-source read moved off executeRaw onto the typed listGuestSourceIds; the raw stub answered it with no rows.
    async listGuestSourceIds() { return []; },
    // The legacy-row gate's count moved off executeRaw onto the typed countLegacyFactsPending; the stub answers it with the same one row.
    async listDeletedPageSlugsWithActiveFacts() { return []; },
    async listOntologyObservationSlugs() { return []; },
    // The held fence read moved off executeRaw onto the typed listFenceHoldRows; the raw stub answered it with no rows.
    async listFenceHoldRows(...args: unknown[]) { fenceHoldReads.push(args); return []; },
    // The unfenced-facts scan read the sources table through executeRaw; it is the typed listSourceRoutingRows now, and the stub answers it with no rows.
    async listSourceRoutingRows(...args: unknown[]) { sourceReads.push(args); return []; },
    // The same scan counted its unfenced groups through executeRaw; the typed count answers no groups.
    async countUnfencedFactGroups(...args: unknown[]) { groupCounts.push(args); return []; },
    async listHeldMoveRows() { return []; },
    async listStruckHeldRows() { return []; },
    async countLegacyFactsPending() { return [{ n: String(legacyCount) }]; },
    async getAllSlugs() { return []; },
    async getPage() { return null; },
    async deleteFactsForPage() { return { deleted: 0 }; },
    async insertFacts() { return { inserted: 0, ids: [], warnings: [], deleted: 0 }; },
    // Unmanaged fact expiry runs in a maintenance transaction; the stub is its own transaction engine.
    async transaction<T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> { return fn(engine); },
  } as unknown as BrainEngine;
  return { calls, fenceHoldReads, sourceReads, groupCounts, engine };
}

function rollupCalls(calls: CapturedCall[]): CapturedCall[] {
  return calls.filter((c) => c.sql.includes('INSERT INTO extract_rollup_7d'));
}

describe('extract_facts rollup telemetry (#3683)', () => {
  // GBRA-190 G4: a page the empty-fence guard holds is skipped while every other page reconciles, so the run still
  // books its one rollup (the #3683 fix) as a completed round, not an integrity_guard halt.
  test('guard-triggered run books one completed-round rollup for facts.fence', async () => {
    const { calls, fenceHoldReads, sourceReads, groupCounts, engine } = mkEngine(3);
    const r = await runExtractFacts(engine, { slugs: [], sourceId: 'default' });
    expect(r.guardTriggered).toBe(true);

    const rollups = rollupCalls(calls);
    expect(rollups.length).toBe(1);
    // Param order: kind, source_id, day, cost, halts, evalFails, evalPasses, completed, failures.
    const p = rollups[0]!.params;
    expect(p[0]).toBe('facts.fence');
    expect(p[1]).toBe('default');
    expect(p[4]).toBe(0); // halt_delta
    expect(p[7]).toBe(1); // round_completed_delta
    expect(fenceHoldReads).toEqual([[['default'], ['fact_fence', 'take_fence'], undefined]]);
    expect(sourceReads).toEqual([[]]); // the unfenced-facts scan reads the source routing rows once, with no arguments
    expect(groupCounts).toEqual([[{ sourceId: 'default' }]]); // and counts the unfenced groups of this source once
  });

  test('healthy run books round_completed_delta=1, halt_delta=0', async () => {
    const { calls, fenceHoldReads, sourceReads, groupCounts, engine } = mkEngine(0);
    const r = await runExtractFacts(engine, { slugs: [], sourceId: 'default' });
    expect(r.guardTriggered).toBe(false);

    const rollups = rollupCalls(calls);
    expect(rollups.length).toBe(1);
    const p = rollups[0]!.params;
    expect(p[0]).toBe('facts.fence');
    expect(p[4]).toBe(0); // halt_delta
    expect(p[7]).toBe(1); // round_completed_delta
    expect(fenceHoldReads).toEqual([[['default'], ['fact_fence', 'take_fence'], undefined]]);
    expect(sourceReads).toEqual([[]]); // the unfenced-facts scan reads the source routing rows once, with no arguments
    expect(groupCounts).toEqual([[{ sourceId: 'default' }]]); // and counts the unfenced groups of this source once
  });

  test('dry-run guard trigger books nothing', async () => {
    const { calls, fenceHoldReads, sourceReads, groupCounts, engine } = mkEngine(3);
    const r = await runExtractFacts(engine, { slugs: [], sourceId: 'default', dryRun: true });
    expect(r.guardTriggered).toBe(true);
    expect(rollupCalls(calls).length).toBe(0);
    expect(fenceHoldReads).toEqual([]); // a dry run reads no held fences
    expect([sourceReads, groupCounts]).toEqual([[], []]); // nor scans for unfenced facts
  });
});
