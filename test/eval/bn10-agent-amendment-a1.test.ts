/**
 * Keyless tests for BEAM-10M 40-turn gbrain-agent Amendment A1 (GST-4551).
 *
 * Every test fails without the corresponding Amendment A1 change:
 *   1. descriptive_view: false decoupled from gpt-4.1-mini on all 4 bn10-agent cells
 *   2. Verified read-only v0.60.793.0 brain-snapshot export, verification, isolation, and tamper refusal
 *   3. Exact df = 9 Student-t cluster interval (preventing 10-cluster percentile bootstrap false calls)
 *   4. R111 10-Q pilot completeness validator decoupled from <$25 Stage-0 smoke (--limit 6)
 *   5. Non-inferiority power calculation at true parity (delta = 0, SE = 3.18 pp, -5.0 pp margin)
 *   6. Fail-closed binary Cohen's kappa >= 0.60 gate + sample-size limitation for event_ordering equivalence
 *   7. Public preregistration/registry hygiene (zero dollar figures) and clean prereg order/practices
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BN10_AGENT_MIN_SCORED_PAIRS,
  checkEventOrderingEquivalence,
  evaluateBn10AgentPrimaryDecision,
  evaluateR111Pilot,
  nonInferiorityPowerAtParity,
  STAGE0_RECOMMENDED_LIMIT,
  studentTClusterCi,
  wildBootstrapTClusterCi,
} from '../../eval/runner/bn10/agent-gates.ts';
import { buildStage0Plan, STAGE0_DEFAULT_LIMIT } from '../../eval/runner/bn10/stage0-smoke.ts';
import { productIdentityFor, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import type { Corpus, MemoryQuestion } from '../../eval/runner/memory-qa/corpus.ts';
import { checkOrder, loadManifest } from '../../eval/runner/prereg.ts';
import { checkGrandfatheredFrozen, checkPractices, loadGrandfathered, type PracticeEntry } from '../../eval/runner/prereg-practices.ts';
import { campaignManifest, runCell } from '../../eval/runner/q1/cell.ts';
import { buildBN10Manifest, NEON, OPUS, PARTICLE, SOL } from '../../eval/runner/q1/cells/bn10.ts';
import { BN10_AGENT_ASSUMPTIONS, definitionProblems, type CellDefinition } from '../../eval/runner/q1/cells/definitions.ts';
import { CANT_TELL, majority, panelFor, type PanelLabel } from '../../eval/runner/stats/panel.ts';
import type { PairedItem } from '../../eval/runner/stats/paired.ts';
import { GbrainAgentSystem, sessionsDigest, verifyBrainSnapshot } from '../../eval/runner/systems/gbrain-agent.ts';
import type { SessionInput } from '../../eval/runner/systems/types.ts';

const ROOT = join(import.meta.dir, '..', '..');
const KINDS = new Set(
  (JSON.parse(readFileSync(join(ROOT, 'eval/systems/kinds.json'), 'utf8')) as { kinds: Array<{ id: string }> }).kinds.map(k => k.id),
);

const tmp = mkdtempSync(join(tmpdir(), 'bn10-a1-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const fixtureSessionInputs: SessionInput[] = [
  {
    source_id: 'src-session-1',
    turns: [
      { role: 'user', speaker: 'Alice', content: 'I adopted a beagle named Biscuit from the Riverside Animal Shelter on May 1, 2025.' },
      { role: 'assistant', speaker: 'Bob', content: 'Biscuit is a great name for a beagle!' },
    ],
  },
];

const fixtureSessionsForDigest = fixtureSessionInputs.map(s => ({
  source_id: s.source_id,
  event_time: '2025-05-01T12:00:00Z',
  turns: s.turns.map(t => ({ speaker: t.speaker, content: t.content })),
}));
const fixtureSessionsSha = sessionsDigest(fixtureSessionsForDigest);

const rawFixture = JSON.parse(readFileSync(join(ROOT, 'test/eval/fixtures/q1-cell/locomo-shaped.json'), 'utf8')) as {
  conversations: Corpus['conversations'];
  questions: MemoryQuestion[];
};
const fixtureCorpus: Corpus = {
  benchmark: 'fixture',
  conversations: [{ id: '1m-16', sessions: rawFixture.conversations[0]!.sessions.slice(0, 1) }],
  questions: [{ ...rawFixture.questions.find(q => q.conversation === rawFixture.conversations[0]!.id)!, conversation: '1m-16' }],
  source: { name: 'Amendment A1 fixture', files: [{ path: 'test/eval/fixtures/q1-cell/locomo-shaped.json', sha256: 'a1' }], revision: 'a1', license: 'MIT' },
};

describe('Amendment A1: descriptive_view decoupling and brain_snapshot_reuse definition guards', () => {
  test('all 4 bn10-agent cells set descriptive_view=false with zero canonical judge cost, while frozen BN10 stays intact', () => {
    const m = buildBN10Manifest();
    for (const c of m.addon_cells ?? []) {
      expect(c.descriptive_view).toBe(false);
      expect(c.estimate.lines.judges).toBeUndefined();
    }
    expect(m.cells[0]!.id).toBe('s1.gbrain-defaults.bn10-newest');
    expect(m.cells[0]!.descriptive_view).toBeUndefined();
    expect(m.cells[0]!.estimate.lines.judges).toBeGreaterThan(0);
  });

  test('definitionProblems refuses invalid brain_snapshot_reuse configurations', () => {
    const m = buildBN10Manifest();
    const p1 = m.addon_cells!.find(c => c.id === 's1.gbrain-defaults.bn10-agent-particle')!;
    expect(definitionProblems(p1, KINDS)).toEqual([]);

    const writable = structuredClone(p1) as CellDefinition;
    (writable.brain_snapshot_reuse as { read_only: boolean }).read_only = false;
    expect(definitionProblems(writable, KINDS).join(' ')).toContain('read_only: true');

    const selfRef = structuredClone(p1) as CellDefinition;
    selfRef.brain_snapshot_reuse!.source_cell = selfRef.id;
    expect(definitionProblems(selfRef, KINDS).join(' ')).toContain('distinct source_cell');

    const wrongRunner = structuredClone(p1) as CellDefinition;
    wrongRunner.runner = 'shim';
    expect(definitionProblems(wrongRunner, KINDS).join(' ')).toContain('in-process');

    const wrongSystem = structuredClone(p1) as CellDefinition;
    wrongSystem.system = 'baseline-file-agent';
    expect(definitionProblems(wrongSystem, KINDS).join(' ')).toContain('gbrain-defaults');
  });

  test('campaignManifest forwards --export-brain-snapshot and --brain-snapshot-dir flags cleanly', () => {
    const m = buildBN10Manifest();
    const prod = campaignManifest(m, {
      units: {
        campaign_id: 'q1-scoreboard-bn10-agent-prod',
        cap_usd: 450,
        units: ['s1.gbrain-defaults.bn10-agent.c0', 's2b-ingest.baseline-file-agent.baseline'],
        cell_manifest: 'bn10',
        export_brain_snapshot: '/srv/snaps/bn10-v0.60.793.0',
      },
    });
    expect(prod.cells.find(c => c.id === 's1.gbrain-defaults.bn10-agent.c0')!.command).toContain('--export-brain-snapshot /srv/snaps/bn10-v0.60.793.0');
    expect(prod.cells.find(c => c.id === 's2b-ingest.baseline-file-agent.baseline')!.command).not.toContain('--export-brain-snapshot');

    const cons = campaignManifest(m, {
      units: {
        campaign_id: 'q1-scoreboard-bn10-agent-p1',
        cap_usd: 30,
        units: ['s1.gbrain-defaults.bn10-agent-particle.c0'],
        cell_manifest: 'bn10',
        paid_window: 'p1-win',
        brain_snapshot_dir: '/srv/snaps/bn10-v0.60.793.0',
      },
    });
    expect(cons.cells[0]!.command).toContain('--brain-snapshot-dir /srv/snaps/bn10-v0.60.793.0');
  });
});

describe('Amendment A1: verified read-only v0.60.793.0 brain-snapshot export, reuse, isolation, and tamper refusal', () => {
  test('exports content-addressed F6 PGLite snapshot, reuses read-only with zero extractor calls, and fails closed on every tamper/mismatch', async () => {
    let producerExtractorCalls = 0;
    const producer = new GbrainAgentSystem({
      workDir: join(tmp, 'snap-producer'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => {
        producerExtractorCalls++;
        return [
          {
            fact: 'Alice adopted Biscuit the beagle from the Riverside Animal Shelter on May 1, 2025',
            kind: 'event',
            entity: 'Alice',
            entity_slug: 'people/alice',
            valid_from: new Date('2025-05-01T00:00:00Z'),
          },
        ];
      },
    });
    const snapRoot = join(tmp, 'exported-snapshots');
    const convSnapDir = join(snapRoot, '1m-16');
    let exportedSha = '';
    let exportedBrainSettings: Record<string, string> = {};
    try {
      const ns = 'ns-producer';
      await producer.reset(ns);
      for (const s of fixtureSessionInputs) await producer.ingestSession(ns, s, '2025-05-01T12:00:00Z');
      const finish = await producer.finishIngest(ns);
      expect(finish.ready).toBe(true);
      expect(producerExtractorCalls).toBeGreaterThan(0);

      const exported = await producer.exportBrainSnapshot(ns, {
        outDir: convSnapDir,
        conversationId: '1m-16',
        sessionsSha256: fixtureSessionsSha,
        sourceCellId: 's1.gbrain-defaults.bn10-agent',
        upstreamKeyless: true,
      });
      const installed = productIdentityFor(resolveGbrainUnderTest(null));
      const installedSha = installed.loaded_git_head ?? installed.declared_sha;
      expect(installed.version).toBeTruthy();
      expect(installedSha).toBeTruthy();
      expect(installed.package_sha256).toBeTruthy();
      exportedSha = exported.snapshot_sha256;
      exportedBrainSettings = exported.brain_settings;
      expect(exported.gbrain_build.version).toBe(installed.version!);
      expect(exported.gbrain_build.commit).toBe(installedSha!);
      expect(exported.gbrain_build.package_sha256).toBe(installed.package_sha256!);

      // Re-exporting identical bytes is idempotent, while conflicting metadata refuses to overwrite.
      const reexported = await producer.exportBrainSnapshot(ns, {
        outDir: convSnapDir,
        conversationId: '1m-16',
        sessionsSha256: fixtureSessionsSha,
        sourceCellId: 's1.gbrain-defaults.bn10-agent',
        upstreamKeyless: true,
      });
      expect(reexported.snapshot_sha256).toBe(exportedSha);
      await expect(producer.exportBrainSnapshot(ns, {
        outDir: convSnapDir,
        conversationId: '1m-16',
        sessionsSha256: fixtureSessionsSha,
        sourceCellId: 's1.gbrain-defaults.bn10-agent-other',
        upstreamKeyless: true,
      })).rejects.toThrow(/source_cell_id|snapshot_sha256/i);
    } finally {
      await producer.close();
    }

    const installedForReuse = productIdentityFor(resolveGbrainUnderTest(null));
    expect(installedForReuse.version).toBeTruthy();
    const installedReuseCommit = installedForReuse.loaded_git_head ?? installedForReuse.declared_sha;
    expect(installedReuseCommit).toBeTruthy();
    expect(installedForReuse.package_sha256).toBeTruthy();
    const baseExpect = {
      conversationId: '1m-16',
      sessionsSha256: fixtureSessionsSha,
      gbrainBuild: {
        version: installedForReuse.version!,
        commit: installedReuseCommit!,
        package_sha256: installedForReuse.package_sha256!,
      },
      f6: true,
      embed: 'hash' as const,
      upstreamKeyless: true,
      brainSettings: exportedBrainSettings,
      expectedSourceCellId: 's1.gbrain-defaults.bn10-agent',
      expectedSnapshotSha256: exportedSha,
    };

    // 1. Clean read-only reuse runs ZERO extractor calls, answers from the F6 facts, blocks mutations, and leaves source intact.
    let consumerExtractorCalls = 0;
    let observedRecallText = '';
    const consumer = new GbrainAgentSystem({
      workDir: join(tmp, 'snap-consumer'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => {
        consumerExtractorCalls++;
        throw new Error('consumer must never run extractor on a reused snapshot');
      },
      scripted: () => history => {
        if (history.length === 0) {
          return { name: 'recall', args: { query: 'Biscuit Riverside Animal Shelter' } };
        }
        observedRecallText = history.map(h => h.result).join('\n');
        return { name: 'submit_answer', args: { answer: 'Riverside Animal Shelter' } };
      },
    });
    try {
      const loaded = await consumer.loadVerifiedBrainSnapshot('ns-consumer', {
        snapshotDir: convSnapDir,
        conversationId: '1m-16',
        sessionsSha256: fixtureSessionsSha,
        upstreamKeyless: true,
        expectedSourceCellId: 's1.gbrain-defaults.bn10-agent',
        expectedSnapshotSha256: exportedSha,
      });
      expect(loaded.snapshot_sha256).toBe(exportedSha);
      const reusedFinish = await consumer.finishIngest('ns-consumer');
      expect(reusedFinish.ready).toBe(true);
      expect((reusedFinish.raw as { f6_build?: { reused_snapshot?: boolean } } | undefined)?.f6_build?.reused_snapshot).toBe(true);
      expect(consumerExtractorCalls).toBe(0);

      // Read-only mutation guards block ingestSession and deleteSource on snapshot-backed namespaces.
      await expect(consumer.ingestSession('ns-consumer', fixtureSessionInputs[0]!, '2025-05-01T12:00:00Z')).rejects.toThrow(/read-only/i);
      await expect(consumer.deleteSource('ns-consumer', 'src-session-1')).rejects.toThrow(/read-only/i);

      // Answering via the agent loop against the reused snapshot hits the F6-extracted fact with zero extractor calls.
      const ans = await consumer.answer('ns-consumer', { text: 'Where did Alice adopt Biscuit?', query_time: null }, { reader: PARTICLE, replicate: 0, answer_id: 'a-snap-1' });
      expect(ans.outcome).toBe('scored');
      expect(ans.tool_calls).toEqual({ recall: { calls: 1, failed: 0 } });
      expect(observedRecallText.toLowerCase()).toContain('riverside animal shelter');
    } finally {
      await consumer.close();
    }
    // Re-verifying the source snapshot after consumer queries + close confirms zero source mutation.
    const postVerify = verifyBrainSnapshot(convSnapDir, baseExpect);
    expect(postVerify.snapshot_sha256).toBe(exportedSha);

    // 2. Tamper / mismatch matrix — every single integrity violation must fail closed.
    const cloneSnap = (name: string) => {
      const dst = join(tmp, name);
      cpSync(convSnapDir, dst, { recursive: true });
      return dst;
    };

    // 2a. Wrong expected snapshot SHA-256
    expect(() => verifyBrainSnapshot(convSnapDir, { ...baseExpect, expectedSnapshotSha256: '0'.repeat(64) })).toThrow(/snapshot_sha256/i);

    // 2b. Wrong gbrain build version / commit (e.g. frozen v0.60.748.0 vs v0.60.793.0)
    expect(() => verifyBrainSnapshot(convSnapDir, {
      ...baseExpect,
      gbrainBuild: { version: '0.60.748.0', commit: '7f162344652afc725793dd476945716e09d26104', package_sha256: '0'.repeat(64) },
    })).toThrow(/gbrain version/i);

    // 2c. Different conversation sessions (sessions_sha256 mismatch)
    expect(() => verifyBrainSnapshot(convSnapDir, {
      ...baseExpect,
      sessionsSha256: sessionsDigest([{ source_id: 'src-session-1', event_time: '2025-05-01T12:00:00Z', turns: [{ speaker: 'Alice', content: 'Altered session text.' }] }]),
    })).toThrow(/sessions_sha256/i);

    // 2d. Tampered byte inside brain.pglite
    const tamperedDb = cloneSnap('tampered-db');
    const manifestObj = JSON.parse(readFileSync(join(tamperedDb, 'snapshot.json'), 'utf8')) as { files: Array<{ path: string }> };
    const firstFile = join(tamperedDb, 'brain.pglite', manifestObj.files[0]!.path);
    const bytes = readFileSync(firstFile);
    bytes[0] = (bytes[0]! + 1) & 0xff;
    writeFileSync(firstFile, bytes);
    expect(() => verifyBrainSnapshot(tamperedDb, baseExpect)).toThrow(/file integrity mismatch/i);

    // 2e. Tampered f6_build metadata in snapshot.json
    const tamperedMeta = cloneSnap('tampered-meta');
    const metaJson = JSON.parse(readFileSync(join(tamperedMeta, 'snapshot.json'), 'utf8'));
    metaJson.f6_build.totals.pages_processed = 999999;
    writeFileSync(join(tamperedMeta, 'snapshot.json'), JSON.stringify(metaJson, null, 2));
    expect(() => verifyBrainSnapshot(tamperedMeta, baseExpect)).toThrow(/snapshot_sha256/i);

    // 2f. runCell refuses mismatched sessions_sha256 AND refuses a tampered checksums.json on a matching snapshot
    const installedShaForCell = installedForReuse.loaded_git_head ?? installedForReuse.declared_sha;
    const alignInstalledPin = (def: CellDefinition): CellDefinition => ({
      ...def,
      ...(installedForReuse.version && installedShaForCell
        ? { gbrain_build: { release: `v${installedForReuse.version}`, commit: installedShaForCell } }
        : {}),
      ...(def.launch
        ? {
            launch: {
              ...def.launch,
              env: {
                ...def.launch.env,
                ...(installedShaForCell ? { GBRAIN_SHA: installedShaForCell } : {}),
                ...(installedForReuse.package_sha256 ? { GBRAIN_PACKAGE_SHA256: installedForReuse.package_sha256 } : {}),
              },
            },
          }
        : {}),
    });
    const rawP1 = buildBN10Manifest().addon_cells!.find(c => c.id === 's1.gbrain-defaults.bn10-agent-particle')!;
    const p1Def: CellDefinition = alignInstalledPin({ ...rawP1, split: 'dev', shards: 1, selection: { kind: 'all' }, only_conversations: undefined });
    await expect(runCell(p1Def, {
      out: join(tmp, 'bad-sessions-run'),
      keyless: true,
      embed: 'hash',
      brainSnapshotDir: snapRoot,
      probeIntervalMs: 5,
      probeTimeoutMs: 2000,
    }, { corpus: fixtureCorpus })).rejects.toThrow(/sessions_sha256 mismatch/i);

    // Export via runCell for fixtureCorpus, then tamper checksums.json so snapshot_sha256 disagrees
    const rawProd = buildBN10Manifest().addon_cells!.find(c => c.id === 's1.gbrain-defaults.bn10-agent')!;
    const prodDef: CellDefinition = alignInstalledPin({
      ...rawProd,
      split: 'dev',
      shards: 1,
      selection: { kind: 'all' },
      only_conversations: undefined,
      arms: [{ ...rawProd.arms[0]!, readers: [OPUS], frontier: { ...rawProd.arms[0]!.frontier!, judges: ['openai:gpt-6.2-astra'], judge_by_reader: { [OPUS]: 'openai:gpt-6.2-astra' } } }],
    });
    const cellSnapRoot = join(tmp, 'cell-exported-snaps');
    const stubProdSys = new GbrainAgentSystem({
      workDir: join(tmp, 'cell-prod-sys'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => [{ fact: 'Maya visited the park', kind: 'event', entity: 'Maya', entity_slug: 'people/maya', valid_from: new Date('2025-05-01T00:00:00Z') }],
      scripted: () => () => ({ name: 'submit_answer', args: { answer: 'Test answer' } }),
    });
    const stubJudge = { async chat() { return { text: JSON.stringify({ score: 1, reason: 'ok' }), input_tokens: 10, output_tokens: 5, cached: false, finish: 'stop', usage: null, response_model: null, attempt_errors: [] }; } };
    try {
      await runCell(prodDef, {
        out: join(tmp, 'cell-prod-out'),
        keyless: true,
        embed: 'hash',
        exportBrainSnapshot: cellSnapRoot,
        probeIntervalMs: 5,
        probeTimeoutMs: 2000,
      }, { corpus: fixtureCorpus, system: stubProdSys, judge: stubJudge });
    } finally {
      await stubProdSys.close();
    }
    const tamperedChecksums = join(tmp, 'cell-tampered-checksums');
    cpSync(cellSnapRoot, tamperedChecksums, { recursive: true });
    // First test wrong 64-hex hash in checksums.json -> fails on snapshot_sha256 mismatch
    writeFileSync(join(tamperedChecksums, 'checksums.json'), JSON.stringify({ '1m-16': 'f'.repeat(64) }));
    await expect(runCell(p1Def, {
      out: join(tmp, 'bad-checksum-run'),
      keyless: true,
      embed: 'hash',
      brainSnapshotDir: tamperedChecksums,
      probeIntervalMs: 5,
      probeTimeoutMs: 2000,
    }, { corpus: fixtureCorpus })).rejects.toThrow(/snapshot_sha256/i);
    // Second test missing/malformed conversation entry in checksums.json -> fails closed
    writeFileSync(join(tamperedChecksums, 'checksums.json'), JSON.stringify({ other: 'f'.repeat(64) }));
    await expect(runCell(p1Def, {
      out: join(tmp, 'missing-checksum-run'),
      keyless: true,
      embed: 'hash',
      brainSnapshotDir: tamperedChecksums,
      probeIntervalMs: 5,
      probeTimeoutMs: 2000,
    }, { corpus: fixtureCorpus })).rejects.toThrow(/missing a valid 64-hex sha256/i);

    // 2g. Non-reusing producer cell refuses --brain-snapshot-dir so it can never silently skip its own build
    await expect(runCell(prodDef, {
      out: join(tmp, 'prod-refuse-reuse'),
      keyless: true,
      embed: 'hash',
      brainSnapshotDir: cellSnapRoot,
      probeIntervalMs: 5,
      probeTimeoutMs: 2000,
    }, { corpus: fixtureCorpus })).rejects.toThrow(/only permitted on cells declaring brain_snapshot_reuse/i);
  }, 120_000);

  test('producer shard resumes mid-Phase-2 from its own immutable exported snapshot with zero F6 re-extraction, and dev particle pilot passes evaluateR111Pilot end-to-end', async () => {
    const m = buildBN10Manifest();
    const rawDevProd = m.addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent')!;
    const rawDevP1 = m.addon_cells!.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent-particle')!;
    const devProdDef: CellDefinition = {
      ...rawDevProd,
      selection: { kind: 'all' },
      only_conversations: undefined,
      arms: [{ ...rawDevProd.arms[0]!, readers: [OPUS], frontier: { ...rawDevProd.arms[0]!.frontier!, judges: ['openai:gpt-6.2-astra'], judge_by_reader: { [OPUS]: 'openai:gpt-6.2-astra' } } }],
    };
    const devP1Def: CellDefinition = { ...rawDevP1, selection: { kind: 'all' }, only_conversations: undefined };

    const outProd = join(tmp, 'resume-prod-out');
    const snapDir = join(tmp, 'resume-prod-snaps');
    const stubJudge = { async chat() { return { text: JSON.stringify({ score: 1, reason: 'ok' }), input_tokens: 10, output_tokens: 5, cached: false, finish: 'stop', usage: null, response_model: null, attempt_errors: [] }; } };

    // Run 1: ingest + export snapshot, then stop before Phase 2 answers (simulating a VM restart mid-shard).
    let run1ExtractCalls = 0;
    const sys1 = new GbrainAgentSystem({
      workDir: join(tmp, 'resume-sys1'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => {
        run1ExtractCalls++;
        return [{ fact: 'Maya adopted Biscuit at Riverside', kind: 'event', entity: 'Maya', entity_slug: 'people/maya', valid_from: new Date('2025-05-01T00:00:00Z') }];
      },
      scripted: () => () => ({ name: 'submit_answer', args: { answer: 'Riverside' } }),
    });
    try {
      const r1 = await runCell(devProdDef, {
        out: outProd,
        keyless: true,
        embed: 'hash',
        exportBrainSnapshot: snapDir,
        stopAfterQuestions: 0,
        probeIntervalMs: 5,
        probeTimeoutMs: 2000,
      }, { corpus: fixtureCorpus, system: sys1, judge: stubJudge });
      expect(r1.status).toBe('partial');
      expect(run1ExtractCalls).toBeGreaterThan(0);
    } finally {
      await sys1.close();
    }
    const shaAfterRun1 = (JSON.parse(readFileSync(join(snapDir, 'checksums.json'), 'utf8')) as Record<string, string>)['1m-16']!;
    expect(shaAfterRun1).toMatch(/^[0-9a-f]{64}$/);

    // Run 2 (resume in a brand-new process/system): MUST reload the verified exported snapshot with ZERO extractor calls and finish complete!
    let run2ExtractCalls = 0;
    const sys2 = new GbrainAgentSystem({
      workDir: join(tmp, 'resume-sys2'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => {
        run2ExtractCalls++;
        throw new Error('producer resume must never re-run F6 extraction when its exported snapshot exists');
      },
      scripted: () => history => history.length === 0
        ? { name: 'recall', args: { query: 'Riverside Biscuit' } }
        : { name: 'submit_answer', args: { answer: 'Riverside' } },
    });
    try {
      const r2 = await runCell(devProdDef, {
        out: outProd,
        keyless: true,
        embed: 'hash',
        exportBrainSnapshot: snapDir,
        probeIntervalMs: 5,
        probeTimeoutMs: 2000,
      }, { corpus: fixtureCorpus, system: sys2, judge: stubJudge });
      expect(r2.status).toBe('complete');
      expect(r2.stopped).toBeNull();
      expect(run2ExtractCalls).toBe(0);
    } finally {
      await sys2.close();
    }
    // Checksum stayed byte-identical (both checksums.json and per-conversation checksums.d/1m-16.sha256) and producer pilot passes evaluateR111Pilot.
    expect((JSON.parse(readFileSync(join(snapDir, 'checksums.json'), 'utf8')) as Record<string, string>)['1m-16']).toBe(shaAfterRun1);
    expect(readFileSync(join(snapDir, 'checksums.d', '1m-16.sha256'), 'utf8').trim()).toBe(shaAfterRun1);
    const prodPilot = evaluateR111Pilot(outProd, { expectedReaders: [OPUS], expectedQuestions: 1, requireGbrainTools: true });
    expect(prodPilot.passes).toBe(true);

    // Run 2b: resuming a partially answered cell against a DIFFERENT valid brain snapshot refuses fail-closed before carryForward.
    const outMixed = join(tmp, 'resume-mixed-out');
    const snapA = join(tmp, 'resume-mixed-snap-a');
    const snapB = join(tmp, 'resume-mixed-snap-b');
    const sysA = new GbrainAgentSystem({
      workDir: join(tmp, 'resume-mixed-sys-a'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => [{ fact: 'Maya adopted Biscuit at Riverside', kind: 'event', entity: 'Maya', entity_slug: 'people/maya', valid_from: new Date('2025-05-01T00:00:00Z') }],
      scripted: () => () => ({ name: 'submit_answer', args: { answer: 'Riverside' } }),
    });
    const sysB = new GbrainAgentSystem({
      workDir: join(tmp, 'resume-mixed-sys-b'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => [{ fact: 'Maya adopted Luna at Oakridge', kind: 'event', entity: 'Maya', entity_slug: 'people/maya', valid_from: new Date('2025-05-02T00:00:00Z') }],
      scripted: () => () => ({ name: 'submit_answer', args: { answer: 'Oakridge' } }),
    });
    try {
      await runCell(devProdDef, { out: outMixed, keyless: true, embed: 'hash', exportBrainSnapshot: snapA, stopAfterQuestions: 0, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus, system: sysA, judge: stubJudge });
      await runCell(devProdDef, { out: join(tmp, 'resume-mixed-out-b'), keyless: true, embed: 'hash', exportBrainSnapshot: snapB, stopAfterQuestions: 0, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus, system: sysB, judge: stubJudge });
      await expect(runCell(devProdDef, { out: outMixed, keyless: true, embed: 'hash', exportBrainSnapshot: snapB, probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus, system: sysB, judge: stubJudge })).rejects.toThrow(/snapshot_sha256.*mismatch/i);
      // Resuming a producer shard against an empty/missing snapshot dir without --fresh-before must fail closed rather than silently re-ingesting.
      await expect(runCell(devProdDef, { out: outMixed, keyless: true, embed: 'hash', exportBrainSnapshot: join(tmp, 'resume-missing-snap-dir'), probeIntervalMs: 5, probeTimeoutMs: 2000 }, { corpus: fixtureCorpus, system: sysB, judge: stubJudge })).rejects.toThrow(/missing prior brain snapshot/i);
    } finally {
      await sysA.close();
      await sysB.close();
    }

    // Run 3: --fresh-before against an existing immutable snapshot refuses fail-closed (never silently overwrites).
    const sysFresh = new GbrainAgentSystem({
      workDir: join(tmp, 'resume-sys-fresh'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => [],
      scripted: () => () => ({ name: 'submit_answer', args: { answer: 'x' } }),
    });
    try {
      await expect(runCell(devProdDef, {
        out: outProd,
        keyless: true,
        embed: 'hash',
        exportBrainSnapshot: snapDir,
        freshBefore: '2099-01-01T00:00:00Z',
        probeIntervalMs: 5,
        probeTimeoutMs: 2000,
      }, { corpus: fixtureCorpus, system: sysFresh, judge: stubJudge })).rejects.toThrow(/--fresh-before cannot overwrite/i);
    } finally {
      await sysFresh.close();
    }

    // Run 4: dev particle pilot cell (s2b-ingest.gbrain-defaults.bn10-agent-particle) reuses that exact 1m-16 snapshot
    // through runCell with ZERO extractor calls and passes evaluateR111Pilot({ requireSnapshotReuse: true })!
    const outDevP1 = join(tmp, 'resume-dev-p1-out');
    let p1ExtractCalls = 0;
    const sysP1 = new GbrainAgentSystem({
      workDir: join(tmp, 'resume-sys-p1'),
      embed: 'hash',
      f6: true,
      extractCapUsd: 1,
      extractor: async () => {
        p1ExtractCalls++;
        throw new Error('particle reuse cell must never run extractor');
      },
      scripted: () => history => history.length === 0
        ? { name: 'recall', args: { query: 'Riverside Biscuit' } }
        : { name: 'submit_answer', args: { answer: 'Riverside' } },
    });
    try {
      const rp1 = await runCell(devP1Def, {
        out: outDevP1,
        keyless: true,
        embed: 'hash',
        brainSnapshotDir: snapDir,
        probeIntervalMs: 5,
        probeTimeoutMs: 2000,
      }, { corpus: fixtureCorpus, system: sysP1, judge: stubJudge });
      expect(rp1.status).toBe('complete');
      expect(p1ExtractCalls).toBe(0);
    } finally {
      await sysP1.close();
    }
    const p1Pilot = evaluateR111Pilot(outDevP1, {
      expectedReaders: [PARTICLE],
      expectedQuestions: 1,
      requireGbrainTools: true,
      requireSnapshotReuse: true,
      expectedSourceCellId: 's2b-ingest.gbrain-defaults.bn10-agent',
      expectedSnapshotSha256: shaAfterRun1,
    });
    expect(p1Pilot.passes).toBe(true);
    expect(p1Pilot.gates.snapshot_reuse_verified).toBe(true);

    // Paid dev particle cell still refuses programmatically without --paid-window.
    await expect(runCell(devP1Def, {
      out: join(tmp, 'dev-p1-paid-refuse'),
      keyless: false,
      embed: 'hash',
      brainSnapshotDir: snapDir,
    }, { corpus: fixtureCorpus })).rejects.toThrow(/paid-window|paid particle-1/i);
  }, 120_000);
});

describe('Amendment A1 (Opus Note 1): exact df = 9 Student-t cluster CI vs under-covering percentile bootstrap', () => {
  test('uses exact df=9 Student-t critical value (2.262157) and prevents a 10-cluster percentile bootstrap false call', () => {
    const ci = studentTClusterCi({ n_clusters: 10, delta: 0.015, se_cluster: 0.0318 });
    expect(ci).not.toBeNull();
    expect(ci!.df).toBe(9);
    expect(ci!.t_crit).toBeCloseTo(2.262157, 5);
    expect(ci!.ci95[0]).toBeCloseTo(0.015 - 2.262157 * 0.0318, 5);
    expect(ci!.ci95[1]).toBeCloseTo(0.015 + 2.262157 * 0.0318, 5);

    // Construct a 10-cluster, 199-question paired dataset (9x20 + 1x19) where one negative outlier
    // cluster creates a skewed cluster-delta distribution: percentile bootstrap has CI_lo > -0.05
    // (would falsely declare non_inferior), while exact df=9 Student-t keeps CI_lo <= -0.05 (unresolved).
    const clusterMeans = [0.06, 0.06, 0.06, 0.06, 0.06, 0.06, 0.06, 0.06, 0.06, -0.30];
    const pairs: PairedItem[] = [];
    clusterMeans.forEach((d, cIdx) => {
      const n = cIdx === 9 ? 19 : 20;
      for (let i = 0; i < n; i++) {
        pairs.push({ id: `q-${cIdx}-${i}`, cluster: `10m-${cIdx + 1}`, a: 0.5, b: 0.5 + d });
      }
    });
    expect(pairs).toHaveLength(199);

    const decision = evaluateBn10AgentPrimaryDecision(pairs, { includeWildSensitivity: true });
    expect(decision.n_pairs).toBe(199);
    expect(decision.n_clusters).toBe(10);
    expect(decision.primary_ci!.df).toBe(9);
    expect(decision.percentile_bootstrap_ci95![0]).toBeGreaterThan(-0.05);
    expect(decision.primary_ci!.ci95[0]).toBeLessThanOrEqual(-0.05);
    expect(decision.verdict).toBe('unresolved');
    expect(decision.wild_bootstrap_t_ci).not.toBeNull();
    expect(wildBootstrapTClusterCi(pairs)?.method).toBe('wild-cluster-bootstrap-t-webb');
  });

  test('classifies win, non_inferior, loss, and incomplete (<190 pairs) fail-closed', () => {
    const makePairs = (delta: number, nClusters = 10, perCluster = 20): PairedItem[] => {
      const out: PairedItem[] = [];
      for (let c = 0; c < nClusters; c++) {
        const jitter = (c % 2 === 0 ? 1 : -1) * 0.01;
        for (let i = 0; i < perCluster; i++) {
          out.push({ id: `q-${c}-${i}`, cluster: `10m-${c + 1}`, a: 0.5, b: 0.5 + delta + jitter });
        }
      }
      return out;
    };
    expect(evaluateBn10AgentPrimaryDecision(makePairs(0.12)).verdict).toBe('win');
    expect(evaluateBn10AgentPrimaryDecision(makePairs(-0.12)).verdict).toBe('loss');
    expect(evaluateBn10AgentPrimaryDecision(makePairs(0.005)).verdict).toBe('non_inferior');
    // Losing 1 of 10 conversations leaves 180 < 190 pairs -> incomplete (fail closed)
    const dropped = evaluateBn10AgentPrimaryDecision(makePairs(0.12, 9, 20));
    expect(dropped.n_pairs).toBe(180);
    expect(dropped.min_pairs_required).toBe(BN10_AGENT_MIN_SCORED_PAIRS);
    expect(dropped.verdict).toBe('incomplete');
    // Duplicating a shard on 9 clusters to inflate pair count >= 190 must also fail closed on duplicate IDs and <10 clusters
    const nineClusters = makePairs(0.12, 9, 20);
    const inflated = [...nineClusters, ...nineClusters.slice(0, 20)];
    const dupRes = evaluateBn10AgentPrimaryDecision(inflated);
    expect(dupRes.verdict).toBe('incomplete');
    expect(dupRes.reasons.some(r => /duplicate question_id/i.test(r))).toBe(true);
    expect(dupRes.reasons.some(r => /distinct conversation clusters 9 < required minimum 10/i.test(r))).toBe(true);
    expect(studentTClusterCi({ n_clusters: 1, delta: 0.1, se_cluster: 0.02 })).toBeNull();
  });
});

describe('Amendment A1 (Opus Note 2): Stage-0 (--limit 6) separated from 10-Q R111 pilot completeness', () => {
  const writeSynthPilot = (
    dir: string,
    opts: {
      readers: string[];
      nQuestions: number;
      canonicalJudge: string | null;
      f6Ok: boolean;
      toolEvery: boolean;
      reusedSnapshot?: boolean;
      sourceCellId?: string;
      snapshotSha?: string;
      dropGatingJudgment?: boolean;
    },
  ) => {
    const armDir = join(dir, 'cells', 'pilot.arm');
    const runDir = join(dir, 'runs', 'pilot');
    mkdirSync(armDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(armDir, 'receipt.json'), JSON.stringify({
      run_status: 'complete',
      stopped: null,
      instrument: { judge: opts.canonicalJudge },
    }));
    const ansLines: string[] = [];
    const judLines: string[] = [];
    for (const r of opts.readers) {
      for (let i = 0; i < opts.nQuestions; i++) {
        const aid = `${r}-q${i}`;
        ansLines.push(JSON.stringify({
          answer_id: aid,
          question_id: `q${i}`,
          reader: r,
          outcome: 'scored',
          tool_calls: opts.toolEvery ? { query: { calls: 1, failed: 0 } } : {},
        }));
        if (!(opts.dropGatingJudgment && i === 0)) {
          judLines.push(JSON.stringify({
            answer_id: aid,
            outcome: 'scored',
            score: 1,
            view: 'gating',
          }));
        }
      }
    }
    writeFileSync(join(armDir, 'answers.ndjson'), ansLines.join('\n') + '\n');
    writeFileSync(join(armDir, 'judgments.ndjson'), judLines.join('\n') + '\n');
    writeFileSync(join(runDir, 'realizations.ndjson'), JSON.stringify({
      event: 'ingested',
      ingest: { finish: { f6_build: { ok: opts.f6Ok, totals: { facts_inserted: opts.f6Ok ? 42 : 0 }, reused_snapshot: Boolean(opts.reusedSnapshot) } } },
      ...(opts.reusedSnapshot ? {
        brain_snapshot: {
          mode: 'read-only-reuse',
          source_cell_id: opts.sourceCellId ?? 's1.gbrain-defaults.bn10-agent',
          conversation_id: '1m-16',
          snapshot_sha256: opts.snapshotSha ?? 'a'.repeat(64),
          gbrain_version: 'v0.60.793.0',
          gbrain_commit: 'e463caf114003cae24ad9570b7064a32a6934c31',
          read_only: true,
        },
      } : {}),
    }) + '\n');
  };

  test('Stage-0 defaults cleanly to --limit 6 (<$25 R139 ceiling), while evaluateR111Pilot enforces 10-Q completeness and descriptive_view=false', () => {
    expect(STAGE0_DEFAULT_LIMIT).toBe(STAGE0_RECOMMENDED_LIMIT);
    const plan = buildStage0Plan();
    expect(plan.dataset.limit).toBe(6);
    expect(plan.estimate_usd).toBeLessThan(25);

    const goodFrontier = join(tmp, 'r111-good-frontier');
    writeSynthPilot(goodFrontier, { readers: [OPUS, SOL, NEON], nQuestions: 10, canonicalJudge: null, f6Ok: true, toolEvery: true });
    const passFrontier = evaluateR111Pilot(goodFrontier, { expectedReaders: [OPUS, SOL, NEON], requireGbrainTools: true });
    expect(passFrontier.passes).toBe(true);
    expect(passFrontier.verdict).toBe('PASS');

    // Only 6 questions (Stage-0 slice) fails the 10-Q R111 completeness gate — even if duplicate rows appear for the same question_id.
    const only6 = join(tmp, 'r111-only-6');
    writeSynthPilot(only6, { readers: [OPUS, SOL, NEON], nQuestions: 6, canonicalJudge: null, f6Ok: true, toolEvery: true });
    const origAns = readFileSync(join(only6, 'cells', 'pilot.arm', 'answers.ndjson'), 'utf8');
    writeFileSync(join(only6, 'cells', 'pilot.arm', 'answers.ndjson'), origAns + origAns);
    const fail6 = evaluateR111Pilot(only6, { expectedReaders: [OPUS, SOL, NEON], requireGbrainTools: true });
    expect(fail6.passes).toBe(false);
    expect(fail6.gates.per_reader_complete).toBe(false);
    expect(fail6.per_reader[OPUS]!.scored).toBe(6);

    // Coupled canonical gpt-4.1-mini judge fails descriptive_view_off gate.
    const coupled = join(tmp, 'r111-coupled');
    writeSynthPilot(coupled, { readers: [OPUS], nQuestions: 10, canonicalJudge: 'openai:gpt-4.1-mini', f6Ok: true, toolEvery: true });
    const failCoupled = evaluateR111Pilot(coupled, { expectedReaders: [OPUS], requireGbrainTools: true });
    expect(failCoupled.passes).toBe(false);
    expect(failCoupled.gates.descriptive_view_off).toBe(false);

    // Missing gating judgment fails per_reader_complete.
    const unjudged = join(tmp, 'r111-unjudged');
    writeSynthPilot(unjudged, { readers: [OPUS], nQuestions: 10, canonicalJudge: null, f6Ok: true, toolEvery: true, dropGatingJudgment: true });
    expect(evaluateR111Pilot(unjudged, { expectedReaders: [OPUS], requireGbrainTools: true }).passes).toBe(false);

    // Particle pilot requires verified read-only snapshot reuse provenance.
    const p1Good = join(tmp, 'r111-p1-good');
    writeSynthPilot(p1Good, { readers: [PARTICLE], nQuestions: 10, canonicalJudge: null, f6Ok: true, toolEvery: true, reusedSnapshot: true, snapshotSha: 'b'.repeat(64) });
    expect(evaluateR111Pilot(p1Good, {
      expectedReaders: [PARTICLE],
      requireGbrainTools: true,
      requireSnapshotReuse: true,
      expectedSourceCellId: 's1.gbrain-defaults.bn10-agent',
      expectedSnapshotSha256: 'b'.repeat(64),
    }).passes).toBe(true);

    expect(evaluateR111Pilot(p1Good, {
      expectedReaders: [PARTICLE],
      requireGbrainTools: true,
      requireSnapshotReuse: true,
      expectedSnapshotSha256: 'c'.repeat(64),
    }).passes).toBe(false);
  });
});

describe('Amendment A1 (Opus Note 3): exact non-inferiority power at true parity (delta = 0)', () => {
  test('matches exact noncentral-t (29.0%), fixed-SE t (24.5%), normal z (34.9%), and +5.02 pp for 80% power', () => {
    const p = nonInferiorityPowerAtParity({ df: 9, sePp: 3.18, marginPp: 5.0, alpha: 0.05 });
    expect(p.t_crit).toBeCloseTo(2.262157, 5);
    expect(p.power_noncentral_t).toBeCloseTo(0.2901, 3);
    expect(p.power_fixed_se_t).toBeCloseTo(0.2452, 3);
    expect(p.power_normal_z).toBeCloseTo(0.3491, 3);
    expect(p.delta_for_80pct_power_pp).toBeCloseTo(5.02, 1);
  });
});

describe('Amendment A1 (Opus Note 4): fail-closed binary kappa >= 0.60 gate for event_ordering equivalence', () => {
  const buildLabels = (judge: string, gold: Array<'yes' | 'no' | typeof CANT_TELL>): { voters: ReturnType<typeof panelFor>; labels: PanelLabel[] } => {
    const voters = panelFor(judge, 'family', { minFamilies: 3 });
    const labels: PanelLabel[] = gold.map((g, idx) => {
      const votes = g === CANT_TELL
        ? voters.map((m, mi) => ({ model: m.model, label: mi === 0 ? 'yes' : mi === 1 ? 'no' : CANT_TELL, raw: g, error: null }))
        : voters.map(m => ({ model: m.model, label: g, raw: g, error: null }));
      return { id: `eo-${idx}`, label: majority(votes, voters), votes };
    });
    return { voters, labels };
  };

  test('passes at kappa >= 0.60 on 24 decided pairs with explicit sample_limited note, and clears note at >= 100', () => {
    const judge = 'openai:gpt-6.2-astra';
    const gold: Array<'yes' | 'no'> = Array.from({ length: 24 }, (_, i) => (i < 12 ? 'yes' : 'no'));
    const { voters, labels } = buildLabels(judge, gold);
    // 22/24 agree -> kappa = 0.8333 >= 0.60
    const verdicts = new Map<string, 'yes' | 'no'>(
      gold.map((g, i) => [`eo-${i}`, i === 0 ? 'no' : i === 12 ? 'yes' : g]),
    );
    const res = checkEventOrderingEquivalence({ judge, voters, labels, verdicts });
    expect(res.passes).toBe(true);
    expect(res.families).toBe(3);
    expect(res.kappa.kappa!).toBeGreaterThanOrEqual(0.8);
    expect(res.sample_limited).toBe(true);
    expect(res.limitation_note).toContain('24 decided');
    expect(res.limitation_note).toContain('179-question rubric-only');

    // With >= 100 decided pairs, sample_limited clears.
    const gold100: Array<'yes' | 'no'> = Array.from({ length: 100 }, (_, i) => (i < 50 ? 'yes' : 'no'));
    const p100 = buildLabels(judge, gold100);
    const v100 = new Map<string, 'yes' | 'no'>(gold100.map((g, i) => [`eo-${i}`, g]));
    const res100 = checkEventOrderingEquivalence({ judge, voters: p100.voters, labels: p100.labels, verdicts: v100 });
    expect(res100.passes).toBe(true);
    expect(res100.sample_limited).toBe(false);
    expect(res100.limitation_note).toBeNull();
  });

  test('fails closed on kappa < 0.60, class imbalance (<5), >15% cant_tell drop, <20 decided items, tampered majority, or <3 families', () => {
    const judge = 'anthropic:claude-opus-5-5';
    const gold: Array<'yes' | 'no'> = Array.from({ length: 24 }, (_, i) => (i < 12 ? 'yes' : 'no'));
    const { voters, labels } = buildLabels(judge, gold);

    // 1. Low kappa (~0.33 < 0.60)
    const lowVerdicts = new Map<string, 'yes' | 'no'>(
      gold.map((g, i) => [`eo-${i}`, i % 3 === 0 ? (g === 'yes' ? 'no' : 'yes') : g]),
    );
    const low = checkEventOrderingEquivalence({ judge, voters, labels, verdicts: lowVerdicts });
    expect(low.passes).toBe(false);
    expect(low.failures.join(' ')).toContain('binary kappa');

    // 2. Class below minimum (<5 "no")
    const imbGold: Array<'yes' | 'no'> = [...Array(21).fill('yes'), ...Array(3).fill('no')];
    const imb = buildLabels(judge, imbGold);
    const imbV = new Map<string, 'yes' | 'no'>(imbGold.map((g, i) => [`eo-${i}`, g]));
    const imbRes = checkEventOrderingEquivalence({ judge, voters: imb.voters, labels: imb.labels, verdicts: imbV });
    expect(imbRes.passes).toBe(false);
    expect(imbRes.kappa.refusal).toBe('class_below_minimum');

    // 3. >15% cant_tell drop rate (5 of 25 = 20%)
    const dropGold: Array<'yes' | 'no' | typeof CANT_TELL> = [
      ...Array(10).fill('yes'),
      ...Array(10).fill('no'),
      ...Array(5).fill(CANT_TELL),
    ];
    const drop = buildLabels(judge, dropGold);
    const dropV = new Map<string, 'yes' | 'no'>(
      dropGold.flatMap((g, i) => (g === CANT_TELL ? [] : [[`eo-${i}`, g] as const])),
    );
    const dropRes = checkEventOrderingEquivalence({ judge, voters: drop.voters, labels: drop.labels, verdicts: dropV });
    expect(dropRes.passes).toBe(false);
    expect(dropRes.failures.join(' ')).toContain('cant_tell');

    // 4. Too few decided items (<20)
    const smallGold: Array<'yes' | 'no'> = [...Array(7).fill('yes'), ...Array(7).fill('no')];
    const small = buildLabels(judge, smallGold);
    const smallV = new Map<string, 'yes' | 'no'>(smallGold.map((g, i) => [`eo-${i}`, g]));
    const smallRes = checkEventOrderingEquivalence({ judge, voters: small.voters, labels: small.labels, verdicts: smallV });
    expect(smallRes.passes).toBe(false);
    expect(smallRes.failures.join(' ')).toContain('requires at least 20');

    // 5. Tampered label disagreeing with majority
    const tamperedLabels = labels.map((l, i) => (i === 0 ? { ...l, label: l.label === 'yes' ? 'no' : 'yes' } : l));
    const exactV = new Map<string, 'yes' | 'no'>(gold.map((g, i) => [`eo-${i}`, g]));
    const tamperedRes = checkEventOrderingEquivalence({ judge, voters, labels: tamperedLabels, verdicts: exactV });
    expect(tamperedRes.passes).toBe(false);
    expect(tamperedRes.failures.join(' ')).toContain('disagree with R138');

    // 6. Fewer than 3 provider families seated
    const twoFamilyVoters = voters.filter(m => m.family !== 'xai');
    const twoFamRes = checkEventOrderingEquivalence({ judge, voters: twoFamilyVoters, labels, verdicts: exactV });
    expect(twoFamRes.passes).toBe(false);
    expect(twoFamRes.failures.join(' ')).toContain('R138 requires at least 3');
  });
});

describe('Amendment A1: public preregistration hygiene and registry validation', () => {
  test('preregistration and registry carry zero dollar signs and pass prereg order/practices checks', () => {
    const md = readFileSync(join(ROOT, 'docs/benchmarks/2026-12-01-beam10m-agent-preregistration.md'), 'utf8');
    const reg = readFileSync(join(ROOT, 'docs/benchmarks/preregistrations.d/beam10m-agent.json'), 'utf8');
    expect(md).toContain('### Amendment A1');
    expect(md).not.toMatch(/\$\s*\d/);
    expect(reg).not.toMatch(/\$\s*\d/);

    const entries = loadManifest(ROOT);
    const beamEntry = entries.find(e => e.id === 'beam10m-agent')!;
    expect(beamEntry).toBeDefined();
    const grandfathered = loadGrandfathered(ROOT);
    expect(checkOrder([beamEntry], ROOT)).toEqual([]);
    expect(checkPractices(entries as PracticeEntry[], grandfathered)).toEqual([]);
    expect(checkGrandfatheredFrozen(grandfathered)).toEqual([]);
  }, 30_000);
});
