/**
 * #11284: sources git-gap, doctor db_ahead_of_git, readDirectionEvidence, and
 * scanRowsBehind must skip live pages marked in needs_rederive consistently with
 * readExportPages instead of throwing internal_error ("Export snapshot unexpectedly
 * lost a selected page.").
 *
 * Uses synthetic placeholders only. Keyless PGLite + real temporary git repo.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { inlineExportMarkdown, readExportPage, readExportWithdrawals } from '../src/core/export-snapshot.ts';
import { readDirectionEvidence, readHeadTree } from '../src/core/persistence/git-gap.ts';
import { censusGitGap, type GitGapPage } from '../src/commands/sources-git-gap.ts';
import { dbAheadOfGitEntry } from '../src/commands/doctor/checks/db-ahead-of-git.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { scanRowsBehind } from '../src/core/persistence/rows-behind.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { planGitConversion, recordConversion } from '../src/core/persistence/git-conversion.ts';
import { operationsByName } from '../src/core/operations.ts';
import { managedBrain } from './helpers/managed-brain.ts';

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).toString().trim();
}

describe('#11284: git-gap census and direction evidence skip needs_rederive live pages', () => {
  let engine: PGLiteEngine;
  let root = '';

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'git-gap-rederive-')));
    git(root, 'init', '-q');
  }, 60_000);

  afterAll(async () => {
    await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
    await engine.disconnect();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM needs_rederive');
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
  });

  async function seedCommittedPage(slug: string, body: string): Promise<{ id: string; revision: string | null }> {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body, timeline: '' });
    const result = await engine.transaction(async tx => {
      const [key] = await tx.executeRaw<{ id: string; source_id: string; slug: string; revision: string | null }>(
        "SELECT id::text, source_id, slug, knowledge_revision::text AS revision FROM pages WHERE source_id='default' AND slug=$1",
        [slug],
      );
      const md = inlineExportMarkdown(await readExportPage(tx, key!, await readExportWithdrawals(tx, 'default')));
      return { key: key!, md };
    });
    const abs = join(root, `${slug}.md`);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, result.md);
    return { id: result.key.id, revision: result.key.revision };
  }

  test('censusGitGap (full and newest-window) and doctor db_ahead_of_git skip rederive-hidden live pages cleanly', async () => {
    await seedCommittedPage('notes/visible', 'Visible page body.');
    const hidden = await seedCommittedPage('notes/hidden-rederive', 'Derived page awaiting rederive.');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'seed visible and hidden pages');

    // Mark one live, non-deleted page in needs_rederive (e.g. from page purge).
    await engine.executeRaw(
      "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'page purge')",
      [hidden.id],
    );

    const collected: GitGapPage[] = [];
    const census = await censusGitGap(engine, 'default', {
      sample: 10,
      evidence: true,
      collect: page => { collected.push(page); },
    });
    expect(census.complete).toBe(true);
    expect(census.pages).toBe(1);
    expect(census.live_pages).toBe(1);
    expect(census.rederive_hidden).toBe(1);
    expect(census.states.equal).toBe(1);
    expect(collected.map(p => p.slug)).toEqual(['notes/visible']);

    // Doctor's newest-window census and db_ahead_of_git check succeed cleanly with ok status.
    const newestCensus = await censusGitGap(engine, 'default', { sample: 0, newest: 800 });
    expect(newestCensus.complete).toBe(true);
    expect(newestCensus.pages).toBe(1);
    expect(newestCensus.live_pages).toBe(1);

    const doctorCtx = {
      engine,
      progress: { heartbeat: () => {} },
    } as unknown as DoctorContext;
    const checks = await dbAheadOfGitEntry.run(doctorCtx) as Array<{ name: string; status: string; message: string }>;
    expect(checks).toHaveLength(1);
    expect(checks[0]!.name).toBe('db_ahead_of_git');
    expect(checks[0]!.status).toBe('ok');
    expect(checks[0]!.message).not.toContain('Could not compare');
  }, 60_000);

  test('readDirectionEvidence treats a subject marked needs_rederive after selection as changed_during_read without throwing', async () => {
    const page = await seedCommittedPage('notes/ev-hidden', 'Original body.');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'seed direction evidence subject');
    const head = await readHeadTree(root);
    expect(head).not.toBeNull();
    const blob = head!.blobs.get('notes/ev-hidden.md')!;

    // Simulate a page getting marked needs_rederive between census batch scan and direction-evidence lookup.
    await engine.executeRaw(
      "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'page purge')",
      [page.id],
    );

    const evidence = await readDirectionEvidence(engine, {
      sourceId: 'default',
      root,
      gitRoot: head!.gitRoot,
      scope: '',
      tip: head!.commit!,
      format: head!.format,
      mode: 'source-root',
      subjects: [{
        id: page.id,
        slug: 'notes/ev-hidden',
        revision: page.revision,
        rel: 'notes/ev-hidden.md',
        importPath: 'notes/ev-hidden.md',
        segmented: false,
        blob,
      }],
    });
    expect(evidence.get(page.id)?.kind).toBe('no_evidence');
    expect(evidence.get(page.id)?.basis).toBe('changed_during_read');
  }, 60_000);

  test('scanRowsBehind skips a live page marked needs_rederive without throwing', async () => {
    await managedBrain(
      async ({ engine: managed }) => {
        await performManagedSync(managed, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
        const [hidden] = await managed.executeRaw<{ id: string }>(
          "SELECT id::text FROM pages WHERE source_id='default' AND slug='notes/hidden'",
        );
        await managed.executeRaw(
          "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'page purge')",
          [hidden!.id],
        );
        const scan = await scanRowsBehind(managed, 'default', { confirmUnproven: false });
        expect(scan.status).toBe('known');
        if (scan.status === 'known') {
          expect(scan.complete).toBe(true);
          expect(scan.pages).toBe(1);
          expect(scan.live_pages).toBe(1);
        }
      },
      {
        setup: ({ root: repoRoot }) => {
          mkdirSync(join(repoRoot, 'notes'), { recursive: true });
          git(repoRoot, 'init', '-q');
          writeFileSync(join(repoRoot, 'notes/keep.md'), '---\ntype: note\ntitle: Keep\n---\n\nKeep body.\n');
          writeFileSync(join(repoRoot, 'notes/hidden.md'), '---\ntype: note\ntitle: Hidden\n---\n\nHidden body.\n');
          git(repoRoot, 'add', '-A');
          git(repoRoot, 'commit', '-qm', 'seed managed source');
        },
      },
    );
  }, 60_000);

  test('censusGitGap and readDirectionEvidence pin REPEATABLE READ READ ONLY transactions', async () => {
    const page = await seedCommittedPage('notes/snap-pin', 'Pinned snapshot body.');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'seed snapshot pinning page');
    const head = await readHeadTree(root);
    const blob = head!.blobs.get('notes/snap-pin.md')!;

    const txIsolationSql: string[] = [];
    const origTx = engine.transaction.bind(engine);
    const spyEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return <T>(fn: (tx: typeof engine) => Promise<T>) => origTx(async (tx) => {
            const txProxy = new Proxy(tx, {
              get(t, p, r) {
                if (p === 'executeRaw') {
                  return (sql: string, params?: unknown[]) => {
                    if (/SET TRANSACTION/i.test(sql)) txIsolationSql.push(sql.trim());
                    return t.executeRaw(sql, params);
                  };
                }
                return Reflect.get(t, p, r);
              },
            });
            return fn(txProxy as typeof engine);
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await censusGitGap(spyEngine, 'default', { sample: 5 });
    await readDirectionEvidence(spyEngine, {
      sourceId: 'default',
      root,
      gitRoot: head!.gitRoot,
      scope: '',
      tip: head!.commit!,
      format: head!.format,
      mode: 'source-root',
      subjects: [{
        id: page.id,
        slug: 'notes/snap-pin',
        revision: page.revision,
        rel: 'notes/snap-pin.md',
        importPath: 'notes/snap-pin.md',
        segmented: false,
        blob,
      }],
    });

    expect(txIsolationSql.length).toBeGreaterThanOrEqual(2);
    for (const sql of txIsolationSql) {
      expect(sql).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    }
  }, 60_000);

  test('planGitConversion and recordConversion refuse --to git when live pages are hidden in needs_rederive while censusGitGap succeeds', async () => {
    await managedBrain(
      async (brain) => {
        const managed = brain.engine;
        await performManagedSync(managed, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
        // Create an undeclared database-only live page (no source_path, no Git file) marked needs_rederive.
        await managed.setConfig('sync.write_through', 'false');
        try {
          await operationsByName.put_page!.handler(brain.ctx, {
            slug: 'notes/db-only-hidden',
            content: '---\ntype: note\ntitle: DB Only Hidden\n---\n\nPending rederive body.\n',
            wait_ms: 30_000,
          });
        } finally {
          await managed.setConfig('sync.write_through', 'true');
        }
        const [hidden] = await managed.executeRaw<{ id: string }>(
          "SELECT id::text FROM pages WHERE source_id='default' AND slug='notes/db-only-hidden'",
        );
        await managed.executeRaw(
          "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'page purge')",
          [hidden!.id],
        );

        // Diagnostics succeed cleanly and surface the hidden count.
        const census = await censusGitGap(managed, 'default', { sample: 5 });
        expect(census.complete).toBe(true);
        expect(census.pages).toBe(1);
        expect(census.rederive_hidden).toBe(1);

        // Conversion plan and atomic canonical:git flip must refuse with git_conversion_blocked.
        await expect(planGitConversion(managed, 'default')).rejects.toMatchObject({ code: 'git_conversion_blocked' });
        const [{ incarnation }] = await managed.executeRaw<{ incarnation: string }>(
          "SELECT incarnation::text AS incarnation FROM sources WHERE id='default'",
        );
        await expect(recordConversion(managed, 'default', incarnation, 'git', 'expect-hash', 'deadbeef')).rejects.toMatchObject({ code: 'git_conversion_blocked' });
        const [src] = await managed.executeRaw<{ strict: boolean }>(
          "SELECT COALESCE(config->>'canonical','')='git' AS strict FROM sources WHERE id='default'",
        );
        expect(src?.strict).toBe(false);
      },
      {
        setup: ({ root: repoRoot }) => {
          mkdirSync(join(repoRoot, 'notes'), { recursive: true });
          git(repoRoot, 'init', '-q');
          writeFileSync(join(repoRoot, 'notes/keep.md'), '---\ntype: note\ntitle: Keep\n---\n\nKeep body.\n');
          git(repoRoot, 'add', '-A');
          git(repoRoot, 'commit', '-qm', 'seed conversion source');
        },
      },
    );
  }, 60_000);
});
