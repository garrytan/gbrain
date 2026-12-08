/**
 * E2E full cycle on PGLite, no API key required.
 *
 * Verifies the current phase order is honored end-to-end through runCycle
 * when no API key is present (synthesize + patterns skip cleanly, the
 * remaining phases run unchanged).
 *
 * Phase ordering history:
 *   v0.23 — 8 phases: lint → backlinks → sync → synthesize → extract →
 *           patterns → embed → orphans
 *   v0.26.5 — 9 phases (added `purge` last)
 *   v0.29 — 10 phases (added `recompute_emotional_weight` between patterns
 *           and embed; `purge` stays last)
 *
 * Two regression-relevant invariants:
 *   1. CycleReport.phases preserves the documented order — no future
 *      reorder regresses without breaking this test.
 *   2. CycleReport.totals carries the v0.23 fields:
 *      transcripts_processed, synth_pages_written, patterns_written.
 *
 * No DATABASE_URL required. Mocks embedBatch so the embed phase doesn't
 * attempt OpenAI calls.
 *
 * Run: bun test test/e2e/dream-cycle-phase-order-pglite.test.ts
 */

import { describe, test, expect, mock } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'fs';
import { join } from 'path';
import { execSync } from 'child_process';
import { tmpdir } from 'os';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';

// Mock must declare EVERY symbol src/core/embedding.ts exports — Bun's module
// linker fails-fast if any consumer downstream imports a missing one. v0.36.1.0
// added `embedMultimodal` and `embedQuery` to the module; the propose_takes
// phase + other v0.36 phases pull both, so the mock has to keep parity.
mock.module('../../src/core/embedding.ts', () => ({
  embed: async () => new Float32Array(1536),
  embedQuery: async () => new Float32Array(1536),
  embedBatch: async (texts: string[]) => texts.map(() => new Float32Array(1536)),
  embedMultimodal: async () => [],
  getEmbeddingModelName: () => 'text-embedding-3-large',
  getEmbeddingDimensions: () => 1536,
  EMBEDDING_MODEL: 'text-embedding-3-large',
  EMBEDDING_DIMENSIONS: 1536,
  EMBEDDING_COST_PER_1K_TOKENS: 0.00013,
  estimateEmbeddingCostUsd: (tokens: number) => (tokens / 1000) * 0.00013,
  // v0.41.31: embed phase reads the current signature to stamp provenance.
  currentEmbeddingSignature: () => 'text-embedding-3-large:1536',
  // The cycle sync phase reaches commands/sync.ts, whose static embedding.ts
  // imports must all resolve against this mock (missing names are a load-time
  // SyntaxError, not a runtime undefined).
  currentEmbeddingPricePerMTok: () => 0.13,
  willEmbedSynchronously: (opts: { v2Enabled: boolean; serialFlag: boolean; noEmbed: boolean }) => {
    const effectiveNoEmbed = opts.v2Enabled && !opts.serialFlag && !opts.noEmbed ? true : opts.noEmbed;
    return effectiveNoEmbed ? 'deferred' : 'inline';
  },
  // wave-G PGLite backfill-admission hardening added this worker-capability-
  // aware sibling of willEmbedSynchronously; sync-embed-backfill.ts imports it
  // statically, so the mock must carry it (mirror of the real pure fn).
  resolveWorkerBackedSyncEmbedMode: (opts: { deferEligible: boolean; noEmbed: boolean }) =>
    opts.deferEligible || opts.noEmbed ? 'deferred' : 'inline',
  shouldBlockSync: (costUsd: number, floorUsd: number, mode: string, posture: 'gated' | 'tokenmax' = 'gated') =>
    posture === 'tokenmax' ? false : mode === 'inline' && costUsd > floorUsd,
}));

const { runCycle, ALL_PHASES } = await import('../../src/core/cycle.ts');

interface TestRig {
  engine: PGLiteEngine;
  brainDir: string;
  cleanup: () => Promise<void>;
}

async function setupRig(): Promise<TestRig> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();

  const brainDir = mkdtempSync(join(tmpdir(), 'gbrain-cycle8-'));
  execSync('git init', { cwd: brainDir, stdio: 'pipe' });
  execSync('git config user.email test@test.co', { cwd: brainDir, stdio: 'pipe' });
  execSync('git config user.name test', { cwd: brainDir, stdio: 'pipe' });
  mkdirSync(join(brainDir, 'concepts'), { recursive: true });
  writeFileSync(
    join(brainDir, 'concepts/testing.md'),
    '---\ntype: concept\ntitle: Testing\n---\n\nTest body content.\n',
  );
  execSync('git add -A && git commit -m init', { cwd: brainDir, stdio: 'pipe' });
  await engine.setConfig('sync.repo_path', brainDir);

  return {
    engine,
    brainDir,
    cleanup: async () => {
      try { await engine.disconnect(); } catch { /* */ }
      try { rmSync(brainDir, { recursive: true, force: true }); } catch { /* */ }
    },
  };
}

async function withoutAnthropicKey<T>(body: () => Promise<T>): Promise<T> {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  }
}

// v0.31: phase set has grown from v0.23's 8 phases. The order below is
// the canonical sequence enforced by ALL_PHASES in src/core/cycle.ts.
// Maintenance contract: when a future migration adds or removes a phase,
// extend this constant AND update both assertions below.
//
// Phase history:
//   v0.23   — 8 phases (lint → ... → orphans)
//   v0.26.5 — added `purge` (last)
//   v0.29   — added `recompute_emotional_weight` between patterns and embed
//   v0.31   — added `consolidate` between recompute_emotional_weight and embed
//   v0.33   — added `resolve_symbol_edges` between extract and patterns
type CyclePhase = (typeof ALL_PHASES)[number];
// Mirrors src/core/cycle.ts ALL_PHASES order exactly. v0.41.31: synced the
// three phases that drifted in after this test was last touched (v0.41.0.0):
// extract_atoms (v0.41 T9), synthesize_concepts, conversation_facts_backfill.
const EXPECTED_PHASES: CyclePhase[] = [
  'lint',
  'backlinks',
  'sync',
  'fence_repair',                // #6188 — fence repair (global maintenance lane)
  'content_repair',              // #6377 — the rest of the content-repair lane (slug conflicts)
  'unindexed_files',             // #6865 — committed files with no page and no hold, scheduled for a re-screen
  'synthesize',
  'extract',
  'extract_facts',               // v0.32.2 — reconcile fence → DB facts index
  'extract_atoms',               // v0.41 T9 — atom extraction (pack-gated)
  'resolve_symbol_edges',       // v0.33.3 — within-file symbol resolution
  'patterns',
  'synthesize_concepts',         // v0.41 T9 — concept synthesis (pack-gated)
  'recompute_emotional_weight', // v0.29
  'consolidate',                // v0.31
  'propose_takes',              // v0.36.1.0 — hindsight calibration wave
  'grade_takes',                // v0.36.1.0
  'calibration_profile',        // v0.36.1.0
  'edge_contradictions',        // temporal typed edges (proposals by default)
  'claim_conflicts',             // GBRA-216 keyless typed-claim conflicts (default propose)
  'synthesize_people',           // #9906 people-candidate labels (default OFF)
  'drift',                       // #2653 — drift detection (default OFF, report-only)
  'standing_questions',          // C4 pinned questions (no pins = skipped)
  'chronicle',                   // #5876 — Life Chronicle events (default ON)
  'facts_drain',                 // GBRA-40 Lane D — automatic facts drain (PGLite)
  'conversation_facts_backfill', // v0.41.11.0 — opt-in conversation backfill
  'enrich_thin',                 // v0.41.39 (#1700) — brain-internal stub enrichment (default OFF)
  'skillopt',                    // v0.42.0.0 — self-evolving skills (default OFF)
  'embed',
  'orphans',
  'schema-suggest',              // v0.39.0.0 — passive schema-suggest after orphans
  'learning_derive',             // nightly learning PR 1 — ledger pointers for what the cycle learned
  'purge',                       // v0.26.5
  'bookkeeping_gc',              // GBRA-438: the GC that used to ride inside purge
];

describe('E2E full cycle phase order', () => {
  test('ALL_PHASES matches the documented sequence', () => {
    expect(ALL_PHASES).toEqual(EXPECTED_PHASES);
  });

  test('full cycle on dry-run returns CycleReport.phases in canonical order with v0.23 totals fields', async () => {
    const rig = await setupRig();
    try {
      await withoutAnthropicKey(async () => {
        const report = await runCycle(rig.engine, {
          brainDir: rig.brainDir,
          dryRun: true,
        });
        // Phase ordering preserved across releases
        const phaseNames = report.phases.map(p => p.phase);
        expect(phaseNames).toEqual(EXPECTED_PHASES);
        // Additive totals fields across v0.23, v0.26.5, v0.31 all present
        expect(report.totals).toMatchObject({
          transcripts_processed: 0,
          synth_pages_written: 0,
          patterns_written: 0,
          purged_sources_count: 0,
          purged_pages_count: 0,
          facts_consolidated: 0,
          consolidate_takes_written: 0,
        });
        // Synthesize and patterns are skipped (not_configured / insufficient_evidence)
        const synth = report.phases.find(p => p.phase === 'synthesize');
        const patterns = report.phases.find(p => p.phase === 'patterns');
        expect(synth?.status).toBe('skipped');
        expect(patterns?.status).toBe('skipped');
      });
    } finally {
      await rig.cleanup();
    }
  });

  test('--phase synthesize alone runs only that phase, returns skipped/not_configured', async () => {
    const rig = await setupRig();
    try {
      await withoutAnthropicKey(async () => {
        const report = await runCycle(rig.engine, {
          brainDir: rig.brainDir,
          dryRun: false,
          phases: ['synthesize'],
        });
        expect(report.phases).toHaveLength(1);
        expect(report.phases[0].phase).toBe('synthesize');
        expect(report.phases[0].status).toBe('skipped');
      });
    } finally {
      await rig.cleanup();
    }
  });

  test('--phase patterns alone runs only that phase, returns skipped/insufficient_evidence', async () => {
    const rig = await setupRig();
    try {
      await withoutAnthropicKey(async () => {
        const report = await runCycle(rig.engine, {
          brainDir: rig.brainDir,
          dryRun: false,
          phases: ['patterns'],
        });
        expect(report.phases).toHaveLength(1);
        expect(report.phases[0].phase).toBe('patterns');
        expect(report.phases[0].status).toBe('skipped');
        expect((report.phases[0].details as { reason?: string }).reason).toBe('insufficient_evidence');
      });
    } finally {
      await rig.cleanup();
    }
  });

  test('synthInputFile flag is plumbed through runCycle to runPhaseSynthesize', async () => {
    const rig = await setupRig();
    try {
      const transcript = join(tmpdir(), `gbrain-e2e-cycle8-input-${Date.now()}.txt`);
      writeFileSync(transcript, 'sample conversation '.repeat(300));
      try {
        await withoutAnthropicKey(async () => {
          const report = await runCycle(rig.engine, {
            brainDir: rig.brainDir,
            dryRun: false,
            phases: ['synthesize'],
            synthInputFile: transcript,
          });
          // Without API key, synthesize falls through to no-key skip-path
          // and returns ok (NOT cooldown_active — explicit input bypasses).
          expect(report.phases[0].phase).toBe('synthesize');
          expect(report.phases[0].status).toBe('ok');
        });
      } finally {
        rmSync(transcript, { force: true });
      }
    } finally {
      await rig.cleanup();
    }
  });
});
