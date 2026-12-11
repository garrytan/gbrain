/**
 * GST-6193 / #11390 & #11392:
 *  - #11390: sources-git-gap includes needs_rederive live pages in live_pages
 *    and complete text output while keeping them excluded from comparison.
 *  - #11392: graphCoverageEntry still emits a readable brain_score when the
 *    entity coverage query throws (and reports graph_coverage's own error).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { BrainHealth } from '../src/core/types.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { censusGitGap, describeGitGap } from '../src/commands/sources-git-gap.ts';
import { censusWindow } from '../src/commands/doctor/checks/db-ahead-of-git.ts';
import { graphCoverageEntry } from '../src/commands/doctor/checks/graph-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { inlineExportMarkdown, readExportPage, readExportWithdrawals } from '../src/core/export-snapshot.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).toString().trim();
}

describe('#11390 git-gap census counts rederive-hidden live pages in live_pages', () => {
  let engine: PGLiteEngine;
  let root: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-wave7-gitgap-'));
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), '# Fixture\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-qm', 'initial');

    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  test('one rederive-hidden live page reports live_pages=1, pages=0, rederive_hidden=1 in JSON and text', async () => {
    await engine.putPage('notes/waiting-rederive', {
      type: 'note',
      title: 'Waiting',
      compiled_truth: 'Derived page waiting for re-derivation.',
      timeline: '',
    });
    const [row] = await engine.executeRaw<{ id: string }>(
      "SELECT id::text FROM pages WHERE source_id='default' AND slug='notes/waiting-rederive'",
    );
    await engine.executeRaw(
      "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'page purge')",
      [row!.id],
    );

    const census = await censusGitGap(engine, 'default', { sample: 5 });
    expect(census.complete).toBe(true);
    expect(census.live_pages).toBe(1);
    expect(census.pages).toBe(0);
    expect(census.rederive_hidden).toBe(1);

    const text = describeGitGap(census);
    expect(text).toContain('1 live page(s)');
    expect(text).not.toContain('0 live page(s)');

    const newestCensus = await censusGitGap(engine, 'default', { sample: 0, newest: 800 });
    expect(newestCensus.live_pages).toBe(1);
    expect(newestCensus.pages).toBe(0);
    expect(newestCensus.rederive_hidden).toBe(1);
    expect(censusWindow(newestCensus)).not.toContain('back to null');
    expect(censusWindow(newestCensus)).toContain('1 live page(s)');

    // Adding an eligible page includes it in both live_pages and pages.
    await engine.putPage('notes/eligible', {
      type: 'note',
      title: 'Eligible',
      compiled_truth: 'Eligible live page.',
      timeline: '',
    });
    const md = await engine.transaction(async (tx) => {
      const [key] = await tx.executeRaw<{ id: string; source_id: string; slug: string; revision: string | null }>(
        "SELECT id::text, source_id, slug, knowledge_revision::text AS revision FROM pages WHERE source_id='default' AND slug='notes/eligible'",
      );
      return inlineExportMarkdown(await readExportPage(tx, key!, await readExportWithdrawals(tx, 'default')));
    });
    const filePath = join(root, 'notes/eligible.md');
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, md);
    git(root, 'add', 'notes/eligible.md');
    git(root, 'commit', '-qm', 'add eligible page');

    const combined = await censusGitGap(engine, 'default', { sample: 5 });
    expect(combined.live_pages).toBe(2);
    expect(combined.pages).toBe(1);
    const partialText = describeGitGap({ ...combined, complete: false });
    expect(partialText).toContain('PARTIAL: the scan stopped at its time budget after 1 of 2 live page(s) (1 waiting for re-derivation)');
    expect(combined.rederive_hidden).toBe(1);
    expect(combined.states.equal).toBe(1);
    expect(describeGitGap(combined)).toContain('2 live page(s)');
  }, 60_000);
});

describe('#11392 graphCoverageEntry does not suppress readable brain_score on census error', () => {
  function sampleHealth(score: number): BrainHealth {
    return {
      total_pages: 10,
      entity_page_count: 10,
      entity_types_status: 'resolved',
      brain_score: score,
      dead_links: 0,
      link_coverage: 0.8,
      timeline_coverage: 0.7,
      most_connected: [],
      missing_embeddings: 0,
      stale_embeddings: 0,
      orphan_pages: 0,
      score_breakdown: {
        embedding_coverage: 30,
        link_coverage: 30,
        timeline_coverage: 20,
        freshness: 12,
        total: score,
      },
    } as unknown as BrainHealth;
  }

  test('emits brain_score when getHealth succeeds and entity census SQL throws', async () => {
    const engine = {
      kind: 'pglite',
      getHealth: async () => sampleHealth(92),
      getConfig: async () => null,
      executeRaw: async (sql: string) => {
        if (sql.includes('FROM pages')) throw new Error('simulated entity census failure');
        return [];
      },
    } as unknown as BrainEngine;

    const ctx = {
      engine,
      only: new Set(['brain_score']),
      progress: { heartbeat: () => {} },
    } as unknown as DoctorContext;

    const checks = await graphCoverageEntry.run(ctx);
    expect(Array.isArray(checks)).toBe(true);
    const list = checks as Array<{ name: string; status: string; message: string; details?: Record<string, unknown> }>;

    const cov = list.find((c) => c.name === 'graph_coverage');
    const score = list.find((c) => c.name === 'brain_score');
    expect(cov?.status).toBe('warn');
    expect((cov as { fix_unavailable_reason?: string } | undefined)?.fix_unavailable_reason).toBe('check_errored');
    expect(score).toBeDefined();
    expect(score?.message).toContain('92');
  });

  test('emits graph_coverage when entity census succeeds and getHealth throws', async () => {
    const engine = {
      kind: 'pglite',
      getHealth: async () => {
        throw new Error('simulated health failure');
      },
      getConfig: async () => null,
      executeRaw: async (sql: string) => {
        if (sql.includes('SELECT COUNT(*)')) return [{ count: 0 }];
        if (sql.includes('WITH eligible AS')) return [{ entities: 0, connected: 0, timeline: 0 }];
        return [];
      },
    } as unknown as BrainEngine;

    const ctx = {
      engine,
      progress: { heartbeat: () => {} },
    } as unknown as DoctorContext;

    const checks = await graphCoverageEntry.run(ctx);
    expect(Array.isArray(checks)).toBe(true);
    const list = checks as Array<{ name: string; status: string }>;

    expect(list.find((c) => c.name === 'graph_coverage')?.status).toBe('ok');
    const score = list.find((c) => c.name === 'brain_score') as { status: string; fix_unavailable_reason?: string } | undefined;
    expect(score?.status).toBe('warn');
    expect(score?.fix_unavailable_reason).toBe('check_errored');
  });
});
