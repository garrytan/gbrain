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
import { runCycle } from '../../src/core/cycle.ts';
import { consentedPurgeDeletedPages, guardPurgeJob, purgeDeletedPagesCoordinated, purgeTargets, selectPurgeCandidates } from '../../src/core/persistence/purge-deleted.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { parsePurgeArgs } from '../../src/commands/pages.ts';
import { runEvalPrune } from '../../src/commands/eval-prune.ts';
import { runJobsPrune } from '../../src/commands/jobs/prune.ts';
import { parseMaintainArgs } from '../../src/commands/maintain.ts';
import { APPROVED_PURGE_JOB, makePurgeHandler } from '../../src/core/minions/handlers/purge.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { createPageVersion } from '../../src/core/page-state/versions.ts';
import { planHistoryPrune } from '../../src/core/page-state/history-prune.ts';
import { runPruneHistory } from '../../src/commands/pages-prune-history.ts';
import { _resetCliExitVerdictForTests, currentExitCode, setStdoutCapture } from '../../src/core/cli-force-exit.ts';
import { CODES, exitCodeForCode } from '../../src/core/error-catalogue.ts';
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

  test('maps numeric [K] card refs to card slugs when structured citations are omitted (no bogus CITATION_NOT_IN_CARDS)', async () => {
    const client = {
      create: async () => ({
        text: JSON.stringify({
          answer: 'Acme targets Q1 2027 [1] and Alice leads reliability [2].',
          gaps: [],
        }),
        usage: { input_tokens: 80, output_tokens: 30 },
        model: 'test:mock-model',
      }),
    };
    const r = await composeFromEvidenceCards(cards, 'Who leads Acme reliability?', { client });
    expect(r.synthesisOk).toBe(true);
    expect(r.cited_card_ids).toEqual([1, 2]);
    expect(r.citations.map((c) => c.page_slug)).toEqual(['projects/acme-example', 'people/alice-example']);
    expect(r.warnings).toEqual([]);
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

  test('bulk_purge_aborted carries exit code 3 in CODES and exitCodeForCode', () => {
    expect(CODES.bulk_purge_aborted.exit).toBe(3);
    expect(exitCodeForCode('bulk_purge_aborted')).toBe(3);
  });

  test('the cycle purge phase keeps every deleted page and stays ok', async () => {
    for (let i = 0; i < 4; i++) {
      await engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, NULL)",
        ['notes/live-' + i],
      );
    }
    for (let i = 0; i < 7; i++) {
      await engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, now() - interval '200 hours')",
        ['notes/del-' + i],
      );
    }

    const { phases } = await runCycle(engine, { brainDir: null, phases: ['purge'] });
    const phase = phases.find(entry => entry.phase === 'purge')!;
    expect(phase.status).toBe('ok');
    expect(phase.details).toMatchObject({ purged_pages_count: 0, kept_deleted_pages_count: 7 });
    const remaining = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM pages');
    expect(Number(remaining[0]!.n)).toBe(11);
  });

  test('minion purge handler enforces breaker for routine purge jobs and allows owner-approved APPROVED_PURGE_JOB', async () => {
    for (let i = 0; i < 4; i++) {
      await engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, NULL)",
        ['notes/live-' + i],
      );
    }
    const delSlugs: string[] = [];
    for (let i = 0; i < 7; i++) {
      const slug = 'notes/del-' + i;
      delSlugs.push(slug);
      await engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, now() - interval '200 hours')",
        [slug],
      );
    }

    const handler = makePurgeHandler(engine);
    // Plain purge job — even with spoofed/replayed allowBulkPurge: true in payload — MUST trip the breaker
    let routineErr: unknown;
    try {
      await handler({ id: 1, name: 'purge', data: { scope: 'pages', olderThanHours: 72, allowBulkPurge: true } } as never);
    } catch (e) {
      routineErr = e;
    }
    expect(routineErr).toBeInstanceOf(OperationError);
    expect((routineErr as OperationError).code).toBe('bulk_purge_aborted');

    const selection = await selectPurgeCandidates(engine, 72, { automatic: true });
    const dryRunRes = await handler({
      id: 2,
      name: APPROVED_PURGE_JOB,
      data: { scope: 'pages', olderThanHours: 72, dryRun: true, purge_targets: purgeTargets(selection) },
    } as never) as { pagesPurged: number; dryRun: boolean };
    expect(dryRunRes.dryRun).toBe(true);
    expect(dryRunRes.pagesPurged).toBe(7);
    const afterDryRun = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM pages');
    expect(Number(afterDryRun[0]!.n)).toBe(11);

    const approved = await handler({
      id: 3,
      name: APPROVED_PURGE_JOB,
      data: { scope: 'pages', olderThanHours: 72, purge_targets: purgeTargets(selection) },
    } as never) as { pagesPurged: number };
    expect(approved.pagesPurged).toBe(7);
  });

  test('runJobsPrune aborts >50% minion_jobs deletion without --allow-bulk-purge and succeeds with it', async () => {
    await engine.setConfig('version', '349');
    const queue = new MinionQueue(engine);
    await queue.ensureSchema();
    const oldTs = new Date(Date.now() - 60 * 86_400_000).toISOString();
    const recentTs = new Date().toISOString();
    for (let i = 0; i < 7; i++) {
      const job = await queue.add('test', { i });
      await engine.executeRaw("UPDATE minion_jobs SET status = 'completed', finished_at = $1, updated_at = $1 WHERE id = $2", [oldTs, job.id]);
    }
    for (let i = 0; i < 4; i++) {
      const job = await queue.add('test', { i: i + 10 });
      await engine.executeRaw("UPDATE minion_jobs SET status = 'completed', finished_at = $1, updated_at = $1 WHERE id = $2", [recentTs, job.id]);
    }

    let caught: unknown;
    try {
      await runJobsPrune({ args: ['--older-than', '30d'], queue } as never);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(OperationError);
    expect((caught as OperationError).code).toBe('bulk_purge_aborted');
    const before = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM minion_jobs');
    expect(Number(before[0]!.n)).toBe(11);

    const origLog = console.log;
    console.log = () => {};
    try {
      await runJobsPrune({ args: ['--older-than', '30d', '--allow-bulk-purge'], queue } as never);
    } finally {
      console.log = origLog;
    }
    const after = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM minion_jobs');
    expect(Number(after[0]!.n)).toBe(4);
  });

  test('runPruneHistory uses total page_versions store count (not single-page count) as breaker denominator and exits 3 on trip', async () => {
    await engine.putPage('notes/p1', { type: 'note', title: 'P1', compiled_truth: 'v0', timeline: '' });
    await engine.putPage('notes/p2', { type: 'note', title: 'P2', compiled_truth: 'v0', timeline: '' });
    for (let v = 1; v <= 7; v++) {
      await createPageVersion(engine, 'notes/p1', 'default');
      await engine.putPage('notes/p1', { type: 'note', title: 'P1', compiled_truth: 'v' + v, timeline: '' });
    }
    for (let v = 1; v <= 4; v++) {
      await createPageVersion(engine, 'notes/p2', 'default');
      await engine.putPage('notes/p2', { type: 'note', title: 'P2', compiled_truth: 'v' + v, timeline: '' });
    }

    const plan = await planHistoryPrune(engine, { slug: 'notes/p1', keep: 1, all: false });
    expect(plan.store_versions).toBe(11);
    expect(plan.totals.versions).toBe(6);

    _resetCliExitVerdictForTests();
    const out: string[] = [];
    setStdoutCapture((s) => out.push(s));
    const origErr = console.error;
    console.error = () => {};
    try {
      await runPruneHistory(engine, ['notes/p1', '--keep', '1', '--yes', '--expect', plan.plan_hash, '--json']);
    } finally {
      setStdoutCapture(null);
      console.error = origErr;
    }
    expect(currentExitCode()).toBe(3);
    const remainingBefore = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM page_versions');
    expect(Number(remainingBefore[0]!.n)).toBe(11);

    _resetCliExitVerdictForTests();
    setStdoutCapture(() => {});
    try {
      await runPruneHistory(engine, ['notes/p1', '--keep', '1', '--yes', '--expect', plan.plan_hash, '--allow-bulk-purge', '--json']);
    } finally {
      setStdoutCapture(null);
    }
    expect(currentExitCode()).toBe(0);
    const remainingAfter = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM page_versions');
    expect(Number(remainingAfter[0]!.n)).toBe(5);
  });

  test('runEvalPrune fails closed when total candidate scan reaches 100k scan ceiling without --allow-bulk-purge', async () => {
    const fakeRows = new Array(100_000).fill({ created_at: new Date().toISOString() });
    const fakeEngine = {
      listEvalCandidates: async () => fakeRows,
      pruneEvalCandidates: async () => { throw new Error('must not prune when scan cap hit'); },
    } as never;
    let caught: unknown;
    try {
      await runEvalPrune(fakeEngine, ['--older-than', '30d']);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(OperationError);
    expect((caught as OperationError).code).toBe('bulk_purge_aborted');
  });

  test('empty preview still binds execution allowlist so concurrent cutoff crossings cannot bypass the breaker', async () => {
    for (let i = 0; i < 4; i++) {
      await engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, NULL)",
        ['notes/live-' + i],
      );
    }
    // 7 tombstones NOT YET past the 72h cutoff during preview (71h old)
    for (let i = 0; i < 7; i++) {
      await engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, now() - interval '71 hours')",
        ['notes/racy-' + i],
      );
    }
    let fired = false;
    installFaultHook(async (point) => {
      if (point === 'purge:after_carry' && !fired) {
        fired = true;
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE slug LIKE 'notes/racy-%'");
      }
    });
    try {
      const res = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
      expect(fired).toBe(true);
      expect(res.count).toBe(0);
    } finally {
      installFaultHook(undefined);
    }
    const remaining = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM pages');
    expect(Number(remaining[0]!.n)).toBe(11);
  });

  test('page breaker counts ALL rows in pages (including recent tombstones) so 8/10 cannot slip past minStoreSize as 8/9', async () => {
    await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', 'notes/live-1', 'note', 'Live 1', NULL)");
    await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', 'notes/recent-del', 'note', 'Recent', now() - interval '10 hours')");
    for (let i = 0; i < 8; i++) {
      await engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, now() - interval '200 hours')",
        ['notes/exp-' + i],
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
    const remaining = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM pages');
    expect(Number(remaining[0]!.n)).toBe(10);
  });

  test('guardPurgeJob strips caller-supplied allowBulkPurge so untrusted job payloads cannot bypass the breaker', async () => {
    const guarded = await guardPurgeJob(engine, { scope: 'pages', olderThanHours: 72, allowBulkPurge: true });
    expect(guarded.data.allowBulkPurge).toBeUndefined();
  });

  test('minion purge dryRun previews expired sources honestly without deleting them and marks checkpoints unpreviewed', async () => {
    await engine.executeRaw(
      "INSERT INTO sources (id, name, archived, archived_at, archive_expires_at) VALUES ('expired-src', 'Expired', true, now() - interval '100 hours', now() - interval '1 hour')",
    );
    const handler = makePurgeHandler(engine);
    const preview = await handler({ id: 9, name: 'purge', data: { scope: 'sources', dryRun: true } } as never) as {
      sourcesPurged: string[];
      sourcesExpiredCandidates: string[];
      sourcesFkHoldsChecked: boolean;
      checkpointsPurged: number | null;
      checkpointsPreviewed: boolean;
      dryRun: boolean;
    };
    expect(preview.dryRun).toBe(true);
    expect(preview.sourcesPurged).toEqual([]);
    expect(preview.sourcesExpiredCandidates).toEqual(['expired-src']);
    expect(preview.sourcesFkHoldsChecked).toBe(false);
    expect(preview.checkpointsPurged).toBeNull();
    expect(preview.checkpointsPreviewed).toBe(false);
    // Source was NOT deleted
    const stillThere = await engine.executeRaw<{ id: string }>("SELECT id FROM sources WHERE id = 'expired-src'");
    expect(stillThere).toHaveLength(1);
  });

  test('consentedPurgeDeletedPages releases claimed policy approval on bulk_purge_aborted (never burns one-use approval)', async () => {
    const { setEnforcement } = await import('../../src/core/policy/enforcement.ts');
    const { applyPolicyChange } = await import('../../src/core/policy/store.ts');
    const { approveAction, readApprovalRequest } = await import('../../src/core/policy/approvals.ts');
    const { withEnv } = await import('../helpers/with-env.ts');
    const owner = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null };
    for (let i = 0; i < 4; i++) {
      await engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, NULL)",
        ['notes/live-' + i],
      );
    }
    for (let i = 0; i < 7; i++) {
      await engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, deleted_at) VALUES ('default', $1, 'note', $1, now() - interval '200 hours')",
        ['notes/del-' + i],
      );
    }
    await applyPolicyChange(engine, { scope: 'owner', rules: [{ id: 'delete-ask', verb: 'delete', decision: 'ask' }], change: 'test', probe: owner });
    await setEnforcement(engine, 'enforced', { probe: owner });
    const ctx = { engine, remote: false, config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never;
    const agentEnv = { CLAUDECODE: '1' };
    let firstErr: unknown;
    await withEnv(agentEnv, async () => {
      try {
        await consentedPurgeDeletedPages(engine, 1, true, { ctx, params: { older_than_hours: 1 } });
      } catch (e) {
        firstErr = e;
      }
    });
    expect((firstErr as { code?: string })?.code).toBe('policy_approval_required');
    const approvalId = /approval_id=([0-9a-f-]+)/.exec((firstErr as { detail?: string })?.detail ?? '')?.[1] ?? '';
    expect(approvalId.length).toBeGreaterThan(0);

    await approveAction(engine, approvalId, { probe: owner });
    let aborted: unknown;
    await withEnv(agentEnv, async () => {
      try {
        await consentedPurgeDeletedPages(engine, 1, true, { ctx, params: { older_than_hours: 1, approval_id: approvalId } });
      } catch (e) {
        aborted = e;
      }
    });
    expect(aborted).toBeInstanceOf(OperationError);
    expect((aborted as OperationError).code).toBe('bulk_purge_aborted');
    const after = await readApprovalRequest(engine, approvalId);
    expect(after?.claimed_at).toBeUndefined();
    // 11 seeded pages + 1 owner agent_policy page written by applyPolicyChange = 12 (0 deleted)
    const remaining = await engine.executeRaw<{ n: number }>('SELECT COUNT(*)::int AS n FROM pages');
    expect(Number(remaining[0]!.n)).toBe(12);
  });

  test('parseMaintainArgs parses --allow-bulk-purge cleanly without breaking defaults', () => {
    expect(parseMaintainArgs([]).allowBulkPurge).toBeUndefined();
    expect(parseMaintainArgs(['--purge-deleted', '--allow-bulk-purge']).allowBulkPurge).toBe(true);
  });
});
