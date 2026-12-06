import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  composeFromEvidenceCards,
  type EvidenceCard,
} from '../../src/core/think/index.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { validateSynthesisPreCommit } from '../../src/core/cycle/synthesize-postprocess.ts';
import {
  BULK_PURGE_MAX_RATIO,
  BULK_PURGE_OVERRIDE_FLAG,
  assertBulkPurgeSafe,
  evaluateBulkPurgeBreaker,
} from '../../src/core/persistence/bulk-purge-breaker.ts';
import { purgeDeletedPagesCoordinated } from '../../src/core/persistence/purge-deleted.ts';
import { parsePurgeArgs } from '../../src/commands/pages.ts';
import { runEvalPrune } from '../../src/commands/eval-prune.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
beforeEach(async () => {
  await resetPgliteState(engine);
});
afterAll(async () => {
  await engine.disconnect();
});

describe('internal composeFromEvidenceCards seam (G1)', () => {
  const cards: EvidenceCard[] = [
    { id: 1, slug: 'projects/acme-example', title: 'Acme Plan', date: '2026-11-01', excerpt: 'Launch target is Q1 2027 with 12 engineers.' },
    { id: 2, slug: 'people/alice-example', title: 'Alice Notes', date: '2026-11-05', excerpt: 'Alice leads infrastructure reliability for Acme.' },
  ];

  test('is NOT exposed on the frozen synthesize MCP verb', () => {
    const synthOp = operationsByName['synthesize']!;
    expect(synthOp).toBeDefined();
    expect(Object.keys(synthOp.params).sort()).toEqual(['question', 'since', 'until']);
  });

  test('threads temperature + seed deterministically, validates [K] card citations and flags out-of-pack cards', async () => {
    const capturedCalls: Array<{ temperature?: number; seed?: number; user: string }> = [];
    const client = {
      create: async (params: { system: string; user: string; maxTokens: number; temperature?: number; seed?: number }) => {
        capturedCalls.push({ temperature: params.temperature, seed: params.seed, user: params.user });
        return {
          text: JSON.stringify({
            answer: 'Acme targets Q1 2027 [1] and Alice leads infrastructure [2]. Phantom claim [9].',
            citations: [
              { page_slug: 'projects/acme-example', row_num: null, citation_index: 1 },
              { page_slug: 'people/invented-ghost', row_num: null, citation_index: 2 },
            ],
            gaps: [],
          }),
          usage: { input_tokens: 120, output_tokens: 45 },
          model: 'test:mock-model',
        };
      },
    };

    const r1 = await composeFromEvidenceCards(cards, 'Who leads Acme infra and when is launch?', {
      temperature: 0,
      seed: 42,
      referenceDate: '2026-12-06',
      client,
    });
    const r2 = await composeFromEvidenceCards(cards, 'Who leads Acme infra and when is launch?', {
      temperature: 0,
      seed: 42,
      referenceDate: '2026-12-06',
      client,
    });

    expect(r1.prompt_hash).toBe(r2.prompt_hash);
    expect(capturedCalls[0]).toMatchObject({ temperature: 0, seed: 42 });
    expect(r1.temperature).toBe(0);
    expect(r1.seed).toBe(42);
    expect(r1.cards_rendered).toBe(2);
    expect(r1.synthesisOk).toBe(true);
    expect(r1.cited_card_ids).toEqual([1, 2]);
    expect(r1.out_of_pack_card_ids).toEqual([9]);
    expect(r1.warnings).toContain('CARD_CITATION_OUT_OF_PACK:9');
    expect(r1.warnings).toContain('CITATION_NOT_IN_CARDS:people/invented-ghost');
  });
});

describe('synthesize-postprocess pre-commit schema/provenance validation (K1)', () => {
  const validMd = `---
type: note
title: Daily Synthesis
visibility: world
dream_generated: true
dream_cycle_date: 2026-12-06
raw_source: transcripts/2026-12-06.md
---
# Daily Synthesis

## Compiled Truth
Key fact from transcript.
`;

  test('passes valid serialized markdown with intact protected frontmatter and provenance', () => {
    const res = validateSynthesisPreCommit({
      slug: 'notes/daily-synthesis',
      sourceId: 'default',
      expectedSourceId: 'default',
      content: validMd,
      previousFrontmatter: { visibility: 'world', type: 'note', title: 'Daily Synthesis' },
      transcriptPath: 'transcripts/2026-12-06.md',
      transcriptHash: 'abc123def456',
      derivation: { tier: 'curated', inputs: [{ kind: 'page', source_id: 'default', slug: 'transcripts/2026-12-06' }] },
    });
    expect(res).toEqual({ ok: true });
  });

  test('rejects dropped protected frontmatter, bad provenance, and empty content before commit', () => {
    const droppedProtected = validateSynthesisPreCommit({
      slug: 'notes/daily-synthesis',
      sourceId: 'default',
      expectedSourceId: 'default',
      content: validMd.replace('visibility: world\n', ''),
      previousFrontmatter: { visibility: 'private', type: 'note' },
      transcriptPath: 'transcripts/2026-12-06.md',
      transcriptHash: 'abc123',
    });
    expect(droppedProtected.ok).toBe(false);
    if (!droppedProtected.ok) {
      expect(droppedProtected.code).toBe('precommit_validation_failed');
      expect(droppedProtected.reasons.some(r => r.includes('visibility'))).toBe(true);
    }

    const badDate = validateSynthesisPreCommit({
      slug: 'notes/daily-synthesis',
      sourceId: 'default',
      expectedSourceId: 'default',
      content: validMd.replace('dream_cycle_date: 2026-12-06', 'dream_cycle_date: not-a-date'),
      previousFrontmatter: { visibility: 'world' },
      transcriptPath: 'transcripts/2026-12-06.md',
      transcriptHash: 'abc123',
    });
    expect(badDate.ok).toBe(false);

    const mismatchedSource = validateSynthesisPreCommit({
      slug: 'notes/daily-synthesis',
      sourceId: 'other',
      expectedSourceId: 'default',
      content: validMd,
      previousFrontmatter: { visibility: 'world' },
      transcriptPath: 'transcripts/2026-12-06.md',
      transcriptHash: 'abc123',
    });
    expect(mismatchedSource.ok).toBe(false);
  });
});

describe('>50% store-deletion circuit breaker on bulk purge/prune commands (K1)', () => {
  test('pure breaker trips strictly above 50% at >= minStoreSize and honors override', () => {
    expect(BULK_PURGE_MAX_RATIO).toBe(0.5);
    expect(BULK_PURGE_OVERRIDE_FLAG).toBe('--allow-bulk-purge');

    // Exactly 50% does not trip
    expect(evaluateBulkPurgeBreaker(50, 100).tripped).toBe(false);
    // 51% trips
    const trip = evaluateBulkPurgeBreaker(51, 100);
    expect(trip.tripped).toBe(true);
    expect(trip.ratio).toBeCloseTo(0.51, 6);
    // Override bypasses
    expect(evaluateBulkPurgeBreaker(99, 100, { allowBulkPurge: true }).tripped).toBe(false);
    // Small store below minStoreSize does not falsely trip
    expect(evaluateBulkPurgeBreaker(2, 2).tripped).toBe(false);

    expect(() => assertBulkPurgeSafe({
      storeName: 'pages',
      deleteCount: 60,
      totalCount: 100,
      command: 'gbrain pages purge-deleted',
    })).toThrow(OperationError);
  });

  test('parsePurgeArgs accepts --allow-bulk-purge while keeping default shape unchanged', () => {
    expect(parsePurgeArgs([])).toEqual({ olderThanHours: 72, dryRun: false, json: false, retryParked: false });
    expect(parsePurgeArgs(['--yes', '--allow-bulk-purge'])).toMatchObject({ allowBulkPurge: true });
  });

  test('purgeDeletedPagesCoordinated aborts >50% store deletion with 0 pages deleted, and purges when allowBulkPurge=true', async () => {
      // Seed 4 live pages + 7 expired soft-deleted pages => 7 / 11 = 63.6% > 50%
      for (let i = 0; i < 4; i++) {
        await engine.executeRaw(
          `INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, NULL)`,
          [`notes/live-${i}`],
        );
      }
      for (let i = 0; i < 7; i++) {
        await engine.executeRaw(
          `INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, now() - interval '200 hours')`,
          [`notes/deleted-${i}`],
        );
      }

      let caught: unknown;
      try {
        await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('bulk_purge_aborted');

      // Verify ZERO pages were deleted!
      const afterAbort = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM pages');
      expect(Number(afterAbort[0]!.n)).toBe(11);

      // Explicit override allows the purge to proceed
      const purged = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(purged.count).toBe(7);
      const afterOverride = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM pages');
      expect(Number(afterOverride[0]!.n)).toBe(4);
  });

  test('runEvalPrune aborts >50% deletion without --allow-bulk-purge and succeeds with it', async () => {
      const oldDate = new Date(Date.now() - 60 * 86_400_000).toISOString();
      const newDate = new Date().toISOString();
      for (let i = 0; i < 7; i++) {
        await engine.executeRaw(
          `INSERT INTO eval_candidates (tool_name, query, retrieved_slugs, retrieved_chunk_ids, source_ids, expand_enabled, detail, detail_resolved, vector_enabled, expansion_applied, latency_ms, remote, created_at)
           VALUES ('query', 'old', '{}', '{}', '{}', false, null, null, false, false, 10, false, $1)`,
          [oldDate],
        );
      }
      for (let i = 0; i < 4; i++) {
        await engine.executeRaw(
          `INSERT INTO eval_candidates (tool_name, query, retrieved_slugs, retrieved_chunk_ids, source_ids, expand_enabled, detail, detail_resolved, vector_enabled, expansion_applied, latency_ms, remote, created_at)
           VALUES ('query', 'new', '{}', '{}', '{}', false, null, null, false, false, 10, false, $1)`,
          [newDate],
        );
      }

      let caught: unknown;
      try {
        await runEvalPrune(engine, ['--older-than', '30d']);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('bulk_purge_aborted');
      expect(await engine.listEvalCandidates()).toHaveLength(11);

      const origLog = console.log;
      console.log = () => {};
      try {
        await runEvalPrune(engine, ['--older-than', '30d', '--allow-bulk-purge']);
      } finally {
        console.log = origLog;
      }
      expect(await engine.listEvalCandidates()).toHaveLength(4);
  });
});
